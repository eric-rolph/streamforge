import { COMPANION_HW_FORMATS, MSG } from "../core/constants.js";
import { getRestrictionReason, isRestrictedPlatformUrl } from "../core/cws-policy.js";
import { renderFilename } from "../core/filename-template.js";
import { parseTimecodeToSeconds } from "../core/media-classifier.js";
import { acquireBrowserDownloadHeaderRule, acquireHeaderRule, releaseHeaderRule } from "./dnr-headers.js";

function pickLowestPreviewSource(item, effectiveUrl, subtitleOnly) {
  if (subtitleOnly || !item || item.isAudioOnly || item.kind === "audio" || item.kind === "subtitle") {
    return { previewUrl: "", previewKind: "" };
  }
  if (item.kind === "hls-master") {
    const variants = (item.manifest?.variants || []).filter((v) => !v.isDrm && v.url);
    if (variants.length) {
      const low = [...variants].sort((a, b) => {
        const aArea = (a.width || 0) * (a.height || 0);
        const bArea = (b.width || 0) * (b.height || 0);
        if (aArea && bArea && aArea !== bArea) return aArea - bArea;
        return (a.bandwidth || 1e12) - (b.bandwidth || 1e12);
      })[0];
      return { previewUrl: low.url, previewKind: "hls-media" };
    }
    return { previewUrl: item.url || "", previewKind: "hls-master" };
  }
  if (item.kind === "dash-mpd") {
    return { previewUrl: item.url || "", previewKind: "dash-mpd" };
  }
  if (item.kind === "hls-media" || /\.m3u8(\?|$)/i.test(effectiveUrl || "")) {
    return { previewUrl: effectiveUrl || item.url || "", previewKind: "hls-media" };
  }
  return { previewUrl: effectiveUrl || item.url || "", previewKind: "video" };
}

async function lookupChromeDownloadPath(downloadId) {
  if (!downloadId || !chrome.downloads?.search) return "";
  try {
    const res = chrome.downloads.search({ id: downloadId });
    if (res && typeof res.then === "function") {
      const items = await res;
      return items?.[0]?.filename || "";
    }
    return await new Promise((resolve) => {
      try {
        chrome.downloads.search({ id: downloadId }, (items) => {
          if (chrome.runtime?.lastError) resolve("");
          else resolve(items?.[0]?.filename || "");
        });
      } catch {
        resolve("");
      }
    });
  } catch {
    return "";
  }
}

/**
 * StreamForge v2.0 Download Manager:
 * - Concurrency-scheduled Queue (`maxParallelDownloads`) with auto-dequeue
 * - Multi-connection HTTP Range Turbo downloader for direct files
 * - Fixed chrome.downloads.download DNR exact-URL header rule
 * - Segment-accurate in-browser HLS/DASH trimming (no Companion required!)
 * - Pair-merge (video-only + audio-only, e.g. Reddit v.redd.it)
 * - Non-DRM MSE buffer muxing
 * - Rolling speedHistory + chunkStates heatmap telemetry
 * - Optional FFmpeg Companion Turbo Mode with GPU NVENC + loudness normalization
 */
export class DownloadManager {
  constructor(stateStore, companionBridge, ensureOffscreenFn) {
    this.store = stateStore;
    this.companion = companionBridge;
    this.ensureOffscreen = ensureOffscreenFn;
    this.headerTokens = new Map(); // jobId -> dnr token[]
    this.blobUrls = new Map(); // chromeDownloadId -> blobUrl
    this.chromeIdToJob = new Map(); // chromeDownloadId -> jobId
    this.pendingRunners = new Map(); // jobId -> async () => void
    this.retryRequests = new Map(); // jobId -> original startDownload request
    this._setupDownloadListener();
  }

  _setupDownloadListener() {
    chrome.downloads?.onChanged?.addListener((delta) => {
      const jobId = this.chromeIdToJob.get(delta.id);
      const job = jobId ? this.store.downloads.get(jobId) : null;

      if (delta.totalBytes?.current && job) {
        job.totalBytes = delta.totalBytes.current;
      }
      if (delta.state?.current === "complete") {
        this._releaseBlobForDownload(delta.id);
        this._releaseHeaders(jobId);
        if (job) {
          job.status = "completed";
          job.percent = 100;
          job.completedAt = Date.now();
          if (job.chunkStates?.length) {
            job.chunkStates = job.chunkStates.map(() => 2);
          }
          const finishComplete = (localPath = "") => {
            if (localPath && !job.localPath) job.localPath = localPath;
            this.store.addHistoryEntry({
              title: job.title,
              url: job.url,
              pageUrl: job.pageUrl,
              filename: job.filename,
              localPath: job.localPath || "",
              chromeDownloadId: delta.id,
              format: job.format,
              resolution: job.resolution,
              sizeBytes: job.totalBytes || job.downloadedBytes,
              engine: job.engine,
              poster: job.poster,
              kind: job.kind,
              previewUrl: job.previewUrl || "",
              previewKind: job.previewKind || "",
              duration: Number(job.duration) || 0,
              isAudioOnly: Boolean(job.isAudioOnly),
              headers: job.headers,
            });
            this._notify(
              job.engine === "wasm" ? "Download complete (FFmpeg WASM)" : "Download complete",
              job.filename
            );
            this.store.scheduleBroadcast();
            this._refreshBadge();
            this._pumpQueue();
          };
          if (job.localPath) {
            finishComplete(job.localPath);
          } else {
            lookupChromeDownloadPath(delta.id).then(finishComplete, () => finishComplete(""));
          }
        }
        this.chromeIdToJob.delete(delta.id);
      } else if (delta.state?.current === "interrupted") {
        this._releaseBlobForDownload(delta.id);
        this._releaseHeaders(jobId);
        if (job && job.status !== "cancelled") {
          job.status = "error";
          job.error = delta.error?.current || "Download interrupted";
          this.store.scheduleBroadcast();
          this._refreshBadge();
          this._pumpQueue();
        }
        this.chromeIdToJob.delete(delta.id);
      }
    });
  }

  async _acquireHeaders(jobId, urls, headers) {
    const tokens = [];
    const seenHosts = new Set();
    for (const url of urls) {
      if (!url) continue;
      try {
        const host = new URL(url).host;
        if (seenHosts.has(host)) continue;
        seenHosts.add(host);
      } catch {
        continue;
      }
      const token = await acquireHeaderRule(url, headers);
      if (token) tokens.push(token);
    }
    if (tokens.length) this.headerTokens.set(jobId, tokens);
  }

  async _acquireDownloadHeaders(jobId, exactUrl, headers) {
    const token = await acquireBrowserDownloadHeaderRule(exactUrl, headers);
    if (token) {
      const existing = this.headerTokens.get(jobId) || [];
      existing.push(token);
      this.headerTokens.set(jobId, existing);
    }
  }

  async _releaseHeaders(jobId) {
    const tokens = this.headerTokens.get(jobId);
    if (!tokens) return;
    this.headerTokens.delete(jobId);
    for (const t of tokens) await releaseHeaderRule(t);
  }

  async _releaseBlobForDownload(chromeDownloadId) {
    const blobUrl = this.blobUrls.get(chromeDownloadId);
    if (!blobUrl) return;
    this.blobUrls.delete(chromeDownloadId);
    try {
      await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_RELEASE_BLOB, blobUrl });
    } catch {
      // Offscreen may already be gone
    }
  }

  _refreshBadge() {
    this.store._onBadgeChange?.(null);
  }

  async _notify(title, message) {
    if (!this.store.settings.notifications) return;
    try {
      if (chrome.permissions?.contains) {
        const granted = await chrome.permissions.contains({ permissions: ["notifications"] });
        if (!granted) return;
      }
      chrome.notifications?.create?.(
        {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icons/icon128.png"),
          title,
          message: message || "",
        },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // ignore
    }
  }

  _enqueueOrStart(job, runner) {
    const maxPar = Math.max(1, Math.min(8, Number(this.store.settings.maxParallelDownloads) || 3));
    const { active } = this.getActiveCounts();

    if (job.kind === "live" || active < maxPar) {
      runner().catch(async (err) => {
        job.status = "error";
        job.error = err?.message || String(err);
        await this._releaseHeaders(job.id);
        this.store.scheduleBroadcast();
        this._refreshBadge();
        this._pumpQueue();
      });
    } else {
      job.status = "queued";
      this.pendingRunners.set(job.id, runner);
      this.store.scheduleBroadcast();
    }
  }

  _pumpQueue() {
    const maxPar = Math.max(1, Math.min(8, Number(this.store.settings.maxParallelDownloads) || 3));
    while (this.pendingRunners.size > 0) {
      const { active } = this.getActiveCounts();
      if (active >= maxPar) break;
      const nextEntry = this.pendingRunners.entries().next().value;
      if (!nextEntry) break;
      const [jobId, runner] = nextEntry;
      this.pendingRunners.delete(jobId);
      const job = this.store.downloads.get(jobId);
      if (!job || job.status === "cancelled") continue;
      runner().catch(async (err) => {
        job.status = "error";
        job.error = err?.message || String(err);
        await this._releaseHeaders(jobId);
        this.store.scheduleBroadcast();
        this._refreshBadge();
        this._pumpQueue();
      });
    }
  }

  async startDownload(request) {
    const {
      item,
      variantUrl,
      variant,
      audioTrack,
      subtitleTrack,
      format = "mp4",
      trimStart = "",
      trimEnd = "",
      preciseTrim = false,
      normalizeAudio = undefined,
      subtitleOnly = false,
      subfolder = "",
      convertSubtitleToSrt = false,
      targetSubtitleFormat = "",
    } = request;

    if (!item?.url && !variantUrl) {
      throw new Error("Missing media URL");
    }

    const resolvedVariant =
      !subtitleOnly && item.kind === "hls-master" && item.manifest?.variants?.length
        ? variant || item.manifest.variants[0] || null
        : variant || null;
    const effectiveUrl =
      subtitleOnly && subtitleTrack?.url
        ? subtitleTrack.url
        : variantUrl || resolvedVariant?.url || item.url;

    if (isRestrictedPlatformUrl(effectiveUrl) || isRestrictedPlatformUrl(item.pageUrl)) {
      throw new Error(getRestrictionReason(effectiveUrl) || getRestrictionReason(item.pageUrl) || "Restricted URL.");
    }
    if (!subtitleOnly && (item.isDrm || resolvedVariant?.isDrm)) {
      const schemes = item.drmSchemes?.length ? ` (${item.drmSchemes.join(", ")})` : "";
      throw new Error(`DRM-protected stream${schemes} cannot be downloaded.`);
    }

    const masterAudioTracks = !subtitleOnly && item.kind === "hls-master" ? item.manifest?.audioTracks || [] : [];
    const resolvedAudio =
      audioTrack ||
      (masterAudioTracks.length
        ? (resolvedVariant?.audioGroupId
            ? masterAudioTracks.find((a) => a.groupId === resolvedVariant.audioGroupId)
            : null) ||
          masterAudioTracks.find((a) => a.isDefault) ||
          masterAudioTracks[masterAudioTracks.length - 1] ||
          masterAudioTracks[0]
        : null);

    const effectiveFormat = item.isAudioOnly && (!request.format || request.format === "mp4") ? "m4a" : format;
    const hwFmt = COMPANION_HW_FORMATS.find((f) => f.value === effectiveFormat);
    const ext = subtitleOnly
      ? targetSubtitleFormat
        ? String(targetSubtitleFormat).toLowerCase()
        : convertSubtitleToSrt
          ? "srt"
          : "vtt"
      : hwFmt
        ? hwFmt.ext
        : String(effectiveFormat || item.ext || "mp4").toLowerCase();

    const resolution = variant?.resolution || item.resolution || "";
    const folder = subfolder || this.store.settings.saveFolderPrefix || "";
    const filename = renderFilename(this.store.settings.filenameTemplate, {
      title: item.title || "video",
      pageUrl: item.pageUrl || "",
      resolution: subtitleOnly ? subtitleTrack?.language || "sub" : resolution,
      width: variant?.width || item.width,
      height: variant?.height || item.height,
      codec: hwFmt ? hwFmt.encoder : variant?.videoCodec || item.codecLabel,
      ext,
      folder,
    });

    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const isHls = item.kind === "hls-master" || item.kind === "hls-media" || /\.m3u8(\?|$)/i.test(effectiveUrl);
    const isDash = item.kind === "dash-mpd" || /\.mpd(\?|$)/i.test(effectiveUrl);
    const isLive = Boolean(item.isLive || variant?.isLive);

    const trimStartSec = parseTimecodeToSeconds(trimStart);
    const trimEndSec = parseTimecodeToSeconds(trimEnd);
    const hasTrim = trimStartSec !== null || trimEndSec !== null;

    const shouldNormalize =
      normalizeAudio !== undefined ? normalizeAudio : Boolean(this.store.settings.normalizeAudio);

    const requiresTranscodeOrFilter =
      !subtitleOnly &&
      !isLive &&
      (["mkv", "mov", "webm", "gif", "mp3", "flac", "wav", "opus"].includes(ext) ||
        Boolean(hwFmt) ||
        Boolean(shouldNormalize) ||
        Boolean(preciseTrim && hasTrim) ||
        (hasTrim && !isHls && !isDash));

    const preferEngine = this.store.settings.preferredEngine || "auto";
    const useCompanion =
      !subtitleOnly &&
      !isLive &&
      this.companion.available &&
      (requiresTranscodeOrFilter ||
        preferEngine === "companion" ||
        (preferEngine === "auto" && (isHls || isDash || hasTrim)));

    if (hwFmt && !this.companion.available) {
      throw new Error(
        `COMPANION_REQUIRED: GPU hardware encoding (${effectiveFormat.toUpperCase()}) requires the optional free local FFmpeg Companion.`
      );
    }

    const useWasm = !subtitleOnly && !isLive && !useCompanion && requiresTranscodeOrFilter;
    if (useWasm && item.sizeBytes > 256 * 1024 * 1024) {
      throw new Error(
        `COMPANION_REQUIRED: Files over 256 MB (${Math.round(item.sizeBytes / 1048576)} MB) require the optional free local FFmpeg Companion.`
      );
    }

    const useRangeTurbo =
      !useCompanion &&
      !useWasm &&
      !subtitleOnly &&
      !isLive &&
      !isHls &&
      !isDash &&
      ((this.store.settings.httpRangeConnections || 1) > 1 ||
        Boolean(item.headers?.referer || item.headers?.origin)) &&
      (item.sizeBytes === 0 || item.sizeBytes >= 512 * 1024);

    const engine = useCompanion
      ? "companion"
      : useWasm
        ? "wasm"
        : isHls || isDash || subtitleOnly
          ? "browser"
          : useRangeTurbo
            ? "turbo"
            : "chrome";

    const { previewUrl, previewKind } = pickLowestPreviewSource(item, effectiveUrl, subtitleOnly);
    const job = {
      id: jobId,
      itemId: item.id,
      title: item.title || "video",
      url: effectiveUrl,
      pageUrl: item.pageUrl || "",
      filename,
      format: ext,
      resolution,
      poster: item.poster || "",
      kind: subtitleOnly ? "subtitle" : isLive ? "live" : item.kind,
      previewUrl,
      previewKind,
      duration: Number(item.duration) || 0,
      isAudioOnly: Boolean(item.isAudioOnly),
      headers: item.headers || {},
      engine,
      status: isLive ? "recording" : "queued",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: item.sizeBytes || 0,
      speedBps: 0,
      etaSeconds: 0,
      segmentsDone: 0,
      segmentsTotal: 0,
      elapsedSeconds: 0,
      speedHistory: [],
      chunkStates: [],
      error: "",
      chromeDownloadId: null,
      localPath: "",
      createdAt: Date.now(),
    };

    this.store.downloads.set(jobId, job);
    this.retryRequests.set(jobId, { ...request, item });
    if (this.retryRequests.size > 100) {
      this.retryRequests.delete(this.retryRequests.keys().next().value);
    }
    this.store.scheduleBroadcast();
    this._refreshBadge();

    const wasmPostProcess = useWasm
      ? {
          format: ext,
          trimStartSec,
          trimEndSec,
          preciseTrim: Boolean(preciseTrim),
          normalizeAudio: Boolean(shouldNormalize),
        }
      : null;

    const runner = async () => {
      if (useCompanion) {
        await this._runCompanionJob(job, {
          url: isDash ? item.url : effectiveUrl,
          audioUrl: !isDash ? resolvedAudio?.url || "" : "",
          subtitleUrl: subtitleTrack?.url || "",
          format: effectiveFormat,
          trimStart,
          trimEnd,
          preciseTrim,
          preferHwAccel: Boolean(this.store.settings.preferHwAccel),
          normalizeAudio: shouldNormalize,
          headers: item.headers || {},
          outputRelative: filename,
        });
      } else if (subtitleOnly) {
        await this._runOffscreenJob(job, {
          mode: "subtitle",
          url: effectiveUrl,
          convertToSrt: convertSubtitleToSrt,
          targetSubtitleFormat: ext,
          headers: item.headers || {},
          concurrency: this.store.settings.concurrency || 6,
          hasPoster: Boolean(job.poster),
        });
      } else if (isLive && isHls) {
        await this._runOffscreenJob(job, {
          mode: "hls-live",
          url: effectiveUrl,
          audioOnly: ext === "m4a" || Boolean(item.isAudioOnly),
          useOpfs: this.store.settings.useOpfsStreaming !== false,
          headers: item.headers || {},
          hasPoster: Boolean(job.poster),
        });
      } else if (isHls) {
        await this._runOffscreenJob(job, {
          mode: "hls-vod",
          url: effectiveUrl,
          audioUrl: resolvedAudio?.url || "",
          audioOnly: Boolean(item.isAudioOnly) || ext === "m4a" || (useWasm && ["mp3", "flac", "wav", "opus"].includes(ext)),
          trimStartSec,
          trimEndSec,
          useOpfs: this.store.settings.useOpfsStreaming !== false,
          headers: item.headers || {},
          extraHeaderUrls: [resolvedVariant?.url, item.url, resolvedAudio?.url].filter(Boolean),
          concurrency: this.store.settings.concurrency || 6,
          wasmPostProcess,
          hasPoster: Boolean(job.poster),
        });
      } else if (isDash) {
        const dashV = variant || item.manifest?.videoVariants?.[0] || null;
        const dashA = audioTrack || item.manifest?.audioTracks?.[0] || null;
        await this._runOffscreenJob(job, {
          mode: "dash-vod",
          mpdUrl: item.url,
          videoVariant: dashV,
          audioTrack: dashA,
          audioOnly: Boolean(item.isAudioOnly) || ext === "m4a" || (useWasm && ["mp3", "flac", "wav", "opus"].includes(ext)),
          trimStartSec,
          trimEndSec,
          useOpfs: this.store.settings.useOpfsStreaming !== false,
          headers: item.headers || {},
          extraHeaderUrls: [
            dashV?.initUrl,
            dashV?.segments?.[0]?.url,
            dashA?.initUrl,
            dashA?.segments?.[0]?.url,
          ].filter(Boolean),
          concurrency: this.store.settings.concurrency || 6,
          wasmPostProcess,
          hasPoster: Boolean(job.poster),
        });
      } else if (useWasm) {
        await this._runOffscreenJob(job, {
          mode: "ffmpeg-wasm",
          url: effectiveUrl,
          connections: Math.max(1, Math.min(8, this.store.settings.httpRangeConnections || 4)),
          useOpfs: this.store.settings.useOpfsStreaming !== false,
          headers: item.headers || {},
          wasmPostProcess,
          hasPoster: Boolean(job.poster),
        });
      } else if (useRangeTurbo) {
        await this._runOffscreenJob(job, {
          mode: "http-range",
          url: effectiveUrl,
          connections: Math.max(1, Math.min(8, this.store.settings.httpRangeConnections || 4)),
          useOpfs: this.store.settings.useOpfsStreaming !== false,
          headers: item.headers || {},
          hasPoster: Boolean(job.poster),
        });
      } else {
        await this._runDirectChromeDownload(job);
      }
    };

    this._enqueueOrStart(job, runner);
    return job;
  }

  async startPairMerge(videoItem, audioItem, options = {}) {
    if (!videoItem?.url || !audioItem?.url) {
      throw new Error("Select both a video stream and an audio stream to merge.");
    }
    if (isRestrictedPlatformUrl(videoItem.url) || isRestrictedPlatformUrl(audioItem.url)) {
      throw new Error(
        getRestrictionReason(videoItem.url) || getRestrictionReason(audioItem.url) || "Restricted URL."
      );
    }
    if (videoItem.isDrm || audioItem.isDrm) {
      throw new Error("DRM-protected streams cannot be downloaded or merged.");
    }
    const folder = this.store.settings.saveFolderPrefix || "";
    const filename = renderFilename(this.store.settings.filenameTemplate, {
      title: videoItem.title || "merged_video",
      pageUrl: videoItem.pageUrl || "",
      resolution: videoItem.resolution || "",
      ext: options.format || "mp4",
      folder,
    });
    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const useCompanion = this.companion.available;

    const job = {
      id: jobId,
      itemId: videoItem.id,
      title: `${videoItem.title || "Video"} (Muxed A+V)`,
      url: videoItem.url,
      pageUrl: videoItem.pageUrl || "",
      filename,
      format: options.format || "mp4",
      resolution: videoItem.resolution || "",
      poster: videoItem.poster || "",
      kind: "video",
      previewUrl: videoItem.url || "",
      previewKind: "video",
      duration: Number(videoItem.duration) || 0,
      isAudioOnly: false,
      headers: videoItem.headers || audioItem.headers || {},
      engine: useCompanion ? "companion" : "browser",
      status: "queued",
      percent: 0,
      downloadedBytes: 0,
      totalBytes: (videoItem.sizeBytes || 0) + (audioItem.sizeBytes || 0),
      speedBps: 0,
      etaSeconds: 0,
      speedHistory: [],
      chunkStates: [],
      error: "",
      createdAt: Date.now(),
    };
    this.store.downloads.set(jobId, job);
    this.retryRequests.set(jobId, { pairMerge: true, videoItem, audioItem, options });
    if (this.retryRequests.size > 100) {
      this.retryRequests.delete(this.retryRequests.keys().next().value);
    }
    this.store.scheduleBroadcast();
    this._refreshBadge();

    this._enqueueOrStart(job, async () => {
      if (useCompanion) {
        await this._runCompanionJob(job, {
          url: videoItem.url,
          audioUrl: audioItem.url,
          format: options.format || "mp4",
          headers: job.headers,
          outputRelative: filename,
        });
      } else {
        await this._runOffscreenJob(job, {
          mode: "pair-merge",
          videoUrl: videoItem.url,
          audioUrl: audioItem.url,
          format: options.format || "mp4",
          normalizeAudio: Boolean(options.normalizeAudio),
          useOpfs: this.store.settings.useOpfsStreaming !== false,
          headers: job.headers,
          hasPoster: Boolean(job.poster),
        });
      }
    });
    return job;
  }

  async startBatchDownloads(items, options = {}) {
    const started = [];
    for (const item of items) {
      if (!item || item.isDrm) continue;
      try {
        const job = await this.startDownload({
          item,
          format: options.format || (item.kind === "audio" ? "m4a" : "mp4"),
        });
        started.push(job);
      } catch {
        // skip individual failures
      }
    }
    return { queued: started.length };
  }

  async saveMseCapture({ title, pageUrl, videoChunksB64 = [], audioChunksB64 = [], totalBytes = 0 }) {
    await this.ensureOffscreen();
    const folder = this.store.settings.saveFolderPrefix || "";
    const filename = renderFilename(this.store.settings.filenameTemplate, {
      title: title || "mse_capture",
      pageUrl: pageUrl || "",
      resolution: "MSE",
      ext: "mp4",
      folder,
    });
    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const job = {
      id: jobId,
      itemId: "",
      title: title || "MSE Capture",
      url: pageUrl || "",
      pageUrl: pageUrl || "",
      filename,
      format: "mp4",
      resolution: "MSE",
      poster: "",
      kind: "video",
      previewUrl: "",
      previewKind: "",
      duration: 0,
      isAudioOnly: false,
      engine: "browser",
      status: "muxing",
      percent: 80,
      downloadedBytes: totalBytes,
      totalBytes,
      speedBps: 0,
      speedHistory: [],
      chunkStates: [],
      error: "",
      createdAt: Date.now(),
    };
    this.store.downloads.set(jobId, job);
    this.store.scheduleBroadcast();
    this._refreshBadge();

    await chrome.runtime.sendMessage({
      type: MSG.OFFSCREEN_START_JOB,
      jobId,
      config: { mode: "mse-mux", videoChunksB64, audioChunksB64, hasPoster: false },
    });
    return job;
  }

  async _runDirectChromeDownload(job) {
    job.status = "fetching";
    await this._acquireDownloadHeaders(job.id, job.url, job.headers);
    const downloadId = await chrome.downloads.download({
      url: job.url,
      filename: job.filename,
      saveAs: false,
      conflictAction: "uniquify",
    });
    job.chromeDownloadId = downloadId;
    this.chromeIdToJob.set(downloadId, job.id);
    this.store.scheduleBroadcast();
  }

  async _runCompanionJob(job, payload) {
    job.status = "fetching";
    await this.companion.startDownload(
      {
        jobId: job.id,
        ...payload,
      },
      {
        onProgress: (p) => {
          job.status = p.phase || "fetching";
          if (typeof p.percent === "number") job.percent = Math.min(99, Math.max(0, p.percent));
          if (typeof p.downloadedBytes === "number") job.downloadedBytes = p.downloadedBytes;
          if (typeof p.speedBps === "number") {
            job.speedBps = p.speedBps;
            job.speedHistory = [...(job.speedHistory || []), Math.round(p.speedBps)].slice(-30);
          }
          if (typeof p.elapsedSeconds === "number") job.elapsedSeconds = p.elapsedSeconds;
          if (typeof p.etaSeconds === "number") job.etaSeconds = p.etaSeconds;
          this.store.scheduleBroadcast();
        },
        onComplete: (res) => {
          job.status = "completed";
          job.percent = 100;
          job.localPath = res.outputPath || "";
          job.downloadedBytes = res.sizeBytes || job.downloadedBytes;
          job.totalBytes = res.sizeBytes || job.totalBytes;
          job.completedAt = Date.now();
          if (job.chunkStates?.length) {
            job.chunkStates = job.chunkStates.map(() => 2);
          }
          this.store.addHistoryEntry({
            title: job.title,
            url: job.url,
            pageUrl: job.pageUrl,
            filename: res.filename || job.filename,
            localPath: job.localPath,
            format: job.format,
            resolution: job.resolution,
            sizeBytes: job.totalBytes,
            engine: "companion",
            poster: job.poster,
            kind: job.kind,
            previewUrl: job.previewUrl || "",
            previewKind: job.previewKind || "",
            duration: Number(job.duration) || 0,
            isAudioOnly: Boolean(job.isAudioOnly),
            headers: job.headers,
          });
          this._notify("Download complete (FFmpeg)", job.filename);
          this.store.scheduleBroadcast();
          this._refreshBadge();
          this._pumpQueue();
        },
        onError: (errMsg) => {
          if (job.status === "cancelled") return;
          job.status = "error";
          job.error = errMsg;
          this.store.scheduleBroadcast();
          this._refreshBadge();
          this._pumpQueue();
        },
      }
    );
  }

  async _runOffscreenJob(job, jobConfig) {
    await this.ensureOffscreen();
    const headerUrls = [
      jobConfig.url,
      jobConfig.audioUrl,
      jobConfig.videoUrl,
      jobConfig.mpdUrl,
      ...(jobConfig.extraHeaderUrls || []),
    ].filter(Boolean);
    await this._acquireHeaders(job.id, headerUrls, job.headers);
    job.status = jobConfig.mode === "hls-live" ? "recording" : "fetching";
    this.store.scheduleBroadcast();

    await chrome.runtime.sendMessage({
      type: MSG.OFFSCREEN_START_JOB,
      jobId: job.id,
      config: jobConfig,
    });
  }

  handleOffscreenProgress(msg) {
    const job = this.store.downloads.get(msg.jobId);
    if (!job || job.status === "cancelled") return;
    Object.assign(job, {
      status: msg.status || job.status,
      percent: typeof msg.percent === "number" ? msg.percent : job.percent,
      downloadedBytes: typeof msg.downloadedBytes === "number" ? msg.downloadedBytes : job.downloadedBytes,
      totalBytes: typeof msg.totalBytes === "number" ? msg.totalBytes : job.totalBytes,
      speedBps: typeof msg.speedBps === "number" ? msg.speedBps : job.speedBps,
      etaSeconds: typeof msg.etaSeconds === "number" ? msg.etaSeconds : job.etaSeconds,
      segmentsDone: typeof msg.segmentsDone === "number" ? msg.segmentsDone : job.segmentsDone,
      segmentsTotal: typeof msg.segmentsTotal === "number" ? msg.segmentsTotal : job.segmentsTotal,
      elapsedSeconds: typeof msg.elapsedSeconds === "number" ? msg.elapsedSeconds : job.elapsedSeconds,
      speedHistory: Array.isArray(msg.speedHistory) ? msg.speedHistory : job.speedHistory,
      chunkStates: Array.isArray(msg.chunkStates) ? msg.chunkStates : job.chunkStates,
    });
    this.store.scheduleBroadcast();
  }

  async handleOffscreenComplete(msg) {
    const job = this.store.downloads.get(msg.jobId);
    if (!job) {
      if (msg.blobUrl) {
        chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_RELEASE_BLOB, blobUrl: msg.blobUrl }).catch(() => {});
      }
      return;
    }
    if (job.status === "cancelled") {
      await this._releaseHeaders(job.id);
      if (msg.blobUrl) {
        chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_RELEASE_BLOB, blobUrl: msg.blobUrl }).catch(() => {});
      }
      return;
    }

    job.downloadedBytes = msg.sizeBytes || job.downloadedBytes;
    job.totalBytes = msg.sizeBytes || job.totalBytes;
    if (msg.poster && !job.poster) job.poster = msg.poster;
    job.percent = 99;
    job.status = "saving";
    this.store.scheduleBroadcast();

    try {
      const downloadId = await chrome.downloads.download({
        url: msg.blobUrl,
        filename: job.filename,
        saveAs: false,
        conflictAction: "uniquify",
      });
      job.chromeDownloadId = downloadId;
      this.blobUrls.set(downloadId, msg.blobUrl);
      this.chromeIdToJob.set(downloadId, job.id);
    } catch (err) {
      job.status = "error";
      job.error = err?.message || "Failed to save file";
      chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_RELEASE_BLOB, blobUrl: msg.blobUrl }).catch(() => {});
      await this._releaseHeaders(job.id);
      this.store.scheduleBroadcast();
      this._refreshBadge();
      this._pumpQueue();
    }
  }

  async handleOffscreenError(msg) {
    const job = this.store.downloads.get(msg.jobId);
    await this._releaseHeaders(msg.jobId);
    if (!job || job.status === "cancelled") return;
    job.status = "error";
    job.error = msg.error || "Download failed";
    this.store.scheduleBroadcast();
    this._refreshBadge();
    this._pumpQueue();
  }

  async pauseDownload(jobId) {
    const job = this.store.downloads.get(jobId);
    if (!job) return;
    if (job.engine === "chrome" && job.chromeDownloadId) {
      await chrome.downloads.pause(job.chromeDownloadId);
    } else if (job.engine === "browser" || job.engine === "turbo" || job.engine === "wasm") {
      await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_PAUSE_JOB, jobId });
    }
    job.status = "paused";
    this.store.scheduleBroadcast();
    this._refreshBadge();
  }

  async resumeDownload(jobId) {
    const job = this.store.downloads.get(jobId);
    if (!job) return;
    if (job.engine === "chrome" && job.chromeDownloadId) {
      await chrome.downloads.resume(job.chromeDownloadId);
    } else if (job.engine === "browser" || job.engine === "turbo" || job.engine === "wasm") {
      await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_RESUME_JOB, jobId });
    }
    job.status = "fetching";
    this.store.scheduleBroadcast();
    this._refreshBadge();
  }

  async stopLiveRecording(jobId) {
    const job = this.store.downloads.get(jobId);
    if (!job) return;
    job.status = "muxing";
    this.store.scheduleBroadcast();
    await chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_STOP_LIVE, jobId });
  }

  async cancelDownload(jobId) {
    const job = this.store.downloads.get(jobId);
    if (!job) return;
    this.pendingRunners.delete(jobId);
    job.status = "cancelled";
    if (job.chromeDownloadId) {
      chrome.downloads.cancel(job.chromeDownloadId).catch(() => {});
      await this._releaseBlobForDownload(job.chromeDownloadId);
      this.chromeIdToJob.delete(job.chromeDownloadId);
    }
    if (job.engine === "companion") {
      await this.companion.cancelDownload(jobId);
    } else if (job.engine === "browser" || job.engine === "turbo" || job.engine === "wasm") {
      chrome.runtime.sendMessage({ type: MSG.OFFSCREEN_CANCEL_JOB, jobId }).catch(() => {});
    }
    await this._releaseHeaders(jobId);
    this.store.scheduleBroadcast();
    this._refreshBadge();
    this._pumpQueue();
  }

  async retryDownload(jobId) {
    const prev = this.retryRequests.get(jobId);
    const oldJob = this.store.downloads.get(jobId);
    if (!prev && !oldJob?.url) {
      throw new Error("Original download parameters are no longer available.");
    }
    if (oldJob) {
      this.store.downloads.delete(jobId);
    }
    if (prev?.pairMerge) {
      return this.startPairMerge(prev.videoItem, prev.audioItem, prev.options);
    }
    const req = prev || {
      item: {
        id: oldJob.itemId || "",
        title: oldJob.title,
        url: oldJob.url,
        pageUrl: oldJob.pageUrl,
        kind: oldJob.kind,
        ext: oldJob.format,
        headers: oldJob.headers || {},
        poster: oldJob.poster || "",
        resolution: oldJob.resolution || "",
      },
      format: oldJob.format || "mp4",
    };
    return this.startDownload(req);
  }

  clearFinished() {
    for (const [id, job] of this.store.downloads.entries()) {
      if (job.status === "completed" || job.status === "error" || job.status === "cancelled") {
        this.store.downloads.delete(id);
        this.retryRequests.delete(id);
      }
    }
    this.store.scheduleBroadcast();
    this._refreshBadge();
  }

  async batchDownloadGallery(items, subfolder = "") {
    const folder = subfolder || `${this.store.settings.saveFolderPrefix || "StreamForge"}/Gallery`;
    const created = [];
    for (let i = 0; i < items.length; i++) {
      const img = items[i];
      const ext = (img.ext || "jpg").replace(/[^a-z0-9]/gi, "").toLowerCase() || "jpg";
      const safeName = img.alt || `image_${i + 1}`;
      const filename = `${folder}/${String(i + 1).padStart(3, "0")}_${safeName.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 60)}.${ext}`;
      try {
        const dlId = await chrome.downloads.download({
          url: img.url,
          filename,
          saveAs: false,
          conflictAction: "uniquify",
        });
        created.push(dlId);
      } catch {
        // skip individual broken image
      }
    }
    if (created.length) {
      this._notify("Gallery download started", `${created.length} items queued in ${folder}`);
    }
    return { queued: created.length };
  }

  async openDownloadFolder(entry) {
    if (entry.localPath && this.companion.available) {
      return this.companion.openInFolder(entry.localPath);
    }
    if (entry.chromeDownloadId) {
      chrome.downloads.show(entry.chromeDownloadId);
      return { ok: true };
    }
    chrome.downloads.showDefaultFolder();
    return { ok: true };
  }

  getActiveCounts() {
    let active = 0;
    let recording = 0;
    for (const job of this.store.downloads.values()) {
      if (job.status === "recording") recording++;
      else if (["fetching", "muxing", "saving"].includes(job.status)) active++;
    }
    return { active, recording };
  }
}
