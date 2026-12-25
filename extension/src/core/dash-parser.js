import { DRM_SYSTEM_UUIDS } from "./constants.js";
import { parseCodecString, resolutionLabel } from "./media-classifier.js";
import { findChild, findChildren, parseXml } from "./xml-parser.js";

function resolveUrl(rel, baseUrl) {
  if (!rel) return "";
  try {
    return new URL(rel, baseUrl).href;
  } catch {
    return rel;
  }
}

export function parseIsoDuration(iso) {
  if (!iso || typeof iso !== "string") return 0;
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
    iso.trim()
  );
  if (!m) return 0;
  const years = parseFloat(m[1] || "0");
  const months = parseFloat(m[2] || "0");
  const days = parseFloat(m[3] || "0");
  const hours = parseFloat(m[4] || "0");
  const minutes = parseFloat(m[5] || "0");
  const seconds = parseFloat(m[6] || "0");
  return years * 31536000 + months * 2592000 + days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

function formatTemplate(template, vars) {
  if (!template) return "";
  return template.replace(/\$(RepresentationID|Number|Bandwidth|Time)(?:%0(\d+)d)?\$/g, (match, key, pad) => {
    const val = vars[key];
    if (val === undefined || val === null) return match;
    if (pad) {
      return String(Math.floor(Number(val))).padStart(parseInt(pad, 10), "0");
    }
    return String(val);
  }).replace(/\$\$/g, "$");
}

function extractDrmInfo(nodes) {
  const schemes = new Set();
  let isDrm = false;
  for (const node of nodes) {
    if (!node) continue;
    for (const cp of findChildren(node, "ContentProtection")) {
      const schemeId = String(cp.attrs.schemeIdUri || "").toLowerCase();
      if (!schemeId) continue;
      // Generic CENC/MP4 protection header indicates encryption
      if (schemeId.includes("mp4protection")) {
        isDrm = true;
        continue;
      }
      const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(schemeId);
      if (uuidMatch) {
        const uuid = uuidMatch[1].toLowerCase();
        const name = DRM_SYSTEM_UUIDS[uuid];
        if (name) {
          schemes.add(name);
          if (name !== "ClearKey" && name !== "W3C ClearKey") {
            isDrm = true;
          }
        } else {
          schemes.add("DRM");
          isDrm = true;
        }
      } else if (schemeId.includes("drm") || schemeId.includes("widevine") || schemeId.includes("playready")) {
        schemes.add("DRM");
        isDrm = true;
      }
    }
  }
  return { isDrm, drmSchemes: [...schemes] };
}

function resolveBaseUrl(parentBase, node) {
  const baseEl = findChild(node, "BaseURL");
  if (baseEl && baseEl.text) {
    return resolveUrl(baseEl.text, parentBase);
  }
  return parentBase;
}

function parseByteRangeHeader(rangeStr) {
  if (!rangeStr) return null;
  const [s, e] = rangeStr.split("-").map((n) => parseInt(n, 10));
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return { start: s, end: e, length: e - s + 1 };
}

function mergeSegmentTemplates(parentTpl, childTpl) {
  if (!parentTpl && !childTpl) return null;
  if (!parentTpl) return childTpl;
  if (!childTpl) return parentTpl;
  return {
    tag: "SegmentTemplate",
    attrs: { ...parentTpl.attrs, ...childTpl.attrs },
    children: childTpl.children.length ? childTpl.children : parentTpl.children,
    text: "",
  };
}

function buildSegmentsForRep({ rep, repBaseUrl, periodDuration, periodTpl, adaptationTpl }) {
  const repTpl = findChild(rep, "SegmentTemplate");
  const tpl = mergeSegmentTemplates(mergeSegmentTemplates(periodTpl, adaptationTpl), repTpl);
  const segList = findChild(rep, "SegmentList");
  const segBase = findChild(rep, "SegmentBase");

  const repId = rep.attrs.id || "";
  const bandwidth = parseInt(rep.attrs.bandwidth || "0", 10) || 0;
  const varsBase = { RepresentationID: repId, Bandwidth: bandwidth };

  let initUrl = "";
  let initByteRange = null;
  const segments = [];

  if (tpl) {
    const timescale = parseInt(tpl.attrs.timescale || "1", 10) || 1;
    const startNumber = parseInt(tpl.attrs.startNumber || "1", 10);
    const presentationOffset = parseInt(tpl.attrs.presentationTimeOffset || "0", 10) || 0;

    if (tpl.attrs.initialization) {
      initUrl = resolveUrl(formatTemplate(tpl.attrs.initialization, varsBase), repBaseUrl);
    }

    const timeline = findChild(tpl, "SegmentTimeline");
    const mediaTpl = tpl.attrs.media || "";

    if (timeline && mediaTpl) {
      let currentTime = 0;
      let segNum = startNumber;
      const sNodes = findChildren(timeline, "S");
      for (let i = 0; i < sNodes.length; i++) {
        const s = sNodes[i];
        if (s.attrs.t !== undefined) {
          currentTime = Number(s.attrs.t);
        }
        const d = Number(s.attrs.d || 0);
        if (!d) continue;
        let repeat = parseInt(s.attrs.r || "0", 10);
        if (repeat < 0) {
          const nextS = sNodes[i + 1];
          const endTime = nextS && nextS.attrs.t !== undefined
            ? Number(nextS.attrs.t)
            : periodDuration * timescale + presentationOffset;
          repeat = Math.max(0, Math.ceil((endTime - currentTime) / d) - 1);
        }
        for (let k = 0; k <= repeat; k++) {
          const url = resolveUrl(
            formatTemplate(mediaTpl, { ...varsBase, Number: segNum, Time: currentTime }),
            repBaseUrl
          );
          segments.push({
            url,
            duration: d / timescale,
            sequence: segNum,
            time: currentTime,
          });
          currentTime += d;
          segNum++;
        }
      }
    } else if (tpl.attrs.duration && mediaTpl) {
      const dur = Number(tpl.attrs.duration) / timescale;
      const count = periodDuration > 0 && dur > 0 ? Math.ceil(periodDuration / dur) : 0;
      for (let k = 0; k < count; k++) {
        const segNum = startNumber + k;
        const url = resolveUrl(
          formatTemplate(mediaTpl, { ...varsBase, Number: segNum, Time: k * Number(tpl.attrs.duration) }),
          repBaseUrl
        );
        segments.push({
          url,
          duration: dur,
          sequence: segNum,
        });
      }
    }
    return { mode: "SegmentTemplate", initUrl, initByteRange, segments };
  }

  if (segList) {
    const initNode = findChild(segList, "Initialization");
    if (initNode?.attrs.sourceURL) {
      initUrl = resolveUrl(initNode.attrs.sourceURL, repBaseUrl);
      initByteRange = parseByteRangeHeader(initNode.attrs.range);
    }
    const timescale = parseInt(segList.attrs.timescale || "1", 10) || 1;
    const dur = segList.attrs.duration ? Number(segList.attrs.duration) / timescale : 0;
    const urls = findChildren(segList, "SegmentURL");
    urls.forEach((u, idx) => {
      const mediaUrl = u.attrs.media ? resolveUrl(u.attrs.media, repBaseUrl) : repBaseUrl;
      segments.push({
        url: mediaUrl,
        duration: dur,
        sequence: idx + 1,
        byteRange: parseByteRangeHeader(u.attrs.mediaRange),
      });
    });
    return { mode: "SegmentList", initUrl, initByteRange, segments };
  }

  // SegmentBase (single-file representation)
  if (segBase) {
    const initNode = findChild(segBase, "Initialization");
    const initRange = initNode?.attrs.range ? parseByteRangeHeader(initNode.attrs.range) : null;
    if (initRange) {
      return {
        mode: "SegmentBase",
        initUrl: repBaseUrl,
        initByteRange: initRange,
        segments: [
          {
            url: repBaseUrl,
            duration: periodDuration,
            sequence: 1,
            byteRange: { start: initRange.end + 1, end: -1, length: -1 },
          },
        ],
        isSingleFile: true,
      };
    }
  }

  // Fallback direct BaseURL file
  return {
    mode: "BaseURL",
    initUrl: "",
    initByteRange: null,
    segments: [{ url: repBaseUrl, duration: periodDuration, sequence: 1 }],
    isSingleFile: true,
  };
}

export function parseDashManifest(xmlText, baseUrl = "") {
  const mpd = parseXml(xmlText);
  if (!mpd || mpd.tag.toLowerCase() !== "mpd") {
    throw new Error("Invalid DASH manifest: missing <MPD> root element");
  }

  const mpdType = String(mpd.attrs.type || "static").toLowerCase();
  const isLive = mpdType === "dynamic";
  const mpdDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration || "");
  const mpdBaseUrl = resolveBaseUrl(baseUrl, mpd);

  const periods = findChildren(mpd, "Period");
  const videoVariants = [];
  const audioTracks = [];
  const subtitleTracks = [];
  const allDrmSchemes = new Set();
  let anyDrm = false;

  for (const period of periods) {
    const periodDuration = parseIsoDuration(period.attrs.duration || "") || mpdDuration;
    const periodBaseUrl = resolveBaseUrl(mpdBaseUrl, period);
    const periodTpl = findChild(period, "SegmentTemplate");

    for (const adaptation of findChildren(period, "AdaptationSet")) {
      const adaptationBaseUrl = resolveBaseUrl(periodBaseUrl, adaptation);
      const adaptationTpl = findChild(adaptation, "SegmentTemplate");
      const contentType = String(adaptation.attrs.contentType || "").toLowerCase();
      const mimeType = String(adaptation.attrs.mimeType || "").toLowerCase();
      const lang = adaptation.attrs.lang || "";

      for (const rep of findChildren(adaptation, "Representation")) {
        const repBaseUrl = resolveUrl(
          findChild(rep, "BaseURL")?.text || "",
          adaptationBaseUrl
        ) || adaptationBaseUrl;

        const repMime = String(rep.attrs.mimeType || mimeType).toLowerCase();
        const codecs = rep.attrs.codecs || adaptation.attrs.codecs || "";
        const codecInfo = parseCodecString(codecs);
        const width = parseInt(rep.attrs.width || adaptation.attrs.width || "0", 10) || 0;
        const height = parseInt(rep.attrs.height || adaptation.attrs.height || "0", 10) || 0;
        const bandwidth = parseInt(rep.attrs.bandwidth || "0", 10) || 0;
        const frameRateRaw = rep.attrs.frameRate || adaptation.attrs.frameRate || "";
        let frameRate = 0;
        if (frameRateRaw.includes("/")) {
          const [n, d] = frameRateRaw.split("/").map(Number);
          frameRate = d ? n / d : 0;
        } else {
          frameRate = parseFloat(frameRateRaw) || 0;
        }

        const drmInfo = extractDrmInfo([adaptation, rep]);
        if (drmInfo.isDrm) anyDrm = true;
        drmInfo.drmSchemes.forEach((s) => allDrmSchemes.add(s));

        const segInfo = buildSegmentsForRep({
          rep,
          repBaseUrl,
          periodDuration,
          periodTpl,
          adaptationTpl,
        });

        const isVideo = contentType === "video" || repMime.startsWith("video/") || height > 0;
        const isAudio = !isVideo && (contentType === "audio" || repMime.startsWith("audio/"));
        const isSubtitle =
          contentType === "text" ||
          repMime.includes("vtt") ||
          repMime.includes("ttml") ||
          codecs.includes("wvtt") ||
          codecs.includes("stpp");

        if (isSubtitle) {
          subtitleTracks.push({
            id: rep.attrs.id || `sub_${subtitleTracks.length}`,
            language: lang,
            name: lang || "Subtitles",
            mimeType: repMime || "text/vtt",
            url: segInfo.segments[0]?.url || repBaseUrl,
            segments: segInfo.segments,
          });
        } else if (isAudio) {
          audioTracks.push({
            id: rep.attrs.id || `aud_${audioTracks.length}`,
            language: lang,
            name: lang ? `${lang} (${codecInfo.audio || "Audio"})` : codecInfo.audio || "Audio",
            bandwidth,
            codecs,
            codecLabel: codecInfo.audio || codecInfo.label,
            audioSamplingRate: parseInt(rep.attrs.audioSamplingRate || adaptation.attrs.audioSamplingRate || "0", 10) || 0,
            mimeType: repMime || "audio/mp4",
            isDrm: drmInfo.isDrm,
            drmSchemes: drmInfo.drmSchemes,
            ...segInfo,
          });
        } else if (isVideo) {
          videoVariants.push({
            id: rep.attrs.id || `vid_${videoVariants.length}`,
            width,
            height,
            resolution: resolutionLabel(width, height) || `${Math.round(bandwidth / 1000)}k`,
            bandwidth,
            frameRate,
            codecs,
            codecLabel: codecInfo.video || codecInfo.label,
            videoCodec: codecInfo.video,
            mimeType: repMime || "video/mp4",
            isDrm: drmInfo.isDrm,
            drmSchemes: drmInfo.drmSchemes,
            ...segInfo,
          });
        }
      }
    }
  }

  videoVariants.sort((a, b) => {
    if (b.height !== a.height) return b.height - a.height;
    return b.bandwidth - a.bandwidth;
  });
  audioTracks.sort((a, b) => b.bandwidth - a.bandwidth);

  return {
    baseUrl,
    isLive,
    duration: mpdDuration,
    isDrm: anyDrm,
    drmSchemes: [...allDrmSchemes],
    videoVariants,
    audioTracks,
    subtitleTracks,
  };
}
