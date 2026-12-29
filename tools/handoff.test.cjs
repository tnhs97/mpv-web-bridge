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
