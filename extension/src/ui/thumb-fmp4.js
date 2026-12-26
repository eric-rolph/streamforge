/**
 * Pure-JS video-only MPEG-TS -> fragmented MP4 (MSE) init/segment emitter
 * and fMP4 MIME codec extractor for StreamForge autoplaying mini-thumbnails.
 * Runs exclusively inside extension UI pages (zero impact on web pages).
 */
import { parseBoxes } from "../core/fmp4-muxer.js";
import { demuxMpegTs } from "../core/ts-demuxer.js";

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

const u8 = (v) => new Uint8Array([v & 0xff]);
function u16(v) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v >>> 0, false);
  return b;
}
function u32(v) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0, false);
  return b;
}
function u64(v) {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  const big = BigInt(Math.max(0, Math.round(Number(v) || 0)));
  dv.setUint32(0, Number((big >> 32n) & 0xffffffffn), false);
  dv.setUint32(4, Number(big & 0xffffffffn), false);
  return b;
}
function ascii(str) {
  const b = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) b[i] = str.charCodeAt(i) & 0x7f;
  return b;
}
function box(type, ...payloads) {
  const body = concatBytes(payloads);
  return concatBytes([u32(8 + body.byteLength), ascii(type), body]);
}
function fullBox(type, version, flags, ...payloads) {
  return box(type, new Uint8Array([version & 0xff, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]), ...payloads);
}
function identityMatrix() {
  return concatBytes([u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000)]);
}
function hex2(n) {
  return (n & 0xff).toString(16).padStart(2, "0");
}

function readAscii(bytes, start, len) {
  let s = "";
  for (let i = 0; i < len && start + i < bytes.byteLength; i++) s += String.fromCharCode(bytes[start + i]);
  return s;
}

function boxAvcC(track) {
  const parts = [
    u8(1), u8(track.profileIdc), u8(track.profileCompat), u8(track.levelIdc),
    u8(0xff), u8(0xe0 | (track.spsList.length & 0x1f)),
  ];
  for (const s of track.spsList) parts.push(u16(s.byteLength), s);
  parts.push(u8(track.ppsList.length & 0xff));
  for (const p of track.ppsList) parts.push(u16(p.byteLength), p);
  return box("avcC", ...parts);
}

function boxHvcC(track) {
  const info = track.hevcInfo || {
    generalProfileSpace: 0,
    generalTierFlag: 0,
    generalProfileIdc: 1,
    generalProfileCompatFlags: new Uint8Array([0x60, 0x00, 0x00, 0x00]),
    generalConstraintFlags: new Uint8Array(6),
    generalLevelIdc: 120,
    chromaFormatIdc: 1,
    bitDepthLumaMinus8: 0,
    bitDepthChromaMinus8: 0,
    maxSubLayersMinus1: 0,
    temporalIdNested: 1,
  };
  const arrays = [];
  if (track.vpsList?.length) arrays.push({ type: 32, nals: track.vpsList });
  if (track.spsList?.length) arrays.push({ type: 33, nals: track.spsList });
  if (track.ppsList?.length) arrays.push({ type: 34, nals: track.ppsList });
  const b1 = ((info.generalProfileSpace & 3) << 6) | ((info.generalTierFlag & 1) << 5) | (info.generalProfileIdc & 0x1f);
  const b21 = (((info.maxSubLayersMinus1 + 1) & 7) << 3) | ((info.temporalIdNested & 1) << 2) | 3;
  const parts = [
    u8(1), u8(b1), info.generalProfileCompatFlags, info.generalConstraintFlags,
    u8(info.generalLevelIdc), u16(0xf000), u8(0xfc),
    u8(0xfc | (info.chromaFormatIdc & 3)),
    u8(0xf8 | (info.bitDepthLumaMinus8 & 7)),
    u8(0xf8 | (info.bitDepthChromaMinus8 & 7)),
    u16(0), u8(b21), u8(arrays.length),
  ];
  for (const arr of arrays) {
    parts.push(u8(0x80 | (arr.type & 0x3f)), u16(arr.nals.length));
    for (const nal of arr.nals) parts.push(u16(nal.byteLength), nal);
  }
  return box("hvcC", ...parts);
}

function buildInitSegment(videoTrack) {
  const isHevc = videoTrack.codec === "hvc1";
  const ftyp = box("ftyp", ascii("isom"), u32(0x200), ascii("isom"), ascii("iso5"), ascii("iso6"), ascii("mp41"));
  const mvhd = fullBox(
    "mvhd", 0, 0, u32(0), u32(0), u32(1000), u32(0),
    u32(0x00010000), u16(0x0100), new Uint8Array(10), identityMatrix(), new Uint8Array(24), u32(2)
  );
  const tkhd = fullBox(
    "tkhd", 0, 3, u32(0), u32(0), u32(1), u32(0), u32(0),
    new Uint8Array(8), u16(0), u16(0), u16(0), u16(0),
    identityMatrix(), u32((videoTrack.width || 320) * 65536), u32((videoTrack.height || 240) * 65536)
  );
  const mdhd = fullBox("mdhd", 0, 0, u32(0), u32(0), u32(90000), u32(0), u16(0x55c4), u16(0));
  const hdlr = fullBox("hdlr", 0, 0, u32(0), ascii("vide"), new Uint8Array(12), ascii("VideoHandler\0"));
  const vmhd = fullBox("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0));
  const dinf = box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1)));
  const entry = box(
    isHevc ? "hvc1" : "avc1",
    new Uint8Array(6), u16(1), u16(0), u16(0), new Uint8Array(12),
    u16(videoTrack.width || 320), u16(videoTrack.height || 240),
    u32(0x00480000), u32(0x00480000), u32(0), u16(1),
    new Uint8Array(32), u16(0x0018), u16(0xffff),
    isHevc ? boxHvcC(videoTrack) : boxAvcC(videoTrack)
  );
  const stsd = fullBox("stsd", 0, 0, u32(1), entry);
  const emptyTbl = (t) => fullBox(t, 0, 0, u32(0));
  const stbl = box("stbl", stsd, emptyTbl("stts"), emptyTbl("stsc"), fullBox("stsz", 0, 0, u32(0), u32(0)), emptyTbl("stco"));
  const minf = box("minf", vmhd, dinf, stbl);
  const mdia = box("mdia", mdhd, hdlr, minf);
  const trak = box("trak", tkhd, mdia);
  const mvex = box("mvex", fullBox("trex", 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0)));
  const moov = box("moov", mvhd, trak, mvex);
  return concatBytes([ftyp, moov]);
}

function buildVideoCodecMime(videoTrack) {
  if (videoTrack.codec === "hvc1") {
    const p = videoTrack.hevcInfo?.generalProfileIdc || 1;
    const l = videoTrack.hevcInfo?.generalLevelIdc || 93;
    return `video/mp4; codecs="hvc1.${p}.6.L${l}.B0"`;
  }
  return `video/mp4; codecs="avc1.${hex2(videoTrack.profileIdc)}${hex2(videoTrack.profileCompat)}${hex2(videoTrack.levelIdc)}"`;
}

/**
 * Inspects an fMP4 init segment and returns a MediaSource-supported MIME string.
 * Detects BOTH `vide` and `soun` tracks so muxed fMP4 HLS segments are accepted.
 */
export function extractFmp4Mime(initBytes, fallbackCodecs = "") {
  const data = initBytes instanceof Uint8Array ? initBytes : new Uint8Array(initBytes);
  let videoCodec = "";
  let audioCodec = "";
  const fbParts = String(fallbackCodecs || "").split(",").map((s) => s.trim()).filter(Boolean);

  try {
    const moov = parseBoxes(data).find((b) => b.type === "moov");
    if (moov) {
      for (const trak of parseBoxes(moov.body).filter((b) => b.type === "trak")) {
        const mdia = parseBoxes(trak.body).find((b) => b.type === "mdia");
        if (!mdia) continue;
        const mBoxes = parseBoxes(mdia.body);
        const hdlr = mBoxes.find((b) => b.type === "hdlr");
        const handler = hdlr && hdlr.body.byteLength >= 12 ? readAscii(hdlr.body, 8, 4) : "";
        const minf = mBoxes.find((b) => b.type === "minf");
        const stbl = minf ? parseBoxes(minf.body).find((b) => b.type === "stbl") : null;
        const stsd = stbl ? parseBoxes(stbl.body).find((b) => b.type === "stsd") : null;
        if (!stsd || stsd.body.byteLength < 16) continue;
        const entryType = readAscii(stsd.body, 12, 4);

        if (handler === "vide") {
          if (entryType === "avc1" || entryType === "avc3") {
            const entry = parseBoxes(stsd.body, 8, stsd.body.byteLength)[0];
            if (entry && entry.body.byteLength >= 86) {
              const avcC = parseBoxes(entry.body, 78, entry.body.byteLength).find((b) => b.type === "avcC");
              if (avcC && avcC.body.byteLength >= 4) {
                videoCodec = `${entryType}.${hex2(avcC.body[1])}${hex2(avcC.body[2])}${hex2(avcC.body[3])}`;
              }
            }
            if (!videoCodec) {
              videoCodec = fbParts.find((c) => /^(avc1|avc3)/i.test(c)) || "avc1.42E01E";
            }
          } else if (entryType === "hvc1" || entryType === "hev1") {
            videoCodec = fbParts.find((c) => /^(hvc1|hev1)/i.test(c)) || "hvc1.1.6.L93.B0";
          } else if (entryType === "vp09") {
            videoCodec = fbParts.find((c) => /^vp09/i.test(c)) || "vp09.00.10.08";
          } else if (entryType === "av01") {
            videoCodec = fbParts.find((c) => /^av01/i.test(c)) || "av01.0.04M.08";
          }
        } else if (handler === "soun") {
          if (entryType === "mp4a") {
            audioCodec = fbParts.find((c) => /^mp4a/i.test(c)) || "mp4a.40.2";
          } else if (entryType === "Opus") {
            audioCodec = "opus";
          }
        }
      }
    }
  } catch {
    // Fallback below
  }

  const candidates = [];
  if (videoCodec && audioCodec) candidates.push(`video/mp4; codecs="${videoCodec}, ${audioCodec}"`);
  if (videoCodec) candidates.push(`video/mp4; codecs="${videoCodec}"`);
  if (fallbackCodecs) candidates.push(`video/mp4; codecs="${fallbackCodecs}"`);
  candidates.push('video/mp4; codecs="avc1.42E01E, mp4a.40.2"');
  candidates.push('video/mp4; codecs="avc1.42E01E"');
  candidates.push('video/mp4; codecs="avc1.64001f"');

  if (typeof MediaSource !== "undefined" && typeof MediaSource.isTypeSupported === "function") {
    for (const c of candidates) {
      if (MediaSource.isTypeSupported(c)) return c;
    }
  }
  return candidates[0];
}

/**
 * Demuxes a single MPEG-TS segment into a video-only fMP4 fragment (+ init on first segment).
 * `state` tracks `{ initEmitted, seqNum, baseDecodeTime90k }` across segments.
 */
export function tsSegmentToFmp4(tsBytes, state = {}) {
  const bytes = tsBytes instanceof Uint8Array ? tsBytes : new Uint8Array(tsBytes);
  const { videoTrack } = demuxMpegTs(bytes);
  if (!videoTrack?.samples?.length) return null;

  const samples = videoTrack.samples;
  const timescale = videoTrack.timescale || 90000;
  const fallbackDur = Math.max(1, Math.round(videoTrack.defaultDuration || 3000));

  let initBytes = null;
  let mime = "";
  if (!state.initEmitted) {
    initBytes = buildInitSegment(videoTrack);
    mime = buildVideoCodecMime(videoTrack);
    if (typeof MediaSource !== "undefined" && !MediaSource.isTypeSupported(mime)) {
      const fb = 'video/mp4; codecs="avc1.42E01E"';
      if (MediaSource.isTypeSupported(fb)) mime = fb;
    }
    state.initEmitted = true;
    state.seqNum = state.seqNum || 1;
    state.baseDecodeTime90k = state.baseDecodeTime90k || 0;
  }

  const baseDts = state.baseDecodeTime90k || 0;
  const trunData = new Uint8Array(12 + samples.length * 16);
  const dv = new DataView(trunData.buffer);
  // trun version 1, flags 0x000f01: data-offset | dur | size | flags | signed cts
  dv.setUint32(0, 0x01000f01, false);
  dv.setUint32(4, samples.length, false);
  // placeholder at byte 8 for data_offset

  let totalDur90k = 0;
  const mdatParts = [];
  let off = 12;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    let dur = i + 1 < samples.length ? Math.round(samples[i + 1].dts - s.dts) : fallbackDur;
    if (dur <= 0 || dur > timescale * 2) dur = fallbackDur;
    const cts = Math.round((s.pts ?? s.dts) - s.dts);
    const flags = s.isKey ? 0x02000000 : 0x01010000;
    dv.setUint32(off, dur >>> 0, false);
    dv.setUint32(off + 4, s.data.byteLength >>> 0, false);
    dv.setUint32(off + 8, flags >>> 0, false);
    dv.setInt32(off + 12, cts | 0, false);
    off += 16;
    totalDur90k += dur;
    mdatParts.push(s.data);
  }

  const mfhd = fullBox("mfhd", 0, 0, u32(state.seqNum));
  const tfhd = fullBox("tfhd", 0, 0x020000, u32(1));
  const tfdt = fullBox("tfdt", 1, 0, u64(baseDts));
  const trun = box("trun", trunData);
  const traf = box("traf", tfhd, tfdt, trun);
  const moof = box("moof", mfhd, traf);

  // Compute exact data_offset inside moof->traf->trun
  const moofSize = moof.byteLength;
  const trunOffsetInMoof = moofSize - trun.byteLength + 8 + 8;
  new DataView(moof.buffer, moof.byteOffset).setInt32(trunOffsetInMoof, moofSize + 8, false);

  const mdat = box("mdat", ...mdatParts);
  state.seqNum = (state.seqNum || 1) + 1;
  state.baseDecodeTime90k = baseDts + totalDur90k;

  return {
    initBytes,
    mime,
    fragmentBytes: concatBytes([moof, mdat]),
    durationSec: totalDur90k / timescale,
  };
}
