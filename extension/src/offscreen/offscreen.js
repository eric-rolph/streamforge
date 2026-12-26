import { decryptAes128Segment } from "../core/aes-decrypt.js";
import { MSG } from "../core/constants.js";
import { parseDashManifest } from "../core/dash-parser.js";
import { concatFmp4Segments, muxFmp4Tracks, trimSegmentList } from "../core/fmp4-muxer.js";
import { parseHlsManifest } from "../core/hls-parser.js";
import { remuxSegmentsToMp4, remuxTsToMp4 } from "../core/mp4-muxer.js";
import { compressChunkStates, downloadHttpRange } from "../core/range-downloader.js";
import { mergeVttSegments, convertSubtitle } from "../core/subtitle-converter.js";
import { concatBuffersWithFfmpegWasm, mergeTracksWithFfmpegWasm, needsWasmPostProcess, runFfmpegWasm } from "./ffmpeg-wasm-runner.js";

/**
 * StreamForge v2.0 Offscreen Download & Pure-JS Remuxing Engine.
 * - Multi-connection HTTP Range Turbo downloader
 * - OPFS zero-RAM spilling for large downloads (> 48 MB)
 * - HLS VOD (TS, AES-128, fMP4, discontinuities, raw ID3-ADTS .aac, separate audio)
 * - Segment-accurate in-browser HLS/DASH clip trimming
 * - DASH dual-track fMP4 chronological interleaver
 * - Pair-merge (video-only + audio-only muxer, e.g. Reddit v.redd.it)
 * - Non-DRM MSE buffer muxer
 * - Live HLS DVR recorder
 * - Live throughput sparkline & segment heatmap telemetry
 */

const activeJobs = new Map(); // jobId -> { abort, paused, pauseWaiters, stopLive }
const blobOpfsHandles = new Map(); // blobUrl -> opfsFileName
const OPFS_SPILL_THRESHOLD = 48 * 1024 * 1024;

function emit(type, payload) {
  chrome.runtime.sendMessage({ type, ...payload }).catch(() => {});
}

async function capturePosterFromBlobUrl(blobUrl, timeoutMs = 1500) {
  if (!blobUrl || typeof document === "undefined") return "";
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = blobUrl;

  const waitEvent = (evName, ms) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Poster ${evName} timeout`));
      }, ms);
      const onDone = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error("Poster decode failed"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener(evName, onDone);
        video.removeEventListener("error", onErr);
      };
      video.addEventListener(evName, onDone, { once: true });
      video.addEventListener("error", onErr, { once: true });
    });

  try {
    await waitEvent("loadeddata", timeoutMs);
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (!vw || !vh) return "";
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (dur > 0.3) {
      try {
        video.currentTime = Math.min(0.4, dur * 0.1);
        await waitEvent("seeked", 400);
      } catch {
        // Use frame 0
      }
    }
    const targetW = Math.min(180, vw);
    const targetH = Math.max(48, Math.min(180, Math.round((vh / vw) * targetW)));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    canvas.getContext("2d").drawImage(video, 0, 0, targetW, targetH);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
    return dataUrl && dataUrl.length >= 100 && dataUrl.length <= 24000 ? dataUrl : "";
  } catch {
    return "";
  } finally {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // ignore
    }
  }
}

async function emitJobComplete(jobId, config, payload) {
  let poster = "";
  if (!config?.hasPoster && payload?.blobUrl && /^video\//i.test(payload.mime || "")) {
    poster = await capturePosterFromBlobUrl(payload.blobUrl, 1500);
  }
  emit(MSG.OFFSCREEN_JOB_COMPLETE, poster ? { jobId, ...payload, poster } : { jobId, ...payload });
}

function concatUint8Arrays(chunks) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function createBlobWithOpfsFallback(parts, mime, { useOpfs = true, jobId = "tmp" } = {}) {
  let totalBytes = 0;
  for (const p of parts) totalBytes += p.byteLength;

  if (useOpfs && totalBytes >= OPFS_SPILL_THRESHOLD && navigator.storage?.getDirectory) {
    try {
      const root = await navigator.storage.getDirectory();
      const fileName = `sf_job_${jobId}_${Date.now()}.bin`;
      const handle = await root.getFileHandle(fileName, { create: true });
      const writable = await handle.createWritable();
      for (const p of parts) {
        await writable.write(p);
      }
      await writable.close();
      const file = await handle.getFile();
      const blobUrl = URL.createObjectURL(file.slice(0, file.size, mime));
      blobOpfsHandles.set(blobUrl, fileName);
      return { blobUrl, sizeBytes: file.size, spilledToOpfs: true };
    } catch {
      // Fallback gracefully to in-memory Blob
    }
  }

  const blob = new Blob(parts, { type: mime });
  const blobUrl = URL.createObjectURL(blob);
  return { blobUrl, sizeBytes: blob.size, spilledToOpfs: false };
}

async function cleanupOpfsFile(blobUrl) {
  const fileName = blobOpfsHandles.get(blobUrl);
  if (!fileName) return;
  blobOpfsHandles.delete(blobUrl);
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(fileName);
  } catch {
    // ignore
  }
}

async function waitIfPaused(state) {
  while (state.paused && !state.abort.signal.aborted) {
    await new Promise((resolve) => state.pauseWaiters.push(resolve));
  }
  if (state.abort.signal.aborted) throw new DOMException("Cancelled", "AbortError");
}

async function fetchWithCredentialsFallback(url, { method = "GET", headers = {}, signal } = {}) {
  try {
    const res = await fetch(url, { method, credentials: "include", headers, signal });
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      const retryRes = await fetch(url, { method, credentials: "omit", headers, signal });
      return retryRes;
    }
    return res;
  } catch (err) {
    if (err?.name === "AbortError" || signal?.aborted) throw err;
    return await fetch(url, { method, credentials: "omit", headers, signal });
  }
}

async function fetchWithRetry(url, { signal, byteRange = null, retries = 3, asText = false } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const headers = {};
      if (byteRange && byteRange.start >= 0) {
        headers.Range = byteRange.end >= 0 ? `bytes=${byteRange.start}-${byteRange.end}` : `bytes=${byteRange.start}-`;
      }
      const res = await fetchWithCredentialsFallback(url, { headers, signal });
      if (!res.ok) {
        const httpErr = new Error(`HTTP ${res.status} for ${url}`);
        httpErr.status = res.status;
        throw httpErr;
      }
      if (asText) return await res.text();
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) throw err;
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

const resilientRangeFetch = (url, init = {}) =>
  fetchWithCredentialsFallback(url, {
    method: init.method || "GET",
    headers: init.headers || {},
    signal: init.signal,
  });

async function runConcurrentPool(items, concurrency, state, workerFn, onState = null) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    while (true) {
      await waitIfPaused(state);
      const idx = cursor++;
      if (idx >= items.length) break;
      onState?.(idx, 1); // active
      try {
        results[idx] = await workerFn(items[idx], idx);
        onState?.(idx, 2); // done
      } catch (err) {
        onState?.(idx, 3); // error
        throw err;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

function makeKeyFetcher(signal) {
  const cache = new Map();
  return async (keyUrl) => {
    if (cache.has(keyUrl)) return cache.get(keyUrl);
    const bytes = await fetchWithRetry(keyUrl, { signal, retries: 3 });
    cache.set(keyUrl, bytes);
    return bytes;
  };
}

function makeProgressTracker(jobId, totalSegments) {
  const startedAt = Date.now();
  const speedHistory = [];
  const rawStates = new Array(Math.max(1, totalSegments)).fill(0);
  let downloadedBytes = 0;
  let segmentsDone = 0;
  let lastEmit = 0;

  const emitNow = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 120 && segmentsDone < totalSegments) return;
    lastEmit = now;

    const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
    const speedBps = downloadedBytes / elapsedSec;
    speedHistory.push(Math.round(speedBps));
    if (speedHistory.length > 30) speedHistory.shift();

    const percent = totalSegments > 0 ? Math.min(95, Math.round((segmentsDone / totalSegments) * 95)) : 0;
    const estTotalBytes =
      segmentsDone > 0 && totalSegments > 0
        ? Math.round((downloadedBytes / segmentsDone) * totalSegments)
        : 0;
    const remainingBytes = Math.max(0, estTotalBytes - downloadedBytes);
    const etaSeconds = speedBps > 0 ? Math.round(remainingBytes / speedBps) : 0;

    emit(MSG.OFFSCREEN_JOB_PROGRESS, {
      jobId,
      status: "fetching",
      percent,
      downloadedBytes,
      totalBytes: estTotalBytes,
      speedBps,
      etaSeconds,
      segmentsDone,
      segmentsTotal: totalSegments,
      elapsedSeconds: Math.round(elapsedSec),
      speedHistory: speedHistory.slice(),
      chunkStates: compressChunkStates(rawStates, 48),
    });
  };

  return {
    setState(idx, st) {
      if (idx >= 0 && idx < rawStates.length) rawStates[idx] = st;
      if (st === 1) emitNow(false);
    },
    addSegment(byteLen, force = false) {
      downloadedBytes += byteLen;
      segmentsDone++;
      emitNow(force || segmentsDone === totalSegments);
    },
    getSpeedHistory() {
      return speedHistory.slice();
    },
  };
}

async function fetchTextWithUrl(url, { signal, retries = 3 } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithCredentialsFallback(url, { signal });
      if (!res.ok) {
        const httpErr = new Error(`HTTP ${res.status} for ${url}`);
        httpErr.status = res.status;
        throw httpErr;
      }
      return { text: await res.text(), finalUrl: res.url || url };
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) throw err;
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * Math.pow(2, attempt)));
      }
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

function stripHlsAdSegments(segments) {
  if (!Array.isArray(segments) || !segments.length) return [];
  const hasContent = segments.some((s) => !s.isAd);
  const hasAds = segments.some((s) => s.isAd);
  return hasContent && hasAds ? segments.filter((s) => !s.isAd) : segments;
}

function mapKeyOf(map) {
  return map?.uri ? `${map.uri}|${map.byteRange?.start ?? ""}|${map.byteRange?.end ?? ""}` : "";
}

async function fetchHlsMediaSegments(url, state, concurrency, progress, getKey, { trimStartSec = null, trimEndSec = null, stateOffset = 0 } = {}) {
  const { text: manifestText, finalUrl } = await fetchTextWithUrl(url, { signal: state.abort.signal });
  const parsed = parseHlsManifest(manifestText, finalUrl);
  if (parsed.kind === "master") {
    const top = parsed.variants[0];
    if (!top) throw new Error("Empty HLS master playlist");
    return fetchHlsMediaSegments(top.url, state, concurrency, progress, getKey, { trimStartSec, trimEndSec, stateOffset });
  }
  if (parsed.isDrm) {
    throw new Error(`DRM protected stream (${parsed.drmSchemes.join(", ")}). Cannot download.`);
  }
  if (!parsed.segments.length) {
    throw new Error("HLS playlist contains no media segments");
  }

  const contentSegments = stripHlsAdSegments(parsed.segments);
  const targetSegments = trimSegmentList(contentSegments, trimStartSec, trimEndSec);

  // Fetch every distinct init map referenced by targetSegments (supports multi-map fMP4 discontinuities)
  const mapSpecs = new Map();
  for (const seg of targetSegments) {
    const mk = mapKeyOf(seg.map);
    if (mk && !mapSpecs.has(mk)) mapSpecs.set(mk, seg.map);
  }
  if (!mapSpecs.size) {
    const fallbackMap = contentSegments.find((s) => s.map?.uri)?.map || parsed.segments.find((s) => s.map?.uri)?.map;
    if (fallbackMap?.uri) mapSpecs.set(mapKeyOf(fallbackMap), fallbackMap);
  }

  const mapBuffers = new Map();
  let initBytes = null;
  for (const [mk, spec] of mapSpecs.entries()) {
    const bytes = await fetchWithRetry(spec.uri, {
      signal: state.abort.signal,
      byteRange: spec.byteRange,
    });
    mapBuffers.set(mk, bytes);
    if (!initBytes) initBytes = bytes;
  }

  const segEntries = await runConcurrentPool(
    targetSegments,
    concurrency,
    state,
    async (seg) => {
      let bytes = await fetchWithRetry(seg.url, {
        signal: state.abort.signal,
        byteRange: seg.byteRange,
      });
      if (seg.key && seg.key.method === "AES-128" && seg.key.uri) {
        const keyBytes = await getKey(seg.key.uri);
        bytes = await decryptAes128Segment(bytes, keyBytes, seg.key.iv || seg.sequence);
      }
      progress.addSegment(bytes.byteLength);
      return { bytes, discontinuity: Boolean(seg.discontinuity), mapKey: mapKeyOf(seg.map) };
    },
    (idx, st) => progress.setState(stateOffset + idx, st)
  );

  return { container: parsed.container, initBytes, mapBuffers, segEntries, segBuffers: segEntries.map((e) => e.bytes) };
}

async function assembleFmp4Stream(res, state) {
  if (!res.mapBuffers || res.mapBuffers.size <= 1) {
    return concatFmp4Segments(res.initBytes, res.segBuffers);
  }
  const groups = [];
  for (const entry of res.segEntries) {
    const key = entry.mapKey || "";
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.segs.push(entry.bytes);
    } else {
      groups.push({ key, segs: [entry.bytes] });
    }
  }
  if (groups.length <= 1) {
    const g = groups[0];
    return concatFmp4Segments(res.mapBuffers.get(g?.key) || res.initBytes, g ? g.segs : res.segBuffers);
  }
  const groupBuffers = groups.map((g) => concatFmp4Segments(res.mapBuffers.get(g.key) || res.initBytes, g.segs));
  const concatted = await concatBuffersWithFfmpegWasm(groupBuffers, { format: "mp4" }, { signal: state.abort.signal });
  return concatted.bytes;
}

async function emitFinalOutput(jobId, outputBytes, defaultMime, config, state) {
  let finalBytes = outputBytes;
  let finalMime = defaultMime;
  if (needsWasmPostProcess(config.wasmPostProcess)) {
    emit(MSG.OFFSCREEN_JOB_PROGRESS, {
      jobId,
      status: "transcoding",
      percent: 96,
    });
    const res = await runFfmpegWasm(outputBytes, config.wasmPostProcess, {
      signal: state.abort.signal,
      onProgress: (p) => {
        emit(MSG.OFFSCREEN_JOB_PROGRESS, {
          jobId,
          status: "transcoding",
          percent: Math.min(99, 96 + Math.round(p * 3)),
        });
      },
    });
    finalBytes = res.bytes;
    finalMime = res.mime;
  }
  const { blobUrl, sizeBytes } = await createBlobWithOpfsFallback([finalBytes], finalMime, {
    useOpfs: config.useOpfs !== false,
    jobId,
  });
  await emitJobComplete(jobId, config, { blobUrl, sizeBytes, mime: finalMime });
}

async function executeFfmpegWasmJob(jobId, config, state) {
  const res = await downloadHttpRange(config.url, {
    connections: Math.max(1, Math.min(8, config.connections || 4)),
    fetchFn: resilientRangeFetch,
    signal: state.abort.signal,
    waitIfPaused: () => waitIfPaused(state),
    onProgress: (p) => emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "fetching", ...p }),
  });
  const inputBytes = res.parts.length === 1 ? res.parts[0] : concatUint8Arrays(res.parts);
  await emitFinalOutput(jobId, inputBytes, res.contentType || "video/mp4", config, state);
}

async function executeHlsVod(jobId, config, state) {
  const concurrency = Math.max(1, Math.min(16, config.concurrency || 6));
  const useWasmTrim = Boolean(config.wasmPostProcess?.preciseTrim);
  const trimStartSec = !useWasmTrim && typeof config.trimStartSec === "number" ? config.trimStartSec : null;
  const trimEndSec = !useWasmTrim && typeof config.trimEndSec === "number" ? config.trimEndSec : null;
  const getKey = makeKeyFetcher(state.abort.signal);

  const { text: mainText, finalUrl: mainFinalUrl } = await fetchTextWithUrl(config.url, { signal: state.abort.signal });
  let mainParsed = parseHlsManifest(mainText, mainFinalUrl);
  let mainUrl = mainFinalUrl;
  if (mainParsed.kind === "master") {
    mainUrl = mainParsed.variants[0]?.url || mainFinalUrl;
    const { text: subText, finalUrl: subFinalUrl } = await fetchTextWithUrl(mainUrl, { signal: state.abort.signal });
    mainParsed = parseHlsManifest(subText, subFinalUrl);
    mainUrl = subFinalUrl;
  }
  if (mainParsed.isDrm) {
    throw new Error(`DRM protected stream (${mainParsed.drmSchemes.join(", ")}). Cannot download.`);
  }

  let hasSeparateAudio = Boolean(config.audioUrl && !config.audioOnly);
  if (config.audioUrl && config.audioOnly) {
    mainUrl = config.audioUrl;
    const { text: aText, finalUrl: aFinalUrl } = await fetchTextWithUrl(mainUrl, { signal: state.abort.signal });
    mainParsed = parseHlsManifest(aText, aFinalUrl);
    mainUrl = aFinalUrl;
    hasSeparateAudio = false;
  }

  const trimmedMain = trimSegmentList(stripHlsAdSegments(mainParsed.segments), trimStartSec, trimEndSec);
  let totalSegs = trimmedMain.length;
  let mainSegOffset = totalSegs;

  if (hasSeparateAudio) {
    try {
      const { text: aText, finalUrl: aFinalUrl } = await fetchTextWithUrl(config.audioUrl, { signal: state.abort.signal });
      const aParsed = parseHlsManifest(aText, aFinalUrl);
      const trimmedAud = trimSegmentList(stripHlsAdSegments(aParsed.segments), trimStartSec, trimEndSec);
      totalSegs += trimmedAud.length;
    } catch {
      hasSeparateAudio = false;
    }
  }

  const progress = makeProgressTracker(jobId, totalSegs);
  const videoRes = await fetchHlsMediaSegments(mainUrl, state, concurrency, progress, getKey, {
    trimStartSec,
    trimEndSec,
    stateOffset: 0,
  });
  const audioRes = hasSeparateAudio
    ? await fetchHlsMediaSegments(config.audioUrl, state, concurrency, progress, getKey, {
        trimStartSec,
        trimEndSec,
        stateOffset: mainSegOffset,
      })
    : null;

  emit(MSG.OFFSCREEN_JOB_PROGRESS, {
    jobId,
    status: "muxing",
    percent: 96,
    speedHistory: progress.getSpeedHistory(),
  });

  let outputBytes;
  if (videoRes.container === "fmp4" || audioRes?.container === "fmp4") {
    const multiMap = videoRes.mapBuffers?.size > 1 || (audioRes && audioRes.mapBuffers?.size > 1);
    if (multiMap) {
      const vBuf = await assembleFmp4Stream(videoRes, state);
      if (audioRes) {
        const aBuf = await assembleFmp4Stream(audioRes, state);
        const merged = await mergeTracksWithFfmpegWasm(vBuf, aBuf, { format: "mp4" }, { signal: state.abort.signal });
        outputBytes = merged.bytes;
      } else {
        outputBytes = vBuf;
      }
    } else {
      outputBytes = audioRes
        ? muxFmp4Tracks({
            videoInit: videoRes.initBytes,
            videoSegments: videoRes.segBuffers,
            audioInit: audioRes.initBytes,
            audioSegments: audioRes.segBuffers,
          })
        : concatFmp4Segments(videoRes.initBytes, videoRes.segBuffers);
    }
  } else {
    outputBytes = remuxSegmentsToMp4(videoRes.segEntries, {
      audioOnly: Boolean(config.audioOnly),
      audioSegmentEntries: audioRes?.segEntries || null,
    });
  }

  const mime = config.audioOnly ? "audio/mp4" : "video/mp4";
  const postConfig =
    config.wasmPostProcess && !config.wasmPostProcess.preciseTrim
      ? { ...config, wasmPostProcess: { ...config.wasmPostProcess, trimStartSec: null, trimEndSec: null } }
      : config;
  await emitFinalOutput(jobId, outputBytes, mime, postConfig, state);
}

async function executeDashVod(jobId, config, state) {
  const concurrency = Math.max(1, Math.min(16, config.concurrency || 6));
  const useWasmTrim = Boolean(config.wasmPostProcess?.preciseTrim);
  const trimStartSec = !useWasmTrim && typeof config.trimStartSec === "number" ? config.trimStartSec : null;
  const trimEndSec = !useWasmTrim && typeof config.trimEndSec === "number" ? config.trimEndSec : null;

  let videoVar = config.videoVariant;
  let audioTrk = config.audioTrack;

  if (!videoVar && !audioTrk) {
    const { text: xml, finalUrl } = await fetchTextWithUrl(config.mpdUrl, { signal: state.abort.signal });
    const parsed = parseDashManifest(xml, finalUrl);
    if (parsed.isDrm) {
      throw new Error(`DRM protected DASH stream (${parsed.drmSchemes.join(", ")}). Cannot download.`);
    }
    videoVar = parsed.videoVariants[0];
    audioTrk = parsed.audioTracks[0];
  }

  if (videoVar?.isDrm || audioTrk?.isDrm) {
    const schemes = [...new Set([...(videoVar?.drmSchemes || []), ...(audioTrk?.drmSchemes || [])])];
    throw new Error(`DRM protected DASH stream (${schemes.join(", ")}). Cannot download.`);
  }

  const fetchVideo = !config.audioOnly && videoVar;
  const fetchAudio = Boolean(audioTrk);
  const vSegList = fetchVideo ? trimSegmentList(videoVar.segments, trimStartSec, trimEndSec) : [];
  const aSegList = fetchAudio ? trimSegmentList(audioTrk.segments, trimStartSec, trimEndSec) : [];
  const totalSegs = vSegList.length + aSegList.length;
  const progress = makeProgressTracker(jobId, totalSegs);

  let videoInit = null;
  let videoSegments = [];
  if (fetchVideo) {
    if (videoVar.initUrl) {
      videoInit = await fetchWithRetry(videoVar.initUrl, {
        signal: state.abort.signal,
        byteRange: videoVar.initByteRange,
      });
    }
    videoSegments = await runConcurrentPool(
      vSegList,
      concurrency,
      state,
      async (seg) => {
        const b = await fetchWithRetry(seg.url, { signal: state.abort.signal, byteRange: seg.byteRange });
        progress.addSegment(b.byteLength);
        return b;
      },
      (idx, st) => progress.setState(idx, st)
    );
  }

  let audioInit = null;
  let audioSegments = [];
  if (fetchAudio) {
    if (audioTrk.initUrl) {
      audioInit = await fetchWithRetry(audioTrk.initUrl, {
        signal: state.abort.signal,
        byteRange: audioTrk.initByteRange,
      });
    }
    audioSegments = await runConcurrentPool(
      aSegList,
      concurrency,
      state,
      async (seg) => {
        const b = await fetchWithRetry(seg.url, { signal: state.abort.signal, byteRange: seg.byteRange });
        progress.addSegment(b.byteLength);
        return b;
      },
      (idx, st) => progress.setState(vSegList.length + idx, st)
    );
  }

  emit(MSG.OFFSCREEN_JOB_PROGRESS, {
    jobId,
    status: "muxing",
    percent: 96,
    speedHistory: progress.getSpeedHistory(),
  });

  const outputBytes = muxFmp4Tracks({ videoInit, videoSegments, audioInit, audioSegments });
  const mime = config.audioOnly ? "audio/mp4" : "video/mp4";
  const postConfig =
    config.wasmPostProcess && !config.wasmPostProcess.preciseTrim
      ? { ...config, wasmPostProcess: { ...config.wasmPostProcess, trimStartSec: null, trimEndSec: null } }
      : config;
  await emitFinalOutput(jobId, outputBytes, mime, postConfig, state);
}

async function executeHttpRangeJob(jobId, config, state) {
  const res = await downloadHttpRange(config.url, {
    connections: Math.max(1, Math.min(8, config.connections || 4)),
    fetchFn: resilientRangeFetch,
    signal: state.abort.signal,
    waitIfPaused: () => waitIfPaused(state),
    onProgress: (p) => {
      emit(MSG.OFFSCREEN_JOB_PROGRESS, {
        jobId,
        status: "fetching",
        ...p,
      });
    },
  });

  emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "saving", percent: 98 });
  const mime = res.contentType || "application/octet-stream";
  const { blobUrl, sizeBytes } = await createBlobWithOpfsFallback(res.parts, mime, {
    useOpfs: config.useOpfs !== false,
    jobId,
  });
  await emitJobComplete(jobId, config, { blobUrl, sizeBytes, mime, usedRange: res.usedRange });
}

function splitMp4InitAndSegments(bytes) {
  // For single-file fMP4 tracks (e.g. Reddit DASH_1080.mp4 + DASH_AUDIO_128.mp4):
  // Split at the first `moof` box into init (`ftyp`+`moov`) and fragments (`moof`+`mdat`...)
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  let firstMoof = -1;
  while (off + 8 <= bytes.byteLength) {
    let size = dv.getUint32(off, false);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    if (size === 0) size = bytes.byteLength - off;
    if (size < 8 || off + size > bytes.byteLength) break;
    if (type === "moof") {
      firstMoof = off;
      break;
    }
    off += size;
  }
  if (firstMoof > 0) {
    return { init: bytes.subarray(0, firstMoof), seg: bytes.subarray(firstMoof), isFragmented: true };
  }
  return { init: bytes, seg: null, isFragmented: false };
}

async function executePairMerge(jobId, config, state) {
  emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "fetching", percent: 10 });
  const [vBytes, aBytes] = await Promise.all([
    fetchWithRetry(config.videoUrl, { signal: state.abort.signal }),
    fetchWithRetry(config.audioUrl, { signal: state.abort.signal }),
  ]);

  emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "muxing", percent: 85, downloadedBytes: vBytes.byteLength + aBytes.byteLength });

  const vSplit = splitMp4InitAndSegments(vBytes);
  const aSplit = splitMp4InitAndSegments(aBytes);
  let outputBytes;
  let finalMime = "video/mp4";

  if (vSplit.isFragmented && aSplit.isFragmented) {
    outputBytes = muxFmp4Tracks({
      videoInit: vSplit.init,
      videoSegments: [vSplit.seg],
      audioInit: aSplit.init,
      audioSegments: [aSplit.seg],
    });
  } else {
    emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "transcoding", percent: 90 });
    const merged = await mergeTracksWithFfmpegWasm(
      vBytes,
      aBytes,
      { format: config.format || "mp4", normalizeAudio: Boolean(config.normalizeAudio) },
      {
        signal: state.abort.signal,
        onProgress: (p) => emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "transcoding", percent: Math.min(99, 90 + Math.round(p * 9)) }),
      }
    );
    outputBytes = merged.bytes;
    finalMime = merged.mime;
  }

  const { blobUrl, sizeBytes } = await createBlobWithOpfsFallback([outputBytes], finalMime, {
    useOpfs: config.useOpfs !== false,
    jobId,
  });
  await emitJobComplete(jobId, config, { blobUrl, sizeBytes, mime: finalMime });
}

function base64ToUint8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function executeMseMux(jobId, config) {
  emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "muxing", percent: 80 });
  const vBuffers = (config.videoChunksB64 || []).map(base64ToUint8);
  const aBuffers = (config.audioChunksB64 || []).map(base64ToUint8);

  const vAll = vBuffers.length ? concatUint8Arrays(vBuffers) : null;
  const aAll = aBuffers.length ? concatUint8Arrays(aBuffers) : null;

  let outputBytes;
  if (vAll && aAll) {
    const vSplit = splitMp4InitAndSegments(vAll);
    const aSplit = splitMp4InitAndSegments(aAll);
    if (vSplit.isFragmented && aSplit.isFragmented) {
      outputBytes = muxFmp4Tracks({
        videoInit: vSplit.init,
        videoSegments: [vSplit.seg],
        audioInit: aSplit.init,
        audioSegments: [aSplit.seg],
      });
    } else {
      emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "transcoding", percent: 88 });
      const merged = await mergeTracksWithFfmpegWasm(vAll, aAll, { format: "mp4" });
      outputBytes = merged.bytes;
    }
  } else {
    outputBytes = vAll || aAll;
  }

  if (!outputBytes || !outputBytes.byteLength) {
    throw new Error("No MSE buffer data captured.");
  }

  const mime = vAll ? "video/mp4" : "audio/mp4";
  const { blobUrl, sizeBytes } = await createBlobWithOpfsFallback([outputBytes], mime, {
    useOpfs: true,
    jobId,
  });
  await emitJobComplete(jobId, config, { blobUrl, sizeBytes, mime });
}

async function executeHlsLiveDvr(jobId, config, state) {
  let playlistUrl = config.url;
  const { text: firstText, finalUrl: firstFinalUrl } = await fetchTextWithUrl(playlistUrl, { signal: state.abort.signal });
  const firstParsed = parseHlsManifest(firstText, firstFinalUrl);
  if (firstParsed.kind === "master") {
    playlistUrl = firstParsed.variants[0]?.url || firstFinalUrl;
  } else {
    playlistUrl = firstFinalUrl;
  }

  const getKey = makeKeyFetcher(state.abort.signal);
  const seenSegUrls = new Set();
  const capturedEntries = [];
  let initBytes = null;
  let container = "mpegts";
  let totalBytes = 0;
  const startedAt = Date.now();
  const speedHistory = [];

  while (!state.stopLive && !state.abort.signal.aborted) {
    let text;
    let curFinalUrl = playlistUrl;
    try {
      const res = await fetchTextWithUrl(playlistUrl, { signal: state.abort.signal, retries: 2 });
      text = res.text;
      curFinalUrl = res.finalUrl;
    } catch (err) {
      if (state.abort.signal.aborted) throw err;
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }

    const parsed = parseHlsManifest(text, curFinalUrl);
    if (parsed.isDrm) {
      throw new Error(`DRM protected live stream (${parsed.drmSchemes.join(", ")}). Cannot record.`);
    }
    container = parsed.container || container;

    const firstMap = parsed.segments.find((s) => s.map?.uri)?.map;
    if (firstMap?.uri && !initBytes) {
      initBytes = await fetchWithRetry(firstMap.uri, {
        signal: state.abort.signal,
        byteRange: firstMap.byteRange,
      });
    }

    for (const seg of parsed.segments) {
      if (state.stopLive || state.abort.signal.aborted) break;
      if (seenSegUrls.has(seg.url)) continue;
      seenSegUrls.add(seg.url);

      let bytes = await fetchWithRetry(seg.url, { signal: state.abort.signal, byteRange: seg.byteRange });
      if (seg.key && seg.key.method === "AES-128" && seg.key.uri) {
        const keyBytes = await getKey(seg.key.uri);
        bytes = await decryptAes128Segment(bytes, keyBytes, seg.key.iv || seg.sequence);
      }
      capturedEntries.push({ bytes, discontinuity: Boolean(seg.discontinuity) });
      totalBytes += bytes.byteLength;

      const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
      const speedBps = totalBytes / elapsedSec;
      speedHistory.push(Math.round(speedBps));
      if (speedHistory.length > 30) speedHistory.shift();

      emit(MSG.OFFSCREEN_JOB_PROGRESS, {
        jobId,
        status: "recording",
        percent: 0,
        downloadedBytes: totalBytes,
        speedBps,
        segmentsDone: capturedEntries.length,
        elapsedSeconds: Math.round(elapsedSec),
        speedHistory: speedHistory.slice(),
      });
    }

    if (parsed.hasEndList) break;
    const waitMs = Math.max(1200, Math.min(5000, ((parsed.targetDuration || 4) * 1000) / 2));
    await new Promise((r) => setTimeout(r, waitMs));
  }

  if (!capturedEntries.length) {
    throw new Error("No live segments were captured before stopping.");
  }

  emit(MSG.OFFSCREEN_JOB_PROGRESS, { jobId, status: "muxing", percent: 96, speedHistory });
  let outputBytes;
  if (container === "fmp4") {
    outputBytes = concatFmp4Segments(
      initBytes,
      capturedEntries.map((e) => e.bytes)
    );
  } else {
    outputBytes = remuxSegmentsToMp4(capturedEntries, { audioOnly: Boolean(config.audioOnly) });
  }

  const mime = config.audioOnly ? "audio/mp4" : "video/mp4";
  const { blobUrl, sizeBytes } = await createBlobWithOpfsFallback([outputBytes], mime, {
    useOpfs: config.useOpfs !== false,
    jobId,
  });
  await emitJobComplete(jobId, config, { blobUrl, sizeBytes, mime });
}

async function executeSubtitle(jobId, config, state) {
  const { text: raw, finalUrl } = await fetchTextWithUrl(config.url, { signal: state.abort.signal });
  let finalText = raw;

  if (raw.trimStart().startsWith("#EXTM3U")) {
    const parsed = parseHlsManifest(raw, finalUrl);
    const chunks = await runConcurrentPool(
      parsed.segments,
      Math.max(1, Math.min(8, config.concurrency || 4)),
      state,
      async (seg) => fetchWithRetry(seg.url, { signal: state.abort.signal, asText: true })
    );
    finalText = mergeVttSegments(chunks);
  }

  if (config.convertToSrt) {
    finalText = convertSubtitle(finalText, "srt");
  } else if (config.targetSubtitleFormat) {
    finalText = convertSubtitle(finalText, config.targetSubtitleFormat);
  }

  const mime =
    config.convertToSrt || config.targetSubtitleFormat === "srt"
      ? "application/x-subrip"
      : config.targetSubtitleFormat === "ass" || config.targetSubtitleFormat === "ssa"
        ? "text/x-ssa; charset=utf-8"
        : config.targetSubtitleFormat === "txt"
          ? "text/plain; charset=utf-8"
          : "text/vtt";
  const blob = new Blob([finalText], { type: mime });
  const blobUrl = URL.createObjectURL(blob);
  emit(MSG.OFFSCREEN_JOB_COMPLETE, { jobId, blobUrl, sizeBytes: blob.size, mime });
}

async function captureVideoFrameFromBlob(blob, signal) {
  const blobUrl = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = blobUrl;

  const waitEvent = (evName, timeoutMs) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Cancelled", "AbortError"));
        return;
      }
      const onAbort = () => {
        cleanup();
        reject(new DOMException("Cancelled", "AbortError"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Video ${evName} timeout`));
      }, timeoutMs);
      const onDone = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error("Video decode failed"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener(evName, onDone);
        video.removeEventListener("error", onErr);
        signal?.removeEventListener("abort", onAbort);
      };
      video.addEventListener(evName, onDone, { once: true });
      video.addEventListener("error", onErr, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
    });

  try {
    await waitEvent("loadeddata", 7000);
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (!vw || !vh) throw new Error("No video dimensions");
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    if (dur > 0.3) {
      const targetTime = Math.min(0.6, dur * 0.1);
      try {
        video.currentTime = targetTime;
        await waitEvent("seeked", 1800);
      } catch {
        // Fallback cleanly to frame 0
      }
    }
    const targetW = Math.min(240, vw);
    const targetH = Math.max(60, Math.min(240, Math.round((vh / vw) * targetW)));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(video, 0, 0, targetW, targetH);
    const poster = canvas.toDataURL("image/jpeg", 0.76);
    if (!poster || poster.length < 100) throw new Error("Empty thumbnail frame");
    return { ok: true, poster, width: vw, height: vh };
  } finally {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // ignore
    }
    URL.revokeObjectURL(blobUrl);
  }
}

async function executeGenerateThumbnail(config, state) {
  const signal = state.abort.signal;
  const kind = config.kind || "video";

  if (kind === "hls-master" || kind === "hls-media") {
    const getKey = makeKeyFetcher(signal);
    let targetUrl = config.variantUrl || config.url;
    let { text, finalUrl } = await fetchTextWithUrl(targetUrl, { signal, retries: 1 });
    let parsed = parseHlsManifest(text, finalUrl);
    if (parsed.kind === "master") {
      const smallest = [...parsed.variants].sort(
        (a, b) => (a.bandwidth || a.height || 1e12) - (b.bandwidth || b.height || 1e12)
      )[0];
      targetUrl = smallest?.url || finalUrl;
      ({ text, finalUrl } = await fetchTextWithUrl(targetUrl, { signal, retries: 1 }));
      parsed = parseHlsManifest(text, finalUrl);
    }
    if (parsed.isDrm) throw new Error(`DRM protected stream (${parsed.drmSchemes.join(", ")})`);
    const contentSegs = stripHlsAdSegments(parsed.segments);
    const seg = contentSegs[0];
    if (!seg) throw new Error("No segments for thumbnail");

    let initBytes = null;
    const firstMap = seg.map?.uri ? seg.map : contentSegs.find((s) => s.map?.uri)?.map;
    if (firstMap?.uri) {
      initBytes = await fetchWithRetry(firstMap.uri, { signal, byteRange: firstMap.byteRange, retries: 1 });
    }
    let bytes = await fetchWithRetry(seg.url, { signal, byteRange: seg.byteRange, retries: 1 });
    if (seg.key && seg.key.method === "AES-128" && seg.key.uri) {
      const k = await getKey(seg.key.uri);
      bytes = await decryptAes128Segment(bytes, k, seg.key.iv || seg.sequence);
    }
    const outBytes =
      parsed.container === "fmp4"
        ? concatFmp4Segments(initBytes, [bytes])
        : remuxSegmentsToMp4([{ bytes, discontinuity: false }]);
    return await captureVideoFrameFromBlob(new Blob([outBytes], { type: "video/mp4" }), signal);
  }

  if (kind === "dash-mpd") {
    let variant = config.dashVariant || null;
    if (!variant) {
      const { text: xml, finalUrl } = await fetchTextWithUrl(config.url, { signal, retries: 1 });
      const parsed = parseDashManifest(xml, finalUrl);
      if (parsed.isDrm) throw new Error(`DRM protected DASH stream (${parsed.drmSchemes.join(", ")})`);
      variant = [...parsed.videoVariants].sort(
        (a, b) => (a.bandwidth || a.height || 1e12) - (b.bandwidth || b.height || 1e12)
      )[0];
    }
    if (!variant || variant.isDrm) throw new Error("No non-DRM DASH video variant");
    const seg = variant.segments?.[0];
    if (!seg) throw new Error("No DASH segments for thumbnail");
    const initBytes = variant.initUrl
      ? await fetchWithRetry(variant.initUrl, { signal, byteRange: variant.initByteRange, retries: 1 })
      : null;
    const segBytes = await fetchWithRetry(seg.url, { signal, byteRange: seg.byteRange, retries: 1 });
    const outBytes = muxFmp4Tracks({ videoInit: initBytes, videoSegments: [segBytes] });
    return await captureVideoFrameFromBlob(new Blob([outBytes], { type: "video/mp4" }), signal);
  }

  // Direct progressive video (fetch first 1.5 MB; fallback to full fetch for small/non-faststart/416 files)
  const mime = (config.mimeType || "video/mp4").split(";")[0].trim() || "video/mp4";
  const allowFull = !config.sizeBytes || config.sizeBytes <= 8 * 1024 * 1024;
  let partialBytes = null;
  try {
    partialBytes = await fetchWithRetry(config.url, {
      signal,
      byteRange: { start: 0, end: 1572863 },
      retries: 0,
    });
    return await captureVideoFrameFromBlob(new Blob([partialBytes], { type: mime }), signal);
  } catch (err) {
    if (err?.name === "AbortError" || !allowFull) throw err;
    const fullBytes = await fetchWithRetry(config.url, { signal, retries: 1 });
    return await captureVideoFrameFromBlob(new Blob([fullBytes], { type: mime }), signal);
  }
}

async function executeHlsPreview(config, state) {
  const getKey = makeKeyFetcher(state.abort.signal);
  let targetUrl = config.url;
  let { text, finalUrl } = await fetchTextWithUrl(targetUrl, { signal: state.abort.signal });

  if (text.trimStart().startsWith("<?xml") || text.includes("<MPD")) {
    const parsedDash = parseDashManifest(text, finalUrl);
    if (parsedDash.isDrm) throw new Error(`DRM protected DASH stream (${parsedDash.drmSchemes.join(", ")})`);
    const hdOrUnder = parsedDash.videoVariants.filter((v) => v.height > 0 && v.height <= 720);
    const chosenV = hdOrUnder[0] || parsedDash.videoVariants[parsedDash.videoVariants.length - 1] || parsedDash.videoVariants[0];
    if (!chosenV) throw new Error("No video variants available for DASH preview");
    const chosenA = parsedDash.audioTracks[0] || null;
    const vSlice = (chosenV.segments || []).slice(0, 2);
    const aSlice = chosenA ? (chosenA.segments || []).slice(0, 2) : [];
    if (!vSlice.length) throw new Error("No DASH segments available for preview");

    const vInit = chosenV.initUrl
      ? await fetchWithRetry(chosenV.initUrl, { signal: state.abort.signal, byteRange: chosenV.initByteRange })
      : null;
    const vSegs = [];
    for (const seg of vSlice) {
      vSegs.push(await fetchWithRetry(seg.url, { signal: state.abort.signal, byteRange: seg.byteRange }));
    }
    let aInit = null;
    const aSegs = [];
    if (chosenA && aSlice.length) {
      if (chosenA.initUrl) {
        aInit = await fetchWithRetry(chosenA.initUrl, { signal: state.abort.signal, byteRange: chosenA.initByteRange });
      }
      for (const seg of aSlice) {
        aSegs.push(await fetchWithRetry(seg.url, { signal: state.abort.signal, byteRange: seg.byteRange }));
      }
    }
    const outBytes = muxFmp4Tracks({ videoInit: vInit, videoSegments: vSegs, audioInit: aInit, audioSegments: aSegs });
    const blob = new Blob([outBytes], { type: "video/mp4" });
    const blobUrl = URL.createObjectURL(blob);
    const duration = vSlice.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
    return { ok: true, blobUrl, duration };
  }

  let parsed = parseHlsManifest(text, finalUrl);
  if (parsed.kind === "master") {
    const hdOrUnder = parsed.variants.filter((v) => v.height > 0 && v.height <= 720);
    const chosen = hdOrUnder[0] || parsed.variants[parsed.variants.length - 1] || parsed.variants[0];
    targetUrl = chosen?.url || finalUrl;
    ({ text, finalUrl } = await fetchTextWithUrl(targetUrl, { signal: state.abort.signal }));
    parsed = parseHlsManifest(text, finalUrl);
  }
  if (parsed.isDrm) throw new Error(`DRM protected stream (${parsed.drmSchemes.join(", ")})`);
  const slice = stripHlsAdSegments(parsed.segments).slice(0, 2);
  if (!slice.length) throw new Error("No segments available for preview");

  let initBytes = null;
  const firstMap = slice[0].map?.uri ? slice[0].map : slice.find((s) => s.map?.uri)?.map;
  if (firstMap?.uri) {
    initBytes = await fetchWithRetry(firstMap.uri, { signal: state.abort.signal, byteRange: firstMap.byteRange });
  }
  const entries = [];
  for (const seg of slice) {
    let bytes = await fetchWithRetry(seg.url, { signal: state.abort.signal, byteRange: seg.byteRange });
    if (seg.key && seg.key.method === "AES-128" && seg.key.uri) {
      const k = await getKey(seg.key.uri);
      bytes = await decryptAes128Segment(bytes, k, seg.key.iv || seg.sequence);
    }
    entries.push({ bytes, discontinuity: Boolean(seg.discontinuity) });
  }

  const outBytes =
    parsed.container === "fmp4"
      ? concatFmp4Segments(
          initBytes,
          entries.map((e) => e.bytes)
        )
      : remuxSegmentsToMp4(entries);

  const blob = new Blob([outBytes], { type: "video/mp4" });
  const blobUrl = URL.createObjectURL(blob);
  const duration = slice.reduce((acc, s) => acc + (Number(s.duration) || 0), 0);
  return { ok: true, blobUrl, duration };
}

async function cleanupOrphanOpfsFiles() {
  if (!navigator.storage?.getDirectory) return;
  try {
    const activeNames = new Set(blobOpfsHandles.values());
    const root = await navigator.storage.getDirectory();
    for await (const [name] of root.entries()) {
      if (name.startsWith("sf_job_") && !activeNames.has(name)) {
        await root.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // ignore
  }
}

// Keep unused reference lint-clean
void remuxTsToMp4;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === MSG.OFFSCREEN_PING) {
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === MSG.OFFSCREEN_CLEANUP_OPFS) {
    cleanupOrphanOpfsFiles();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === MSG.OFFSCREEN_RELEASE_BLOB) {
    if (msg.blobUrl) {
      try {
        URL.revokeObjectURL(msg.blobUrl);
      } catch {
        // ignore
      }
      cleanupOpfsFile(msg.blobUrl);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === MSG.OFFSCREEN_PAUSE_JOB) {
    const st = activeJobs.get(msg.jobId);
    if (st) st.paused = true;
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === MSG.OFFSCREEN_RESUME_JOB) {
    const st = activeJobs.get(msg.jobId);
    if (st) {
      st.paused = false;
      const waiters = st.pauseWaiters.splice(0);
      waiters.forEach((fn) => fn());
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === MSG.OFFSCREEN_STOP_LIVE) {
    const st = activeJobs.get(msg.jobId);
    if (st) st.stopLive = true;
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === MSG.OFFSCREEN_CANCEL_JOB) {
    const st = activeJobs.get(msg.jobId);
    if (st) {
      st.abort.abort();
      st.paused = false;
      const waiters = st.pauseWaiters.splice(0);
      waiters.forEach((fn) => fn());
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === MSG.OFFSCREEN_START_JOB) {
    const { jobId, config } = msg;
    const state = {
      abort: new AbortController(),
      paused: false,
      pauseWaiters: [],
      stopLive: false,
    };

    if (config.mode === "hls-preview") {
      executeHlsPreview(config, state)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }

    if (config.mode === "generate-thumbnail") {
      executeGenerateThumbnail(config, state)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }

    activeJobs.set(jobId, state);
    sendResponse({ ok: true });

    (async () => {
      try {
        if (config.mode === "hls-vod") await executeHlsVod(jobId, config, state);
        else if (config.mode === "dash-vod") await executeDashVod(jobId, config, state);
        else if (config.mode === "hls-live") await executeHlsLiveDvr(jobId, config, state);
        else if (config.mode === "http-range") await executeHttpRangeJob(jobId, config, state);
        else if (config.mode === "ffmpeg-wasm") await executeFfmpegWasmJob(jobId, config, state);
        else if (config.mode === "pair-merge") await executePairMerge(jobId, config, state);
        else if (config.mode === "mse-mux") await executeMseMux(jobId, config);
        else if (config.mode === "subtitle") await executeSubtitle(jobId, config, state);
        else throw new Error(`Unknown offscreen mode: ${config.mode}`);
      } catch (err) {
        if (err?.name !== "AbortError") {
          emit(MSG.OFFSCREEN_JOB_ERROR, { jobId, error: err?.message || String(err) });
        }
      } finally {
        activeJobs.delete(jobId);
      }
    })();
    return false;
  }

  return false;
});
