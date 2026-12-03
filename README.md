# V380 Capture

Local CCTV desk app for V380 cameras on the same network. It syncs SD card clips to normal MP4 files, watches live, records the live stream, and can save only when motion is seen.

Nothing here signs in to a V380 cloud account. Camera passwords stay on this PC and are never stored in the repository.

![Setup page](docs/ui.png)

## What it does

- **SD sync** - copies finished camera clips to this PC as MP4 files
- **Live view** - shows the camera picture, including multi-view layouts when the camera stacks three views
- **Live recording** - saves the live stream in up to 5-minute clips
- **Motion recording** - starts on movement (100% sensitivity by default) and stops 10 seconds after motion ends
- **Files desk** - Icons or List, day/hour groups, download and delete on each still

![File list with Motion badge](docs/files.jpg)

![Motion clip still](docs/motion-clip.jpg)

![Live view](docs/live.jpg)

## Recording modes

Choose the mode in **Settings** → **Live recording**. **Motion** is the default. While **Live** is open, a badge appears only when a clip is actually being saved:

| Settings mode | Live badge while saving | Files badge on saved clips |
| --- | --- | --- |
| **Off** | none | - |
| **Motion** (default) | **Motion** | **Motion** |
| **Continuous** | **Continuous** | **Streamed** |

Motion counts only frames above the minimum percent (default **2%**). A motion clip is kept only if that qualifying motion lasts at least the minimum seconds (default **4**); shorter bursts are discarded. Recording stops 10 seconds after the last qualifying movement. Continuous saves in up to 5-minute clips. Settings stay in `runtime/live.json`.

## Install on Windows

Download **V380Capture-Setup.exe** from the [latest release](https://github.com/torrefrancae/v380-capture/releases/latest/download/V380Capture-Setup.exe). User steps, including the browser warning for this unsigned installer, are in [INSTALL.md](INSTALL.md).

The installer does not need administrator rights. It places the app in the user profile, adds Start menu and desktop shortcuts, and opens the setup page. Node.js and ffmpeg are inside the installer.

Then:

1. Click **Find on network**, or **Scan V380** after signing in to the V380 app on this PC.
2. Select the camera and enter its device username and device password.
3. Click **Save camera**, or click **Start download**.
4. Use **Settings**, **Files**, and **Live** at the top left.

The device login is the camera username and password from the V380 phone app (three dots → **Settings** → **Password** → **Change device password**). That is separate from the V380 account email.

Default download is the last 7 days. **Or one date** limits to one day. Closing the page leaves the download running. Pause holds it; Play continues. The service restarts itself at 3:00 and continues a download that is not paused.

### Files

Clips land in day and hour rows. Icons is the default. Each still shows start time, length, and badges:

- **Streamed** - continuous live recording
- **Motion** - motion-triggered live recording

**Download** and **Delete** sit at the bottom right of each icon. Delete removes the copy on this PC only and blocks sync from fetching that clip again. Auto-deleted keep-limit clips stay in the list crossed out until the keep window is raised.

**Keep local videos** defaults to 30 days. Older copies are removed one-in one-out when new ones arrive. Clear the number to keep every saved video. The camera SD card is left as it is.

The browser opens `http://localhost:8787` on that PC (or `http://127.0.0.1:8787`).

## How it works

```mermaid
flowchart LR
  page[Setup page]
  service[Capture service]
  camera[V380 camera]
  card[SD card]
  files[MP4 files]
  page --> service
  service -->|"TCP 8800"| camera
  camera --> card
  service -->|"sync / live / motion"| files
```

1. A UDP broadcast asks cameras on the LAN for address and device id.
2. Login is a binary request on TCP 8800. The password is wrapped with AES-128-ECB before it leaves the PC.
3. SD sync reads the recording index by day, decrypts finished segments, and muxes them to MP4 with ffmpeg copy.
4. Live decrypts the HEVC stream, shows MJPEG in the page, and can tee the same stream into 5-minute or motion-gated MP4 files.
5. Motion compares low-res gray frames. Sensitivity 100 is the easiest to trigger. After the last motion, recording holds for 10 seconds, then stops.

## Develop

Requirements: Node.js 20 and ffmpeg on `PATH`.

```bash
npm install
npm run ui
```

Open `http://127.0.0.1:8787`.

```bash
npm run sync -- --days 1
npm run sync -- --date 2026-11-17
npm run sync -- --limit 5
npm run build
```

## Windows package

GitHub Actions on `windows-latest` builds `V380Capture-Setup.exe` when `main` is pushed or a `v*` tag is created. The workflow bundles the server, ships Node and ffmpeg, and compiles `installer/V380Capture.iss`.

## Layout

| Path | Role |
| --- | --- |
| `src/server.ts` | Local page and HTTP API |
| `src/session.ts` | Discovery, login, media key |
| `src/recordings.ts` | SD index, playback, MP4 mux |
| `src/job.ts` | Download loop |
| `src/live.ts` | Live stream and motion tee |
| `src/live-record.ts` | 5-minute / motion-gated recorder |
| `src/live-settings.ts` | Persistent record mode |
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
- Pause holds a download and removes a half-written MP4. Play continues from clips already saved.
