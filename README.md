# V380 Live

Local CCTV desk app for V380 cameras on the same network. It watches live, records the live stream, and can keep clips when motion (and optionally a person) is seen.

Nothing here signs in to a V380 cloud account. Camera passwords stay on this PC and are never stored in the repository.

![Setup page](docs/ui.png)

## What it does

- **Live view**  -  camera picture with multi-view layouts when the camera stacks several panes
- **Shared live pull**  -  one camera decode on the server fans MJPEG out to every open browser
- **Live recording**  -  saves the live stream in up to 5-minute clips
- **Motion recording**  -  starts on movement, holds after motion drops, discards short bursts
- **Human detect (low quality)**  -  after motion rises, a low-res person check can keep the clip immediately
- **Files desk**  -  Icons or List, day/hour groups, download and delete; Motion / Streamed / Human badges

![File list with Motion badge](docs/files.jpg)

![Motion clip still](docs/motion-clip.jpg)

![Live view](docs/live.jpg)

## Recording modes

Choose the mode in **Settings** → **Live recording**. **Motion** is the default. While **Live** is open, a badge appears only when a clip is actually being saved:

| Settings mode | Live badge while saving | Files badge on saved clips |
| --- | --- | --- |
| **Off** | none | - |
| **Motion** (default) | **Motion** (+ blue **Human** when a person is found) | **Motion** (+ blue **Human** icon when that clip kept a person) |
| **Continuous** | **Continuous** | **Streamed** |

### Motion gates

- Count only frames above the **minimum percent** (default **2%**).
- Keep a motion clip only if qualifying motion lasts at least the **minimum seconds** (default **4**); shorter bursts are discarded.
- After motion drops, recording continues for the **continue seconds** (default **10**).
- During that window, a softer **continue percent** (default **0.5%**) resets the timer. It does not start or qualify a new clip.
- Live and clip preview show running qualify seconds on the Motion badge (not a fixed `total/min` ratio).

### Human detect

- Off unless **Human detect** is on in Settings (default **on**).
- Runs only while motion is above the minimum percent (quiet scenes are not scanned).
- Uses a downscaled live JPEG with **TensorFlow.js** + **COCO-SSD** (`lite_mobilenet_v2`), looking for the `person` class above a score floor (default **0.45**).
- When a person is found, the open clip is **kept immediately**  -  no wait for minimum motion seconds.
- A separate blue **Human** badge appears beside Motion on Live, clip preview, and Files.

Settings stay in `runtime/live.json`.

Each saved day folder also gets one `cctv.json`. It maps every kept clip by unique id to its motion graph (`t` ms from clip start, `p` percent) and optional human flags. Read it with `GET /api/cctv?day=YYYY-MM-DD`.

## Install on Windows

Download **V380Live-Setup.exe** from the [latest release](https://github.com/torrefrancae/v380-live/releases/latest/download/V380Live-Setup.exe). User steps, including the browser warning for this unsigned installer, are in [INSTALL.md](INSTALL.md).

The installer does not need administrator rights. It places the app in the user profile, adds Start menu and desktop shortcuts, and opens the setup page. Node.js and ffmpeg are inside the installer.

Then:

1. Click **Find on network**, or **Scan V380** after signing in to the V380 app on this PC.
2. Select the camera and enter its device username and device password.
3. Click **Save camera**.
4. Use **Settings**, **Files**, and **Live** at the top left.

The device login is the camera username and password from the V380 phone app (three dots → **Settings** → **Password** → **Change device password**). That is separate from the V380 account email.

Closing the page leaves live recording rules running. The service restarts itself at 3:00.

### Files

Clips land in day and hour rows. Icons is the default. Each still shows start time, length, and badges:

- **Streamed**  -  continuous live recording
- **Motion**  -  motion-triggered live recording
- **Human** (blue icon)  -  person was detected on that motion clip

**Download** and **Delete** sit at the bottom right of each icon. Delete removes the copy on this PC only. Auto-deleted keep-limit clips stay in the list crossed out until the keep window is raised. Per day, **Hide older** can tuck earlier hours out of the way without deleting files.

**Keep local videos** defaults to 30 days. Older copies are removed one-in one-out when new ones arrive. Clear the number to keep every saved video. The camera SD card is left as it is (SD sync is off).

The browser opens `http://localhost:8787` on that PC (or `http://127.0.0.1:8787`).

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

1. A UDP broadcast asks cameras on the LAN for address and device id.
2. Login is a binary request on TCP 8800. The password is wrapped with AES-128-ECB before it leaves the PC.
3. Live decrypts the HEVC stream once on the server, fans MJPEG out to every open browser, and can tee the same stream into continuous or motion-gated MP4 files.
4. Motion compares low-res gray frames. Only frames above the minimum percent count; clips shorter than the minimum seconds are discarded unless a person is found. After the last qualifying motion, recording holds for the continue window, then stops.
5. When motion is hot, a low-res person detector may run on the latest live JPEG. A hit force-keeps that clip.

## Stack

| Layer | Choice |
| --- | --- |
| Runtime | Node.js 20 (ESM), TypeScript |
| HTTP | Node `http` (no Express) |
| UI | Vanilla HTML / CSS / JS desk (`public/index.html`) |
| Media | ffmpeg (HEVC decrypt/mux, MJPEG live, gray motion frames) |
| Motion | Custom frame-diff on 160×90 gray samples |
| Human detect | `@tensorflow/tfjs` + `@tensorflow-models/coco-ssd` + `jpeg-js` |
| Device list | `sql.js` (read V380 local DB for Scan V380) |
| Build | `esbuild`, `tsx`, TypeScript |
| Windows package | Inno Setup + GitHub Actions |

## Develop

Requirements: Node.js 20 and ffmpeg on `PATH`.

```bash
npm install
npm run ui
```

Open `http://127.0.0.1:8787`.

```bash
npm run build
```

`npm run build` bundles the server and leaves TensorFlow / jpeg-js as externals so they load from `node_modules` at runtime.

## Windows package

GitHub Actions on `windows-latest` builds `V380Live-Setup.exe` when `main` is pushed or a `v*` tag is created. The workflow bundles the server, ships Node and ffmpeg, and compiles `installer/V380Live.iss`.

## Layout

| Path | Role |
| --- | --- |
| `src/server.ts` | Local page and HTTP API |
| `src/session.ts` | Discovery, login, media key |
| `src/features.ts` | Feature flags (SD sync off) |
| `src/cctv-day.ts` | Per-day `cctv.json` motion graphs keyed by clip id |
| `src/live.ts` | Live hub, MJPEG fan-out, motion tee |
| `src/live-record.ts` | Continuous / motion-gated recorder |
| `src/live-settings.ts` | Persistent record + human-detect settings |
| `src/human-detect.ts` | Motion-gated low-res person check |
| `src/motion.ts` | Frame motion detector |
| `src/media.ts` | Saved clips, download, playback |
| `src/keep.ts` | Local keep limit |
| `public/index.html` | Desk UI |
| `INSTALL.md` | Windows install steps |
| `installer/` | Inno Setup and launchers |
| `docs/` | Screenshots for this README |

## Security

- `.env` and `runtime/` are gitignored. Do not commit camera passwords or recording files.
- Saved camera logins stay in `runtime/` on that PC.
- Live recording rules stay in `runtime/live.json` on that PC.
