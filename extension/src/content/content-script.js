/**
 * StreamForge v2.0 ISOLATED-world content script:
 * - Captures page metadata (title, OpenGraph/JSON-LD poster & title)
 * - Scans <video>, <audio>, <source>, <track> elements (with MutationObserver)
 * - Receives passive bridge events (URLs, EME DRM, MSE codecs, opt-in MSE capture)
 * - Provides on-demand Gallery image scanner
 * - Provides on-demand HTML5 <video> captureStream() + MediaRecorder fallback
 * - Renders a discreet Shadow-DOM floating Quick-Grab pill on hovered <video> elements
 */
(() => {
  if (window.__STREAMFORGE_CONTENT_ACTIVE__) return;
  window.__STREAMFORGE_CONTENT_ACTIVE__ = true;

  const MSG = {
    CONTENT_PAGE_META: "sf:content-page-meta",
    CONTENT_MEDIA_ELEMENT: "sf:content-media-element",
    CONTENT_VIDEO_POSTERS: "sf:content-video-posters",
    CONTENT_DETECTED_URL: "sf:content-detected-url",
    CONTENT_DRM_DETECTED: "sf:content-drm-detected",
    CONTENT_MSE_CODEC: "sf:content-mse-codec",
    CONTENT_MSE_STATUS: "sf:content-mse-status",
    CONTENT_MSE_EXPORT: "sf:content-mse-export",
    CONTENT_RECORDER_SAVE: "sf:content-recorder-save",
    OPEN_DASHBOARD: "sf:open-dashboard",
    HIDE_OVERLAY_DOMAIN: "sf:hide-overlay-domain",
    GET_STATE: "sf:get-state",
    START_DOWNLOAD: "sf:start-download",
  };

  function send(type, payload = {}) {
    try {
      chrome.runtime.sendMessage({ type, ...payload }).catch(() => {});
    } catch {
      // Extension context may have reloaded
    }
  }

  function postToBridge(cmd, extra = {}) {
    window.postMessage({ source: "streamforge-content", cmd, ...extra }, "*");
  }

  function absUrl(url) {
    if (!url || typeof url !== "string") return "";
    if (/^(blob:|data:|javascript:)/i.test(url)) return "";
    try {
      return new URL(url, location.href).href;
    } catch {
      return "";
    }
  }

  function getPageMeta() {
    const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute("content");
    const ogImage = document.querySelector('meta[property="og:image"]')?.getAttribute("content");
    const twImage = document.querySelector('meta[name="twitter:image"]')?.getAttribute("content");
    let ldTitle = "";
    let ldPoster = "";
    try {
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        const parsed = JSON.parse(script.textContent || "{}");
        const nodes = Array.isArray(parsed) ? parsed : [parsed];
        for (const n of nodes) {
          if (n?.name && !ldTitle) ldTitle = String(n.name);
          if (n?.thumbnailUrl && !ldPoster) {
            ldPoster = Array.isArray(n.thumbnailUrl) ? n.thumbnailUrl[0] : String(n.thumbnailUrl);
          }
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
    const title = (ogTitle || ldTitle || document.title || location.hostname).trim();
    const poster = absUrl(ogImage || twImage || ldPoster || "");
    return { title, poster, pageUrl: location.href, domain: location.hostname };
  }

  function tryGrabVideoThumbnail(video) {
    try {
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return "";
      const canvas = document.createElement("canvas");
      const targetW = Math.min(320, video.videoWidth);
      const targetH = Math.round((video.videoHeight / video.videoWidth) * targetW);
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, targetW, targetH);
      return canvas.toDataURL("image/jpeg", 0.72);
    } catch {
      return "";
    }
  }

  const GENERIC_VIDEO_LABELS = new Set([
    "video",
    "video player",
    "embedded video",
    "play",
    "play video",
    "media player",
    "player",
  ]);

  function cleanSingleLine(str, maxLen = 72) {
    const clean = String(str || "").replace(/\s+/g, " ").trim();
    if (!clean) return "";
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
  }

  function extractNearestPostTitle(video) {
    if (!video) return "";
    for (const attr of ["title", "aria-label"]) {
      const val = cleanSingleLine(video.getAttribute(attr) || "", 72);
      if (val && !GENERIC_VIDEO_LABELS.has(val.toLowerCase())) return val;
    }
    const container = video.closest?.('article, [data-testid="tweet"], [role="article"], figure, section');
    if (container) {
      const tweetText = cleanSingleLine(container.querySelector('[data-testid="tweetText"]')?.textContent || "", 72);
      if (tweetText) {
        const userEl = container.querySelector('[data-testid="User-Name"] span');
        const author = cleanSingleLine(userEl?.textContent || "", 24);
        if (author && !author.startsWith("@") && !tweetText.toLowerCase().startsWith(author.toLowerCase())) {
          return cleanSingleLine(`${author}: ${tweetText}`, 72);
        }
        return tweetText;
      }
      for (const sel of ["h1", "h2", "h3", "figcaption"]) {
        const text = cleanSingleLine(container.querySelector(sel)?.textContent || "", 72);
        if (text && !GENERIC_VIDEO_LABELS.has(text.toLowerCase())) return text;
      }
    }
    return "";
  }

  function isVideoInViewport(video) {
    try {
      const rect = video.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 60) return false;
      return (
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < (window.innerHeight || document.documentElement.clientHeight || 0) &&
        rect.left < (window.innerWidth || document.documentElement.clientWidth || 0)
      );
    } catch {
      return false;
    }
  }

  const reportedUrls = new Set();

  function scanMediaElements() {
    const meta = getPageMeta();
    send(MSG.CONTENT_PAGE_META, { meta });

    const videoPosters = [];
    const seenPosters = new Set();

    for (const video of document.querySelectorAll("video")) {
      const rawPoster = absUrl(video.getAttribute("poster") || "") || tryGrabVideoThumbnail(video);
      const poster = rawPoster || meta.poster;
      const postTitle = extractNearestPostTitle(video);
      const width = video.videoWidth || video.clientWidth || 0;
      const height = video.videoHeight || video.clientHeight || 0;
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;

      // Capture poster/title metadata for ALL <video> elements, including blob: MSE players (e.g. X/Twitter)
      if (rawPoster || postTitle) {
        const pKey = `${rawPoster}|${postTitle}|${width}x${height}`;
        if (!seenPosters.has(pKey) && videoPosters.length < 30) {
          seenPosters.add(pKey);
          videoPosters.push({
            poster: rawPoster || "",
            title: postTitle || "",
            width,
            height,
            duration,
            inViewport: isVideoInViewport(video),
            isPlaying: Boolean(!video.paused && !video.ended && video.readyState >= 2),
            pageUrl: location.href,
          });
        }
      }

      const srcs = new Set();
      if (video.currentSrc) srcs.add(video.currentSrc);
      if (video.src) srcs.add(video.src);
      for (const s of video.querySelectorAll("source")) {
        if (s.src) srcs.add(s.src);
      }

      for (const raw of srcs) {
        const url = absUrl(raw);
        if (!url || reportedUrls.has(url)) continue;
        reportedUrls.add(url);
        send(MSG.CONTENT_MEDIA_ELEMENT, {
          element: {
            url,
            kind: "video",
            width,
            height,
            duration,
            poster,
            title: postTitle || video.getAttribute("title") || video.getAttribute("aria-label") || meta.title,
          },
        });
      }

      for (const track of video.querySelectorAll("track")) {
        const url = absUrl(track.src || track.getAttribute("src") || "");
        if (!url || reportedUrls.has(url)) continue;
        reportedUrls.add(url);
        send(MSG.CONTENT_MEDIA_ELEMENT, {
          element: {
            url,
            kind: "subtitle",
            title: track.label || track.srclang || `${meta.title} (${track.kind || "sub"})`,
            poster,
          },
        });
      }
    }

    for (const audio of document.querySelectorAll("audio")) {
      const srcs = new Set();
      if (audio.currentSrc) srcs.add(audio.currentSrc);
      if (audio.src) srcs.add(audio.src);
      for (const s of audio.querySelectorAll("source")) {
        if (s.src) srcs.add(s.src);
      }
      for (const raw of srcs) {
        const url = absUrl(raw);
        if (!url || reportedUrls.has(url)) continue;
        reportedUrls.add(url);
        send(MSG.CONTENT_MEDIA_ELEMENT, {
          element: {
            url,
            kind: "audio",
            duration: Number.isFinite(audio.duration) ? audio.duration : 0,
            title: audio.getAttribute("title") || meta.title,
            poster: meta.poster,
          },
        });
      }
    }

    if (videoPosters.length) {
      send(MSG.CONTENT_VIDEO_POSTERS, { entries: videoPosters, pageUrl: location.href });
    }
  }

  function pickLargestSrcsetUrl(srcset) {
    if (!srcset) return "";
    let bestUrl = "";
    let bestScore = -1;
    for (const part of srcset.split(",")) {
      const tokens = part.trim().split(/\s+/);
      if (!tokens[0]) continue;
      const descriptor = tokens[1] || "";
      let score = 1;
      if (descriptor.endsWith("w")) score = parseInt(descriptor, 10) || 1;
      else if (descriptor.endsWith("x")) score = (parseFloat(descriptor) || 1) * 1000;
      if (score > bestScore) {
        bestScore = score;
        bestUrl = tokens[0];
      }
    }
    return bestUrl;
  }

  function scanGallery(minPx = 200) {
    const items = [];
    const seen = new Set();

    const pushImg = (rawUrl, width, height, alt = "") => {
      const url = absUrl(rawUrl);
      if (!url || seen.has(url)) return;
      if (width < minPx && height < minPx) return;
      seen.add(url);
      let ext = "jpg";
      try {
        const p = new URL(url).pathname.toLowerCase();
        const m = /\.([a-z0-9]{3,4})$/.exec(p);
        if (m) ext = m[1];
      } catch {
        // ignore
      }
      items.push({ url, width, height, alt: (alt || "").trim().slice(0, 80), ext });
    };

    for (const img of document.querySelectorAll("img")) {
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      const best = pickLargestSrcsetUrl(img.getAttribute("srcset") || "") || img.currentSrc || img.src;
      pushImg(best, w, h, img.alt || img.title || "");
    }
    for (const source of document.querySelectorAll("picture source")) {
      const best = pickLargestSrcsetUrl(source.getAttribute("srcset") || "");
      if (best) pushImg(best, minPx, minPx, "picture");
    }
    for (const el of document.querySelectorAll("[style*='background']")) {
      const rect = el.getBoundingClientRect();
      if (rect.width < minPx && rect.height < minPx) continue;
      const bg = getComputedStyle(el).backgroundImage || "";
      const m = /url\(["']?([^"')]+)["']?\)/.exec(bg);
      if (m?.[1]) pushImg(m[1], Math.round(rect.width), Math.round(rect.height), "background");
    }
    items.sort((a, b) => b.width * b.height - a.width * a.height);
    return items.slice(0, 200);
  }

  // --- On-Demand HTML5 <video> CaptureStream Recorder ---
  let activeRecorder = null;
  let recordedChunks = [];

  function findLargestVideo() {
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll("video")) {
      const rect = v.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
    return best;
  }

  function togglePageRecorder() {
    if (activeRecorder && activeRecorder.state === "recording") {
      activeRecorder.stop();
      return { recording: false };
    }
    const video = findLargestVideo();
    if (!video) return { recording: false, error: "No <video> element found on this page." };
    const captureFn = video.captureStream || video.mozCaptureStream;
    if (typeof captureFn !== "function") {
      return { recording: false, error: "Video captureStream() is not supported on this element." };
    }
    const stream = captureFn.call(video);
    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
      ? "video/webm;codecs=vp9,opus"
      : MediaRecorder.isTypeSupported("video/webm")
        ? "video/webm"
        : "";
    recordedChunks = [];
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) recordedChunks.push(ev.data);
    };
    rec.onstop = () => {
      const blob = new Blob(recordedChunks, { type: "video/webm" });
      recordedChunks = [];
      activeRecorder = null;
      const reader = new FileReader();
      reader.onloadend = () => {
        const title = (document.title || "capture").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 80);
        send(MSG.CONTENT_RECORDER_SAVE, {
          dataUrl: reader.result,
          filename: `${title}_capture_${Date.now()}.webm`,
          title: `${document.title || "Page"} (Recorded)`,
          sizeBytes: blob.size,
        });
      };
      reader.readAsDataURL(blob);
    };
    rec.start(1000);
    activeRecorder = rec;
    return { recording: true };
  }

  // --- Discreet Closed-Shadow Floating Quick-Grab Pill on hovered <video> ---
  let overlayDismissed = false;
  let overlayEnabled = true;
  let overlayHost = null;
  let overlayHideTimer = null;
  let hoveredVideo = null;

  function buildOverlay() {
    if (overlayHost) return overlayHost;
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;z-index:2147483647;pointer-events:auto;display:none;";
    const shadow = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = `
      .pill {
        display: inline-flex; align-items: center; gap: 4px;
        padding: 4px 5px 4px 9px; border-radius: 999px;
        background: rgba(15, 18, 21, 0.92);
        border: 1px solid rgba(57, 68, 82, 0.9);
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);
        font: 600 11.5px/1 "Segoe UI", system-ui, sans-serif;
        color: #EEF1F4; backdrop-filter: blur(8px);
      }
      .dot { width: 7px; height: 7px; border-radius: 50%; background: #F09A1A; }
      button {
        border: none; cursor: pointer; border-radius: 999px;
        font: 600 11px/1 "Segoe UI", system-ui, sans-serif;
        padding: 4px 8px;
      }
      .save { background: #F09A1A; color: #120D05; }
      .save:hover { background: #FFB03A; }
      .studio { background: #212730; color: #EEF1F4; border: 1px solid #394452; }
      .studio:hover { background: #2C3440; }
      .close { background: transparent; color: #98A2B0; padding: 4px 6px; }
      .close:hover { color: #EEF1F4; }
    `;

    const pill = document.createElement("div");
    pill.className = "pill";

    const dot = document.createElement("span");
    dot.className = "dot";
    const label = document.createElement("span");
    label.textContent = "StreamForge";

    const saveBtn = document.createElement("button");
    saveBtn.className = "save";
    saveBtn.textContent = "Save";
    saveBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      chrome.runtime.sendMessage({ type: MSG.GET_STATE }, (res) => {
        if (chrome.runtime.lastError) return;
        const items = res?.state?.tabItems || [];
        const top = items.find((it) => !it.isRawSegment && !it.isDrm && it.kind !== "subtitle");
        if (top) {
          saveBtn.textContent = "Queued";
          send(MSG.START_DOWNLOAD, {
            item: top,
            format: top.kind === "audio" ? "m4a" : "mp4",
          });
          setTimeout(() => (saveBtn.textContent = "Save"), 1800);
        } else {
          send(MSG.OPEN_DASHBOARD);
        }
      });
    });

    const studioBtn = document.createElement("button");
    studioBtn.className = "studio";
    studioBtn.textContent = "Studio";
    studioBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      send(MSG.OPEN_DASHBOARD);
    });

    const closeBtn = document.createElement("button");
    closeBtn.className = "close";
    closeBtn.title = "Hide on this site";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      overlayDismissed = true;
      host.style.display = "none";
      send(MSG.HIDE_OVERLAY_DOMAIN, { host: location.hostname });
    });

    pill.append(dot, label, saveBtn, studioBtn, closeBtn);
    shadow.append(style, pill);
    host.addEventListener("mouseenter", () => {
      if (overlayHideTimer) clearTimeout(overlayHideTimer);
    });
    host.addEventListener("mouseleave", () => scheduleHideOverlay());

    (document.body || document.documentElement).appendChild(host);
    overlayHost = host;
    return host;
  }

  function positionOverlayForVideo(video) {
    if (!overlayEnabled || overlayDismissed) return;
    const rect = video.getBoundingClientRect();
    if (rect.width < 240 || rect.height < 140) return;
    const host = buildOverlay();
    host.style.top = `${Math.max(8, rect.top + 10)}px`;
    host.style.left = `${Math.max(8, rect.right - 220)}px`;
    host.style.display = "block";
    hoveredVideo = video;
  }

  function scheduleHideOverlay() {
    if (overlayHideTimer) clearTimeout(overlayHideTimer);
    overlayHideTimer = setTimeout(() => {
      if (overlayHost) overlayHost.style.display = "none";
      hoveredVideo = null;
    }, 900);
  }

  document.addEventListener(
    "mouseover",
    (ev) => {
      if (!overlayEnabled || overlayDismissed) return;
      const target = ev.target;
      if (target instanceof HTMLVideoElement) {
        if (overlayHideTimer) clearTimeout(overlayHideTimer);
        positionOverlayForVideo(target);
      } else if (hoveredVideo && !hoveredVideo.contains(target)) {
        scheduleHideOverlay();
      }
    },
    true
  );

  // Sync overlay setting from background once on load
  try {
    chrome.runtime.sendMessage({ type: MSG.GET_STATE }, (res) => {
      if (chrome.runtime.lastError) return;
      const s = res?.state?.settings;
      if (s?.floatingOverlay === false) overlayEnabled = false;
      const blocked = (s?.blacklistDomains || []).some(
        (d) => location.hostname === d || location.hostname.endsWith("." + d)
      );
      if (blocked) overlayDismissed = true;
    });
  } catch {
    // ignore
  }

  // Receive passive events from MAIN-world page-bridge.js
  let mseArmedLocal = false;
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.data?.source !== "streamforge-bridge") return;
    const { kind, payload } = ev.data;
    if (kind === "url" && payload?.url) send(MSG.CONTENT_DETECTED_URL, { url: payload.url });
    else if (kind === "drm") send(MSG.CONTENT_DRM_DETECTED, { detail: payload?.detail || "EME DRM" });
    else if (kind === "mse") send(MSG.CONTENT_MSE_CODEC, { codec: payload?.codec || "" });
    else if (kind === "mse-status") {
      mseArmedLocal = Boolean(payload?.armed);
      send(MSG.CONTENT_MSE_STATUS, { status: payload });
    } else if (kind === "mse-export") {
      mseArmedLocal = false;
      send(MSG.CONTENT_MSE_EXPORT, {
        title: document.title || "mse_capture",
        videoChunksB64: payload?.videoChunksB64 || [],
        audioChunksB64: payload?.audioChunksB64 || [],
        totalBytes: payload?.totalBytes || 0,
      });
    }
  });

  // Handle commands from Service Worker / UI
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "sf:trigger-rescan") {
      reportedUrls.clear();
      scanMediaElements();
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "sf:scan-gallery") {
      sendResponse({ ok: true, items: scanGallery(msg.minPx || 200) });
      return false;
    }
    if (msg?.type === "sf:toggle-page-recorder") {
      sendResponse(togglePageRecorder());
      return false;
    }
    if (msg?.type === "sf:get-page-recorder-state") {
      sendResponse({ recording: Boolean(activeRecorder && activeRecorder.state === "recording") });
      return false;
    }
    if (msg?.type === "sf:toggle-mse-capture") {
      const next = msg.action === "enable" ? true : msg.action === "disable" ? false : !mseArmedLocal;
      mseArmedLocal = next;
      postToBridge(next ? "mse-enable" : "mse-disable");
      sendResponse({ ok: true, armed: next });
      return false;
    }
    if (msg?.type === "sf:export-mse-capture") {
      postToBridge("mse-export");
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  // Initial scan + debounced DOM/SPA observer
  let lastHref = location.href;
  scanMediaElements();
  window.addEventListener("popstate", () => {
    lastHref = location.href;
    scanMediaElements();
  });
  window.addEventListener("hashchange", () => {
    lastHref = location.href;
    scanMediaElements();
  });
  let scanTimer = null;
  const observer = new MutationObserver(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      scanMediaElements();
      return;
    }
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanMediaElements();
    }, 900);
  });
  observer.observe(document.documentElement || document.body, { childList: true, subtree: true });
})();
