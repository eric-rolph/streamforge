import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOST_SCRIPT = resolve(__dirname, "../companion/host.mjs");

class NativeHostClient {
  constructor() {
    this.proc = spawn(process.execPath, [HOST_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = Buffer.alloc(0);
    this.listeners = [];
    this.proc.stdout.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      while (this.buf.length >= 4) {
        const len = this.buf.readUInt32LE(0);
        if (this.buf.length < 4 + len) break;
        const msg = JSON.parse(this.buf.subarray(4, 4 + len).toString("utf8"));
        this.buf = this.buf.subarray(4 + len);
        for (const fn of [...this.listeners]) fn(msg);
      }
    });
  }

  send(obj) {
    const json = Buffer.from(JSON.stringify(obj), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(json.length, 0);
    this.proc.stdin.write(Buffer.concat([header, json]));
  }

  request(obj, timeoutMs = 15000) {
    const requestId = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => rejectReq(new Error(`Timeout waiting for ${obj.action}`)), timeoutMs);
      const handler = (msg) => {
        if (msg.requestId === requestId) {
          clearTimeout(timer);
          this.listeners = this.listeners.filter((l) => l !== handler);
          resolveReq(msg);
        }
      };
      this.listeners.push(handler);
      this.send({ ...obj, requestId });
    });
  }

  waitForJobEnd(jobId, timeoutMs = 20000) {
    return new Promise((resolveJob, rejectJob) => {
      const timer = setTimeout(() => rejectJob(new Error(`Timeout waiting for job ${jobId}`)), timeoutMs);
      const handler = (msg) => {
        if (msg.jobId === jobId && (msg.event === "complete" || msg.event === "error")) {
          clearTimeout(timer);
          this.listeners = this.listeners.filter((l) => l !== handler);
          if (msg.event === "error") rejectJob(new Error(msg.error));
          else resolveJob(msg);
        }
      };
      this.listeners.push(handler);
    });
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let tempDir;
let srcMp4;
let client;

before(() => {
  tempDir = mkdtempSync(join(tmpdir(), "streamforge-companion-"));
  srcMp4 = join(tempDir, "source.mp4");
  const gen = spawnSync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=520:duration=3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000",
    srcMp4,
  ]);
  assert.equal(gen.status, 0);
  client = new NativeHostClient();
});

after(() => {
  client?.close();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("FFmpeg Native Messaging Companion", () => {
  it("responds to ping with detected ffmpeg, ffprobe, hwEncoders, and yt-dlp status", async () => {
    const res = await client.request({ action: "ping" });
    assert.equal(res.ok, true);
    assert.equal(res.hostVersion, "2.0.0");
    assert.equal(res.ffmpegAvailable, true);
    assert.equal(res.ffprobeAvailable, true);
    assert.ok(res.ffmpegVersion.length > 0);
    assert.ok(Array.isArray(res.hwEncoders));
    assert.equal(typeof res.ytDlpAvailable, "boolean");
  });

  it("exports animated GIF and EBU R128 normalized audio", async () => {
    const jobGif = "job_gif";
    const doneGifPromise = client.waitForJobEnd(jobGif);
    await client.request({
      action: "download",
      jobId: jobGif,
      url: srcMp4,
      format: "gif",
      trimStart: "0",
      trimEnd: "1.0",
      outputDir: tempDir,
      outputRelative: "clip.gif",
    });
    const doneGif = await doneGifPromise;
    assert.ok(doneGif.sizeBytes > 1000);

    const jobNorm = "job_norm";
    const doneNormPromise = client.waitForJobEnd(jobNorm);
    await client.request({
      action: "download",
      jobId: jobNorm,
      url: srcMp4,
      format: "mp3",
      normalizeAudio: true,
      outputDir: tempDir,
      outputRelative: "norm.mp3",
    });
    const doneNorm = await doneNormPromise;
    assert.ok(doneNorm.sizeBytes > 1000);
  });

  it("cancels an in-flight job cleanly and removes partial output", async () => {
    const cancelJob = "job_cancel_test";
    const outPath = join(tempDir, "should_not_exist.webm");
    await client.request({
      action: "download",
      jobId: cancelJob,
      url: srcMp4,
      format: "webm",
      outputDir: tempDir,
      outputRelative: "should_not_exist.webm",
    });
    const cancelRes = await client.request({ action: "cancel", jobId: cancelJob });
    assert.equal(cancelRes.ok, true);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(existsSync(outPath), false, "Cancelled job left behind a partial file");
  });

  it("probes media metadata via ffprobe", async () => {
    const res = await client.request({ action: "probe", url: srcMp4 });
    assert.equal(res.ok, true);
    assert.ok(parseFloat(res.probe.format.duration) > 2.5);
  });

  it("remuxes MP4, extracts MP3, and trims a clip via native framing", async () => {
    // 1. Remux MP4
    const job1 = "job_remux";
    const done1Promise = client.waitForJobEnd(job1);
    const ack1 = await client.request({
      action: "download",
      jobId: job1,
      url: srcMp4,
      format: "mp4",
      outputDir: tempDir,
      outputRelative: "out.mp4",
    });
    assert.equal(ack1.ok, true);
    const done1 = await done1Promise;
    assert.ok(done1.sizeBytes > 1000);

    // 2. Extract MP3
    const job2 = "job_mp3";
    const done2Promise = client.waitForJobEnd(job2);
    await client.request({
      action: "download",
      jobId: job2,
      url: srcMp4,
      format: "mp3",
      outputDir: tempDir,
      outputRelative: "out.mp3",
    });
    const done2 = await done2Promise;
    assert.ok(done2.sizeBytes > 1000);
    const mp3Check = spawnSync("ffmpeg", ["-v", "error", "-i", done2.outputPath, "-f", "null", "-"], { encoding: "utf8" });
    assert.equal(mp3Check.status, 0);

    // 3. Trim clip 0.5 -> 2.0
    const job3 = "job_trim";
    const done3Promise = client.waitForJobEnd(job3);
    await client.request({
      action: "download",
      jobId: job3,
      url: srcMp4,
      format: "mp4",
      trimStart: "0.5",
      trimEnd: "2.0",
      outputDir: tempDir,
      outputRelative: "trimmed.mp4",
    });
    const done3 = await done3Promise;
    const probeTrim = JSON.parse(
      spawnSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", done3.outputPath], {
        encoding: "utf8",
      }).stdout
    );
    const trimDur = parseFloat(probeTrim.format.duration);
    assert.ok(trimDur >= 0.8 && trimDur <= 2.6, `Expected trimmed duration near 1.5s, got ${trimDur}`);
  });
});
