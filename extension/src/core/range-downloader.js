/**
 * Multi-connection HTTP Range Turbo Downloader (zero dependencies).
 * Works identically inside Chrome MV3 Offscreen Document and Node.js >= 20.
 * Emits compressed per-chunk heatmap states (0=pending, 1=active, 2=done, 3=error)
 * and rolling throughput speed samples for UI sparklines.
 */

export function compressChunkStates(states, maxCells = 48) {
  if (!states.length) return [];
  if (states.length <= maxCells) return states.slice();
  const out = new Array(maxCells).fill(0);
  const ratio = states.length / maxCells;
  for (let i = 0; i < maxCells; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(states.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let hasErr = false;
    let hasActive = false;
    let doneCount = 0;
    for (let j = start; j < end; j++) {
      if (states[j] === 3) hasErr = true;
      else if (states[j] === 1) hasActive = true;
      else if (states[j] === 2) doneCount++;
    }
    if (hasErr) out[i] = 3;
    else if (hasActive) out[i] = 1;
    else if (doneCount === end - start) out[i] = 2;
    else if (doneCount > 0) out[i] = 1;
  }
  return out;
}

export async function probeRangeSupport(url, { headers = {}, signal, fetchFn = fetch } = {}) {
  try {
    const res = await fetchFn(url, { method: "HEAD", headers, credentials: "include", signal });
    if (res.ok) {
      const acceptRanges = (res.headers.get("accept-ranges") || "").toLowerCase();
      const totalBytes = parseInt(res.headers.get("content-length") || "0", 10) || 0;
      const contentType = (res.headers.get("content-type") || "").split(";")[0].trim();
      return {
        supported: acceptRanges.includes("bytes") && totalBytes > 0,
        totalBytes,
        contentType,
      };
    }
  } catch {
    // Some servers reject HEAD — fall back to a 1-byte Range GET probe
  }

  const res = await fetchFn(url, {
    method: "GET",
    headers: { ...headers, Range: "bytes=0-0" },
    credentials: "include",
    signal,
  });
  if (res.status === 206) {
    const rangeHdr = res.headers.get("content-range") || "";
    const m = /\/(\d+)/.exec(rangeHdr);
    const totalBytes = m ? parseInt(m[1], 10) : 0;
    const contentType = (res.headers.get("content-type") || "").split(";")[0].trim();
    return { supported: totalBytes > 0, totalBytes, contentType };
  }
  const totalBytes = parseInt(res.headers.get("content-length") || "0", 10) || 0;
  const contentType = (res.headers.get("content-type") || "").split(";")[0].trim();
  return { supported: false, totalBytes, contentType };
}

export async function downloadHttpRange(
  url,
  {
    connections = 4,
    minChunkSize = 512 * 1024,
    maxChunkSize = 2 * 1024 * 1024,
    retries = 3,
    headers = {},
    signal = undefined,
    fetchFn = fetch,
    waitIfPaused = async () => {},
    onProgress = () => {},
  } = {}
) {
  const probe = await probeRangeSupport(url, { headers, signal, fetchFn });
  const startedAt = Date.now();
  const speedHistory = [];

  const pushSpeed = (bps) => {
    speedHistory.push(Math.round(bps));
    if (speedHistory.length > 30) speedHistory.shift();
  };

  // Single-stream fallback when server doesn't advertise Range support or file is small
  if (!probe.supported || probe.totalBytes < minChunkSize) {
    const res = await fetchFn(url, { method: "GET", headers, credentials: "include", signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000);
    pushSpeed(bytes.byteLength / elapsed);
    onProgress({
      percent: 95,
      downloadedBytes: bytes.byteLength,
      totalBytes: bytes.byteLength,
      speedBps: bytes.byteLength / elapsed,
      etaSeconds: 0,
      segmentsDone: 1,
      segmentsTotal: 1,
      chunkStates: [2],
      speedHistory: speedHistory.slice(),
    });
    return {
      parts: [bytes],
      totalBytes: bytes.byteLength,
      contentType: probe.contentType || "application/octet-stream",
      usedRange: false,
      chunkCount: 1,
    };
  }

  const totalBytes = probe.totalBytes;
  const targetChunks = Math.max(connections, Math.ceil(totalBytes / maxChunkSize));
  const chunkCount = Math.min(256, Math.max(1, targetChunks));
  const chunkSize = Math.ceil(totalBytes / chunkCount);

  const chunks = [];
  for (let i = 0; i < chunkCount; i++) {
    const start = i * chunkSize;
    if (start >= totalBytes) break;
    const end = Math.min(totalBytes - 1, start + chunkSize - 1);
    chunks.push({ index: i, start, end });
  }

  const parts = new Array(chunks.length);
  const chunkStates = new Array(chunks.length).fill(0);
  let downloadedBytes = 0;
  let doneCount = 0;
  let cursor = 0;
  let lastEmit = 0;

  const emitProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 120 && doneCount < chunks.length) return;
    lastEmit = now;
    const elapsed = Math.max(0.05, (now - startedAt) / 1000);
    const speedBps = downloadedBytes / elapsed;
    pushSpeed(speedBps);
    const remaining = Math.max(0, totalBytes - downloadedBytes);
    onProgress({
      percent: Math.min(95, Math.round((downloadedBytes / totalBytes) * 95)),
      downloadedBytes,
      totalBytes,
      speedBps,
      etaSeconds: speedBps > 0 ? Math.round(remaining / speedBps) : 0,
      segmentsDone: doneCount,
      segmentsTotal: chunks.length,
      chunkStates: compressChunkStates(chunkStates, 48),
      speedHistory: speedHistory.slice(),
    });
  };

  const workers = Array.from({ length: Math.min(Math.max(1, connections), chunks.length) }, async () => {
    while (true) {
      await waitIfPaused();
      const idx = cursor++;
      if (idx >= chunks.length) break;
      const chunk = chunks[idx];
      chunkStates[idx] = 1;
      emitProgress();

      let lastErr = null;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await fetchFn(url, {
            method: "GET",
            headers: { ...headers, Range: `bytes=${chunk.start}-${chunk.end}` },
            credentials: "include",
            signal,
          });
          if (res.status !== 206 && res.status !== 200) {
            throw new Error(`HTTP ${res.status} on byte range ${chunk.start}-${chunk.end}`);
          }
          let buf = new Uint8Array(await res.arrayBuffer());
          if (res.status === 200 && chunks.length > 1) {
            if (buf.byteLength >= chunk.end + 1) {
              buf = buf.slice(chunk.start, chunk.end + 1);
            } else if (chunk.start > 0) {
              throw new Error(`Server ignored Range header (HTTP 200, ${buf.byteLength} B)`);
            }
          }
          parts[idx] = buf;
          downloadedBytes += buf.byteLength;
          doneCount++;
          chunkStates[idx] = 2;
          emitProgress(doneCount === chunks.length);
          lastErr = null;
          break;
        } catch (err) {
          if (err?.name === "AbortError" || signal?.aborted) throw err;
          lastErr = err;
          if (attempt < retries) {
            await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt)));
          }
        }
      }
      if (lastErr) {
        chunkStates[idx] = 3;
        emitProgress(true);
        throw lastErr;
      }
    }
  });

  await Promise.all(workers);

  return {
    parts,
    totalBytes: downloadedBytes,
    contentType: probe.contentType || "application/octet-stream",
    usedRange: true,
    chunkCount: chunks.length,
  };
}
