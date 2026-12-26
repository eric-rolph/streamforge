import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sequenceToIv, parseHexIv } from "../extension/src/core/aes-decrypt.js";
import { buildCurlCommand, buildFfmpegCommand, buildYtDlpCommand } from "../extension/src/core/cli-exporter.js";
import { parseDashManifest, parseIsoDuration } from "../extension/src/core/dash-parser.js";
import { getRestrictionReason, isRestrictedPlatformUrl } from "../extension/src/core/cws-policy.js";
import { renderFilename, sanitizeSegment } from "../extension/src/core/filename-template.js";
import { parseHlsManifest } from "../extension/src/core/hls-parser.js";
import {
  classifyRequest,
  decodeMetaEfgHint,
  detectAudioVideoSiblings,
  formatBytes,
  formatDuration,
  normalizeMediaUrl,
  parseCodecString,
  parsePastedInput,
  parseTimecodeToSeconds,
  resolutionLabel,
  stripByteSliceParams,
} from "../extension/src/core/media-classifier.js";
import { trimSegmentList } from "../extension/src/core/fmp4-muxer.js";
import {
  assToSrt,
  convertSubtitle,
  detectSubtitleFormat,
  extractSubtitlePlainText,
  mergeVttSegments,
  srtToVtt,
  ttmlToSrt,
  ttmlToVtt,
  vttToSrt,
} from "../extension/src/core/subtitle-converter.js";
import { parseXml } from "../extension/src/core/xml-parser.js";

describe("media-classifier", () => {
  it("classifies HLS, DASH, direct video, audio, subtitle, segment, and ad noise", () => {
    assert.equal(classifyRequest({ url: "https://cdn.example.com/master.m3u8" }).kind, "hls-master");
    assert.equal(
      classifyRequest({ url: "https://cdn.example.com/stream", mimeType: "application/vnd.apple.mpegurl" }).kind,
      "hls-media"
    );
    assert.equal(classifyRequest({ url: "https://cdn.example.com/live/manifest.mpd" }).kind, "dash-mpd");
    assert.equal(
      classifyRequest({ url: "https://cdn.example.com/movie.mp4", contentLength: 2_000_000 }).kind,
      "video"
    );
    assert.equal(
      classifyRequest({ url: "https://cdn.example.com/tiny.mp4", contentLength: 1024, minMediaSizeBytes: 65536 }).isNoise,
      true
    );
    assert.equal(
      classifyRequest({ url: "https://cdn.example.com/track.mp3", contentLength: 500_000 }).kind,
      "audio"
    );
    assert.equal(classifyRequest({ url: "https://cdn.example.com/captions.vtt" }).kind, "subtitle");
    assert.equal(classifyRequest({ url: "https://cdn.example.com/seg_001.ts" }).isSegment, true);
    assert.equal(classifyRequest({ url: "https://cdn.example.com/seg_002.m4s" }).isSegment, true);
    assert.equal(classifyRequest({ url: "https://pagead2.googlesyndication.com/ad.mp4" }).isNoise, true);
  });

  it("parses codecs and formats telemetry", () => {
    assert.equal(parseCodecString("avc1.640028,mp4a.40.2").label, "H.264 / AAC");
    assert.equal(parseCodecString("hvc1.1.6.L120.90,opus").label, "HEVC / Opus");
    assert.equal(resolutionLabel(3840, 2160), "4K");
    assert.equal(resolutionLabel(1920, 1080), "1080p");
    assert.equal(resolutionLabel(1280, 720), "720p");
    assert.equal(formatBytes(1048576 * 5.2), "5.2 MB");
    assert.equal(formatDuration(3665), "1:01:05");
  });
});

describe("xml-parser", () => {
  it("handles declarations, comments, namespaces, CDATA, and entities", () => {
    const doc = parseXml(`<?xml version="1.0"?>
      <!-- comment -->
      <MPD xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" type="static">
        <BaseURL><![CDATA[https://example.com/video/?a=1&b=2]]></BaseURL>
        <Period id="p1" title="Tom &amp; Jerry" />
      </MPD>`);
    assert.equal(doc.tag, "MPD");
    assert.equal(doc.attrs.type, "static");
    assert.equal(doc.children[0].text, "https://example.com/video/?a=1&b=2");
    assert.equal(doc.children[1].attrs.title, "Tom & Jerry");
  });
});

describe("hls-parser", () => {
  it("parses master playlist with variants, audio, subtitles, and sorts best first", () => {
    const m3u8 = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="English CC",LANGUAGE="en",URI="subs/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud",SUBTITLES="sub"
480p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002a,mp4a.40.2",AUDIO="aud",SUBTITLES="sub"
1080p/index.m3u8
`;
    const parsed = parseHlsManifest(m3u8, "https://cdn.example.com/vid/master.m3u8");
    assert.equal(parsed.kind, "master");
    assert.equal(parsed.variants.length, 2);
    assert.equal(parsed.variants[0].resolution, "1080p");
    assert.equal(parsed.variants[0].url, "https://cdn.example.com/vid/1080p/index.m3u8");
    assert.equal(parsed.audioTracks[0].url, "https://cdn.example.com/vid/audio/en.m3u8");
    assert.equal(parsed.subtitleTracks[0].url, "https://cdn.example.com/vid/subs/en.m3u8");
    assert.equal(parsed.isDrm, false);
  });

  it("parses media playlist with AES-128 key, byte-range, and live detection", () => {
    const vod = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x0000000000000000000000000000000a
#EXTINF:6.0,
seg10.ts
#EXTINF:4.5,
seg11.ts
#EXT-X-ENDLIST`;
    const res = parseHlsManifest(vod, "https://cdn.example.com/hls/index.m3u8");
    assert.equal(res.kind, "media");
    assert.equal(res.isLive, false);
    assert.equal(res.isEncrypted, true);
    assert.equal(res.isDrm, false);
    assert.equal(res.totalDuration, 10.5);
    assert.equal(res.segments[0].key.uri, "https://cdn.example.com/hls/key.bin");

    const live = vod.replace("#EXT-X-ENDLIST", "");
    assert.equal(parseHlsManifest(live, "https://cdn.example.com/hls/live.m3u8").isLive, true);
  });

  it("flags SAMPLE-AES and FairPlay streams as DRM protected", () => {
    const drm = `#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://license.example.com",KEYFORMAT="com.apple.streamingkeydelivery"
#EXTINF:6.0,
enc.ts
#EXT-X-ENDLIST`;
    const res = parseHlsManifest(drm, "https://cdn.example.com/drm.m3u8");
    assert.equal(res.isDrm, true);
    assert.ok(res.drmSchemes.includes("FairPlay"));
  });
});

describe("dash-parser", () => {
  it("parses ISO-8601 durations", () => {
    assert.equal(parseIsoDuration("PT1H2M3.5S"), 3723.5);
    assert.equal(parseIsoDuration("PT45S"), 45);
  });

  it("parses SegmentTemplate + SegmentTimeline and detects Widevine DRM", () => {
    const mpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" />
      <Representation id="v1080" bandwidth="4000000" width="1920" height="1080" codecs="avc1.640028">
        <SegmentTemplate timescale="1000" initialization="init_$RepresentationID$.mp4" media="seg_$RepresentationID$_$Number%03d$.m4s" startNumber="1">
          <SegmentTimeline>
            <S t="0" d="4000" r="2" />
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const parsed = parseDashManifest(mpd, "https://cdn.example.com/dash/stream.mpd");
    assert.equal(parsed.isLive, false);
    assert.equal(parsed.isDrm, true);
    assert.ok(parsed.drmSchemes.includes("Widevine"));
    assert.equal(parsed.videoVariants[0].segments.length, 3);
    assert.equal(
      parsed.videoVariants[0].segments[1].url,
      "https://cdn.example.com/dash/seg_v1080_002.m4s"
    );
  });

  it("parses SegmentList and SegmentBase modes", () => {
    const mpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT10S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="list1" bandwidth="2000000" width="1280" height="720" codecs="avc1.4d401f">
        <SegmentList timescale="1000" duration="5000">
          <Initialization sourceURL="init.mp4" />
          <SegmentURL media="part1.m4s" />
          <SegmentURL media="part2.m4s" />
        </SegmentList>
      </Representation>
      <Representation id="base1" bandwidth="1000000" width="854" height="480" codecs="avc1.4d401e">
        <BaseURL>single.mp4</BaseURL>
        <SegmentBase indexRange="800-900">
          <Initialization range="0-799" />
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const parsed = parseDashManifest(mpd, "https://cdn.example.com/v/m.mpd");
    assert.equal(parsed.videoVariants[0].mode, "SegmentList");
    assert.equal(parsed.videoVariants[0].segments.length, 2);
    assert.equal(parsed.videoVariants[1].mode, "SegmentBase");
    assert.equal(parsed.videoVariants[1].initByteRange.end, 799);
  });
});

describe("aes-decrypt helpers", () => {
  it("builds 16-byte IVs from hex and sequence numbers", () => {
    assert.equal(parseHexIv("0x0000000000000000000000000000000f")[15], 0x0f);
    const seqIv = sequenceToIv(258);
    assert.equal(seqIv[14], 0x01);
    assert.equal(seqIv[15], 0x02);
  });
});

describe("subtitle-converter", () => {
  it("converts VTT <-> SRT, TTML/DFXP, ASS/SSA, plain text, and merges overlapping VTT chunks", () => {
    const vtt = `WEBVTT\n\n00:01.000 --> 00:03.500\nHello world\n\n00:04.000 --> 00:06.000\nSecond line\n`;
    const srt = vttToSrt(vtt);
    assert.ok(srt.includes("1\n00:00:01,000 --> 00:00:03,500\nHello world"));
    const backToVtt = srtToVtt(srt);
    assert.ok(backToVtt.startsWith("WEBVTT"));
    assert.ok(backToVtt.includes("00:00:04.000 --> 00:00:06.000"));

    const merged = mergeVttSegments([vtt, vtt]);
    assert.equal((merged.match(/Hello world/g) || []).length, 1);

    // TTML / DFXP
    const ttml = `<?xml version="1.0"?><tt xmlns="http://www.w3.org/ns/ttml"><body><div>
      <p begin="00:00:01.200" end="00:00:03.800">First <span>line</span><br/>second</p>
      <p begin="5s" dur="2s">Offset cue</p>
    </div></body></tt>`;
    assert.equal(detectSubtitleFormat(ttml), "ttml");
    const ttmlSrt = ttmlToSrt(ttml);
    assert.ok(ttmlSrt.includes("00:00:01,200 --> 00:00:03,800"));
    assert.ok(ttmlSrt.includes("00:00:05,000 --> 00:00:07,000"));
    assert.ok(ttmlToVtt(ttml).startsWith("WEBVTT"));

    // ASS / SSA
    const ass = `[Script Info]\nTitle: Demo\n[Events]\nDialogue: 0,0:00:02.50,0:00:05.00,Default,,0,0,0,,{\\an8}Hello\\NWorld, friend`;
    assert.equal(detectSubtitleFormat(ass), "ass");
    const assSrt = assToSrt(ass);
    assert.ok(assSrt.includes("00:00:02,500 --> 00:00:05,000"));
    assert.ok(assSrt.includes("Hello\nWorld, friend"));
    assert.equal(assSrt.includes("\\an8"), false);

    // Plain-text transcript extraction & unified convertSubtitle
    assert.equal(extractSubtitlePlainText(vtt), "Hello world\nSecond line");
    assert.ok(convertSubtitle(ass, "vtt").startsWith("WEBVTT"));
  });

  it("parses LL-HLS #EXT-X-PART and #EXT-X-START tags", () => {
    const llHls = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-START:TIME-OFFSET=-6.0
#EXT-X-PART:DURATION=1.0,URI="part0.m4s"
#EXTINF:4.0,
seg0.m4s`;
    const parsed = parseHlsManifest(llHls, "https://cdn.example.com/live/ll.m3u8");
    assert.equal(parsed.isLowLatency, true);
    assert.equal(parsed.startTimeOffset, -6.0);
    assert.equal(parsed.isLive, true);
  });
});

describe("filename-template & cli-exporter", () => {
  it("sanitizes illegal chars and Windows reserved names", () => {
    assert.equal(sanitizeSegment("CON"), "_CON");
    assert.equal(sanitizeSegment('Bad:File/Name?*<>|"'), "Bad_File_Name______");
    const out = renderFilename("{title} [{resolution}].{ext}", {
      title: "My: Test/Video",
      resolution: "1080p",
      ext: "mp4",
      folder: "StreamForge",
    });
    assert.equal(out, "StreamForge/My_ Test_Video [1080p].mp4");
  });

  it("builds ffmpeg, curl, and yt-dlp commands with headers, trim, shell quoting, and GPU formats", () => {
    const item = {
      url: "https://cdn.example.com/master.m3u8",
      title: "Demo",
      headers: { referer: "https://example.com/watch" },
    };
    const ff = buildFfmpegCommand(item, {
      format: "mp4_nvenc",
      trimStart: "5",
      trimEnd: "20",
      normalizeAudio: true,
      shell: "powershell",
    });
    assert.ok(ff.includes("Referer: https://example.com/watch"));
    assert.ok(ff.includes("h264_nvenc"));
    assert.ok(ff.includes("loudnorm"));
    assert.ok(ff.includes("-ss '5'") && ff.includes("-to '20'"));
    assert.ok(buildCurlCommand(item, { filename: "a.mp4", shell: "powershell" }).includes("curl.exe -L --fail"));
    const yt = buildYtDlpCommand(item, { format: "mp3", trimStart: "10", trimEnd: "30" });
    assert.ok(yt.includes("--audio-format mp3"));
    assert.ok(yt.includes("--download-sections '*10-30'"));
  });

  it("parses timecodes, pasted URL/curl commands, sibling A+V pairs, and segment trims", () => {
    assert.equal(parseTimecodeToSeconds("01:02:03.5"), 3723.5);
    assert.equal(parseTimecodeToSeconds("02:15"), 135);
    assert.equal(parseTimecodeToSeconds("12.5"), 12.5);
    assert.equal(parseTimecodeToSeconds(""), null);

    const parsedCurl = parsePastedInput(
      `curl 'https://cdn.example.com/vid/master.m3u8?tok=1' -H 'Referer: https://example.com/watch' -H 'Origin: https://example.com'`
    );
    assert.equal(parsedCurl.url, "https://cdn.example.com/vid/master.m3u8?tok=1");
    assert.equal(parsedCurl.headers.referer, "https://example.com/watch");
    assert.equal(parsedCurl.headers.origin, "https://example.com");

    const parsedUrl = parsePastedInput("https://cdn.example.com/clip.mp4");
    assert.equal(parsedUrl.url, "https://cdn.example.com/clip.mp4");

    const pairs = detectAudioVideoSiblings([
      { id: "v1", tabId: 1, kind: "video", url: "https://v.redd.it/abc123/DASH_1080.mp4", sizeBytes: 5_000_000 },
      { id: "a1", tabId: 1, kind: "video", url: "https://v.redd.it/abc123/DASH_AUDIO_128.mp4", sizeBytes: 600_000 },
    ]);
    assert.equal(pairs.get("v1")?.id, "a1");

    const segs = [
      { url: "s0", duration: 2 },
      { url: "s1", duration: 2 },
      { url: "s2", duration: 2 },
      { url: "s3", duration: 2 },
    ];
    const sliced = trimSegmentList(segs, 2.0, 5.5);
    assert.deepEqual(sliced.map((s) => s.url), ["s1", "s2"]);
  });

  it("enforces CWS YouTube & browser-internal restriction policy", () => {
    assert.equal(isRestrictedPlatformUrl("https://www.youtube.com/watch?v=abc"), true);
    assert.equal(isRestrictedPlatformUrl("https://youtu.be/abc"), true);
    assert.equal(isRestrictedPlatformUrl("https://rr1---sn.googlevideo.com/videoplayback"), true);
    assert.equal(isRestrictedPlatformUrl("chrome://extensions"), true);
    assert.equal(isRestrictedPlatformUrl("https://chromewebstore.google.com/detail/foo"), true);
    assert.ok(getRestrictionReason("https://youtube.com/watch?v=1").includes("Chrome Web Store"));

    assert.equal(isRestrictedPlatformUrl("https://vimeo.com/12345"), false);
    assert.equal(isRestrictedPlatformUrl("https://cdn.example.org/video.mp4"), false);
    assert.equal(isRestrictedPlatformUrl("http://127.0.0.1:8080/index.m3u8"), false);
  });

  it("handles Meta bytestart/byteend stripping, efg hints, and xpv_asset_id A+V pairing", () => {
    const vEfg = Buffer.from(JSON.stringify({ vencode_tag: "dash_vp9-basic-gen2_1080p", xpv_asset_id: 778899 })).toString("base64url");
    const aEfg = Buffer.from(JSON.stringify({ vencode_tag: "dash_ln_heaac_vbr3_audio", xpv_asset_id: 778899 })).toString("base64url");

    const vChunk = `https://video.cdninstagram.com/v/t50/clip.mp4?efg=${vEfg}&bytestart=0&byteend=1840`;
    const vChunk2 = `https://video.cdninstagram.com/v/t50/clip.mp4?efg=${vEfg}&bytestart=1841&byteend=64000`;
    const aChunk = `https://video.cdninstagram.com/v/t50/aud.mp4?efg=${aEfg}&bytestart=0&byteend=1200`;

    assert.equal(normalizeMediaUrl(vChunk), normalizeMediaUrl(vChunk2));
    assert.equal(stripByteSliceParams(vChunk).wasByteSliced, true);
    assert.equal(stripByteSliceParams(vChunk).cleanUrl.includes("bytestart"), false);

    const vCls = classifyRequest({ url: vChunk, mimeType: "video/mp4", contentLength: 1841 });
    assert.equal(vCls.isNoise, false);
    assert.equal(vCls.isSegment, false);
    assert.equal(vCls.kind, "video");
    assert.equal(vCls.resolutionHint, "1080p");
    assert.equal(vCls.assetId, "778899");

    const aCls = classifyRequest({ url: aChunk, mimeType: "video/mp4", contentLength: 1201 });
    assert.equal(aCls.isNoise, false);
    assert.equal(aCls.kind, "audio");
    assert.equal(aCls.ext, "m4a");
    assert.equal(aCls.assetId, "778899");

    assert.equal(decodeMetaEfgHint(aChunk).isAudio, true);

    const pairs = detectAudioVideoSiblings([
      { id: "mv1", tabId: 1, kind: "video", url: vCls.cleanUrl, assetId: vCls.assetId, createdAt: 1000 },
      { id: "ma1", tabId: 1, kind: "audio", url: aCls.cleanUrl, assetId: aCls.assetId, createdAt: 1200 },
    ]);
    assert.equal(pairs.get("mv1")?.id, "ma1");
  });

  it("classifies extensionless TikTok and LinkedIn video/mp4 URLs", () => {
    const ttUrl = "https://v16-webapp.tiktokcdn.com/video/tos/alisg/tos-alisg-pve-0037c001/abc/?mime_type=video_mp4&vr=0";
    const cls = classifyRequest({ url: ttUrl });
    assert.equal(cls.kind, "video");
    assert.equal(cls.ext, "mp4");
    assert.equal(cls.isNoise, false);

    const liUrl = "https://dms.licdn.com/playlist/vid/v2/D4E05AQF123/mp4-720p-30fp-crf28/0/1700000000?e=1700";
    const liCls = classifyRequest({ url: liUrl });
    assert.equal(liCls.kind, "video");
    assert.equal(liCls.ext, "mp4");
  });

  it("handles multi-period SSAI DASH MPDs selecting the main content period", () => {
    const mpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT205S">
  <Period id="ad-preroll" start="PT0S" duration="PT15S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="ad_v" bandwidth="500000" width="320" height="180" codecs="avc1.4d4015">
        <SegmentTemplate timescale="1000" initialization="ad_init.mp4" media="ad_$Number$.m4s" startNumber="1">
          <SegmentTimeline><S t="0" d="5000" r="2" /></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
  <Period id="main-news" start="PT15S" duration="PT180S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="main_v" bandwidth="2500000" width="1280" height="720" codecs="avc1.64001f">
        <SegmentTemplate timescale="1000" initialization="main_init.mp4" media="main_$Number$.m4s" startNumber="0">
          <SegmentTimeline><S t="0" d="60000" r="2" /></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <Representation id="main_a" bandwidth="128000" codecs="mp4a.40.2">
        <SegmentTemplate timescale="1000" initialization="main_ainit.mp4" media="main_a_$Number$.m4s" startNumber="0">
          <SegmentTimeline><S t="0" d="60000" r="2" /></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
  <Period id="ad-postroll" start="PT195S" duration="PT10S">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="post_v" bandwidth="500000" width="320" height="180" codecs="avc1.4d4015">
        <SegmentTemplate timescale="1000" initialization="post_init.mp4" media="post_$Number$.m4s" startNumber="1">
          <SegmentTimeline><S t="0" d="5000" r="1" /></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const parsed = parseDashManifest(mpd, "https://news.example.org/dash/story.mpd");
    assert.equal(parsed.periodsCount, 3);
    assert.equal(parsed.selectedPeriodId, "main-news");
    assert.equal(parsed.skippedAdPeriods, 2);
    assert.equal(parsed.duration, 180);
    assert.equal(parsed.videoVariants.length, 1);
    assert.equal(parsed.videoVariants[0].id, "main_v");
    assert.equal(parsed.videoVariants[0].segments[0].sequence, 0);
    assert.equal(parsed.audioTracks.length, 1);
    assert.equal(parsed.isAudioOnly, false);
  });

  it("tags HLS SCTE-35 / CUE-OUT ad breaks and detects audio-only playlists", () => {
    const adHls = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-CUE-OUT:DURATION=10.0
#EXTINF:5.0,
ad_0.ts
#EXTINF:5.0,
ad_1.ts
#EXT-X-CUE-IN
#EXTINF:6.0,
main_0.ts
#EXTINF:6.0,
main_1.ts
#EXT-X-ENDLIST`;
    const parsed = parseHlsManifest(adHls, "https://news.example.org/hls/index.m3u8");
    assert.equal(parsed.hasAdBreaks, true);
    assert.equal(parsed.segments[0].isAd, true);
    assert.equal(parsed.segments[1].isAd, true);
    assert.equal(parsed.segments[2].isAd, false);
    assert.equal(parsed.segments[3].isAd, false);
    assert.equal(parsed.isAudioOnly, false);

    const audHls = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXTINF:6.0,
pod_0.aac
#EXTINF:6.0,
pod_1.aac
#EXT-X-ENDLIST`;
    const audParsed = parseHlsManifest(audHls, "https://npr.example.org/pod/index.m3u8");
    assert.equal(audParsed.isAudioOnly, true);

    const audMaster = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"
audio.m3u8`;
    assert.equal(parseHlsManifest(audMaster, "https://npr.example.org/pod/master.m3u8").isAudioOnly, true);
  });

  it("classifies Wistia .bin, Azure manifests, query-param manifests, and filters news ad networks without blocking editorial CDNs", () => {
    const wistia = classifyRequest({
      url: "https://embed-ssl.wistia.com/deliveries/abcdef123456.bin",
      mimeType: "video/mp4",
      contentLength: 2_500_000,
    });
    assert.equal(wistia.kind, "video");
    assert.equal(wistia.ext, "mp4");

    const wistiaAud = classifyRequest({
      url: "https://embed-ssl.wistia.com/deliveries/audio123.bin",
      mimeType: "audio/mpeg",
      contentLength: 500_000,
    });
    assert.equal(wistiaAud.kind, "audio");
    assert.equal(wistiaAud.ext, "mp3");

    const azureHls = classifyRequest({
      url: "https://media.example.org/video.ism/Manifest(format=m3u8-aapl-v3)",
    });
    assert.equal(azureHls.kind, "hls-master");
    assert.equal(azureHls.ext, "m3u8");

    const azureDash = classifyRequest({
      url: "https://media.example.org/video.ism/Manifest(format=mpd-time-csf)",
    });
    assert.equal(azureDash.kind, "dash-mpd");
    assert.equal(azureDash.ext, "mpd");

    assert.equal(classifyRequest({ url: "https://cdn.example.org/live/stream?format=hls" }).container, "hls");

    for (const adHost of ["fwmrm.net", "2mdn.net", "innovid.com", "teads.tv"]) {
      assert.equal(classifyRequest({ url: `https://pub.${adHost}/vast/preroll.mp4` }).isNoise, true, adHost);
    }
    for (const edHost of ["players.brightcove.net", "skyfire.vimeocdn.com", "cdn.jwplayer.com"]) {
      assert.equal(classifyRequest({ url: `https://${edHost}/clip/master.m3u8` }).isNoise, false, edHost);
    }
  });
});
