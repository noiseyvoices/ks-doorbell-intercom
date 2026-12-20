# KS Doorbell Intercom

A [Scrypted](https://www.scrypted.app/) plugin that connects video doorbells
to [Kiosk Satellite's built-in intercom](https://kiosksatellite.com/docs/intercom/).
A doorbell press can ring multiple kiosks. Answer on any kiosk for two-way
audio and optional door video, or call the doorbell from the kiosk's menu.

**AI-generated code.** This plugin's source code was generated with ChatGPT, and checked by a human.

**Supported Devices.** This plugin has only been tested with the two doorbells i own, a Tapo D225 and a Ring Peephole Cam 1. Both function perfectly from any device running Kiosk Satellite in my house.

## Install

1. On a computer that can reach Scrypted, use Git, Node.js 24, and Python 3.8
   or newer to clone the repository, build the plugin, and run its installer.

   ```sh
   git clone https://github.com/noiseyvoices/ks-doorbell-intercom.git
   cd ks-doorbell-intercom
   npm ci
   npm run build
   npm run release:build
   python3 dist/install-ks-doorbell-intercom-0.3.2.py
   ```

   Enter the Scrypted HTTPS management address and admin login when prompted.
   The device appears as **Front Door Intercom** in Scrypted, and an upgrade
   uses the same plugin ID and saved settings as earlier builds. The build
   also creates `dist/ks-doorbell-intercom-0.3.2.zip` for SDK deployment.
2. In Kiosk Satellite, enable **Remote Administration** and **Intercom**. Use
   **Ring** answer mode to choose where to answer. Enable intercom video for
   door video. Keep Intercom's **Encrypt communications** off for this version.
3. Copy the actual **Intercom key** from the kiosk's settings into **Kiosk
   intercom key** in Scrypted. Under **Doorbells**, click **Add doorbell**.

Plugin deployment uses HTTPS, usually on port 10443. Calls send audio and video
over unencrypted HTTP and WebSockets, including a dynamically assigned callback
port. Keep those ports on a trusted LAN or private network.
With Linux Docker, host networking lets kiosks reach that port on Scrypted's
LAN address.

## Add a doorbell

1. Under **Doorbell button**, pick the Scrypted device that emits the press.
   For the Tapo D225, select the device with the **Tapo Doorbell Press**
   extension. For the Ring Peephole, select its camera from the Ring plugin.
2. Set **Kiosk admin address** to the target panel, such as
   `http://192.168.1.50:2324`. **Caller name** defaults to the selected device
   name.
3. When the selected doorbell also supplies video and talkback, leave **Camera
   override** blank. If the press sensor is a separate device, pick the
   camera under **Camera override**. The picker shows devices that expose both
   `VideoCamera` and `Intercom`.
4. For a Ring camera using Scrypted's **WebRTC** extension, set **Stream ID**
   to `webrtc`. Keep **Door video** enabled for a picture during the call or
   turn it off for audio-only. Video uses Scrypted's FFmpeg libx264 encoder.
5. Leave **Video frame ratio** on **Source** to send the camera's native frame
   without scaling. If Kiosk Satellite crops a feed to fill the screen,
   choose the kiosk's screen ratio, such as **16:10**. The bridge adds black
   bars around the picture to fit that ratio without zooming.

The plugin starts listening when a doorbell button and kiosk address are set
and the intercom key is saved. Existing 0.2.0 door entries are imported on
upgrade, including the caller name, selected devices, stream, and video setting.

## Call the doorbell from a kiosk

1. In **Front Door Intercom → Doorbells**, turn on **Allow calls from kiosks**
   for each doorbell you want to call. Set **Caller name** if you want a
   different name on the kiosk.
2. On the kiosk, turn on **Find other kiosks** under **Remote Administration**.
   Keep **Intercom** enabled and use the same intercom key as the bridge.
3. Open **Intercom → Call a kiosk** and tap the doorbell. The bridge answers
   automatically. Two-way audio and optional door video use the native call
   screen. The kiosk's own camera can stay off.

The bridge sends IPv4 mDNS announcements on the network interfaces it uses
to reach the configured kiosks. It also sends the announcement directly to
each configured kiosk on UDP 5353. The kiosk must receive an announcement
and reach the bridge's advertised TCP port. On Linux Docker,
host networking lets the Scrypted plugin use the host's LAN address and
ports. Across VLANs, allow routed UDP 5353 to configured kiosks or forward multicast
mDNS between the networks.
The bridge logs each door's advertised address and port. Allow calls from
kiosks defaults to off, including when you upgrade an existing configuration.

## Ring multiple kiosks

Keep the existing **Kiosk admin address** as the primary target. Enter the
other kiosk HTTP admin addresses under **Additional kiosk addresses**, one
per line. All targets must use the configured **Kiosk intercom key**. Set
their answer modes to **Ring** if you want to choose where to answer. The
first answer takes the call and the bridge cancels the remaining rings.
The bridge starts one media session for the winning kiosk.

## Test on the Portal

1. In **Front Door Intercom**, use **Test kiosk call** under the configured
   doorbell to test the call without a camera event. Then, on the D225's
   **Tapo Doorbell Press** extension, use **Test Doorbell Press** to check the
   complete path. Look for `doorbell press received` in Front Door Intercom's log.
   The Tapo extension belongs on the Scrypted camera device.
   The panel should wake and show the incoming call
   with the configured caller name. Tap **Answer**.
2. Listen for sound from the door, speak through the panel, and check that
   the door picture appears on the native call screen. The panel's camera
   can stay off.
3. Hang up and ring again. Repeat with the Ring, then try declining a call.

The Scrypted plugin log reports whether the panel rang, the door stream arrived,
talkback started, and video was sent. If a call rings but fails to connect,
check that the panel can reach Scrypted's callback port. If a call ends as
soon as it is answered, try audio-only and check that the camera provides an
audio stream in Scrypted. To prevent one call from tying up a door indefinitely,
the bridge caps answered calls at 110 seconds.

## Build and verify

Development uses Node.js 24, Python 3, and FFmpeg with AAC and libx264.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run release:build
python3 scripts/check-release.py
```

The tests exercise Scrypted events, discovery records, first-answer-wins
ringing, audio and video in both call directions, and hangup against simulated
kiosks. The camera fixture uses stereo AAC. The release check verifies that
both downloads deploy the same build under the original Scrypted package ID.

## Release

The GitHub Actions workflow checks pushes and pull requests. A `v<version>`
tag matching `package.json` builds the assets and attaches the installer,
SDK ZIP, and checksums to a draft release. Add that version's notes in
`release-notes/` before tagging. Review the draft in GitHub before publishing.

The project is MIT-licensed. See [LICENSE](LICENSE) and
[THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
