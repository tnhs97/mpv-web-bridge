const { test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright");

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
      assert.match(await page.locator("#mpv-options").innerText(), /Shift \+ click.*Drag ←/);
      await page.getByText("Select video", { exact: true }).click();
    }
    await page.getByText("Play selected", { exact: true }).click();
    const batch = (await launches()).at(-1);
    assert.ok(batch.url.endsWith("aaaaaaaaaaa"));
    assert.deepEqual(batch.items, ["https://www.youtube.com/watch?v=bbbbbbbbbbb"]);
    const drag = async (dx, dy) => {
      const b = await pill.boundingBox();
      const x = b.x + b.width/2, y = b.y + b.height/2;
      await page.mouse.move(x,y);
      await page.mouse.down();
      await page.mouse.move(x+dx, y+dy, {steps:5});
      if (await page.evaluate(() => window.preference !== false)) {
        const action = dy > 0 ? "More options" : dx < 0 ? "Append to queue" : "Play in mpv";
        assert.ok((await guide.innerText()).includes(action));
      }
      await page.mouse.up();
      assert.equal(await guide.count(),0);
    };
    await drag(0,70);
    assert.doesNotMatch(await page.locator("#mpv-options").innerText(), /quality|best available|\d+p/i);
    await page.locator("#mpv-options button").filter({hasText:"Audio only"}).click();
    assert.equal((await launches()).at(-1).quality,"audio");
    await drag(-55,0);
    assert.equal((await launches()).at(-1).action,"append");
    assert.equal((await launches()).length,6);
    await drag(55,0);
    assert.equal((await launches()).length,7);
    const thumbBox = page.locator("#thumbnail").first();
    await thumbBox.hover();
    const b = await thumb.boundingBox();
    await page.mouse.move(b.x+10,b.y+10);
    await page.mouse.down();
    await page.mouse.move(b.x+10,b.y-60,{steps:5});
    assert.match(await guide.innerText(), /↑.*Audio only.*Esc/);
    await page.mouse.up();
    assert.equal((await launches()).at(-1).quality,"audio");
    await pill.hover();
    await page.mouse.down();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    assert.equal((await launches()).length,8);
    await page.evaluate(() => window.toggle());
    assert.equal(await page.evaluate(() => window.preference),false);
    await page.mouse.move(900,500);
    await pill.hover();
    await guide.waitFor();
    assert.doesNotMatch(await guide.innerText(),/Drag|[←↑→↓]/i);
    await drag(0,90);
    assert.equal(await page.locator("#mpv-options").count(),0);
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
    const socket = net.connect(pipe);
    try {
      await once(socket,"connect");
      socket.setEncoding("utf8");
      let raw="";
      socket.on("data",s=>{raw+=s;});
      socket.write('{"command":["get_property","playlist"]}\n');
      for(let i=0;i<100&&!raw.includes("\n");i++) await wait(20);
      const {data}=JSON.parse(raw.split("\n")[0]);
      assert.equal(data.length,2);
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

  } finally {
    await browser.close();
  }
});
