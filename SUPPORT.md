# StreamForge Support & Troubleshooting

Welcome to the StreamForge support hub. Everything in StreamForge runs locally inside Chrome with no account, subscription, or remote server required.

## Quick Links

- [Report a Bug](https://github.com/eric-rolph/streamforge/issues/new?template=bug_report.yml)
- [Request a Feature](https://github.com/eric-rolph/streamforge/issues/new?template=feature_request.yml)
- [All Open Issues](https://github.com/eric-rolph/streamforge/issues)
- [StreamForge Homepage](https://ericrolph.com/streamforge.html)
- [Privacy Policy](https://streamforge-privacy.pages.dev/privacy.html)
- [README & Feature Overview](README.md)

## Frequently Asked Questions

### 1. Why isn't a video showing up yet?
- **Start playback for 1–2 seconds:** Many modern video players only request their stream manifest (`.m3u8` / `.mpd`) or media URL after you click Play.
- **Reload tabs opened before install/update:** Tabs that were already open before you installed or updated StreamForge need a quick refresh so the observer attaches cleanly.
- **Check blocked domains:** Open **Settings** and confirm the site is not listed under **Custom blocked domains**.

### 2. Why are YouTube or streaming-service (DRM) videos unavailable?
- **YouTube:** Downloading from YouTube is disabled in both `manifest.json` and policy checks in compliance with Chrome Web Store policy.
- **DRM / copy-protected streams:** StreamForge detects Widevine, PlayReady, FairPlay, `SAMPLE-AES`, and EME `setMediaKeys` and refuses to download or record protected streams.

### 3. How do live previews work in Queue & History? (Enabling local file playback)
StreamForge displays muted looping mini-previews across Media cards, Queue transfers, and History entries while keeping CPU usage low (only 1–2 active preview players at a time, paused automatically via `IntersectionObserver` when scrolled out of view).

To let completed downloads play directly from your disk in Queue and History:
1. Open `chrome://extensions`.
2. Find **StreamForge — Video & Media Studio** and click **Details**.
3. Toggle **Allow access to file URLs** on.

If that toggle is left off (the Chrome default), StreamForge automatically falls back to a safe remote preview stream or captured poster frame.

### 4. How do I track videos as I scroll a page?
Open the StreamForge **Side Panel** (side-panel icon in the popup header or right-click → **Open StreamForge Side Panel**). Follow-Page mode automatically highlights currently visible videos with an **On page** badge and a **Spotlight Strip**, and clicking a card scrolls you straight to that video.

### 5. I dismissed the floating hover pill (`×`) — how do I restore it?
Clicking `×` on the floating Quick-Grab pill only hides the pill on that site and **never** blocks media detection. To restore or manage hidden sites, open **Settings → Hidden hover-pill sites**.

### 6. How do I handle files larger than 256 MB or enable GPU encoding?
Built-in pure-JS remuxing and bundled FFmpeg WebAssembly already handle `MP4`, `M4A`, `MKV`, `MOV`, `WebM`, 2-pass `GIF`, `MP3`, `FLAC`, `WAV`, `Opus`, trimming, and EBU R128 loudness normalization with zero install.

If you want NVIDIA NVENC / Intel QSV / AMD AMF hardware encoding or processing for files larger than 256 MB, install the optional free local FFmpeg Companion on Windows (requires Node.js >= 20 and `ffmpeg` on `PATH`, no admin rights needed):

```powershell
.\companion\install-windows.ps1 -ExtensionId <YOUR_EXTENSION_ID>
```

You can also click **Enable & test** under **Optional FFmpeg Companion** in **Settings**.

### 7. Where are subtitles (VTT, SRT, ASS, TXT) and gallery tools?
- **Subtitles:** Switch to the **Subs** tab in the Popup, Side Panel, or Studio Dashboard. StreamForge supports exporting subtitles as `VTT`, `SRT`, `ASS/SSA`, and clean `TXT` transcripts.
- **Galleries:** Switch to the **Gallery** tab to scan page images and batch-save selected items.

### 8. Privacy, local storage & resetting settings
- StreamForge processes everything locally on your device — no analytics, accounts, or developer servers.
- To clear download history, use **Clear finished** / **History** controls inside the extension.
- To back up, migrate, or reset configuration, use **Export settings JSON**, **Import settings JSON**, or **Reset to defaults** in **Settings**.
- Full policy: https://streamforge-privacy.pages.dev/privacy.html

## How to File a Good Bug Report

When opening an issue via the [Bug Report form](https://github.com/eric-rolph/streamforge/issues/new?template=bug_report.yml), please include:

- **StreamForge version** (shown in **Settings**, e.g. `4.6.0`)
- **Chrome version & OS** (e.g. Chrome 159 on Windows 11)
- **Which surface you used** (Popup, Side Panel, Studio Dashboard, Settings, Hover Pill, or Optional Companion)
- **Steps to reproduce** on a non-DRM, non-YouTube page
- **Any error text** shown under `chrome://extensions` → StreamForge → **Errors**
