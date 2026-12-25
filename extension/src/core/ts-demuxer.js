/**
 * Pure-JS MPEG-TS (188-byte) demuxer for H.264 Annex-B video + ADTS AAC audio.
 * Extracts elementary tracks ready for MP4 faststart muxing.
 */

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;

const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_HEVC = 0x24;
const STREAM_TYPE_AAC_ADTS = 0x0f;
const STREAM_TYPE_MP3_1 = 0x03;
const STREAM_TYPE_MP3_2 = 0x04;

export const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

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

/**
 * Reads a 33-bit MPEG-TS PTS or DTS timestamp (90 kHz clock) without 32-bit overflow.
 */
function parsePtsDts(data, offset) {
  const b0 = data[offset];
  const b1 = data[offset + 1];
  const b2 = data[offset + 2];
  const b3 = data[offset + 3];
  const b4 = data[offset + 4];
  const hi = (b0 >> 1) & 0x07;
  const mid = (b1 << 7) | (b2 >> 1);
  const lo = (b3 << 7) | (b4 >> 1);
  return hi * 1073741824 + mid * 32768 + lo;
}

/**
 * Strips H.264 RBSP emulation prevention bytes (00 00 03 xx -> 00 00 xx).
 */
function removeEmulationPrevention(nal) {
  const out = [];
  let zeros = 0;
  for (let i = 0; i < nal.length; i++) {
    const b = nal[i];
    if (zeros === 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return new Uint8Array(out);
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.bitPos = 0;
  }
  readBits(n) {
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = this.bitPos >> 3;
      const bitIdx = 7 - (this.bitPos & 7);
      const bit = byteIdx < this.bytes.length ? (this.bytes[byteIdx] >> bitIdx) & 1 : 0;
      val = val * 2 + bit;
      this.bitPos++;
    }
    return val;
  }
  skipBits(n) {
    this.bitPos += n;
  }
  readUE() {
    let zeros = 0;
    while (this.bitPos < this.bytes.length * 8 && this.readBits(1) === 0) {
      zeros++;
      if (zeros > 32) return 0;
    }
    if (zeros === 0) return 0;
    return (1 << zeros) - 1 + this.readBits(zeros);
  }
  readSE() {
    const ue = this.readUE();
    return ue & 1 ? (ue + 1) >> 1 : -(ue >> 1);
  }
}

export function parseH264Sps(spsNal) {
  const rbsp = removeEmulationPrevention(spsNal);
  if (rbsp.length < 4) {
    return { width: 1280, height: 720, profileIdc: 0x64, profileCompat: 0x00, levelIdc: 0x1f };
  }
  const br = new BitReader(rbsp);
  br.skipBits(8); // NAL header
  const profileIdc = br.readBits(8);
  const profileCompat = br.readBits(8);
  const levelIdc = br.readBits(8);
  br.readUE(); // seq_parameter_set_id

  let chromaFormatIdc = 1;
  let separateColourPlaneFlag = 0;
  const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
  if (highProfiles.has(profileIdc)) {
    chromaFormatIdc = br.readUE();
    if (chromaFormatIdc === 3) {
      separateColourPlaneFlag = br.readBits(1);
    }
    br.readUE(); // bit_depth_luma_minus8
    br.readUE(); // bit_depth_chroma_minus8
    br.skipBits(1); // qpprime_y_zero_transform_bypass_flag
    const seqScalingMatrixPresent = br.readBits(1);
    if (seqScalingMatrixPresent) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) {
        if (br.readBits(1)) {
          const sizeOfList = i < 6 ? 16 : 64;
          let lastScale = 8;
          let nextScale = 8;
          for (let j = 0; j < sizeOfList; j++) {
            if (nextScale !== 0) {
              const delta = br.readSE();
              nextScale = (lastScale + delta + 256) % 256;
            }
            lastScale = nextScale === 0 ? lastScale : nextScale;
          }
        }
      }
    }
  }

  br.readUE(); // log2_max_frame_num_minus4
  const picOrderCntType = br.readUE();
  if (picOrderCntType === 0) {
    br.readUE(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (picOrderCntType === 1) {
    br.skipBits(1);
    br.readSE();
    br.readSE();
    const numRef = br.readUE();
    for (let i = 0; i < numRef; i++) br.readSE();
  }

  br.readUE(); // max_num_ref_frames
  br.skipBits(1); // gaps_in_frame_num_value_allowed_flag
  const picWidthInMbsMinus1 = br.readUE();
  const picHeightInMapUnitsMinus1 = br.readUE();
  const frameMbsOnlyFlag = br.readBits(1);
  if (!frameMbsOnlyFlag) br.skipBits(1);
  br.skipBits(1); // direct_8x8_inference_flag

  let cropLeft = 0;
  let cropRight = 0;
  let cropTop = 0;
  let cropBottom = 0;
  if (br.readBits(1)) {
    cropLeft = br.readUE();
    cropRight = br.readUE();
    cropTop = br.readUE();
    cropBottom = br.readUE();
  }

  let cropUnitX = 1;
  let cropUnitY = 2 - frameMbsOnlyFlag;
  const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc;
  if (chromaArrayType === 1) {
    cropUnitX = 2;
    cropUnitY = 2 * (2 - frameMbsOnlyFlag);
  } else if (chromaArrayType === 2) {
    cropUnitX = 2;
    cropUnitY = 2 - frameMbsOnlyFlag;
  }

  const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
  const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * cropUnitY;

  return {
    width: width > 0 ? width : 1280,
    height: height > 0 ? height : 720,
    profileIdc,
    profileCompat,
    levelIdc,
  };
}

/**
 * Parses an H.265 / HEVC SPS NAL unit (ISO/IEC 23008-2) for hvcC metadata and dimensions.
 */
export function parseHevcSps(spsNal) {
  const rbsp = removeEmulationPrevention(spsNal);
  if (rbsp.length < 16) {
    return {
      width: 1280,
      height: 720,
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
  }

  const br = new BitReader(rbsp);
  br.skipBits(16); // 2-byte HEVC NAL header
  br.skipBits(4); // sps_video_parameter_set_id
  const maxSubLayersMinus1 = br.readBits(3);
  const temporalIdNested = br.readBits(1);

  // profile_tier_level(1, maxSubLayersMinus1)
  const generalProfileSpace = br.readBits(2);
  const generalTierFlag = br.readBits(1);
  const generalProfileIdc = br.readBits(5);
  const generalProfileCompatFlags = new Uint8Array([
    br.readBits(8),
    br.readBits(8),
    br.readBits(8),
    br.readBits(8),
  ]);
  const generalConstraintFlags = new Uint8Array([
    br.readBits(8),
    br.readBits(8),
    br.readBits(8),
    br.readBits(8),
    br.readBits(8),
    br.readBits(8),
  ]);
  const generalLevelIdc = br.readBits(8);

  const subLayerProfilePresent = [];
  const subLayerLevelPresent = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    subLayerProfilePresent.push(br.readBits(1));
    subLayerLevelPresent.push(br.readBits(1));
  }
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i++) br.skipBits(2);
  }
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (subLayerProfilePresent[i]) br.skipBits(88);
    if (subLayerLevelPresent[i]) br.skipBits(8);
  }

  br.readUE(); // sps_seq_parameter_set_id
  const chromaFormatIdc = br.readUE();
  if (chromaFormatIdc === 3) br.skipBits(1); // separate_colour_plane_flag
  const picWidthInLumaSamples = br.readUE();
  const picHeightInLumaSamples = br.readUE();

  let confLeft = 0;
  let confRight = 0;
  let confTop = 0;
  let confBottom = 0;
  if (br.readBits(1)) {
    confLeft = br.readUE();
    confRight = br.readUE();
    confTop = br.readUE();
    confBottom = br.readUE();
  }

  const bitDepthLumaMinus8 = br.readUE();
  const bitDepthChromaMinus8 = br.readUE();

  const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
  const width = picWidthInLumaSamples - (confLeft + confRight) * subWidthC;
  const height = picHeightInLumaSamples - (confTop + confBottom) * subHeightC;

  return {
    width: width > 0 ? width : 1280,
    height: height > 0 ? height : 720,
    generalProfileSpace,
    generalTierFlag,
    generalProfileIdc,
    generalProfileCompatFlags,
    generalConstraintFlags,
    generalLevelIdc,
    chromaFormatIdc,
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
    maxSubLayersMinus1,
    temporalIdNested,
  };
}

/**
 * Splits an H.264 Annex-B byte buffer into raw NAL units (without start codes).
 */
function splitAnnexBNals(data) {
  const nals = [], len = data.length;
  let nalStart = -1;
  for (let i = 2; i < len; ) {
    const b = data[i];
    if (b === 0) { i++; continue; }
    if (b === 1 && data[i - 1] === 0 && data[i - 2] === 0) {
      if (nalStart >= 0) {
        let e = i - 2;
        while (e > nalStart && data[e - 1] === 0) e--;
        if (e > nalStart) nals.push(data.subarray(nalStart, e));
      }
      nalStart = i + 1;
    }
    i += 3;
  }
  if (nalStart >= 0 && nalStart < len) {
    let e = len;
    while (e > nalStart && data[e - 1] === 0) e--;
    if (e > nalStart) nals.push(data.subarray(nalStart, e));
  }
  return nals;
}

function parsePes(pesBytes) {
  if (pesBytes.length < 9) return null;
  if (pesBytes[0] !== 0 || pesBytes[1] !== 0 || pesBytes[2] !== 1) return null;
  const flags = pesBytes[7];
  const headerLen = pesBytes[8];
  const payloadStart = 9 + headerLen;
  if (payloadStart > pesBytes.length) return null;

  let pts = null;
  let dts = null;
  if ((flags & 0xc0) === 0xc0 && headerLen >= 10) {
    pts = parsePtsDts(pesBytes, 9);
    dts = parsePtsDts(pesBytes, 14);
  } else if ((flags & 0x80) === 0x80 && headerLen >= 5) {
    pts = parsePtsDts(pesBytes, 9);
    dts = pts;
  }

  return { pts, dts, payload: pesBytes.subarray(payloadStart) };
}

function buildAudioSpecificConfig(objectType, sampleRateIndex, channelConfig) {
  const b0 = ((objectType & 0x1f) << 3) | ((sampleRateIndex & 0x0e) >> 1);
  const b1 = ((sampleRateIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3);
  return new Uint8Array([b0, b1]);
}

const MPEG_AUDIO_SR_V1 = [44100, 48000, 32000];
const MPEG_AUDIO_SR_V2 = [22050, 24000, 16000];
const MPEG_AUDIO_SR_V25 = [11025, 12000, 8000];
const MP3_BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MP3_BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

/**
 * Parses leading ID3v2 tags on raw HLS .aac segments and extracts Apple's
 * com.apple.streaming.transportStreamTimestamp 90 kHz PTS if present.
 */
function stripId3v2WithTimestamp(bytes) {
  let off = 0;
  let pts90k = null;
  while (off + 10 <= bytes.length && bytes[off] === 0x49 && bytes[off + 1] === 0x44 && bytes[off + 2] === 0x33) {
    const size =
      ((bytes[off + 6] & 0x7f) << 21) |
      ((bytes[off + 7] & 0x7f) << 14) |
      ((bytes[off + 8] & 0x7f) << 7) |
      (bytes[off + 9] & 0x7f);
    const tagStart = off + 10;
    const tagEnd = Math.min(bytes.length, tagStart + size);

    // Scan PRIV frames for Apple's transportStreamTimestamp
    let p = tagStart;
    while (p + 10 <= tagEnd) {
      const id = String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]);
      if (id === "\0\0\0\0") break;
      const frameSize =
        bytes[off + 3] === 4
          ? ((bytes[p + 4] & 0x7f) << 21) | ((bytes[p + 5] & 0x7f) << 14) | ((bytes[p + 6] & 0x7f) << 7) | (bytes[p + 7] & 0x7f)
          : (bytes[p + 4] << 24) | (bytes[p + 5] << 16) | (bytes[p + 6] << 8) | bytes[p + 7];
      if (frameSize <= 0 || p + 10 + frameSize > tagEnd) break;
      if (id === "PRIV") {
        const body = bytes.subarray(p + 10, p + 10 + frameSize);
        const nulIdx = body.indexOf(0);
        if (nulIdx > 0 && nulIdx + 9 <= body.length) {
          let owner = "";
          for (let k = 0; k < nulIdx; k++) owner += String.fromCharCode(body[k]);
          if (owner === "com.apple.streaming.transportStreamTimestamp") {
            const dv = new DataView(body.buffer, body.byteOffset + nulIdx + 1, 8);
            const hi = dv.getUint32(0, false);
            const lo = dv.getUint32(4, false);
            pts90k = hi * 4294967296 + lo;
          }
        }
      }
      p += 10 + frameSize;
    }
    off = tagEnd;
  }
  return { payload: bytes.subarray(off), pts90k };
}

/**
 * Demuxes a raw ADTS .aac HLS segment (optionally prefixed with ID3v2 timestamp tags).
 */
export function demuxRawAdtsAac(rawBytes, basePts90k = null) {
  const data = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const { payload, pts90k } = stripId3v2WithTimestamp(data);
  const startPts = pts90k ?? basePts90k;
  const audioTrack = buildAacTrack([{ pts: startPts, dts: startPts, payload }], STREAM_TYPE_AAC_ADTS);
  return { videoTrack: null, audioTrack };
}

function isLikelyMpegTs(bytes) {
  if (!bytes || bytes.length < TS_PACKET_SIZE) return false;
  for (let i = 0; i < Math.min(bytes.length - TS_PACKET_SIZE, TS_PACKET_SIZE * 2); i++) {
    if (bytes[i] === TS_SYNC_BYTE && (i + TS_PACKET_SIZE >= bytes.length || bytes[i + TS_PACKET_SIZE] === TS_SYNC_BYTE)) {
      return true;
    }
  }
  return false;
}

function getTrackBounds90k(track) {
  if (!track || !track.samples?.length) return null;
  if (track.type === "video") {
    const first = track.samples[0].dts;
    const last = track.samples[track.samples.length - 1].dts + (track.defaultDuration || 3000);
    return { start: first, end: last };
  }
  const spf = track.samplesPerFrame || 1024;
  const frameDur90k = (spf * 90000) / (track.sampleRate || 48000);
  const first = track.samples[0].dts90k ?? 0;
  const last = (track.samples[track.samples.length - 1].dts90k ?? first) + frameDur90k;
  return { start: first, end: last };
}

function shiftTrackTimestamps(track, delta90k) {
  if (!track || !delta90k) return;
  if (track.type === "video") {
    for (const s of track.samples) {
      s.dts += delta90k;
      s.pts += delta90k;
    }
  } else {
    for (const s of track.samples) {
      s.dts90k += delta90k;
      s.pts90k += delta90k;
    }
  }
}

/**
 * Demuxes a sequence of HLS segments ({ bytes, discontinuity }),
 * handling both MPEG-TS and raw ID3-tagged ADTS .aac, splitting on explicit
 * #EXT-X-DISCONTINUITY or backward PTS/DTS jumps > 1s, and stitching runs with
 * exact shared timeline offsets so A/V stays locked and monotonic.
 */
export function demuxMpegTsSegments(segmentEntries) {
  if (!Array.isArray(segmentEntries) || !segmentEntries.length) {
    return { videoTrack: null, audioTrack: null };
  }

  // Group into continuous runs split by explicit discontinuity flags
  const runs = [];
  let curRun = [];
  for (const entry of segmentEntries) {
    const bytes = entry instanceof Uint8Array ? entry : entry.bytes;
    if (!bytes || !bytes.byteLength) continue;
    const disc = Boolean(!(entry instanceof Uint8Array) && entry.discontinuity);
    if (disc && curRun.length) {
      runs.push(curRun);
      curRun = [];
    }
    curRun.push(bytes);
  }
  if (curRun.length) runs.push(curRun);

  let stitchedVideo = null;
  let stitchedAudio = null;
  let timelineEndVideo90k = 0;
  let timelineEndAudio90k = 0;

  for (let r = 0; r < runs.length; r++) {
    const firstChunk = runs[r][0];
    let runResult;
    if (isLikelyMpegTs(firstChunk)) {
      const merged = concatUint8Arrays(runs[r]);
      runResult = demuxMpegTs(merged);
    } else {
      // Raw ADTS .aac segments (may carry per-segment ID3v2 PTS tags)
      let accAudio = null;
      let cursorPts90k = 0;
      for (const segBytes of runs[r]) {
        const res = demuxRawAdtsAac(segBytes, cursorPts90k);
        if (!res.audioTrack) continue;
        const b = getTrackBounds90k(res.audioTrack);
        if (b && b.end > cursorPts90k) cursorPts90k = b.end;
        if (!accAudio) {
          accAudio = res.audioTrack;
        } else {
          accAudio.samples.push(...res.audioTrack.samples);
        }
      }
      runResult = { videoTrack: null, audioTrack: accAudio };
    }

    const vBounds = getTrackBounds90k(runResult.videoTrack);
    const aBounds = getTrackBounds90k(runResult.audioTrack);
    if (!vBounds && !aBounds) continue;

    // Preserve exact video frame grid across discontinuities (prevents fractional FPS jitter)
    // while keeping audio continuous and locked within A/V tolerance.
    const vOffset90k = r === 0 || !vBounds ? 0 : timelineEndVideo90k - vBounds.start;
    const aOffset90k =
      r === 0 || !aBounds
        ? 0
        : stitchedAudio
          ? timelineEndAudio90k - aBounds.start
          : timelineEndVideo90k - aBounds.start;

    if (runResult.videoTrack) {
      shiftTrackTimestamps(runResult.videoTrack, vOffset90k);
      if (!stitchedVideo) stitchedVideo = runResult.videoTrack;
      else stitchedVideo.samples.push(...runResult.videoTrack.samples);
      timelineEndVideo90k = Math.max(timelineEndVideo90k, vBounds.end + vOffset90k);
    }
    if (runResult.audioTrack) {
      shiftTrackTimestamps(runResult.audioTrack, aOffset90k);
      if (!stitchedAudio) stitchedAudio = runResult.audioTrack;
      else stitchedAudio.samples.push(...runResult.audioTrack.samples);
      timelineEndAudio90k = Math.max(timelineEndAudio90k, aBounds.end + aOffset90k);
    }
  }

  return { videoTrack: stitchedVideo, audioTrack: stitchedAudio };
}

export function demuxMpegTs(tsBytes) {
  const data = tsBytes instanceof Uint8Array ? tsBytes : new Uint8Array(tsBytes);
  const len = data.length;

  let pmtPid = -1;
  let videoPid = -1;
  let videoType = 0;
  let audioPid = -1;
  let audioType = 0;

  let vOut = null;
  let vStart = -1;
  let vOff = 0;
  let aChunks = null;
  const videoPesList = [];
  const audioPesList = [];

  function flushVideo() {
    if (vStart < 0 || vOff <= vStart) return;
    const parsed = parsePes(vOut.subarray(vStart, vOff));
    if (parsed && parsed.payload.length) videoPesList.push(parsed);
    vStart = -1;
  }

  function flushAudio() {
    if (!aChunks || !aChunks.length) return;
    const raw = aChunks.length === 1 ? aChunks[0] : concatUint8Arrays(aChunks);
    aChunks = null;
    const parsed = parsePes(raw);
    if (parsed && parsed.payload.length) audioPesList.push(parsed);
  }

  function parsePsiSection(pid, payload, pusi) {
    let off = 0;
    if (pusi) {
      const pointer = payload[0];
      off = 1 + pointer;
    }
    if (off + 8 >= payload.length) return;
    const tableId = payload[off];

    if (pid === 0x0000 && tableId === 0x00) {
      const sectionLen = ((payload[off + 1] & 0x0f) << 8) | payload[off + 2];
      const end = Math.min(off + 3 + sectionLen - 4, payload.length);
      for (let p = off + 8; p + 3 < end; p += 4) {
        const progNum = (payload[p] << 8) | payload[p + 1];
        const progPid = ((payload[p + 2] & 0x1f) << 8) | payload[p + 3];
        if (progNum !== 0) {
          pmtPid = progPid;
          break;
        }
      }
      return;
    }

    if (pid === pmtPid && tableId === 0x02) {
      const sectionLen = ((payload[off + 1] & 0x0f) << 8) | payload[off + 2];
      const end = Math.min(off + 3 + sectionLen - 4, payload.length);
      const progInfoLen = ((payload[off + 10] & 0x0f) << 8) | payload[off + 11];
      let p = off + 12 + progInfoLen;
      while (p + 4 < end) {
        const streamType = payload[p];
        const esPid = ((payload[p + 1] & 0x1f) << 8) | payload[p + 2];
        const esInfoLen = ((payload[p + 3] & 0x0f) << 8) | payload[p + 4];
        if ((streamType === STREAM_TYPE_H264 || streamType === STREAM_TYPE_HEVC) && videoPid === -1) {
          videoPid = esPid;
          videoType = streamType;
        } else if (
          (streamType === STREAM_TYPE_AAC_ADTS || streamType === STREAM_TYPE_MP3_1 || streamType === STREAM_TYPE_MP3_2) &&
          audioPid === -1
        ) {
          audioPid = esPid;
          audioType = streamType;
        }
        p += 5 + esInfoLen;
      }
    }
  }

  // Find first valid sync byte
  let pos = data.indexOf(TS_SYNC_BYTE);
  if (pos < 0) pos = len;

  while (pos + TS_PACKET_SIZE <= len) {
    if (data[pos] !== TS_SYNC_BYTE) { pos++; continue; }
    const b1 = data[pos + 1];
    const pid = ((b1 & 0x1f) << 8) | data[pos + 2];
    const adaptCtrl = (data[pos + 3] >> 4) & 0x03;
    if (adaptCtrl === 0 || adaptCtrl === 2) { pos += TS_PACKET_SIZE; continue; }
    const payloadOffset = adaptCtrl === 3 ? 5 + data[pos + 4] : 4;
    const pStart = pos + payloadOffset;
    const pEnd = pos + TS_PACKET_SIZE;
    pos = pEnd;
    if (payloadOffset >= TS_PACKET_SIZE) continue;
    const pusi = Boolean(b1 & 0x40);
    if (pid === videoPid) {
      if (pusi) { flushVideo(); if (!vOut) vOut = new Uint8Array(len); vStart = vOff; }
      if (vStart >= 0) { vOut.set(data.subarray(pStart, pEnd), vOff); vOff += pEnd - pStart; }
    } else if (pid === audioPid) {
      const payload = data.subarray(pStart, pEnd);
      if (pusi) { flushAudio(); aChunks = [payload]; }
      else if (aChunks) aChunks.push(payload);
    } else if (pid === 0x0000 || pid === pmtPid) {
      parsePsiSection(pid, data.subarray(pStart, pEnd), pusi);
    }
  }

  // Flush trailing PES packets
  flushVideo();
  flushAudio();

  // Build H.264 or H.265/HEVC video track
  const videoTrack =
    videoType === STREAM_TYPE_HEVC
      ? buildHevcTrack(videoPesList)
      : buildH264Track(videoPesList, videoType);
  // Build AAC or MP3 audio track
  const audioTrack =
    audioType === STREAM_TYPE_MP3_1 || audioType === STREAM_TYPE_MP3_2
      ? buildMp3Track(audioPesList)
      : buildAacTrack(audioPesList, audioType);

  return { videoTrack, audioTrack };
}

function buildMp3Track(pesList) {
  if (!pesList.length) return null;
  const samples = [];
  let sampleRate = 44100;
  let channelConfig = 2;
  let samplesPerFrame = 1152;
  let gotHeader = false;

  for (const pes of pesList) {
    const buf = pes.payload;
    const pesPts = pes.pts ?? pes.dts ?? null;
    let frameIndexInPes = 0;
    let p = 0;

    while (p + 4 <= buf.length) {
      if (buf[p] !== 0xff || (buf[p + 1] & 0xe0) !== 0xe0) {
        p++;
        continue;
      }
      const versionBits = (buf[p + 1] >> 3) & 0x03; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
      const layerBits = (buf[p + 1] >> 1) & 0x03; // 1=Layer III
      const bitrateIdx = (buf[p + 2] >> 4) & 0x0f;
      const srIdx = (buf[p + 2] >> 2) & 0x03;
      const padding = (buf[p + 2] >> 1) & 0x01;
      const channelMode = (buf[p + 3] >> 6) & 0x03;

      if (versionBits === 1 || layerBits !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) {
        p++;
        continue;
      }
      const isV1 = versionBits === 3;
      const srTable = isV1 ? MPEG_AUDIO_SR_V1 : versionBits === 2 ? MPEG_AUDIO_SR_V2 : MPEG_AUDIO_SR_V25;
      const bitrate = (isV1 ? MP3_BITRATES_V1[bitrateIdx] : MP3_BITRATES_V2[bitrateIdx]) * 1000;
      const sr = srTable[srIdx];
      const spf = isV1 ? 1152 : 576;
      const frameLen = Math.floor(((spf / 8) * bitrate) / sr) + padding;

      if (frameLen < 4 || p + frameLen > buf.length) break;
      if (!gotHeader) {
        sampleRate = sr;
        channelConfig = channelMode === 3 ? 1 : 2;
        samplesPerFrame = spf;
        gotHeader = true;
      }

      const rawFrame = buf.subarray(p, p + frameLen);
      const frameDur90k = (samplesPerFrame * 90000) / sampleRate;
      const dts90k = pesPts !== null ? pesPts + frameIndexInPes * frameDur90k : samples.length * frameDur90k;
      samples.push({ data: rawFrame, dts90k, pts90k: dts90k });
      frameIndexInPes++;
      p += frameLen;
    }
  }

  if (!samples.length) return null;
  return {
    type: "audio",
    codec: "mp3",
    objectTypeIndication: 0x6b,
    timescale: sampleRate,
    sampleRate,
    channelConfig,
    samplesPerFrame,
    audioSpecificConfig: null,
    samples,
  };
}

function buildH264Track(pesList, streamType) {
  if (!pesList.length || streamType !== STREAM_TYPE_H264) return null;

  const spsList = [];
  const ppsList = [];
  const seenSps = new Set();
  const seenPps = new Set();
  const samples = [];

  for (const pes of pesList) {
    const nals = splitAnnexBNals(pes.payload);
    const frameNals = [];
    let isKey = false;
    let hasVcl = false;

    for (const nal of nals) {
      if (nal.length === 0) continue;
      const nalType = nal[0] & 0x1f;
      if (nalType === 9) continue; // AUD
      if (nalType === 7) {
        const key = Array.from(nal).join(",");
        if (!seenSps.has(key)) {
          seenSps.add(key);
          spsList.push(nal);
        }
        continue;
      }
      if (nalType === 8) {
        const key = Array.from(nal).join(",");
        if (!seenPps.has(key)) {
          seenPps.add(key);
          ppsList.push(nal);
        }
        continue;
      }
      if (nalType >= 1 && nalType <= 5) hasVcl = true;
      if (nalType === 5) isKey = true;
      frameNals.push(nal);
    }

    if (!hasVcl || !frameNals.length) continue;

    // Convert Annex-B NALs to 4-byte length-prefixed AVCC sample
    let totalSize = 0;
    for (const n of frameNals) totalSize += 4 + n.length;
    const sampleData = new Uint8Array(totalSize);
    const dv = new DataView(sampleData.buffer);
    let off = 0;
    for (const n of frameNals) {
      dv.setUint32(off, n.length, false);
      off += 4;
      sampleData.set(n, off);
      off += n.length;
    }

    const dts = pes.dts ?? pes.pts ?? 0;
    const pts = pes.pts ?? dts;
    samples.push({ data: sampleData, dts, pts, isKey });
  }

  if (!samples.length || !spsList.length || !ppsList.length) return null;

  // Estimate default frame duration from DTS deltas
  const deltas = [];
  for (let i = 1; i < Math.min(samples.length, 60); i++) {
    const d = samples[i].dts - samples[i - 1].dts;
    if (d > 0 && d < 90000) deltas.push(d);
  }
  deltas.sort((a, b) => a - b);
  const defaultDuration = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 3000; // 30fps @ 90kHz

  const spsInfo = parseH264Sps(spsList[0]);

  return {
    type: "video",
    codec: "avc1",
    timescale: 90000,
    width: spsInfo.width,
    height: spsInfo.height,
    profileIdc: spsInfo.profileIdc,
    profileCompat: spsInfo.profileCompat,
    levelIdc: spsInfo.levelIdc,
    spsList,
    ppsList,
    samples,
    defaultDuration,
  };
}

function buildHevcTrack(pesList) {
  if (!pesList.length) return null;

  const vpsList = [];
  const spsList = [];
  const ppsList = [];
  const seenVps = new Set();
  const seenSps = new Set();
  const seenPps = new Set();
  const samples = [];

  for (const pes of pesList) {
    const nals = splitAnnexBNals(pes.payload);
    const frameNals = [];
    let isKey = false;
    let hasVcl = false;

    for (const nal of nals) {
      if (nal.length < 2) continue;
      const nalType = (nal[0] >> 1) & 0x3f;
      if (nalType === 35 || nalType === 38) continue; // AUD, FD
      if (nalType === 32) {
        const key = Array.from(nal).join(",");
        if (!seenVps.has(key)) {
          seenVps.add(key);
          vpsList.push(nal);
        }
        continue;
      }
      if (nalType === 33) {
        const key = Array.from(nal).join(",");
        if (!seenSps.has(key)) {
          seenSps.add(key);
          spsList.push(nal);
        }
        continue;
      }
      if (nalType === 34) {
        const key = Array.from(nal).join(",");
        if (!seenPps.has(key)) {
          seenPps.add(key);
          ppsList.push(nal);
        }
        continue;
      }
      if (nalType <= 31) hasVcl = true;
      if (nalType >= 16 && nalType <= 21) isKey = true; // BLA, IDR, CRA
      frameNals.push(nal);
    }

    if (!hasVcl || !frameNals.length) continue;

    let totalSize = 0;
    for (const n of frameNals) totalSize += 4 + n.length;
    const sampleData = new Uint8Array(totalSize);
    const dv = new DataView(sampleData.buffer);
    let off = 0;
    for (const n of frameNals) {
      dv.setUint32(off, n.length, false);
      off += 4;
      sampleData.set(n, off);
      off += n.length;
    }

    const dts = pes.dts ?? pes.pts ?? 0;
    const pts = pes.pts ?? dts;
    samples.push({ data: sampleData, dts, pts, isKey });
  }

  if (!samples.length || !spsList.length || !ppsList.length) return null;

  const deltas = [];
  for (let i = 1; i < Math.min(samples.length, 60); i++) {
    const d = samples[i].dts - samples[i - 1].dts;
    if (d > 0 && d < 90000) deltas.push(d);
  }
  deltas.sort((a, b) => a - b);
  const defaultDuration = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 3000;

  const spsInfo = parseHevcSps(spsList[0]);

  return {
    type: "video",
    codec: "hvc1",
    timescale: 90000,
    width: spsInfo.width,
    height: spsInfo.height,
    vpsList,
    spsList,
    ppsList,
    hevcInfo: spsInfo,
    samples,
    defaultDuration,
  };
}

function buildAacTrack(pesList, streamType) {
  if (!pesList.length || streamType !== STREAM_TYPE_AAC_ADTS) return null;

  const samples = [];
  let sampleRate = 48000;
  let sampleRateIndex = 3;
  let channelConfig = 2;
  let objectType = 2; // AAC-LC
  let gotConfig = false;

  for (const pes of pesList) {
    const buf = pes.payload;
    const pesPts = pes.pts ?? pes.dts ?? null;
    let frameIndexInPes = 0;
    let p = 0;

    while (p + 7 <= buf.length) {
      if (buf[p] !== 0xff || (buf[p + 1] & 0xf0) !== 0xf0) {
        p++;
        continue;
      }
      const protectionAbsent = buf[p + 1] & 0x01;
      const profile = (buf[p + 2] >> 6) & 0x03;
      const srIdx = (buf[p + 2] >> 2) & 0x0f;
      const chCfg = ((buf[p + 2] & 0x01) << 2) | ((buf[p + 3] >> 6) & 0x03);
      const frameLen = ((buf[p + 3] & 0x03) << 11) | (buf[p + 4] << 3) | ((buf[p + 5] >> 5) & 0x07);
      const headerLen = protectionAbsent ? 7 : 9;

      if (frameLen < headerLen || p + frameLen > buf.length) break;
      if (!gotConfig && srIdx < AAC_SAMPLE_RATES.length) {
        sampleRate = AAC_SAMPLE_RATES[srIdx];
        sampleRateIndex = srIdx;
        channelConfig = chCfg || 2;
        objectType = profile + 1;
        gotConfig = true;
      }

      const rawFrame = buf.subarray(p + headerLen, p + frameLen);
      const frameDur90k = (1024 * 90000) / sampleRate;
      const dts90k = pesPts !== null ? pesPts + frameIndexInPes * frameDur90k : samples.length * frameDur90k;

      samples.push({
        data: rawFrame,
        dts90k,
        pts90k: dts90k,
      });

      frameIndexInPes++;
      p += frameLen;
    }
  }

  if (!samples.length) return null;

  return {
    type: "audio",
    codec: "mp4a",
    objectTypeIndication: 0x40,
    timescale: sampleRate,
    sampleRate,
    channelConfig,
    samplesPerFrame: 1024,
    objectType,
    audioSpecificConfig: buildAudioSpecificConfig(objectType, sampleRateIndex, channelConfig),
    samples,
  };
}
