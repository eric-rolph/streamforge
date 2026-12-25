import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(__dirname, "../extension/icons");

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePngRgba(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay));
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const scale = size >= 32 ? 4 : 6; // supersample AA

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;

      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const u = (x + (sx + 0.5) / scale) / size; // 0..1
          const v = (y + (sy + 0.5) / scale) / size; // 0..1
          const cx = u - 0.5;
          const cy = v - 0.5;

          const bodySd = sdRoundedBox(cx, cy, 0.455, 0.455, 0.21);
          if (bodySd > 0) continue;

          // Base charcoal studio chassis (#14181E with subtle vertical sheen)
          let r = mix(28, 17, v);
          let g = mix(33, 21, v);
          let b = mix(41, 27, v);

          // Inner recessed border bevel
          const rimSd = sdRoundedBox(cx, cy, 0.435, 0.435, 0.19);
          if (rimSd > -0.022 && rimSd <= 0) {
            const topLight = clamp01(1 - v * 1.45);
            r = mix(r, 78, topLight * 0.45 + 0.12);
            g = mix(g, 89, topLight * 0.45 + 0.12);
            b = mix(b, 104, topLight * 0.45 + 0.12);
          }

          // Broadcast Amber forged chevron + stem + horizontal deck bar (#F09A1A -> #FFB845)
          const stroke = size <= 20 ? 0.068 : 0.056;
          const stemSd = sdSegment(u, v, 0.5, 0.20, 0.5, 0.61) - stroke;
          const leftWingSd = sdSegment(u, v, 0.27, 0.42, 0.5, 0.625) - stroke;
          const rightWingSd = sdSegment(u, v, 0.73, 0.42, 0.5, 0.625) - stroke;
          const arrowSd = Math.min(stemSd, leftWingSd, rightWingSd);

          const deckSd = sdRoundedBox(u - 0.5, v - 0.765, 0.275, size <= 20 ? 0.052 : 0.044, 0.032);

          // Crisp play-stream notch inside top glow area for larger sizes
          const glowDist = Math.min(arrowSd, deckSd);
          if (glowDist < 0.08 && glowDist > 0) {
            const halo = Math.pow(1 - glowDist / 0.08, 2.2) * 0.22;
            r = mix(r, 240, halo);
            g = mix(g, 154, halo);
            b = mix(b, 26, halo);
          }

          if (arrowSd <= 0) {
            const t = clamp01((v - 0.18) / 0.5);
            r = mix(255, 232, t);
            g = mix(186, 134, t);
            b = mix(64, 18, t);
          } else if (deckSd <= 0) {
            const t = clamp01((u - 0.22) / 0.56);
            r = mix(240, 255, t * 0.5);
            g = mix(154, 180, t * 0.5);
            b = mix(26, 48, t * 0.5);
          }

          // Subtle active green signal pip in top-right corner on >=32px icons
          if (size >= 32) {
            const pipDist = Math.hypot(u - 0.78, v - 0.22);
            if (pipDist <= 0.052) {
              r = 24;
              g = 184;
              b = 122;
            }
          }

          rSum += r;
          gSum += g;
          bSum += b;
          aSum += 255;
        }
      }

      const samples = scale * scale;
      const idx = (y * size + x) * 4;
      if (aSum === 0) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      } else {
        const covered = aSum / 255;
        rgba[idx] = Math.round(rSum / covered);
        rgba[idx + 1] = Math.round(gSum / covered);
        rgba[idx + 2] = Math.round(bSum / covered);
        rgba[idx + 3] = Math.round(aSum / samples);
      }
    }
  }

  return encodePngRgba(size, size, rgba);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = renderIcon(size);
  const outPath = resolve(OUT_DIR, `icon${size}.png`);
  writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
