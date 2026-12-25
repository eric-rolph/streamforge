/**
 * Generates copy-ready ffmpeg, curl, and yt-dlp CLI commands with exact headers,
 * trim points, optional loudness normalization, GPU targets, and POSIX/PowerShell quoting.
 */

function quoteArg(value, shell = "posix") {
  const s = String(value ?? "");
  if (shell === "powershell") {
    return `'${s.replace(/'/g, "''")}'`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function buildHeaderLines(headers = {}) {
  const lines = [];
  if (headers.referer) lines.push(`Referer: ${headers.referer}`);
  if (headers.origin) lines.push(`Origin: ${headers.origin}`);
  if (headers.userAgent) lines.push(`User-Agent: ${headers.userAgent}`);
  return lines;
}

export function buildFfmpegCommand(item, options = {}) {
  const shell = options.shell || "posix";
  const url = options.variantUrl || item.url || "";
  const fmt = String(options.format || "mp4").toLowerCase();
  const outExt =
    fmt === "mp4_nvenc" || fmt === "hevc_nvenc" ? "mp4" : fmt === "av1_nvenc" ? "mkv" : fmt;
  const stem = (item.title || "streamforge_video").replace(/[^\w.-]+/g, "_");
  const output = options.filename || `${stem}.${outExt}`;
  const headers = item.headers || {};
  const headerLines = buildHeaderLines(headers);

  const args = ["ffmpeg", "-y"];
  if (options.trimStart) {
    args.push("-ss", quoteArg(options.trimStart, shell));
  }
  if (headerLines.length) {
    args.push("-headers", quoteArg(headerLines.join("\r\n") + "\r\n", shell));
  }
  args.push("-i", quoteArg(url, shell));

  if (options.audioUrl) {
    if (options.trimStart) args.push("-ss", quoteArg(options.trimStart, shell));
    if (headerLines.length) args.push("-headers", quoteArg(headerLines.join("\r\n") + "\r\n", shell));
    args.push("-i", quoteArg(options.audioUrl, shell));
    args.push("-map", "0:v:0", "-map", "1:a:0");
  }
  if (options.trimEnd) {
    args.push("-to", quoteArg(options.trimEnd, shell));
  }

  const norm = options.normalizeAudio ? ["-af", "loudnorm"] : [];
  if (fmt === "mp3") {
    args.push(...norm, "-vn", "-c:a", "libmp3lame", "-q:a", "2");
  } else if (fmt === "flac") {
    args.push(...norm, "-vn", "-c:a", "flac");
  } else if (fmt === "wav") {
    args.push(...norm, "-vn", "-c:a", "pcm_s16le");
  } else if (fmt === "opus") {
    args.push(...norm, "-vn", "-c:a", "libopus", "-b:a", "128k");
  } else if (fmt === "m4a") {
    args.push(...norm, "-vn", "-c:a", "aac", "-b:a", "192k");
  } else if (fmt === "mp4_nvenc") {
    args.push("-c:v", "h264_nvenc", "-cq", "20", ...norm, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart");
  } else if (fmt === "hevc_nvenc") {
    args.push("-c:v", "hevc_nvenc", "-cq", "22", ...norm, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart");
  } else if (fmt === "av1_nvenc") {
    args.push("-c:v", "av1_nvenc", "-cq", "28", ...norm, "-c:a", "libopus", "-b:a", "128k");
  } else if (fmt === "webm") {
    args.push("-c:v", "libvpx-vp9", "-crf", "30", "-b:v", "0", ...norm, "-c:a", "libopus");
  } else if (fmt === "gif") {
    args.push(
      "-vf",
      quoteArg("fps=12,scale='min(720,iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse", shell),
      "-loop",
      "0"
    );
  } else if (options.normalizeAudio) {
    args.push("-c:v", "copy", ...norm, "-c:a", "aac", "-b:a", "192k");
    if (outExt === "mp4" || outExt === "mov") args.push("-movflags", "+faststart");
  } else {
    args.push("-c", "copy");
    if (outExt === "mp4" || outExt === "mov") args.push("-movflags", "+faststart");
  }

  args.push(quoteArg(output, shell));
  return args.join(" ");
}

export function buildCurlCommand(item, options = {}) {
  const shell = options.shell || "posix";
  const url = options.variantUrl || item.url || "";
  const output = options.filename || "media.mp4";
  const headers = item.headers || {};
  const cmd = shell === "powershell" ? "curl.exe" : "curl";
  const args = [cmd, "-L", "--fail"];

  for (const line of buildHeaderLines(headers)) {
    args.push("-H", quoteArg(line, shell));
  }
  args.push("-o", quoteArg(output, shell), quoteArg(url, shell));
  return args.join(" ");
}

export function buildYtDlpCommand(item, options = {}) {
  const shell = options.shell || "posix";
  const url = options.usePageUrl ? item.pageUrl || item.url : options.variantUrl || item.url;
  const headers = item.headers || {};
  const args = ["yt-dlp"];

  for (const line of buildHeaderLines(headers)) {
    args.push("--add-header", quoteArg(line, shell));
  }
  if (options.format === "mp3") {
    args.push("-x", "--audio-format", "mp3");
  } else if (options.format === "flac") {
    args.push("-x", "--audio-format", "flac");
  } else if (options.format === "opus") {
    args.push("-x", "--audio-format", "opus");
  } else if (options.format === "m4a") {
    args.push("-f", quoteArg("bestaudio[ext=m4a]/bestaudio", shell));
  } else {
    args.push("-f", quoteArg("bv*+ba/b", shell), "--merge-output-format", "mp4");
  }
  if (options.trimStart || options.trimEnd) {
    args.push("--download-sections", quoteArg(`*${options.trimStart || "0"}-${options.trimEnd || "inf"}`, shell));
  }
  args.push(quoteArg(url, shell));
  return args.join(" ");
}
