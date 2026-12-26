# StreamForge Support

Everything in StreamForge runs locally inside Chrome. No account or external server is required.

## Links

- [Report a bug](https://github.com/eric-rolph/streamforge/issues/new?template=bug_report.yml)
- [Request a feature](https://github.com/eric-rolph/streamforge/issues/new?template=feature_request.yml)
- [All issues](https://github.com/eric-rolph/streamforge/issues)
- [Homepage](https://ericrolph.com/streamforge.html)
- [Privacy policy](https://streamforge-privacy.pages.dev/privacy.html)
- [README](README.md)

## Common questions

### A video is not showing up
- Press Play for a second or two. Many players only request the `.m3u8` or `.mpd` playlist after playback starts.
- Refresh tabs that were already open before you installed or updated StreamForge.
- Check **Settings → Filters & sites → Blocked sites** to make sure the domain is not blocked.

### YouTube or DRM videos are unavailable
- YouTube is disabled in `manifest.json` and policy checks to comply with Chrome Web Store rules.
- Streams protected with Widevine, PlayReady, FairPlay, `SAMPLE-AES`, or EME `setMediaKeys` are flagged and cannot be downloaded or recorded.

### Previews in Queue and History
Muted video previews play inside Media, Queue, and History while open and pause when scrolled out of view.

To let completed downloads play straight from disk:
1. Open `chrome://extensions`.
2. Click **Details** on **StreamForge**.
3. Turn on **Allow access to file URLs**.

When that switch is off (Chrome's default), StreamForge falls back to a remote preview or saved poster image.

### Tracking videos as you scroll
Open the **Side Panel** from the popup header or the right-click menu. Follow mode highlights the video currently in view and lets you jump to it in the list. You can turn it off with **Follow** in the panel or under **Settings → General → Follow videos while scrolling**.

### Restoring a hidden hover button
Clicking `×` on the floating Save button only hides that button for the current site. Detection stays on. Edit the list under **Settings → Filters & sites → Sites with hover button hidden**.

### Desktop notifications
Turn on **Settings → General → Download notifications**. Chrome will prompt for notification permission the first time you enable it.

### Files over 256 MB or GPU encoding
Chrome's built-in FFmpeg already handles MP4, M4A, MKV, MOV, WebM, GIF, MP3, FLAC, WAV, Opus, trimming, and volume normalization.

For GPU encoding (NVENC, QSV, AMF) or files larger than 256 MB, open **Settings → Local FFmpeg companion (optional)**. Requires Windows, Node.js 20+, and `ffmpeg` on `PATH` (no admin rights needed):

```powershell
.\companion\install-windows.ps1 -ExtensionId <YOUR_EXTENSION_ID>
```

### Subtitles and galleries
- **Subtitles:** Open the **Subs** filter to preview or export VTT, SRT, ASS/SSA, or plain TXT.
- **Galleries:** Open the **Gallery** tab to scan page images and download selected files together.

### Data, backups, and resetting settings
- All preferences and history stay in local Chrome storage.
- Clear completed items from **Queue** or **History**.
- Export, import, or reset settings under **Settings → Advanced & diagnostics**.

## Reporting a bug

Use the [bug report form](https://github.com/eric-rolph/streamforge/issues/new?template=bug_report.yml) and include:
- StreamForge version (shown at the top of **Settings**, e.g. `4.6.1`)
- Chrome version and OS
- Where it happened (popup, Side Panel, dashboard, Settings, hover button, or optional companion)
- Steps to reproduce on a non-DRM, non-YouTube page
- Any error text from `chrome://extensions` → StreamForge → **Errors**
