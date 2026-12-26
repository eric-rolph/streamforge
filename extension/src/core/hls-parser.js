import { parseCodecString, resolutionLabel } from "./media-classifier.js";

function parseAttrList(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[2];
  }
  return attrs;
}

function resolveUrl(rel, baseUrl) {
  if (!rel) return "";
  try {
    return new URL(rel, baseUrl).href;
  } catch {
    return rel;
  }
}

function parseByteRange(spec, prevEnd = 0) {
  if (!spec) return null;
  const parts = spec.split("@");
  const length = parseInt(parts[0], 10);
  const start = parts.length > 1 ? parseInt(parts[1], 10) : prevEnd;
  if (!Number.isFinite(length) || !Number.isFinite(start)) return null;
  return { start, end: start + length - 1, length };
}

function isDrmKeyMethod(keyInfo) {
  if (!keyInfo) return false;
  const method = String(keyInfo.method || "").toUpperCase();
  if (method === "SAMPLE-AES" || method === "SAMPLE-AES-CTR" || method === "SAMPLE-AES-CENC") {
    return true;
  }
  const fmt = String(keyInfo.keyFormat || "").toLowerCase();
  if (fmt.includes("widevine") || fmt.includes("playready") || fmt.includes("streamingkeydelivery") || fmt.includes("edef8ba9")) {
    return true;
  }
  if (String(keyInfo.uri || "").startsWith("skd://")) {
    return true;
  }
  return false;
}

function detectDrmScheme(keyInfo) {
  const fmt = String(keyInfo.keyFormat || "").toLowerCase();
  const uri = String(keyInfo.uri || "").toLowerCase();
  if (fmt.includes("streamingkeydelivery") || uri.startsWith("skd://")) return "FairPlay";
  if (fmt.includes("edef8ba9") || fmt.includes("widevine")) return "Widevine";
  if (fmt.includes("9a04f079") || fmt.includes("playready")) return "PlayReady";
  if (String(keyInfo.method || "").toUpperCase().startsWith("SAMPLE-AES")) return "SAMPLE-AES DRM";
  return "DRM";
}

export function parseHlsManifest(text, baseUrl = "") {
  const raw = String(text || "").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  if (!lines.some((l) => l.startsWith("#EXTM3U") || l.startsWith("#EXTINF") || l.startsWith("#EXT-X-STREAM-INF"))) {
    throw new Error("Invalid HLS playlist: missing #EXTM3U header");
  }

  const isMaster = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF:"));
  return isMaster ? parseMasterPlaylist(lines, baseUrl) : parseMediaPlaylist(lines, baseUrl);
}

function parseMasterPlaylist(lines, baseUrl) {
  const variants = [];
  const audioTracks = [];
  const subtitleTracks = [];
  const iFramePlaylists = [];
  const drmSchemes = new Set();
  let isDrm = false;
  let independentSegments = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line === "#EXT-X-INDEPENDENT-SEGMENTS") {
      independentSegments = true;
      continue;
    }

    if (line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-I-FRAME-STREAM-INF:".length));
      if (attrs.URI) {
        let width = 0;
        let height = 0;
        if (attrs.RESOLUTION) {
          const [w, h] = attrs.RESOLUTION.split("x").map((n) => parseInt(n, 10));
          width = Number.isFinite(w) ? w : 0;
          height = Number.isFinite(h) ? h : 0;
        }
        iFramePlaylists.push({
          url: resolveUrl(attrs.URI, baseUrl),
          bandwidth: parseInt(attrs.BANDWIDTH || "0", 10) || 0,
          width,
          height,
          codecs: attrs.CODECS || "",
        });
      }
      continue;
    }

    if (line.startsWith("#EXT-X-SESSION-KEY:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-SESSION-KEY:".length));
      const keyInfo = {
        method: attrs.METHOD || "NONE",
        uri: attrs.URI || "",
        keyFormat: attrs.KEYFORMAT || "",
      };
      if (isDrmKeyMethod(keyInfo)) {
        isDrm = true;
        drmSchemes.add(detectDrmScheme(keyInfo));
      }
      continue;
    }

    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-MEDIA:".length));
      const type = String(attrs.TYPE || "").toUpperCase();
      const track = {
        type,
        groupId: attrs["GROUP-ID"] || "",
        name: attrs.NAME || attrs.LANGUAGE || type,
        language: attrs.LANGUAGE || "",
        isDefault: attrs.DEFAULT === "YES",
        autoSelect: attrs.AUTOSELECT === "YES",
        channels: attrs.CHANNELS || "",
        url: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : "",
      };
      if (type === "AUDIO" && track.url) {
        audioTracks.push(track);
      } else if (type === "SUBTITLES" && track.url) {
        subtitleTracks.push(track);
      }
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-STREAM-INF:".length));
      // Find next non-comment URI line
      let uri = "";
      while (i + 1 < lines.length) {
        const next = lines[++i];
        if (!next.startsWith("#")) {
          uri = next;
          break;
        }
      }
      if (!uri) continue;

      let width = 0;
      let height = 0;
      if (attrs.RESOLUTION) {
        const [w, h] = attrs.RESOLUTION.split("x").map((n) => parseInt(n, 10));
        width = Number.isFinite(w) ? w : 0;
        height = Number.isFinite(h) ? h : 0;
      }
      const bandwidth = parseInt(attrs.BANDWIDTH || "0", 10) || 0;
      const averageBandwidth = parseInt(attrs["AVERAGE-BANDWIDTH"] || "0", 10) || bandwidth;
      const frameRate = parseFloat(attrs["FRAME-RATE"] || "0") || 0;
      const codecs = attrs.CODECS || "";
      const codecInfo = parseCodecString(codecs);

      variants.push({
        id: `v_${variants.length}_${height || bandwidth}`,
        url: resolveUrl(uri, baseUrl),
        bandwidth,
        averageBandwidth,
        width,
        height,
        resolution: resolutionLabel(width, height) || (bandwidth ? `${Math.round(bandwidth / 1000)}k` : "Auto"),
        frameRate,
        codecs,
        codecLabel: codecInfo.label,
        videoCodec: codecInfo.video,
        audioCodec: codecInfo.audio,
        audioGroupId: attrs.AUDIO || "",
        subtitleGroupId: attrs.SUBTITLES || "",
      });
    }
  }

  // Sort highest resolution, then highest bandwidth
  variants.sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height;
    return b.bandwidth - a.bandwidth;
  });

  // Deduplicate identical URLs keeping richer metadata
  const seen = new Set();
  const uniqueVariants = [];
  for (const v of variants) {
    if (seen.has(v.url)) continue;
    seen.add(v.url);
    uniqueVariants.push(v);
  }

  const isAudioOnly =
    (uniqueVariants.length > 0 &&
      uniqueVariants.every((v) => !v.height && !v.videoCodec && Boolean(v.audioCodec))) ||
    (uniqueVariants.length === 0 && audioTracks.length > 0);

  return {
    kind: "master",
    baseUrl,
    variants: uniqueVariants,
    audioTracks,
    subtitleTracks,
    iFramePlaylists,
    independentSegments,
    isAudioOnly,
    isDrm,
    drmSchemes: [...drmSchemes],
    isLive: false,
    totalDuration: 0,
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  const segments = [];
  const drmSchemes = new Set();
  let targetDuration = 0;
  let mediaSequence = 0;
  let currentSequence = 0;
  let playlistType = "";
  let hasEndList = false;
  let isDrm = false;
  let currentKey = null;
  let currentMap = null;
  let pendingDuration = 0;
  let pendingByteRange = null;
  let pendingDiscontinuity = false;
  let prevSegRangeEnd = 0;
  let prevMapRangeEnd = 0;
  let totalDuration = 0;
  let detectedFmp4 = false;
  let isLowLatency = false;
  let startTimeOffset = null;
  let inAdBreak = false;
  const distinctMaps = new Set();

  for (const line of lines) {
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      targetDuration = parseFloat(line.slice("#EXT-X-TARGETDURATION:".length)) || 0;
      continue;
    }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSequence = parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10) || 0;
      currentSequence = mediaSequence;
      continue;
    }
    if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
      playlistType = line.slice("#EXT-X-PLAYLIST-TYPE:".length).trim().toUpperCase();
      continue;
    }
    if (line === "#EXT-X-ENDLIST") {
      hasEndList = true;
      continue;
    }
    if (line === "#EXT-X-DISCONTINUITY") {
      pendingDiscontinuity = true;
      continue;
    }
    if (line === "#EXT-X-CUE-OUT" || line.startsWith("#EXT-X-CUE-OUT:") || line.startsWith("#EXT-X-CUE-OUT-CONT:")) {
      inAdBreak = true;
      continue;
    }
    if (line === "#EXT-X-CUE-IN") {
      inAdBreak = false;
      continue;
    }
    if (line.startsWith("#EXT-X-DATERANGE:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-DATERANGE:".length));
      if (attrs["SCTE35-OUT"] || String(attrs.CLASS || "").toLowerCase().includes("interstitial")) {
        inAdBreak = true;
      } else if (attrs["SCTE35-IN"]) {
        inAdBreak = false;
      }
      continue;
    }
    if (line.startsWith("#EXT-X-PART:")) {
      isLowLatency = true;
      continue;
    }
    if (line.startsWith("#EXT-X-START:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-START:".length));
      const off = parseFloat(attrs["TIME-OFFSET"]);
      if (Number.isFinite(off)) startTimeOffset = off;
      continue;
    }
    if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-KEY:".length));
      const method = String(attrs.METHOD || "NONE").toUpperCase();
      if (method === "NONE") {
        currentKey = null;
      } else {
        currentKey = {
          method,
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : "",
          iv: attrs.IV || null,
          keyFormat: attrs.KEYFORMAT || "",
        };
        if (isDrmKeyMethod(currentKey)) {
          isDrm = true;
          drmSchemes.add(detectDrmScheme(currentKey));
        }
      }
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-MAP:".length));
      const byteRange = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, prevMapRangeEnd) : null;
      if (byteRange) prevMapRangeEnd = byteRange.end + 1;
      currentMap = {
        uri: resolveUrl(attrs.URI || "", baseUrl),
        byteRange,
      };
      detectedFmp4 = true;
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const val = line.slice("#EXTINF:".length).split(",")[0];
      pendingDuration = parseFloat(val) || 0;
      continue;
    }
    if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingByteRange = parseByteRange(line.slice("#EXT-X-BYTERANGE:".length), prevSegRangeEnd);
      if (pendingByteRange) prevSegRangeEnd = pendingByteRange.end + 1;
      continue;
    }
    if (line.startsWith("#")) {
      continue;
    }

    // Segment URI line
    const url = resolveUrl(line, baseUrl);
    if (!detectedFmp4 && /\.(m4s|mp4|m4f|cmfv|cmfa)(\?|$)/i.test(url)) {
      detectedFmp4 = true;
    }
    if (currentMap?.uri) {
      distinctMaps.add(`${currentMap.uri}|${currentMap.byteRange?.start ?? ""}|${currentMap.byteRange?.end ?? ""}`);
    }
    segments.push({
      url,
      duration: pendingDuration,
      sequence: currentSequence++,
      byteRange: pendingByteRange,
      discontinuity: pendingDiscontinuity,
      isAd: inAdBreak,
      key: currentKey ? { ...currentKey } : null,
      map: currentMap ? { ...currentMap } : null,
    });
    totalDuration += pendingDuration;
    pendingDuration = 0;
    pendingByteRange = null;
    pendingDiscontinuity = false;
  }

  const isLive = !hasEndList && playlistType !== "VOD";
  const hasAdBreaks = segments.some((s) => s.isAd);
  const isAudioOnly =
    segments.length > 0 && segments.every((s) => /\.(aac|m4a|mp3|opus|ogg|flac)(\?|$)/i.test(s.url));

  return {
    kind: "media",
    baseUrl,
    segments,
    targetDuration,
    mediaSequence,
    playlistType,
    hasEndList,
    isLive,
    isLowLatency,
    startTimeOffset,
    totalDuration,
    container: detectedFmp4 ? "fmp4" : "mpegts",
    isEncrypted: segments.some((s) => s.key && s.key.method === "AES-128"),
    isDrm,
    drmSchemes: [...drmSchemes],
    hasAdBreaks,
    distinctMapCount: distinctMaps.size,
    isAudioOnly,
  };
}
