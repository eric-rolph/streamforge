#!/usr/bin/env node
/**
 * StreamForge Local FFmpeg Native Messaging Companion Host.
 * Zero dependencies — implements Chrome's exact 4-byte LE length-prefixed JSON protocol.
 * All debug output MUST go to stderr only.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const HOST_VERSION = "2.0.0";
const DEFAULT_DOWNLOADS_DIR = join(homedir(), "Downloads");

const activeJobs = new Map(); // jobId -> { proc, outputPath, cancelled }
const pendingCancelled = new Set(); // jobIds cancelled while probing before spawn

function sendMessage(obj) {
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([header, json]));
}

function logErr(...args) {
  process.stderr.write(`[streamforge-host] ${args.join(" ")}\n`);
}

function findExecutable(name) {
  const isWin = process.platform === "win32";
  const finder = isWin ? "where.exe" : "which";
  const res = spawnSync(finder, [name], { encoding: "utf8", windowsHide: true });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && existsSync(first)) return first;
  }
  if (isWin) {
    const winGetLink = join(homedir(), "AppData", "Local", "Microsoft", "WinGet", "Links", `${name}.exe`);
    if (existsSync(winGetLink)) return winGetLink;
  }
  return null;
}

const FFMPEG_BIN = findExecutable("ffmpeg");
const FFPROBE_BIN = findExecutable("ffprobe");
const YTDLP_BIN = findExecutable("yt-dlp");

function detectFfmpegVersion() {
  if (!FFMPEG_BIN) return "";
  try {
    const res = spawnSync(FFMPEG_BIN, ["-version"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const m = /ffmpeg version ([^\s]+)/i.exec(res.stdout || "");
    return m ? m[1] : "detected";
  } catch {
    return "";
  }
}

function detectHwEncoders() {
  if (!FFMPEG_BIN) return [];
  const candidates = ["h264_nvenc", "hevc_nvenc", "av1_nvenc", "h264_qsv", "hevc_qsv", "h264_amf"];
  try {
    const res = spawnSync(FFMPEG_BIN, ["-hide_banner", "-encoders"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    const text = res.stdout || "";
    return candidates.filter((enc) => new RegExp(`\\b${enc}\\b`).test(text));
  } catch {
    return [];
  }
}

function detectYtDlpVersion() {
  if (!YTDLP_BIN) return "";
  try {
    const res = spawnSync(YTDLP_BIN, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 4000 });
    return (res.stdout || "").trim().split(/\r?\n/)[0] || "";
  } catch {
    return "";
  }
}

const FFMPEG_VERSION = detectFfmpegVersion();
const HW_ENCODERS = detectHwEncoders();
const YTDLP_VERSION = detectYtDlpVersion();

function buildFfmpegHeaders(headers = {}) {
  const lines = [];
  if (headers.referer) lines.push(`Referer: ${headers.referer}`);
  if (headers.origin) lines.push(`Origin: ${headers.origin}`);
  if (headers.userAgent) lines.push(`User-Agent: ${headers.userAgent}`);
  return lines.length ? lines.join("\r\n") + "\r\n" : "";
}

function parseTimeStrToSeconds(str) {
  if (!str) return 0;
  const parts = String(str).trim().split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function sanitizeRelativeOutput(rel) {
  const cleaned = String(rel || "streamforge_output.mp4")
    .replace(/\\/g, "/")
    .split("/")
    .map((seg) => seg.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim())
    .filter((seg) => seg && seg !== "." && seg !== "..");
  return cleaned.length ? join(...cleaned) : "streamforge_output.mp4";
}

function ensureUniquePath(targetPath) {
  if (!existsSync(targetPath)) return targetPath;
  const dir = dirname(targetPath);
  const name = basename(targetPath);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; i < 999; i++) {
    const candidate = join(dir, `${stem} (${i})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  return join(dir, `${stem}_${Date.now()}${ext}`);
}

function probeUrlDuration(url, headers = {}) {
  return new Promise((resolveProbe) => {
    if (!FFPROBE_BIN) return resolveProbe(null);
    const args = ["-v", "error", "-print_format", "json", "-show_format", "-show_streams"];
    const hdr = buildFfmpegHeaders(headers);
    if (hdr && /^https?:/i.test(url)) args.push("-headers", hdr);
    args.push(url);

    let out = "";
    const proc = spawn(FFPROBE_BIN, args, { windowsHide: true });
    proc.stdout.on("data", (d) => (out += d.toString("utf8")));
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolveProbe(null);
    }, 10000);
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolveProbe(null);
      try {
        resolveProbe(JSON.parse(out));
      } catch {
        resolveProbe(null);
      }
    });
    proc.on("error", () => {
      clearTimeout(timer);
      resolveProbe(null);
    });
  });
}

async function handlePing(msg) {
  sendMessage({
    requestId: msg.requestId,
    ok: true,
    hostVersion: HOST_VERSION,
    ffmpegAvailable: Boolean(FFMPEG_BIN),
    ffmpegVersion: FFMPEG_VERSION,
    ffprobeAvailable: Boolean(FFPROBE_BIN),
    hwEncoders: HW_ENCODERS,
    ytDlpAvailable: Boolean(YTDLP_BIN),
    ytDlpVersion: YTDLP_VERSION,
    downloadsDir: DEFAULT_DOWNLOADS_DIR,
  });
}

async function handleProbe(msg) {
  if (!FFPROBE_BIN) {
    return sendMessage({ requestId: msg.requestId, ok: false, error: "ffprobe not found on system" });
  }
  const probe = await probeUrlDuration(msg.url, msg.headers);
  if (!probe) {
    return sendMessage({ requestId: msg.requestId, ok: false, error: "Failed to probe media" });
  }
  sendMessage({ requestId: msg.requestId, ok: true, probe });
}

async function handleDownload(msg) {
  if (!FFMPEG_BIN) {
    return sendMessage({ requestId: msg.requestId, ok: false, error: "ffmpeg not found on system" });
  }
  const {
    jobId,
    url,
    audioUrl = "",
    subtitleUrl = "",
    format = "mp4",
    trimStart = "",
    trimEnd = "",
    preciseTrim = false,
    preferHwAccel = true,
    normalizeAudio = false,
    headers = {},
    outputRelative = "",
    outputDir = "",
  } = msg;

  if (!jobId || !url) {
    return sendMessage({ requestId: msg.requestId, ok: false, error: "Missing jobId or url" });
  }

  const baseDir = outputDir ? resolve(outputDir) : DEFAULT_DOWNLOADS_DIR;
  const relPath = sanitizeRelativeOutput(outputRelative || `streamforge_${Date.now()}.${format}`);
  const finalPath = ensureUniquePath(join(baseDir, relPath));
  mkdirSync(dirname(finalPath), { recursive: true });

  // Acknowledge start immediately so Chrome doesn't timeout while FFmpeg runs
  sendMessage({ requestId: msg.requestId, ok: true, jobId, outputPath: finalPath });

  const hdr = buildFfmpegHeaders(headers);
  const ext = String(format || "mp4").toLowerCase();
  const isRemote = (u) => /^https?:/i.test(u);

  // Measure duration for progress % calculation
  let totalDurationSec = 0;
  const probe = await probeUrlDuration(url, headers);
  if (pendingCancelled.delete(jobId)) {
    return;
  }
  if (probe?.format?.duration) {
    totalDurationSec = parseFloat(probe.format.duration) || 0;
  }
  if (trimStart && trimEnd) {
    const startS = parseTimeStrToSeconds(trimStart);
    const endS = parseTimeStrToSeconds(trimEnd);
    if (endS > startS) totalDurationSec = endS - startS;
  } else if (trimStart && totalDurationSec > 0) {
    totalDurationSec = Math.max(0.5, totalDurationSec - parseTimeStrToSeconds(trimStart));
  } else if (trimEnd && totalDurationSec > 0) {
    totalDurationSec = Math.min(totalDurationSec, parseTimeStrToSeconds(trimEnd));
  }

  const args = ["-y", "-hide_banner", "-loglevel", "error", "-progress", "pipe:1", "-nostats"];

  if (trimStart) args.push("-ss", String(trimStart));
  if (hdr && isRemote(url)) args.push("-headers", hdr);
  args.push("-i", url);

  if (audioUrl) {
    if (trimStart) args.push("-ss", String(trimStart));
    if (hdr && isRemote(audioUrl)) args.push("-headers", hdr);
    args.push("-i", audioUrl);
  }
  if (subtitleUrl) {
    if (hdr && isRemote(subtitleUrl)) args.push("-headers", hdr);
    args.push("-i", subtitleUrl);
  }

  if (trimEnd) {
    if (trimStart) {
      const span = parseTimeStrToSeconds(trimEnd) - parseTimeStrToSeconds(trimStart);
      if (span > 0) args.push("-t", String(span));
    } else {
      args.push("-to", String(trimEnd));
    }
  }

  if (audioUrl) {
    args.push("-map", "0:v:0", "-map", "1:a:0");
  }
  if (subtitleUrl && (ext === "mkv" || ext === "mp4")) {
    args.push("-map", `${audioUrl ? 2 : 1}:s:0`);
    args.push("-c:s", ext === "mp4" ? "mov_text" : "copy");
  }

  if (ext === "mp3") {
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-vn", "-c:a", "libmp3lame", "-q:a", "2");
  } else if (ext === "flac") {
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-vn", "-c:a", "flac");
  } else if (ext === "wav") {
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-vn", "-c:a", "pcm_s16le");
  } else if (ext === "opus") {
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-vn", "-c:a", "libopus", "-b:a", "128k");
  } else if (ext === "m4a") {
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-vn", "-c:a", "aac", "-b:a", "192k");
  } else if (ext === "mp4_nvenc") {
    args.push("-c:v", HW_ENCODERS.includes("h264_nvenc") ? "h264_nvenc" : "libx264", "-cq", "20", "-c:a", "aac", "-b:a", "192k");
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-movflags", "+faststart");
  } else if (ext === "hevc_nvenc") {
    args.push("-c:v", HW_ENCODERS.includes("hevc_nvenc") ? "hevc_nvenc" : "libx265", "-cq", "22", "-c:a", "aac", "-b:a", "192k");
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-movflags", "+faststart");
  } else if (ext === "av1_nvenc") {
    args.push("-c:v", HW_ENCODERS.includes("av1_nvenc") ? "av1_nvenc" : "libsvtav1", "-cq", "28", "-c:a", "libopus", "-b:a", "128k");
    if (normalizeAudio) args.push("-af", "loudnorm");
  } else if (ext === "webm") {
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-c:v", "libvpx-vp9", "-crf", "30", "-b:v", "0", "-c:a", "libopus");
  } else if (ext === "gif") {
    args.push(
      "-vf",
      "fps=12,scale='min(720,iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
      "-loop",
      "0"
    );
  } else if (preciseTrim && (trimStart || trimEnd)) {
    const useNvenc = preferHwAccel && HW_ENCODERS.includes("h264_nvenc");
    args.push("-c:v", useNvenc ? "h264_nvenc" : "libx264", useNvenc ? "-cq" : "-crf", "18");
    if (normalizeAudio) args.push("-af", "loudnorm");
    args.push("-c:a", "aac", "-b:a", "192k");
    if (ext === "mp4" || ext === "mov") args.push("-movflags", "+faststart");
  } else if (normalizeAudio) {
    args.push("-c:v", "copy", "-af", "loudnorm", "-c:a", "aac", "-b:a", "192k");
    if (ext === "mp4" || ext === "mov") args.push("-movflags", "+faststart");
  } else {
    args.push("-c:v", "copy", "-c:a", "copy");
    if (ext === "mp4" || ext === "mov") {
      args.push("-movflags", "+faststart");
    }
  }

  args.push(finalPath);

  const proc = spawn(FFMPEG_BIN, args, { windowsHide: true });
  const jobState = { proc, outputPath: finalPath, cancelled: false };
  activeJobs.set(jobId, jobState);

  const startedAt = Date.now();
  let stderrBuf = "";
  let progressBuf = "";
  let currentBytes = 0;
  let currentOutTimeSec = 0;

  proc.stdout.on("data", (chunk) => {
    progressBuf += chunk.toString("utf8");
    const lines = progressBuf.split(/\r?\n/);
    progressBuf = lines.pop() || "";

    for (const line of lines) {
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (key === "total_size") currentBytes = parseInt(val, 10) || currentBytes;
      else if (key === "out_time_ms") currentOutTimeSec = (parseInt(val, 10) || 0) / 1_000_000;
      else if (key === "progress") {
        const elapsed = Math.max(0.1, (Date.now() - startedAt) / 1000);
        const speedBps = currentBytes / elapsed;
        const percent = totalDurationSec > 0
          ? Math.min(99, Math.round((currentOutTimeSec / totalDurationSec) * 100))
          : 0;
        const etaSeconds = totalDurationSec > 0 && currentOutTimeSec > 0.2
          ? Math.max(0, Math.round(((totalDurationSec - currentOutTimeSec) / currentOutTimeSec) * elapsed))
          : 0;
        sendMessage({
          event: "progress",
          jobId,
          phase: val === "end" ? "muxing" : "fetching",
          percent,
          downloadedBytes: currentBytes,
          speedBps,
          elapsedSeconds: Math.round(elapsed),
          etaSeconds,
        });
      }
    }
  });

  proc.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
  });

  proc.on("close", (code) => {
    activeJobs.delete(jobId);
    if (jobState.cancelled) {
      try {
        if (existsSync(finalPath)) rmSync(finalPath, { force: true });
      } catch {
        // ignore
      }
      return;
    }
    if (code === 0 && existsSync(finalPath)) {
      const sizeBytes = statSync(finalPath).size;
      sendMessage({
        event: "complete",
        jobId,
        outputPath: finalPath,
        filename: basename(finalPath),
        sizeBytes,
      });
    } else {
      sendMessage({
        event: "error",
        jobId,
        error: stderrBuf.trim() || `ffmpeg exited with code ${code}`,
      });
    }
  });

  proc.on("error", (err) => {
    activeJobs.delete(jobId);
    sendMessage({ event: "error", jobId, error: err?.message || "Failed to launch ffmpeg" });
  });
}

function handleCancel(msg) {
  const job = activeJobs.get(msg.jobId);
  if (job) {
    job.cancelled = true;
    try {
      job.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  } else if (msg.jobId) {
    pendingCancelled.add(msg.jobId);
    setTimeout(() => pendingCancelled.delete(msg.jobId), 30000);
  }
  sendMessage({ requestId: msg.requestId, ok: true });
}

function handleOpenFolder(msg) {
  const target = msg.filePath;
  if (!target || !existsSync(target)) {
    return sendMessage({ requestId: msg.requestId, ok: false, error: "File not found" });
  }
  if (process.platform === "win32") {
    spawn("explorer.exe", [`/select,${target}`], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", ["-R", target], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("xdg-open", [dirname(target)], { detached: true, stdio: "ignore" }).unref();
  }
  sendMessage({ requestId: msg.requestId, ok: true });
}

async function dispatch(msg) {
  try {
    switch (msg?.action) {
      case "ping":
        await handlePing(msg);
        break;
      case "probe":
        await handleProbe(msg);
        break;
      case "download":
        await handleDownload(msg);
        break;
      case "cancel":
        handleCancel(msg);
        break;
      case "open_folder":
        handleOpenFolder(msg);
        break;
      default:
        sendMessage({ requestId: msg?.requestId, ok: false, error: `Unknown action: ${msg?.action}` });
    }
  } catch (err) {
    logErr("dispatch error:", err?.stack || err);
    sendMessage({ requestId: msg?.requestId, ok: false, error: err?.message || String(err) });
  }
}

// --- 4-byte LE Length-Prefixed Framing Reader ---
let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const msgLen = buffer.readUInt32LE(0);
    if (msgLen > 64 * 1024 * 1024) {
      logErr("Refusing oversized message:", msgLen);
      process.exit(1);
    }
    if (buffer.length < 4 + msgLen) break;
    const raw = buffer.subarray(4, 4 + msgLen).toString("utf8");
    buffer = buffer.subarray(4 + msgLen);
    try {
      const msg = JSON.parse(raw);
      dispatch(msg);
    } catch (err) {
      logErr("Invalid JSON message:", err?.message || err);
    }
  }
});

process.stdin.on("end", () => {
  for (const job of activeJobs.values()) {
    job.cancelled = true;
    try {
      job.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  process.exit(0);
});
