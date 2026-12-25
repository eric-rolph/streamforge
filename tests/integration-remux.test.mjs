import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { decryptAes128Segment, sequenceToIv } from "../extension/src/core/aes-decrypt.js";
import { parseDashManifest } from "../extension/src/core/dash-parser.js";
import { concatFmp4Segments, extractFmp4Metadata, muxFmp4Tracks, trimSegmentList } from "../extension/src/core/fmp4-muxer.js";
import { parseHlsManifest } from "../extension/src/core/hls-parser.js";
import { remuxSegmentsToMp4, remuxTsToMp4 } from "../extension/src/core/mp4-muxer.js";
import { downloadHttpRange } from "../extension/src/core/range-downloader.js";

function runFfmpeg(args, cwd = undefined) {
  const res = spawnSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], {
    encoding: "utf8",
    cwd,
  });
  assert.equal(res.status, 0, `ffmpeg failed: ${res.stderr}`);
}

function probeFile(filePath) {
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { encoding: "utf8" }
  );
  assert.equal(res.status, 0, `ffprobe failed on ${filePath}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function verifyDecodesCleanly(filePath) {
  const res = spawnSync("ffmpeg", ["-v", "error", "-i", filePath, "-f", "null", "-"], { encoding: "utf8" });
  assert.equal(res.status, 0, `Decode error in ${filePath}: ${res.stderr}`);
  assert.equal((res.stderr || "").trim(), "", `Unexpected decoder warnings in ${filePath}: ${res.stderr}`);
}

let tempDir;

before(() => {
  tempDir = mkdtempSync(join(tmpdir(), "streamforge-remux-"));
});

after(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("Real FFmpeg round-trip remux verification", () => {
  it("remuxes HLS MPEG-TS (H.264 with B-frames + AAC) to faststart MP4 and audio-only M4A", () => {
    const hlsDir = join(tempDir, "hls-ts");
    const srcMp4 = join(tempDir, "src-bframes.mp4");
    runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=duration=4:size=320x240:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-profile:v", "high", "-bf", "2", "-g", "30", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000", "-ac", "2",
      srcMp4,
    ]);

    const playlist = join(tempDir, "ts_index.m3u8");
    runFfmpeg([
      "-i", srcMp4, "-c", "copy",
      "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
      "-hls_segment_filename", join(tempDir, "ts_seg_%03d.ts"),
      playlist,
    ]);
    void hlsDir;

    const m3u8Text = readFileSync(playlist, "utf8");
    const parsed = parseHlsManifest(m3u8Text, "http://local.test/ts_index.m3u8");
    assert.equal(parsed.container, "mpegts");
    assert.ok(parsed.segments.length >= 2);

    const chunks = parsed.segments.map((s) => {
      const name = s.url.split("/").pop();
      return readFileSync(join(tempDir, name));
    });
    const mergedTs = Buffer.concat(chunks);

    // Full MP4 remux
    const mp4Bytes = remuxTsToMp4(mergedTs);
    const outMp4 = join(tempDir, "remuxed-ts.mp4");
    writeFileSync(outMp4, mp4Bytes);

    const info = probeFile(outMp4);
    const vStream = info.streams.find((s) => s.codec_type === "video");
    const aStream = info.streams.find((s) => s.codec_type === "audio");
    assert.ok(vStream, "Missing video stream");
    assert.ok(aStream, "Missing audio stream");
    assert.equal(vStream.codec_name, "h264");
    assert.equal(vStream.width, 320);
    assert.equal(vStream.height, 240);
    assert.equal(aStream.codec_name, "aac");
    const dur = parseFloat(info.format.duration);
    assert.ok(dur >= 3.5 && dur <= 4.5, `Unexpected duration: ${dur}`);
    verifyDecodesCleanly(outMp4);

    // Audio-only M4A
    const m4aBytes = remuxTsToMp4(mergedTs, { audioOnly: true });
    const outM4a = join(tempDir, "remuxed-audio.m4a");
    writeFileSync(outM4a, m4aBytes);
    const aInfo = probeFile(outM4a);
    assert.equal(aInfo.streams.length, 1);
    assert.equal(aInfo.streams[0].codec_name, "aac");
    verifyDecodesCleanly(outM4a);
  });

  it("decrypts AES-128 encrypted HLS TS segments and remuxes to clean MP4", async () => {
    const key = randomBytes(16);
    const segPath = join(tempDir, "ts_seg_000.ts");
    const rawSeg = readFileSync(segPath);

    const iv = sequenceToIv(42);
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const encrypted = Buffer.concat([cipher.update(rawSeg), cipher.final()]);

    const decrypted = await decryptAes128Segment(encrypted, key, 42);
    assert.deepEqual(Buffer.from(decrypted), rawSeg);

    const mp4Bytes = remuxTsToMp4(decrypted);
    const outEnc = join(tempDir, "decrypted.mp4");
    writeFileSync(outEnc, mp4Bytes);
    const info = probeFile(outEnc);
    assert.ok(info.streams.some((s) => s.codec_type === "video"));
    verifyDecodesCleanly(outEnc);
  });

  it("concatenates HLS fMP4 segments into a clean playable MP4", () => {
    const fmp4Playlist = join(tempDir, "fmp4_index.m3u8");
    const srcMp4 = join(tempDir, "src-bframes.mp4");
    runFfmpeg(
      [
        "-i", srcMp4, "-c", "copy",
        "-f", "hls", "-hls_time", "2", "-hls_segment_type", "fmp4",
        "-hls_fmp4_init_filename", "fmp4_init.mp4",
        "-hls_segment_filename", "fmp4_seg_%03d.m4s",
        "fmp4_index.m3u8",
      ],
      tempDir
    );

    const parsed = parseHlsManifest(readFileSync(fmp4Playlist, "utf8"), "http://local.test/fmp4_index.m3u8");
    assert.equal(parsed.container, "fmp4");
    const initBytes = readFileSync(join(tempDir, "fmp4_init.mp4"));
    const segs = parsed.segments.map((s) => readFileSync(join(tempDir, s.url.split("/").pop())));

    const outBytes = concatFmp4Segments(initBytes, segs);
    const outPath = join(tempDir, "concat-fmp4.mp4");
    writeFileSync(outPath, outBytes);

    const info = probeFile(outPath);
    assert.equal(info.streams.length, 2);
    verifyDecodesCleanly(outPath);
  });

  it("muxes separate DASH video + audio fMP4 tracks into one interleaved MP4", () => {
    const srcMp4 = join(tempDir, "src-bframes.mp4");
    const mpdPath = join(tempDir, "dash.mpd");
    runFfmpeg(
      [
        "-i", srcMp4,
        "-map", "0:v:0", "-map", "0:a:0",
        "-c", "copy",
        "-f", "dash",
        "-seg_duration", "2",
        "-init_seg_name", "dash_init_$RepresentationID$.m4s",
        "-media_seg_name", "dash_chunk_$RepresentationID$_$Number%05d$.m4s",
        "dash.mpd",
      ],
      tempDir
    );

    const mpdText = readFileSync(mpdPath, "utf8");
    const parsed = parseDashManifest(mpdText, "http://local.test/dash.mpd");
    assert.ok(parsed.videoVariants.length >= 1, "No DASH video variant parsed");
    assert.ok(parsed.audioTracks.length >= 1, "No DASH audio track parsed");

    const v = parsed.videoVariants[0];
    const a = parsed.audioTracks[0];
    const videoInit = readFileSync(join(tempDir, v.initUrl.split("/").pop()));
    const audioInit = readFileSync(join(tempDir, a.initUrl.split("/").pop()));
    const videoSegments = v.segments.map((s) => readFileSync(join(tempDir, s.url.split("/").pop())));
    const audioSegments = a.segments.map((s) => readFileSync(join(tempDir, s.url.split("/").pop())));

    const muxed = muxFmp4Tracks({ videoInit, videoSegments, audioInit, audioSegments });
    const outDash = join(tempDir, "muxed-dash.mp4");
    writeFileSync(outDash, muxed);

    const info = probeFile(outDash);
    assert.ok(info.streams.some((s) => s.codec_type === "video"), "DASH output missing video");
    assert.ok(info.streams.some((s) => s.codec_type === "audio"), "DASH output missing audio");
    const dur = parseFloat(info.format.duration);
    assert.ok(dur >= 3.5 && dur <= 4.5, `Unexpected DASH duration: ${dur}`);
    verifyDecodesCleanly(outDash);
  });

  it("remuxes raw ADTS .aac (with Apple ID3v2 PTS tag) + video TS to clean MP4 and M4A", () => {
    const srcMp4 = join(tempDir, "src-bframes.mp4");
    const videoOnlyTs = join(tempDir, "vid_only.ts");
    const rawAac = join(tempDir, "raw_audio.aac");

    runFfmpeg(["-i", srcMp4, "-map", "0:v:0", "-c:v", "copy", videoOnlyTs]);
    runFfmpeg(["-i", srcMp4, "-map", "0:a:0", "-c:a", "copy", "-f", "adts", rawAac]);

    // Prepend an Apple HLS ID3v2 PRIV transportStreamTimestamp header (PTS = 90000 = 1.0s)
    const owner = Buffer.from("com.apple.streaming.transportStreamTimestamp\0", "ascii");
    const tsBytes = Buffer.alloc(8);
    tsBytes.writeUInt32BE(0, 0);
    tsBytes.writeUInt32BE(90000, 4);
    const privBody = Buffer.concat([owner, tsBytes]);
    const frameHdr = Buffer.alloc(10);
    frameHdr.write("PRIV", 0, "ascii");
    frameHdr.writeUInt32BE(privBody.length, 4);
    const id3BodyLen = frameHdr.length + privBody.length;
    const id3Hdr = Buffer.from([
      0x49, 0x44, 0x33, 0x03, 0x00, 0x00,
      (id3BodyLen >> 21) & 0x7f,
      (id3BodyLen >> 14) & 0x7f,
      (id3BodyLen >> 7) & 0x7f,
      id3BodyLen & 0x7f,
    ]);
    const taggedAac = Buffer.concat([id3Hdr, frameHdr, privBody, readFileSync(rawAac)]);

    const outMp4 = join(tempDir, "muxed-id3-aac.mp4");
    const mp4Bytes = remuxSegmentsToMp4(
      [{ bytes: readFileSync(videoOnlyTs) }],
      { audioSegmentEntries: [{ bytes: taggedAac }] }
    );
    writeFileSync(outMp4, mp4Bytes);
    const info = probeFile(outMp4);
    assert.ok(info.streams.some((s) => s.codec_type === "video"));
    assert.ok(info.streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac"));
    verifyDecodesCleanly(outMp4);

    const outM4a = join(tempDir, "raw-adts-only.m4a");
    writeFileSync(outM4a, remuxSegmentsToMp4([{ bytes: taggedAac }], { audioOnly: true }));
    const aInfo = probeFile(outM4a);
    assert.equal(aInfo.streams.length, 1);
    assert.equal(aInfo.streams[0].codec_name, "aac");
    verifyDecodesCleanly(outM4a);
  });

  it("stitches multi-discontinuity HLS MPEG-TS segments with reset PTS into one continuous MP4", () => {
    const partA = join(tempDir, "disc_a.ts");
    const partB = join(tempDir, "disc_b.ts");
    runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=duration=2:size=320x240:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
      "-c:a", "aac", "-ar", "48000", "-ac", "2",
      partA,
    ]);
    runFfmpeg([
      "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=880:duration=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
      "-c:a", "aac", "-ar", "48000", "-ac", "2",
      partB,
    ]);

    const stitched = remuxSegmentsToMp4([
      { bytes: readFileSync(partA), discontinuity: false },
      { bytes: readFileSync(partB), discontinuity: true },
    ]);
    const outPath = join(tempDir, "stitched-discontinuity.mp4");
    writeFileSync(outPath, stitched);

    const info = probeFile(outPath);
    const dur = parseFloat(info.format.duration);
    assert.ok(dur >= 3.6 && dur <= 4.6, `Expected ~4.0s stitched duration, got ${dur}`);
    verifyDecodesCleanly(outPath);
  });

  it("performs pure-JS segment-accurate HLS clip trimming", () => {
    const src6 = join(tempDir, "src6.mp4");
    const pl6 = join(tempDir, "trim6.m3u8");
    runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=duration=6:size=320x240:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
      "-c:a", "aac", "-ar", "48000", "-ac", "2",
      src6,
    ]);
    runFfmpeg(
      [
        "-i", src6, "-c", "copy",
        "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
        "-hls_segment_filename", "trim6_%03d.ts",
        "trim6.m3u8",
      ],
      tempDir
    );
    const parsed = parseHlsManifest(readFileSync(pl6, "utf8"), "http://local.test/trim6.m3u8");
    const sliced = trimSegmentList(parsed.segments, 2.0, 4.0);
    assert.ok(sliced.length === 1 || sliced.length === 2, `Expected 1-2 segments, got ${sliced.length}`);
    const trimmedMp4 = remuxSegmentsToMp4(
      sliced.map((s) => ({ bytes: readFileSync(join(tempDir, s.url.split("/").pop())) }))
    );
    const outTrim = join(tempDir, "pure-js-trim.mp4");
    writeFileSync(outTrim, trimmedMp4);
    const info = probeFile(outTrim);
    const dur = parseFloat(info.format.duration);
    assert.ok(dur >= 1.5 && dur <= 3.1, `Expected trimmed ~2s duration, got ${dur}`);
    verifyDecodesCleanly(outTrim);
  });

  it("downloads via multi-connection HTTP Range Turbo enforcing Referer header and exact SHA-256", async () => {
    const payload = randomBytes(1_800_000); // ~1.8 MB
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    let sawRangeRequests = 0;

    const srv = createServer((req, res) => {
      if (req.headers.referer !== "https://example.org/watch") {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      const range = req.headers.range;
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Accept-Ranges": "bytes",
          "Content-Length": String(payload.length),
          "Content-Type": "video/mp4",
        });
        res.end();
        return;
      }
      if (range) {
        sawRangeRequests++;
        // Inject one transient HTTP 503 to verify automatic retry recovery
        if (sawRangeRequests === 2) {
          res.writeHead(503);
          res.end("Transient error");
          return;
        }
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = parseInt(m[1], 10);
        const end = m[2] ? Math.min(payload.length - 1, parseInt(m[2], 10)) : payload.length - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${payload.length}`,
          "Content-Length": String(slice.length),
          "Content-Type": "video/mp4",
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "Content-Length": String(payload.length) });
      res.end(payload);
    });

    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${srv.address().port}/turbo.mp4`;
    let lastChunkStates = [];
    try {
      const res = await downloadHttpRange(url, {
        connections: 4,
        minChunkSize: 100_000,
        maxChunkSize: 450_000,
        headers: { Referer: "https://example.org/watch" },
        onProgress: (p) => {
          if (p.chunkStates?.length) lastChunkStates = p.chunkStates;
        },
      });
      assert.equal(res.usedRange, true);
      assert.ok(sawRangeRequests >= 5, `Expected retry + >= 4 range requests, got ${sawRangeRequests}`);
      assert.ok(lastChunkStates.every((st) => st === 2), "Expected all heatmap cells marked done");
      const actualSha = createHash("sha256").update(Buffer.concat(res.parts)).digest("hex");
      assert.equal(actualSha, expectedSha, "SHA-256 mismatch on Range Turbo output");
    } finally {
      srv.close();
    }
  });

  it("remuxes H.265 / HEVC (libx265) + AAC HLS MPEG-TS to pure-JS hvc1/hvcC MP4", () => {
    const hevcTs = join(tempDir, "hevc_src.ts");
    runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=duration=2:size=320x240:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error:keyint=30:repeat-headers=1",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000", "-ac", "2",
      hevcTs,
    ]);

    const outHevc = join(tempDir, "remuxed-hevc.mp4");
    writeFileSync(outHevc, remuxTsToMp4(readFileSync(hevcTs)));

    const info = probeFile(outHevc);
    const vStream = info.streams.find((s) => s.codec_type === "video");
    const aStream = info.streams.find((s) => s.codec_type === "audio");
    assert.ok(vStream, "Missing HEVC video stream");
    assert.ok(aStream, "Missing AAC audio stream");
    assert.equal(vStream.codec_name, "hevc");
    assert.equal(vStream.codec_tag_string, "hvc1");
    assert.equal(vStream.width, 320);
    assert.equal(vStream.height, 240);
    assert.equal(aStream.codec_name, "aac");
    verifyDecodesCleanly(outHevc);
  });

  it("remuxes H.264 + MP3-in-TS (libmp3lame) to clean MP4", () => {
    const mp3Ts = join(tempDir, "mp3_audio.ts");
    runFfmpeg([
      "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=520:duration=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30",
      "-c:a", "libmp3lame", "-ar", "44100", "-ac", "2", "-b:a", "128k",
      mp3Ts,
    ]);

    const outMp3Mp4 = join(tempDir, "remuxed-h264-mp3.mp4");
    writeFileSync(outMp3Mp4, remuxTsToMp4(readFileSync(mp3Ts)));

    const info = probeFile(outMp3Mp4);
    assert.ok(info.streams.some((s) => s.codec_type === "video" && s.codec_name === "h264"));
    assert.ok(info.streams.some((s) => s.codec_type === "audio" && s.codec_name === "mp3"));
    verifyDecodesCleanly(outMp3Mp4);
  });

  it("rebases trimmed DASH fMP4 fragment tfdt timestamps to start at t=0.0s and extracts metadata", () => {
    const src6 = join(tempDir, "dash_trim_src.mp4");
    const mpdPath = join(tempDir, "dash_trim.mpd");
    runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=duration=6:size=320x240:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "60", "-keyint_min", "60", "-sc_threshold", "0",
      "-c:a", "aac", "-ar", "48000", "-ac", "2",
      src6,
    ]);
    runFfmpeg(
      [
        "-i", src6, "-map", "0:v:0", "-map", "0:a:0", "-c", "copy",
        "-f", "dash", "-seg_duration", "2",
        "-init_seg_name", "dtrim_init_$RepresentationID$.m4s",
        "-media_seg_name", "dtrim_chunk_$RepresentationID$_$Number%05d$.m4s",
        "dash_trim.mpd",
      ],
      tempDir
    );

    const parsed = parseDashManifest(readFileSync(mpdPath, "utf8"), "http://local.test/dash_trim.mpd");
    const v = parsed.videoVariants[0];
    const a = parsed.audioTracks[0];
    const videoInit = readFileSync(join(tempDir, v.initUrl.split("/").pop()));
    const audioInit = readFileSync(join(tempDir, a.initUrl.split("/").pop()));

    const meta = extractFmp4Metadata(videoInit);
    assert.equal(meta.handlerType, "vide");
    assert.equal(meta.width, 320);
    assert.equal(meta.height, 240);

    // Trim only the last slice (starting at ~4.0s, NOT t=0!)
    const vTrimmed = v.segments.slice(-1).map((s) => readFileSync(join(tempDir, s.url.split("/").pop())));
    const aTrimmed = a.segments.slice(-1).map((s) => readFileSync(join(tempDir, s.url.split("/").pop())));
    const muxed = muxFmp4Tracks({
      videoInit,
      videoSegments: vTrimmed,
      audioInit,
      audioSegments: aTrimmed,
      rebaseToZero: true,
    });
    const outTrim = join(tempDir, "dash-rebased-trim.mp4");
    writeFileSync(outTrim, muxed);

    const info = probeFile(outTrim);
    const startTime = parseFloat(info.format.start_time || "0");
    assert.ok(startTime < 0.25, `Expected rebased start_time near 0.0s, got ${startTime}`);
    verifyDecodesCleanly(outTrim);
  });
});
