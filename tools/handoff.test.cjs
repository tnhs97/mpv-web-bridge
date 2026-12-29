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
