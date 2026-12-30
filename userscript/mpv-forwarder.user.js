// ==UserScript==
// @name         Send to mpv (YouTube, Twitch & Iframe Stream Sniffer)
// @namespace    local.mpv.forwarder
// @version      2.9.2
// @description  IDM-style player-anchored button, YouTube/Twitch/Kick thumbnail hover button & hotkey to forward links or sniffed iframe streams (incl. disguised #EXTM3U/DASH) to local mpv HTTP bridge
// @updateURL    https://raw.githubusercontent.com/tnhs97/mpv-web-bridge/main/userscript/mpv-forwarder.user.js
// @downloadURL  https://raw.githubusercontent.com/tnhs97/mpv-web-bridge/main/userscript/mpv-forwarder.user.js
// @match        *://*/*
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @run-at       document-start
// ==/UserScript==

(function () {
  "use strict";

  const BRIDGE_ORIGIN = "http://127.0.0.1:47832";
  const BRIDGE_URL = `${BRIDGE_ORIGIN}/play`;
  const HOTKEY = { altKey: true, ctrlKey: false, shiftKey: false, key: "m" }; // Alt+M
  const MSG_TYPE = "MPV_FORWARDER_STREAM_FOUND";
  const IS_TOP = window.self === window.top;

  function isYouTubeHost(hostname) {
    return /^(?:www\.|m\.)?youtube\.com$/i.test(hostname);
  }

  function isTwitchHost(hostname) {
    return /^(?:www\.|m\.|clips\.)?twitch\.tv$/i.test(hostname);
  }

  function isKickHost(hostname) {
    return /^(?:www\.|m\.)?kick\.com$/i.test(hostname);
  }

  function isThumbSupportedHost(hostname) {
    return isYouTubeHost(hostname) || isTwitchHost(hostname) || isKickHost(hostname);
  }

  function isNativeExtractorHost(hostname) {
    return /(?:^|\.)(?:youtube\.com|youtu\.be|twitch\.tv|kick\.com|reddit\.com|v\.redd\.it|x\.com|twitter\.com)$/i.test(
      hostname
    );
  }

  // Local per-site whitelist (built-in native hosts are always enabled;
  // other top-level sites stay completely idle until enabled via menu command)
  const WHITELIST_KEY = "mpv_user_whitelist";

  function normalizeHost(host) {
    return String(host || "").toLowerCase().replace(/^www\./, "");
  }

  function getUserWhitelist() {
    if (typeof GM_getValue !== "function") return [];
    const list = GM_getValue(WHITELIST_KEY, []);
    return Array.isArray(list) ? list : [];
  }

  function isUserWhitelisted(host) {
    const h = normalizeHost(host);
    if (!h) return false;
    return getUserWhitelist().some((entry) => h === entry || h.endsWith("." + entry));
  }

  if (IS_TOP) {
    const host = normalizeHost(window.location.hostname);
    const isNative = isNativeExtractorHost(window.location.hostname);
    const isAllowed = isNative || isUserWhitelisted(host);

    if (!isNative && host && typeof GM_registerMenuCommand === "function" && typeof GM_setValue === "function") {
      GM_registerMenuCommand(
        isAllowed ? `Disable ▶ mpv on ${host}` : `Enable ▶ mpv on ${host}`,
        () => {
          const list = getUserWhitelist();
          const next = isAllowed
            ? list.filter((entry) => entry !== host)
            : Array.from(new Set([...list, host]));
          GM_setValue(WHITELIST_KEY, next);
          window.location.reload();
        }
      );
    }

    if (!isAllowed) return;
  } else {
    if (getUserWhitelist().length === 0) return;
    let topHost = "";
    try {
      const anc = window.location.ancestorOrigins;
      if (anc && anc.length > 0) {
        topHost = new URL(anc[anc.length - 1]).hostname;
      } else if (document.referrer && window.parent === window.top) {
        topHost = new URL(document.referrer).hostname;
      }
    } catch (_) {}
    if (topHost && !isUserWhitelisted(topHost)) return;
  }

  const MEDIA_PATH_RE = /\.(?:m3u8|mpd|mp4|webm)$/i;
  const MASTER_HLS_RE = /(?:^|\/)(?:master|playlist)[^/]*\.m3u8$/i;
  const IGNORE_URL_RE = /(?:doubleclick\.net|googlesyndication\.com|google-analytics\.com|jwpltx\.com|\/ads?\/|\/ping\.gif|\/beacon|preview\.mp4|thumb)/i;

  function isAudioOnlyHlsPath(pathname) {
    const file = (pathname.split("/").pop() || "").toLowerCase();
    if (!file.endsWith(".m3u8")) return false;
    if (/(?:^|[-_.])v\d+(?:[-_.]|$)/.test(file)) return false;
    return /(?:^|[-_.])(?:a\d+|audio)(?:[-_.]|$)/.test(file);
  }

  function isVideoOnlyHlsPath(pathname) {
    const file = (pathname.split("/").pop() || "").toLowerCase();
    if (!file.endsWith(".m3u8")) return false;
    if (/(?:^|[-_.])a\d+(?:[-_.]|$)/.test(file)) return false;
    return /(?:^|[-_.])v\d+(?:[-_.]|$)/.test(file);
  }

  function classifyMedia(url) {
    if (!url || !/^https?:\/\//i.test(url)) return null;
    if (IGNORE_URL_RE.test(url)) return null;
    let pathname = "";
    try {
      pathname = new URL(url).pathname;
    } catch (_) {
      return null;
    }
    if (!MEDIA_PATH_RE.test(pathname)) return null;
    const lower = pathname.toLowerCase();
    if (lower.endsWith(".m3u8")) {
      if (isAudioOnlyHlsPath(pathname)) return null;
      if (MASTER_HLS_RE.test(pathname)) return { kind: "HLS", priority: 4 };
      if (isVideoOnlyHlsPath(pathname)) return { kind: "HLS", priority: 1 };
      return { kind: "HLS", priority: 2 };
    }
    if (lower.endsWith(".mpd")) return { kind: "DASH", priority: 2 };
    return { kind: "MP4", priority: 1 };
  }

  // 1. Stream sniffer (runs in both top page and cross-origin embed iframes)
  if (!isNativeExtractorHost(window.location.hostname)) {
    const reported = new Set();

    function reportStream(url, overrideInfo = null) {
      if (!url || !/^https?:\/\//i.test(url)) return;
      if (IGNORE_URL_RE.test(url)) return;
      const info = overrideInfo || classifyMedia(url);
      if (!info || reported.has(url)) return;
      reported.add(url);

      const payload = {
        type: MSG_TYPE,
        url,
        kind: info.kind,
        priority: info.priority,
        referer: window.location.href,
        ua: navigator.userAgent,
        frameOrigin: window.location.origin,
      };

      if (IS_TOP) {
        window.dispatchEvent(new CustomEvent(MSG_TYPE, { detail: payload }));
      } else {
        try {
          window.top.postMessage(payload, "*");
        } catch (_) {}
      }
    }

    function inspectManifestContent(url, contentType, textSnippet) {
      if (!url || !/^https?:\/\//i.test(url)) return;
      const ct = (contentType || "").toLowerCase();
      const head = (textSnippet || "").trimStart().slice(0, 512);

      if (ct.includes("mpegurl") || head.startsWith("#EXTM3U")) {
        let pathname = "";
        try {
          pathname = new URL(url).pathname;
        } catch (_) {}
        const isMaster = head.includes("#EXT-X-STREAM-INF") || MASTER_HLS_RE.test(pathname);
        if (!isMaster && isAudioOnlyHlsPath(pathname)) return;
        const priority = isMaster ? 5 : isVideoOnlyHlsPath(pathname) ? 1 : 2;
        reportStream(url, { kind: "HLS", priority });
        return;
      }
      if (ct.includes("dash+xml") || /^<\?xml[^>]*>\s*<MPD|^<MPD/i.test(head)) {
        reportStream(url, { kind: "DASH", priority: 3 });
      }
    }

    async function readManifestHead(res, maxBytes = 4096) {
      const cloned = res.clone();
      if (cloned.body && typeof cloned.body.getReader === "function") {
        const reader = cloned.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          while (total < maxBytes) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              const remaining = maxBytes - total;
              chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
              total += Math.min(value.byteLength, remaining);
            }
          }
        } finally {
          reader.cancel().catch(() => {});
        }
        if (total === 0) return "";
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        return new TextDecoder("utf-8", { fatal: false }).decode(merged);
      }
      const cl = Number((cloned.headers && cloned.headers.get("content-length")) || 0);
      if (cl > 0 && cl > 512 * 1024) return "";
      return (await cloned.text()).slice(0, maxBytes);
    }

    // Hook page fetch & XHR to catch disguised/extensionless HLS (#EXTM3U) and DASH (<MPD) manifests
    const pageWin = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
    try {
      if (typeof pageWin.fetch === "function") {
        const origFetch = pageWin.fetch;
        pageWin.fetch = function (...args) {
          const p = origFetch.apply(this, args);
          p.then((res) => {
            try {
              if (!res || !res.ok || !res.url) return;
              const ct = (res.headers && res.headers.get("content-type")) || "";
              const cl = Number((res.headers && res.headers.get("content-length")) || 0);
              const maybeManifest =
                /mpegurl|dash\+xml|text\/plain|octet-stream|application\/xml|text\/xml/i.test(ct) ||
                !ct ||
                classifyMedia(res.url) !== null;
              if (!maybeManifest || (cl > 0 && cl > 512 * 1024)) return;
              readManifestHead(res, 4096)
                .then((txt) => inspectManifestContent(res.url, ct, txt))
                .catch(() => {});
            } catch (_) {}
          }).catch(() => {});
          return p;
        };
      }
    } catch (_) {}

    try {
      if (pageWin.XMLHttpRequest && pageWin.XMLHttpRequest.prototype) {
        const origOpen = pageWin.XMLHttpRequest.prototype.open;
        const origSend = pageWin.XMLHttpRequest.prototype.send;
        pageWin.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
          this._mpvReqUrl = typeof url === "string" ? url : String(url || "");
          return origOpen.call(this, method, url, ...rest);
        };
        pageWin.XMLHttpRequest.prototype.send = function (...args) {
          this.addEventListener("load", function () {
            try {
              const finalUrl = this.responseURL || this._mpvReqUrl;
              const ct = this.getResponseHeader("content-type") || "";
              if (this.responseType === "" || this.responseType === "text") {
                const txt = typeof this.responseText === "string" ? this.responseText : "";
                if (txt.length > 0 && txt.length <= 512 * 1024) {
                  inspectManifestContent(finalUrl, ct, txt);
                }
              } else if (/mpegurl|dash\+xml/i.test(ct)) {
                inspectManifestContent(finalUrl, ct, "");
              }
            } catch (_) {}
          });
          return origSend.apply(this, args);
        };
      }
    } catch (_) {}

    if (typeof PerformanceObserver === "function") {
      try {
        const po = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry && entry.name) reportStream(entry.name);
          }
        });
        po.observe({ type: "resource", buffered: true });
      } catch (_) {}
    }

    function scanVideoTags() {
      document.querySelectorAll("video, video source").forEach((el) => {
        const rawSrc = el.currentSrc || el.src || el.getAttribute("src");
        if (!rawSrc || rawSrc.startsWith("blob:") || rawSrc.startsWith("data:")) return;
        let resolved = "";
        try {
          resolved = new URL(rawSrc, window.location.href).href;
        } catch (_) {
          return;
        }
        const info = classifyMedia(resolved) || { kind: "VIDEO", priority: 1 };
        reportStream(resolved, info);
      });
    }

    let videoScanTimer = null;
    function scheduleScanVideoTags() {
      if (videoScanTimer !== null) return;
      videoScanTimer = setTimeout(() => {
        videoScanTimer = null;
        scanVideoTags();
      }, 100);
    }

    function mutationTouchesMedia(mutations) {
      for (const m of mutations) {
        if (m.type === "attributes") {
          const tag = m.target && m.target.tagName;
          if (tag === "VIDEO" || tag === "SOURCE") return true;
        } else if (m.addedNodes) {
          for (const node of m.addedNodes) {
            if (!node || node.nodeType !== 1) continue;
            if (node.tagName === "VIDEO" || node.tagName === "SOURCE") return true;
            if (node.querySelector && node.querySelector("video, source")) return true;
          }
        }
      }
      return false;
    }

    document.addEventListener("loadstart", scanVideoTags, true);
    document.addEventListener("loadedmetadata", scanVideoTags, true);

    window.addEventListener("DOMContentLoaded", () => {
      scanVideoTags();
      const mo = new MutationObserver((mutations) => {
        if (mutationTouchesMedia(mutations)) scheduleScanVideoTags();
      });
      mo.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src"],
      });
    });
  }

  if (!IS_TOP) return;

  // 2. Top window UI (IDM-style anchored pill + spinner) & localhost bridge
  let hoveredLink = null;
  let detectedStream = null;
  let sourceIframeEl = null;
  let trackedPlayerIframe = null;
  let trackedPlayerSrc = "";
  let btnState = "idle"; // "idle" | "detecting" | "launching" | "sent" | "error"
  let stateResetTimer = null;
  let activeThumbEl = null;
  let activeThumbUrl = "";
  let activeThumbMatch = null;
  let activePlayerAnchor = null;
  let playerDocked = false;
  let playerIdleTimer = null;
  let lastPlayerMoveAt = 0;
  let thumbHideTimer = null;
  let thumbResetTimer = null;
  let thumbSettleTimers = [];
  const PLAYER_IDLE_HIDE_MS = 2500;
  const PLAYER_LEAVE_HIDE_MS = 350;
  const playerResizeObserver = typeof ResizeObserver === "function"
    ? new ResizeObserver(() => positionButton())
    : null;

  function revealPlayerPill(delayMs = PLAYER_IDLE_HIDE_MS) {
    const btn = document.getElementById("mpv-forwarder-btn");
    if (!btn || btn.style.display === "none") return;
    btn.classList.add("is-revealed");
    clearTimeout(playerIdleTimer);
    if (delayMs > 0) schedulePlayerPillHide(delayMs);
  }

  function schedulePlayerPillHide(delayMs = PLAYER_IDLE_HIDE_MS) {
    clearTimeout(playerIdleTimer);
    playerIdleTimer = setTimeout(() => {
      const btn = document.getElementById("mpv-forwarder-btn");
      if (!btn) return;
      if (btn.matches(":hover") || btn.matches(":focus-visible") || menu || cancelDrag || btnState !== "idle") {
        return;
      }
      btn.classList.remove("is-revealed");
      if (guideOwner === btn) hideGuide();
    }, delayMs);
  }

  function setObservedPlayer(anchor) {
    if (activePlayerAnchor === anchor) return;
    if (playerResizeObserver) {
      if (activePlayerAnchor) playerResizeObserver.unobserve(activePlayerAnchor);
      if (anchor) playerResizeObserver.observe(anchor);
    }
    activePlayerAnchor = anchor;
    if (anchor) revealPlayerPill(PLAYER_IDLE_HIDE_MS);
  }

  function syncToastOffset(docked) {
    playerDocked = docked;
    const toast = document.getElementById("mpv-forwarder-toast");
    if (toast) toast.classList.toggle("has-docked-pill", docked);
  }

  function showToast(text, isError = false) {
    let el = document.getElementById("mpv-forwarder-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "mpv-forwarder-toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.toggle("is-error", isError);
    el.classList.toggle("has-docked-pill", playerDocked);
    el.classList.add("show");
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove("show"), isError ? 4000 : 2400);
  }

  function pauseForHandoff() {
    const anchor = findPlayerAnchor() || document.querySelector("video");
    if (!anchor || anchor.tagName === "IFRAME") return;
    const videos = anchor.tagName === "VIDEO" ? [anchor] : Array.from(anchor.querySelectorAll("video"));
    const video = videos.find(v => !v.paused && !v.ended && v.getClientRects().length) ||
      videos.find(v => v.getClientRects().length) || videos[0];
    if (!video || video.ended) return;

    const { currentTime, duration } = video;
    if (!video.paused) video.pause();
    if (!Number.isFinite(currentTime) || currentTime < 0 ||
        !Number.isFinite(duration) || currentTime >= duration) return;

    // Live DVR windows and ad players can also report finite durations.
    const { hostname, pathname } = window.location;
    if (isYouTubeHost(hostname) && video.closest(".ad-showing, .ad-interrupting, .ytp-live")) return;
    if (isTwitchHost(hostname)) {
      if (!/^\/videos\/\d+\/?$/.test(pathname) && !pathname.includes("/clip/") && !hostname.startsWith("clips.")) return;
      if (document.querySelector('[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]')) return;
    }
    if (isKickHost(hostname) && /^\/[^/]+\/?$/.test(pathname)) return;
    return Math.round(currentTime * 1000) / 1000;
  }

  function setButtonState(newState) {
    btnState = newState;
    ensureFloatingButton();
  }

  // Only visible watch pages and deliberate pill hovers speculate. Never send
  // a page URL, cookies or a timestamp with a background request.
  let navigationTimer, hoverTimer, currentWatchId;
  const recentlyRequested = new Map();

  function watchId(url) {
    const page = new URL(url);
    if (!isYouTubeHost(page.hostname) || page.pathname !== "/watch") return null;
    const id = page.searchParams.get("v");
    return /^[\w-]{11}$/.test(id || "") ? id : null;
  }

  function prefetch(id, hover = false) {
    if (!id || document.hidden || typeof GM_xmlhttpRequest !== "function") return;
    const key = hover ? "hover-" + id : id;
    if (Date.now() - (recentlyRequested.get(key) || 0) < 60000) return;
    if (id === watchId(location.href) &&
        document.querySelector("#movie_player.ytp-live, #movie_player.ytp-offline, ytd-watch-flexy[is-live]")) return;
    recentlyRequested.set(key, Date.now());
    if (recentlyRequested.size > 16) recentlyRequested.delete(recentlyRequested.keys().next().value);
    GM_xmlhttpRequest({
      method: "POST", url: `${BRIDGE_ORIGIN}/yt/prefetch`,
      headers: { "Content-Type": "application/json", "X-MPV-Bridge": "1" },
      data: JSON.stringify({ videoId: id, hover }), timeout: 2000,
    });
  }

  function scheduleWatch() {
    const id = watchId(location.href);
    if (currentWatchId === id && !document.hidden) return;
    clearTimeout(navigationTimer);
    currentWatchId = document.hidden ? null : id;
    if (currentWatchId) navigationTimer = setTimeout(() => {
      if (id === watchId(location.href)) prefetch(id);
    }, 650);
  }

  function onPillHover(btn, getUrl) {
    if (!isYouTubeHost(location.hostname)) return;
    btn.addEventListener("mouseenter", () => {
      const url = getUrl();
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        if (url && url === getUrl() && btn.matches(":hover")) prefetch(watchId(url), true);
      }, 180);
    });
    btn.addEventListener("mouseleave", () => clearTimeout(hoverTimer));
  }

  if (isYouTubeHost(location.hostname)) {
    window.addEventListener("DOMContentLoaded", scheduleWatch);
    window.addEventListener("yt-navigate-finish", scheduleWatch);
    document.addEventListener("visibilitychange", scheduleWatch);
  }

  const gestureKey = "mpv_button_gestures";
  let gestures = typeof GM_getValue !== "function" || GM_getValue(gestureKey, true) !== false;
  if (typeof GM_registerMenuCommand === "function" && typeof GM_setValue === "function") {
    GM_registerMenuCommand("Toggle mpv button gestures", () => {
      hideGuide();
      gestures = !gestures;
      GM_setValue(gestureKey, gestures);
      showToast("mpv gestures " + (gestures ? "enabled" : "disabled"));
    });
  }

  const selected = new Map();
  let menu, tray, cancelDrag;
  // Mirror the recording routes accepted by mpv-handler/playback.ts.
  function isRecording(page) {
    const { hostname: host, pathname: path } = page;
    if (/^(?:(?:www|m)\.)?twitch\.tv$/.test(host) &&
        /^\/(?:videos\/\d+|[\w-]+\/clip\/[\w-]+)\/?$/.test(path)) return true;
    if (host === "clips.twitch.tv") return /^\/[\w-]+\/?$/.test(path);
    if (/^(?:(?:www|m)\.)?kick\.com$/.test(host)) {
      return /^\/[\w-]+\/(?:videos|clips)\/[\w-]+\/?$/.test(path) ||
        (/^\/[\w-]+(?:\/clips)?\/?$/.test(path) && /^clip_[\w-]+$/.test(page.searchParams.get("clip") || ""));
    }
    if (host === "v.redd.it") return /^\/[\w-]+\/?$/.test(path);
    if (/(?:^|\.)reddit\.com$/.test(host)) return /^\/(?:(?:r|user)\/[\w-]+\/)?comments\/[a-z0-9]+(?:\/|$)/i.test(path);
    return /(?:^|\.)(?:x|twitter)\.com$/.test(host) && /^\/(?:\w+|i\/web)\/status\/\d+(?:\/|$)/.test(path);
  }

  function queueId(url) {
    if (typeof url !== "string") return null;
    let page;
    try { page = new URL(url); } catch (_) { return null; }
    if (!/^https?:$/.test(page.protocol) || page.username || page.password || page.port) return null;
    if (isRecording(page)) return page.origin + page.pathname + "?clip=" + (page.searchParams.get("clip") || "");
    if (/^(?:www\.)?youtu\.be$/i.test(page.hostname)) {
      return page.pathname.match(/^\/([\w-]{11})(?:\/|$)/)?.[1] || null;
    }
    if (!isYouTubeHost(page.hostname)) return null;
    return watchId(url) ||
      page.pathname.match(/^\/shorts\/([\w-]{11})(?:\/|$)/)?.[1] ||
      page.pathname.match(/^\/live\/([\w-]{11})(?:\/|$)/)?.[1] ||
      null;
  }

  function toggleSelection(target) {
    const id = queueId(target);
    if (!id) {
      showToast("Select a video or clip instead of a live channel or captured stream", true);
      return;
    }
    if (selected.has(id)) {
      selected.delete(id);
      showToast(`Deselected (${selected.size} selected)`);
    } else if (selected.size < 50) {
      selected.set(id, target);
      showToast(`Selected (${selected.size} in batch)`);
    } else {
      showToast("Select up to 50 videos", true);
    }
    renderSelection();
  }

  function closeMenu() {
    if (!menu) return;
    menu.remove();
    menu = null;
    schedulePlayerPillHide(1200);
  }
  document.addEventListener("pointerdown", e => {
    if (menu && !menu.contains(e.target)) closeMenu();
  }, true);
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && cancelDrag) {
      cancelDrag();
      e.stopPropagation();
    } else if (menu && e.key === "Escape") {
      e.stopPropagation();
      closeMenu();
    }
  }, true);
  window.addEventListener("yt-navigate-start", closeMenu);

  function option(panel, title, handler, shortcut = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = title;
    if (shortcut) {
      const hint = document.createElement("small");
      hint.textContent = shortcut;
      button.appendChild(hint);
    }
    button.addEventListener("click", e => {
      e.stopPropagation();
      closeMenu();
      handler();
    });
    panel.appendChild(button);
    return button;
  }

  function renderSelection() {
    tray?.remove();
    if (!selected.size) return;
    tray = document.createElement("div");
    tray.id = "mpv-selection";
    const count = document.createElement("strong");
    count.textContent = selected.size + " selected";
    tray.appendChild(count);
    function submit(action) {
      const snapshot = [...selected];
      const [first, ...items] = snapshot.map(([, url]) => url);
      sendToMpv(first, { action, items, fromThumb: true, onSuccess() {
        for (const [id, url] of snapshot) if (selected.get(id) === url) selected.delete(id);
        renderSelection();
      } });
    }
    option(tray, "Play selected", () => submit("play"));
    option(tray, "Append", () => submit("append"));
    option(tray, "Clear", () => { selected.clear(); renderSelection(); });
    document.body.appendChild(tray);
  }

  // The guide, menu, pill drag, and thumbnail/link drag-drop share the same VOZ vertical-first bindings.
  const shortcuts = [
    { id: "play", label: "Play in mpv", click: "Click", arrow: "↑" },
    { id: "append", label: "Append to queue", click: "Shift + click", arrow: "↓" },
    { id: "audio", label: "Audio only", click: "Alt + click", arrow: "→" },
    { id: "select", label: "Select video", click: "Menu", arrow: "←" },
    { id: "new", label: "Separate player", click: "Ctrl + click" },
    { id: "options", label: "More options", click: "Right-click" },
  ];
  function clickAction(e) {
    return e.shiftKey ? "append" : e.ctrlKey ? "new" : e.altKey ? "audio" : "play";
  }
  function dragAction(start, e) {
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 32) return null;
    const arrow = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "→" : "←") : (dy < 0 ? "↑" : "↓");
    return shortcuts.find(s => s.arrow === arrow);
  }

  let guideTimer, guide, guideOwner;
  function hideGuide() {
    clearTimeout(guideTimer);
    guideOwner?.removeAttribute("aria-describedby");
    guideOwner = null;
    guide?.remove();
    guide = null;
  }
  function positionGuide(left, top, above) {
    const x = Math.min(left, innerWidth - guide.offsetWidth - 8);
    const y = top + guide.offsetHeight <= innerHeight - 8 ? top : above - guide.offsetHeight;
    guide.style.left = Math.max(8, x) + "px";
    guide.style.top = Math.max(8, y) + "px";
  }
  function highlightAction(e) {
    if (!guide || guide.classList.contains("dragging")) return;
    for (const row of guide.querySelectorAll("[data-action]")) {
      row.classList.toggle("active", row.dataset.action === clickAction(e));
    }
  }
  function showGuide(btn, target, e) {
    hideGuide();
    if (!target || menu || cancelDrag || !btn.getClientRects().length ||
        btn.classList.contains("is-offscreen") ||
        (btn.id === "mpv-forwarder-btn" && btnState === "detecting")) return;
    guideOwner = btn;
    guide = document.createElement("div");
    guide.id = "mpv-guide";
    guide.setAttribute("role", "tooltip");
    btn.setAttribute("aria-describedby", guide.id);
    const id = queueId(target);
    const canQueue = Boolean(id);
    for (const s of [{label:"Action", click:"Mouse", arrow:"Drag"}, ...shortcuts]) {
      if ((s.id === "append" || s.id === "select") && !canQueue) continue;
      const row = document.createElement("div");
      if (s.id) row.dataset.action = s.id;
      const label = s.id === "select" && selected.has(id) ? "Deselect video" : s.label;
      for (const value of [label, s.click, ...(gestures ? [s.arrow || "—"] : [])]) {
        const cell = document.createElement("span");
        cell.textContent = value;
        row.appendChild(cell);
      }
      guide.appendChild(row);
    }
    document.body.appendChild(guide);
    const r = btn.getBoundingClientRect();
    const guideLeft = r.right >= guide.offsetWidth + 8 ? r.right - guide.offsetWidth : r.left;
    positionGuide(guideLeft, r.bottom + 8, r.top - 8);
    highlightAction(e);
  }
  function previewDrag(action, e, target) {
    if (!action) return hideGuide();
    if (!guide) {
      guide = document.createElement("div");
      guide.id = "mpv-guide";
      guide.className = "dragging";
      document.body.appendChild(guide);
    }
    const id = queueId(target);
    let label = action.label;
    if (action.id === "append" && !id) label = "Queue unavailable";
    else if (action.id === "select") label = !id ? "Select unavailable" : selected.has(id) ? "Deselect video" : "Select video";
    if (guide.dataset.action !== action.id || guide.dataset.label !== label) {
      guide.dataset.action = action.id;
      guide.dataset.label = label;
      guide.textContent = action.arrow + "  " + label + "   ·   Esc to cancel";
    }
    positionGuide(e.clientX + 14, e.clientY + 18, e.clientY - 12);
  }
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") hideGuide();
    else highlightAction(e);
  }, true);
  document.addEventListener("keyup", highlightAction, true);
  for (const event of ["scroll", "resize", "blur", "yt-navigate-start"]) {
    window.addEventListener(event, () => { cancelDrag?.(); hideGuide(); });
  }

  function bindPlayback(btn, getTarget, launch) {
    let start, suppress = false;
    btn.addEventListener("mouseenter", e => {
      if (start || menu) return;
      hideGuide();
      guideTimer = setTimeout(() => showGuide(btn, getTarget(), e), 450);
    });
    btn.addEventListener("mouseleave", () => { if (!start) hideGuide(); });
    btn.addEventListener("focus", e => {
      if (btn.matches(":focus-visible")) showGuide(btn, getTarget(), e);
    });
    btn.addEventListener("blur", hideGuide);
    function run(target, action, audio = false) {
      hideGuide();
      if (!target) return;
      if (action === "select") {
        toggleSelection(target);
        return;
      }
      if (action === "append" && !queueId(target)) {
        showToast("Only video and clip links can be queued", true);
        return;
      }
      launch(target, { action: action === "audio" ? "play" : action,
        quality: audio || action === "audio" ? "audio" : undefined });
    }
    function open(target, x, y) {
      hideGuide();
      closeMenu();
      if (!target) return;
      const id = queueId(target);
      menu = document.createElement("div");
      menu.id = "mpv-options";
      menu.setAttribute("aria-label", "mpv playback options");
      for (const s of shortcuts) {
        if (s.id === "options" || s.id === "select" || (s.id === "append" && !id)) continue;
        const hint = s.click + (gestures && s.arrow ? "  ·  Drag " + s.arrow : "");
        option(menu, s.label, () => run(target, s.id), hint);
      }
      if (id) {
        option(menu, selected.has(id) ? "Deselect video" : "Select video", () => toggleSelection(target), gestures ? "Drag ←" : "");
      }
      document.body.appendChild(menu);
      menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 8)) + "px";
      menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 8)) + "px";
      menu.firstChild.focus({ preventScroll: true });
    }
    btn.addEventListener("contextmenu", e => {
      e.preventDefault();
      e.stopPropagation();
      open(getTarget(), e.clientX, e.clientY);
    });
    btn.addEventListener("pointerdown", e => {
      hideGuide();
      suppress = false;
      if (!gestures || e.button !== 0 || e.pointerType !== "mouse" || e.altKey || e.ctrlKey || e.shiftKey) return;
      start = { x: e.clientX, y: e.clientY, target: getTarget() };
      cancelDrag = () => { hideGuide(); start = null; suppress = true; cancelDrag = null; };
      btn.setPointerCapture(e.pointerId);
    });
    const cancel = () => { if (start) cancelDrag?.(); };
    btn.addEventListener("pointercancel", cancel);
    btn.addEventListener("lostpointercapture", cancel);
    btn.addEventListener("pointermove", e => {
      if (start) previewDrag(dragAction(start, e), e, start.target);
    });
    btn.addEventListener("pointerup", e => {
      if (!start || e.button !== 0) return;
      const { target } = start;
      const action = dragAction(start, e);
      hideGuide();
      cancelDrag = null;
      start = null;
      if (!action) return;
      suppress = true;
      if (action.id === "options") open(target, e.clientX, e.clientY);
      else run(target, action.id);
    });
    btn.addEventListener("click", e => {
      e.preventDefault();
      e.stopPropagation();
      if (suppress && e.detail) { suppress = false; return; }
      run(getTarget(), clickAction(e), e.altKey && !e.shiftKey);
    });
  }

  // 2b. VOZ-style direct drag-drop gesture on video thumbnails and supported media links
  const TWITCH_RESERVED = new Set([
    "directory", "following", "browse", "videos", "downloads", "jobs", "p", "u",
    "settings", "subscriptions", "inventory", "wallet", "drops", "search",
    "turbo", "login", "signup", "moderator", "popout", "messages", "friends",
  ]);
  const KICK_RESERVED = new Set([
    "browse", "categories", "following", "search", "settings", "dashboard",
    "terms-of-service", "privacy-policy", "community-guidelines", "dmca-policy",
    "help", "about", "auth", "login", "register", "transactions", "subscriptions", "profile",
  ]);

  function isSupportedMediaUrl(rawUrl, linkEl = null) {
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return false;
    if (classifyMedia(rawUrl)) return true;
    let u;
    try { u = new URL(rawUrl); } catch (_) { return false; }
    const h = u.hostname;
    const p = u.pathname;
    if (isYouTubeHost(h)) {
      return Boolean(watchId(rawUrl)) || /^\/shorts\/[\w-]{11}(?:\/|$)/.test(p) || /^\/live\/[\w-]{11}(?:\/|$)/.test(p);
    }
    if (/^(?:www\.)?youtu\.be$/i.test(h)) return /^\/[\w-]{11}(?:\/|$)/.test(p);
    if (isTwitchHost(h)) {
      const segs = p.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      if (segs.length === 0) return false;
      if (segs[0] === "videos" && /^\d+$/.test(segs[1] || "")) return true;
      if (segs[1] === "clip" || h.startsWith("clips.")) return true;
      return segs.length === 1 && !TWITCH_RESERVED.has(segs[0].toLowerCase());
    }
    if (isKickHost(h)) {
      const segs = p.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      if (segs.length === 0) return false;
      if (KICK_RESERVED.has(segs[0].toLowerCase())) return false;
      return segs.length === 1 || segs[1] === "videos" || segs[1] === "clips";
    }
    if (/(?:^|\.)v\.redd\.it$/i.test(h)) return true;
    if (/(?:^|\.)reddit\.com$/i.test(h) && p.includes("/comments/")) {
      if (!/(?:^|\.)reddit\.com$/i.test(location.hostname)) return true;
      return Boolean(
        linkEl && (
          linkEl.querySelector("video") ||
          linkEl.closest('[data-domain="v.redd.it"], shreddit-post[post-type="video"]')
        )
      );
    }
    if (/(?:^|\.)(?:x|twitter)\.com$/i.test(h) && p.includes("/status/")) {
      if (!/(?:^|\.)(?:x|twitter)\.com$/i.test(location.hostname)) return true;
      const card = linkEl && linkEl.closest('article, [role="listitem"], [data-testid="tweet"]');
      return Boolean(card && card.querySelector('video, [data-testid="videoPlayer"], [aria-label="Video"]'));
    }
    return false;
  }

  function resolveDraggableMediaUrl(rawTarget) {
    const el = rawTarget && rawTarget.nodeType === 1 ? rawTarget : rawTarget?.parentElement;
    if (!el || !el.closest) return null;
    if (el.closest('#mpv-forwarder-btn, #mpv-thumb-btn, #mpv-options, #mpv-selection, #mpv-guide, input, textarea, [contenteditable="true"]')) {
      return null;
    }
    if (el.closest('#movie_player, #shorts-player, .video-player, [data-a-target="video-player"], #video-holder')) {
      return null;
    }
    if (isYouTubeHost(window.location.hostname)) {
      const preview = el.closest("ytd-video-preview, #video-preview") || el.closest("#inline-preview-player");
      if (preview) {
        if (el.closest("button, .ytp-progress-bar, .ytp-progress-bar-container, .ytInlinePlayerControlsTopRightControls")) {
          return null;
        }
        const previewLink = preview.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
        const url = (previewLink && previewLink.href) || activeThumbUrl;
        return isSupportedMediaUrl(url, previewLink) ? url : null;
      }
    }
    const link = el.closest("a[href]");
    if (!link) return null;
    return isSupportedMediaUrl(link.href, link) ? link.href : null;
  }

  function executeLinkDragAction(url, actionId) {
    if (!url) return;
    if (actionId === "select") {
      toggleSelection(url);
      return;
    }
    if (actionId === "append" && !queueId(url)) {
      showToast("Only video and clip links can be queued", true);
      return;
    }
    sendToMpv(url, {
      action: actionId === "audio" ? "play" : actionId,
      quality: actionId === "audio" ? "audio" : undefined,
      fromThumb: true,
    });
  }

  let linkDrag = null;
  let inlinePreviewDrag = null;
  let suppressPreviewClickUntil = 0;

  function clearLinkDrag() {
    linkDrag = null;
    hideGuide();
  }

  function isDropInputTarget(target) {
    const el = target && target.nodeType === 1 ? target : target?.parentElement;
    if (!el) return false;
    const tag = el.tagName || "";
    return tag === "INPUT" || tag === "TEXTAREA" || Boolean(el.isContentEditable);
  }

  document.addEventListener("dragstart", (e) => {
    if (!gestures || e.altKey || e.ctrlKey || e.shiftKey) return;
    const raw = e.target;
    const el = raw && raw.nodeType === 1 ? raw : raw?.parentElement;
    if (!el) return;
    // Preserve dragging highlighted text selections
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
      const draggedSelected = typeof sel.containsNode === "function"
        ? sel.containsNode(raw, true)
        : raw?.nodeType === 3;
      if (draggedSelected) return;
    }
    const url = resolveDraggableMediaUrl(el);
    if (!url) return;
    inlinePreviewDrag = null;
    hideGuide();
    closeMenu();
    hideThumbButton();
    linkDrag = { x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, url };
    cancelDrag = () => { clearLinkDrag(); cancelDrag = null; };
    if (e.dataTransfer) {
      try { e.dataTransfer.effectAllowed = "all"; } catch (_) {}
    }
  }, true);

  document.addEventListener("dragover", (e) => {
    if (!linkDrag) return;
    if (isDropInputTarget(e.target)) {
      hideGuide();
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) {
      try { e.dataTransfer.dropEffect = "link"; } catch (_) {}
    }
    if (e.clientX || e.clientY) {
      linkDrag.lastX = e.clientX;
      linkDrag.lastY = e.clientY;
    }
    const pos = (e.clientX || e.clientY) ? e : { clientX: linkDrag.lastX, clientY: linkDrag.lastY };
    previewDrag(dragAction(linkDrag, pos), pos, linkDrag.url);
  }, true);

  document.addEventListener("drop", (e) => {
    if (!linkDrag) return;
    if (isDropInputTarget(e.target)) {
      clearLinkDrag();
      cancelDrag = null;
      return;
    }
    const drag = linkDrag;
    const pos = (e.clientX || e.clientY) ? e : { clientX: drag.lastX, clientY: drag.lastY };
    const action = dragAction(drag, pos);
    clearLinkDrag();
    cancelDrag = null;
    e.preventDefault();
    e.stopPropagation();
    if (action) executeLinkDragAction(drag.url, action.id);
  }, true);

  document.addEventListener("dragend", () => {
    if (!linkDrag) return;
    clearLinkDrag();
    cancelDrag = null;
  }, true);

  // Fallback for YouTube inline hover preview video surface where native dragstart may not fire
  if (isYouTubeHost(window.location.hostname)) {
    let suppressClickTimer = null;

    document.addEventListener("pointerdown", (e) => {
      if (!gestures || e.button !== 0 || e.pointerType !== "mouse" || e.altKey || e.ctrlKey || e.shiftKey) return;
      const el = e.target && e.target.nodeType === 1 ? e.target : e.target?.parentElement;
      if (!el || el.closest("#mpv-thumb-btn, #mpv-forwarder-btn, #mpv-options, #mpv-selection, button, [role='button'], .ytp-progress-bar, .ytp-progress-bar-container, .ytInlinePlayerControlsTopRightControls")) {
        return;
      }
      const preview = el.closest("ytd-video-preview, #video-preview") || el.closest("#inline-preview-player");
      if (!preview) return;
      if (!el.closest("#inline-preview-player, #player-container, ytd-player, video")) return;
      const url = resolveDraggableMediaUrl(preview);
      if (!url) return;
      inlinePreviewDrag = { x: e.clientX, y: e.clientY, url, moved: false };
      cancelDrag = () => { hideGuide(); inlinePreviewDrag = null; cancelDrag = null; };
    }, true);

    document.addEventListener("pointermove", (e) => {
      if (!inlinePreviewDrag) return;
      if (linkDrag) {
        inlinePreviewDrag = null;
        return;
      }
      const action = dragAction(inlinePreviewDrag, e);
      if (action) {
        inlinePreviewDrag.moved = true;
        hideThumbButton();
        window.getSelection?.()?.removeAllRanges();
      }
      previewDrag(action, e, inlinePreviewDrag.url);
    }, true);

    document.addEventListener("pointercancel", () => {
      if (!inlinePreviewDrag) return;
      inlinePreviewDrag = null;
      cancelDrag = null;
      hideGuide();
    }, true);

    document.addEventListener("pointerup", (e) => {
      if (!inlinePreviewDrag || e.button !== 0) return;
      const drag = inlinePreviewDrag;
      inlinePreviewDrag = null;
      cancelDrag = null;
      const action = dragAction(drag, e);
      hideGuide();
      if (!action) return;
      if (drag.moved) window.getSelection?.()?.removeAllRanges();
      suppressPreviewClickUntil = Date.now() + 120;
      clearTimeout(suppressClickTimer);
      suppressClickTimer = setTimeout(() => { suppressPreviewClickUntil = 0; }, 120);
      executeLinkDragAction(drag.url, action.id);
    }, true);

    document.addEventListener("click", (e) => {
      if (Date.now() < suppressPreviewClickUntil) {
        suppressPreviewClickUntil = 0;
        clearTimeout(suppressClickTimer);
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  function sendCurrentPlayer() {
    const stream = !isNativeExtractorHost(location.hostname) && detectedStream;
    sendToMpv(stream || location.href, { handoff: true });
  }

  function sendToMpv(target, options = {}) {
    if (typeof GM_xmlhttpRequest !== "function") {
      setButtonState("error");
      showToast("GM_xmlhttpRequest missing — check @grant headers in userscript", true);
      return;
    }
    const isObj = typeof target === "object" && target !== null;
    let url = isObj ? target.url : target;
    if (!url || !/^https?:\/\//i.test(url)) return;
    clearTimeout(hoverTimer);
    if (isYouTubeHost(location.hostname) && watchId(url) === currentWatchId) clearTimeout(navigationTimer);

    const startSeconds = options.handoff ? pauseForHandoff() : undefined;
    if (startSeconds !== undefined && !isObj && (isYouTubeHost(location.hostname) || isTwitchHost(location.hostname))) {
      // An extractor may otherwise seek back to a timestamp from the original link.
      const page = new URL(url);
      for (const key of ["t", "start", "time_continue"]) page.searchParams.delete(key);
      if (/^#t=/.test(page.hash)) page.hash = "";
      url = page.href;
    }
    if (!options.fromThumb) {
      clearTimeout(stateResetTimer);
      setButtonState("launching");
    }

    const body = {
      url,
      startSeconds,
      quality: options.quality,
      action: options.action === "play" ? undefined : options.action,
      items: options.items,
      referer: isObj && target.referer ? target.referer : "",
      ua: isObj && target.ua ? target.ua : "",
    };

    const label = isObj && target.kind ? `[${target.kind}] ` : "";
    const shortUrl = url.length > 54 ? url.slice(0, 51) + "..." : url;

    GM_xmlhttpRequest({
      method: "POST",
      url: BRIDGE_URL,
      headers: {
        "Content-Type": "application/json",
        "X-MPV-Bridge": "1",
      },
      data: JSON.stringify(body),
      timeout: 10000,
      onload(res) {
        let parsed = null;
        try {
          parsed = JSON.parse(res.responseText || "{}");
        } catch (_) {}
        if (res.status >= 200 && res.status < 300 && (!parsed || parsed.ok !== false)) {
          if (!options.fromThumb) {
            setButtonState("sent");
            stateResetTimer = setTimeout(() => setButtonState("idle"), 2000);
          }
          showToast(parsed?.appended ? `Added ${parsed.appended} to mpv queue` :
            parsed?.duplicate ? "Already launching in mpv" : `Launched mpv ${label}${shortUrl}`);
          if (typeof options.onSuccess === "function") options.onSuccess();
        } else {
          const detail = (parsed && parsed.error) || `HTTP ${res.status}`;
          if (!options.fromThumb) {
            setButtonState("error");
            stateResetTimer = setTimeout(() => setButtonState("idle"), 4000);
          }
          showToast(`mpv bridge error: ${detail}`, true);
          if (typeof options.onError === "function") options.onError();
        }
      },
      onerror() {
        if (!options.fromThumb) {
          setButtonState("error");
          stateResetTimer = setTimeout(() => setButtonState("idle"), 4000);
        }
        showToast("mpv bridge offline — run mpv-handler\\restart-bridge.bat", true);
        if (typeof options.onError === "function") options.onError();
      },
      ontimeout() {
        if (!options.fromThumb) {
          setButtonState("error");
          stateResetTimer = setTimeout(() => setButtonState("idle"), 3500);
        }
        showToast(`mpv bridge timed out on ${BRIDGE_ORIGIN.replace(/^https?:\/\//, "")}`, true);
        if (typeof options.onError === "function") options.onError();
      },
    });
  }

  function findIframeByWindow(win) {
    if (!win) return null;
    for (const iframe of document.querySelectorAll("iframe")) {
      try {
        if (iframe.contentWindow === win) return iframe;
      } catch (_) {}
    }
    return null;
  }

  function findLargestPlayerIframe() {
    let best = null;
    let bestArea = 0;
    for (const el of document.querySelectorAll("iframe")) {
      const r = el.getBoundingClientRect();
      if (r.width < 240 || r.height < 140) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  function checkPlayerServerSwitch() {
    if (isNativeExtractorHost(window.location.hostname)) return;
    const iframe = findLargestPlayerIframe();
    if (!iframe) return;
    const currentSrc = iframe.getAttribute("src") || iframe.src || "";
    const iframeSwapped = trackedPlayerIframe && trackedPlayerIframe !== iframe;
    const srcChanged = trackedPlayerIframe === iframe && currentSrc && currentSrc !== trackedPlayerSrc;
    if (iframeSwapped || srcChanged) {
      trackedPlayerIframe = iframe;
      trackedPlayerSrc = currentSrc;
      sourceIframeEl = iframe;
      detectedStream = null;
      clearTimeout(stateResetTimer);
      setButtonState("detecting");
      showToast("Server changed — click Play to detect new stream");
    } else if (!trackedPlayerIframe) {
      trackedPlayerIframe = iframe;
      trackedPlayerSrc = currentSrc;
    }
  }

  function handleIncomingStream(data, sourceWindow) {
    if (!data || !data.url) return;
    const isNewServer = !detectedStream || detectedStream.frameOrigin !== data.frameOrigin;
    if (isNewServer || data.priority >= detectedStream.priority) {
      detectedStream = data;
      const matched = findIframeByWindow(sourceWindow);
      if (matched) {
        sourceIframeEl = matched;
        trackedPlayerIframe = matched;
        trackedPlayerSrc = matched.getAttribute("src") || matched.src || "";
      }
      clearTimeout(stateResetTimer);
      btnState = "idle";
      ensureFloatingButton();
      if (isNewServer) {
        showToast(`Detected ${data.kind} stream — ready for mpv`);
      }
    }
  }

  window.addEventListener("message", (e) => {
    if (e.data && e.data.type === MSG_TYPE) {
      handleIncomingStream(e.data, e.source);
    }
  });
  window.addEventListener(MSG_TYPE, (e) => handleIncomingStream(e.detail, null));

  // 3. YouTube/Twitch/Kick thumbnail hover pill (single floating overlay — zero per-card DOM bloat)
  function ensureThumbButton() {
    if (!document.body) return null;
    let btn = document.getElementById("mpv-thumb-btn");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "mpv-thumb-btn";
      onPillHover(btn, () => activeThumbUrl);
      btn.type = "button";
      btn.setAttribute("aria-label", "Play this video in mpv");
      setButtonNodes(btn, "mpv-play", "mpv", "▶");

      btn.addEventListener("mouseenter", () => clearTimeout(thumbHideTimer));
      btn.addEventListener("mouseleave", () => scheduleHideThumbButton());
      bindPlayback(btn, () => activeThumbUrl, (target, options) => {

        clearTimeout(thumbResetTimer);
        btn.classList.remove("is-sent", "is-error");
        btn.classList.add("is-launching");
        setButtonNodes(btn, "mpv-spin", "mpv...");
        positionThumbButton();

        sendToMpv(target, {
          ...options,
          fromThumb: true,
          onSuccess() {
            btn.classList.remove("is-launching");
            btn.classList.add("is-sent");
            setButtonNodes(btn, null, "✓ mpv");
            positionThumbButton();
            thumbResetTimer = setTimeout(() => {
              btn.classList.remove("is-sent");
              setButtonNodes(btn, "mpv-play", "mpv", "▶");
              positionThumbButton();
            }, 1600);
          },
          onError() {
            btn.classList.remove("is-launching");
            btn.classList.add("is-error");
            setButtonNodes(btn, null, "✗ err");
            positionThumbButton();
            thumbResetTimer = setTimeout(() => {
              btn.classList.remove("is-error");
              setButtonNodes(btn, "mpv-play", "mpv", "▶");
              positionThumbButton();
            }, 2000);
          },
        });
      });

      document.body.appendChild(btn);
    }
    return btn;
  }

  function clearThumbSettleTimers() {
    while (thumbSettleTimers.length) clearTimeout(thumbSettleTimers.pop());
  }

  function hideThumbButton() {
    clearTimeout(thumbHideTimer);
    clearThumbSettleTimers();
    activeThumbEl = null;
    activeThumbUrl = "";
    activeThumbMatch = null;
    const btn = document.getElementById("mpv-thumb-btn");
    if (btn) {
      if (guideOwner === btn) hideGuide();
      btn.style.display = "none";
    }
  }

  function scheduleHideThumbButton() {
    clearTimeout(thumbHideTimer);
    thumbHideTimer = setTimeout(() => hideThumbButton(), 180);
  }

  function findThumbnailMatch(target) {
    if (!target || !target.closest) return null;
    const host = window.location.hostname;

    if (isYouTubeHost(host)) {
      if (target.closest("#movie_player, ytd-reel-video-renderer #player-container")) return null;
      const link = target.closest('a[href*="/watch?v="], a[href*="/shorts/"]');
      if (!link) return null;
      const isThumb =
        link.id === "thumbnail" ||
        Boolean(link.closest("ytd-thumbnail, ytd-video-preview, ytd-playlist-thumbnail, yt-thumbnail-view-model, ytm-shorts-lockup-view-model")) ||
        Boolean(link.querySelector("img, yt-image, yt-thumbnail-view-model, ytd-moving-thumbnail-renderer"));
      if (!isThumb) return null;
      const mediaEl = link.querySelector("yt-thumbnail-view-model, ytd-thumbnail, img") ||
        link.closest("yt-thumbnail-view-model, ytd-thumbnail") ||
        link;
      const mr = mediaEl.getBoundingClientRect();
      const r = mr.width >= 110 && mr.height >= 60 ? mr : link.getBoundingClientRect();
      if (r.width < 110 || r.height < 60 || r.bottom < 0 || r.top > window.innerHeight) return null;
      const isShortsCard =
        (link.pathname && link.pathname.startsWith("/shorts/")) ||
        Boolean(link.closest("ytm-shorts-lockup-view-model, ytd-reel-item-renderer"));
      return { el: link, mediaEl, url: link.href, rect: r, kind: isShortsCard ? "yt-shorts" : "yt-thumb" };
    }

    if (isTwitchHost(host)) {
      if (target.closest('.video-player, [data-a-target="video-player"]')) return null;
      const link = target.closest("a[href]");
      if (!link || !/^https?:\/\//i.test(link.href)) return null;
      let u;
      try { u = new URL(link.href); } catch (_) { return null; }
      if (!isTwitchHost(u.hostname)) return null;
      const segs = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      if (segs.length === 0) return null;
      const isVodOrClip = segs[0] === "videos" || segs[1] === "clip" || u.hostname.startsWith("clips.");
      const isLiveChannel = segs.length === 1 && !TWITCH_RESERVED.has(segs[0].toLowerCase());
      if (!isVodOrClip && !isLiveChannel) return null;
      const isThumb =
        link.getAttribute("data-a-target") === "preview-card-image-link" ||
        Boolean(link.querySelector("img, video, .tw-aspect, .tw-image"));
      if (!isThumb) return null;
      const r = link.getBoundingClientRect();
      if (r.width < 110 || r.height < 60 || r.bottom < 0 || r.top > window.innerHeight) return null;
      return { el: link, url: link.href, rect: r, kind: "top-right" };
    }

    if (isKickHost(host)) {
      if (target.closest('#video-holder, .video-js, [data-testid="video-player"]')) return null;
      const link = target.closest("a[href]");
      if (!link || !/^https?:\/\//i.test(link.href)) return null;
      let u;
      try { u = new URL(link.href); } catch (_) { return null; }
      if (!isKickHost(u.hostname)) return null;
      const segs = u.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
      if (segs.length === 0) return null;
      const first = segs[0].toLowerCase();
      if (KICK_RESERVED.has(first)) return null;
      const isVodOrClip = segs[1] === "videos" || segs[1] === "clips";
      const isLiveChannel = segs.length === 1;
      if (!isVodOrClip && !isLiveChannel) return null;
      const isThumb = Boolean(link.querySelector("img, video"));
      if (!isThumb) return null;
      const r = link.getBoundingClientRect();
      if (r.width < 110 || r.height < 60 || r.bottom < 0 || r.top > window.innerHeight) return null;
      return { el: link, url: link.href, rect: r, kind: "top-right" };
    }

    return null;
  }

  function isVisibleElement(el) {
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0.05;
  }

  function getYouTubeTopRightControls(match, rect) {
    if (match.kind !== "yt-thumb" && match.kind !== "yt-preview") return null;
    const root = match.kind === "yt-preview"
      ? match.el
      : (match.el.closest("ytd-thumbnail, yt-thumbnail-view-model, ytd-playlist-thumbnail, yt-lockup-view-model") || match.el);
    const selectors = match.kind === "yt-preview"
      ? ".ytInlinePlayerControlsTopRightControls, .ytInlinePlayerControlsTopRightControls button, .ytmMuteButtonButton, .ytmClosedCaptioningButtonButton, .ytp-inline-preview-controls, .ytp-inline-preview-ui button, .ytp-mute-button, .ytp-subtitles-button, #hover-overlays > *"
      : "#hover-overlays > *, ytd-thumbnail-overlay-toggle-button-renderer, yt-thumbnail-hover-overlay-toggle-actions-view-model button, yt-thumbnail-hover-overlay-toggle-actions-view-model toggle-button-view-model";
    let minLeft = Infinity;
    let maxRight = -Infinity;
    let maxBottom = -Infinity;
    let found = false;
    for (const el of root.querySelectorAll(selectors)) {
      if (!isVisibleElement(el)) continue;
      const cr = el.getBoundingClientRect();
      if (cr.width < 12 || cr.height < 12) continue;
      if (cr.top < rect.top - 4 || cr.top > rect.top + rect.height * 0.5) continue;
      if (cr.left < rect.left + rect.width * 0.5 || cr.right > rect.right + 8) continue;
      found = true;
      minLeft = Math.min(minLeft, cr.left);
      maxRight = Math.max(maxRight, cr.right);
      maxBottom = Math.max(maxBottom, cr.bottom);
    }
    if (found) return { left: minLeft, right: maxRight, bottom: maxBottom };

    // Only fall back on static thumbnails if a visible hover-overlay container with buttons exists
    if (match.kind === "yt-thumb" && !match.el.closest("ytd-playlist-thumbnail")) {
      const host = root.querySelector("#hover-overlays, yt-thumbnail-hover-overlay-toggle-actions-view-model");
      if (host && host.childElementCount > 0 && isVisibleElement(host)) {
        const hr = host.getBoundingClientRect();
        if (hr.width >= 16 && hr.height >= 16 && hr.left >= rect.left + rect.width * 0.5) {
          return { left: hr.left, right: hr.right, bottom: hr.bottom };
        }
      }
    }
    return null;
  }

  function positionThumbButton() {
    const btn = document.getElementById("mpv-thumb-btn");
    const match = activeThumbMatch;
    if (!btn || !match || btn.style.display === "none") return;

    const anchorEl = match.mediaEl && document.contains(match.mediaEl) ? match.mediaEl : match.el;
    if (!anchorEl?.isConnected) return hideThumbButton();
    const rect = anchorEl.getBoundingClientRect();
    if (rect.width < 110 || rect.height < 60 || rect.bottom <= 0 ||
        rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) return hideThumbButton();

    const isCompact = rect.width < 200 || rect.height < 115;
    btn.classList.toggle("is-compact", isCompact);
    btn.classList.toggle("is-large", (match.kind === "yt-thumb" || match.kind === "yt-preview") &&
      rect.width >= 540 && rect.height >= 240);

    const btnRect = btn.getBoundingClientRect();
    const btnW = btnRect.width || (isCompact ? 60 : 72);
    const btnH = btnRect.height || (isCompact ? 24 : 28);
    const pad = isCompact ? 6 : 8;
    const controls = getYouTubeTopRightControls(match, rect);

    let top = rect.top + pad;
    let left = rect.right - pad - btnW;

    if (controls) {
      const bottomReserve = match.kind === "yt-preview" ? 36 : 26;
      const belowTop = controls.bottom + 6;
      if (belowTop + btnH <= rect.bottom - bottomReserve) {
        // Place below YouTube's native top-right buttons so hover labels can expand leftward freely
        top = belowTop;
        const rightEdge = Math.max(rect.right - 10, Math.min(rect.right - 4, controls.right));
        left = rightEdge - btnW;
      } else {
        // Compact cards (e.g. 168x94 sidebar): step left of the native icons so bottom-right duration stays clear
        top = rect.top + pad;
        left = Math.max(rect.left + pad, controls.left - btnW - 6);
      }
    }

    top = Math.max(6, Math.min(top, window.innerHeight - btnH - 6));
    left = Math.max(6, Math.min(left, window.innerWidth - btnW - 6));
    btn.style.top = `${Math.round(top)}px`;
    btn.style.left = `${Math.floor(left)}px`;
  }

  function showThumbButtonFor(match) {
    const btn = ensureThumbButton();
    if (!btn) return;
    clearTimeout(thumbHideTimer);
    clearThumbSettleTimers();
    activeThumbEl = match.el;
    activeThumbUrl = match.url;
    activeThumbMatch = match;
    btn.style.display = "inline-flex";
    positionThumbButton();
    if (match.kind.startsWith("yt-")) {
      // Re-measure briefly in case YouTube mounts Mute/CC or Watch Later asynchronously after hover
      for (const delay of [150, 400, 900]) {
        thumbSettleTimers.push(setTimeout(() => {
          if (activeThumbMatch === match && !btn.matches(":hover")) positionThumbButton();
        }, delay));
      }
    }
  }

  function isPointInRect(x, y, rect, pad = 6) {
    return (
      x >= rect.left - pad &&
      x <= rect.right + pad &&
      y >= rect.top - pad &&
      y <= rect.bottom + pad
    );
  }

  document.addEventListener(
    "mouseover",
    (e) => {
      const a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      hoveredLink = a && /^https?:\/\//i.test(a.href) ? a.href : null;

      const playerBtn = document.getElementById("mpv-forwarder-btn");
      if (playerBtn && activePlayerAnchor && playerBtn.style.display !== "none" && !playerBtn.classList.contains("is-offscreen")) {
        const onPill = Boolean(e.target && e.target.closest?.("#mpv-forwarder-btn"));
        const onPlayer = onPill || Boolean(e.target && activePlayerAnchor.contains(e.target));
        if (onPill) {
          revealPlayerPill(0);
        } else if (onPlayer) {
          revealPlayerPill(PLAYER_IDLE_HIDE_MS);
        } else if (playerBtn.classList.contains("is-revealed")) {
          schedulePlayerPillHide(PLAYER_LEAVE_HIDE_MS);
        }
      }

      if (isThumbSupportedHost(window.location.hostname)) {
        if (e.target && e.target.closest && e.target.closest("#mpv-thumb-btn")) {
          clearTimeout(thumbHideTimer);
          return;
        }

        if (isYouTubeHost(window.location.hostname)) {
          // Keep button visible when YouTube mounts its floating hover preview overlay
          const preview = e.target && e.target.closest
            ? (e.target.closest("ytd-video-preview, #video-preview") || e.target.closest("#inline-preview-player"))
            : null;
          if (preview) {
            clearTimeout(thumbHideTimer);
            const previewLink = preview.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
            const url = (previewLink && previewLink.href) || activeThumbUrl;
            if (url) {
              const mediaEl = preview.querySelector("#inline-preview-player, #player-container, ytd-player, video");
              const mediaRect = mediaEl ? mediaEl.getBoundingClientRect() : null;
              const useMedia = mediaRect && mediaRect.width >= 110 && mediaRect.height >= 60;
              const r = useMedia ? mediaRect : preview.getBoundingClientRect();
              if (r.width >= 110 && r.height >= 60) {
                showThumbButtonFor({
                  el: preview,
                  mediaEl: useMedia ? mediaEl : preview,
                  url,
                  rect: r,
                  kind: "yt-preview",
                });
              }
            }
            return;
          }
        }

        const match = findThumbnailMatch(e.target);
        if (match) {
          showThumbButtonFor(match);
        } else if (activeThumbEl) {
          const r = activeThumbEl.getBoundingClientRect();
          if (isPointInRect(e.clientX, e.clientY, r, 6)) {
            clearTimeout(thumbHideTimer);
            positionThumbButton();
          } else if (!activeThumbEl.contains(e.target)) {
            scheduleHideThumbButton();
          }
        }
      }
    },
    true
  );

  document.addEventListener(
    "pointermove",
    (e) => {
      const playerBtn = document.getElementById("mpv-forwarder-btn");
      if (!playerBtn || !activePlayerAnchor || playerBtn.style.display === "none" || playerBtn.classList.contains("is-offscreen")) return;
      if (e.target && e.target.closest?.("#mpv-forwarder-btn")) {
        revealPlayerPill(0);
        return;
      }
      if (e.target && activePlayerAnchor.contains(e.target)) {
        const now = Date.now();
        if (!playerBtn.classList.contains("is-revealed") || now - lastPlayerMoveAt >= 120) {
          lastPlayerMoveAt = now;
          revealPlayerPill(PLAYER_IDLE_HIDE_MS);
        }
      }
    },
    { passive: true, capture: true }
  );

  document.addEventListener("mouseleave", () => {
    schedulePlayerPillHide(PLAYER_LEAVE_HIDE_MS);
  });

  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable) return;

    if (
      e.altKey === HOTKEY.altKey &&
      e.ctrlKey === HOTKEY.ctrlKey &&
      e.shiftKey === HOTKEY.shiftKey &&
      e.key.toLowerCase() === HOTKEY.key
    ) {
      e.preventDefault();
      if (hoveredLink) {
        sendToMpv(hoveredLink);
      } else if (btnState === "detecting") {
        showToast("Click Play inside the video player first to capture the new server URL");
      } else {
        sendCurrentPlayer();
      }
    }
  });

  if (typeof GM_registerMenuCommand === "function") {
    GM_registerMenuCommand("Play detected stream / page in mpv", sendCurrentPlayer);
  }

  function hasPageVideoMedia() {
    return Boolean(
      document.querySelector(
        'video, shreddit-player, shreddit-player-2, [data-testid="videoPlayer"], [data-testid="videoComponent"]'
      )
    );
  }

  function isSupportedNativePage() {
    const h = window.location.hostname;
    const p = window.location.pathname;
    if (isYouTubeHost(h)) {
      return p === "/watch" || p.startsWith("/shorts/") || p.startsWith("/live/");
    }
    if (isTwitchHost(h)) {
      if (/^\/videos\/\d+\/?$/.test(p)) return true;
      const first = p.replace(/^\/+/, "").split("/")[0]?.toLowerCase() || "";
      return Boolean(first) && !TWITCH_RESERVED.has(first);
    }
    if (isKickHost(h)) {
      const first = p.replace(/^\/+/, "").split("/")[0]?.toLowerCase() || "";
      return Boolean(first) && !KICK_RESERVED.has(first);
    }
    if (/(?:^|\.)reddit\.com$/i.test(h)) return p.includes("/comments/") && hasPageVideoMedia();
    if (/(?:^|\.)(?:x|twitter)\.com$/i.test(h)) return p.includes("/status/") && hasPageVideoMedia();
    return false;
  }

  function shouldShowFloatingButton() {
    const useSniffed = Boolean(detectedStream && !isNativeExtractorHost(window.location.hostname));
    return isSupportedNativePage() || useSniffed || btnState === "detecting";
  }

  function findPlayerAnchor() {
    if (sourceIframeEl && document.contains(sourceIframeEl)) {
      const r = sourceIframeEl.getBoundingClientRect();
      if (r.width >= 200 && r.height >= 120) return sourceIframeEl;
    }

    const nativeSelectors = [
      "ytd-reel-video-renderer[is-active] #shorts-player",
      "ytd-reel-video-renderer[is-active] #movie_player",
      "#shorts-player",
      "#movie_player",
      ".video-player__container",
      ".video-player",
      '[data-a-target="video-player"]',
      '[class*="playerPlaceholder"]',
      "shreddit-player",
      "shreddit-player-2",
      '[data-testid="videoPlayer"]',
    ];
    for (const sel of nativeSelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 200 && r.height >= 120) return el;
    }

    let bestVisible = null;
    let bestVisibleArea = 0;
    let bestAny = null;
    let bestAnyArea = 0;
    for (const el of document.querySelectorAll("video, iframe")) {
      const r = el.getBoundingClientRect();
      if (r.width < 240 || r.height < 140) continue;
      const area = r.width * r.height;
      if (area > bestAnyArea) {
        bestAnyArea = area;
        bestAny = el;
      }
      const visW = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
      const visH = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
      const visArea = visW * visH;
      if (visArea > bestVisibleArea) {
        bestVisibleArea = visArea;
        bestVisible = el;
      }
    }
    return bestVisible || bestAny;
  }

  function getStickyHeaderBottom() {
    const host = window.location.hostname;
    let sel = "";
    if (isYouTubeHost(host)) sel = "#masthead-container, ytd-masthead";
    else if (isTwitchHost(host)) sel = 'nav.top-nav, [data-a-target="top-nav-container"]';
    else if (isKickHost(host)) sel = "header, nav";
    if (!sel) return 0;
    const el = document.querySelector(sel);
    if (!el) return 0;
    const r = el.getBoundingClientRect();
    const pos = getComputedStyle(el).position;
    if ((pos === "fixed" || pos === "sticky") && r.top <= 4 && r.bottom > 0 && r.bottom <= 120) {
      return r.bottom;
    }
    return 0;
  }

  function setButtonNodes(btn, iconClass, labelText, iconText = "", badgeText = "") {
    const nodes = [];
    if (iconClass) {
      const icon = document.createElement("span");
      icon.className = iconClass;
      icon.setAttribute("aria-hidden", "true");
      if (iconText) icon.textContent = iconText;
      nodes.push(icon);
    }
    const label = document.createElement("span");
    label.textContent = labelText;
    nodes.push(label);
    if (badgeText) {
      const badge = document.createElement("span");
      badge.className = "mpv-kind";
      badge.textContent = badgeText;
      nodes.push(badge);
    }
    btn.replaceChildren(...nodes);
  }

  function renderButtonContent() {
    const btn = document.getElementById("mpv-forwarder-btn");
    if (!btn) return;
    const useSniffed = Boolean(detectedStream && !isNativeExtractorHost(window.location.hostname));

    btn.classList.toggle("is-detecting", btnState === "detecting");
    btn.classList.toggle("is-launching", btnState === "launching");
    btn.classList.toggle("is-sent", btnState === "sent");
    btn.classList.toggle("is-error", btnState === "error");

    if (btnState === "detecting") {
      setButtonNodes(btn, "mpv-spin", "Detecting...");
      btn.title = "New server loaded — click Play inside the player so the stream URL is captured";
    } else if (btnState === "launching") {
      setButtonNodes(btn, "mpv-spin", "Launching...");
    } else if (btnState === "sent") {
      setButtonNodes(btn, null, "✓ Launched");
    } else if (btnState === "error") {
      setButtonNodes(btn, null, "✗ Launch failed");
    } else {
      setButtonNodes(btn, "mpv-play", "mpv", "▶", useSniffed ? detectedStream.kind : "");
      btn.removeAttribute("title");
      btn.setAttribute("aria-label", useSniffed ? "Play detected " + detectedStream.kind + " in mpv" : "Play in mpv");
    }
  }

  function applyButtonPosition(btn, top, left, right, bottom) {
    const prev = btn._mpvPos;
    if (prev && prev.top === top && prev.left === left && prev.right === right && prev.bottom === bottom) {
      return;
    }
    btn._mpvPos = { top, left, right, bottom };
    btn.style.right = right;
    btn.style.bottom = bottom;
    btn.style.top = top;
    btn.style.left = left;
  }

  function shortsRailPosition(anchor, rect, width, height) {
    if (!isYouTubeHost(location.hostname) || !location.pathname.startsWith("/shorts/")) return null;
    const reel = anchor.closest("ytd-reel-video-renderer") ||
      document.querySelector("ytd-reel-video-renderer[is-active]");
    const like = reel?.querySelector("#like-button button, like-button-view-model button, #actions button");
    if (!like) return null;
    const r = like.getBoundingClientRect();
    const left = r.left + (r.width - width) / 2;
    const top = r.top - height - 20;
    // Only use the external action column. Narrow layouts put Like over the video.
    if (r.width < 24 || left < rect.right || left + width > innerWidth - 4 ||
        top < Math.max(0, rect.top) + 60 || r.top > Math.min(innerHeight, rect.bottom)) return null;
    return { left, top };
  }

  function positionButton() {
    const btn = document.getElementById("mpv-forwarder-btn");
    if (!btn || btn.style.display === "none") return;

    const anchor = findPlayerAnchor();
    setObservedPlayer(anchor);
    if (!anchor) {
      btn.classList.remove("is-offscreen", "is-large", "is-rail");
      btn.classList.add("is-docked");
      btn.tabIndex = 0;
      applyButtonPosition(btn, "", "", "18px", "18px");
      syncToastOffset(true);
      return;
    }

    btn.classList.remove("is-docked");
    syncToastOffset(false);

    const rect = anchor.getBoundingClientRect();
    btn.classList.toggle("is-large", isYouTubeHost(location.hostname) && rect.width >= 960 && rect.height >= 480);
    const headerFloor = getStickyHeaderBottom();
    const visTop = Math.max(rect.top, headerFloor);
    const visBottom = Math.min(rect.bottom, window.innerHeight);
    const visLeft = Math.max(rect.left, 0);
    const visRight = Math.min(rect.right, window.innerWidth);

    const btnRect = btn.getBoundingClientRect();
    const btnW = btnRect.width || 76;
    const btnH = btnRect.height || 30;
    const pad = 12;

    if (visBottom - visTop < btnH + pad * 2 || visRight - visLeft < btnW + pad * 2) {
      btn.classList.add("is-offscreen");
      btn.classList.remove("is-revealed");
      clearTimeout(playerIdleTimer);
      btn.tabIndex = -1;
      if (guideOwner === btn) hideGuide();
      return;
    }

    btn.classList.remove("is-offscreen");
    btn.tabIndex = 0;

    // Position on the right edge just above Firefox's PiP button (~65-68% down),
    // keeping it within easy eye/mouse reach while clearing top chrome, PiP, subtitles, and bottom controls.
    const preferredTop = rect.top + rect.height * 0.65 - btnH - 18;
    const bottomGuard = rect.bottom <= window.innerHeight + 8 ? 64 : pad;
    const maxTop = Math.max(visTop + pad, visBottom - btnH - bottomGuard);
    const top = Math.max(visTop + pad, Math.min(preferredTop, maxTop));
    const left = Math.max(visLeft + pad, Math.min(rect.right - pad - btnW, visRight - btnW - pad));

    const rail = shortsRailPosition(anchor, rect, btnW, btnH);
    btn.classList.toggle("is-rail", Boolean(rail));
    applyButtonPosition(btn, `${Math.round(rail?.top ?? top)}px`, `${Math.round(rail?.left ?? left)}px`, "auto", "auto");
  }

  function ensureFloatingButton() {
    if (!document.body) return;
    let btn = document.getElementById("mpv-forwarder-btn");
    const shouldShow = shouldShowFloatingButton();

    if (shouldShow) {
      let created = false;
      if (!btn) {
        created = true;
        btn = document.createElement("button");
        btn.id = "mpv-forwarder-btn";
        onPillHover(btn, () => location.href);
        btn.type = "button";
        btn.addEventListener("mouseenter", () => revealPlayerPill(0));
        btn.addEventListener("mouseleave", (e) => {
          const toPlayer = Boolean(activePlayerAnchor && e.relatedTarget && activePlayerAnchor.contains(e.relatedTarget));
          schedulePlayerPillHide(toPlayer ? PLAYER_IDLE_HIDE_MS : PLAYER_LEAVE_HIDE_MS);
        });
        btn.addEventListener("focus", () => revealPlayerPill(0));
        btn.addEventListener("blur", () => schedulePlayerPillHide(PLAYER_LEAVE_HIDE_MS));
        bindPlayback(btn, () => (!isNativeExtractorHost(location.hostname) && detectedStream) || location.href,
          (target, options) => {
            if (btnState === "detecting") {
              showToast("Click Play inside the video player first so the new stream URL loads");
              return;
            }
            sendToMpv(target, { ...options, handoff: options.action !== "append" });
          });
        document.body.appendChild(btn);
      }
      const wasHidden = btn.style.display === "none";
      btn.style.display = "inline-flex";
      renderButtonContent();
      positionButton();
      if (created || wasHidden || btnState !== "idle") {
        revealPlayerPill(btnState === "idle" ? PLAYER_IDLE_HIDE_MS : 0);
      } else {
        schedulePlayerPillHide(PLAYER_IDLE_HIDE_MS);
      }
    } else if (btn) {
      clearTimeout(playerIdleTimer);
      btn.style.display = "none";
      btn.classList.remove("is-offscreen", "is-docked", "is-revealed");
      setObservedPlayer(null);
      syncToastOffset(false);
    }
  }

  if (typeof GM_addStyle === "function") {
    GM_addStyle(`
      #mpv-guide {
        position: fixed; z-index: 2147483647; pointer-events: none; user-select: none;
        box-sizing: border-box; max-width: calc(100vw - 16px); padding: 7px;
        background: #161922; border: 1px solid #3e4657; border-radius: 13px;
        box-shadow: 0 6px 24px #0006; color: #f2f5fb; font: 500 14px/1.35 system-ui;
        text-align: left; direction: ltr;
      }
      #mpv-guide:not(.dragging) { display: grid; grid-template-columns: auto auto auto; }
      #mpv-guide > div {
        display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center;
        min-height: 29px; padding: 0 9px; border-radius: 7px;
      }
      #mpv-guide > div:first-child {
        font-size: 11px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: #a6afc1;
      }
      #mpv-guide span:nth-child(2) { margin-left: 22px; }
      #mpv-guide span:nth-child(3) { margin-left: 17px; text-align: center; }
      #mpv-guide [data-action] span:nth-child(2) { color: #bfcbdf; font-size: 13px; }
      #mpv-guide [data-action] span:nth-child(3) { color: #85e8cf; font-size: 17px; font-weight: 600; }
      #mpv-guide .active { background: #2c3946; }
      #mpv-guide.dragging { padding: 8px 13px; color: #85e8cf; white-space: pre; }
      #mpv-options, #mpv-selection {
        position: fixed; z-index: 2147483647; display: flex; gap: 3px;
        padding: 7px; background: #171920; color: #f7f8ff; border: 1px solid #41444e;
        border-radius: 14px; box-shadow: 0 10px 35px #0007; font: 14px/1.35 system-ui;
      }
      #mpv-options { flex-direction: column; width: min(314px, calc(100vw - 36px)); max-height: 90vh; overflow: auto; }
      #mpv-selection { bottom: 22px; left: 50%; transform: translateX(-50%); align-items: center; width: max-content; max-width: 92vw; flex-wrap: wrap; }
      #mpv-selection strong { color: #a9cafe; padding: 8px 11px; font-size: 13px; }
      #mpv-options button, #mpv-selection button {
        display: flex; align-items: center; justify-content: space-between; cursor: pointer;
        padding: 8px 11px; color: inherit; font: inherit; background: transparent; border: none; border-radius: 8px;
      }
      #mpv-options small { color: #bbccdf; font-size: 12px; }
      #mpv-options button:is(:hover,:focus-visible), #mpv-selection button:is(:hover,:focus-visible) { background: #343c51; }
      #mpv-selection button:first-of-type { background: #a9cafe; color: #14171f; }

      #mpv-forwarder-btn,
      #mpv-thumb-btn {
        position: fixed;
        box-sizing: border-box;
        align-items: center;
        justify-content: center;
        min-inline-size: 24px;
        border: 1px solid rgba(192, 132, 252, 0.55);
        border-radius: 999px;
        background: rgba(24, 16, 38, 0.88);
        color: #faf5ff;
        font: 600 12px/1 system-ui, -apple-system, sans-serif;
        letter-spacing: 0.01em;
        white-space: nowrap;
        cursor: pointer;
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.55);
        backdrop-filter: blur(6px);
        transition: opacity 140ms ease-out, background-color 140ms ease-out, border-color 140ms ease-out, box-shadow 140ms ease-out;
      }
      #mpv-forwarder-btn {
        z-index: 2147483646;
        display: inline-flex;
        gap: 6px;
        min-block-size: 30px;
        padding: 5px 12px;
        opacity: 0;
        pointer-events: none;
        transition: opacity 200ms ease-out, background-color 140ms ease-out, border-color 140ms ease-out, box-shadow 140ms ease-out;
      }
      #mpv-forwarder-btn:is(:hover, :focus-visible, .is-revealed, .is-docked, .is-detecting, .is-launching, .is-sent, .is-error) {
        opacity: 1;
        pointer-events: auto;
      }
      #mpv-forwarder-btn.is-offscreen {
        opacity: 0 !important;
        visibility: hidden;
        pointer-events: none !important;
      }
      #mpv-thumb-btn {
        z-index: 2147483645;
        display: none;
        gap: 5px;
        min-block-size: 28px;
        padding: 4px 10px;
      }
      #mpv-thumb-btn.is-large, #mpv-forwarder-btn.is-large {
        min-inline-size: 70px;
        min-block-size: 32px;
        font-size: 14px;
        gap: 6px;
      }
      #mpv-forwarder-btn.is-large { min-inline-size: 78px; min-block-size: 36px; }
      #mpv-forwarder-btn.is-rail { opacity: 1; pointer-events: auto; }
      #mpv-thumb-btn.is-large .mpv-play, #mpv-forwarder-btn.is-large .mpv-play { font-size: 12px; }
      #mpv-thumb-btn.is-compact {
        font-weight: 700;
        gap: 4px;
        min-block-size: 24px;
        padding: 3px 8px;
        font-size: 11px;
      }
      #mpv-forwarder-btn:hover,
      #mpv-thumb-btn:hover {
        background: rgba(107, 33, 168, 0.95);
        border-color: rgba(233, 213, 255, 0.92);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.6);
      }
      #mpv-forwarder-btn:active,
      #mpv-thumb-btn:active {
        background: rgba(88, 28, 135, 0.98);
        border-color: #f3e8ff;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.6);
      }
      #mpv-forwarder-btn:focus-visible,
      #mpv-thumb-btn:focus-visible {
        outline: 2px solid #e9d5ff;
        outline-offset: 2px;
      }
      #mpv-forwarder-btn.is-detecting {
        background: rgba(146, 64, 14, 0.95);
        border-color: rgba(253, 224, 71, 0.85);
      }
      #mpv-forwarder-btn.is-launching,
      #mpv-thumb-btn.is-launching {
        background: rgba(107, 33, 168, 0.96);
        border-color: rgba(216, 180, 254, 0.9);
      }
      #mpv-forwarder-btn.is-sent,
      #mpv-thumb-btn.is-sent {
        background: rgba(21, 128, 61, 0.95);
        border-color: rgba(134, 239, 172, 0.85);
      }
      #mpv-forwarder-btn.is-error,
      #mpv-thumb-btn.is-error {
        background: rgba(185, 28, 28, 0.95);
        border-color: rgba(252, 165, 165, 0.85);
      }
      #mpv-forwarder-btn .mpv-play,
      #mpv-thumb-btn .mpv-play {
        color: #d8b4fe;
        font-size: 10px;
        line-height: 1;
        flex-shrink: 0;
      }
      #mpv-forwarder-btn:hover .mpv-play,
      #mpv-thumb-btn:hover .mpv-play {
        color: #ffffff;
      }
      #mpv-forwarder-btn .mpv-kind {
        padding: 1px 5px;
        border-radius: 999px;
        background: rgba(192, 132, 252, 0.22);
        color: #f3e8ff;
        font-size: 10px;
        font-weight: 700;
        letter-spacing: 0.03em;
        line-height: 1.2;
      }
      #mpv-forwarder-btn .mpv-spin,
      #mpv-thumb-btn .mpv-spin {
        width: 10px;
        height: 10px;
        border: 2px solid rgba(255, 255, 255, 0.3);
        border-top-color: #fff;
        border-radius: 50%;
        animation: mpvSpin 0.7s linear infinite;
        flex-shrink: 0;
      }
      @keyframes mpvSpin {
        to { transform: rotate(360deg); }
      }
      @media (hover: none) {
        #mpv-forwarder-btn:not(.is-offscreen) { opacity: 1; pointer-events: auto; }
      }
      @media (prefers-reduced-motion: reduce) {
        #mpv-forwarder-btn, #mpv-thumb-btn, #mpv-forwarder-toast { transition: none; }
        #mpv-forwarder-btn .mpv-spin, #mpv-thumb-btn .mpv-spin { animation-duration: 1.8s; }
      }
      @media (forced-colors: active) {
        #mpv-forwarder-btn, #mpv-thumb-btn {
          background: ButtonFace;
          color: ButtonText;
          border: 1px solid ButtonText;
          box-shadow: none;
        }
        #mpv-forwarder-btn .mpv-play, #mpv-thumb-btn .mpv-play, #mpv-forwarder-btn .mpv-kind {
          color: ButtonText;
        }
        #mpv-forwarder-btn:focus-visible, #mpv-thumb-btn:focus-visible {
          outline: 2px solid Highlight;
        }
      }
      #mpv-forwarder-toast {
        position: fixed;
        right: 18px;
        bottom: 18px;
        z-index: 2147483647;
        max-width: 400px;
        padding: 8px 12px;
        border-radius: 8px;
        background: rgba(20, 20, 26, 0.94);
        color: #fff;
        font: 500 12px/1.35 system-ui, -apple-system, sans-serif;
        box-shadow: 0 4px 16px rgba(0,0,0,0.4);
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.18s ease, bottom 0.15s ease;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #mpv-forwarder-toast.has-docked-pill {
        bottom: 58px;
      }
      #mpv-forwarder-toast.is-error {
        background: rgba(153, 27, 27, 0.95);
      }
      #mpv-forwarder-toast.show {
        opacity: 1;
      }
    `);
  }

  window.addEventListener("scroll", () => { positionButton(); hideThumbButton(); }, { passive: true });
  window.addEventListener("resize", () => { positionButton(); hideThumbButton(); }, { passive: true });
  window.addEventListener("yt-navigate-start", hideThumbButton);
  window.addEventListener("popstate", hideThumbButton);

  let serverSwitchTimer = null;
  function scheduleServerSwitchCheck() {
    if (serverSwitchTimer !== null) return;
    serverSwitchTimer = setTimeout(() => {
      serverSwitchTimer = null;
      checkPlayerServerSwitch();
    }, 150);
  }

  window.addEventListener("DOMContentLoaded", () => {
    ensureFloatingButton();
    if (!isNativeExtractorHost(window.location.hostname)) {
      checkPlayerServerSwitch();
      const mo = new MutationObserver(scheduleServerSwitchCheck);
      mo.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src"],
      });
    }
  });

  let lastHref = window.location.href;
  setInterval(() => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      if (isYouTubeHost(location.hostname)) scheduleWatch();
      detectedStream = null;
      sourceIframeEl = null;
      trackedPlayerIframe = null;
      trackedPlayerSrc = "";
      btnState = "idle";
      ensureFloatingButton();
      if (shouldShowFloatingButton()) revealPlayerPill(PLAYER_IDLE_HIDE_MS);
    } else if (!document.hidden) {
      checkPlayerServerSwitch();
      const btn = document.getElementById("mpv-forwarder-btn");
      const isShown = Boolean(btn && btn.style.display !== "none");
      if (shouldShowFloatingButton() !== isShown) {
        ensureFloatingButton();
      } else {
        positionButton();
      }
    }
  }, 800);
})();
