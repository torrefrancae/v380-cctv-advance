# V380 Live

Local-network CCTV software for V380 cameras: one shared live pull, motion-gated recording, and on-device person detection that keeps the clip and builds a stills timeline while someone is in frame.

No V380 cloud login. Camera passwords stay on this PC and never enter the repository.

![Setup page](docs/ui.png)

## Why it exists

Most “smart camera” apps push video to a vendor cloud. This one stays on your LAN: decrypt HEVC once, fan live MJPEG to every open browser, record only when motion (or a person) earns it, and keep an auditable desk of clips and human stills.

## Highlights

- **One camera pull, many browsers**  -  HEVC decrypts once; MJPEG fans out to every open Live tab
- **Motion that earns its keep**  -  percent + minimum-seconds gates, soft continue window, running qualify readout on the badge
- **Human detect on the edge**  -  COCO-SSD lite (TensorFlow.js CPU) runs while motion is hot; a hit force-keeps the clip
- **Multi-still Humans desk**  -  rescans every 10s (configurable) during a burst; stills stack under one thumbnail with a filmstrip and ← → browse
- **Notice you can hear**  -  soft bundled MP3 chime (optional custom upload) on Live hits and human clip opens
- **CCTV-shaped UI**  -  Files / Humans / Live desks, tabbed Settings, wall-clock transport, day `cctv.json` motion graphs
- **Windows installer**  -  GitHub Actions builds `V380Live-Setup.exe` on `main`

![File list with Motion badge](docs/files.jpg)

![Motion clip still](docs/motion-clip.jpg)

![Live view](docs/live.jpg)

## What you get

| Desk | Role |
| --- | --- |
| **Live** | Multi-pane layouts for stacked camera views; Motion / Continuous / Human badges |
| **Files** | Icons or List, day/hour groups, download/delete, hide-older per day |
| **Humans** | Detection stills with multi-frame filmstrip under each thumbnail |
| **Settings** | Camera · Storage · Recording · Human |

## Settings

| Tab | What you configure |
| --- | --- |
| **Camera** | Name, IP, device id, device username/password, save / check / remove |
| **Storage** | Save folder, keep-local window |
| **Recording** | Off / Motion / Continuous, motion percent, minimum seconds, continue window |
| **Human** | Detect on/off, score, **rescan seconds** (default 10), notice sound, Play / Upload MP3 |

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

- Toggle under **Settings → Human** (default **on**), score floor default **0.45**, rescan every **10** seconds while the burst is open.
- Runs only while motion is above the minimum percent.
- Engine: **TensorFlow.js** (CPU) + **COCO-SSD** `lite_mobilenet_v2` on a downscaled live JPEG (`jpeg-js`), class `person`.
- First hit: clip is **kept immediately**; JPEG saved as the Humans cover (`…/humans/HHMMSS/000.jpg`).
- Later hits in the same burst append `001.jpg`, `002.jpg`, … Open **Humans** for the filmstrip; ← → steps stills.
- Soft ~1s MP3 chime (`public/sounds/human-chime.mp3`, optional custom upload). Plays on Live human hits and when you open a human-tagged clip.

Settings live in `runtime/live.json`. Custom chimes live in `runtime/human-chime.mp3`.

Each day folder gets `cctv.json`: clip id → motion graph (`t` ms, `p` percent) and optional human fields. `GET /api/cctv?day=YYYY-MM-DD`.

## Install on Windows

Download **V380Live-Setup.exe** from the [latest release](https://github.com/torrefrancae/v380-live/releases/latest/download/V380Live-Setup.exe). Steps (including the unsigned-installer browser warning) are in [INSTALL.md](INSTALL.md).

No admin rights required. The installer puts the app in the user profile, adds Start menu and desktop shortcuts, and opens the setup page with Node.js and ffmpeg bundled.

1. **Find on network**, or **Scan V380** after signing in to the V380 app on this PC.
2. Select the camera; enter device username and password.
3. **Save camera**.
4. Use **Settings**, **Files**, **Humans**, and **Live**.

Device login is the camera password from the V380 phone app (⋯ → **Settings** → **Password** → **Change device password**), not the V380 account email.

Closing the page leaves recording rules running. The service can restart itself at 3:00.

### Files & Humans

Day and hour rows; Icons is the default. Badges:

- **Streamed**  -  continuous live recording  
- **Motion**  -  motion-triggered live recording  
- **Human** (blue)  -  person detected on that motion clip  

**Download** / **Delete** on each icon. Delete removes the local copy only. **Hide older** tucks earlier hours for a day without deleting.

**Keep local videos** defaults to 30 days (one-in, one-out). Clear the amount to keep everything.

Open `http://localhost:8787` or `http://127.0.0.1:8787`.

## How it works

```mermaid
flowchart LR
  page[Desk UI]
  service[Live service]
  camera[V380 camera]
  files[MP4 + human stills]
  page --> service
  service -->|"TCP 8800"| camera
  service -->|"live / motion / human"| files
```

1. UDP discovery finds cameras on the LAN.
2. Login on TCP 8800; password wrapped with AES-128-ECB before it leaves the PC.
3. Live decrypts HEVC once, fans MJPEG to browsers, and tees continuous or motion-gated MP4s.
4. Motion diffs low-res gray frames; short bursts drop unless a person is found; continue window holds after motion fades.
5. While motion is hot, a low-res person detector rescans on an interval; hits force-keep the clip and append stills under one Humans thumbnail.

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
| `src/live.ts` | Live hub, MJPEG fan-out, motion tee, human scan |
| `src/live-record.ts` | Continuous / motion-gated recorder |
| `src/live-settings.ts` | Record + human-detect + sound settings |
| `src/human-detect.ts` | Motion-gated person check |
| `src/human-shots.ts` | Multi-still Humans groups |
| `src/motion.ts` | Frame motion detector |
| `src/media.ts` | Saved clips, download, playback |
| `src/keep.ts` | Local keep limit |
| `public/index.html` | Desk UI (Files / Humans / Live) |
| `public/sounds/human-chime.mp3` | Default human notice chime |
| `INSTALL.md` | Windows install steps |
| `installer/` | Inno Setup and launchers |
| `docs/` | Screenshots |

## Security

- `.env` and `runtime/` are gitignored  -  do not commit passwords or recordings.
- Saved camera logins stay in `runtime/` on that PC.
- Live rules stay in `runtime/live.json` on that PC.
- Optional custom chime stays in `runtime/human-chime.mp3` on that PC.
