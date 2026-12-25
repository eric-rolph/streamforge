/**
 * Pure WebCrypto AES-128-CBC decryptor for non-DRM HLS streams (RFC 8216).
 * Works identically in Chrome MV3 Offscreen/SW and Node.js >= 20.
 */

export function parseHexIv(ivHex) {
  const clean = String(ivHex || "").trim().replace(/^0x/i, "").padStart(32, "0");
  if (clean.length !== 32 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error(`Invalid AES-128 IV: ${ivHex}`);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function sequenceToIv(mediaSequence) {
  const iv = new Uint8Array(16);
  let seq = BigInt(Math.max(0, Math.floor(Number(mediaSequence) || 0)));
  for (let i = 15; i >= 0 && seq > 0n; i--) {
    iv[i] = Number(seq & 0xffn);
    seq >>= 8n;
  }
  return iv;
}

export async function decryptAes128Segment(encryptedBytes, keyBytes, ivOrSequence = 0) {
  const data = encryptedBytes instanceof Uint8Array ? encryptedBytes : new Uint8Array(encryptedBytes);
  const rawKey = keyBytes instanceof Uint8Array ? keyBytes : new Uint8Array(keyBytes);
  if (rawKey.byteLength !== 16) {
    throw new Error(`AES-128 key must be 16 bytes (got ${rawKey.byteLength})`);
  }

  let iv;
  if (ivOrSequence instanceof Uint8Array && ivOrSequence.byteLength === 16) {
    iv = ivOrSequence;
  } else if (typeof ivOrSequence === "string" && ivOrSequence.trim()) {
    iv = parseHexIv(ivOrSequence);
  } else {
    iv = sequenceToIv(ivOrSequence);
  }

  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "AES-CBC" },
    false,
    ["decrypt"]
  );
  const decrypted = await globalThis.crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, data);
  return new Uint8Array(decrypted);
}
