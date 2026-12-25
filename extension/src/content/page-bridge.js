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

  const MEDIA_URL_RE = /\.(m3u8|mpd|mp4|m4v|webm|mkv|mov|mp3|m4a|aac|flac|opus|ogg|vtt|srt)(\?|#|$)/i;
  const MAX_MSE_BYTES_PER_TRACK = 250 * 1024 * 1024;
  const seenUrls = new Set();

  let drmSeen = false;
  let mseArmed = false;
  let videoChunks = [];
  let audioChunks = [];
  let videoBytes = 0;
  let audioBytes = 0;
  let mseReportTimer = null;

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

  function reportUrl(rawUrl) {
    try {
      if (!rawUrl || typeof rawUrl !== "string") return;
      const abs = new URL(rawUrl, location.href).href;
      if (!/^https?:/i.test(abs)) return;
      if (!MEDIA_URL_RE.test(abs)) return;
      if (seenUrls.has(abs)) return;
      if (seenUrls.size > 300) return;
      seenUrls.add(abs);
      post("url", { url: abs });
    } catch {
      // ignore
    }
  }

  // Listen for opt-in MSE capture commands from isolated content script
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || ev.data?.source !== "streamforge-content") return;
    const { cmd } = ev.data;
    if (cmd === "mse-enable") {
      if (drmSeen) {
        wipeMseBuffers(true);
        return;
      }
      videoChunks = [];
      audioChunks = [];
      videoBytes = 0;
      audioBytes = 0;
      mseArmed = true;
      post("mse-status", { armed: true, videoBytes: 0, audioBytes: 0, chunks: 0, blockedByDrm: false });
    } else if (cmd === "mse-disable") {
      wipeMseBuffers(false);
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
    }
  });

  // Passive DRM (EME) detection — immediately aborts & wipes MSE capture!
  try {
    const origSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;
    if (typeof origSetMediaKeys === "function") {
      HTMLMediaElement.prototype.setMediaKeys = function (mediaKeys) {
        if (mediaKeys) {
          drmSeen = true;
          wipeMseBuffers(true);
          post("drm", { detail: "EME MediaKeys" });
        }
        return origSetMediaKeys.apply(this, arguments);
      };
    }
  } catch {
    // ignore
  }

  // Passive MSE codec & opt-in non-DRM buffer observer
  const sbMeta = new WeakMap();
  try {
    const origAddSourceBuffer = window.MediaSource?.prototype?.addSourceBuffer;
    if (typeof origAddSourceBuffer === "function") {
      window.MediaSource.prototype.addSourceBuffer = function (mimeType) {
        const sb = origAddSourceBuffer.apply(this, arguments);
        if (mimeType) {
          const lower = String(mimeType).toLowerCase();
          post("mse", { codec: String(mimeType) });
          sbMeta.set(sb, lower.startsWith("audio/") ? "audio" : "video");
        }
        return sb;
      };
    }

    const origAppendBuffer = window.SourceBuffer?.prototype?.appendBuffer;
    if (typeof origAppendBuffer === "function") {
      window.SourceBuffer.prototype.appendBuffer = function (data) {
        if (mseArmed && !drmSeen && data) {
          try {
            const trackKind = sbMeta.get(this) || "video";
            const view = ArrayBuffer.isView(data)
              ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              : new Uint8Array(data);
            const copy = new Uint8Array(view);
            if (trackKind === "audio") {
              if (audioBytes + copy.byteLength <= MAX_MSE_BYTES_PER_TRACK) {
                audioChunks.push(copy);
                audioBytes += copy.byteLength;
              }
            } else if (videoBytes + copy.byteLength <= MAX_MSE_BYTES_PER_TRACK) {
              videoChunks.push(copy);
              videoBytes += copy.byteLength;
            }
            scheduleMseStatus();
          } catch {
            // ignore clone errors
          }
        }
        return origAppendBuffer.apply(this, arguments);
      };
    }
  } catch {
    // ignore
  }

  // Passive fetch URL observer
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (input) {
        try {
          const url = typeof input === "string" ? input : input?.url;
          if (url) reportUrl(url);
        } catch {
          // ignore
        }
        return origFetch.apply(this, arguments);
      };
    }
  } catch {
    // ignore
  }

  // Passive XHR URL observer
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    if (typeof origOpen === "function") {
      XMLHttpRequest.prototype.open = function (_method, url) {
        try {
          if (url) reportUrl(String(url));
        } catch {
          // ignore
        }
        return origOpen.apply(this, arguments);
      };
    }
  } catch {
    // ignore
  }
})();
