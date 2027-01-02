/**
 * MAIN-world strictly read-only passive observer for DRM (EME), MSE codecs,
 * manifest URLs requested through JS/Service Workers, AND opt-in non-DRM
 * MSE SourceBuffer capture.
 *
 * SAFETY: If setMediaKeys() / EME DRM is EVER invoked on the page, MSE capture
 * immediately disarms, wipes every captured buffer, and notifies the extension.
 */
(() => {
  if (window.__STREAMFORGE_BRIDGE_ACTIVE__) return;
  window.__STREAMFORGE_BRIDGE_ACTIVE__ = true;

  const MEDIA_URL_RE =
    /(\.(m3u8|mpd|mp4|m4v|webm|mkv|mov|mp3|m4a|aac|flac|opus|ogg|vtt|srt)(\?|#|$)|\(format=(m3u8|mpd)[^)]*\)|[?&](format|type|output)=(m3u8|hls|mpd|dash)(&|$)|mime_type=(video|audio)_mp4|\/video\/tos\/|dms\.licdn\.com\/playlist\/vid\/)/i;
  const FAST_JSON_KEYWORDS = [
    ".m3u8", ".mpd", "video_info", "video_versions", "playable_url",
    "browser_native_", "mime_type=video_mp4", "video.twimg.com",
    "fbcdn.net", "cdninstagram.com", "video.bsky.app", "v.redd.it",
    "contentUrl", "hlsUrl", "dashUrl", "playbackUrl", "streamUrl",
    "manifestUrl", "videoUrl", "base_url",
  ];
  const MAX_MSE_BYTES_PER_TRACK = 250 * 1024 * 1024;
  const seenUrls = new Set();
  const pendingUrls = [];
  let pendingFocusedHint = null;
  let contentReady = false;

  let drmSeen = false, mseArmed = false, hooksInstalled = false;
  let origSetMediaKeys = null, origAddSourceBuffer = null, origAppendBuffer = null;
  const sbMeta = new WeakMap();
  let videoChunks = [];
  let audioChunks = [];
  let videoBytes = 0;
  let audioBytes = 0;
  let mseReportTimer = null;

  function uninstallMseHooks() {
    if (!hooksInstalled) return;
    try {
      if (origSetMediaKeys) HTMLMediaElement.prototype.setMediaKeys = origSetMediaKeys;
      if (origAddSourceBuffer && window.MediaSource?.prototype) window.MediaSource.prototype.addSourceBuffer = origAddSourceBuffer;
      if (origAppendBuffer && window.SourceBuffer?.prototype) window.SourceBuffer.prototype.appendBuffer = origAppendBuffer;
    } catch { /* ignore */ }
    origSetMediaKeys = origAddSourceBuffer = origAppendBuffer = null;
    hooksInstalled = false;
  }

  function post(kind, payload) {
    try {
      window.postMessage({ source: "streamforge-bridge", kind, payload }, "*");
    } catch {
      // ignore
    }
  }

  function wipeMseBuffers(blockedByDrm = false) {
    mseArmed = false;
    videoChunks = [];
    audioChunks = [];
    videoBytes = 0;
    audioBytes = 0;
    uninstallMseHooks();
    post("mse-status", { armed: false, videoBytes: 0, audioBytes: 0, chunks: 0, blockedByDrm });
  }

  function scheduleMseStatus() {
    if (mseReportTimer) return;
    mseReportTimer = setTimeout(() => {
      mseReportTimer = null;
      post("mse-status", {
        armed: mseArmed,
        videoBytes,
        audioBytes,
        chunks: videoChunks.length + audioChunks.length,
        blockedByDrm: drmSeen,
      });
    }, 800);
  }

  function bytesToBase64(uint8) {
    const chunkSize = 0x8000;
    let bin = "";
    for (let i = 0; i < uint8.length; i += chunkSize) {
      bin += String.fromCharCode.apply(null, uint8.subarray(i, i + chunkSize));
    }
    return btoa(bin);
  }

  function unescapeEmbeddedText(str) {
    return String(str || "")
      .replace(/\\\//g, "/")
      .replace(/\\u0026/gi, "&")
      .replace(/\\u003d/gi, "=")
      .replace(/\\u0025/gi, "%")
      .replace(/&#x0*26;/gi, "&")
      .replace(/&#0*38;/gi, "&")
      .replace(/&amp;/gi, "&");
  }

  function decodeHtmlAmpersands(rawUrl) {
    return String(rawUrl || "")
      .replace(/&#x0*26;/gi, "&")
      .replace(/&#0*38;/gi, "&")
      .replace(/&amp;/gi, "&");
  }

  function isUnsignedMetaCdnUrl(absUrl) {
    try {
      const u = new URL(absUrl);
      if (!/(^|\.)(cdninstagram\.com|fbcdn\.net)$/i.test(u.hostname)) return false;
      if (/amp%3b/i.test(absUrl)) return true;
      return !(u.searchParams.has("oh") && u.searchParams.has("oe"));
    } catch {
      return false;
    }
  }

  function reportUrl(rawUrl) {
    try {
      if (!rawUrl || typeof rawUrl !== "string") return;
      const decoded = decodeHtmlAmpersands(rawUrl);
      const abs = new URL(decoded, location.href).href;
      if (!/^https?:/i.test(abs)) return;
      if (!MEDIA_URL_RE.test(abs)) return;
      if (isUnsignedMetaCdnUrl(abs)) return;
      if (seenUrls.has(abs)) return;
      if (seenUrls.size > 300) return;
      seenUrls.add(abs);
      if (!contentReady && pendingUrls.length < 150) pendingUrls.push(abs);
      post("url", { url: abs });
    } catch {
      // ignore
    }
  }

  function extractMediaUrlsFromText(text) {
    if (!text || typeof text !== "string" || text.length < 50 || text.length > 600000) return;
    let hasHint = false;
    for (let i = 0; i < FAST_JSON_KEYWORDS.length; i++) {
      if (text.indexOf(FAST_JSON_KEYWORDS[i]) !== -1) {
        hasHint = true;
        break;
      }
    }
    if (!hasHint) return;

    const normalized = unescapeEmbeddedText(text);
    const urlRe = /https?:\/\/[^\s"'`<>\\)]+/gi;
    const byNumericId = new Map(); // id -> { manifests: [], mp4s: [] }
    const standalone = [];

    let m;
    let hits = 0;
    while ((m = urlRe.exec(normalized)) !== null && hits < 150) {
      let cand = m[0].replace(/[),;]+$/, "");
      if (/^https?:\/\/([^/]*\.)?(youtube\.com|youtu\.be|googlevideo\.com|youtube-nocookie\.com)\b/i.test(cand)) continue;
      if (/^https?:\/\/([^/]*\.)?(2mdn\.net|fwmrm\.net|innovid\.com|doubleclick\.net|googlesyndication\.com|spotxchange\.com|springserve\.com|teads\.tv|extremereach\.io|serving-sys\.com|flashtalking\.com|tremorhub\.com)\b/i.test(cand)) continue;
      if (/\.(ts|m4s|cmfv|cmfa)(\?|$)/i.test(cand)) continue;
      const isManifest =
        /\.(m3u8|mpd)(\?|$)/i.test(cand) ||
        /\(format=(m3u8|mpd)[^)]*\)/i.test(cand) ||
        /[?&](format|type|output)=(m3u8|hls|mpd|dash)(&|$)/i.test(cand);
      const isMp4 = /\.(mp4|m4v)(\?|$)/i.test(cand) || /mime_type=video_mp4/i.test(cand);
      if (!isManifest && !isMp4) continue;
      hits++;

      const idMatch = /\/(\d{10,})\//.exec(cand);
      if (idMatch) {
        const key = idMatch[1];
        let bucket = byNumericId.get(key);
        if (!bucket) {
          bucket = { manifests: [], mp4s: [] };
          byNumericId.set(key, bucket);
        }
        if (isManifest) bucket.manifests.push(cand);
        else bucket.mp4s.push(cand);
      } else {
        standalone.push(cand);
      }
    }

    const scoreMp4 = (u) => {
      if (/1080|hd|high/i.test(u)) return 4;
      if (/720/i.test(u)) return 3;
      if (/480|540/i.test(u)) return 2;
      return 1;
    };

    for (const bucket of byNumericId.values()) {
      if (bucket.manifests.length) {
        for (const mu of new Set(bucket.manifests)) reportUrl(mu);
      } else if (bucket.mp4s.length) {
        bucket.mp4s.sort((a, b) => scoreMp4(b) - scoreMp4(a));
        reportUrl(bucket.mp4s[0]);
      }
    }
    for (const su of new Set(standalone)) reportUrl(su);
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

  function decodeEfgAssetId(urlStr) {
    try {
      const u = new URL(urlStr);
      const qp = u.searchParams.get("xpv_asset_id");
      if (qp && /^\d{6,}$/.test(qp)) return qp;
      const raw = u.searchParams.get("efg");
      if (!raw || raw.length > 2048) return "";
      const norm = raw.replace(/-/g, "+").replace(/_/g, "/");
      const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
      const json = JSON.parse(atob(padded));
      return json?.xpv_asset_id !== undefined && json?.xpv_asset_id !== null ? String(json.xpv_asset_id) : "";
    } catch {
      return "";
    }
  }

  function extractRouteHintsFromText(text, routeId) {
    if (!routeId || !text || typeof text !== "string" || text.length < 40) return null;
    const markers = [`"code":"${routeId}"`, `"shortcode":"${routeId}"`, `"code": "${routeId}"`, `"shortcode": "${routeId}"`, `/${routeId}`];
    let idx = -1;
    for (const mk of markers) {
      idx = text.indexOf(mk);
      if (idx !== -1) break;
    }
    if (idx === -1) return null;
    const winStart = Math.max(0, idx - 2000);
    const winEnd = Math.min(text.length, idx + 16000);
    const slice = unescapeEmbeddedText(text.slice(winStart, winEnd));

    const assetIds = new Set();
    const assetRe = /"xpv_asset_id"\s*:\s*"?(\d{6,})"?/gi;
    let am;
    while ((am = assetRe.exec(slice)) !== null && assetIds.size < 12) {
      assetIds.add(am[1]);
    }

    const urls = [];
    const seen = new Set();
    const urlRe = /https?:\/\/[^\s"'`<>\\)]+/gi;
    let um;
    while ((um = urlRe.exec(slice)) !== null && urls.length < 30) {
      const cand = um[0].replace(/[),;]+$/, "");
      if (/^https?:\/\/([^/]*\.)?(youtube\.com|youtu\.be|googlevideo\.com|youtube-nocookie\.com)\b/i.test(cand)) continue;
      if (/^https?:\/\/([^/]*\.)?(2mdn\.net|fwmrm\.net|innovid\.com|doubleclick\.net|googlesyndication\.com|spotxchange\.com|springserve\.com|teads\.tv|extremereach\.io|serving-sys\.com|flashtalking\.com|tremorhub\.com)\b/i.test(cand)) continue;
      if (/\.(ts|m4s|cmfv|cmfa)(\?|$)/i.test(cand)) continue;
      const isMedia =
        /\.(m3u8|mpd|mp4|m4v)(\?|$)/i.test(cand) ||
        /mime_type=video_mp4/i.test(cand) ||
        /\(format=(m3u8|mpd)[^)]*\)/i.test(cand);
      if (!isMedia) continue;
      const aid = decodeEfgAssetId(cand);
      if (aid) assetIds.add(aid);
      if (!seen.has(cand)) {
        seen.add(cand);
        urls.push(cand);
      }
    }

    let poster = "";
    const posterRe = /"(?:display_url|thumbnailUrl|thumbnail_url|poster|image_versions2)"\s*:\s*(?:\{[^}]{0,240}"url"\s*:\s*)?"(https?:\/\/[^"]+)"/i;
    const pm = posterRe.exec(slice);
    if (pm?.[1]) poster = decodeHtmlAmpersands(pm[1].replace(/\\"/g, '"'));

    let title = "";
    const capRe = /"caption"\s*:\s*(?:\{[^}]{0,120}"text"\s*:\s*)?"([^"\\]{4,120})"/i;
    const cm = capRe.exec(slice);
    if (cm?.[1]) {
      title = cm[1].replace(/\s+/g, " ").trim();
    } else {
      const txtRe = /"text"\s*:\s*"([^"\\]{6,120})"/i;
      const tm = txtRe.exec(slice);
      if (tm?.[1]) title = tm[1].replace(/\s+/g, " ").trim();
    }

    if (!assetIds.size && !urls.length && !poster) return null;
    return {
      routeId,
      pageUrl: location.href,
      assetIds: [...assetIds],
      urls,
      poster,
      title,
    };
  }

  function scanHydrationScripts() {
    try {
      const routeId = extractCurrentRouteId();
      const host = (location.hostname || "").toLowerCase();
      const isMetaGiantFeed = /(?:^|\.)(instagram|facebook)\.com$/.test(host);
      const scripts = document.querySelectorAll(
        'script[type="application/json"], script[type="application/ld+json"], script#__NEXT_DATA__, script#__UNIVERSAL_DATA_FOR_REHYDRATION__'
      );
      for (const s of scripts) {
        const text = s.textContent || "";
        if (!text) continue;
        const hint = routeId ? extractRouteHintsFromText(text, routeId) : null;
        if (hint) {
          if (!contentReady) pendingFocusedHint = hint;
          post("focused-hint", hint);
          for (const u of hint.urls) reportUrl(u);
          if (isMetaGiantFeed && text.length > 30000) continue;
        }
        extractMediaUrlsFromText(text);
      }
    } catch {
      // ignore
    }
  }

  // Listen for opt-in MSE capture commands from isolated content script
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.data?.source !== "streamforge-content") return;
    const { cmd } = ev.data;
    if (cmd === "mse-enable") {
      if (drmSeen || [...document.querySelectorAll("video")].some((v) => v.mediaKeys)) {
        drmSeen = true;
        wipeMseBuffers(true);
        post("drm", { detail: "EME MediaKeys" });
        return;
      }
      videoChunks = [];
      audioChunks = [];
      videoBytes = 0;
      audioBytes = 0;
      mseArmed = true;
      installMseHooks();
      post("mse-status", { armed: true, videoBytes: 0, audioBytes: 0, chunks: 0, blockedByDrm: false });
    } else if (cmd === "mse-disable") {
      wipeMseBuffers(false);
    } else if (cmd === "drm-detected") {
      drmSeen = true;
      wipeMseBuffers(true);
    } else if (cmd === "mse-export") {
      if (drmSeen) {
        wipeMseBuffers(true);
        return;
      }
      const vB64 = videoChunks.map(bytesToBase64);
      const aB64 = audioChunks.map(bytesToBase64);
      const totalBytes = videoBytes + audioBytes;
      wipeMseBuffers(false);
      post("mse-export", { videoChunksB64: vB64, audioChunksB64: aB64, totalBytes });
    } else if (cmd === "content-ready") {
      contentReady = true;
      if (pendingFocusedHint) {
        const h = pendingFocusedHint;
        pendingFocusedHint = null;
        post("focused-hint", h);
      }
      const queued = pendingUrls.splice(0);
      for (const u of queued) post("url", { url: u });
    } else if (cmd === "rescan-bridge") {
      seenUrls.clear();
      pendingUrls.length = 0;
      pendingFocusedHint = null;
      scanHydrationScripts();
    } else if (cmd === "route-changed") {
      scanHydrationScripts();
    }
  });

  // Opt-in MSE & EME hooks — installed ONLY when user clicks MSE (zero startup monkey-patching)
  function installMseHooks() {
    if (hooksInstalled) return;
    try {
      origSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;
      if (typeof origSetMediaKeys === "function") {
        HTMLMediaElement.prototype.setMediaKeys = function (mediaKeys) {
          if (mediaKeys) { drmSeen = true; wipeMseBuffers(true); post("drm", { detail: "EME MediaKeys" }); }
          return (origSetMediaKeys || HTMLMediaElement.prototype.setMediaKeys).apply(this, arguments);
        };
      }
      origAddSourceBuffer = window.MediaSource?.prototype?.addSourceBuffer || null;
      if (typeof origAddSourceBuffer === "function") {
        window.MediaSource.prototype.addSourceBuffer = function (mimeType) {
          const sb = origAddSourceBuffer.apply(this, arguments);
          if (mimeType) { post("mse", { codec: String(mimeType) }); sbMeta.set(sb, String(mimeType).toLowerCase().startsWith("audio/") ? "audio" : "video"); }
          return sb;
        };
      }
      origAppendBuffer = window.SourceBuffer?.prototype?.appendBuffer || null;
      if (typeof origAppendBuffer === "function") {
        window.SourceBuffer.prototype.appendBuffer = function (data) {
          if (mseArmed && !drmSeen && data) {
            try {
              const view = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
              const copy = new Uint8Array(view);
              if (sbMeta.get(this) === "audio") {
                if (audioBytes + copy.byteLength <= MAX_MSE_BYTES_PER_TRACK) { audioChunks.push(copy); audioBytes += copy.byteLength; }
              } else if (videoBytes + copy.byteLength <= MAX_MSE_BYTES_PER_TRACK) { videoChunks.push(copy); videoBytes += copy.byteLength; }
              scheduleMseStatus();
            } catch { /* ignore */ }
          }
          return origAppendBuffer.apply(this, arguments);
        };
      }
      hooksInstalled = true;
    } catch { uninstallMseHooks(); }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scanHydrationScripts, { once: true });
  } else {
    scanHydrationScripts();
  }
})();
