import { demuxMpegTs, demuxMpegTsSegments } from "./ts-demuxer.js";

/**
 * Pure-JS faststart ISO-BMFF (.mp4 / .m4a) muxer.
 * Writes ftyp -> moov -> mdat with exact stco/co64 offsets and B-frame ctts support.
 */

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

function u8(val) {
  return new Uint8Array([val & 0xff]);
}

function u16(val) {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, val >>> 0, false);
  return b;
}

function u32(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function i32(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, val | 0, false);
  return b;
}

function u64(val) {
  const b = new Uint8Array(8);
  const dv = new DataView(b.buffer);
  const big = BigInt(Math.max(0, Math.round(Number(val))));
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
  const vf = new Uint8Array([version & 0xff, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
  return box(type, vf, ...payloads);
}

function identityMatrix() {
  return concatBytes([
    u32(0x00010000), u32(0), u32(0),
    u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
  ]);
}

function boxFtyp(audioOnly = false, videoCodec = "avc1") {
  if (audioOnly) {
    return box("ftyp", ascii("M4A "), u32(0), ascii("M4A "), ascii("mp42"), ascii("isom"));
  }
  if (videoCodec === "hvc1") {
    return box("ftyp", ascii("isom"), u32(0x200), ascii("isom"), ascii("iso2"), ascii("hvc1"), ascii("mp41"));
  }
  return box("ftyp", ascii("isom"), u32(0x200), ascii("isom"), ascii("iso2"), ascii("avc1"), ascii("mp41"));
}

function boxMvhd(durationMs, nextTrackId) {
  const timescale = 1000;
  return fullBox(
    "mvhd",
    0,
    0,
    u32(0), // creation_time
    u32(0), // modification_time
    u32(timescale),
    u32(Math.round(durationMs)),
    u32(0x00010000), // rate = 1.0
    u16(0x0100), // volume = 1.0
    new Uint8Array(10), // reserved
    identityMatrix(),
    new Uint8Array(24), // pre_defined
    u32(nextTrackId)
  );
}

function boxAvcC(track) {
  const parts = [
    u8(1), // configurationVersion
    u8(track.profileIdc),
    u8(track.profileCompat),
    u8(track.levelIdc),
    u8(0xff), // 4-byte NALU length size (lengthSizeMinusOne = 3)
    u8(0xe0 | (track.spsList.length & 0x1f)),
  ];
  for (const s of track.spsList) parts.push(u16(s.byteLength), s);
  parts.push(u8(track.ppsList.length & 0xff));
  for (const p of track.ppsList) parts.push(u16(p.byteLength), p);
  return box("avcC", ...parts);
}

/**
 * ISO/IEC 14496-15 HEVCDecoderConfigurationRecord (hvcC) box builder.
 */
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

  const b1 =
    ((info.generalProfileSpace & 0x03) << 6) |
    ((info.generalTierFlag & 0x01) << 5) |
    (info.generalProfileIdc & 0x1f);

  const b21 =
    (((info.maxSubLayersMinus1 + 1) & 0x07) << 3) |
    ((info.temporalIdNested & 0x01) << 2) |
    0x03; // lengthSizeMinusOne = 3 (4-byte length prefix)

  const parts = [
    u8(1), // configurationVersion
    u8(b1),
    info.generalProfileCompatFlags,
    info.generalConstraintFlags,
    u8(info.generalLevelIdc),
    u16(0xf000), // min_spatial_segmentation_idc = 0
    u8(0xfc), // parallelismType = 0
    u8(0xfc | (info.chromaFormatIdc & 0x03)),
    u8(0xf8 | (info.bitDepthLumaMinus8 & 0x07)),
    u8(0xf8 | (info.bitDepthChromaMinus8 & 0x07)),
    u16(0), // avgFrameRate
    u8(b21),
    u8(arrays.length),
  ];

  for (const arr of arrays) {
    // array_completeness=1 (bit 7), reserved=0, NAL_unit_type (bits 0..5)
    parts.push(u8(0x80 | (arr.type & 0x3f)), u16(arr.nals.length));
    for (const nal of arr.nals) {
      parts.push(u16(nal.byteLength), nal);
    }
  }
  return box("hvcC", ...parts);
}

function boxEsds(audioSpecificConfig, objectTypeIndication = 0x40) {
  const hasAsc = Boolean(audioSpecificConfig && audioSpecificConfig.byteLength > 0);
  const decSpecificPart = hasAsc
    ? [u8(0x05), u8(audioSpecificConfig.byteLength), audioSpecificConfig]
    : [];
  const decSpecificLen = hasAsc ? 2 + audioSpecificConfig.byteLength : 0;
  const decConfigLen = 13 + decSpecificLen;
  const esDescLen = 3 + 2 + decConfigLen + 3;

  return fullBox(
    "esds",
    0,
    0,
    u8(0x03), u8(esDescLen), u16(0x0002), u8(0x00),
    u8(0x04), u8(decConfigLen),
    u8(objectTypeIndication), // 0x40 = MPEG-4 AAC, 0x6b = MP3
    u8(0x15), // audio stream
    new Uint8Array(3), // bufferSizeDB
    u32(0), // maxBitrate
    u32(0), // avgBitrate
    ...decSpecificPart,
    u8(0x06), u8(0x01), u8(0x02) // SLConfigDescriptor
  );
}

function buildStszBox(samples) {
  const b = new Uint8Array(20 + samples.length * 4), dv = new DataView(b.buffer);
  dv.setUint32(0, b.byteLength, false);
  dv.setUint32(4, 0x7374737a, false); // "stsz"
  dv.setUint32(16, samples.length, false);
  for (let i = 0; i < samples.length; i++) dv.setUint32(20 + i * 4, samples[i].data.byteLength, false);
  return b;
}

function buildEdts(startOffset90k, totalDur, timescale) {
  if (startOffset90k <= 450) return new Uint8Array(0);
  const emptyMs = Math.round((startOffset90k * 1000) / 90000);
  const mediaMs = Math.round((totalDur * 1000) / timescale);
  return box("edts", fullBox("elst", 0, 0, u32(2), u32(emptyMs), i32(-1), u16(1), u16(0), u32(mediaMs), i32(0), u16(1), u16(0)));
}

function runLengthEncode(values) {
  const runs = [];
  for (const v of values) {
    if (runs.length && runs[runs.length - 1].value === v) {
      runs[runs.length - 1].count++;
    } else {
      runs.push({ count: 1, value: v });
    }
  }
  return runs;
}

function buildVideoTrackBox(videoTrack, trackId, baseDts90k, chunkOffsetPlaceholder, useCo64) {
  const samples = videoTrack.samples;
  const timescale = videoTrack.timescale; // 90000

  // Compute monotonic sample durations and composition time offsets (CTS = PTS - DTS)
  const durations = new Array(samples.length);
  const ctsValues = new Array(samples.length);
  let hasNonZeroCts = false;
  let totalDur = 0;

  for (let i = 0; i < samples.length; i++) {
    let dur;
    if (i + 1 < samples.length) {
      dur = Math.round(samples[i + 1].dts - samples[i].dts);
      if (dur <= 0 || dur > timescale * 2) dur = Math.round(videoTrack.defaultDuration);
    } else {
      dur = Math.round(videoTrack.defaultDuration);
    }
    durations[i] = dur;
    totalDur += dur;

    const cts = Math.round(samples[i].pts - samples[i].dts);
    ctsValues[i] = cts;
    if (cts !== 0) hasNonZeroCts = true;
  }

  // Account for any initial delay relative to global baseDts
  const startOffset90k = Math.max(0, Math.round(samples[0].dts - baseDts90k));
  const movieDurMs = ((startOffset90k + totalDur) * 1000) / timescale;

  // Build stts
  const sttsRuns = runLengthEncode(durations);
  const sttsBody = [u32(sttsRuns.length)];
  for (const r of sttsRuns) sttsBody.push(u32(r.count), u32(r.value));
  const stts = fullBox("stts", 0, 0, ...sttsBody);

  // Build ctts if any sample has non-zero CTS (B-frames)
  let ctts = new Uint8Array(0);
  if (hasNonZeroCts) {
    // Shift so minCts >= 0 for unsigned version 0 compatibility (or use version 1 if negative)
    const minCts = Math.min(...ctsValues);
    const useV1 = minCts < 0;
    const cttsRuns = runLengthEncode(ctsValues);
    const cttsBody = [u32(cttsRuns.length)];
    for (const r of cttsRuns) {
      cttsBody.push(u32(r.count), useV1 ? i32(r.value) : u32(r.value));
    }
    ctts = fullBox("ctts", useV1 ? 1 : 0, 0, ...cttsBody);
  }

  // Build stss (1-based sync sample indices)
  const syncIndices = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].isKey) syncIndices.push(i + 1);
  }
  const stss = syncIndices.length
    ? fullBox("stss", 0, 0, u32(syncIndices.length), ...syncIndices.map((idx) => u32(idx)))
    : new Uint8Array(0);

  // Single contiguous chunk per track -> stsc has 1 entry, stco/co64 has 1 offset
  const stsc = fullBox("stsc", 0, 0, u32(1), u32(1), u32(samples.length), u32(1));
  const stsz = buildStszBox(samples);
  const stcoOrCo64 = useCo64
    ? fullBox("co64", 0, 0, u32(1), u64(chunkOffsetPlaceholder))
    : fullBox("stco", 0, 0, u32(1), u32(chunkOffsetPlaceholder));

  const isHevc = videoTrack.codec === "hvc1";
  const sampleEntry = box(
    isHevc ? "hvc1" : "avc1",
    new Uint8Array(6), // reserved
    u16(1), // data_reference_index
    u16(0), u16(0), new Uint8Array(12), // pre_defined + reserved
    u16(videoTrack.width),
    u16(videoTrack.height),
    u32(0x00480000), // horizresolution 72 dpi
    u32(0x00480000), // vertresolution 72 dpi
    u32(0), // reserved
    u16(1), // frame_count
    new Uint8Array(32), // compressorname
    u16(0x0018), // depth
    u16(0xffff), // pre_defined = -1
    isHevc ? boxHvcC(videoTrack) : boxAvcC(videoTrack)
  );

  const stsd = fullBox("stsd", 0, 0, u32(1), sampleEntry);
  const stbl = box("stbl", stsd, stts, ctts, stss, stsc, stsz, stcoOrCo64);
  const dref = fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1));
  const dinf = box("dinf", dref);
  const vmhd = fullBox("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0));
  const minf = box("minf", vmhd, dinf, stbl);

  const mdhd = fullBox("mdhd", 0, 0, u32(0), u32(0), u32(timescale), u32(totalDur), u16(0x55c4), u16(0));
  const hdlr = fullBox("hdlr", 0, 0, u32(0), ascii("vide"), new Uint8Array(12), ascii("VideoHandler\0"));
  const mdia = box("mdia", mdhd, hdlr, minf);

  const tkhd = fullBox(
    "tkhd",
    0,
    0x000003, // enabled | in_movie
    u32(0), u32(0), u32(trackId), u32(0),
    u32(Math.round(movieDurMs)),
    new Uint8Array(8),
    u16(0), u16(0), u16(0), u16(0),
    identityMatrix(),
    u32(videoTrack.width * 65536),
    u32(videoTrack.height * 65536)
  );

  // Use edit list if video starts after audio
  const edts = buildEdts(startOffset90k, totalDur, timescale);

  return {
    box: box("trak", tkhd, edts, mdia),
    durationMs: movieDurMs,
    trackId,
  };
}

function buildAudioTrackBox(audioTrack, trackId, baseDts90k, chunkOffsetPlaceholder, useCo64) {
  const samples = audioTrack.samples;
  const timescale = audioTrack.sampleRate;
  const sampleDur = audioTrack.samplesPerFrame || 1024;
  const totalDur = samples.length * sampleDur;
  const startOffset90k = Math.max(0, Math.round((samples[0].dts90k ?? baseDts90k) - baseDts90k));
  const movieDurMs = (startOffset90k * 1000) / 90000 + (totalDur * 1000) / timescale;

  const stts = fullBox("stts", 0, 0, u32(1), u32(samples.length), u32(sampleDur));
  const stsc = fullBox("stsc", 0, 0, u32(1), u32(1), u32(samples.length), u32(1));
  const stsz = buildStszBox(samples);
  const stcoOrCo64 = useCo64
    ? fullBox("co64", 0, 0, u32(1), u64(chunkOffsetPlaceholder))
    : fullBox("stco", 0, 0, u32(1), u32(chunkOffsetPlaceholder));

  const oti = audioTrack.objectTypeIndication || (audioTrack.codec === "mp3" ? 0x6b : 0x40);
  const mp4a = box(
    "mp4a",
    new Uint8Array(6),
    u16(1),
    u16(0), u16(0), u32(0),
    u16(audioTrack.channelConfig || 2),
    u16(16),
    u16(0), u16(0),
    u32(timescale * 65536),
    boxEsds(audioTrack.audioSpecificConfig, oti)
  );

  const stsd = fullBox("stsd", 0, 0, u32(1), mp4a);
  const stbl = box("stbl", stsd, stts, stsc, stsz, stcoOrCo64);
  const dref = fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1));
  const dinf = box("dinf", dref);
  const smhd = fullBox("smhd", 0, 0, u16(0), u16(0));
  const minf = box("minf", smhd, dinf, stbl);

  const mdhd = fullBox("mdhd", 0, 0, u32(0), u32(0), u32(timescale), u32(totalDur), u16(0x55c4), u16(0));
  const hdlr = fullBox("hdlr", 0, 0, u32(0), ascii("soun"), new Uint8Array(12), ascii("SoundHandler\0"));
  const mdia = box("mdia", mdhd, hdlr, minf);

  const tkhd = fullBox(
    "tkhd",
    0,
    0x000003,
    u32(0), u32(0), u32(trackId), u32(0),
    u32(Math.round(movieDurMs)),
    new Uint8Array(8),
    u16(0), u16(0), u16(0x0100), u16(0),
    identityMatrix(),
    u32(0), u32(0)
  );

  const edts = buildEdts(startOffset90k, totalDur, timescale);

  return {
    box: box("trak", tkhd, edts, mdia),
    durationMs: movieDurMs,
    trackId,
  };
}

export function muxElementaryTracksToMp4({ videoTrack = null, audioTrack = null, audioOnly = false } = {}) {
  const activeVideo = audioOnly ? null : videoTrack;
  const activeAudio = audioTrack;

  if (!activeVideo && !activeAudio) {
    throw new Error("No supported H.264 video or AAC audio tracks found in stream");
  }

  // Normalize global base DTS to maintain A/V sync
  const dtsCandidates = [];
  if (activeVideo?.samples?.length) dtsCandidates.push(activeVideo.samples[0].dts);
  if (activeAudio?.samples?.length) dtsCandidates.push(activeAudio.samples[0].dts90k ?? 0);
  const baseDts90k = dtsCandidates.length ? Math.min(...dtsCandidates) : 0;

  const sumSamples = (tr) => { let n = 0; if (tr) for (let i = 0; i < tr.samples.length; i++) n += tr.samples[i].data.byteLength; return n; };
  const videoSize = sumSamples(activeVideo);
  const totalMediaSize = videoSize + sumSamples(activeAudio);
  const useCo64 = totalMediaSize > 0x7fffffff;

  const ftyp = boxFtyp(audioOnly || !activeVideo, activeVideo?.codec || "avc1");
  const traks = [];
  let maxDur = 0, nextTrackId = 1;
  if (activeVideo) { const vt = buildVideoTrackBox(activeVideo, nextTrackId++, baseDts90k, 0, useCo64); traks.push(vt.box); maxDur = Math.max(maxDur, vt.durationMs); }
  if (activeAudio) { const at = buildAudioTrackBox(activeAudio, nextTrackId++, baseDts90k, 0, useCo64); traks.push(at.box); maxDur = Math.max(maxDur, at.durationMs); }
  const mvhd = boxMvhd(maxDur, nextTrackId);
  let moovSize = 8 + mvhd.byteLength;
  for (const t of traks) moovSize += t.byteLength;
  const mdatHeaderSize = totalMediaSize + 8 > 0xffffffff ? 16 : 8;
  const mdatDataStart = ftyp.byteLength + moovSize + mdatHeaderSize;
  const patchTail = (t, v) => t.set(useCo64 ? u64(v) : u32(v), t.byteLength - (useCo64 ? 8 : 4));
  if (activeVideo) patchTail(traks[0], mdatDataStart);
  if (activeAudio) patchTail(traks[activeVideo ? 1 : 0], mdatDataStart + videoSize);
  const moov = box("moov", mvhd, ...traks);
  const mdatHeader = mdatHeaderSize === 16 ? concatBytes([u32(1), ascii("mdat"), u64(16 + totalMediaSize)]) : concatBytes([u32(8 + totalMediaSize), ascii("mdat")]);

  const out = new Uint8Array(mdatDataStart + totalMediaSize);
  out.set(ftyp, 0);
  out.set(moov, ftyp.byteLength);
  out.set(mdatHeader, ftyp.byteLength + moov.byteLength);
  let writeOff = mdatDataStart;
  for (const tr of [activeVideo, activeAudio]) {
    if (!tr) continue;
    for (let i = 0; i < tr.samples.length; i++) {
      const d = tr.samples[i].data;
      out.set(d, writeOff);
      writeOff += d.byteLength;
    }
  }
  return out;
}

export function remuxTsToMp4(tsBytes, { audioOnly = false } = {}) {
  const { videoTrack, audioTrack } = demuxMpegTs(tsBytes);
  return muxElementaryTracksToMp4({ videoTrack, audioTrack, audioOnly });
}

/**
 * Remuxes HLS MPEG-TS / raw ADTS .aac segment entries (handling discontinuities
 * and separate audio renditions) into a single faststart MP4 or M4A.
 */
export function remuxSegmentsToMp4(segmentEntries, { audioOnly = false, audioSegmentEntries = null } = {}) {
  const mainDemux = demuxMpegTsSegments(segmentEntries);
  const audioDemux = audioSegmentEntries?.length ? demuxMpegTsSegments(audioSegmentEntries) : null;
  return muxElementaryTracksToMp4({
    videoTrack: mainDemux.videoTrack,
    audioTrack: audioDemux?.audioTrack || mainDemux.audioTrack,
    audioOnly,
  });
}
