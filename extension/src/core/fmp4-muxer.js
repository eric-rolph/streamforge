/**
 * Pure-JS ISO-BMFF fragmented MP4 (fMP4 / CMAF) merger and dual-track muxer.
 * Handles HLS fMP4 and DASH separate video + audio streams cleanly without FFmpeg.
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

function readAscii(bytes, start, len) {
  let s = "";
  for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[start + i]);
  return s;
}

function ascii(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
  return out;
}

function u32(val) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, val >>> 0, false);
  return b;
}

function readU64(dv, offset) {
  const hi = dv.getUint32(offset, false);
  const lo = dv.getUint32(offset + 4, false);
  return hi * 4294967296 + lo;
}

/**
 * Iterates ISO-BMFF boxes within [start, end) handling 32-bit, 64-bit largesize, and size=0 EOF.
 */
export function parseBoxes(bytes, start = 0, end = bytes.byteLength) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const boxes = [];
  let off = start;

  while (off + 8 <= end) {
    let size = dv.getUint32(off, false);
    const type = readAscii(data, off + 4, 4);
    let headerSize = 8;

    if (size === 1) {
      if (off + 16 > end) break;
      size = readU64(dv, off + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - off;
    }

    if (size < headerSize || off + size > end) break;

    boxes.push({
      type,
      offset: off,
      size,
      headerSize,
      dataStart: off + headerSize,
      end: off + size,
      raw: data.subarray(off, off + size),
      body: data.subarray(off + headerSize, off + size),
    });
    off += size;
  }
  return boxes;
}

function findBox(boxes, type) {
  return boxes.find((b) => b.type === type) || null;
}

function makeBox(type, ...payloads) {
  const body = concatBytes(payloads);
  return concatBytes([u32(8 + body.byteLength), ascii(type), body]);
}

function extractTimescale(trakBytes) {
  const trakChildren = parseBoxes(trakBytes, 8, trakBytes.byteLength);
  const mdia = findBox(trakChildren, "mdia");
  if (!mdia) return 90000;
  const mdiaChildren = parseBoxes(mdia.body);
  const mdhd = findBox(mdiaChildren, "mdhd");
  if (!mdhd || mdhd.body.byteLength < 16) return 90000;
  const dv = new DataView(mdhd.body.buffer, mdhd.body.byteOffset, mdhd.body.byteLength);
  const version = dv.getUint8(0);
  if (version === 1 && mdhd.body.byteLength >= 24) {
    return dv.getUint32(20, false) || 90000;
  }
  return dv.getUint32(12, false) || 90000;
}

function patchTrakId(trakBytes, newTrackId) {
  const copy = new Uint8Array(trakBytes);
  const children = parseBoxes(copy, 8, copy.byteLength);
  const tkhd = findBox(children, "tkhd");
  if (tkhd) {
    const dv = new DataView(copy.buffer, copy.byteOffset + tkhd.dataStart, tkhd.body.byteLength);
    const version = dv.getUint8(0);
    // tkhd: version(1) + flags(3) + creation/mod time(8 or 16) + track_ID(4)
    const idOffset = version === 1 ? 20 : 12;
    if (idOffset + 4 <= tkhd.body.byteLength) {
      dv.setUint32(idOffset, newTrackId >>> 0, false);
    }
  }
  return copy;
}

function patchTrexId(trexBytes, newTrackId) {
  const copy = new Uint8Array(trexBytes);
  if (copy.byteLength >= 16) {
    const dv = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
    // box header(8) + version(1) + flags(3) + track_ID(4)
    dv.setUint32(12, newTrackId >>> 0, false);
  }
  return copy;
}

function patchMvhdNextTrackId(mvhdBytes, nextTrackId) {
  const copy = new Uint8Array(mvhdBytes);
  const dv = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  // box header(8) + body
  const version = dv.getUint8(8);
  // last 4 bytes of mvhd are next_track_ID
  if (copy.byteLength >= (version === 1 ? 120 : 108)) {
    dv.setUint32(copy.byteLength - 4, nextTrackId >>> 0, false);
  }
  return copy;
}

/**
 * Slices a manifest segment list to only those segments overlapping [startSec, endSec].
 * Enables pure-JS zero-reencode clip trimming for HLS and DASH streams.
 */
export function trimSegmentList(segments, startSec = null, endSec = null) {
  if (!Array.isArray(segments) || !segments.length) return [];
  const hasStart = typeof startSec === "number" && Number.isFinite(startSec) && startSec > 0;
  const hasEnd = typeof endSec === "number" && Number.isFinite(endSec) && endSec > 0;
  if (!hasStart && !hasEnd) return segments;

  const sTarget = hasStart ? startSec : 0;
  const eTarget = hasEnd ? endSec : Infinity;
  let cursor = 0;
  const out = [];

  for (const seg of segments) {
    const dur = Number(seg.duration) || 0;
    const segStart = cursor;
    const segEnd = cursor + dur;
    cursor = segEnd;
    if (dur === 0 || (segEnd > sTarget + 0.001 && segStart < eTarget - 0.001)) {
      out.push(seg);
    }
  }
  return out.length ? out : [segments[0]];
}

function writeU64(dv, offset, value) {
  const big = BigInt(Math.max(0, Math.round(Number(value) || 0)));
  dv.setUint32(offset, Number((big >> 32n) & 0xffffffffn), false);
  dv.setUint32(offset + 4, Number(big & 0xffffffffn), false);
}

/**
 * Extracts basic track metadata (timescale, width, height, codec tag) from an fMP4 init segment.
 */
export function extractFmp4Metadata(initBytes) {
  const data = initBytes instanceof Uint8Array ? initBytes : new Uint8Array(initBytes);
  const top = parseBoxes(data);
  const moov = findBox(top, "moov");
  if (!moov) return null;
  const trak = findBox(parseBoxes(moov.body), "trak");
  if (!trak) return null;
  const timescale = extractTimescale(trak.raw);
  const trakBoxes = parseBoxes(trak.body);
  const tkhd = findBox(trakBoxes, "tkhd");
  let width = 0;
  let height = 0;
  if (tkhd && tkhd.body.byteLength >= 84) {
    const dv = new DataView(tkhd.body.buffer, tkhd.body.byteOffset, tkhd.body.byteLength);
    const ver = dv.getUint8(0);
    const wOff = ver === 1 ? 88 : 76;
    if (wOff + 8 <= tkhd.body.byteLength) {
      width = Math.round(dv.getUint32(wOff, false) / 65536);
      height = Math.round(dv.getUint32(wOff + 4, false) / 65536);
    }
  }
  const mdia = findBox(trakBoxes, "mdia");
  let handlerType = "";
  let codecTag = "";
  if (mdia) {
    const mdiaBoxes = parseBoxes(mdia.body);
    const hdlr = findBox(mdiaBoxes, "hdlr");
    if (hdlr && hdlr.body.byteLength >= 12) {
      handlerType = readAscii(hdlr.body, 8, 4);
    }
    const minf = findBox(mdiaBoxes, "minf");
    const stbl = minf ? findBox(parseBoxes(minf.body), "stbl") : null;
    const stsd = stbl ? findBox(parseBoxes(stbl.body), "stsd") : null;
    if (stsd && stsd.body.byteLength >= 16) {
      codecTag = readAscii(stsd.body, 12, 4);
    }
  }
  return { timescale, width, height, handlerType, codecTag };
}

function patchMoofAndGetDecodeTime(moofBytes, newTrackId, timescale, rebaseTicks = 0) {
  let copy = new Uint8Array(moofBytes);
  let baseDecodeTime = 0;

  // First pass: check if any traf/tfhd has base-data-offset-present (0x000001).
  // If so, strip that 8-byte field, set default-base-is-moof (0x020000), and shift trun data_offset by -8.
  const moofChildren = parseBoxes(copy, 8, copy.byteLength);
  let shrunkAny = false;
  const rebuiltMoofChildren = [];

  for (const ch of moofChildren) {
    if (ch.type !== "traf") {
      rebuiltMoofChildren.push(ch.raw);
      continue;
    }
    const trafChildren = parseBoxes(copy, ch.dataStart, ch.end);
    let strippedOffsetInTraf = false;
    let modifiedTraf = false;
    const rebuiltTrafChildren = [];

    for (const tch of trafChildren) {
      if (tch.type === "tfhd" && tch.body.byteLength >= 8) {
        const body = new Uint8Array(tch.body);
        const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
        const flags = (body[1] << 16) | (body[2] << 8) | body[3];
        dv.setUint32(4, newTrackId >>> 0, false);

        if ((flags & 0x000001) !== 0 && body.byteLength >= 16) {
          // Strip 8-byte base_data_offset (bytes 8..16) and enable default-base-is-moof (0x020000)
          const nextFlags = (flags & ~0x000001) | 0x020000;
          const newBody = new Uint8Array(body.byteLength - 8);
          newBody.set(body.subarray(0, 8), 0);
          newBody[1] = (nextFlags >> 16) & 0xff;
          newBody[2] = (nextFlags >> 8) & 0xff;
          newBody[3] = nextFlags & 0xff;
          newBody.set(body.subarray(16), 8);
          rebuiltTrafChildren.push(makeBox("tfhd", newBody));
          strippedOffsetInTraf = true;
          modifiedTraf = true;
          shrunkAny = true;
        } else {
          rebuiltTrafChildren.push(makeBox("tfhd", body));
        }
        continue;
      }

      if (tch.type === "tfdt" && tch.body.byteLength >= 8) {
        const body = new Uint8Array(tch.body);
        const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
        const version = dv.getUint8(0);
        if (version === 1 && body.byteLength >= 12) {
          baseDecodeTime = readU64(dv, 4);
          if (rebaseTicks > 0) writeU64(dv, 4, Math.max(0, baseDecodeTime - rebaseTicks));
        } else {
          baseDecodeTime = dv.getUint32(4, false);
          if (rebaseTicks > 0) dv.setUint32(4, Math.max(0, Math.round(baseDecodeTime - rebaseTicks)) >>> 0, false);
        }
        if (rebaseTicks > 0) {
          rebuiltTrafChildren.push(makeBox("tfdt", body));
          modifiedTraf = true;
          shrunkAny = true;
        } else {
          rebuiltTrafChildren.push(tch.raw);
        }
        continue;
      }

      if (tch.type === "trun" && strippedOffsetInTraf && tch.body.byteLength >= 12) {
        const body = new Uint8Array(tch.body);
        const flags = (body[1] << 16) | (body[2] << 8) | body[3];
        if ((flags & 0x000001) !== 0) {
          const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
          const dataOff = dv.getInt32(8, false);
          dv.setInt32(8, dataOff - 8, false);
        }
        rebuiltTrafChildren.push(makeBox("trun", body));
        continue;
      }

      rebuiltTrafChildren.push(tch.raw);
    }

    rebuiltMoofChildren.push(modifiedTraf ? makeBox("traf", ...rebuiltTrafChildren) : ch.raw);
  }

  if (shrunkAny) {
    copy = makeBox("moof", ...rebuiltMoofChildren);
  } else {
    // Fast in-place patch when no tfhd base_data_offset stripping was needed
    for (const ch of moofChildren) {
      if (ch.type !== "traf") continue;
      for (const tch of parseBoxes(copy, ch.dataStart, ch.end)) {
        if (tch.type === "tfhd" && tch.body.byteLength >= 8) {
          new DataView(copy.buffer, copy.byteOffset + tch.dataStart, tch.body.byteLength).setUint32(
            4,
            newTrackId >>> 0,
            false
          );
        }
      }
    }
  }

  return {
    moof: copy,
    timeSeconds: timescale > 0 ? baseDecodeTime / timescale : 0,
  };
}

function extractFragmentsFromSegments(segments, newTrackId, timescale, rebaseOffsetSec = 0) {
  const fragments = [];
  const rebaseTicks = rebaseOffsetSec > 0 ? Math.round(rebaseOffsetSec * timescale) : 0;
  for (const seg of segments) {
    const data = seg instanceof Uint8Array ? seg : new Uint8Array(seg);
    const boxes = parseBoxes(data);
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (b.type === "styp" || b.type === "sidx" || b.type === "free" || b.type === "skip") {
        continue;
      }
      if (b.type === "moof") {
        const { moof, timeSeconds } = patchMoofAndGetDecodeTime(b.raw, newTrackId, timescale, rebaseTicks);
        // Pair with the following mdat box
        let mdat = null;
        if (i + 1 < boxes.length && boxes[i + 1].type === "mdat") {
          mdat = boxes[i + 1].raw;
          i++;
        }
        fragments.push({
          timeSeconds: Math.max(0, timeSeconds - rebaseOffsetSec),
          rawTimeSeconds: timeSeconds,
          data: mdat ? concatBytes([moof, mdat]) : moof,
        });
      }
    }
  }
  return fragments;
}

function parseInitSegment(initBytes) {
  const data = initBytes instanceof Uint8Array ? initBytes : new Uint8Array(initBytes);
  const topBoxes = parseBoxes(data);
  const ftyp = findBox(topBoxes, "ftyp");
  const moov = findBox(topBoxes, "moov");
  if (!moov) {
    throw new Error("Invalid fMP4 init segment: missing moov box");
  }
  const moovChildren = parseBoxes(moov.body);
  const mvhd = findBox(moovChildren, "mvhd");
  const trak = findBox(moovChildren, "trak");
  const mvex = findBox(moovChildren, "mvex");
  let trex = null;
  let mehd = null;
  if (mvex) {
    const mvexChildren = parseBoxes(mvex.body);
    trex = findBox(mvexChildren, "trex");
    mehd = findBox(mvexChildren, "mehd");
  }
  if (!mvhd || !trak) {
    throw new Error("Invalid fMP4 init segment: missing mvhd or trak");
  }
  return {
    ftyp: ftyp ? ftyp.raw : null,
    mvhd: mvhd.raw,
    trak: trak.raw,
    trex: trex ? trex.raw : null,
    mehd: mehd ? mehd.raw : null,
    timescale: extractTimescale(trak.raw),
  };
}

/**
 * Concatenates a single-track fMP4 init segment and its media segments,
 * stripping redundant styp/sidx boxes for clean playback and seeking.
 */
export function concatFmp4Segments(initBytes, segmentBytesList) {
  const parts = [];
  if (initBytes && initBytes.byteLength > 0) {
    const initData = initBytes instanceof Uint8Array ? initBytes : new Uint8Array(initBytes);
    const boxes = parseBoxes(initData);
    for (const b of boxes) {
      if (b.type === "sidx" || b.type === "styp") continue;
      parts.push(b.raw);
    }
  }
  for (const seg of segmentBytesList) {
    const data = seg instanceof Uint8Array ? seg : new Uint8Array(seg);
    const boxes = parseBoxes(data);
    for (const b of boxes) {
      if (b.type === "styp" || b.type === "sidx" || b.type === "ftyp" || b.type === "moov") continue;
      parts.push(b.raw);
    }
  }
  return concatBytes(parts);
}

/**
 * Muxes separate fMP4/DASH video and audio tracks into a single interleaved MP4 file.
 */
export function muxFmp4Tracks({
  videoInit = null,
  videoSegments = [],
  audioInit = null,
  audioSegments = [],
  rebaseToZero = true,
} = {}) {
  const hasVideo = Boolean(videoInit && videoSegments.length);
  const hasAudio = Boolean(audioInit && audioSegments.length);

  if (!hasVideo && !hasAudio) {
    throw new Error("No video or audio fMP4 segments provided");
  }
  if (hasVideo && !hasAudio) {
    return concatFmp4Segments(videoInit, videoSegments);
  }
  if (!hasVideo && hasAudio) {
    return concatFmp4Segments(audioInit, audioSegments);
  }

  const vInit = parseInitSegment(videoInit);
  const aInit = parseInitSegment(audioInit);

  const ftyp = makeBox("ftyp", ascii("isom"), u32(0x200), ascii("isom"), ascii("iso5"), ascii("iso6"), ascii("mp41"));
  const mvhd = patchMvhdNextTrackId(vInit.mvhd, 3);
  const vTrak = patchTrakId(vInit.trak, 1);
  const aTrak = patchTrakId(aInit.trak, 2);

  const mvexChildren = [];
  if (vInit.mehd) mvexChildren.push(vInit.mehd);
  if (vInit.trex) mvexChildren.push(patchTrexId(vInit.trex, 1));
  if (aInit.trex) mvexChildren.push(patchTrexId(aInit.trex, 2));
  const mvex = makeBox("mvex", ...mvexChildren);

  const moov = makeBox("moov", mvhd, vTrak, aTrak, mvex);

  // Measure earliest fragment decode time so trimmed DASH/fMP4 clips rebase cleanly to t=0.0s
  let rebaseSec = 0;
  if (rebaseToZero) {
    const vPeek = extractFragmentsFromSegments(videoSegments.slice(0, 1), 1, vInit.timescale, 0);
    const aPeek = extractFragmentsFromSegments(audioSegments.slice(0, 1), 2, aInit.timescale, 0);
    const firstT = Math.min(
      vPeek[0]?.rawTimeSeconds ?? Infinity,
      aPeek[0]?.rawTimeSeconds ?? Infinity
    );
    if (Number.isFinite(firstT) && firstT > 0.25) {
      rebaseSec = firstT;
    }
  }

  const vFrags = extractFragmentsFromSegments(videoSegments, 1, vInit.timescale, rebaseSec);
  const aFrags = extractFragmentsFromSegments(audioSegments, 2, aInit.timescale, rebaseSec);

  // Interleave video and audio fragments chronologically
  const merged = [];
  let vi = 0;
  let ai = 0;
  while (vi < vFrags.length || ai < aFrags.length) {
    if (vi < vFrags.length && (ai >= aFrags.length || vFrags[vi].timeSeconds <= aFrags[ai].timeSeconds)) {
      merged.push(vFrags[vi++].data);
    } else {
      merged.push(aFrags[ai++].data);
    }
  }

  return concatBytes([ftyp, moov, ...merged]);
}
