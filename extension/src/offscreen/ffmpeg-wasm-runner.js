/**
 * Zero-install, 100% locally bundled FFmpeg WebAssembly runner (@ffmpeg/core 0.12.10).
 * Runs inside the MV3 Offscreen Document with CSP `script-src 'self' 'wasm-unsafe-eval'`.
 * Zero remote code, zero CDN fetches, single-threaded (no SharedArrayBuffer required).
 */

export const MAX_WASM_INPUT_BYTES = 256 * 1024 * 1024; // 256 MB safe browser heap ceiling

const FORMAT_MIME = {
  mp4: "video/mp4",
  m4a: "audio/mp4",
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  webm: "video/webm",
  gif: "image/gif",
  mp3: "audio/mpeg",
  flac: "audio/flac",
  wav: "audio/wav",
  opus: "audio/ogg; codecs=opus",
};

let corePromise = null;
let wasmQueue = Promise.resolve();

async function getCore() {
  if (!corePromise) {
    corePromise = (async () => {
      const jsUrl = chrome.runtime.getURL("vendor/ffmpeg/ffmpeg-core.js");
      const wasmUrl = chrome.runtime.getURL("vendor/ffmpeg/ffmpeg-core.wasm");
      const [{ default: createFFmpegCore }, wasmResp] = await Promise.all([
        import(jsUrl),
        fetch(wasmUrl),
      ]);
      if (!wasmResp.ok) {
        throw new Error(`Failed to load bundled ffmpeg-core.wasm (HTTP ${wasmResp.status})`);
      }
      const wasmBinary = new Uint8Array(await wasmResp.arrayBuffer());
      return createFFmpegCore({ wasmBinary });
    })().catch((err) => {
      corePromise = null;
      throw err;
    });
  }
  return corePromise;
}

export function buildWasmArgs({
  inName,
  outName,
  format = "mp4",
  trimStartSec = null,
  trimEndSec = null,
  preciseTrim = false,
  normalizeAudio = false,
}) {
  const fmt = String(format || "mp4").toLowerCase();
  const hasStart = typeof trimStartSec === "number" && Number.isFinite(trimStartSec) && trimStartSec > 0;
  const hasEnd = typeof trimEndSec === "number" && Number.isFinite(trimEndSec) && trimEndSec > (hasStart ? trimStartSec : 0);

  const args = ["-hide_banner", "-loglevel", "error"];
  if (hasStart) args.push("-ss", trimStartSec.toFixed(3));
  args.push("-i", inName);
  if (hasEnd) {
    const dur = hasStart ? trimEndSec - trimStartSec : trimEndSec;
    args.push("-t", Math.max(0.1, dur).toFixed(3));
  }

  const audioFilters = [];
  if (normalizeAudio) audioFilters.push("loudnorm=I=-16:TP=-1.5:LRA=11");

  if (fmt === "gif") {
    args.push(
      "-vf",
      "fps=12,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3",
      "-loop",
      "0",
      "-f",
      "gif"
    );
  } else if (fmt === "mp3") {
    args.push("-vn", "-c:a", "libmp3lame", "-q:a", "2");
    if (audioFilters.length) args.push("-af", audioFilters.join(","));
    args.push("-f", "mp3");
  } else if (fmt === "flac") {
    args.push("-vn", "-c:a", "flac");
    if (audioFilters.length) args.push("-af", audioFilters.join(","));
    args.push("-f", "flac");
  } else if (fmt === "wav") {
    args.push("-vn", "-c:a", "pcm_s16le");
    if (audioFilters.length) args.push("-af", audioFilters.join(","));
    args.push("-f", "wav");
  } else if (fmt === "opus") {
    args.push("-vn", "-c:a", "opus", "-strict", "-2", "-b:a", "128k");
    if (audioFilters.length) args.push("-af", audioFilters.join(","));
    args.push("-f", "ogg");
  } else if (fmt === "m4a") {
    args.push("-vn");
    if (audioFilters.length || preciseTrim) {
      args.push("-c:a", "aac", "-b:a", "192k");
      if (audioFilters.length) args.push("-af", audioFilters.join(","));
    } else {
      args.push("-c:a", "copy");
    }
    args.push("-f", "ipod");
  } else if (fmt === "webm") {
    args.push("-c:v", "libvpx", "-b:v", "1M", "-deadline", "realtime", "-cpu-used", "5", "-c:a", "libvorbis", "-q:a", "4");
    if (audioFilters.length) args.push("-af", audioFilters.join(","));
    args.push("-f", "webm");
  } else if (fmt === "mkv") {
    if (preciseTrim) {
      args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p");
    } else {
      args.push("-c:v", "copy");
    }
    if (audioFilters.length || preciseTrim) {
      args.push("-c:a", "aac", "-b:a", "160k");
      if (audioFilters.length) args.push("-af", audioFilters.join(","));
    } else {
      args.push("-c:a", "copy");
    }
    args.push("-f", "matroska");
  } else if (fmt === "mov") {
    if (preciseTrim) {
      args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p");
    } else {
      args.push("-c:v", "copy");
    }
    if (audioFilters.length || preciseTrim) {
      args.push("-c:a", "aac", "-b:a", "160k");
      if (audioFilters.length) args.push("-af", audioFilters.join(","));
    } else {
      args.push("-c:a", "copy");
    }
    args.push("-movflags", "+faststart", "-f", "mov");
  } else {
    // mp4 (trim / preciseTrim / loudnorm)
    if (preciseTrim) {
      args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p");
    } else {
      args.push("-c:v", "copy");
    }
    if (audioFilters.length || preciseTrim) {
      args.push("-c:a", "aac", "-b:a", "160k");
      if (audioFilters.length) args.push("-af", audioFilters.join(","));
    } else {
      args.push("-c:a", "copy");
    }
    args.push("-movflags", "+faststart", "-f", "mp4");
  }

  args.push(outName);
  return args;
}

export function getMimeForFormat(format = "mp4") {
  return FORMAT_MIME[String(format || "mp4").toLowerCase()] || "application/octet-stream";
}

export function needsWasmPostProcess(wp) {
  if (!wp) return false;
  const fmt = String(wp.format || "mp4").toLowerCase();
  if (!["mp4", "m4a"].includes(fmt)) return true;
  if (wp.preciseTrim || wp.normalizeAudio) return true;
  if (typeof wp.trimStartSec === "number" && wp.trimStartSec > 0) return true;
  if (typeof wp.trimEndSec === "number" && wp.trimEndSec > 0) return true;
  return false;
}

/**
 * Runs a single FFmpeg WASM transcode/remux/trim/loudnorm job inside the
 * serialized single-threaded Emscripten core.
 */
export function runFfmpegWasm(inputBytes, options = {}, { onProgress = null, signal = null } = {}) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  if (bytes.byteLength > MAX_WASM_INPUT_BYTES) {
    return Promise.reject(
      new Error(
        `COMPANION_REQUIRED: Input (${Math.round(bytes.byteLength / 1048576)} MB) exceeds the 256 MB in-browser WASM limit. Install the free local FFmpeg Companion.`
      )
    );
  }

  const jobTask = async () => {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    const core = await getCore();
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");

    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const fmt = String(options.format || "mp4").toLowerCase();
    const inName = `in_${id}.mp4`;
    const outExt = fmt === "opus" ? "ogg" : fmt;
    const outName = `out_${id}.${outExt}`;

    const tailLogs = [];
    core.setLogger(({ message }) => {
      if (message) {
        tailLogs.push(message);
        if (tailLogs.length > 20) tailLogs.shift();
      }
    });
    core.setProgress(({ progress }) => {
      if (typeof onProgress === "function" && Number.isFinite(progress)) {
        const clamped = Math.max(0, Math.min(1, progress));
        onProgress(clamped);
      }
    });

    try {
      core.FS.writeFile(inName, bytes);
      const args = buildWasmArgs({
        inName,
        outName,
        format: fmt,
        trimStartSec: options.trimStartSec,
        trimEndSec: options.trimEndSec,
        preciseTrim: Boolean(options.preciseTrim),
        normalizeAudio: Boolean(options.normalizeAudio),
      });
      core.reset();
      let ret;
      try {
        ret = core.exec(...args);
      } catch (execErr) {
        if (execErr instanceof WebAssembly.RuntimeError || /memory access|unreachable/i.test(String(execErr?.message))) {
          corePromise = null;
        }
        throw execErr;
      }
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      if (ret !== 0) {
        throw new Error(`FFmpeg WASM exited with code ${ret}${tailLogs.length ? `: ${tailLogs.slice(-3).join(" | ")}` : ""}`);
      }
      const outBytes = core.FS.readFile(outName);
      // Clone out of Emscripten heap before unlinking
      return {
        bytes: new Uint8Array(outBytes),
        mime: getMimeForFormat(fmt),
      };
    } finally {
      try { core.FS.unlink(inName); } catch { /* ignore */ }
      try { core.FS.unlink(outName); } catch { /* ignore */ }
      core.setLogger(() => {});
      core.setProgress(() => {});
    }
  };

  const next = wasmQueue.then(jobTask, jobTask);
  wasmQueue = next.catch(() => {});
  return next;
}

/**
 * Merges separate video and audio buffers (including non-fragmented progressive MP4/M4A)
 * using the bundled single-threaded FFmpeg WASM core.
 */
export function mergeTracksWithFfmpegWasm(
  videoBytes,
  audioBytes,
  { format = "mp4", normalizeAudio = false } = {},
  { onProgress = null, signal = null } = {}
) {
  const v = videoBytes instanceof Uint8Array ? videoBytes : new Uint8Array(videoBytes);
  const a = audioBytes instanceof Uint8Array ? audioBytes : new Uint8Array(audioBytes);
  const combined = v.byteLength + a.byteLength;
  if (combined > MAX_WASM_INPUT_BYTES) {
    return Promise.reject(
      new Error(
        `COMPANION_REQUIRED: Combined input (${Math.round(combined / 1048576)} MB) exceeds the 256 MB in-browser WASM limit. Install the free local FFmpeg Companion.`
      )
    );
  }

  const mergeTask = async () => {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    const core = await getCore();
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");

    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const fmt = String(format || "mp4").toLowerCase();
    const vName = `v_${id}.mp4`;
    const aName = `a_${id}.m4a`;
    const outName = `out_${id}.${fmt === "opus" ? "ogg" : fmt}`;

    const tailLogs = [];
    core.setLogger(({ message }) => {
      if (message) {
        tailLogs.push(message);
        if (tailLogs.length > 20) tailLogs.shift();
      }
    });
    core.setProgress(({ progress }) => {
      if (typeof onProgress === "function" && Number.isFinite(progress)) {
        onProgress(Math.max(0, Math.min(1, progress)));
      }
    });

    try {
      core.FS.writeFile(vName, v);
      core.FS.writeFile(aName, a);
      const args = ["-hide_banner", "-loglevel", "error", "-i", vName, "-i", aName, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy"];
      if (normalizeAudio) {
        args.push("-c:a", "aac", "-b:a", "160k", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11");
      } else {
        args.push("-c:a", "copy");
      }
      args.push("-shortest", "-movflags", "+faststart", "-f", fmt === "mkv" ? "matroska" : fmt, outName);

      core.reset();
      let ret;
      try {
        ret = core.exec(...args);
      } catch (execErr) {
        if (execErr instanceof WebAssembly.RuntimeError || /memory access|unreachable/i.test(String(execErr?.message))) {
          corePromise = null;
        }
        throw execErr;
      }
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      if (ret !== 0) {
        throw new Error(`FFmpeg WASM merge exited with code ${ret}${tailLogs.length ? `: ${tailLogs.slice(-3).join(" | ")}` : ""}`);
      }
      return {
        bytes: new Uint8Array(core.FS.readFile(outName)),
        mime: getMimeForFormat(fmt),
      };
    } finally {
      try { core.FS.unlink(vName); } catch { /* ignore */ }
      try { core.FS.unlink(aName); } catch { /* ignore */ }
      try { core.FS.unlink(outName); } catch { /* ignore */ }
      core.setLogger(() => {});
      core.setProgress(() => {});
    }
  };

  const next = wasmQueue.then(mergeTask, mergeTask);
  wasmQueue = next.catch(() => {});
  return next;
}

/**
 * Concatenates multiple fMP4 buffers (e.g. HLS discontinuity groups with distinct init maps)
 * using the bundled single-threaded FFmpeg WASM concat demuxer.
 * Tries fast stream-copy first, then falls back to H.264/AAC re-encode if SPS/PPS differ.
 */
export function concatBuffersWithFfmpegWasm(
  buffers,
  { format = "mp4" } = {},
  { onProgress = null, signal = null } = {}
) {
  const parts = (Array.isArray(buffers) ? buffers : []).map((b) =>
    b instanceof Uint8Array ? b : new Uint8Array(b)
  ).filter((b) => b.byteLength > 0);
  if (!parts.length) {
    return Promise.reject(new Error("No buffers provided for concat"));
  }
  const totalBytes = parts.reduce((acc, b) => acc + b.byteLength, 0);
  if (totalBytes > MAX_WASM_INPUT_BYTES) {
    return Promise.reject(
      new Error(
        `COMPANION_REQUIRED: Combined input (${Math.round(totalBytes / 1048576)} MB) exceeds the 256 MB in-browser WASM limit. Install the free local FFmpeg Companion.`
      )
    );
  }
  if (parts.length === 1) {
    return Promise.resolve({ bytes: new Uint8Array(parts[0]), mime: getMimeForFormat(format) });
  }

  const concatTask = async () => {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    const core = await getCore();
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");

    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const fmt = String(format || "mp4").toLowerCase();
    const partNames = [];
    const listName = `list_${id}.txt`;
    const outName = `out_${id}.${fmt === "opus" ? "ogg" : fmt}`;

    const tailLogs = [];
    core.setLogger(({ message }) => {
      if (message) {
        tailLogs.push(message);
        if (tailLogs.length > 20) tailLogs.shift();
      }
    });
    core.setProgress(({ progress }) => {
      if (typeof onProgress === "function" && Number.isFinite(progress)) {
        onProgress(Math.max(0, Math.min(1, progress)));
      }
    });

    try {
      const listLines = [];
      for (let i = 0; i < parts.length; i++) {
        const name = `p_${id}_${i}.mp4`;
        partNames.push(name);
        core.FS.writeFile(name, parts[i]);
        listLines.push(`file '${name}'`);
      }
      core.FS.writeFile(listName, new TextEncoder().encode(listLines.join("\n") + "\n"));

      const execSafe = (args) => {
        core.reset();
        try {
          return core.exec(...args);
        } catch (execErr) {
          if (execErr instanceof WebAssembly.RuntimeError || /memory access|unreachable/i.test(String(execErr?.message))) {
            corePromise = null;
          }
          throw execErr;
        }
      };

      const copyArgs = [
        "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-safe", "0", "-i", listName,
        "-c", "copy", "-movflags", "+faststart", "-f", "mp4", outName,
      ];
      let ret = execSafe(copyArgs);
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");

      if (ret !== 0) {
        try { core.FS.unlink(outName); } catch { /* ignore */ }
        tailLogs.length = 0;
        const reencodeArgs = [
          "-hide_banner", "-loglevel", "error",
          "-f", "concat", "-safe", "0", "-i", listName,
          "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "160k",
          "-movflags", "+faststart", "-f", "mp4", outName,
        ];
        ret = execSafe(reencodeArgs);
        if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      }

      if (ret !== 0) {
        throw new Error(`FFmpeg WASM concat exited with code ${ret}${tailLogs.length ? `: ${tailLogs.slice(-3).join(" | ")}` : ""}`);
      }
      return {
        bytes: new Uint8Array(core.FS.readFile(outName)),
        mime: getMimeForFormat(fmt),
      };
    } finally {
      for (const name of partNames) {
        try { core.FS.unlink(name); } catch { /* ignore */ }
      }
      try { core.FS.unlink(listName); } catch { /* ignore */ }
      try { core.FS.unlink(outName); } catch { /* ignore */ }
      core.setLogger(() => {});
      core.setProgress(() => {});
    }
  };

  const next = wasmQueue.then(concatTask, concatTask);
  wasmQueue = next.catch(() => {});
  return next;
}
