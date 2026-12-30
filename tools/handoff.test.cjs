const { test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");

test("opt-in hosts only offer the enable command on first visit", () => {
  const script = require("node:fs").readFileSync("userscript/mpv-forwarder.user.js", "utf8");
  for (const domain of [
    "vimeo.com", "bilibili.com", "nicovideo.jp", "tiktok.com", "dailymotion.com",
    "instagram.com", "facebook.com", "fb.watch", "soundcloud.com", "rumble.com", "odysee.com",
  ]) {
    const commands = [];
    const window = { location: { hostname: "www." + domain } };
    window.self = window.top = window;
    require("node:vm").runInNewContext(script, {
      window, GM_getValue: () => [], GM_setValue() {},
      GM_registerMenuCommand: label => commands.push(label),
    });
    assert.deepEqual(commands, ["Enable ▶ mpv on " + domain]);
  }
});

test("thumbnail leaves playback alone and player sends the click-time position", async () => {
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    for (const url of ["https://www.youtube.com/watch?v=abcdefghijk", "https://www.twitch.tv/videos/123"]) {
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      await page.route("**/*", route => route.fulfill({
        contentType: "text/html",
        body: `<div id="movie_player" class="video-player" style="width:640px;height:360px"><video></video></div>
          <a id="thumbnail" data-a-target="preview-card-image-link" href="${url}9"
            style="display:block;width:240px;height:140px">Another video</a>`,
      }));
      await page.addInitScript(() => {
        window.launches = [];
        window.GM_xmlhttpRequest = request => {
          if (request.url.endsWith("/play")) window.launches.push(JSON.parse(request.data));
          request.onload?.({ status: 200, responseText: '{"ok":true}' });
        };
        window.GM_addStyle = css => document.addEventListener("DOMContentLoaded", () => {
          document.head.appendChild(document.createElement("style")).textContent = css;
        });
      });
      await page.addInitScript({ path: "userscript/mpv-forwarder.user.js" });
      await page.goto(url + (url.includes("?") ? "&" : "?") + "t=99");
      await page.locator("video").evaluate(video => {
        Object.defineProperties(video, {
          paused: { value: false, writable: true },
          currentTime: { value: 12.345 },
          duration: { value: 200 },
        });
        video.pause = () => { video.paused = true; };
      });
      await page.locator("#thumbnail").hover();
      await page.locator("#mpv-thumb-btn").click();
      assert.equal(await page.locator("video").evaluate(v => v.paused), false);
      await page.locator("#mpv-forwarder-btn").click();
      assert.equal(await page.locator("video").evaluate(v => v.paused), true);
      const launches = await page.evaluate(() => window.launches);
      assert.equal(launches.length, 2);
      assert.equal(launches[0].url, url + "9");
      assert.equal(launches[0].startSeconds, undefined);
      assert.equal(launches[1].url, url);
      assert.equal(launches[1].startSeconds, 12.345);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test("browser actions exclude resolution presets, gestures, selection and modifier actions on the real buttons", async () => {
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<div id="movie_player" style="width:640px;height:360px"><video></video></div>
        <a id="thumbnail" href="/watch?v=aaaaaaaaaaa" style="display:block;width:240px;height:140px">A</a>
        <a id="thumbnail" href="/watch?v=bbbbbbbbbbb" style="display:block;width:240px;height:140px">B</a>`,
    }));
    await page.addInitScript(() => {
      window.launches = [];
      window.GM_getValue = (_, fallback) => fallback;
      window.GM_setValue = (_, value) => { window.preference = value; };
      window.GM_registerMenuCommand = (title, callback) => {
        if (title.includes("gestures")) window.toggle = callback;
      };
      window.GM_xmlhttpRequest = request => {
        if (request.url.endsWith("/play")) window.launches.push(JSON.parse(request.data));
        request.onload?.({ status: 200, responseText: '{"ok":true}' });
      };
      window.GM_addStyle = css => document.addEventListener("DOMContentLoaded", () => {
        document.head.appendChild(document.createElement("style")).textContent = css;
      });
    });
    await page.addInitScript({ path: "userscript/mpv-forwarder.user.js" });
    await page.goto("https://www.youtube.com/watch?v=abcdefghijk");
    const pill = page.locator("#mpv-forwarder-btn");
    const thumb = page.locator("#mpv-thumb-btn");
    const launches = () => page.evaluate(() => window.launches);
    const guide = page.locator("#mpv-guide");
    await pill.hover();
    await guide.waitFor();
    assert.match(await guide.innerText(), /Shift \+ click/);
    assert.equal(await guide.evaluate(el => getComputedStyle(el).pointerEvents), "none");
    await page.keyboard.down("Shift");
    assert.equal(await guide.locator(".active").getAttribute("data-action"), "append");
    await page.keyboard.up("Shift");
    assert.equal(await guide.locator(".active").getAttribute("data-action"), "play");
    await page.keyboard.press("Escape");
    assert.equal(await guide.count(), 0);
    for (const modifier of ["Shift", "Control", "Alt"]) await pill.click({ modifiers: [modifier] });
    assert.deepEqual((await launches()).map(x => x.action || x.quality), ["append", "new", "audio"]);
    for (const link of await page.locator("#thumbnail").all()) {
      await link.hover();
      await thumb.hover();
      await guide.waitFor();
      await thumb.click({button:"right"});
      assert.equal(await guide.count(),0);
      assert.match(await page.locator("#mpv-options").innerText(), /Shift \+ click.*Drag ↓/);
      await page.locator("#mpv-options button").filter({ hasText: "Select video" }).click();
    }
    await page.getByText("Play selected", { exact: true }).click();
    const batch = (await launches()).at(-1);
    assert.ok(batch.url.endsWith("aaaaaaaaaaa"));
    assert.deepEqual(batch.items, ["https://www.youtube.com/watch?v=bbbbbbbbbbb"]);
    const drag = async (dx, dy, expectedLabel) => {
      const b = await pill.boundingBox();
      const x = b.x + b.width/2, y = b.y + b.height/2;
      await page.mouse.move(x,y);
      await page.mouse.down();
      await page.mouse.move(x+dx, y+dy, {steps:5});
      if (await page.evaluate(() => window.preference !== false) && expectedLabel) {
        assert.ok((await guide.innerText()).includes(expectedLabel));
      }
      await page.mouse.up();
      assert.equal(await guide.count(),0);
    };
    await pill.click({button:"right"});
    assert.doesNotMatch(await page.locator("#mpv-options").innerText(), /quality|best available|\d+p/i);
    await page.locator("#mpv-options button").filter({hasText:"Audio only"}).click();
    assert.equal((await launches()).at(-1).quality,"audio");
    await drag(0,60,"Append to queue");
    assert.equal((await launches()).at(-1).action,"append");
    assert.equal((await launches()).length,6);
    await drag(0,-60,"Play in mpv");
    assert.equal((await launches()).length,7);
    await drag(60,0,"Audio only");
    assert.equal((await launches()).at(-1).quality,"audio");
    assert.equal((await launches()).length,8);
    await drag(-60,0,"Select video");
    assert.equal((await launches()).length,8);
    assert.match(await page.locator("#mpv-selection").innerText(), /1 selected/);
    await drag(-60,0,"Deselect video");
    assert.equal(await page.locator("#mpv-selection").count(),0);
    const thumbBox = page.locator("#thumbnail").first();
    await thumbBox.hover();
    const b = await thumb.boundingBox();
    await page.mouse.move(b.x+10,b.y+10);
    await page.mouse.down();
    await page.mouse.move(b.x+70,b.y+10,{steps:5});
    assert.match(await guide.innerText(), /→.*Audio only.*Esc/);
    await page.mouse.up();
    assert.equal((await launches()).at(-1).quality,"audio");
    await pill.hover();
    const pb = await pill.boundingBox();
    await page.mouse.move(pb.x+pb.width/2, pb.y+pb.height/2);
    await page.mouse.down();
    await page.mouse.move(pb.x+pb.width/2, pb.y+pb.height/2-60, {steps:5});
    await page.keyboard.press("Escape");
    await page.mouse.up();
    assert.equal((await launches()).length,9);
    await page.evaluate(() => window.toggle());
    assert.equal(await page.evaluate(() => window.preference),false);
    await page.mouse.move(900,500);
    await pill.hover();
    await guide.waitFor();
    assert.doesNotMatch(await guide.innerText(),/Drag|[←↑→↓]/i);
    await drag(0,-90);
    assert.equal((await launches()).length,9);
    await pill.click({button:"right"});
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#mpv-options").count(),0);
  } finally {
    await browser.close();
  }
});
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const net = require("node:net");
const { setTimeout: wait } = require("node:timers/promises");

test("right-click Append reaches a paused Windows player under launcher permissions", {
  skip: !existsSync("../mpv.exe") || !existsSync("../deno.exe"),
  timeout: 30000,
}, async () => {
  const id = "yt_" + randomBytes(4).toString("hex");
  const pipe = "\\\\.\\pipe\\mpv-bridge-" + id;
  const portFinder = net.createServer().listen(0, "127.0.0.1");
  await once(portFinder,"listening");
  const port = portFinder.address().port;
  portFinder.close();
  const base = "http://127.0.0.1:" + port;
  const player = spawn("../mpv.exe", ["--no-config","--pause","--vo=null","--ao=null","--no-ytdl",
    "--input-ipc-server="+pipe,"av://lavfi:testsrc2=d=10"],{windowsHide:true,stdio:"ignore"});
  const bridge = spawn("../deno.exe", ["run","--allow-net","--allow-run","--allow-env","--allow-read","--allow-write",
    "mpv-handler/mpv-bridge.ts"],{windowsHide:true,stdio:"ignore",
    env:{...process.env,MPV_BRIDGE_PORT:String(port),MPV_BRIDGE_RECONNECT:id+":"+player.pid}});
  let browser;
  try {
    browser = await chromium.launch({channel:"msedge"});
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const video = "https://www.youtube.com/watch?v=abcdefghijk";
    await page.route("**/*", route=>route.fulfill({contentType:"text/html",body:
      `<a id="thumbnail" style="display:block;width:240px;height:140px" href="${video}">Next video</a>`}));
    await page.exposeFunction("sendPlay", async body => {
      const response = await fetch(base+"/play", {method:"POST",headers:{"X-MPV-Bridge":"1","Content-Type":"application/json"},body});
      return {status:response.status,responseText:await response.text()};
    });
    await page.addInitScript(()=>{
      window.GM_xmlhttpRequest = async r=>{
        if(r.url.endsWith("/play")) r.onload(await window.sendPlay(r.data));
      };
      window.GM_addStyle = css=>document.addEventListener("DOMContentLoaded",()=>{
        document.head.appendChild(document.createElement("style")).textContent=css;
      });
    });
    await page.addInitScript({path:"userscript/mpv-forwarder.user.js"});
    await page.goto("https://www.youtube.com/");
    await page.locator("#thumbnail").hover();
    await page.locator("#mpv-thumb-btn").click({button:"right"});
    await page.locator("#mpv-options button").filter({hasText:"Append to queue"}).click();
    await page.getByText("Added 1 to mpv queue").waitFor();
    const recordings = ["https://www.twitch.tv/videos/123456", "https://kick.com/example/videos/abc-123",
      "https://www.reddit.com/r/test/comments/abc/title/", "https://x.com/example/status/123"];
    const response = await fetch(base+"/play", {method:"POST", headers:{"X-MPV-Bridge":"1","Content-Type":"application/json"},
      body:JSON.stringify({action:"append",url:recordings[0],items:recordings.slice(1)})});
    assert.equal(response.status,200);
    assert.equal((await response.json()).count,6);
    const socket = net.connect(pipe);
    try {
      await once(socket,"connect");
      socket.setEncoding("utf8");
      let raw="";
      socket.on("data",s=>{raw+=s;});
      socket.write('{"command":["get_property","playlist"]}\n');
      for(let i=0;i<100&&!raw.includes("\n");i++) await wait(20);
      const {data}=JSON.parse(raw.split("\n")[0]);
      assert.deepEqual(data.slice(2).map(item=>item.filename),recordings);
      assert.equal(data[0].current,true);
      assert.equal(data[1].filename,video);
    } finally {socket.destroy();}
  } finally {
    bridge.kill();
    player.kill();
    await browser?.close();
  }
});

test("pill styling and placement cover player, scroll, toast, and adaptive thumbnail right-rail cases", async () => {
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const installScript = async (page) => {
      await page.addInitScript(() => {
        window.GM_xmlhttpRequest = request => {
          request.onload?.({ status: 200, responseText: '{"ok":true}' });
        };
        window.GM_addStyle = css => document.addEventListener("DOMContentLoaded", () => {
          document.head.appendChild(document.createElement("style")).textContent = css;
        });
      });
      await page.addInitScript({ path: "userscript/mpv-forwarder.user.js" });
    };

    // 1. YouTube watch page: sticky masthead, player pill in right-edge PiP zone, hover brighten,
    //    scroll hide, tall grid card (below hover buttons), padded sidebar lockup (inside image bounds),
    //    compact sidebar card (left of hover buttons), Shorts shelf, and inline previews (with & without Mute/CC).
    const ytPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    ytPage.setDefaultTimeout(5000);
    await ytPage.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<style>body { margin: 0; height: 2600px; }</style>
        <div id="masthead-container" style="position:fixed;top:0;left:0;right:0;height:56px;z-index:100"></div>
        <div id="movie_player" style="position:relative;margin:56px 0 0 24px;width:640px;height:360px"><video></video></div>
        <div style="display:flex;gap:20px;align-items:flex-start;margin:20px 0 0 24px">
          <ytd-thumbnail id="home-card" style="display:block;position:relative;width:340px;height:191px">
            <a id="thumbnail" href="/watch?v=11111111111" style="display:block;width:100%;height:100%"><img width="340" height="191"></a>
            <div id="hover-overlays" style="position:absolute;top:4px;right:4px;width:32px;height:68px">
              <button style="display:block;width:32px;height:32px"></button>
              <button style="display:block;width:32px;height:32px;margin-top:4px"></button>
            </div>
          </ytd-thumbnail>
          <yt-lockup-view-model id="padded-sidebar" style="display:block;position:relative;width:260px;height:139px">
            <a class="ytLockupViewModelContentImage" href="/watch?v=55555555555" style="display:block;box-sizing:border-box;width:260px;height:139px;padding-right:12px">
              <yt-thumbnail-view-model style="display:block;width:248px;height:139px"><img width="248" height="139"></yt-thumbnail-view-model>
            </a>
          </yt-lockup-view-model>
          <ytd-thumbnail id="sidebar-card" style="display:block;position:relative;width:168px;height:94px">
            <a id="thumbnail" href="/watch?v=22222222222" style="display:block;width:100%;height:100%"><img width="168" height="94"></a>
            <div id="hover-overlays" style="position:absolute;top:4px;right:4px;width:28px;height:60px">
              <button style="display:block;width:28px;height:28px"></button>
              <button style="display:block;width:28px;height:28px;margin-top:4px"></button>
            </div>
          </ytd-thumbnail>
          <ytm-shorts-lockup-view-model style="display:block;position:relative;width:180px;height:300px">
            <a id="shorts-card" href="/shorts/33333333333" style="display:block;width:100%;height:100%"><img width="180" height="300"></a>
          </ytm-shorts-lockup-view-model>
        </div>
        <ytd-video-preview id="yt-preview" style="display:block;position:fixed;top:80px;left:720px;width:380px;height:300px">
          <a href="/watch?v=44444444444" style="display:none"></a>
          <div id="inline-preview-player" style="position:relative;width:380px;height:240px">
            <div class="ytInlinePlayerControlsTopRightControls" style="position:absolute;top:8px;right:8px;width:40px;height:96px">
              <button class="ytmMuteButtonButton" style="display:block;width:40px;height:40px"></button>
              <button class="ytmClosedCaptioningButtonButton" style="display:block;width:40px;height:40px;margin-top:8px"></button>
            </div>
          </div>
          <div style="height:60px">Metadata</div>
        </ytd-video-preview>
        <ytd-video-preview id="yt-shorts-preview" style="display:block;position:fixed;top:400px;left:980px;width:200px;height:340px">
          <a href="/shorts/66666666666" style="display:none"></a>
          <div id="player-container" style="position:relative;width:200px;height:300px"></div>
        </ytd-video-preview>`,
    }));
    await installScript(ytPage);
    await ytPage.goto("https://www.youtube.com/watch?v=abcdefghijk");

    const pill = ytPage.locator("#mpv-forwarder-btn");
    const player = ytPage.locator("#movie_player");
    const pillBox = await pill.boundingBox();
    const playerBox = await player.boundingBox();
    assert.ok(pillBox.height >= 28);
    assert.equal(await pill.evaluate(el => getComputedStyle(el).borderRadius), "999px");
    // Right edge, lower-middle (just above Firefox PiP zone), clear of masthead and bottom controls
    assert.ok(pillBox.y >= playerBox.y + playerBox.height * 0.45);
    assert.ok(pillBox.y + pillBox.height <= playerBox.y + playerBox.height * 0.65);
    assert.ok(pillBox.x + pillBox.width <= playerBox.x + playerBox.width - 8);
    assert.ok(pillBox.x >= playerBox.x + playerBox.width - 140);
    // Initial peek reveals the pill; leaving the player autohides it like Firefox PiP; re-entering reveals it again
    assert.equal(await pill.evaluate(el => el.classList.contains("is-revealed")), true);
    await ytPage.mouse.move(10, 10);
    await ytPage.waitForTimeout(500);
    assert.equal(await pill.evaluate(el => el.classList.contains("is-revealed")), false);
    assert.equal(await pill.evaluate(el => getComputedStyle(el).pointerEvents), "none");
    await player.hover({ position: { x: 40, y: 40 } });
    assert.equal(await pill.evaluate(el => el.classList.contains("is-revealed")), true);
    assert.equal(await pill.evaluate(el => getComputedStyle(el).pointerEvents), "auto");

    // Tall YouTube homepage card: pill sits below native top-right buttons, flush right, clear of duration
    await ytPage.locator("#home-card a").hover();
    const thumbBtn = ytPage.locator("#mpv-thumb-btn");
    const homeBox = await ytPage.locator("#home-card").boundingBox();
    const homeOverlays = await ytPage.locator("#home-card #hover-overlays").boundingBox();
    const homePill = await thumbBtn.boundingBox();
    assert.equal(await thumbBtn.evaluate(el => getComputedStyle(el).borderRadius), "999px");
    assert.ok(homePill.height >= 26);
    assert.ok(homePill.y >= homeOverlays.y + homeOverlays.height);
    assert.ok(homePill.y + homePill.height <= homeBox.y + homeBox.height - 24);
    assert.ok(homePill.x + homePill.width <= homeBox.x + homeBox.width - 4);

    await ytPage.evaluate(() => window.dispatchEvent(new Event("yt-navigate-start")));
    assert.equal(await thumbBtn.isVisible(), false);
    await ytPage.evaluate(() => {
      const link = document.createElement("a");
      link.id = "thumbnail";
      link.href = "/watch?v=77777777777";
      link.style.cssText = "position:fixed;left:80px;top:100px;width:700px;height:394px;z-index:100";
      document.body.append(link);
    });
    const wideCard = ytPage.locator("body > a#thumbnail").last();
    await wideCard.hover({position:{x:40,y:70}});
    const widePill = await thumbBtn.boundingBox();
    assert.ok(widePill.width >= 70 && widePill.height >= 32);
    await wideCard.evaluate(el => el.remove());
    await ytPage.evaluate(() => window.dispatchEvent(new Event("popstate")));
    assert.equal(await thumbBtn.isVisible(), false);

    // Padded yt-lockup-view-model sidebar card: pill stays strictly inside inner yt-thumbnail-view-model image bounds
    await ytPage.locator("#padded-sidebar a").hover({ position: { x: 40, y: 40 } });
    const innerThumbBox = await ytPage.locator("#padded-sidebar yt-thumbnail-view-model").boundingBox();
    const paddedPill = await thumbBtn.boundingBox();
    assert.ok(paddedPill.x + paddedPill.width <= innerThumbBox.x + innerThumbBox.width - 4);

    // Compact 168x94 sidebar card: pill auto-compacts and steps left of native icons
    await ytPage.locator("#sidebar-card a").hover();
    const sideOverlays = await ytPage.locator("#sidebar-card #hover-overlays").boundingBox();
    const sidePill = await thumbBtn.boundingBox();
    assert.equal(await thumbBtn.evaluate(el => el.classList.contains("is-compact")), true);
    assert.ok(sidePill.height >= 24);
    assert.ok(sidePill.x + sidePill.width <= sideOverlays.x - 4);
    assert.ok(sidePill.y <= sideOverlays.y + 8);

    // Shorts shelf card: flush top-right
    await ytPage.locator("#shorts-card").hover();
    const shortsBox = await ytPage.locator("#shorts-card").boundingBox();
    const shortsPill = await thumbBtn.boundingBox();
    assert.ok(shortsPill.y >= shortsBox.y + 4 && shortsPill.y <= shortsBox.y + 14);
    assert.ok(Math.abs((shortsBox.x + shortsBox.width - 6) - (shortsPill.x + shortsPill.width)) <= 4);

    // Regular inline preview: sits cleanly below real ytInlinePlayerControlsTopRightControls (Mute + CC)
    await ytPage.locator("#inline-preview-player").hover({ position: { x: 40, y: 40 } });
    const previewControls = await ytPage.locator(".ytInlinePlayerControlsTopRightControls").boundingBox();
    const previewVideo = await ytPage.locator("#inline-preview-player").boundingBox();
    const previewPill = await thumbBtn.boundingBox();
    assert.ok(previewPill.y >= previewControls.y + previewControls.height);
    assert.ok(previewPill.y + previewPill.height <= previewVideo.y + previewVideo.height - 32);
    assert.ok(previewPill.x + previewPill.width <= previewVideo.x + previewVideo.width - 4);

    // Shorts inline preview without Mute/CC: flush top-right (no bogus 80px downward gap)
    await ytPage.locator("#yt-shorts-preview #player-container").hover({ position: { x: 40, y: 40 } });
    const spBox = await ytPage.locator("#yt-shorts-preview #player-container").boundingBox();
    const spPill = await thumbBtn.boundingBox();
    assert.ok(spPill.y >= spBox.y + 4 && spPill.y <= spBox.y + 14);

    // Scroll partway down: stays below masthead; scroll completely past player: hides cleanly; scroll back restores
    await ytPage.evaluate(() => window.scrollTo(0, 260));
    await ytPage.waitForTimeout(50);
    const scrolledPill = await pill.boundingBox();
    assert.ok(scrolledPill.y >= 56 + 10);
    await ytPage.evaluate(() => window.scrollTo(0, 700));
    await ytPage.waitForTimeout(50);
    assert.equal(await pill.evaluate(el => el.classList.contains("is-offscreen")), true);
    assert.equal(await pill.evaluate(el => el.tabIndex), -1);
    await ytPage.evaluate(() => window.scrollTo(0, 0));
    await ytPage.waitForTimeout(50);
    assert.equal(await pill.evaluate(el => el.classList.contains("is-offscreen")), false);
    assert.equal(await pill.evaluate(el => el.tabIndex), 0);
    await ytPage.close();

    // 1b. YouTube Shorts player: anchors to visible #shorts-player even when #movie_player is 0x0 and an offscreen <video> exists
    const shortsPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    shortsPage.setDefaultTimeout(5000);
    await shortsPage.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<div id="movie_player" style="width:0;height:0"></div>
        <video style="position:fixed;top:-740px;left:400px;width:420px;height:700px"></video>
        <div id="shorts-player" style="position:fixed;top:64px;left:400px;width:420px;height:700px"><video></video></div>`,
    }));
    await installScript(shortsPage);
    await shortsPage.goto("https://www.youtube.com/shorts/abcdefghijk");
    const shortsPlayerPill = shortsPage.locator("#mpv-forwarder-btn");
    assert.equal(await shortsPlayerPill.evaluate(el => el.classList.contains("is-offscreen")), false);
    const sPlayerBox = await shortsPage.locator("#shorts-player").boundingBox();
    const sPillBox = await shortsPlayerPill.boundingBox();
    assert.ok(sPillBox.y >= sPlayerBox.y + sPlayerBox.height * 0.45);
    assert.ok(sPillBox.y + sPillBox.height <= sPlayerBox.y + sPlayerBox.height * 0.65);
    assert.ok(sPillBox.x + sPillBox.width <= sPlayerBox.x + sPlayerBox.width - 8);
    await shortsPage.evaluate(() => {
      const reel = document.createElement("ytd-reel-video-renderer");
      reel.setAttribute("is-active", "");
      reel.innerHTML = '<div id="actions"><button style="position:fixed;left:836px;top:420px;width:48px;height:48px">Like</button></div>';
      document.body.append(reel);
      window.dispatchEvent(new Event("resize"));
    });
    const railPill = await shortsPlayerPill.boundingBox();
    assert.ok(Math.abs(railPill.x + railPill.width / 2 - 860) <= 1);
    assert.ok(railPill.y + railPill.height <= 400);
    await shortsPage.evaluate(() => {
      document.querySelector("#actions button").style.left = "750px";
      window.dispatchEvent(new Event("resize"));
    });
    assert.equal(await shortsPlayerPill.evaluate(el => el.classList.contains("is-rail")), false);
    await shortsPage.close();

    // 2. Twitch: player pill sits in lower-middle right PiP zone; thumb pill clears top-left LIVE badge
    const twPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    twPage.setDefaultTimeout(5000);
    await twPage.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<nav class="top-nav" style="position:fixed;top:0;left:0;right:0;height:50px"></nav>
        <div class="video-player" style="position:relative;margin:50px 0 0 0;width:900px;height:500px">
          <video></video>
          <button data-a-target="right-column__toggle-collapse-btn" style="position:absolute;top:10px;right:10px;width:30px;height:30px"></button>
        </div>
        <a data-a-target="preview-card-image-link" href="https://www.twitch.tv/somechannel"
          style="display:block;position:relative;margin:20px;width:300px;height:170px">
          <img width="300" height="170">
        </a>`,
    }));
    await installScript(twPage);
    await twPage.goto("https://www.twitch.tv/somechannel");
    const twPlayerBox = await twPage.locator(".video-player").boundingBox();
    const twPill = await twPage.locator("#mpv-forwarder-btn").boundingBox();
    const twToggle = await twPage.locator('[data-a-target="right-column__toggle-collapse-btn"]').boundingBox();
    assert.ok(twPill.y >= twToggle.y + twToggle.height + 40);
    assert.ok(twPill.y + twPill.height <= twPlayerBox.y + twPlayerBox.height * 0.65);
    await twPage.locator('[data-a-target="preview-card-image-link"]').hover();
    const twCard = await twPage.locator('[data-a-target="preview-card-image-link"]').boundingBox();
    const twThumbPill = await twPage.locator("#mpv-thumb-btn").boundingBox();
    assert.ok(twThumbPill.x > twCard.x + twCard.width / 2);
    assert.ok(twThumbPill.y <= twCard.y + 14);
    await twPage.close();

    // 3. Kick thumbnail: flush top-right (clears top-left LIVE badge)
    const kickPage = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    kickPage.setDefaultTimeout(5000);
    await kickPage.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<a href="https://kick.com/streamer" style="display:block;margin:20px;width:300px;height:170px"><img width="300" height="170"></a>`,
    }));
    await installScript(kickPage);
    await kickPage.goto("https://kick.com/browse");
    await kickPage.locator('a[href="https://kick.com/streamer"]').hover();
    const kickCard = await kickPage.locator('a[href="https://kick.com/streamer"]').boundingBox();
    const kickPill = await kickPage.locator("#mpv-thumb-btn").boundingBox();
    assert.ok(kickPill.x > kickCard.x + kickCard.width / 2);
    assert.ok(kickPill.y <= kickCard.y + 14);
    await kickPage.close();

    // 4. Unanchored docked pill lifts toast above it; text-only Reddit/X pages hide the pill
    const dockPage = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    dockPage.setDefaultTimeout(5000);
    await dockPage.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<div>No player mounted yet</div>`,
    }));
    await installScript(dockPage);
    await dockPage.goto("https://www.youtube.com/watch?v=abcdefghijk");
    const dockPill = dockPage.locator("#mpv-forwarder-btn");
    assert.equal(await dockPill.evaluate(el => el.classList.contains("is-docked")), true);
    await dockPill.click();
    const toast = dockPage.locator("#mpv-forwarder-toast");
    await toast.waitFor();
    const dockBox = await dockPill.boundingBox();
    const toastBox = await toast.boundingBox();
    assert.ok(toastBox.y + toastBox.height <= dockBox.y);
    await dockPage.close();

    const textPage = await browser.newPage();
    textPage.setDefaultTimeout(5000);
    await textPage.route("**/*", route => route.fulfill({
      contentType: "text/html",
      body: `<article>Just a text discussion</article>`,
    }));
    await installScript(textPage);
    await textPage.goto("https://www.reddit.com/r/mpv/comments/abc123/discussion/");
    assert.equal(await textPage.locator("#mpv-forwarder-btn").count(), 0);
    await textPage.goto("https://x.com/user/status/1234567890");
    assert.equal(await textPage.locator("#mpv-forwarder-btn").count(), 0);
    await textPage.close();
  } finally {
    await browser.close();
  }
});

test("VOZ-style direct drag-drop works on thumbnails, media links, and YouTube inline previews without breaking inputs or nav links", async () => {
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const setupMockPage = async (url, body) => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      page.setDefaultTimeout(5000);
      await page.route("**/*", route => route.fulfill({ contentType: "text/html", body }));
      await page.addInitScript(() => {
        window.launches = [];
        window.GM_getValue = (_, fallback) => fallback;
        window.GM_setValue = (_, value) => { window.preference = value; };
        window.GM_registerMenuCommand = (title, callback) => {
          if (title.includes("gestures")) window.toggle = callback;
        };
        window.GM_xmlhttpRequest = request => {
          if (request.url.endsWith("/play")) window.launches.push(JSON.parse(request.data));
          request.onload?.({ status: 200, responseText: '{"ok":true}' });
        };
        window.GM_addStyle = css => document.addEventListener("DOMContentLoaded", () => {
          document.head.appendChild(document.createElement("style")).textContent = css;
        });
      });
      await page.addInitScript({ path: "userscript/mpv-forwarder.user.js" });
      await page.goto(url);
      return page;
    };

    const mouseDrag = async (page, locator, dx, dy) => {
      const box = await locator.boundingBox();
      const sx = box.x + Math.min(36, box.width / 2);
      const sy = box.y + Math.min(36, box.height / 2);
      await page.mouse.move(sx, sy);
      await page.mouse.down();
      await page.mouse.move(sx + dx, sy + dy, { steps: 8 });
      const guideText = await page.evaluate(() => document.getElementById("mpv-guide")?.innerText || null);
      await page.mouse.up();
      return guideText;
    };

    // 1. YouTube: static thumbnails, title links, Shorts, inline preview video surface, nav link, and input drop target
    const ytPage = await setupMockPage(
      "https://www.youtube.com/watch?v=abcdefghijk",
      `<style>body { margin: 0; padding: 120px 140px; }</style>
        <div id="movie_player" style="width:320px;height:180px"><video id="main-vid"></video></div>
        <div style="display:flex;gap:32px;margin-top:24px;align-items:flex-start">
          <div>
            <a id="thumb-a" href="/watch?v=aaaaaaaaaaa" style="display:block;width:240px;height:135px;background:#222">
              <img width="240" height="135" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
            </a>
            <a id="title-c" href="/watch?v=ccccccccccc" style="display:inline-block;margin-top:8px;padding:6px">Title video C</a>
          </div>
          <a id="short-d" href="/shorts/ddddddddddd" style="display:block;width:140px;height:200px;background:#333">
            <img width="140" height="200" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
          </a>
          <ytd-video-preview style="display:block;width:260px;height:160px;background:#444">
            <a href="/watch?v=eeeeeeeeeee" style="display:block;width:260px;height:160px">
              <div id="inline-preview-player" style="width:260px;height:160px">
                <video id="preview-vid" style="width:260px;height:160px"></video>
              </div>
            </a>
          </ytd-video-preview>
        </div>
        <div style="margin-top:24px;display:flex;gap:24px">
          <a id="nav-link" href="/feed/subscriptions" style="padding:8px">Subscriptions</a>
          <input id="search-box" type="text" style="width:240px;height:36px">
        </div>`
    );
    await ytPage.locator("#main-vid").evaluate(video => {
      Object.defineProperties(video, {
        paused: { value: false, writable: true },
        currentTime: { value: 42 },
        duration: { value: 300 },
      });
      video.pause = () => { video.paused = true; };
    });

    const ytLaunches = () => ytPage.evaluate(() => window.launches);
    const startUrl = ytPage.url();

    // Drag thumbnail UP -> Play in mpv, leaves main player unpaused, no navigation
    const playPreview = await mouseDrag(ytPage, ytPage.locator("#thumb-a"), 0, -75);
    assert.match(playPreview || "", /↑.*Play in mpv/);
    assert.equal(ytPage.url(), startUrl);
    assert.equal(await ytPage.locator("#main-vid").evaluate(v => v.paused), false);
    assert.equal((await ytLaunches()).length, 1);
    assert.equal((await ytLaunches())[0].url, "https://www.youtube.com/watch?v=aaaaaaaaaaa");
    assert.equal((await ytLaunches())[0].startSeconds, undefined);

    // Drag thumbnail DOWN -> Append to queue
    const appendPreview = await mouseDrag(ytPage, ytPage.locator("#thumb-a"), 0, 75);
    assert.match(appendPreview || "", /↓.*Append to queue/);
    assert.equal((await ytLaunches()).length, 2);
    assert.equal((await ytLaunches())[1].action, "append");

    // Drag title link RIGHT -> Audio only
    const audioPreview = await mouseDrag(ytPage, ytPage.locator("#title-c"), 80, 0);
    assert.match(audioPreview || "", /→.*Audio only/);
    assert.equal((await ytLaunches()).length, 3);
    assert.equal((await ytLaunches())[2].url, "https://www.youtube.com/watch?v=ccccccccccc");
    assert.equal((await ytLaunches())[2].quality, "audio");

    // Drag LEFT on thumb A + Short D -> Select batch; drag LEFT on A again -> Deselect; Play selected launches D
    const selPreview1 = await mouseDrag(ytPage, ytPage.locator("#thumb-a"), -80, 0);
    assert.match(selPreview1 || "", /←.*Select video/);
    const selPreview2 = await mouseDrag(ytPage, ytPage.locator("#short-d"), -80, 0);
    assert.match(selPreview2 || "", /←.*Select video/);
    assert.match(await ytPage.locator("#mpv-selection").innerText(), /2 selected/);
    const deselPreview = await mouseDrag(ytPage, ytPage.locator("#thumb-a"), -80, 0);
    assert.match(deselPreview || "", /←.*Deselect video/);
    assert.match(await ytPage.locator("#mpv-selection").innerText(), /1 selected/);
    await ytPage.getByText("Play selected", { exact: true }).click();
    assert.equal((await ytLaunches()).length, 4);
    assert.equal((await ytLaunches())[3].url, "https://www.youtube.com/shorts/ddddddddddd");

    // Short drag (< 32px) cancels cleanly without launching or navigating
    const shortPreview = await mouseDrag(ytPage, ytPage.locator("#thumb-a"), 0, -16);
    assert.equal(shortPreview, null);
    assert.equal((await ytLaunches()).length, 4);
    assert.equal(ytPage.url(), startUrl);

    // YouTube inline hover preview video surface (<video> inside <a>) falls back cleanly and suppresses click
    const inlinePreview = await mouseDrag(ytPage, ytPage.locator("#preview-vid"), 0, -75);
    assert.match(inlinePreview || "", /↑.*Play in mpv/);
    assert.equal(ytPage.url(), startUrl);
    assert.equal((await ytLaunches()).length, 5);
    assert.equal((await ytLaunches())[4].url, "https://www.youtube.com/watch?v=eeeeeeeeeee");

    // Non-media navigation link is never intercepted
    const navPreview = await mouseDrag(ytPage, ytPage.locator("#nav-link"), 0, -75);
    assert.equal(navPreview, null);
    assert.equal((await ytLaunches()).length, 5);

    // Dropping a supported media link onto an <input> is NOT intercepted (URL pastes natively)
    const inputBox = await ytPage.locator("#search-box").boundingBox();
    const thumbBox = await ytPage.locator("#thumb-a").boundingBox();
    await ytPage.mouse.move(thumbBox.x + 20, thumbBox.y + 20);
    await ytPage.mouse.down();
    await ytPage.mouse.move(inputBox.x + 40, inputBox.y + 18, { steps: 8 });
    await ytPage.mouse.move(inputBox.x + 44, inputBox.y + 18);
    await ytPage.locator("#mpv-guide").waitFor({ state: "detached" });
    await ytPage.mouse.up();
    assert.equal(await ytPage.locator("#search-box").inputValue(), "https://www.youtube.com/watch?v=aaaaaaaaaaa");
    assert.equal((await ytLaunches()).length, 5);

    // Disabling gestures disables direct link/thumbnail drag-drop too
    await ytPage.evaluate(() => window.toggle());
    const disabledPreview = await mouseDrag(ytPage, ytPage.locator("#thumb-a"), 0, -75);
    assert.equal(disabledPreview, null);
    assert.equal((await ytLaunches()).length, 5);
    await ytPage.close();

    // 2. Twitch: UP plays, RIGHT audio-only, DOWN shows Queue unavailable without launching
    const twPage = await setupMockPage(
      "https://www.twitch.tv/directory/all",
      `<style>body { margin: 0; padding: 120px; }</style>
        <a id="tw-card" data-a-target="preview-card-image-link" href="https://www.twitch.tv/somechannel"
          style="display:block;width:240px;height:135px">
          <img width="240" height="135" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
        </a>`
    );
    const twPlay = await mouseDrag(twPage, twPage.locator("#tw-card"), 0, -75);
    assert.match(twPlay || "", /↑.*Play in mpv/);
    const twAudio = await mouseDrag(twPage, twPage.locator("#tw-card"), 80, 0);
    assert.match(twAudio || "", /→.*Audio only/);
    const twQueue = await mouseDrag(twPage, twPage.locator("#tw-card"), 0, 75);
    assert.match(twQueue || "", /↓.*Queue unavailable/);
    assert.match(await twPage.locator("#mpv-forwarder-toast").innerText(), /video and clip links/);
    const twLaunches = await twPage.evaluate(() => window.launches);
    assert.equal(twLaunches.length, 2);
    assert.equal(twLaunches[0].url, "https://www.twitch.tv/somechannel");
    assert.equal(twLaunches[1].quality, "audio");
    await twPage.locator("#tw-card").evaluate(el => el.href = "https://www.twitch.tv/videos/123456");
    await mouseDrag(twPage, twPage.locator("#tw-card"), 0, 75);
    assert.equal(await twPage.evaluate(() => window.launches.at(-1).action), "append");
    await twPage.close();

    // 3. Old Reddit: video post link triggers gesture; text-only post link is untouched
    const rdPage = await setupMockPage(
      "https://old.reddit.com/r/videos/",
      `<style>body { margin: 0; padding: 120px; }</style>
        <div class="thing" data-domain="v.redd.it">
          <a id="rd-video" href="https://old.reddit.com/r/videos/comments/abc123/clip/" style="display:inline-block;padding:8px">Video post</a>
        </div>
        <div class="thing" data-domain="self.videos" style="margin-top:24px">
          <a id="rd-text" href="https://old.reddit.com/r/videos/comments/def456/text/" style="display:inline-block;padding:8px">Text post</a>
        </div>`
    );
    const rdVidPreview = await mouseDrag(rdPage, rdPage.locator("#rd-video"), 0, -75);
    assert.match(rdVidPreview || "", /↑.*Play in mpv/);
    const rdTxtPreview = await mouseDrag(rdPage, rdPage.locator("#rd-text"), 0, -75);
    assert.equal(rdTxtPreview, null);
    const rdLaunches = await rdPage.evaluate(() => window.launches);
    assert.equal(rdLaunches.length, 1);
    assert.equal(rdLaunches[0].url, "https://old.reddit.com/r/videos/comments/abc123/clip/");
    await rdPage.close();
  } finally {
    await browser.close();
  }
});
