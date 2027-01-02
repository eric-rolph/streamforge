![StreamForge v4.6.1](release/cws-assets/promo-marquee-1400x560.png)

# StreamForge

Chrome Manifest V3 extension for detecting, previewing, trimming, and downloading non-DRM web video, audio, subtitles, and images. Processing runs inside Chrome using pure JavaScript and a bundled copy of FFmpeg WebAssembly, with no accounts, watermarks, cooldowns, or telemetry.

**[Install from Chrome Web Store](https://chromewebstore.google.com/detail/acaaefdffmhdgdkaplelmbfdadaoahnk)** · [Website](https://ericrolph.com/streamforge.html) · [Support & FAQ](SUPPORT.md)

Current version: **4.6.1** (GPL-2.0-or-later)

## Links

- Chrome Web Store: https://chromewebstore.google.com/detail/acaaefdffmhdgdkaplelmbfdadaoahnk
- Homepage: https://ericrolph.com/streamforge.html
- Support and FAQ: [SUPPORT.md](SUPPORT.md)
- Issues: https://github.com/eric-rolph/streamforge/issues
- Privacy policy: https://streamforge-privacy.pages.dev/privacy.html (mirror: https://eric-rolph.github.io/streamforge-privacy/privacy.html)

## Features

- **Streams and direct files:** Saves progressive MP4/WebM/audio files and converts HLS (`.m3u8`, including LL-HLS, unencrypted/public cleartext HLS streams only — no DRM or access-controlled keys, discontinuities, and separate audio) and MPEG-DASH (`.mpd`) into MP4 or M4A with H.264, H.265/HEVC, AAC, and MP3-in-TS support.
- **Built-in FFmpeg WebAssembly:** Bundles unmodified single-threaded `@ffmpeg/core@0.12.10` in `extension/vendor/ffmpeg/` for MKV, MOV, WebM, 2-pass GIF, MP3, FLAC, WAV, Opus, frame-accurate trimming, audio loudness normalization (EBU R128), and merging separate audio and video tracks.
- **Video previews in Media, Queue, and History:** Plays muted looping previews inside cards. Completed local files play from disk when Chrome's **Allow access to file URLs** toggle is enabled; otherwise previews fall back to a remote stream or poster image. Off-screen previews pause automatically.
- **Follow-page Side Panel and hover button:** Dock the Side Panel beside a feed to highlight videos currently on screen and jump straight to them. An optional hover button (`Save` / `Studio` / `×`) appears over page videos and can be hidden per site without turning off detection.
- **Parallel downloads and disk streaming:** Downloads direct files across multiple byte-range connections with pause, resume, retry, speed graphs, and segment maps. Files over 48 MB stream to origin-private storage to keep memory usage low.
- **Full-tab dashboard:** Preview video, grab PNG frames, drag trim handles, pick quick export presets (`MP4`, `MP3`, `HQ GIF`, `FLAC`), record live HLS or `<video>` elements, and switch between dark and light themes.
- **Subtitles and image galleries:** Export subtitles as VTT, SRT, ASS/SSA, or plain TXT, and scan pages to batch-download images.
- **Optional desktop FFmpeg companion:** Adds GPU encoding (NVENC, QSV, AMF) and processing for files larger than 256 MB on Windows.

## Screenshots

| Dashboard | Popup and previews |
| --- | --- |
| ![Dashboard](release/cws-assets/screenshot-1-studio-1280x800.png) | ![Popup and previews](release/cws-assets/screenshot-2-popup-1280x800.png) |

| Follow-page Side Panel | Queue and History previews |
| --- | --- |
| ![Follow-page Side Panel](release/cws-assets/screenshot-3-follow-1280x800.png) | ![Queue and History previews](release/cws-assets/screenshot-4-queue-1280x800.png) |

| Settings |
| --- |
| ![Settings](release/cws-assets/screenshot-5-settings-1280x800.png) |

## Install

1. **[Add StreamForge from the Chrome Web Store](https://chromewebstore.google.com/detail/acaaefdffmhdgdkaplelmbfdadaoahnk)**.
2. Play a non-DRM video, then open the popup, Side Panel, or full-tab dashboard.

### Load unpacked (development)

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose `extension/` from this repository.

## Optional desktop FFmpeg companion (Windows)

The extension handles conversion, trimming, and audio extraction inside Chrome on its own. Install the companion only if you want GPU encoding or files over 256 MB. Requires Node.js 20+ and `ffmpeg` on `PATH` (no admin rights needed):

```powershell
.\companion\install-windows.ps1 -ExtensionId <YOUR_EXTENSION_ID>
```

If omitted, `-ExtensionId` defaults to the Chrome Web Store ID `acaaefdffmhdgdkaplelmbfdadaoahnk`.

## Privacy and platform limits

- Runs locally in Chrome. StreamForge has no developer servers, accounts, analytics, or external data sharing.
- Automatically detects and refuses encrypted or DRM-protected media streams.
- Excludes restricted streaming platforms in compliance with Chrome Web Store policy.

## Third-party notice

`extension/vendor/ffmpeg/` contains the unmodified single-threaded build of `@ffmpeg/core` **v0.12.10** from [ffmpegwasm/ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (GPL-2.0-or-later).

## Development and tests

```bash
npm test            # Manifest/CSP check + unit + remux + companion + live Chrome E2E
npm run test:ui     # Headless Chrome UI smoke checks
npm run cws:assets  # Regenerate store screenshots and promo tiles
npm run cws:pack    # Build dist/streamforge-v4.6.1-cws.zip
```

Additional end-to-end suites are in `tests/`, covering Queue/History previews, Follow-Page scrolling, hover-pill hiding, subtitle conversion, HTTP range fallbacks, social sites, and FFmpeg WebAssembly exports.

## Support

Read [SUPPORT.md](SUPPORT.md) for common fixes and setup instructions, or open an issue at https://github.com/eric-rolph/streamforge/issues.

## License

GPL-2.0-or-later (see [LICENSE](LICENSE)).
