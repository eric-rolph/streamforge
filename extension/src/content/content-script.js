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
    CONTENT_FOCUSED_HINT: "sf:content-focused-hint",
    CONTENT_DETECTED_URL: "sf:content-detected-url",
    CONTENT_DRM_DETECTED: "sf:content-drm-detected",
    CONTENT_MSE_CODEC: "sf:content-mse-codec",
    CONTENT_MSE_STATUS: "sf:content-mse-status",
    CONTENT_MSE_EXPORT: "sf:content-mse-export",
    CONTENT_RECORDER_SAVE: "sf:content-recorder-save",
    OPEN_DASHBOARD: "sf:open-dashboard",
    PAIR_MERGE_TRACKS: "sf:pair-merge-tracks",
    HIDE_OVERLAY_DOMAIN: "sf:hide-overlay-domain",
    GET_STATE: "sf:get-state",
    START_DOWNLOAD: "sf:start-download",
  };

  const isTopFrame = window === window.top;
  let contextInvalidated = false, observer = null, perfObserver = null, videoViewObserver = null, overlayHost = null, overlaySaveBtn = null;
  function teardownIfInvalidated() {
    if (contextInvalidated) return true;
    try { if (chrome?.runtime?.id) return false; } catch { /* invalidated */ }
    contextInvalidated = true;
    try { observer?.disconnect(); perfObserver?.disconnect(); videoViewObserver?.disconnect(); overlayHost?.remove(); } catch { /* ignore */ }
    overlayHost = null;
    overlaySaveBtn = null;
    return true;
  }
  function send(type, payload = {}) {
    if (teardownIfInvalidated()) return;
    try {
      chrome.runtime.sendMessage({ type, ...payload }).catch(() => {});
    } catch { teardownIfInvalidated(); }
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
    "vimeo",
    "dailymotion",
    "brightcove",
    "jw player",
    "video.js",
    "wistia",
    "loom",
    "iframe player",
    "embedded player",
  ]);

  function cleanSingleLine(str, maxLen = 72) {
    const clean = String(str || "").replace(/\s+/g, " ").trim();
    if (!clean) return "";
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
  }

  function querySelectorAllDeep(selector, maxNodes = 4000) {
    const results = [];
    const seen = new Set();
    let visited = 0;
    const walk = (root) => {
      if (!root || visited >= maxNodes) return;
      let matched = [];
      try {
        matched = root.querySelectorAll(selector);
      } catch {
        return;
      }
      for (const el of matched) {
        if (!seen.has(el)) {
          seen.add(el);
          results.push(el);
        }
      }
      let all = [];
      try {
        all = root.querySelectorAll("*");
      } catch {
        return;
      }
      for (const el of all) {
        if (++visited >= maxNodes) break;
        if (el === overlayHost) continue;
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return results;
  }

  function closestDeep(el, selector) {
    let cur = el;
    while (cur) {
      if (cur.closest) {
        const hit = cur.closest(selector);
        if (hit) return hit;
      }
      const root = cur.getRootNode?.();
      cur = root && root !== document && root.host ? root.host : null;
    }
    return null;
  }

  function extractNearestPostTitle(video) {
    if (!video) return "";
    for (const attr of ["title", "aria-label"]) {
      const val = cleanSingleLine(video.getAttribute(attr) || "", 72);
      if (val && !GENERIC_VIDEO_LABELS.has(val.toLowerCase())) return val;
    }
    const shreddit = closestDeep(video, "shreddit-post[post-title]");
    if (shreddit) {
      const postTitle = cleanSingleLine(shreddit.getAttribute("post-title") || "", 72);
      if (postTitle) return postTitle;
    }
    const container = closestDeep(video, 'article, [data-testid="tweet"], [role="article"], figure, section');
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
      for (const sel of ['[itemprop="headline"]', 'h1[class*="headline" i]', "h1", "h2", "h3", "figcaption"]) {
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
  const reportedPerfUrls = new Set();
  const PERF_MEDIA_RE =
    /(\.(m3u8|mpd|mp4|m4v|webm|mov|mp3|m4a|aac|flac|opus|ogg|vtt|srt)(\?|#|$)|\(format=(m3u8|mpd)[^)]*\)|[?&](format|type|output)=(m3u8|hls|mpd|dash)(&|$)|mime_type=(video|audio)_mp4|\/video\/tos\/|dms\.licdn\.com\/playlist\/vid\/|video\.twimg\.com\/|v\.redd\.it\/|video\.bsky\.app\/|fbcdn\.net\/.*\.mp4|cdninstagram\.com\/.*\.mp4)/i;

  function reportPerfUrl(name) {
    if (!name || !/^https?:/i.test(name) || reportedPerfUrls.has(name) || reportedPerfUrls.size >= 300) return false;
    if (/\.(ts|m4s|cmfv|cmfa|png|jpg|jpeg|webp|gif|svg|css|js|woff2?)(\?|$)/i.test(name)) return false;
    if (/^https?:\/\/([^/]*\.)?(youtube\.com|youtu\.be|googlevideo\.com|youtube-nocookie\.com)\b/i.test(name)) return false;
    if (!PERF_MEDIA_RE.test(name)) return false;
    reportedPerfUrls.add(name);
    send(MSG.CONTENT_DETECTED_URL, { url: name });
    return true;
  }

  function scanPerformanceResources() {
    try {
      let sent = 0;
      for (const e of performance.getEntriesByType?.("resource") || []) {
        if (sent >= 120) break;
        if (reportPerfUrl(e?.name)) sent++;
      }
    } catch {
      // ignore
    }
  }

  const videoRatios = new WeakMap();
  const observedVideos = new WeakSet();
  let viewportReportTimer = null;

  function ensureVideoViewObserver() {
    if (videoViewObserver || typeof IntersectionObserver !== "function") return videoViewObserver;
    try {
      videoViewObserver = new IntersectionObserver(
        (entries) => {
          if (teardownIfInvalidated()) return;
          for (const en of entries) {
            videoRatios.set(en.target, Number(en.intersectionRatio) || 0);
          }
          scheduleViewportReport();
        },
        { threshold: [0, 0.25, 0.5, 0.75] }
      );
    } catch {
      videoViewObserver = null;
    }
    return videoViewObserver;
  }

  function observeVideoVisibility(video) {
    if (!video || observedVideos.has(video)) return;
    const obs = ensureVideoViewObserver();
    if (!obs) return;
    try {
      observedVideos.add(video);
      obs.observe(video);
    } catch {
      // ignore
    }
  }

  function extractCurrentRouteId() {
    const p = location.pathname || "";
    const patterns = [
      /\/reels?\/([A-Za-z0-9_-]{6,20})(?:\/|$)/i,
      /\/p\/([A-Za-z0-9_-]{6,20})(?:\/|$)/i,
      /\/status\/(\d{10,})(?:\/|$)/i,
      /\/video\/(\d{10,})(?:\/|$)/i,
      /\/comments\/([a-z0-9]{5,10})(?:\/|$)/i,
      /\/videos\/(\d{8,})(?:\/|$)/i,
    ];
    for (const re of patterns) {
      const m = re.exec(p);
      if (m?.[1]) return m[1];
    }
    return "";
  }

  function findCoverImageNearVideo(video) {
    try {
      let node = video?.parentElement;
      for (let depth = 0; depth < 3 && node && node !== document.body; depth++) {
        const imgs = node.querySelectorAll("img");
        for (const img of imgs) {
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (w < 120 || h < 120) continue;
          const url = absUrl(img.currentSrc || img.src || "");
          if (url) return url;
        }
        node = node.parentElement;
      }
    } catch {
      // ignore
    }
    return "";
  }

  let lastClickedVideo = null;

  function buildVideoPosterEntry(video, meta) {
    const rawPoster =
      absUrl(video.getAttribute("poster") || "") ||
      tryGrabVideoThumbnail(video) ||
      findCoverImageNearVideo(video);
    const postTitle = extractNearestPostTitle(video);
    const videoSrc = absUrl(video.currentSrc || video.src || "");
    const width = video.videoWidth || video.clientWidth || 0;
    const height = video.videoHeight || video.clientHeight || 0;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (!rawPoster && !postTitle && !videoSrc) return { rawPoster, postTitle, width, height, duration, entry: null };

    const trackedRatio = videoRatios.get(video);
    const inVpFallback = isVideoInViewport(video);
    const visibleRatio = typeof trackedRatio === "number" ? trackedRatio : inVpFallback ? 1 : 0;
    const inViewport = visibleRatio >= 0.25 || (trackedRatio === undefined && inVpFallback);
    const isPlaying = Boolean(!video.paused && !video.ended && video.readyState >= 2);
    const isFocused = Boolean(video === hoveredVideo || video === lastClickedVideo);
    return {
      rawPoster,
      postTitle,
      width,
      height,
      duration,
      entry: {
        src: videoSrc,
        poster: rawPoster || "",
        title: postTitle || "",
        width,
        height,
        duration,
        visibleRatio: Number(visibleRatio.toFixed(2)),
        inViewport,
        isPlaying,
        isFocused,
        routeId: extractCurrentRouteId(),
        pageUrl: location.href,
      },
    };
  }

  function reportVideoPostersOnly() {
    if (teardownIfInvalidated()) return;
    const meta = getPageMeta();
    const videoPosters = [];
    const seen = new Set();
    for (const video of querySelectorAllDeep("video")) {
      observeVideoVisibility(video);
      const { entry } = buildVideoPosterEntry(video, meta);
      if (!entry) continue;
      const key = `${entry.src}|${entry.poster}|${entry.title}|${entry.width}x${entry.height}`;
      if (!seen.has(key) && videoPosters.length < 30) {
        seen.add(key);
        videoPosters.push(entry);
      }
    }
    if (videoPosters.length) {
      send(MSG.CONTENT_VIDEO_POSTERS, { entries: videoPosters, pageUrl: location.href });
    }
  }

  function scheduleViewportReport() {
    if (viewportReportTimer) return;
    viewportReportTimer = setTimeout(() => {
      viewportReportTimer = null;
      reportVideoPostersOnly();
    }, 180);
  }

  function onVideoPlaybackChange(ev) {
    if (teardownIfInvalidated()) return;
    if (location.href !== lastHref) {
      lastHref = location.href;
      scanMediaElements();
      postToBridge("route-changed");
    }
    if (ev?.target instanceof HTMLVideoElement) {
      observeVideoVisibility(ev.target);
      scheduleViewportReport();
    }
  }
  document.addEventListener("play", onVideoPlaybackChange, true);
  document.addEventListener("pause", onVideoPlaybackChange, true);
  document.addEventListener("ended", onVideoPlaybackChange, true);
  document.addEventListener("pointerdown", (ev) => {
    if (teardownIfInvalidated()) return;
    const hit = ev.target instanceof HTMLVideoElement ? ev.target : findVideoAtPoint(ev.clientX, ev.clientY);
    if (hit) {
      lastClickedVideo = hit;
      scheduleViewportReport();
    }
  }, true);

  function scanMediaElements() {
    if (teardownIfInvalidated()) return;
    const meta = getPageMeta();
    if (isTopFrame) send(MSG.CONTENT_PAGE_META, { meta });
    scanPerformanceResources();

    const videoPosters = [];
    const seenPosters = new Set();

    for (const video of querySelectorAllDeep("video")) {
      if (video.mediaKeys) { send(MSG.CONTENT_DRM_DETECTED, { detail: "EME MediaKeys" }); postToBridge("drm-detected"); }
      observeVideoVisibility(video);
      const { rawPoster, postTitle, width, height, duration, entry } = buildVideoPosterEntry(video, meta);
      const poster = rawPoster || meta.poster;

      // Capture poster/title/src metadata for ALL <video> elements, including blob: MSE players
      if (entry) {
        const pKey = `${entry.src}|${entry.poster}|${entry.title}|${width}x${height}`;
        if (!seenPosters.has(pKey) && videoPosters.length < 30) {
          seenPosters.add(pKey);
          videoPosters.push(entry);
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
        const frameSafeTitle =
          !isTopFrame && GENERIC_VIDEO_LABELS.has(String(meta.title || "").toLowerCase()) ? "" : meta.title;
        send(MSG.CONTENT_MEDIA_ELEMENT, {
          element: {
            url,
            kind: "video",
            width,
            height,
            duration,
            poster,
            title: postTitle || video.getAttribute("title") || video.getAttribute("aria-label") || frameSafeTitle,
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

    for (const audio of querySelectorAllDeep("audio")) {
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
    for (const v of querySelectorAllDeep("video")) {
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
    if (video.mediaKeys) return { recording: false, error: "DRM-protected video cannot be recorded." };
    const captureFn = video.captureStream || video.mozCaptureStream;
    if (typeof captureFn !== "function") {
      return { recording: false, error: "Video captureStream() is not supported on this element." };
    }
    try {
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
    } catch (err) {
      activeRecorder = null;
      recordedChunks = [];
      return { recording: false, error: err?.message || "Cannot record this video element." };
    }
  }

  // --- Discreet Closed-Shadow Floating Quick-Grab Pill on hovered <video> ---
  let overlayBlockedBySettings = false;
  let overlayCornerOnly = false;
  let overlayDismissCooldownUntil = 0;
  let overlayEnabled = true;
  let overlayHideTimer = null;
  let hoveredVideo = null;

  function extractOverlayTokens(str) {
    const tokens = new Set();
    if (!str || typeof str !== "string" || str.startsWith("data:")) return tokens;
    try {
      const u = new URL(str);
      for (const seg of u.pathname.split("/")) {
        const stem = decodeURIComponent(seg).replace(/\.[a-z0-9]{2,5}$/i, "");
        for (const part of stem.split(/[-_/.,?&=#]+/)) {
          if (/^\d{8,}$/.test(part) || (part.length >= 6 && !/^(playlist|master|manifest|index|video|stream|media|poster|thumb|medium|large|amplify|amplify_video|ext_tw_video)$/i.test(part))) {
            tokens.add(part.toLowerCase());
          }
        }
      }
    } catch {
      // ignore
    }
    return tokens;
  }

  function matchItemForVideo(video, items, activeViewportItemId = "") {
    const candidates = (items || []).filter((it) => !it.isRawSegment && !it.isDrm && it.kind !== "subtitle");
    if (!candidates.length) return null;
    if (!video) {
      return (activeViewportItemId && candidates.find((it) => it.id === activeViewportItemId)) || candidates[0];
    }

    const vSrc = absUrl(video.currentSrc || video.src || "");
    if (vSrc) {
      const cleanSrc = vSrc.split("#")[0];
      const bySrc = candidates.find((it) => (it.url || "").split("#")[0] === cleanSrc);
      if (bySrc) return bySrc;
    }

    const poster = absUrl(video.getAttribute("poster") || "") || findCoverImageNearVideo(video);
    if (poster) {
      const pTokens = extractOverlayTokens(poster);
      if (pTokens.size) {
        const byTok = candidates.find((it) => {
          const iTokens = extractOverlayTokens(it.url);
          for (const t of pTokens) if (iTokens.has(t)) return true;
          return false;
        });
        if (byTok) return byTok;
      }
    }

    const postTitle = extractNearestPostTitle(video).toLowerCase();
    if (postTitle) {
      const byTitle = candidates.find((it) => String(it.title || "").toLowerCase() === postTitle);
      if (byTitle) return byTitle;
    }

    if (activeViewportItemId) {
      const byActive = candidates.find((it) => it.id === activeViewportItemId);
      if (byActive) return byActive;
    }

    return candidates[0];
  }

  let lastOverlayLabelVideo = null;
  let lastOverlayLabelTs = 0;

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
    overlaySaveBtn = saveBtn;
    saveBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (teardownIfInvalidated()) return;
      const targetVideo = hoveredVideo;
      if (targetVideo) reportVideoPostersOnly();
      chrome.runtime.sendMessage({ type: MSG.GET_STATE }, (res) => {
        if (chrome.runtime.lastError || teardownIfInvalidated()) return;
        const items = res?.state?.tabItems || [];
        const picked = matchItemForVideo(targetVideo, items, res?.state?.activeViewportItemId || "");
        if (picked) {
          saveBtn.textContent = "Queued";
          if (picked.suggestedAudioId) {
            send(MSG.PAIR_MERGE_TRACKS, { videoItemId: picked.id, audioItemId: picked.suggestedAudioId });
          } else {
            send(MSG.START_DOWNLOAD, {
              item: picked,
              format: picked.kind === "audio" || picked.isAudioOnly ? "m4a" : "mp4",
            });
          }
          setTimeout(() => (saveBtn.textContent = picked.resolution ? `Save ${picked.resolution}` : "Save"), 1800);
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
      if (teardownIfInvalidated()) return;
      const targetVideo = hoveredVideo;
      chrome.runtime.sendMessage({ type: MSG.GET_STATE }, (res) => {
        if (chrome.runtime.lastError || teardownIfInvalidated()) return;
        const items = res?.state?.tabItems || [];
        const picked = matchItemForVideo(targetVideo, items, res?.state?.activeViewportItemId || "");
        send(MSG.OPEN_DASHBOARD, { focusItemId: picked?.id || "" });
      });
    });

    const closeBtn = document.createElement("button");
    closeBtn.className = "close";
    closeBtn.title = "Hide until you hover this corner";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      overlayCornerOnly = true;
      overlayDismissCooldownUntil = Date.now() + 900;
      if (overlayHideTimer) clearTimeout(overlayHideTimer);
      host.style.display = "none";
      hoveredVideo = null;
    });

    pill.append(dot, label, saveBtn, studioBtn, closeBtn);
    shadow.append(style, pill);
    host.addEventListener("mouseenter", () => {
      if (overlayHideTimer) clearTimeout(overlayHideTimer);
    });
    host.addEventListener("mouseleave", () => scheduleHideOverlay(overlayCornerOnly ? 400 : 900));

    (document.body || document.documentElement).appendChild(host);
    overlayHost = host;
    return host;
  }

  function refreshOverlaySaveLabel(video) {
    if (!overlaySaveBtn || teardownIfInvalidated()) return;
    const now = Date.now();
    if (video === lastOverlayLabelVideo && now - lastOverlayLabelTs < 1500) return;
    lastOverlayLabelVideo = video;
    lastOverlayLabelTs = now;
    try {
      chrome.runtime.sendMessage({ type: MSG.GET_STATE }, (res) => {
        if (chrome.runtime.lastError || teardownIfInvalidated() || hoveredVideo !== video || !overlaySaveBtn) return;
        const picked = matchItemForVideo(video, res?.state?.tabItems || [], res?.state?.activeViewportItemId || "");
        overlaySaveBtn.textContent = picked?.resolution ? `Save ${picked.resolution}` : "Save";
      });
    } catch {
      // ignore
    }
  }

  function positionOverlayForVideo(video) {
    if (!overlayEnabled || overlayBlockedBySettings) return;
    const rect = video.getBoundingClientRect();
    if (rect.width < 240 || rect.height < 140) return;
    const host = buildOverlay();
    const vw = window.innerWidth || document.documentElement.clientWidth || rect.right + 10;
    host.style.top = `${Math.max(8, rect.top + 10)}px`;
    host.style.right = `${Math.max(8, vw - rect.right + 10)}px`;
    host.style.left = "auto";
    host.style.display = "block";
    hoveredVideo = video;
    refreshOverlaySaveLabel(video);
  }

  function scheduleHideOverlay(delayMs = 900) {
    if (overlayHideTimer) clearTimeout(overlayHideTimer);
    overlayHideTimer = setTimeout(() => {
      if (overlayHost) overlayHost.style.display = "none";
      hoveredVideo = null;
    }, delayMs);
  }

  function isPointInVideoCornerHotzone(video, x, y) {
    const r = video.getBoundingClientRect();
    if (r.width < 240 || r.height < 140) return false;
    return x >= Math.max(r.left, r.right - 250) && x <= r.right + 6 && y >= Math.max(0, r.top - 4) && y <= Math.min(r.bottom, r.top + 74);
  }

  let lastHoverCheckTs = 0;
  function findVideoAtPoint(x, y) {
    try {
      const stack = document.elementsFromPoint?.(x, y) || [];
      for (const el of stack) {
        if (el instanceof HTMLVideoElement) return el;
      }
    } catch { /* ignore */ }
    for (const v of querySelectorAllDeep("video")) {
      const r = v.getBoundingClientRect();
      if (r.width >= 240 && r.height >= 140 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return v;
      }
    }
    return null;
  }

  function handlePointerForOverlay(ev) {
    if (teardownIfInvalidated()) return;
    if (!overlayEnabled || overlayBlockedBySettings) return;
    const target = ev.target;
    if (overlayHost && (target === overlayHost || overlayHost.contains(target))) {
      if (overlayHideTimer) clearTimeout(overlayHideTimer);
      return;
    }
    const now = Date.now();
    if (ev.type === "mousemove" && now - lastHoverCheckTs < 60) return;
    lastHoverCheckTs = now;
    const hitVideo = target instanceof HTMLVideoElement ? target : findVideoAtPoint(ev.clientX, ev.clientY);

    if (!overlayCornerOnly) {
      if (hitVideo) {
        if (overlayHideTimer) clearTimeout(overlayHideTimer);
        positionOverlayForVideo(hitVideo);
      } else if (hoveredVideo && !hoveredVideo.contains(target)) {
        const r = hoveredVideo.getBoundingClientRect();
        const inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
        if (!inside) scheduleHideOverlay(900);
      }
      return;
    }

    if (now < overlayDismissCooldownUntil) return;
    if (hitVideo && isPointInVideoCornerHotzone(hitVideo, ev.clientX, ev.clientY)) {
      if (overlayHideTimer) clearTimeout(overlayHideTimer);
      positionOverlayForVideo(hitVideo);
    } else if (overlayHost && overlayHost.style.display !== "none") {
      scheduleHideOverlay(400);
    }
  }

  document.addEventListener("mouseover", handlePointerForOverlay, true);
  document.addEventListener("mousemove", handlePointerForOverlay, { capture: true, passive: true });

  // Sync overlay setting from background once on load
  try {
    chrome.runtime.sendMessage({ type: MSG.GET_STATE }, (res) => {
      if (chrome.runtime.lastError) return;
      const s = res?.state?.settings;
      if (s?.floatingOverlay === false) overlayEnabled = false;
      const blocked = [...(s?.hiddenOverlayDomains || []), ...(s?.blacklistDomains || [])].some(
        (d) => location.hostname === d || location.hostname.endsWith("." + d)
      );
      if (blocked) overlayBlockedBySettings = true;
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
    else if (kind === "focused-hint" && payload) send(MSG.CONTENT_FOCUSED_HINT, { hint: payload });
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

  document.addEventListener("encrypted", () => {
    if (!teardownIfInvalidated()) { send(MSG.CONTENT_DRM_DETECTED, { detail: "EME Encrypted" }); postToBridge("drm-detected"); }
  }, true);
  try {
    if (typeof PerformanceObserver === "function") {
      perfObserver = new PerformanceObserver((list) => {
        if (!teardownIfInvalidated()) for (const entry of list.getEntries()) reportPerfUrl(entry?.name);
      });
      perfObserver.observe({ type: "resource", buffered: true });
    }
  } catch { /* ignore */ }
  // Flush any early page-bridge URLs captured between document_start and document_idle
  postToBridge("content-ready");

  // Handle commands from Service Worker / UI
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "sf:trigger-rescan") {
      reportedUrls.clear();
      reportedPerfUrls.clear();
      scanMediaElements();
      postToBridge("rescan-bridge");
      if (isTopFrame) sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "sf:scan-gallery") {
      if (!isTopFrame) return false;
      sendResponse({ ok: true, items: scanGallery(msg.minPx || 200) });
      return false;
    }
    if (msg?.type === "sf:toggle-page-recorder") {
      const hasLocal = Boolean(activeRecorder || findLargestVideo());
      if (!isTopFrame) {
        if (!hasLocal) return false;
        sendResponse(togglePageRecorder());
        return false;
      }
      if (!hasLocal && document.querySelector("iframe")) {
        setTimeout(() => sendResponse(togglePageRecorder()), 70);
        return true;
      }
      sendResponse(togglePageRecorder());
      return false;
    }
    if (msg?.type === "sf:get-page-recorder-state") {
      const isRec = Boolean(activeRecorder && activeRecorder.state === "recording");
      const hasLocal = Boolean(activeRecorder || findLargestVideo());
      if (!isTopFrame) {
        if (!hasLocal) return false;
        sendResponse({ recording: isRec });
        return false;
      }
      if (!hasLocal && document.querySelector("iframe")) {
        setTimeout(() => sendResponse({ recording: isRec }), 70);
        return true;
      }
      sendResponse({ recording: isRec });
      return false;
    }
    if (msg?.type === "sf:toggle-mse-capture") {
      const next = msg.action === "enable" ? true : msg.action === "disable" ? false : !mseArmedLocal;
      mseArmedLocal = next;
      postToBridge(next ? "mse-enable" : "mse-disable");
      if (isTopFrame) sendResponse({ ok: true, armed: next });
      return false;
    }
    if (msg?.type === "sf:export-mse-capture") {
      postToBridge("mse-export");
      if (isTopFrame) sendResponse({ ok: true });
      return false;
    }
    return false;
  });

  // Initial scan + debounced DOM/SPA observer
  let lastHref = location.href;
  let lastScrollRouteCheck = 0;
  scanMediaElements();
  window.addEventListener("popstate", () => {
    lastHref = location.href;
    scanMediaElements();
    postToBridge("route-changed");
  });
  window.addEventListener("hashchange", () => {
    lastHref = location.href;
    scanMediaElements();
    postToBridge("route-changed");
  });
  window.addEventListener(
    "scroll",
    () => {
      if (teardownIfInvalidated()) return;
      if (overlayHost && overlayHost.style.display !== "none") {
        if (overlayHideTimer) clearTimeout(overlayHideTimer);
        overlayHost.style.display = "none";
        hoveredVideo = null;
      }
      const now = Date.now();
      if (now - lastScrollRouteCheck < 350) return;
      lastScrollRouteCheck = now;
      if (location.href !== lastHref) {
        lastHref = location.href;
        scanMediaElements();
        postToBridge("route-changed");
      }
    },
    { passive: true, capture: true }
  );
  let scanTimer = null;
  observer = new MutationObserver(() => {
    if (teardownIfInvalidated()) return;
    if (location.href !== lastHref) {
      lastHref = location.href;
      scanMediaElements();
      postToBridge("route-changed");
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
