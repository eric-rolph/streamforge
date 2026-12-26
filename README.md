![StreamForge — Video & Media Studio v4.6.0](release/cws-assets/promo-marquee-1400x560.png)

# StreamForge — Video & Media Studio (v4.6.0)

Free, open-source (GPL-2.0-or-later), local-first Chrome Manifest V3 media studio that detects, previews, trims, merges, remuxes, converts, and downloads non-DRM video, audio, subtitles, and image galleries directly inside your browser — with **zero accounts, zero paywalls, zero watermarks, zero cooldowns, zero companion required, and zero telemetry**.

## Official Links

- **Homepage:** https://ericrolph.com/streamforge.html
- **Chrome Web Store:** *Pending review (link will be posted once approved)*
- **Support & FAQ:** [SUPPORT.md](SUPPORT.md)
- **Bug Reports & Feature Requests:** https://github.com/eric-rolph/streamforge/issues
- **Privacy Policy:** https://streamforge-privacy.pages.dev/privacy.html (mirror: https://eric-rolph.github.io/streamforge-privacy/privacy.html)

## What's Inside v4.6.0

- **Zero-Install Pure-JS Remuxer + Bundled FFmpeg WebAssembly:** Lossless faststart MP4 & fMP4 remuxing for HLS (`.m3u8`, LL-HLS, WebCrypto AES-128, multi-discontinuity, separate audio renditions) and MPEG-DASH (`.mpd`) with H.264, H.265/HEVC, AAC, and MP3-in-TS support. Bundles unmodified single-threaded `@ffmpeg/core@0.12.10` WASM locally (`extension/vendor/ffmpeg/`) under MV3 `'wasm-unsafe-eval'` CSP (no remote code or CDN fetches) for MKV, MOV, WebM, 2-pass palette GIF, MP3, FLAC, WAV, and Opus, plus frame-accurate trimming, EBU R128 loudness normalization, and universal A+V pair-merge.
- **Live Autoplaying Thumbnails in Media, Queue & History:** Muted looping mini-video previews across Media cards, active Queue transfers, and History items — with local `file:///` playback for completed files when **Allow access to file URLs** is enabled, automatic remote stream or poster fallback, and strict 1–2 concurrent preview budgets with `IntersectionObserver` pausing to stay gentle on CPU.
- **Proactive Follow-Page Side Panel & Quick-Grab Pill:** Side Panel automatically highlights on-screen videos as you scroll (`On page` badge, Spotlight Strip, 1-click scroll-to-video), paired with an optional closed Shadow-DOM hover pill (`Save` / `Studio` / `×` per-site hide that never disables site detection).
- **Multi-Connection HTTP Range Turbo & OPFS:** Parallel byte-range downloads with automatic full-body slice fallback, pause/resume/retry, OPFS disk spilling (>48 MB), live SVG throughput sparklines, and per-segment heatmaps.
- **Full-Tab 3-Column Studio Dashboard:** Inline preview monitor, draggable IN/OUT trimmer, Quick Export presets (`MP4`, `MP3`, `HQ GIF`, `FLAC`), live HLS DVR & HTML5 player recorder, PNG frame grabber, NLE keyboard shortcuts, and Dark Studio / Light Desk themes.
- **Subtitles & Image Galleries:** Export VTT, SRT, ASS/SSA (`[Script Info]`, `[V4+ Styles]`, `[Events]`), and clean TXT transcripts; scan and batch-save page media galleries.
- **Optional Free Local FFmpeg Companion:** Adds NVIDIA NVENC, Intel QSV, and AMD AMF hardware encoding and support for files over 256 MB via `companion/install-windows.ps1` (defaults to CWS ID `acaaefdffmhdgdkaplelmbfdadaoahnk`).

## Screenshots

| Studio Dashboard | Popup & Live Previews |
| --- | --- |
| ![Studio Dashboard](release/cws-assets/screenshot-1-studio-1280x800.png) | ![Popup & Live Previews](release/cws-assets/screenshot-2-popup-1280x800.png) |

| Follow-Page Side Panel | Queue & History Thumbnails |
| --- | --- |
| ![Follow-Page Side Panel](release/cws-assets/screenshot-3-follow-1280x800.png) | ![Queue & History Thumbnails](release/cws-assets/screenshot-4-queue-1280x800.png) |

| Settings & Controls |
| --- |
| ![Settings & Controls](release/cws-assets/screenshot-5-settings-1280x800.png) |

## Install in Chrome (Load Unpacked)

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extension/` inside this repository.
3. Pin **StreamForge** to your toolbar and play any non-DRM video (or open the Side Panel / full-tab **Studio Dashboard**).

## Optional: Free Local FFmpeg Companion (Windows)

Built-in pure-JS remuxing and bundled FFmpeg WebAssembly already handle conversions, trimming, and loudnorm with zero installation. If you want hardware GPU encoding (NVENC / QSV / AMF) or files over 256 MB, install the optional free local companion (requires Node.js >= 20 and `ffmpeg` on `PATH`, no admin rights needed):

```powershell
.\companion\install-windows.ps1 -ExtensionId <YOUR_EXTENSION_ID>
```

When omitted, `-ExtensionId` defaults to the Chrome Web Store ID `acaaefdffmhdgdkaplelmbfdadaoahnk`.

## Privacy & Platform Compliance

- **100% local processing:** Zero external developer servers, analytics, accounts, or telemetry.
- **DRM protection respected:** Detects Widevine, PlayReady, FairPlay, `SAMPLE-AES`, and EME `setMediaKeys` and refuses downloads in both UI and backend.
- **YouTube disabled:** Excluded in `manifest.json` (`exclude_matches`) and `extension/src/core/cws-policy.js` per Chrome Web Store policy.

## Third-Party Notice

`extension/vendor/ffmpeg/` contains the unmodified single-threaded WebAssembly build of `@ffmpeg/core` **v0.12.10** from [ffmpegwasm/ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (GPL-2.0-or-later).

## Development & Tests

```bash
npm test            # Manifest/CSP audit + unit + remux + companion + live Chrome E2E
npm run test:ui     # Headless Chrome UI smoke checks
npm run cws:assets  # Regenerate store screenshots & promo tiles
npm run cws:pack    # Build dist/streamforge-v4.6.0-cws.zip
```

Additional end-to-end suites live in `tests/` (including `e2e-exhaustive-audit.test.mjs`, `e2e-queue-history-thumbs.test.mjs`, `e2e-follow-page.test.mjs`, `e2e-thumb-autoplay.test.mjs`, `e2e-universal-web.test.mjs`, `e2e-social-media.test.mjs`, `e2e-thumbnails.test.mjs`, `e2e-extensive.test.mjs`, `e2e-wasm-hybrid.test.mjs`, and `e2e-stress-and-ui.test.mjs`).

## Support

See [SUPPORT.md](SUPPORT.md) for troubleshooting, FAQs, and settings tips, or open a bug report / feature request on [GitHub Issues](https://github.com/eric-rolph/streamforge/issues).

## License

GPL-2.0-or-later (see [LICENSE](LICENSE)).
