# V380 Live

A local CCTV desk for V380 cameras on the same network: shared live view, motion-gated recording, and a low-res person check that can keep a clip the moment someone appears.

No V380 cloud login. Camera passwords stay on this PC and never enter the repository.

![Setup page](docs/ui.png)

## Highlights

- **One camera pull, many browsers**  -  HEVC decrypts once; MJPEG fans out to every open Live tab
- **Motion that earns its keep**  -  percent + minimum-seconds gates, soft continue window, running qualify readout on the badge
- **Human detect when it matters**  -  COCO-SSD lite runs only after motion rises; a hit force-keeps the clip and stops further person scans for that burst
- **Notice you can hear**  -  soft bundled MP3 chime (optional custom upload) on Live hits and human clip previews
- **Settings that stay organized**  -  Camera / Storage / Recording / Human tabs, with Play sound for quick review
- **Clip transport that reads like CCTV**  -  left: wall-clock at the playhead; right: relative `00:00 / duration`
- **Day graph file**  -  each recording day writes `cctv.json` (clip id, motion samples, optional human flags)

![File list with Motion badge](docs/files.jpg)

![Motion clip still](docs/motion-clip.jpg)

![Live view](docs/live.jpg)

## What it does

- **Live view** with multi-pane layouts when the camera stacks views
- **Live recording** in up to 5-minute clips (continuous) or motion bursts
- **Files desk**  -  Icons or List, day/hour groups, download/delete, hide-older per day
- **Humans desk**  -  JPEG stills captured at the moment Live detects a person (layout / maximize / close like clip preview)
- **Tabbed Settings**  -  Camera, Storage, Recording, and Human

## Settings

| Tab | What you configure |
| --- | --- |
| **Camera** | Name, IP, device id, device username/password, save / check / remove |
| **Storage** | Save folder, keep-local window (and SD download controls only if that feature is on) |
| **Recording** | Off / Motion / Continuous, motion percent, minimum seconds, continue window |
| **Human** | Detect on/off + score, notice sound on/off, Play / Upload MP3 / Use bundled |

The last Settings tab you used is remembered in the browser.

## Recording modes

**Settings → Recording**. **Motion** is the default. The Live badge appears only while a clip is actually saving:

| Settings mode | Live badge while saving | Files badge on saved clips |
| --- | --- | --- |
| **Off** | none | - |
| **Motion** (default) | **Motion** (+ blue **Human** when a person is found) | **Motion** (+ blue **Human** when that clip kept a person) |
| **Continuous** | **Continuous** | **Streamed** |

### Motion gates

- Count frames above the **minimum percent** (default **2%**).
- Keep a motion clip only if qualifying motion lasts at least the **minimum seconds** (default **4**); shorter bursts are discarded.
- After motion drops, recording continues for the **continue seconds** (default **10**).
- In that window, a softer **continue percent** (default **0.5%**) resets the timer without starting or qualifying a new clip.
- Live and clip preview show **running** qualify seconds on the Motion badge.

### Human detect

- Toggle under **Settings → Human** (default **on**), score floor default **0.45**.
- Runs only while motion is above the minimum percent.
- Engine: **TensorFlow.js** (CPU) + **COCO-SSD** `lite_mobilenet_v2` on a downscaled live JPEG (`jpeg-js`), class `person`.
- On a hit: clip is **kept immediately** (no minimum-seconds wait). While the motion burst stays open, person checks repeat every **Rescan seconds** (default **10**); each hit adds another still under the same Humans thumbnail.
- Stills live under `YYYY-MM-DD/humans/HHMMSS/000.jpg` (+ `001.jpg`…). Open **Humans** to browse; ← → steps through stills in the filmstrip.
- Blue **Human** badge on Live, clip preview, and Files.
- Soft ~1s MP3 chime (`public/sounds/human-chime.mp3`, optional custom upload via Settings). Plays on Live human hits and when you open a human-tagged clip preview (once per burst / clip open). Use **Play sound** to review anytime.

Settings live in `runtime/live.json`. Custom chimes live in `runtime/human-chime.mp3`.

Each day folder gets `cctv.json`: clip id → motion graph (`t` ms, `p` percent) and optional human fields. `GET /api/cctv?day=YYYY-MM-DD`.

## Install on Windows

Download **V380Live-Setup.exe** from the [latest release](https://github.com/torrefrancae/v380-live/releases/latest/download/V380Live-Setup.exe). Steps (including the unsigned-installer browser warning) are in [INSTALL.md](INSTALL.md).

No admin rights required. The installer puts the app in the user profile, adds Start menu and desktop shortcuts, and opens the setup page with Node.js and ffmpeg bundled.

1. **Find on network**, or **Scan V380** after signing in to the V380 app on this PC.
2. Select the camera; enter device username and password.
3. **Save camera**.
4. Use **Settings**, **Files**, and **Live**.

Device login is the camera password from the V380 phone app (⋯ → **Settings** → **Password** → **Change device password**), not the V380 account email.

Closing the page leaves recording rules running. The service restarts itself at 3:00.

### Files

Day and hour rows; Icons is the default. Badges:

- **Streamed**  -  continuous live recording  
- **Motion**  -  motion-triggered live recording  
- **Human** (blue)  -  person detected on that motion clip  

**Download** / **Delete** on each icon. Delete removes the local copy only. Keep-limit auto-deletes stay crossed out until the keep window is raised. **Hide older** tucks earlier hours for a day without deleting.

**Keep local videos** defaults to 30 days (one-in, one-out). Clear the amount to keep everything. Camera SD sync is off.

Open `http://localhost:8787` or `http://127.0.0.1:8787`.

## How it works

```mermaid
flowchart LR
  page[Setup page]
  service[Live service]
  camera[V380 camera]
  files[MP4 files]
  page --> service
  service -->|"TCP 8800"| camera
  service -->|"live / motion / human"| files
```

1. UDP discovery finds cameras on the LAN.
2. Login on TCP 8800; password wrapped with AES-128-ECB before it leaves the PC.
3. Live decrypts HEVC once, fans MJPEG to browsers, and tees continuous or motion-gated MP4s.
4. Motion diffs low-res gray frames; short bursts drop unless a person is found; continue window holds after motion fades.
5. When motion is hot, a low-res person detector may run once per burst; a hit force-keeps the clip and can play the notice chime.

## Stack

| Layer | Choice |
| --- | --- |
| Runtime | Node.js 20 (ESM), TypeScript |
| HTTP | Node `http` (no Express) |
| UI | Vanilla HTML / CSS / JS desk with tabbed Settings |
| Notice sound | Bundled MP3 + optional custom upload; Web Audio fallback |
| Media | ffmpeg (HEVC, MJPEG, gray motion frames) |
| Motion | Custom frame-diff @ 160×90 |
| Human detect | `@tensorflow/tfjs` + `@tensorflow-models/coco-ssd` + `jpeg-js` |
| Device list | `sql.js` (Scan V380 local DB) |
| Build | `esbuild`, `tsx`, TypeScript |
| Windows package | Inno Setup + GitHub Actions |

## Develop

Node.js 20 and ffmpeg on `PATH`:

```bash
npm install
npm run ui
```

Open `http://127.0.0.1:8787`.

```bash
npm run build
```

Build bundles the server and leaves TensorFlow / jpeg-js external so they load from `node_modules` at runtime.

## Windows package

GitHub Actions on `windows-latest` builds `V380Live-Setup.exe` on `main` pushes and `v*` tags (Node + ffmpeg + `installer/V380Live.iss`).

## Layout

| Path | Role |
| --- | --- |
| `src/server.ts` | Local page and HTTP API |
| `src/session.ts` | Discovery, login, media key |
| `src/features.ts` | Feature flags (SD sync off) |
| `src/cctv-day.ts` | Per-day `cctv.json` |
| `src/live.ts` | Live hub, MJPEG fan-out, motion tee |
| `src/live-record.ts` | Continuous / motion-gated recorder |
| `src/live-settings.ts` | Record + human-detect + sound settings |
| `src/human-detect.ts` | Motion-gated person check |
| `src/motion.ts` | Frame motion detector |
| `src/media.ts` | Saved clips, download, playback |
| `src/keep.ts` | Local keep limit |
| `public/index.html` | Desk UI (tabbed Settings) |
| `public/sounds/human-chime.mp3` | Default human notice chime |
| `INSTALL.md` | Windows install steps |
| `installer/` | Inno Setup and launchers |
| `docs/` | Screenshots |

## Security

- `.env` and `runtime/` are gitignored  -  do not commit passwords or recordings.
- Saved camera logins stay in `runtime/` on that PC.
- Live rules stay in `runtime/live.json` on that PC.
- Optional custom chime stays in `runtime/human-chime.mp3` on that PC.
