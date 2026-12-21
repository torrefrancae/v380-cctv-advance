# Install V380 CCTV Advance on Windows

This installs the program that watches cameras on the same network, shows them live, and records motion or continuous clips as MP4 files on this PC. It speaks the V380 protocol and can add an ONVIF camera over RTSP from Setup.

The setup file is not signed by Microsoft. The browser and Windows warn about that. Choose the keep and run options below. The file is the latest installer from this project:

<!-- Keep this URL. It always downloads the newest installer. Do not replace it with a version number. -->

[Download V380Live-Setup.exe](https://github.com/torrefrancae/v380-cctv-advance/releases/latest/download/V380Live-Setup.exe)

## If the browser blocks the download

Edge and Chrome often stop an installer that is not a commonly downloaded, signed Windows app.

In **Edge**:

1. Open the download bar.
2. Click the three dots next to `V380Live-Setup.exe`.
3. Choose **Keep**.
4. If a second prompt appears, choose **Keep anyway**.

In **Chrome**:

1. Open the download list.
2. Choose **Keep** next to the blocked file.
3. If Chrome asks again, choose **Keep anyway**.

## If Windows blocks the file when you open it

Windows SmartScreen can show **Windows protected your PC**.

1. Click **More info**.
2. Click **Run anyway**.

## Set the camera username and password

Do this in the V380 app on Android or iOS before you use this program. The camera needs its own username and password. That login is not the V380 account email or account password.

1. Open the camera in the V380 app.
2. Tap the three dots at the top right of the camera.
3. Tap **Settings**.
4. Tap **Password**.
5. Tap **Change device password**.
6. Set a username and a password. Enter the password twice so you do not forget the new one.
7. Remember that username and password. You type the same ones into this program.

## Setup

1. Run `V380Live-Setup.exe`. It does not ask for an administrator password.
2. Setup stays open while the program starts. The first start can take a minute. The browser opens `http://localhost:8787` only after that page answers. You do not type that address. `http://127.0.0.1:8787` still opens the same page.
3. Click **Find on network** and select the camera. **Scan V380** is only for a PC that already has the V380 app installed and signed in.
4. Enter the **username** and **password** you set in the phone app.
5. Click **Save camera**.
6. Open **Setup**. Set recording to **Motion** (default), **Continuous**, or **Off**. **Live** shows percent and seconds while motion is detected. The badge stays gray until the minimum time is met, then turns red. A person adds a score. **All cameras** puts a **Motion** badge on the top right of each camera that is moving.
7. **Videos**, **Screenshots**, and **Faces** group the library by day and hour. **LIVE** marks a clip that is still recording. That playable copy updates every 5 seconds. **Streamed**, **Motion**, and **Person** mark saved clips. A stacked camera keeps only the lens that moved, so the clip plays as one picture. **Download** and **Delete** act on the local copy. **Screenshots** opens the extra frames from a burst. **Faces** shows crops from those stills.
8. In **Setup**, set how long local videos are kept, then save. The default is 30 days. The camera SD card is not changed.

The next time, choose the camera under **Saved cameras**. Closing the page leaves the record mode running.

A desktop and Start menu shortcut named **V380 CCTV Advance** opens the page again. On desktop Chrome or Edge, **Install** in the header adds the same app when the page is on localhost or HTTPS.
