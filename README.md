# SI StreamScope: stream player and analyzer for Windows

<img src="assets/icon_256.png" width="96" alt="SI StreamScope icon">

StreamScope is a standalone Windows player with two playback engines:

- **LibVLC**, the engine VLC uses, for RTSP, HLS, RTMP, SRT, UDP/RTP, HTTP and files.
- **WebRTC** through Microsoft Edge WebView2 for **WHEP** streams, such as Teradek Core / Cloud `…/stream.whep` links.

- **hls.js** (browser HLS engine, also in WebView2) for `.m3u8` HLS. It is the same approach most web players use, and it copes
  better than VLC 3 with cloud HLS: low-latency HLS, fMP4/CMAF segments, and tokenised URLs. If a playlist URL has `?token=`,
  the token is added to every child playlist and segment request that lacks it.

The engine is chosen automatically from the URL. The menu next to the URL can force Auto, VLC or Browser.
In Auto, if the browser engine can't play an HLS stream, StreamScope falls back to VLC. It shows live statistics on stream quality and bandwidth quality.

## Installing it

Two downloads on the [releases page](https://github.com/leeerickson/StreamScope/releases), the same app either way:

- **`StreamScope-Setup.exe`** (installer): run it and click through. It installs for your user account only, so it
  doesn't ask for administrator rights (choose *Install for all users* in its first dialog to put it in Program Files).
  It adds a Start menu entry, an optional desktop shortcut and an entry in **Settings → Apps** to uninstall it. In-app
  updates keep working. Uninstalling removes the app and its unpacked engines; your settings, logs and recordings stay.
  For a silent install (IT deployment): `StreamScope-Setup.exe /VERYSILENT /SUPPRESSMSGBOXES` (add `/ALLUSERS` for
  every user; needs admin).
- **`StreamScope.exe`** (portable): a single file with nothing to install, described below.

On a Mac, open the `.dmg` for your Mac (Apple Silicon or Intel) and drag StreamScope to Applications.

## Running it

1. Copy `StreamScope.exe` anywhere and double-click it (or install it with `StreamScope-Setup.exe`, above). It's a single file with nothing to install. The .NET runtime,
   the UI, hls.js and the VLC engine are all inside it.
2. On the **first launch only**, a small "Preparing video engine" window shows for a few seconds. This is VLC's plugins
   being unpacked to `%LOCALAPPDATA%\StreamScope\libvlc`. VLC loads plugins from disk, so they can't run from
   inside the exe. Later launches start immediately.
3. Paste a stream URL and press **Enter**.

You can also pass a URL on the command line: `StreamScope.exe rtsp://192.168.1.10:554/stream1`

Requires Windows 10 or 11, 64-bit, with the Microsoft Edge WebView2 Runtime. Current Windows 10 and 11 already include it; if it's missing, StreamScope tells you where to get it.
Windows SmartScreen may warn on first run because the exe isn't code-signed. Click *More info → Run anyway*.

To remove StreamScope completely, delete the exe (or uninstall it in **Settings → Apps** if you used the installer) and the folder `%LOCALAPPDATA%\StreamScope`. Settings are in `%APPDATA%\StreamScope`.

### Supported inputs (anything VLC can open)

| Protocol | Example |
|---|---|
| RTSP (IP cameras, NVRs) | `rtsp://user:pass@192.168.1.10:554/stream1` |
| HLS | `https://example.com/live/index.m3u8` |
| RTMP | `rtmp://server/live/streamkey` |
| SRT | `srt://server:9000`. A settings bar appears for latency, passphrase, key length (AES-128/192/256) and stream ID. StreamScope connects as caller, so the sender must be the listener. |
| UDP / RTP multicast | `udp://@239.1.1.1:1234`, `rtp://@239.1.1.1:5004` |
| HTTP progressive / MPEG-TS over HTTP | `http://server:8080/stream.ts` |
| MMS, DASH, local files | via **Open File…** |
| **WebRTC (WHEP)** | `https://…/whep/stream.whep?token=…`, `whep://host/path` |

A URL ending in `.whep`, containing `/whep`, or starting with `whep://` / `wheps://` uses the WebRTC engine. The badge in the URL bar shows which engine will play it.

## Live statistics

| Section | Metrics |
|---|---|
| **Health score** | 0–100 composite score with a label (Excellent / Good / Fair / Poor / Bad) |
| **Connection** | State, protocol, host, uptime, startup time (time to first frame), reconnect count, buffer fill % |
| **Bandwidth / network** | Current throughput, 60 s average/min/max, session peak and average, stability (σ and coefficient of variation), total downloaded, **latency (RTT) to server**, **jitter**, **probe packet loss** |
| **Stream quality** | Payload bitrate, video codec + profile/level, resolution (with 720p/1080p/4K tag), nominal frame rate, pixel aspect, audio codec/language, sample rate and channels, transport overhead % |
| **HLS extras** | Live latency (and target), buffer ahead, segment duration, segment load time, segment time to first byte (TTFB), download speed vs. real-time, quality level, ABR switches, segment errors |
| **WebRTC extras** | RTP packet loss (60 s window and total), RTP jitter, ICE round-trip time, jitter-buffer delay, NACK/PLI/FIR counts, freezes, estimated available bandwidth, selected ICE route (host/srflx/relay), and decoder in use |
| **Audio monitoring** | Per-channel peak meters with peak hold and a clip light, RMS, **loudness per ITU-R BS.1770 / EBU R128**: momentary, short-term and integrated LUFS plus loudness range (LRA), color-coded against a chosen target (−23 EBU, −24 ATSC, −16, −14). Also max sample peak, L/R balance, phase correlation, clipped-sample count, and silence/dropout detection with alerts. Includes a loudness graph and CSV columns |
| **Playback health** | Rendered and decoded FPS, dropped frames (count and %), lost audio buffers, corrupted packets, stream discontinuities, stall count, stall time, rebuffer ratio |

**Live graphs** (last 2 minutes): bandwidth (network vs stream payload), FPS (rendered vs dropped),
latency (RTT vs jitter), and health score vs buffer level.

### How some metrics work
- **Throughput** counts bytes read from the network each second. **Stream bitrate** counts the bytes
  after demuxing (the actual audio/video payload). The gap between them is transport overhead.
- For WebRTC streams, RTT, jitter and packet loss come straight from the WebRTC stack. Loss is real
  RTP packet loss on the stream.
- For VLC streams, **latency/jitter/loss** come from a 1-per-second probe to the stream's host. The probe uses ICMP ping first.
  If the server blocks ping, it switches to timing TCP connections on the stream port (shown as "TCP").
  Probe loss is measured on the probe path to the host. It is not the stream's own packet loss.
- **Stalls**: video frames stop for at least 2 seconds, or VLC reports buffer < 100% after playback started.
- **Health score** starts at 100 and loses points for dropped frames, stall/rebuffer time,
  unstable throughput (CV > 25%), probe packet loss, corrupted packets or discontinuities, lost audio, and active stalls.

## Layouts

- **Data view** (default) is a monitoring wall that **fills the window at any size**.
  - **Top band:** the video is sized from the available height (16:9), with the health score and KPI tiles beside it.
    The audio meters/loudness and the caption panel (live caption, stats, rolling transcript) stretch to fill the rest.
  - **Bottom:** the four graphs in a 2×2 grid that grows with the window, and every stats card in balanced columns (scrolls only if needed).
  - Panels adapt to their own size. Loudness tiles stack when narrow, the caption panel compacts when short, and on small
    windows everything stacks with page scrolling.
  - **Log** and **Options** open as a drawer from the top bar.
- **Video view**: large video with a tabbed side panel (Stats, Graphs, Audio, Captions, Log, Options).

Switch with the **Data view / Video view** button at the top right.

## Caption monitoring

- **HLS (browser engine)**: CEA-608/708 captions embedded in the video, and WebVTT subtitle renditions.
  - The current caption appears live in a caption box, and a timestamped transcript can be saved with **Save**
    (to `Documents\StreamScope`).
  - Stats: status, format, tracks (pick which to monitor), time since last caption, captions/min, words/min,
    coverage (% of the last 5 min with a caption on screen), and longest gap.
  - **Gap alert**: if captions were present but stop for 30 s (adjustable) while audio is present, it's logged and lowers the health score.
  - The **CC** button shows captions on the video.
- **VLC streams**: caption tracks (e.g. CEA-608) are detected and CC shows them on the video, but VLC doesn't expose
  caption text, so live text, timing stats and gap alerts need the browser engine.
- **WebRTC (WHEP)**: WebRTC has no standard caption channel.

## HLS playback robustness

- Low-latency HLS mode is **off by default**. Pinning playback to the live edge stalls on some servers. Enable it in Options if you need the lowest delay.
- A **stall watchdog** reacts to frozen video in stages. First it skips buffer gaps or forces a resume. Then it restarts loading,
  then jumps to the live edge, and finally reloads the stream. Each step is written to the Log with the cause (e.g. "buffer empty").
- Audio meters read a copy of the audio (audio only, no video frames copied) and are never in the playback path, so metering can't stall or stutter video. They can be turned off in *Options → Audio meters for HLS / WebRTC*.
- hls.js gap handling uses its defaults, so it only skips tiny holes in the buffer and you don't see visible jumps.
- After a network outage it reconnects with back-off and stays on the same engine.

- **HLS plays through FFmpeg by default** (1.7.7): reliable audio (any codec is converted to AAC), captions, steady pacing and
  transport-stream analysis. Links FFmpeg can't open (some tokenised links) automatically play with the browser engine instead.
  Options → Playback → *Play HLS with* can be set back to the browser engine or VLC.
- **HLS through FFmpeg** is read at real-time speed after a 6 s cushion (FFmpeg would otherwise download each segment in a burst,
  and the player would stall and go silent between segments, worst with 10 s segments).
- **Captions with the FFmpeg engine**: StreamScope decodes CEA-608 captions embedded in the video (ATSC A/53 in H.264/HEVC)
  from FFmpeg's output, so the CC button, Captions panel, transcript and caption alerts work as with the browser engine.
- **Silent audio safety net**: if the browser engine decodes a stream's audio to pure digital silence (or not at all), StreamScope
  switches to the FFmpeg engine. Options → Playback → *Play HLS with* can also be set to FFmpeg permanently.
- **Dolby / DTS audio**: the built-in browser engine can't decode AC-3, E-AC-3 (Dolby Digital Plus), AC-4 or DTS, so such streams
  would play without sound. StreamScope checks the playlist and the stream itself and, in Auto, switches to the FFmpeg engine,
  which converts the audio to AAC (with meters). If you've picked Browser in the engine menu, the log explains how to get sound.

## Audio monitoring

There's a compact stereo meter and clip light under the video, and an **Audio** tab with full meters, loudness readouts and a loudness graph.
Levels are measured *before* the volume control, so the volume slider doesn't change the readings.

- **WebRTC / HLS** are measured sample-accurately with a Web Audio AudioWorklet.
- **VLC streams**: LibVLC doesn't expose audio levels, so StreamScope takes VLC's decoded audio (as 48 kHz stereo), measures it,
  and plays it through Windows audio (WASAPI), aligned to VLC's clock. This can be turned off in *Options → Audio monitoring*.
  When it's off, VLC plays audio itself with no meters. 5.1 sources are measured as real 5.1 (L R C LFE Ls Rs) and played as a stereo downmix.
- Silence (below the threshold in Options, default −60 dBFS) for 5 s and clipping are logged, and both lower the health score.

### Audio compliance and analysis (1.6)

- **True peak** (dBTP, ITU-R BS.1770-4 4× oversampling) and **compliance**: PASS/FAIL against EBU R128 (−23 LUFS ±1 LU, −1 dBTP)
  or ATSC A/85 (−24 LKFS ±2, −2 dBTP), following the loudness target in Options.
- **Channel checks**: silent channel, dual mono, out-of-phase (polarity), DC offset.
- **Clicks and dropouts**: sudden sample jumps, and short runs of exact digital silence inside audio (lost packets or sync slips).
- **Phase scope (goniometer) and spectrum** in the Audio tab.

## 1.17.10: installers, UDP streams that never arrive

- **Windows installer:** `StreamScope-Setup.exe` installs StreamScope for your user account (no admin prompt), with a
  Start menu entry, an optional desktop shortcut and an uninstaller in Settings → Apps. In-app updates keep working.
  The single-file `StreamScope.exe` is still published for portable use.
- **Mac disk images:** a drag-to-Applications `.dmg` for Apple Silicon and for Intel, signed and notarized, next to the zips.
- **Says why:** when a UDP or RTP stream sends nothing for 7 seconds, StreamScope checks Windows Firewall and shows
  what it found instead of waiting on a black picture. **Allow in firewall** adds the rule for you
  (Windows asks for an administrator). Security software with its own firewall can't be checked from here.
- **Finds the right network connection:** on a PC with several (Ethernet, Wi-Fi, VPN), a multicast stream is looked
  for on each one, and StreamScope switches to the one it arrives on.
  It plays with the FFmpeg engine then, because VLC can't choose a connection.

## 1.17.9: PSNR estimate corrections

- **HEVC and MPEG-2 lines corrected:** at the same QP, x265 measures about 1.5 dB below x264 and FFmpeg's MPEG-2
  encoder about 3 dB below, but the estimate had HEVC about 2 dB above. `tools/psnr-calibrate.sh` measures this and
  refits the lines from your own clips.
- **Shown with its error:** the PSNR row reads like `36.4 dB ±4 · fair`, with three words (good from 40 dB, fair
  from 32 dB, low) because finer bands were narrower than the error. The rough dB figure taken from the picture
  score is gone; without a QP the row shows n/a.
- **Caveats:** the row notes streams below HD (`at 720p`), 10-bit streams and HDR streams, which the estimate wasn't
  calibrated for; HDR gets no colour or alert.
- **Guide:** new PSNR (est.) entry; the Encoder QP row covers the slice-header QP.

## 1.17.8: Loudness meter test, 7.1 weighting fix, UI fixes

- **Loudness meter test:** `tools/loudness-test.js` feeds EBU Tech 3341 and 3342 style signals through the page's
  meter at 48 and 44.1 kHz and runs in CI on every build. Current results: momentary, short-term and integrated
  loudness within 0.03 LU, loudness range exact, true peak within 0.1 dB, and 5.1 weighting correct with the LFE
  left out.
- **7.1 weighting:** the rear pair of 7.1 audio now counts 1.41, like the surrounds. It counted 1.0, so 7.1
  programmes read slightly quiet.
- **Smaller UI fixes:** the Events bars and the start-up progress bar animate without re-laying out the page; the
  engine dropdown next to the address box shows its own focus ring; plainer wording on the alert card and crawl.

## 1.17.7: Red reserved for picture and sound problems

- **Red only for what the viewer sees or hears:** a stalled, frozen or black picture, visible blocking, judder,
  dropped frames, a low picture-quality or PSNR score, no picture (bars / slate), and audio that is missing or
  distorted (silence, a silent channel, dropouts, clipping). Everything else is amber at most: network and SRT,
  transport-stream (ETR 290) errors, FFmpeg, HLS and delivery, loudness and compliance, captions (including a
  missing language code), encoding, and this PC. This applies to the panel rows, the Active alerts badges, the top
  tiles and the alerts in Events, the crawl and notifications.
- **10% before red:** dropped frames, rebuffering and audio loss go red only from 10% (they were red from 3%, 5% and
  1%). The packet-loss and dropped-frames tiles likewise.
- Loudness away from the target is amber, however far off; round-trip time and segment load time are amber at most.

## 1.17.6: Crawl in wall mode on one screen too

- The crawl of active alerts and figures now also runs along the bottom of the in-window wall mode (one monitor, or
  the Mac), not only on the second-monitor wall display.
- **Smoother crawl:** numbers are updated in place instead of rebuilding the crawl every second, and each value keeps
  the widest width it has had, so changing figures no longer make the text jump. When an item is added or removed
  (an alert raised or cleared), whatever is at the left edge stays where it is.
- The alert card shown when hovering an Active alert uses the row of graphs even when that row is partly scrolled
  out of view.

## 1.17.5: Updater fix, wall-display crawl, alert card over the graphs

- **Fixed: "Install" restarted the old version.** The new StreamScope.exe used to be copied in by a script after
  StreamScope closed; if that copy failed (file briefly locked, e.g. by antivirus, or a folder that needs
  administrator rights such as Program Files) the script quietly restarted the old version. Now the files are swapped
  before StreamScope closes (old → StreamScope.exe.previous), with retries; a folder that needs administrator rights
  asks for permission; and if it still can't be installed you're told why instead of getting a restart.
- **Crawl on the wall display:** the second-monitor wall display has a crawl along the bottom. A label on the
  left counts the active alerts (red, amber, or green "All clear"); then each active alert scrolls past, red first,
  with a timer for how long it has been going, followed by stream health, the tiles, today's availability, the last
  event and the address. It stands still if Windows is set to reduce animations.
- **Alert details over the graphs:** hovering an Active alert now shows its card over the row of graphs at the top
  of the Monitoring view, in columns (issues, other readings, Keep open), instead of beside the Alerts column. If
  the graphs are scrolled out of view it falls back to beside the column.
- After an update, StreamScope says "Updated to StreamScope x.y.z", or explains what went wrong, including when the
  shortcut you used opens a different copy of StreamScope than the one that was updated.

## 1.17.4: Events as incidents, alert details on hover, top bar fits narrower windows, fold the caption transcript

- **Events as incidents** (Monitoring layout): repeats of the same message within 10 minutes become one card with
  a count (×6), a tick for each time it happened ("6× in 7 min · last 18 s ago") and a filmstrip of up to four
  pictures; clips have a play button and open on click. Ongoing alerts show at the top with how long they have
  lasted, above a taller activity strip and the All / Alerts / Warnings / Clips filters. The Video view keeps the
  plain list.
- **Alert timers:** each panel in Active alerts shows how long its alert has been going (0:42, 12:05, 1:02:33). If
  the alert clears and then comes back, it counts as a new alert and the timer starts again from 0:00; while a
  cleared panel is held for 10 s it shows "cleared".
- **Alert details on hover:** hover a folded panel in Active alerts to see its readings beside the column, live:
  the amber / red rows first with what each one means, then the other readings. **Keep open** opens the panel in
  place and keeps it open (and in Active alerts) even after the alert clears, so you can watch it; a pin in its
  title shows it is being watched, and clicking the pin (or **Stop watching**) lets it fold again.
- **The URL box is no longer squeezed** on narrower windows. When it gets too narrow, the top bar's buttons show only
  their icons (Play and Stop too; hover for the name). If that is not enough, the StreamScope name beside the logo is
  hidden and the session box shrinks, and on very narrow windows the engine badge hides (the engine menu still shows
  the engine). It is measured, so it works with every theme.
- **Fold the caption transcript:** in the Data view's Captions panel, click the **Transcript** bar (with the line
  count) to show or hide just the transcript; the live caption and the caption figures always stay. The transcript
  starts folded; your choice is remembered.

## 1.17.3: More alerts on screen, animated alerts, Events timeline

- **Alerts in critical order:** red before amber, then by how critical the panel is (Playback health, Connection,
  Stream, HLS, SRT link, Transport stream, Delivery, Bandwidth, Network path, Audio levels, Picture, Encoding,
  Audio compliance, FFmpeg, This PC, Ad markers), then by the number of red / amber rows.
- **More alerts fit:** folded rows in the Alerts column are slimmer, and the panels without alerts sit behind one
  line ("No alerts · N OK") that you click to open or close.
- **Animated Alerts column:** new alerts slide in and glow briefly, rows slide to their new place when the order
  changes, and red alerts pulse gently. Off when Windows animations are turned off.
- **Events column redesigned** (Monitoring layout): a 30-minute activity strip (one bar per minute, coloured by the
  worst event), filter chips with counts (All · Alerts · Warnings · Clips), and a timeline with an icon per event,
  a category line (e.g. NETWORK · ALERT), the time and "x min ago". Saved clips show as a large picture with a play
  button: click it to open the clip. New events slide in at the top.

## 1.17.2: Active alerts in their own column

- **Monitoring layout:** Signal, captions & service · **Alerts** · Events. The Alerts
  column lists the panels with active alerts first (worst first, numbered), then the panels with no alerts. All of them
  start folded; click a title to open one.
  **L** hides the no-alert panels.
  Signal path, Captions and Service are back in a column of their own.

## 1.17.1: Fewer columns in the Monitoring layout, fixes

- **Monitoring layout, three columns instead of four:** Signal path, Captions and Service sat at the top of the
  alerts column (changed again in 1.17.2).
- **Right side no longer cut off** on narrower windows (the top bar's buttons could make the page wider than the
  window, in both the Monitoring and Classic layouts).
- **Splash screen text** is the right size with Windows display scaling above 100%.

## 1.17.0: Monitoring layout for the Data view

The Data view has a new default layout, built around what needs attention:

- **Under the video:** the time span buttons, the waveform and vectorscope, three small graphs (picture quality,
  lip sync / A/V drift, loudness vs target) and the audio meters.
- **Right of the video:** the KPI tiles and one row of graphs, then four columns:
  - **Signal, captions & service**: Signal path, Captions and Service.
  - **Active alerts**: every panel with an amber or red row, open, worst first (most red rows, then amber, then
    newest), each with a numbered badge.
  - **No alerts**: the other panels, folded to their titles (click one to open it).
  - **Events**: the event list, the full height of the window.
- A panel moves into Active alerts when it raises an alert and folds back into No alerts 10 s after it clears.
  The media column, the signal column and Events can't be folded.
- **L** (large video) hides the No alerts column. On windows narrower than 1500 px, No alerts sits under Active alerts.
- The earlier panel wall (with drag-to-reorder) is still there: *Options → Appearance → Data view → Layout → Classic*.

## 1.16.0: live PSNR estimate, atomic-time clock, faster desktop

- **PSNR estimate** (off by default; *Options → Performance → PSNR estimate*): reads the encoder's quantiser (QP) from H.264, HEVC and
  MPEG-2 slice headers in the received stream, with no decoding and almost no CPU, and turns it into an expected PSNR,
  calibrated against FFmpeg-measured PSNR on 115 test encodes. Shown in the Picture panel, the Encoder QP row and a new
  graph, with an alert below a level you set. Where no QP is visible (VLC engine, other codecs) it falls back to a rough
  picture-based figure. It is an estimate of encoder loss, not a measurement against the source.
- **Clock in the top bar** synced to atomic time over SNTP (time.nist.gov first, then Google, Cloudflare, pool.ntp.org).
  Green dot when synced; hover for the server and how far the PC clock is off; click to sync again. Warns if the PC
  clock is 2 s or more off. *Options → Appearance* to hide it or use 24-hour time. Windows and Mac.
- **Startup screen** that ticks off each step while StreamScope opens (replaces the old "Preparing video engine" box).
- **Options → Updates**: shows this version and the latest release with its notes. Windows can install it; Mac and
  Android open the release page.
- **Copy screen** button under the player (also in Ctrl+K): copies the video, graphs and stats to the clipboard as a picture.
- **New theme: Decoder console**.
- **Audio panel**: fine-grain LED level meters with peak line and live dB, a phosphor-style goniometer with a
  phase-correlation bar, and an LED spectrum with falling peak caps.
- **Control bar fits itself** (icons only, then fewer items, before it wraps), and window resizing does about half the
  layout work.
- **Desktop efficiency pass**: no stray FFmpeg recorders after a quick Rec/Stop, no freeze when VLC is slow to stop,
  network-check results reach the page again, far less idle work in the page (about 180 → 15 wakeups a second), and
  GPU decoding for the transcode option.
- **Phone**: the video stays pinned under the top bar while the data scrolls, and VLC fits the picture to the video box.

## 1.15.0: StreamScope for Android

A phone version for Android 7 or newer: `StreamScope-android.apk` on the release page (install it from the phone's browser and
allow installing from that source when asked). It's the same interface in a phone layout, with these engines:

- **VLC** (default for everything except WebRTC) decodes with the phone's hardware straight to the screen.
  - **HLS**: VLC reads through a relay inside the app (127.0.0.1 only). Every segment passes through the same
    transport-stream analyser the desktop's FFmpeg engine uses (GOP, A/V offset and drift, rate control, continuity,
    PIDs, codecs). The relay plays the stream's best quality only, as the desktop does, so it can use more mobile data.
  - **SRT**: received by the app itself with libsrt (caller mode, encryption supported), so the SRT link statistics
    and the same analysis are available. Listener mode isn't supported on the phone.
  - **Audio meters**: the app takes VLC's decoded audio, measures it and plays it, kept in step with VLC's clock.
    Turn this off in *Options → Audio monitoring* to let VLC play audio itself, without meters.
  - **Picture checks**: work from a VLC snapshot every 3 s (black, frozen, levels, noise, bars, combing;
    blockiness and sharpness are estimates).
- **Browser (hls.js)** can still be picked in the engine menu. Streams whose server sends no CORS headers go
  through the app's relay. The playlist checks always fetch through the app, so those servers don't cause false
  HTTP errors.
- **WebRTC (WHEP)** plays in the browser engine.

Not on the phone: the FFmpeg engine, so no pixel format, colour or scan type, and no recording or clips. Multiview, the wall
display, the tray and the status page aren't available either. Broadcast timing checks that don't apply to HLS segments are skipped for
HLS: the PAT/PMT 0.5 s interval and PCR arrival jitter. The source is in `mobile/` (.NET MAUI with LibVLC).

## Broadcast Tools family look

StreamScope now carries the shared Broadcast Tools identity: its shown name is **SI StreamScope** (window, tray, splash,
Mac and mobile titles; file names, folders and the repo stay "StreamScope"), and its icon is the SI emblem every tool uses,
a tilted sky-to-blue tile with speed streaks and a scope-and-play glyph (simpler art at 16 to 48 px). The Standard theme's
header shows the emblem with "SI" in white and "STREAMSCOPE" in the sky-to-blue gradient, set in Bai Jamjuree SemiBold
(`web/font-bai-jamjuree.ttf`, SIL OFL), the wordmark face of the SI plugins.

## 1.14.1: Standard theme in the SI plugin look

The Standard theme now matches the Streaming Idiot SI plugins (style guide v1, Dec 2026): grainy purple-navy ground,
glass display panels in a bevelled frame for the video, graphs, figures and scopes, gauges drawn as knobs with the cyan
inner ring, pill buttons and dropdowns with a bezel outline and accent chevron, toggle switches that fill with the accent,
"STREAMSCOPE / BY STREAMING IDIOT" header lockup with speed dashes, and Play as the one peach-to-gold action pill.
StreamScope's accent is sky cyan, set once as `--si-accent` in `web/theme-standard.css`. In Data view the buttons under
the video are icon-only so the bar fits (it overflowed before). Also fixes Starship console and Mission control rules
that still used the pre-1.14 class names. Web-only: delivered as a UI update to 1.13.2 and newer.

## 1.14: new look and feel

- Line icons (Lucide) on the buttons instead of emoji and symbols, and bundled fonts (Inter, JetBrains Mono) so Windows
  and the Mac look the same. Below about 1700 px wide, the secondary top-bar buttons show only their icon.
- Metric tooltips: hover a tile, gauge, loudness figure or panel row for what it means and its good / warning / bad
  ranges (Options → Appearance → Explain figures on hover).
- Graphs: hovering one graph marks the same moment on all of them; drag to zoom every graph into a stretch of time,
  Live (or double-click) to go back. Data view: Time buttons set every graph's span at once.
- Command palette: Ctrl+K (or the search button) finds any action, view, setting, theme or recent stream.
- Theme picker with a preview of every theme (Options → Appearance → Browse…), and a Density setting
  (Compact, the classic look, or Comfortable).
- Themes renamed: "NASA" is now Mission control and the Starship console's internal name changed; saved settings
  carry over.
- Fix: starting in the Data view no longer stops the Events panel and the Help button from appearing.

## 1.13: wall display on a second monitor

- The wall button / W opens a full-screen wall display on the second monitor (Windows): gauges, tiles with sparklines, the 30-minute
  timeline, four graphs, signal path, picture radar, lip-sync dial, alerts and events, uptime, alerts per hour,
  loudness ribbon and quality levels. The main window sends it a snapshot once a second; it follows the theme.
- At-a-glance displays in the main window (health timeline, sparklines, quality ladder, signal path, picture radar,
  loudness ribbon, lip-sync dial, uptime bar, alert heat map, day summary card).
- Themes: Launch control, Orbital dark.

## 1.12: delivery, quality and service checks

- **Delivery** panel (HTTP(S) / HLS): stale live playlist, segment timing, delay behind real time (PROGRAM-DATE-TIME),
  every quality level spot-checked once a minute, keyframes at segment starts, timestamp jumps, CDN cache hits,
  HTTP errors, DNS / connect / TLS times and the certificate's remaining days, AES-128 key fetches, ad breaks without a
  return marker, and audio / subtitle languages (with an optional list of expected languages).
- **Picture**: video levels, colour bars / solid "no signal" screens, letterbox / pillarbox, interlace combing, noise,
  a picture-quality estimate, HDR signalling, and an optional flashing-light (photosensitivity) check.
- **Sound**: steady test tone, how steady the loudness is, and A/V timing drift.
- **Transport stream**: timestamp (PTS) jumps.
- **Service** panel: viewer-experience score, availability and outages per day, time between failures, and unusual
  changes from the stream's normal values.
- Themes: Glass, Broadcast rack, Crimson houndstooth. Full-screen view (F10) and issue counts on panel titles.

## Broadcast monitoring (1.6)

- **CPU / GPU / RAM readout** at the bottom right of the window (always visible, colored by load; hover for details, click for the This PC panel).
- **This PC**: CPU, GPU (3D and video decode), memory, network adapter, link speed and Wi-Fi signal, and a *Bottleneck* verdict
  that tells "this PC can't keep up" apart from "the network or source is the problem".
- **Performance mode** (Options → Performance): higher priority, no Windows power throttling (EcoQoS) for StreamScope and FFmpeg,
  pro-audio scheduling for the audio thread, 1 ms timer while playing, keep the PC awake, and optionally the high-performance GPU.
  **Lightweight mode** turns off the heavier analysis for older PCs. The embedded browser keeps full speed when the window is covered or minimized.
- **SRT link** (FFmpeg engine): StreamScope receives SRT itself with libsrt and shows the real link statistics: round trip, link capacity,
  packets lost and recovered by retransmission, unrecoverable drops, late packets, receive buffer and negotiated latency.
- **Transport stream analysis** (ETR 290 priority 1 and 2): sync, PAT, continuity, PMT, missing PIDs, transport errors, CRC,
  PCR repetition and discontinuities, PCR arrival jitter, per-PID bitrates, null-packet share.
- **Encoding**: codec, profile and level, pixel format, color, HDR, interlacing, keyframe interval (GOP), CBR/VBR, A/V offset in the mux,
  encoder QP (WebRTC) and resolution/frame-rate changes.
- **Picture checks** (browser and FFmpeg engines): black picture, frozen picture, blockiness, sharpness, brightness, and frame cadence (judder).
- **Alerts**: Windows notifications, an alarm sound and an optional webhook (JSON POST). Each alert goes into the **Events** timeline
  with a thumbnail; with the FFmpeg engine a **clip** of the 30 s before the alert and 10 s after is saved to Documents\StreamScope\events.
- **Session report**: an HTML report with the summary, audio compliance, transport stream and SRT totals, graphs and all events.
- **Multiview**: 2–4 streams side by side, each with bitrate, frame rate, drops, an audio meter and alarms (stalled, black, frozen, silent).

## 1.8: recording, ad markers, unattended monitoring, phone status page, updates, guide

- **Help** button (or F1): a full guide to every panel and number, built into the app (`web/guide.html`).
- **● Rec**: records the stream to `<folder>\<session>\recordings\`. FFmpeg engine (HLS, SRT, …): saved exactly as received
  (MPEG-TS, no re-encoding). VLC / browser engine: a separate FFmpeg copies the source. WebRTC: WebM. New file every N minutes
  and automatic deletion after N days (Options → Files & sessions).
- **Tokenised links through FFmpeg**: HLS for FFmpeg goes through a local relay that adds the link's token to every request
  (Teradek and other cloud services), so every HLS link can use FFmpeg.
- **Ad markers & metadata** panel: SCTE-35 splice messages (splice insert, time signal with segmentation descriptors) from the
  stream, HLS cue tags (EXT-X-CUE-OUT/IN, EXT-X-DATERANGE SCTE35, EXT-OATCLS-SCTE35) and timed ID3 (with "behind encoder clock"
  when the encoder stamps its wall-clock time). Ad breaks show elapsed/announced time and appear in Events.
- **Watch list**: start with Windows, play the main stream and/or the Multiview, start hidden in the tray, minimize/close to the
  tray, daily report (file + webhook summary). Streams and tiles reconnect by themselves.
- **Phone status page**: optional read-only page on the local network (port 8899 by default, PIN) with health, alarms,
  thumbnails of the main stream and tiles, and recent events.
- **In-app updates**: checks GitHub releases (or a custom manifest URL) and installs a newer StreamScope.exe only if Windows
  confirms it is signed by the same certificate; StreamScope restarts to finish. Pushing a `v*` tag makes the GitHub workflow
  publish a release (signed when the `SIGNING_PFX_BASE64` / `SIGNING_PFX_PASSWORD` secrets are set).
- **Multiview**: up to 9 tiles (2/3/4/6/9), saved layouts, short-term loudness per tile, tiles play through FFmpeg (with the
  browser engine as fallback for HLS), automatic reconnect, and tile alarms go to notifications / alarm sound / webhook.

## Sessions, file locations and panels (1.7)

- **Session name**: type a name in the box next to the StreamScope logo (recent names are suggested). It appears in reports,
  alerts, webhooks and the events list.
- **Where files go** (Options → Files & sessions): choose any folder (default Documents\StreamScope). With *Subfolder for each session name*
  on, files go to `<folder>\<session name>\` (snapshots in `snapshots\`, clips in `clips\`), and file names start with the session name.
  Reports, CSV files and caption transcripts are saved there too. The Events panel's *Folder* button opens the session's folder.
- **Collapsible panels**: click any panel's or graph's title to fold it to its title bar; StreamScope remembers it.
  *Expand all panels* / *Collapse all* are in Options → Appearance.
- **Rearrange panels**: in the Data view, drag a panel in the bottom-right area by its title to move it (graphs stay put).
  The order is remembered; *Reset panel order* is in Options → Appearance.

## Interface updates (StreamScope-ui.zip)

Most fixes only touch the interface (layout, stats, graphs, the HLS/WebRTC/FFmpeg players). They can ship as
**`StreamScope-ui.zip`** without a new exe:

1. Put `StreamScope-ui.zip` in the same folder as `StreamScope.exe`. Don't extract it.
2. Restart StreamScope. The Log's first line shows which interface is running, e.g. `interface: update 1.5.4 (StreamScope-ui.zip)`.

An update is only used if it's newer than the interface built into the exe and is compatible with the exe version.
Otherwise it's ignored (and the session log says why), so leaving an old zip in place is harmless.
Because the exe doesn't change, Windows has nothing new to re-check.

## Code signing (self-signed)

`StreamScope.exe` and the bundled `ffmpeg.exe` are signed with the **StreamScope Code Signing** certificate
(SHA-1 thumbprint `26C9A0110F7D7741FB5924BAC53BA1000C2F46FF`, valid to 2036). It's self-signed, so each PC must trust it once:

1. Unblock and extract the zip.
2. Open the `cert` folder and double-click **Install-StreamScope-Certificate.cmd**. Approve the administrator prompt.
   It adds the certificate to *Trusted Root Certification Authorities* and *Trusted Publishers* for this PC.
3. Start StreamScope. Properties → Digital Signatures shows "StreamScope Code Signing" as valid.

Future builds signed with the same certificate are trusted automatically; you don't need to install it again.

- The certificate can only sign code (it can't issue other certificates). Installing it means "trust code signed by this key".
- To remove it, run `certlm.msc` and delete "StreamScope Code Signing" from both stores.
- **Limit:** Windows 11 *Smart App Control* only accepts certificates from Microsoft-approved authorities, so self-signing
  won't satisfy it. With Smart App Control on, you need a publicly trusted certificate (e.g. Microsoft Trusted Signing).
  It does work with company policies that allow a publisher certificate (AppLocker / WDAC) and with SmartScreen/Defender reputation.

## If Windows blocks StreamScope

StreamScope isn't code-signed yet, so Windows judges each new build by reputation. A brand-new build is "unknown" until it earns trust.

1. **Unblock the zip before extracting.** Right-click `StreamScope-win-x64.zip` → **Properties** → tick **Unblock** → **OK**, then extract.
   This removes the "downloaded from the internet" mark that triggers most warnings.
2. **"Windows protected your PC" (SmartScreen):** click **More info → Run anyway**.
3. **Browser says the download is "untrusted" / "not commonly downloaded":** choose **Keep** (Edge: ⋯ → Keep → Show more → Keep anyway).
4. **Microsoft Defender quarantined it** (often a generic "Wacatac"-style false positive for new unsigned apps):
   Windows Security → Virus & threat protection → **Protection history** → Allow/Restore. Then report the false positive at
   https://www.microsoft.com/wdsi/filesubmission so future builds are recognised.
5. **Smart App Control** (Windows 11) blocks unsigned apps with no override. The only real fix is a signed build, see below.

The permanent fix is **code signing** with a trusted certificate (e.g. Microsoft Trusted Signing, or an OV/EV code-signing certificate).
Signed builds keep their reputation from version to version.

## FFmpeg engine (default for SRT)

SRT plays through **FFmpeg** by default (*Options → FFmpeg engine → Play SRT with*).

1. FFmpeg (bundled, with libsrt) receives the stream as an SRT caller, using your latency, passphrase, key length and stream ID.
2. Video is passed through untouched.
3. Audio is re-encoded to AAC 48 kHz with `aresample=async`, which smooths out timestamp gaps and jumps in the source.
   That's what removes skipping and stuttering audio.
4. A local relay on `127.0.0.1` feeds the result to the built-in browser engine (mpegts.js), with latency chasing to stay near live.
   Audio meters and loudness work as for HLS.

The **FFmpeg** section shows input speed (below 1× = the network can't keep up), player buffer, TS continuity errors
(packet loss the SRT link couldn't recover), corrupt packets and timestamp warnings. The Diagnosis line explains them.

- Choose **FFmpeg** in the engine menu to use it for any URL (RTMP, UDP, RTSP, HTTP…).
- For HEVC sources your PC can't decode in the browser, turn on *Re-encode video to H.264* (uses CPU).
- FFmpeg is unpacked to `%LOCALAPPDATA%\StreamScope\ffmpeg` on first use. An `ffmpeg.exe` placed next to `StreamScope.exe` takes priority.
- Captions aren't extracted on this engine. Use the VLC engine to show SRT captions on the video.

**VLC + SRT:** if you use VLC and the log shows `d3d11va: not enough decoding slices`, set *Options → Hardware decoder* to **DXVA2** or **Off**.

## SRT tips

- **Latency** is the most important SRT setting. Left blank, StreamScope uses **1000 ms** (VLC's own default is
  125 ms, too low for internet links). Use at least **4× the round-trip time**. The *Diagnosis* line warns when it's too low and tells you the value to set.
- If SRT/UDP/RTSP video is still choppy, turn on *Options → Smooth live playback*. It adds at least 1.5 s of buffer and stops VLC chasing
  network timing jitter. For interlaced (1080i) sources, *Force deinterlace* removes motion judder.
- **Diagnosis** (in Playback health) reads VLC's timing warnings to name the cause: input arriving late, frames decoded late,
  packet loss, or an SRT latency below 4× RTT. It suggests the fix.

## Troubleshooting crashes

- Every session writes a log to `%LOCALAPPDATA%\StreamScope\logs\session_*.log` as it runs (the last 10 are kept).
- If StreamScope ever closes unexpectedly, the next launch explains it. It shows what was playing, and the module Windows
  says crashed (from the Windows Application event log). It also saves `crash_report_*.txt` in the same folder,
  with the event-log entry and the last lines of the session log. Please send that file.
- If the crash happened during VLC playback with VLC audio meters on, the meters are switched off automatically for the next run.
- If the embedded browser's page process crashes, the UI reloads by itself.

## Other features
- **Stats overlay on video**: draws key numbers onto the picture, so you still see them in fullscreen.
- **Record CSV**: writes one row per second of every metric to `Documents\StreamScope\stats_*.csv`.
- **Copy Report**: copies a text summary of all current stats to the clipboard.
- **Snapshot** (Ctrl+S): saves a PNG to `Pictures\StreamScope`.
- **Auto-reconnect**: if a live stream errors or ends, it retries with back-off (up to 10 s between tries) and counts reconnects.
- **Network cache (ms)**: VLC's buffer size. Lower means less latency, higher means more resilience. It applies on the next Play.
- **HW decoding** toggle (DXVA2/D3D11), volume, recent-URL history, and settings saved to `%APPDATA%\StreamScope`.
- Event log showing connection events and VLC warnings and errors.

**Keys:** F11 / double-click = fullscreen, Esc = exit fullscreen, Space = pause, Ctrl+L = focus URL, Ctrl+S = snapshot.

## Building from source

Requires the .NET 8 SDK on Windows:

```
dotnet publish -c Release -o publish
```

`publish\` then contains just `StreamScope.exe`. The build zips the LibVLC runtime from the NuGet package
into `obj/` and embeds it. You can open the project in Visual Studio 2022 or Rider too.

Project layout:
- `web/index.html`, `web/app.css`, `web/app.js`: the whole UI. That includes the layout, stats engine, health score, graphs,
  the WebRTC/WHEP client, and reconnect logic. The files are embedded in the exe and served to WebView2.
- `MainForm.cs`: the native shell. It hosts WebView2 and LibVLC, and positions the VLC video window over the page's video area.
  It also handles WHEP HTTP signalling, which avoids browser CORS limits, plus CSV files, snapshots, and dialogs.
- `NetProbe.cs`: RTT, jitter, and loss probe for VLC streams (ICMP with TCP fallback)
- `AppSettings.cs`: saved settings and recent URLs

UI development tip: open `web/index.html` in Chrome or Edge directly. WHEP URLs play in the browser too, provided
the server sends CORS headers.

## Third-party components

- LibVLC and LibVLCSharp: LGPL-2.1
- FFmpeg 9.0.2 (Windows x64 build with libsrt and libx264, from the `imageio-ffmpeg` distribution): GPL. It is shipped as a separate
  program (`ffmpeg.exe`) that StreamScope runs. Source code: https://ffmpeg.org/download.html
- hls.js and mpegts.js: Apache-2.0. (hls.js is patched to declare AAC-LC audio as AAC-LC instead of HE-AAC in Chromium; WebView2's
  Windows AAC decoder can otherwise play some AAC-LC streams silently.) NAudio: MIT.
- libsrt (from the SrtSharp package by Cinegy, `srt_swig_csharp.dll`): MPL-2.0. Used for SRT link statistics; fetched by the build, not committed.

The source zip doesn't include `third_party/ffmpeg/ffmpeg.exe` (105 MB). To build with the FFmpeg engine, place an ffmpeg.exe there.
Without it, the build still works and SRT falls back to VLC.

## macOS

StreamScope also runs on macOS 12 or newer. There are two builds, `StreamScope-<version>-mac-Apple-Silicon.zip` and `…-mac-Intel.zip`.
It uses the same interface and engine code, hosted in a native WebKit window ([Photino](https://www.tryphotino.io/)) instead of WebView2.
The Mac version has no VLC engine: FFmpeg (7.1, bundled inside the app) plays RTSP, RTMP, UDP, HTTP and files. There's no tray, no
SRT link statistics and no GPU load figure. The app is ad-hoc signed but not notarized, so open it the first time with right-click → Open.

Build it with `tools/make-mac-app.sh osx-arm64|osx-x64 <macOS ffmpeg binary>`; the source is in `mac/`. CI builds both on a macOS runner.
