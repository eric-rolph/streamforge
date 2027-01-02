import {
  AD_DOMAIN_PATTERNS,
  AUDIO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  SEGMENT_EXTENSIONS,
  SUBTITLE_EXTENSIONS,
  VIDEO_EXTENSIONS,
} from "./constants.js";

const NOISE_PATH_PATTERNS = [
  /\/(pixel|beacon|telemetry|metrics|tracker|tracking|analytics|collect|heartbeat|stat)(\/|\?|$)/i,
  /\.gif(\?|$)/i,
  /favicon\.ico/i,
  /\/sprite/i,
  /\/blank\.(mp4|webm|gif)/i,
];

const SEGMENT_PATH_PATTERNS = [
  /\/(seg|segment|chunk|frag|fragment)[-_]?\d+/i,
  /-\d{3,}\.(ts|m4s|mp4|aac|cmfv|cmfa)(\?|$)/i,
  /range=\d+-\d+/i,
  /sq\/\d+/i,
];

export function extractExtension(url) {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    const last = pathname.slice(pathname.lastIndexOf("/") + 1);
    const dot = last.lastIndexOf(".");
    if (dot === -1 || dot === last.length - 1) return "";
    return last.slice(dot + 1);
  } catch {
    const clean = String(url || "").split("?")[0].split("#")[0].toLowerCase();
    const dot = clean.lastIndexOf(".");
    return dot >= 0 ? clean.slice(dot + 1) : "";
  }
}

export function extractHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isAdOrTrackerHost(hostname, customBlacklist = []) {
  const host = String(hostname || "").toLowerCase();
  if (!host) return false;
  for (const pat of AD_DOMAIN_PATTERNS) {
    if (host === pat || host.endsWith("." + pat)) return true;
  }
  for (const raw of customBlacklist) {
    const pat = String(raw || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
    if (!pat) continue;
    if (host === pat || host.endsWith("." + pat)) return true;
  }
  return false;
}

export function parseContentDispositionFilename(headerValue) {
  if (!headerValue) return "";
  const utfMatch = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(headerValue);
  if (utfMatch) {
    try {
      return decodeURIComponent(utfMatch[1].trim().replace(/^["']|["']$/g, ""));
    } catch {
      return utfMatch[1].trim();
    }
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s]+))/i.exec(headerValue);
  return (plainMatch?.[1] || plainMatch?.[2] || plainMatch?.[3] || "").trim();
}

export function stripByteSliceParams(url) {
  try {
    const u = new URL(url);
    const hasStart = u.searchParams.has("bytestart");
    const hasEnd = u.searchParams.has("byteend");
    if (!hasStart && !hasEnd) return { cleanUrl: url, wasByteSliced: false };
    u.searchParams.delete("bytestart");
    u.searchParams.delete("byteend");
    return { cleanUrl: u.href, wasByteSliced: true };
  } catch {
    return { cleanUrl: url, wasByteSliced: false };
  }
}

export function hasMetaCdnSignature(url) {
  try {
    const raw = String(url || "");
    if (/amp%3b/i.test(raw)) return false;
    const u = new URL(raw.replace(/&amp;/gi, "&"));
    if (!/(^|\.)(cdninstagram\.com|fbcdn\.net)$/i.test(u.hostname)) return true;
    return u.searchParams.has("oh") && u.searchParams.has("oe");
  } catch {
    return false;
  }
}

export function formatFriendlyJobError(rawErr) {
  const raw = String(rawErr || "").trim();
  if (!raw) return "";
  if (/HTTP\s*403\b/i.test(raw)) {
    return "Access expired or blocked (403). Reload the page and try again.";
  }
  if (/HTTP\s*404\b/i.test(raw)) {
    return "Media link not found (404). Reload the page to refresh links.";
  }
  if (/HTTP\s*429\b/i.test(raw)) {
    return "Site rate-limited the request (429). Wait a moment and retry.";
  }
  if (/HTTP\s*401\b/i.test(raw)) {
    return "Sign-in required for this stream (401).";
  }
  if (/HTTP\s*5\d\d\b/i.test(raw)) {
    return "Media server error. Try again shortly.";
  }
  if (/Failed to fetch|NetworkError/i.test(raw)) {
    return "Network request failed. Check your connection or reload the page.";
  }
  return raw.length > 140 ? `${raw.slice(0, 137)}...` : raw;
}

export function stripFolderPrefix(pathStr) {
  const s = String(pathStr || "");
  const slash = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return slash >= 0 && slash < s.length - 1 ? s.slice(slash + 1) : s;
}

export function decodeMetaEfgHint(url) {
  const empty = { isAudio: false, resolutionHint: "", assetId: "", qualityScore: 0, codecHint: "" };
  try {
    const cleaned = String(url || "")
      .replace(/&#x0*26;/gi, "&")
      .replace(/&#0*38;/gi, "&")
      .replace(/&amp;/gi, "&");
    const u = new URL(cleaned);
    const qpAssetId = u.searchParams.get("xpv_asset_id") || "";
    const raw = u.searchParams.get("efg");
    if (!raw || raw.length > 2048) {
      return qpAssetId ? { ...empty, assetId: String(qpAssetId) } : empty;
    }
    const norm = raw.replace(/-/g, "+").replace(/_/g, "/");
    const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
    const decoded = atob(padded);
    const json = JSON.parse(decoded);
    const tag = String(json?.vencode_tag || json?.encode_tag || "");
    const bitrate = Number(json?.bitrate) || 0;
    const isAudio = /audio|heaac|aac_vbr/i.test(tag);
    let resolutionHint = "";
    let qualityScore = 0;
    let codecHint = "";
    if (!isAudio && tag) {
      if (/avc|h264|x264/i.test(tag)) codecHint = "H.264";
      else if (/hevc|hvc1|h265/i.test(tag)) codecHint = "HEVC";
      else if (/vp9|vp09/i.test(tag)) codecHint = "VP9";
      else if (/av01|av1/i.test(tag)) codecHint = "AV1";

      const m = /(?:^|[_.-])(2160|1440|1080|720|540|480|360|240)p?(?:$|[_.-])/i.exec(tag);
      const widthTag = /\.(\d{3,4})\./.exec(tag);
      const widthVal = widthTag ? parseInt(widthTag[1], 10) || 0 : 0;
      const baselineMatch = /dash_baseline_(\d+)/i.exec(tag);
      const bitrateBonus = bitrate > 0 ? Math.min(99, Math.round(bitrate / 40000)) : 0;

      if (m) {
        const h = parseInt(m[1], 10) || 0;
        resolutionHint = h === 2160 ? "4K" : `${h}p`;
        qualityScore = h * 100 + (codecHint === "H.264" ? 50 : 0) + bitrateBonus;
      } else if (widthVal >= 1800) {
        resolutionHint = "1080p";
        qualityScore = 108000 + bitrateBonus;
      } else if (widthVal >= 1200) {
        resolutionHint = "720p";
        qualityScore = 72000 + bitrateBonus;
      } else if (widthVal >= 700) {
        resolutionHint = "480p";
        qualityScore = 48000 + bitrateBonus;
      } else if (baselineMatch) {
        const tier = parseInt(baselineMatch[1], 10) || 9;
        qualityScore = Math.max(1000, (10 - Math.min(9, tier)) * 10000) + bitrateBonus;
      } else if (/hd|high/i.test(tag)) {
        qualityScore = 50000 + bitrateBonus;
      } else if (/progressive/i.test(tag)) {
        qualityScore = 30000 + bitrateBonus;
      } else {
        qualityScore = 10000 + bitrateBonus;
      }
    }
    const assetId =
      json?.xpv_asset_id !== undefined && json?.xpv_asset_id !== null
        ? String(json.xpv_asset_id)
        : String(qpAssetId || "");
    return { isAudio, resolutionHint, assetId, qualityScore, codecHint };
  } catch {
    return empty;
  }
}

export function normalizeMediaUrl(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    // Remove transient byte-range or cache-busting params, preserve auth/expiry/signature params
    for (const key of ["_", "cb", "cachebust", "rnd", "bytestart", "byteend"]) {
      u.searchParams.delete(key);
    }
    return u.href;
  } catch {
    return String(url || "").split("#")[0];
  }
}

export function classifyRequest({
  url,
  mimeType = "",
  contentLength = 0,
  contentDisposition = "",
  initiator = "",
  ignoreAdDomains = true,
  blacklistDomains = [],
  minMediaSizeBytes = 65536,
} = {}) {
  const { cleanUrl, wasByteSliced } = stripByteSliceParams(url);
  const efgHint = decodeMetaEfgHint(url);

  const result = {
    kind: "ignore",
    container: "",
    ext: "",
    isSegment: false,
    isNoise: false,
    canonicalKey: normalizeMediaUrl(url),
    filenameHint: "",
    cleanUrl,
    wasByteSliced,
    resolutionHint: efgHint.resolutionHint || "",
    assetId: efgHint.assetId || "",
    qualityScore: efgHint.qualityScore || 0,
    codecHint: efgHint.codecHint || "",
  };

  if (!url || !/^https?:/i.test(url)) {
    result.isNoise = true;
    return result;
  }

  const host = extractHostname(url);
  if (ignoreAdDomains && isAdOrTrackerHost(host, blacklistDomains)) {
    result.isNoise = true;
    return result;
  }
  if (!ignoreAdDomains && blacklistDomains.length && isAdOrTrackerHost(host, blacklistDomains)) {
    result.isNoise = true;
    return result;
  }
  if (initiator && isAdOrTrackerHost(extractHostname(initiator), blacklistDomains)) {
    result.isNoise = true;
    return result;
  }

  const lowerUrl = url.toLowerCase();
  let mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (!mime) {
    if (/mime_type=audio_mp4/i.test(lowerUrl)) mime = "audio/mp4";
    else if (/mime_type=audio_mpeg/i.test(lowerUrl)) mime = "audio/mpeg";
    else if (/mime_type=video_mp4/i.test(lowerUrl) || /\/video\/tos\//i.test(lowerUrl) || /dms\.licdn\.com\/playlist\/vid\//i.test(lowerUrl)) {
      mime = "video/mp4";
    }
  }
  let ext = extractExtension(url);
  const cdName = parseContentDispositionFilename(contentDisposition);
  if (cdName) {
    result.filenameHint = cdName;
    const cdExt = cdName.includes(".") ? cdName.slice(cdName.lastIndexOf(".") + 1).toLowerCase() : "";
    if (cdExt && !ext) ext = cdExt;
  }
  result.ext = ext;

  // Noise URLs (beacons, tiny gifs, favicons)
  if (NOISE_PATH_PATTERNS.some((re) => re.test(lowerUrl))) {
    result.isNoise = true;
    return result;
  }

  // Manifests: HLS (.m3u8)
  if (
    ext === "m3u8" ||
    ext === "m3u" ||
    mime === "application/vnd.apple.mpegurl" ||
    mime === "application/x-mpegurl" ||
    mime === "audio/mpegurl" ||
    mime === "audio/x-mpegurl" ||
    /\(format=m3u8[^)]*\)/i.test(lowerUrl) ||
    /[?&](format|type|output)=(m3u8|hls)(&|$)/i.test(lowerUrl)
  ) {
    result.kind = /master|index|manifest|playlist/.test(lowerUrl) ? "hls-master" : "hls-media";
    result.container = "hls";
    result.ext = "m3u8";
    return result;
  }

  // Manifests: DASH (.mpd)
  if (
    ext === "mpd" ||
    mime === "application/dash+xml" ||
    /\(format=mpd[^)]*\)/i.test(lowerUrl) ||
    /[?&](format|type|output)=(mpd|dash)(&|$)/i.test(lowerUrl)
  ) {
    result.kind = "dash-mpd";
    result.container = "dash";
    result.ext = "mpd";
    return result;
  }

  // Subtitles
  if (
    SUBTITLE_EXTENSIONS.has(ext) ||
    mime === "text/vtt" ||
    mime === "application/x-subrip" ||
    mime === "application/ttml+xml"
  ) {
    result.kind = "subtitle";
    result.container = ext || (mime === "text/vtt" ? "vtt" : "srt");
    result.ext = result.container === "webvtt" ? "vtt" : result.container;
    return result;
  }

  // Explicit media segments (.ts, .m4s, .cmfv, etc.)
  if (
    SEGMENT_EXTENSIONS.has(ext) ||
    mime === "video/mp2t" ||
    mime === "video/iso.segment" ||
    mime === "audio/iso.segment"
  ) {
    result.kind = "segment";
    result.container = ext === "ts" || mime === "video/mp2t" ? "mpegts" : "fmp4";
    result.isSegment = true;
    return result;
  }

  // Check heuristic segment URLs for mp4/webm/aac chunks
  const looksLikeSegment = SEGMENT_PATH_PATTERNS.some((re) => re.test(lowerUrl));

  // Video
  if (mime.startsWith("video/") || VIDEO_EXTENSIONS.has(ext)) {
    if (efgHint.isAudio) {
      result.kind = "audio";
      result.container = "m4a";
      result.ext = "m4a";
      return result;
    }
    const resolvedExt = (VIDEO_EXTENSIONS.has(ext) ? ext : mimeToExt(mime)) || "mp4";
    if (!wasByteSliced && looksLikeSegment && contentLength > 0 && contentLength < 8 * 1024 * 1024) {
      result.kind = "segment";
      result.container = resolvedExt;
      result.isSegment = true;
      return result;
    }
    if (!wasByteSliced && contentLength > 0 && contentLength < minMediaSizeBytes) {
      result.isNoise = true;
      return result;
    }
    result.kind = "video";
    result.container = resolvedExt;
    result.ext = resolvedExt;
    return result;
  }

  // Audio
  if (mime.startsWith("audio/") || AUDIO_EXTENSIONS.has(ext)) {
    const resolvedExt = (AUDIO_EXTENSIONS.has(ext) ? ext : mimeToExt(mime)) || "m4a";
    if (!wasByteSliced && looksLikeSegment && contentLength > 0 && contentLength < 4 * 1024 * 1024) {
      result.kind = "segment";
      result.container = resolvedExt;
      result.isSegment = true;
      return result;
    }
    if (!wasByteSliced && contentLength > 0 && contentLength < Math.min(minMediaSizeBytes, 32768)) {
      result.isNoise = true;
      return result;
    }
    result.kind = "audio";
    result.container = resolvedExt;
    result.ext = resolvedExt;
    return result;
  }

  // Images (kept only if explicitly requested for gallery)
  if (mime.startsWith("image/") || IMAGE_EXTENSIONS.has(ext)) {
    result.kind = "image";
    result.container = ext || mimeToExt(mime) || "jpg";
    result.ext = result.container;
    return result;
  }

  return result;
}

function mimeToExt(mime) {
  const map = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/x-matroska": "mkv",
    "video/quicktime": "mov",
    "video/x-flv": "flv",
    "video/x-msvideo": "avi",
    "video/ogg": "ogv",
    "video/3gpp": "3gp",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/flac": "flac",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/webm": "weba",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/avif": "avif",
    "image/gif": "gif",
    "image/svg+xml": "svg",
  };
  return map[mime] || "";
}

export function parseCodecString(codecStr) {
  if (!codecStr) return { video: "", audio: "", label: "" };
  const parts = String(codecStr)
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  let video = "";
  let audio = "";

  for (const p of parts) {
    if (p.startsWith("avc1") || p.startsWith("avc3") || p === "h264") video = "H.264";
    else if (p.startsWith("hev1") || p.startsWith("hvc1") || p === "hevc" || p === "h265") video = "HEVC";
    else if (p.startsWith("av01") || p === "av1") video = "AV1";
    else if (p.startsWith("vp09") || p.startsWith("vp9")) video = "VP9";
    else if (p.startsWith("vp08") || p.startsWith("vp8")) video = "VP8";
    else if (p.startsWith("mp4a.40.2") || p.startsWith("mp4a.40.5") || p.startsWith("mp4a.40.29") || p === "aac")
      audio = "AAC";
    else if (p.startsWith("mp4a.40.34") || p === "mp3") audio = "MP3";
    else if (p.startsWith("opus")) audio = "Opus";
    else if (p.startsWith("vorbis")) audio = "Vorbis";
    else if (p.startsWith("flac")) audio = "FLAC";
    else if (p.startsWith("ac-3") || p.startsWith("ac3")) audio = "AC-3";
    else if (p.startsWith("ec-3") || p.startsWith("eac3")) audio = "E-AC-3";
  }

  const label = [video, audio].filter(Boolean).join(" / ");
  return { video, audio, label };
}

export function resolutionLabel(width, height) {
  const h = Number(height) || 0;
  const w = Number(width) || 0;
  if (w > 0 && h > 0) {
    const shortSide = Math.min(w, h);
    const longSide = Math.max(w, h);
    if (shortSide >= 2000 || longSide >= 3600) return "4K";
    if (shortSide >= 1350 || longSide >= 2400) return "1440p";
    if (shortSide >= 1000 || longSide >= 1800) return "1080p";
    if (shortSide >= 680 || longSide >= 1200) return "720p";
    if (shortSide >= 460) return "480p";
    if (shortSide >= 320) return "360p";
    if (shortSide >= 220) return "240p";
    return `${shortSide}p`;
  }
  const dim = h || (w ? Math.round((w * 9) / 16) : 0);
  if (dim >= 2000 || w >= 3600) return "4K";
  if (dim >= 1350 || w >= 2400) return "1440p";
  if (dim >= 1000 || w >= 1800) return "1080p";
  if (dim >= 680 || w >= 1200) return "720p";
  if (dim >= 460) return "480p";
  if (dim >= 320) return "360p";
  if (dim >= 220) return "240p";
  if (dim > 0) return `${dim}p`;
  return "";
}

export function formatBytes(bytes) {
  const b = Number(bytes);
  if (!Number.isFinite(b) || b <= 0) return "";
  if (b < 1024) return `${Math.round(b)} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(b < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return "";
  const total = Math.round(s);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

export function formatBitrate(bps) {
  const n = Number(bps);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(n / 1000)} kbps`;
}

export function estimateSizeFromBitrate(bps, durationSeconds) {
  const b = Number(bps);
  const d = Number(durationSeconds);
  if (!Number.isFinite(b) || !Number.isFinite(d) || b <= 0 || d <= 0) return 0;
  return Math.round((b * d) / 8);
}

/**
 * Parses "HH:MM:SS.ms", "MM:SS", "SS.ms", or raw seconds string into a number.
 * Returns null if empty or invalid.
 */
export function parseTimecodeToSeconds(str) {
  if (str === null || str === undefined) return null;
  const clean = String(str).trim();
  if (!clean) return null;
  if (/^\d+(?:\.\d+)?$/.test(clean)) {
    const val = parseFloat(clean);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parts = clean.split(":").map((p) => Number(p.trim()));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/**
 * Parses a pasted direct URL OR a Chrome DevTools copied `curl` command
 * (POSIX single-quoted, double-quoted, or PowerShell/cmd caret-escaped).
 */
export function parsePastedInput(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;

  // Direct URL
  if (/^https?:\/\/\S+$/i.test(text)) {
    return { url: text, headers: {}, filenameHint: "" };
  }

  // Collapse line continuations (`\` in POSIX, `^` in cmd, `` ` `` in PowerShell)
  const normalized = text
    .replace(/\\\r?\n/g, " ")
    .replace(/\^\r?\n/g, " ")
    .replace(/`\r?\n/g, " ")
    .replace(/\r?\n/g, " ");

  if (!/^\s*curl(?:\.exe)?\s+/i.test(normalized)) {
    // Fallback: extract first URL found inside pasted text
    const firstUrl = /(https?:\/\/[^\s"'`<>]+)/i.exec(normalized);
    if (!firstUrl) return null;
    return { url: firstUrl[1], headers: {}, filenameHint: "" };
  }

  // Tokenize quoted arguments cleanly
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(normalized)) !== null) {
    if (m[1] !== undefined) tokens.push(m[1].replace(/\\(["\\$`])/g, "$1").replace(/\^([&|<>^"%])/g, "$1"));
    else if (m[2] !== undefined) tokens.push(m[2]);
    else tokens.push(m[3].replace(/\^([&|<>^"%])/g, "$1"));
  }

  let url = "";
  const headers = {};
  let filenameHint = "";

  const applyHeader = (line) => {
    const colon = String(line || "").indexOf(":");
    if (colon <= 0) return;
    const k = line.slice(0, colon).trim().toLowerCase();
    const v = line.slice(colon + 1).trim();
    if (k === "referer" || k === "referrer") headers.referer = v;
    else if (k === "origin") headers.origin = v;
    else if (k === "user-agent") headers.userAgent = v;
  };

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if ((tok === "-H" || tok === "--header") && i + 1 < tokens.length) {
      applyHeader(tokens[++i]);
    } else if ((tok === "-e" || tok === "--referer") && i + 1 < tokens.length) {
      headers.referer = tokens[++i];
    } else if ((tok === "-A" || tok === "--user-agent") && i + 1 < tokens.length) {
      headers.userAgent = tokens[++i];
    } else if ((tok === "-o" || tok === "--output") && i + 1 < tokens.length) {
      filenameHint = tokens[++i];
    } else if (tok === "--url" && i + 1 < tokens.length) {
      url = tokens[++i];
    } else if (/^https?:\/\//i.test(tok) && !url) {
      url = tok;
    }
  }

  if (!url) return null;
  return { url, headers, filenameHint };
}

/**
 * Detects video-only + audio-only sibling pairs on the same tab/host
 * (e.g., Reddit v.redd.it DASH_1080.mp4 + DASH_AUDIO_128.mp4, CMAF_* + CMAF_AUDIO_*).
 * Returns Map<videoItemId, audioItem>.
 */
export function detectAudioVideoSiblings(items) {
  const pairings = new Map();
  if (!Array.isArray(items) || items.length < 2) return pairings;

  const isVideoCandidate = (it) =>
    !it.isRawSegment &&
    !it.isDrm &&
    it.kind === "video" &&
    !/audio/i.test(it.url || "");

  const isAudioCandidate = (it) => {
    if (it.isRawSegment || it.isDrm) return false;
    if (it.kind === "audio") return true;
    // Reddit & similar CDNs serve video/mp4 audio-only tracks named DASH_AUDIO_*.mp4 / CMAF_AUDIO_*.mp4
    return /(?:^|[_/-])audio(?:[_/-]|\.|\?|$)/i.test(it.url || "");
  };

  const getDirPrefix = (urlStr) => {
    try {
      const u = new URL(urlStr);
      const path = u.pathname;
      const lastSlash = path.lastIndexOf("/");
      return `${u.origin}${lastSlash >= 0 ? path.slice(0, lastSlash + 1) : "/"}`;
    } catch {
      return "";
    }
  };

  const audios = items.filter(isAudioCandidate);
  if (!audios.length) return pairings;

  for (const vid of items) {
    if (!isVideoCandidate(vid)) continue;
    const vidDir = getDirPrefix(vid.url);
    if (!vidDir) continue;

    // 1. Exact directory match (e.g. v.redd.it/<id>/DASH_720.mp4 + DASH_AUDIO_128.mp4)
    const sameDirAudios = audios
      .filter((a) => a.id !== vid.id && getDirPrefix(a.url) === vidDir)
      .sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));

    if (sameDirAudios.length) {
      pairings.set(vid.id, sameDirAudios[0]);
      continue;
    }

    // 1.5. Meta xpv_asset_id match OR same fbcdn.net/cdninstagram.com host within 12s on same tab
    if (vid.assetId) {
      const assetMatch = audios.find((a) => a.id !== vid.id && a.assetId && a.assetId === vid.assetId);
      if (assetMatch) {
        pairings.set(vid.id, assetMatch);
        continue;
      }
    }
    try {
      const vHost = new URL(vid.url).hostname.toLowerCase();
      if (vHost.endsWith("fbcdn.net") || vHost.endsWith("cdninstagram.com")) {
        const metaMatch = audios.find((a) => {
          if (a.id === vid.id || a.tabId !== vid.tabId) return false;
          try {
            const aHost = new URL(a.url).hostname.toLowerCase();
            if (aHost !== vHost) return false;
            const dt = Math.abs((a.createdAt || 0) - (vid.createdAt || 0));
            return dt <= 12000;
          } catch {
            return false;
          }
        });
        if (metaMatch) {
          pairings.set(vid.id, metaMatch);
          continue;
        }
      }
    } catch {
      // ignore
    }

    // 2. Fallback: same origin + same tab when video URL hints muted/video-only
    if (/(?:^|[_/-])(videoonly|video|v\d+)(?:[_/-]|\.|\?|$)/i.test(vid.url || "")) {
      try {
        const origin = new URL(vid.url).origin;
        const match = audios.find((a) => a.id !== vid.id && a.tabId === vid.tabId && new URL(a.url).origin === origin);
        if (match) pairings.set(vid.id, match);
      } catch {
        // ignore
      }
    }
  }

  return pairings;
}
