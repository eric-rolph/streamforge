# StreamForge — Video & Media Studio (v4.1.1)

Free, open-source, local-first Chrome Manifest V3 media studio that detects, previews, trims, merges, remuxes, converts, and downloads non-DRM video, audio, subtitles, and image galleries directly inside your browser — with **zero accounts, zero watermarks, zero cooldowns, and zero telemetry**.

## Official Links

- **Homepage:** https://ericrolph.com/streamforge.html
- **Chrome Web Store:** *Pending review (link will be posted once approved)*
- **Privacy Policy:** https://streamforge-privacy.pages.dev/privacy.html (mirror: https://eric-rolph.github.io/streamforge-privacy/privacy.html)
- **Support & Issues:** https://github.com/eric-rolph/streamforge/issues

## Highlights

- **Pure-JS Faststart MP4 & fMP4 Remuxer:** Lossless remuxing for HLS (`.m3u8`, LL-HLS, WebCrypto AES-128, multi-discontinuity, separate audio renditions) and MPEG-DASH (`.mpd`) with H.264, H.265/HEVC, AAC, and MP3-in-TS support.
- **Built-In Zero-Install FFmpeg WebAssembly Engine:** Bundles unmodified single-threaded `@ffmpeg/core@0.12.10` locally (`extension/vendor/ffmpeg/`) under MV3 `'wasm-unsafe-eval'` CSP (no remote code or CDN fetches). Converts to MKV, MOV, WebM, 2-pass palette GIF, MP3, FLAC, WAV, and Opus, plus frame-accurate trimming, EBU R128 loudness normalization, and universal A+V pair-merge.
- **Multi-Connection HTTP Range Turbo:** Parallel chunk downloads with pause/resume/retry, OPFS disk spilling (>48 MB), live SVG speed sparklines, and per-segment heatmaps.
- **3-Column Studio Dashboard, Side Panel & Popup:** Live HLS preview, draggable IN/OUT trimmer, 1-click Quick Export presets (`MP4`, `MP3`, `HQ GIF`, `FLAC`), live DVR recording, PNG frame grabber, NLE keyboard shortcuts, and Dark Studio / Light Desk themes.
- **Subtitle & Gallery Tools:** Convert and export VTT, SRT, ASS/SSA, and clean TXT transcripts; scan and batch-save page media galleries.
- **Optional Free Local FFmpeg Companion:** Adds NVIDIA NVENC hardware encoding and support for files over 256 MB (`companion/install-windows.ps1`, defaults to CWS ID `acaaefdffmhdgdkaplelmbfdadaoahnk`).

## Privacy & Platform Compliance

- **100% local processing** — zero external developer servers, analytics, or data sharing.
- **DRM protection respected** — detects Widevine, PlayReady, FairPlay, `SAMPLE-AES`, and EME `setMediaKeys` and blocks downloads in both UI and backend.
- **YouTube disabled** — excluded in `manifest.json` (`exclude_matches`) and `extension/src/core/cws-policy.js` per Chrome Web Store policy.

## Third-Party Notice

`extension/vendor/ffmpeg/` contains the unmodified single-threaded WebAssembly build of `@ffmpeg/core` **v0.12.10** from [ffmpegwasm/ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (GPL-2.0-or-later).

## Development & Tests

```bash
npm test              # Manifest/CSP audit + unit + remux + companion + live Chrome E2E
node tests/e2e-extensive.test.mjs
node tests/e2e-wasm-hybrid.test.mjs
node tests/e2e-stress-and-ui.test.mjs
npm run cws:pack      # Builds dist/streamforge-v4.1.1-cws.zip
```

## License

GPL-2.0-or-later (see [LICENSE](LICENSE)).
