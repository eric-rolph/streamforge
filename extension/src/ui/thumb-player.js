/**
 * Low-CPU, zero-website-impact full-video autoplaying mini-thumbnail engine.
 * - Visibility-gated via IntersectionObserver (off-screen thumbs pause immediately)
 * - Strict concurrency cap (3 in popup/sidepanel, 2 in dashboard)
 * - Hovered thumbnail gets priority #1; expanded preview pauses that item's mini-thumb
 * - Always streams the LOWEST-bitrate video-only rendition (muted)
 * - Backpressure-gated MSE streaming of the ENTIRE video with rolling buffer eviction
 * - Direct fetch first; scoped MSG.THUMB_FETCH_BYTES proxy only on 401/403
 * - Zero console noise and instant teardown on unload / tab hide
 */
import { decryptAes128Segment } from "../core/aes-decrypt.js";
import { MSG } from "../core/constants.js";
import { parseDashManifest } from "../core/dash-parser.js";
import { parseHlsManifest } from "../core/hls-parser.js";
import { extractFmp4Mime, tsSegmentToFmp4 } from "./thumb-fmp4.js";

const BUFFER_AHEAD_TARGET_SEC = 4.5;
const EVICT_TRIGGER_SEC = 18;
const EVICT_KEEP_BEHIND_SEC = 10;

const NON_VIDEO_FORMATS = new Set([
  "mp3", "m4a", "flac", "wav", "opus", "aac", "ogg",
  "srt", "vtt", "ass", "ssa", "txt",
  "jpg", "jpeg", "png", "webp", "avif",
]);
const LOCAL_VIDEO_FORMATS = new Set(["mp4", "m4v", "webm", "mov", "ogv"]);

export function localPathToFileUrl(localPath) {
  if (!localPath || typeof localPath !== "string") return "";
  const norm = localPath.replace(/\\/g, "/");
  if (/^[a-zA-Z]:\//.test(norm)) {
    const parts = norm.split("/");
    const drive = parts[0];
    const encoded = [drive, ...parts.slice(1).map((s) => encodeURIComponent(s))].join("/");
    return `file:///${encoded}`;
  }
  if (/^\/\/[^/]+\//.test(norm)) {
    const rest = norm.slice(2);
    const slashIdx = rest.indexOf("/");
    const host = rest.slice(0, slashIdx);
    const pathParts = rest.slice(slashIdx + 1).split("/").map((s) => encodeURIComponent(s));
    return `file://${host}/${pathParts.join("/")}`;
  }
  if (norm.startsWith("/")) {
    const pathParts = norm.slice(1).split("/").map((s) => encodeURIComponent(s));
    return `file:///${pathParts.join("/")}`;
  }
  return "";
}

export function buildTransferThumbItem(entry, prefix = "job") {
  if (!entry || !entry.id || entry.isDrm || entry.isAudioOnly || entry.kind === "audio" || entry.kind === "subtitle") {
    return null;
  }
  const fmt = String(entry.format || "").toLowerCase();
  if (NON_VIDEO_FORMATS.has(fmt)) return null;
  if (entry.kind === "live" && entry.status === "recording") return null;

  const localFileUrl =
    entry.localPath && (!entry.status || entry.status === "completed") && LOCAL_VIDEO_FORMATS.has(fmt)
      ? localPathToFileUrl(entry.localPath)
      : "";

  let rawUrl = entry.previewUrl || entry.url || "";
  if (!/^https?:/i.test(rawUrl) || (entry.pageUrl && rawUrl === entry.pageUrl)) {
    rawUrl = "";
  }

  let kind = "";
  if (["video", "hls-master", "hls-media", "dash-mpd"].includes(entry.previewKind) && rawUrl) {
    kind = entry.previewKind;
  } else if (rawUrl && (/\.m3u8(\?|$)/i.test(rawUrl) || entry.kind === "hls-master" || entry.kind === "hls-media")) {
    kind = entry.kind === "hls-master" ? "hls-master" : "hls-media";
  } else if (rawUrl && (/\.mpd(\?|$)/i.test(rawUrl) || entry.kind === "dash-mpd")) {
    kind = "dash-mpd";
  } else if (rawUrl || localFileUrl) {
    kind = "video";
  } else {
    return null;
  }

  return {
    id: `${prefix}:${entry.id}`,
    url: rawUrl,
    localFileUrl,
    kind,
    headers: entry.headers || {},
    duration: Number(entry.duration) || 0,
    poster: entry.poster || "",
    isDrm: false,
    isAudioOnly: false,
    isRawSegment: false,
  };
}

export function canAutoplayThumb(item, settings = {}) {
  if (!item || settings?.autoplayThumbnails === false) return false;
  if (!item.url && !item.localFileUrl) return false;
  if (item.isDrm || item.isRawSegment || item.isAudioOnly) return false;
  return ["video", "hls-master", "hls-media", "dash-mpd"].includes(item.kind);
}

function base64ToUint8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function stripAds(segments) {
  if (!Array.isArray(segments) || !segments.length) return [];
  return segments.some((s) => !s.isAd) && segments.some((s) => s.isAd)
    ? segments.filter((s) => !s.isAd)
    : segments;
}

function mapKeyOf(map) {
  return map?.uri ? `${map.uri}|${map.byteRange?.start ?? ""}|${map.byteRange?.end ?? ""}` : "";
}

function waitForSbUpdate(sb, signal) {
  if (!sb.updating) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDone = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => {
      sb.removeEventListener("updateend", onDone);
      signal?.removeEventListener("abort", onAbort);
    };
    sb.addEventListener("updateend", onDone, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function pickLowestVariant(variants = []) {
  if (!variants.length) return null;
  const nonDrm = variants.filter((v) => !v.isDrm);
  const pool = nonDrm.length ? nonDrm : variants;
  return [...pool].sort((a, b) => {
    const aArea = (a.width || 0) * (a.height || 0);
    const bArea = (b.width || 0) * (b.height || 0);
    if (aArea && bArea && aArea !== bArea) return aArea - bArea;
    return (a.bandwidth || 1e12) - (b.bandwidth || 1e12);
  })[0];
}

export class ThumbPlayerManager {
  constructor({ maxConcurrent = 3, sendMsg, fileAccessAllowed = undefined } = {}) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.sendMsg = sendMsg;
    this.fileAccessAllowed = Boolean(fileAccessAllowed);
    this.containers = new Map(); // itemId -> HTMLElement (wrapper div with data-thumb-id)
    this.videos = new Map(); // itemId -> HTMLVideoElement (ONLY active sessions, size <= maxConcurrent)
    this.freeVideos = []; // Recycled <video> pool
    this._totalVideosCreated = 0;
    this.items = new Map(); // itemId -> item
    this.progressEls = new Map(); // itemId -> HTMLElement (.thumb-progress-fill)
    this.sessions = new Map(); // itemId -> session state
    this.failedIds = new Set(); // itemIds that permanently errored
    this.visibleIds = new Set();
    this.suppressedIds = new Set();
    this.hoveredId = null;
    this.enabled = true;
    this.observer = null;
    this.scrollRoot = null;
    this.docHidden = typeof document !== "undefined" ? document.hidden : false;
    this._onVisibility = () => {
      this.docHidden = document.hidden;
      if (this.docHidden) this.pauseAll();
      else this._reconcile();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this._onVisibility);
    }
    if (
      fileAccessAllowed === undefined &&
      typeof chrome !== "undefined" &&
      typeof chrome.extension?.isAllowedFileSchemeAccess === "function"
    ) {
      try {
        chrome.extension.isAllowedFileSchemeAccess((allowed) => {
          if (chrome.runtime?.lastError) return;
          const next = Boolean(allowed);
          if (next !== this.fileAccessAllowed) {
            this.fileAccessAllowed = next;
            if (next) {
              for (const [id, sess] of [...this.sessions.entries()]) {
                const it = this.items.get(id);
                if (it?.localFileUrl && !sess.usingLocal && !sess.localFailed) {
                  this._stopSession(id, true);
                }
              }
              this._reconcile();
            }
          }
        });
      } catch {
        // ignore
      }
    }
  }

  _acquireVideo(itemId) {
    let video = this.videos.get(itemId);
    if (video) return video;

    if (this.freeVideos.length > 0) {
      video = this.freeVideos.pop();
    } else if (this._totalVideosCreated < this.maxConcurrent) {
      video = document.createElement("video");
      this._totalVideosCreated++;
    } else {
      return null;
    }

    video.className = "thumb-video";
    video.classList.remove("is-playing");
    video.dataset.thumbId = itemId;
    video.muted = true;
    video.defaultMuted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = "none";
    video.disablePictureInPicture = true;
    video.setAttribute("muted", "");
    video.setAttribute("playsinline", "");
    video.setAttribute("loop", "");
    video.setAttribute("aria-hidden", "true");
    this.videos.set(itemId, video);
    return video;
  }

  _mountVideoIntoContainer(video, container) {
    if (!container || !video) return;
    if (video.parentElement === container) return;
    const progressEl = container.querySelector?.(".thumb-progress");
    if (progressEl) container.insertBefore(video, progressEl);
    else container.appendChild(video);
  }

  setHovered(itemId) {
    if (this.hoveredId === itemId) return;
    this.hoveredId = itemId || null;
    this._reconcile();
  }

  syncMounted(scrollRoot, visibleItems = [], settings = {}, suppressedIds = null, priorityId = null) {
    this.enabled = settings?.autoplayThumbnails !== false;
    this.suppressedIds = suppressedIds ? new Set(suppressedIds) : new Set();
    this.priorityId = priorityId || null;

    const activeIds = new Set();
    for (const it of visibleItems) {
      if (!canAutoplayThumb(it, settings)) continue;
      activeIds.add(it.id);
      this.items.set(it.id, it);
    }

    // Drop state/sessions for items no longer in the list
    for (const id of [...this.items.keys()]) {
      if (!activeIds.has(id)) {
        this._stopSession(id, true);
        this.items.delete(id);
        this.containers.delete(id);
        this.progressEls.delete(id);
        this.visibleIds.delete(id);
        this.failedIds.delete(id);
      }
    }

    if (!this.enabled) {
      this.pauseAll();
      return;
    }

    // Refresh lightweight container & progress-bar references (NO <video> elements queried eagerly)
    this.containers.clear();
    this.progressEls.clear();
    if (scrollRoot) {
      for (const el of scrollRoot.querySelectorAll("[data-thumb-id]:not(video)")) {
        const id = el.dataset?.thumbId;
        if (!id || !activeIds.has(id)) continue;
        this.containers.set(id, el);
        const fill = el.querySelector?.(".thumb-progress-fill");
        if (fill) this.progressEls.set(id, fill);
      }
    }

    // Re-mount any still-active session's <video> into its refreshed container node
    for (const [id, video] of this.videos.entries()) {
      const container = this.containers.get(id);
      if (container) this._mountVideoIntoContainer(video, container);
    }

    // Rebuild IntersectionObserver only if scroll container changed
    if (scrollRoot !== this.scrollRoot || !this.observer) {
      this.observer?.disconnect();
      this.scrollRoot = scrollRoot || null;
      this.visibleIds.clear();
      if (typeof IntersectionObserver === "function" && scrollRoot) {
        this.observer = new IntersectionObserver(
          (entries) => {
            let changed = false;
            for (const en of entries) {
              const id = en.target.dataset?.thumbId;
              if (!id) continue;
              if (en.isIntersecting) {
                if (!this.visibleIds.has(id)) {
                  this.visibleIds.add(id);
                  changed = true;
                }
              } else if (this.visibleIds.delete(id)) {
                changed = true;
              }
            }
            if (changed) this._reconcile();
          },
          { root: scrollRoot, threshold: 0.15 }
        );
      }
    }

    if (this.observer) {
      this.observer.disconnect();
      this.visibleIds.clear();
      for (const [id, el] of this.containers.entries()) {
        if (el && el.isConnected) {
          this.observer.observe(el);
          if (scrollRoot) {
            const sr = scrollRoot.getBoundingClientRect();
            const vr = el.getBoundingClientRect();
            if (vr.height > 0 && vr.bottom > sr.top && vr.top < sr.bottom) {
              this.visibleIds.add(id);
            }
          }
        }
      }
    } else {
      for (const id of activeIds) this.visibleIds.add(id);
    }

    this._reconcile();
  }

  pauseAll() {
    for (const id of [...this.sessions.keys()]) {
      this._stopSession(id, true);
    }
  }

  destroy() {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this._onVisibility);
    }
    this.observer?.disconnect();
    this.observer = null;
    for (const id of [...this.sessions.keys()]) {
      this._stopSession(id, true);
    }
    this.videos.clear();
    this.freeVideos.length = 0;
    this._totalVideosCreated = 0;
    this.containers.clear();
    this.items.clear();
    this.progressEls.clear();
    this.visibleIds.clear();
    this.failedIds.clear();
  }

  _reconcile() {
    if (!this.enabled || this.docHidden) {
      this.pauseAll();
      return;
    }

    const candidates = [];
    for (const id of this.visibleIds) {
      if (this.suppressedIds.has(id) || this.failedIds.has(id)) continue;
      const item = this.items.get(id);
      const container = this.containers.get(id);
      if (!item || !container || !container.isConnected) continue;
      candidates.push(id);
    }

    // Currently visible page video gets priority #2 right after hovered thumbnail
    if (this.priorityId && this.priorityId !== this.hoveredId) {
      const pIdx = candidates.indexOf(this.priorityId);
      if (pIdx > 0) {
        candidates.splice(pIdx, 1);
        candidates.unshift(this.priorityId);
      }
    }

    // Hovered thumbnail gets slot #1 priority
    if (this.hoveredId) {
      const idx = candidates.indexOf(this.hoveredId);
      if (idx > 0) {
        candidates.splice(idx, 1);
        candidates.unshift(this.hoveredId);
      }
    }

    const allowed = new Set(candidates.slice(0, this.maxConcurrent));

    // Stop and recycle sessions NOT in allowed BEFORE acquiring new pooled videos
    for (const id of [...this.sessions.keys()]) {
      if (!allowed.has(id)) this._stopSession(id, true);
    }
    // Start or resume allowed sessions using the fixed-size <video> pool
    for (const id of allowed) {
      this._ensurePlaying(id);
    }
  }

  _stopSession(itemId, releaseVideo = true) {
    const sess = this.sessions.get(itemId);
    this.sessions.delete(itemId);
    if (sess) {
      sess.active = false;
      sess.stopped = true;
      try { sess.abort.abort(); } catch { /* ignore */ }
      if (sess.timer) clearTimeout(sess.timer);
      if (sess.wake) {
        const w = sess.wake;
        sess.wake = null;
        w();
      }
      if (sess.blobUrl) {
        try { URL.revokeObjectURL(sess.blobUrl); } catch { /* ignore */ }
      }
    }
    const video = this.videos.get(itemId);
    if (video && releaseVideo) {
      this.videos.delete(itemId);
      try {
        video.pause();
        video.classList.remove("is-playing");
        video.removeAttribute("src");
        video.load();
        video.remove();
        delete video.dataset.thumbId;
      } catch { /* ignore */ }
      if (!this.freeVideos.includes(video)) this.freeVideos.push(video);
    }
  }

  _resetAndRestartSession(itemId) {
    this._stopSession(itemId, true);
    if (this.enabled && !this.docHidden && this.visibleIds.has(itemId) && !this.suppressedIds.has(itemId) && !this.failedIds.has(itemId)) {
      this._ensurePlaying(itemId);
    }
  }

  _ensurePlaying(itemId) {
    const item = this.items.get(itemId);
    const container = this.containers.get(itemId);
    if (!item || !container || this.failedIds.has(itemId)) return;

    const existing = this.sessions.get(itemId);
    if (existing) {
      existing.active = true;
      const vid = this.videos.get(itemId);
      if (vid) {
        this._mountVideoIntoContainer(vid, container);
        if (vid.paused && vid.readyState >= 1) vid.play().catch(() => {});
      }
      if (existing.wake) {
        const w = existing.wake;
        existing.wake = null;
        w();
      }
      return;
    }

    const video = this._acquireVideo(itemId);
    if (!video) return;
    this._mountVideoIntoContainer(video, container);

    const sess = {
      active: true,
      stopped: false,
      failed: false,
      evicted: false,
      usingLocal: false,
      localFailed: false,
      totalDuration: item.duration || 0,
      abort: new AbortController(),
      blobUrl: null,
      timer: null,
      wake: null,
    };
    this.sessions.set(itemId, sess);

    let lastProgressTs = 0;
    const sig = sess.abort.signal;
    video.addEventListener("loadeddata", () => {
      if (!sess.stopped && video.videoWidth > 0) video.classList.add("is-playing");
    }, { signal: sig });
    video.addEventListener("playing", () => {
      if (!sess.stopped && video.videoWidth > 0) video.classList.add("is-playing");
    }, { signal: sig });
    video.addEventListener("timeupdate", () => {
      if (sess.stopped) return;
      const now = Date.now();
      if (now - lastProgressTs < 250) return;
      lastProgressTs = now;
      const fill = this.progressEls.get(itemId);
      if (!fill) return;
      const totalDur = sess.totalDuration || (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : item.duration || 0);
      if (totalDur > 0) {
        const pct = Math.max(0, Math.min(100, (video.currentTime / totalDur) * 100));
        fill.style.width = `${pct.toFixed(1)}%`;
      }
    }, { signal: sig });
    video.addEventListener("ended", () => {
      if (sess.evicted && sess.active && !this.docHidden && !sess.stopped) {
        this._resetAndRestartSession(itemId);
      }
    }, { signal: sig });

    if (this.fileAccessAllowed && item.localFileUrl) {
      sess.usingLocal = true;
      video.addEventListener(
        "error",
        () => {
          if (sess.stopped || !sess.usingLocal) return;
          sess.usingLocal = false;
          sess.localFailed = true;
          video.classList.remove("is-playing");
          if (item.url) {
            this._startRemotePlayback(item, video, sess);
          } else {
            this.failedIds.add(itemId);
            this._stopSession(itemId, true);
          }
        },
        { once: true, signal: sig }
      );
      video.src = item.localFileUrl;
      video.preload = "auto";
      video.play().catch(() => {});
      return;
    }

    this._startRemotePlayback(item, video, sess);
  }

  _startRemotePlayback(item, video, sess) {
    if (!item.url) {
      this.failedIds.add(item.id);
      this._stopSession(item.id, true);
      return;
    }
    if (item.kind === "video") {
      video.addEventListener(
        "error",
        () => {
          if (sess.stopped) return;
          this.failedIds.add(item.id);
          this._stopSession(item.id, true);
        },
        { once: true, signal: sess.abort.signal }
      );
      video.src = item.url;
      video.preload = "auto";
      video.play().catch(() => {});
      return;
    }

    // Adaptive HLS / DASH streaming session via MediaSource
    if (typeof MediaSource === "undefined") {
      this.failedIds.add(item.id);
      this._stopSession(item.id, true);
      return;
    }
    this._runMseStream(item, video, sess).catch(() => {
      if (!sess.stopped) {
        this.failedIds.add(item.id);
        this._stopSession(item.id, true);
      }
    });
  }

  async _fetchResource(url, item, { asText = false, byteRange = null, signal }) {
    const reqHeaders = {};
    if (byteRange && byteRange.start >= 0) {
      reqHeaders.Range = byteRange.end >= 0 ? `bytes=${byteRange.start}-${byteRange.end}` : `bytes=${byteRange.start}-`;
    }

    const tryDirect = async (credentials) => {
      const res = await fetch(url, { credentials, headers: reqHeaders, signal });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const finalUrl = res.url || url;
      if (asText) return { text: await res.text(), finalUrl };
      return { bytes: new Uint8Array(await res.arrayBuffer()), finalUrl };
    };

    try {
      return await tryDirect("omit");
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) throw err;
      try {
        return await tryDirect("include");
      } catch (err2) {
        if (err2?.name === "AbortError" || signal?.aborted) throw err2;
        const canProxy =
          typeof this.sendMsg === "function" &&
          (item.headers?.referer || item.headers?.origin) &&
          (!err2.status || err2.status === 401 || err2.status === 403);
        if (!canProxy) throw err2;
        const res = await this.sendMsg(MSG.THUMB_FETCH_BYTES, {
          url,
          headers: item.headers || {},
          byteRange,
        });
        if (!res?.ok || !res.b64) throw err2;
        const bytes = base64ToUint8(res.b64);
        const finalUrl = res.finalUrl || url;
        if (asText) return { text: new TextDecoder().decode(bytes), finalUrl };
        return { bytes, finalUrl };
      }
    }
  }

  async _waitUntilReadyToFetch(video, sess) {
    while (!sess.stopped) {
      if (sess.abort.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (!sess.active || this.docHidden) {
        await new Promise((res) => {
          sess.wake = res;
        });
        continue;
      }
      let bufferedAhead = 0;
      try {
        const cur = video.currentTime || 0;
        const br = video.buffered;
        for (let i = 0; i < br.length; i++) {
          if (cur >= br.start(i) - 0.5 && cur <= br.end(i) + 0.5) {
            bufferedAhead = br.end(i) - cur;
            break;
          }
        }
      } catch {
        bufferedAhead = 0;
      }
      if (bufferedAhead < BUFFER_AHEAD_TARGET_SEC) return;
      await new Promise((res) => {
        const t = setTimeout(() => {
          sess.timer = null;
          sess.wake = null;
          res();
        }, 350);
        sess.timer = t;
        sess.wake = () => {
          clearTimeout(t);
          sess.timer = null;
          sess.wake = null;
          res();
        };
      });
    }
  }

  async _evictOldBuffer(video, sb, sess) {
    try {
      const br = video.buffered;
      if (!br.length) return;
      const start = br.start(0);
      const cur = video.currentTime || 0;
      if (cur - start > EVICT_TRIGGER_SEC && !sb.updating) {
        const removeEnd = cur - EVICT_KEEP_BEHIND_SEC;
        if (removeEnd > start + 1) {
          sess.evicted = true;
          sb.remove(start, removeEnd);
          await waitForSbUpdate(sb, sess.abort.signal);
        }
      }
    } catch {
      // ignore eviction races
    }
  }

  async _resolveStreamPlan(item, signal) {
    if (item.kind === "dash-mpd") {
      let parsed = item.manifest;
      if (!parsed?.videoVariants?.length) {
        const { text, finalUrl } = await this._fetchResource(item.url, item, { asText: true, signal });
        parsed = parseDashManifest(text, finalUrl);
      }
      if (parsed.isDrm) throw new Error("DRM");
      const variant = pickLowestVariant(parsed.videoVariants);
      if (!variant?.segments?.length) throw new Error("No DASH segments");
      return {
        container: "fmp4",
        codecs: variant.codecs || "",
        initSpec: variant.initUrl ? { uri: variant.initUrl, byteRange: variant.initByteRange || null } : null,
        segments: variant.segments.map((s) => ({ url: s.url, byteRange: s.byteRange || null, map: null, key: null, duration: s.duration || 0 })),
        totalDuration: parsed.duration || variant.segments.reduce((a, s) => a + (Number(s.duration) || 0), 0),
        isLive: Boolean(parsed.isLive),
      };
    }

    // HLS master or media playlist
    let targetUrl = item.url;
    let codecs = "";
    if (item.kind === "hls-master" && item.manifest?.variants?.length) {
      const low = pickLowestVariant(item.manifest.variants);
      if (low?.url) {
        targetUrl = low.url;
        codecs = low.codecs || "";
      }
    }
    let { text, finalUrl } = await this._fetchResource(targetUrl, item, { asText: true, signal });
    let parsed = parseHlsManifest(text, finalUrl);
    if (parsed.kind === "master") {
      const low = pickLowestVariant(parsed.variants);
      if (!low?.url) throw new Error("No HLS variants");
      codecs = low.codecs || codecs;
      ({ text, finalUrl } = await this._fetchResource(low.url, item, { asText: true, signal }));
      parsed = parseHlsManifest(text, finalUrl);
    }
    if (parsed.isDrm) throw new Error("DRM");
    const segs = stripAds(parsed.segments);
    if (!segs.length) throw new Error("No HLS segments");
    return {
      container: parsed.container || "mpegts",
      codecs,
      initSpec: null,
      segments: segs,
      totalDuration: parsed.totalDuration || segs.reduce((a, s) => a + (Number(s.duration) || 0), 0),
      isLive: Boolean(parsed.isLive),
    };
  }

  async _runMseStream(item, video, sess) {
    const signal = sess.abort.signal;
    const plan = await this._resolveStreamPlan(item, signal);
    if (sess.stopped) return;
    sess.totalDuration = plan.totalDuration || sess.totalDuration;

    const ms = new MediaSource();
    const blobUrl = URL.createObjectURL(ms);
    sess.blobUrl = blobUrl;
    video.src = blobUrl;

    await new Promise((resolve, reject) => {
      const onOpen = () => {
        ms.removeEventListener("sourceopen", onOpen);
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        ms.removeEventListener("sourceopen", onOpen);
        reject(new DOMException("Aborted", "AbortError"));
      };
      ms.addEventListener("sourceopen", onOpen, { once: true });
      signal.addEventListener("abort", onAbort, { once: true });
    });

    const keyCache = new Map();
    const getKey = async (kUrl) => {
      if (keyCache.has(kUrl)) return keyCache.get(kUrl);
      const { bytes } = await this._fetchResource(kUrl, item, { signal });
      keyCache.set(kUrl, bytes);
      return bytes;
    };

    const mapCache = new Map();
    let sb = null;
    let lastMapKey = "";
    const tsState = { initEmitted: false, seqNum: 1, baseDecodeTime90k: 0 };

    const ensureSourceBuffer = (mime) => {
      if (sb) return sb;
      if (ms.readyState !== "open") throw new Error("MediaSource closed");
      sb = ms.addSourceBuffer(mime);
      sb.mode = "segments";
      return sb;
    };

    for (let i = 0; i < plan.segments.length; i++) {
      if (sess.stopped) return;
      if (i > 0) await this._waitUntilReadyToFetch(video, sess);
      if (sess.stopped) return;
      if (sb) await this._evictOldBuffer(video, sb, sess);

      const seg = plan.segments[i];
      if (plan.container === "fmp4") {
        const initSpec = seg.map?.uri ? seg.map : plan.initSpec;
        const mKey = mapKeyOf(initSpec);
        let initBytes = null;
        if (initSpec?.uri && !mapCache.has(mKey)) {
          const res = await this._fetchResource(initSpec.uri, item, { byteRange: initSpec.byteRange, signal });
          initBytes = res.bytes;
          mapCache.set(mKey, initBytes);
        } else if (mKey) {
          initBytes = mapCache.get(mKey);
        }
        const { bytes: rawSeg } = await this._fetchResource(seg.url, item, { byteRange: seg.byteRange, signal });
        let segBytes = rawSeg;
        if (seg.key?.method === "AES-128" && seg.key.uri) {
          segBytes = await decryptAes128Segment(segBytes, await getKey(seg.key.uri), seg.key.iv || seg.sequence);
        }
        if (sess.stopped) return;

        if (!sb && initBytes) {
          const mime = extractFmp4Mime(initBytes, plan.codecs);
          sb = ensureSourceBuffer(mime);
          sb.appendBuffer(initBytes);
          await waitForSbUpdate(sb, signal);
          lastMapKey = mKey;
        } else if (sb && mKey && mKey !== lastMapKey && initBytes) {
          sb.appendBuffer(initBytes);
          await waitForSbUpdate(sb, signal);
          lastMapKey = mKey;
        }
        if (sb) {
          sb.appendBuffer(segBytes);
          await waitForSbUpdate(sb, signal);
        }
      } else {
        // MPEG-TS -> pure-JS video-only fMP4 fragment
        const { bytes: rawSeg } = await this._fetchResource(seg.url, item, { byteRange: seg.byteRange, signal });
        let segBytes = rawSeg;
        if (seg.key?.method === "AES-128" && seg.key.uri) {
          segBytes = await decryptAes128Segment(segBytes, await getKey(seg.key.uri), seg.key.iv || seg.sequence);
        }
        if (sess.stopped) return;
        const converted = tsSegmentToFmp4(segBytes, tsState);
        if (!converted) continue;
        if (!sb && converted.initBytes) {
          sb = ensureSourceBuffer(converted.mime);
          sb.appendBuffer(converted.initBytes);
          await waitForSbUpdate(sb, signal);
        }
        if (sb) {
          sb.appendBuffer(converted.fragmentBytes);
          await waitForSbUpdate(sb, signal);
        }
      }

      if (i === 0 && sess.active && !this.docHidden) {
        video.play().catch(() => {});
      }
    }

    if (!sess.stopped && ms.readyState === "open" && sb && !sb.updating && !plan.isLive) {
      try {
        ms.endOfStream();
      } catch {
        // ignore
      }
    }
  }
}
