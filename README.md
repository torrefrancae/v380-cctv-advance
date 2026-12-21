# V380 CCTV Advance

Local-network CCTV for more than one camera protocol. One process speaks a V380 camera's own session and opens an ONVIF camera over RTSP, fans each live picture out to every open browser, records only when motion earns it, and runs person and face detection on the PC. Nothing is uploaded to a vendor cloud. Camera passwords stay on this machine and never enter the repository.

The same screen is the product on a phone and on a desktop. The camera list sits on the title line for Live, Videos, Screenshots, and Faces. **All cameras** puts every lens on one grid that fills the picture area. A wide window gets thumbnail size and sort. A phone gets that same grid and a thumb-sized tab bar. Refresh keeps the camera, the tab, the day, and the open still.

![Live grid on a wide screen](docs/live.jpg)

![The same live grid on a phone](docs/phone.jpg)

## Why it exists

Vendor camera apps treat the cloud as the product. This one treats the LAN as the product: speak the camera's own protocol, decrypt HEVC once, and keep an auditable library of clips, person stills, and face crops on disk you control.

What a reader can verify in the source:

- **Protocol, not a wrapper.** UDP discovery, a TCP 8800 session, and an AES-128-ECB password wrap before the secret leaves the PC.
- **Two protocols, one player.** The same page also finds an ONVIF camera on the LAN, takes its RTSP URI, and draws it as one lens. A host that answers both searches is kept as the ONVIF camera.
- **Every lens on one grid.** **All cameras** splits a stacked camera into its lenses and places the single-lens camera beside them. The grid uses the whole picture area. Each picture uses the full width of its part. **1**-**4** opens one part. **All** brings every part back. Layout, talk, and volume stay with the camera that supports them. Motion is measured on each lens. The moving lens gets a **Motion** badge on its top right.
- **Watch the clip while it is still recording.** Every 5 seconds the recorder writes a playable copy. **Videos** marks that copy **LIVE**. Open it and the picture catches up on the same 5-second beat, up to about 5 seconds behind the camera. When the recording ends, **LIVE** leaves and the finished clip stays.
- **Keep the lens that moved.** A stacked camera stores only the lens with the motion, cropped to that lens. Playback is one picture, the same shape as a single-lens camera.
- **Each camera keeps its own library.** Videos, Screenshots, and Faces follow the camera in the title list. New clips remember which camera made them. Older clips stay with the original camera. **All cameras** shows the combined library. The address stores the choice.
- **One decrypt, many viewers.** A single HEVC pull is decoded once and fanned out as MJPEG. Extra browser tabs do not open extra camera sessions. An RTSP camera has its own pull, decoded once the same way.
- **Motion with a budget.** A custom 160×90 frame diff. Percent and minimum-seconds gates drop short bursts. A softer continue window holds the file after motion fades.
- **Two on-device models.** COCO-SSD (`lite_mobilenet_v2`, TensorFlow.js on CPU) finds a person while motion is hot and force-keeps the clip. BlazeFace later crops faces from those stills into collections.
- **One responsive UI.** Live layouts, day/hour libraries, and a still viewer share one page. The address remembers where you were.

## Highlights

- **Camera list on the title.** Live, Videos, Screenshots, and Faces share one dropdown. Watch one camera, or choose **All cameras**. The address stores that choice, so a refresh opens the same camera.
- **Live layouts.** Grid is the default: one column on a phone, two across with the third centered on a wide screen. Vertical, Horizontal, Focus, and Pair are one tap away. On one stacked camera, **1** / **2** / **3** opens a single lens. On **All cameras**, **1**-**4** opens one part and **All** restores the grid. A saved clip opens in those same layouts.
- **Scrub the motion.** Play and the clock sit on either side of the motion chart. Drag the chart and the clip follows. A clip with no graph still has the track.
- **Motion readout while it is happening.** On one camera the badge shows percent, qualified seconds, and file size. Gray until the minimum time is met or a person is seen, then red. A person adds a score. On **All cameras**, each part has its own **Motion** badge on the top right.
- **Videos.** Day and hour groups, LIVE / Motion / Streamed / Person marks, download and delete. A **LIVE** clip is the recording still in progress, refreshed every 5 seconds. Wide screens add Small, Medium, Large and Newest / Oldest.
- **Screenshots.** A person hit saves a still, then rescans during the burst (default every 10 seconds) and stacks the frames under one thumbnail. Open it for the filmstrip.
- **Faces.** BlazeFace crops those stills into collections. Scan on demand, or let the scheduler walk the last few hours.
- **Notice you can hear.** A short MP3 chime on a live person hit and when a person still opens. Upload your own, or turn it off.
- **Install from the browser.** Desktop Chrome and Edge show an Install button when the page is on localhost or HTTPS. The installed app is V380 CCTV Advance.
- **Windows installer.** GitHub Actions builds `V380Live-Setup.exe` on `main`. The shortcut is named V380 CCTV Advance.

![Videos for one day, with Motion, Person, and Streamed marks](docs/videos.jpg)

![A screenshot burst, with the extra frames above the actions](docs/screenshots.jpg)

![Face crops collected from those stills](docs/faces.jpg)

## What you get

| Screen | Role |
| --- | --- |
| **Live** | One camera or every lens on one grid, layout, talk, volume, a motion badge on each moving camera, person score |
| **Videos** | The selected camera's day and hour groups, a **LIVE** clip while recording is open, size and sort on a wide screen, the same layouts inside a clip, motion chart as the scrubber |
| **Screenshots** | That camera's person stills, multi-frame filmstrip, older / newer inside the hour |
| **Faces** | BlazeFace crops from that camera's screenshots, same day and hour browser |
| **Setup** | V380 and ONVIF cameras, recording, person check, notice sound, face scan, keep window |

Open `http://localhost:8787` or `http://127.0.0.1:8787`. The address keeps the screen: tab, day, hour, and the still you had open.

## Setup

| Section | What you configure |
| --- | --- |
| **Cameras** | A V380 device login, or an ONVIF camera found on the network and opened over RTSP as one lens. Name, find, check, remove |
| **Recording** | Off / Motion / Continuous, motion percent, minimum seconds, continue window |
| **Person** | Detect on/off, score, rescan seconds (default 10), notice sound, Play / Upload MP3 |
| **Storage** | Save folder, how long local videos are kept |

Device login is the camera password from the V380 phone app (⋯ → **Settings** → **Password** → **Change device password**), not the V380 account email.

## Recording modes

**Setup → Recording**. **Motion** is the default.

| Mode | Live badge | Saved clip mark |
| --- | --- | --- |
| **Off** | none | - |
| **Motion** | **Motion** with percent and seconds. Gray while it is still short. Red once it qualifies or a person is seen. | **Motion**, plus **Person** when a person was kept |
| **Continuous** | **Continuous** and the file size | **Streamed** |

### Motion gates

- Count frames above the **minimum percent** (default **2%**).
- Keep a motion clip only if qualifying motion lasts at least the **minimum seconds** (default **4**). Shorter bursts are discarded.
- After motion drops, recording continues for the **continue seconds** (default **10**).
- In that window, a softer **continue percent** (default **0.5%**) resets the timer without starting a new clip.
- The Live badge shows the running percent and qualified seconds, not only the word Motion.

### Person detect

- **Setup**, default **on**. Score floor **0.45**. Rescan every **10** seconds while the burst is open.
- Runs only while motion is above the minimum percent.
- Engine: **TensorFlow.js** on CPU, **COCO-SSD** `lite_mobilenet_v2`, class `person`, on a downscaled JPEG (`jpeg-js`).
- First hit keeps the clip immediately and writes the Screenshots cover (`…/humans/HHMMSS/000.jpg`).
- Later hits append `001.jpg`, `002.jpg`, and so on. The viewer filmstrip sits above Download and Delete.
- A short MP3 chime plays on the live hit and when that still is opened (`public/sounds/human-chime.mp3`, or your own upload).

### Faces

- **BlazeFace** crops faces out of screenshot stills. Crops are the collection, not a second recording.
- Scheduler defaults: every **10** minutes, only stills from the last **3** hours, including the 10-second sub-stills.
- **Scan screenshots for faces** runs the same pass on demand.
- Open a face for the frames in that group. Older and Newer walk the hour.

Settings live in `runtime/live.json`. Custom chimes live in `runtime/human-chime.mp3`. Face scan progress lives in `runtime/face-scan.json`.

Each day folder gets `cctv.json`: clip id, motion graph (`t` milliseconds, `p` percent), and optional person fields. `GET /api/cctv?day=YYYY-MM-DD`.

## Install on Windows

Download **V380Live-Setup.exe** from the [latest release](https://github.com/torrefrancae/v380-cctv-advance/releases/latest/download/V380Live-Setup.exe). Steps, including the unsigned-installer browser warning, are in [INSTALL.md](INSTALL.md).

No admin rights. The installer puts the app in the user profile, adds Start menu and desktop shortcuts, and opens the page with Node.js and ffmpeg bundled.

1. **Find on network**, or **Scan V380** after the V380 app on this PC is signed in.
2. Select the camera and enter the device username and password.
3. **Save camera**.
4. Use **Live**, **Videos**, **Screenshots**, **Faces**, and **Setup**.

Closing the page leaves the recording rules running. The service can restart itself at 3:00.

### Library

Day and hour rows. On a wide screen, thumbnail size is Small, Medium, or Large, and order is Newest or Oldest. A phone uses two columns and keeps the controls off the tab bar.

Marks on a video:

- **Streamed** for continuous recording
- **LIVE** while that clip is still recording. The playable copy updates every 5 seconds.
- **Motion** for a motion-triggered clip
- **Person** when a person was detected on that clip

**Download** and **Delete** act on the local copy only. **Keep local videos** defaults to 30 days. Clear the amount to keep everything. The camera SD card is not changed.

### Opening a clip

The picture should start while you are still looking at it, including clips copied off the camera months ago.

Those older files are full-size HEVC (often 1920×3240, three lenses stacked) and the index sits at the **end** of the file. A player that waits to rebuild the whole clip before showing it will sit on "Preparing a copy…" for a long time, or never get there. A new motion clip from a stacked camera is already cropped to the lens that moved, so it plays as one picture.

Opening a clip now does three things:

1. The page sets the player straight to `GET /api/play` and starts as soon as the first decodable frame arrives. Thumbnail jobs already running are paused for that encode, and a day opened from a link waits to draw its grid until the picture is moving. The note says **Starting playback.**
2. That request makes one phone-sized H.264 copy (640 wide, two threads, a keyframe up front) and streams it as fast as those two threads can go. Holding the file read to playback speed kept the first frames of a full-size old clip off the wire for more than a second, so the picture looked stuck. The next open stops that encode. It does not run a second full-size encode beside the one you are watching.
3. If the play runs to the end, the same bytes are rewritten into a fast-start file under `runtime/previews/`. The next open of that clip is a plain file read. A fragmented copy is never served that way: Chrome spends seconds on Range probes and the picture stays black.

Sound is in the copy when the saved clip has a microphone track. The player starts muted so a phone can autoplay, then follows the video volume. That 0-100 level is separate from the live microphone volume.

Check this from a phone-sized window with:

```bash
V380_E2E_URL=http://127.0.0.1:8787 node scripts/e2e-clip-preview.mjs
```

The script uses an iPhone 16 viewport (393×852, 3×) and opens the oldest saved clip and the newest, then prints how long until the picture is actually on screen.

## How it works

```mermaid
flowchart LR
  page[Phone and desktop UI]
  service[Live service]
  v380[V380 camera]
  onvif[ONVIF camera]
  files[MP4, stills, face crops]
  page --> service
  service -->|"TCP 8800"| v380
  service -->|"RTSP"| onvif
  service -->|"live, motion, person, faces"| files
```

1. UDP discovery finds V380 cameras. WS-Discovery finds ONVIF cameras on the same LAN.
2. V380 login is on TCP 8800. The password is wrapped with AES-128-ECB before it leaves the PC. ONVIF uses the camera's RTSP URI. A camera with no login stays that way.
3. Each camera has its own live pull. A stacked frame is split into lenses for **All cameras**. A single lens is drawn at the full width of its part. MJPEG is fanned out to browsers. While a clip is open, a playable copy is rewritten every 5 seconds and listed as **LIVE**.
4. Motion is measured on each lens. The moving lens gets the top-right badge. A stacked camera saves only that lens, cropped so the clip looks like one camera. Short bursts drop unless a person is found. The continue window holds after motion fades. Both cameras use the same motion, person, and face settings.
5. While motion is hot, the person detector rescans on an interval, force-keeps the clip, and appends stills under one Screenshots thumbnail.
6. A separate face pass crops those stills with BlazeFace and groups them by burst.
7. Videos, Screenshots, and Faces list only the camera in the address. **All cameras** lists both.

## Stack

| Layer | Choice |
| --- | --- |
| Runtime | Node.js 20 (ESM), TypeScript |
| HTTP | Node `http` (no Express). HTTPS on 443 when `runtime/tls` holds a certificate and key. Port 80 then redirects there. `localhost` stays on 8787 |
| UI | One responsive page for phone and desktop |
| Notice sound | Bundled MP3, optional upload |
| Media | ffmpeg (HEVC, MJPEG, gray motion frames) |
| Motion | Custom frame-diff at 160×90 per lens |
| Person detect | `@tensorflow/tfjs` + COCO-SSD + `jpeg-js` |
| Face crops | `@tensorflow-models/blazeface` |
| Device list | `sql.js` for Scan V380 |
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

The bundle leaves TensorFlow and jpeg-js external so they load from `node_modules` at runtime.

## Windows package

GitHub Actions on `windows-latest` builds `V380Live-Setup.exe` on `main` pushes and `v*` tags (Node, ffmpeg, and `installer/V380Live.iss`).

## Layout

| Path | Role |
| --- | --- |
| `src/server.ts` | HTTP API and the page |
| `src/session.ts` | V380 discovery, login, media key |
| `src/onvif.ts` | ONVIF discovery and stream URI |
| `src/rtsp.ts` | RTSP pull for a single-lens camera |
| `src/library-camera.ts` | Which clips, stills, and faces belong to which camera |
| `src/features.ts` | Feature flags (SD sync off) |
| `src/cctv-day.ts` | Per-day `cctv.json` |
| `src/live.ts` | Live hub, MJPEG fan-out, motion tee, person scan |
| `src/live-record.ts` | Continuous and motion-gated recorder |
| `src/live-settings.ts` | Record, person, sound, and face-scan settings |
| `src/human-detect.ts` | Motion-gated person check |
| `src/human-shots.ts` | Multi-still screenshot groups |
| `src/face-detect.ts` | BlazeFace crop |
| `src/face-shots.ts` | Face collections |
| `src/face-scan.ts` | Scheduled and on-demand face scan |
| `src/motion.ts` | Frame motion detector |
| `src/media.ts` | Saved clips and download |
| `src/play.ts` | First-frame clip stream, then a fast-start copy |
| `src/keep.ts` | Local keep limit |
| `public/index.html` | The app UI |
| `public/manifest.webmanifest` | Installable app name, icons, and start page |
| `public/sounds/human-chime.mp3` | Default person notice |
| `INSTALL.md` | Windows install steps |
| `installer/` | Inno Setup and launchers |
| `docs/` | Screenshots |

## Security

- `.env` and `runtime/` are gitignored. Do not commit passwords or recordings.
- Saved camera logins stay in `runtime/` on that PC.
- Live rules stay in `runtime/live.json` on that PC.
- Optional custom chime stays in `runtime/human-chime.mp3` on that PC.
- Face scan progress stays in `runtime/face-scan.json` on that PC.
- Optional TLS files stay in `runtime/tls/` on that PC. The key is not committed.
