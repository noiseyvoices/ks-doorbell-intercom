# KS Doorbell Intercom engineering report

KS Doorbell Intercom connects Scrypted doorbells to Kiosk Satellite's native intercom. This report traces the requests that shaped each version, explains the implementation decisions, and documents how the v0.3.0 source is assembled. The code was generated with ChatGPT and iterated with human feedback and hardware testing. The walkthrough covers the source at commit [44d6278](https://github.com/noiseyvoices/ks-doorbell-intercom/commit/44d62784363a655b5e8883b07008bb67e315c68e). Earlier versions refer to the builds delivered during development.

## Version history

### 0.1.0 · Kiosk notification and camera overlay

**Requested.** Build a Kiosk Satellite plugin for Tapo D225 presses and two-way audio over an existing HTTP setup. Use Scrypted as the press source once its doorbell events were confirmed, and support the Ring Peephole alongside Tapo.

**Implemented.** The Java kiosk plugin displayed a native card and chime, with **View / Talk** and **Dismiss** actions and a per-door name and camera URL. A Scrypted automation forwarded a device's true `BinarySensor` press to the kiosk's authenticated remote admin command. The card opened the already working Scrypted camera page with `showLinkPage`, where Scrypted supplied the mic and player controls.

**Design rationale.** The owner had heard the tablet mic play through the doorbell during a Scrypted test. Reusing that page let the first build focus on notifications, door routing, and the kiosk UI. This prototype predated the native intercom bridge.

### 0.2.0 · Native intercom and the Scrypted bridge

**Requested.** Use Kiosk Satellite's built-in intercom, including its video support, so the tablet can answer at the door without installing another tablet app.

**Implemented.** The bridge moved into a TypeScript Scrypted plugin. A press opened a native incoming call. The bridge handled the intercom handshake and joined the audio and optional video WebSockets after answer. FFmpeg converted the camera stream into the media formats expected by the kiosk. Scrypted's camera interface handled talkback. Door configuration initially used a JSON field. A standalone Python installer was added during this phase to deploy the existing build from another computer without running npm on the Scrypted host.

**Design rationale.** Scrypted already had the camera sessions, events, media conversion API, and FFmpeg. Running the bridge there kept those resources close to the data. Kiosk Satellite owned the call screen, ringtone, and microphone. Splitting call signaling from media also meant camera decoding and video encoding could wait until answer.

### 0.2.1 · Device pickers and settings migration

**Requested.** Choose devices already exposed in Scrypted instead of entering door definitions as JSON.

**Implemented.** Native Scrypted settings added an **Add doorbell** button, a filtered press-device picker, and an optional camera picker. The plugin migrates a legacy `doors` list into `doorSettings` and assigns each row a stable UUID. The existing intercom key, caller names, device IDs, addresses, stream selections, and video preferences carry forward.

**Design rationale.** The press source and the media device can be the same camera or separate devices. The picker defaults to using the press device for both and offers an override for separate sensors. Stable row IDs keep field keys consistent when a different door is removed.

### 0.2.2 · Tapo mixin events and direct call testing

**Requested.** Diagnose why **Test Doorbell Press** on the Tapo extension produced no visible kiosk call.

**Implemented.** The bridge subscribes to the normal `BinarySensor` event and, when present on the selected camera, the Tapo Doorbell Press mixin's event channel. This covers a Scrypted event-routing case where another implementation owns the public interface and the mixin's press is delivered on its own channel. **Test kiosk call** starts signaling directly and isolates it from event delivery. A press received by the bridge is logged before dialing.

**Validation.** The owner reported the incoming-call build working on the live setup before requesting calls in the other direction.

### 0.3.0 · Call a doorbell and ring multiple kiosks

**Requested.** Expose the doors as distinct intercom destinations so the tablet can call them. Also send a doorbell press to multiple kiosks.

**Implemented.** A door with **Allow calls from kiosks** enabled gets its own discoverable HTTP peer. It answers on behalf of the doorbell and feeds the same audio and video routines used by door-originated calls. **Additional kiosk addresses** fans out a press to more than one panel. The first answer selects the media destination and cancels the other rings.

**Design rationale.** Separate peer identities give each door a named entry in **Call a kiosk**. Sharing one media implementation across both directions keeps the conversion and cleanup behaviour consistent. Selecting the winning kiosk before starting media prevents duplicate transcodes and competing sessions on the door speaker.

**Release preparation.** The public repository and asset names became `ks-doorbell-intercom`. The Scrypted package ID stayed `front-door-intercom` to preserve existing installations. The README discloses AI-generated code and includes a verified clone-and-build path. A follow-up AAC check confirmed that the existing FFmpeg conversion handles AAC input. The GitHub test fixture now uses stereo AAC.

## Current source map

| File | Responsibility |
| --- | --- |
| [src/main.ts](src/main.ts) | Scrypted settings, migration, device lookup, subscriptions, ring fan-out, call lifecycle, and FFmpeg media bridge. |
| [src/peer.ts](src/peer.ts) | Per-door HTTP identity, invitations, hangup messages, and audio and video WebSocket upgrades. |
| [src/discovery.ts](src/discovery.ts) | IPv4 interface selection and mDNS announcements for callable doorbells. |
| [src/wire.ts](src/wire.ts) | Intercom token signing and verification, PCM frame assembly, H.264 frame parsing, and video packet headers. |
| [test/intercom.test.cjs](test/intercom.test.cjs) | Integration harness with simulated kiosks, device interfaces, and an FFmpeg-generated camera stream. |
| [scripts/package-release.py](scripts/package-release.py) | Builds the public SDK ZIP, embeds the same payload in a standalone installer, and generates checksums. |
| [scripts/install-template.py](scripts/install-template.py) | Prompts for the Scrypted HTTPS address and credentials, then deploys the prebuilt plugin. |
| [scripts/check-release.py](scripts/check-release.py) | Compares embedded and standalone package bytes, verifies checksums, and exercises the installer request sequence. |
| [package.json](package.json), [package-lock.json](package-lock.json), [tsconfig.json](tsconfig.json) | Scrypted identity and SDK build entry points, pinned dependencies, and strict TypeScript checks. |
| [.github/workflows/release.yml](.github/workflows/release.yml), [release-notes/v0.3.0.md](release-notes/v0.3.0.md) | CI, tagged builds, draft release assets, and version-specific release notes. |

## What happens during a call

### Configuration and press delivery

`FrontDoorIntercom` loads the saved rows and subscribes when a row has a press device and kiosk address and the plugin has an intercom key. The press picker filters for `BinarySensor`. A camera has to expose both `VideoCamera` and `Intercom` to serve media. The Tapo-specific subscription is an additional event path. The bridge handles both Tapo and Ring through Scrypted interfaces.

The primary kiosk address is an HTTP origin. Additional addresses are normalized and deduplicated. Changing settings tears down current calls, event registrations, and advertisements before rebinding.

### Doorbell to kiosk

1. `ring()` creates a call for each available target unless the camera is already in use. Each call checks the kiosk identity endpoint for intercom availability, the key fingerprint, and its advertised intercom port.
2. The bridge sends each invitation through HTTP and waits for a signed answer callback. Each pending call has its own ID. The first answer claims the shared winner slot, and the bridge cancels the sibling calls.
3. The bridge opens the winning kiosk's audio WebSocket and, when enabled at both ends, a video WebSocket. The audio socket opening starts the media pipeline.

### Kiosk to doorbell

For each opted-in door, `DoorDiscovery` selects a local IPv4 address using the route to the primary kiosk. It announces the peer's name, ID, address, and port under `_kiosk-satellite._tcp.local`, repeats announcements every 30 seconds, and sends zero-TTL records on removal.

`DoorPeer` returns the identity and checks signed call requests. The bridge auto-answers eligible calls and sends an answer callback after a short delay so the kiosk can finish processing the invitation. In this direction, the kiosk opens the media sockets to the bridge. Socket upgrades are tied to the active call, its token, and the source address of the invitation. The same `DoorCall` then handles playback and talkback.

### Camera playback, video, and talkback

- **Door audio.** `getVideoStream()` requests the configured Scrypted stream. The media manager converts it to an FFmpeg input. FFmpeg decodes its first audio track and outputs 16 kHz, mono, little-endian PCM16. `AudioFrames` slices the bytes into 2,560-byte packets, each representing 80 ms. The send loop runs every 80 ms and drops data when queues grow to keep playback close to live.
- **Door video.** When enabled, the same FFmpeg process scales and pads to 640 × 360, encodes H.264 baseline at 12 fps, and emits Annex B access units. `VideoFrames` uses access-unit delimiters to split frames and detects IDR keyframes. `videoPacket()` adds a 9-byte header with flags, dimensions, and a timestamp. The sender tracks acknowledgements and resumes from a keyframe after dropping frames. Any video arriving from the kiosk is acknowledged and discarded.
- **Talkback.** The kiosk sends raw PCM16 mic frames. After door audio begins, `speak()` exposes the queued mic bytes through a loopback TCP listener. The bridge wraps that input in a Scrypted FFmpeg media object and passes it to `startIntercom()`. The selected camera implementation handles its door speaker's format and transport.
- **Shutdown.** Hangup, socket closure, timeout, and media errors use `finish()`. It clears timers, closes sockets, stops FFmpeg, attempts `stopIntercom()` when talkback has started, and releases the call. The current bridge caps a connected call at 110 seconds.

### Authentication and deployment

Intercom messages use short-lived HMAC-SHA256 tokens scoped to a call and sender ID, with a nonce and replay checks. The public identity response contains a short key fingerprint. The intercom transport uses HTTP and WebSockets on the LAN. The intercom key authorizes call requests to enabled door peers. The ring target list controls who receives a doorbell press. The Scrypted installation flow uses HTTPS and asks before trusting an unverified certificate for that installer run.

The Scrypted SDK builds `out/plugin.zip`. The packaging script verifies the package ID and version, then embeds that exact build in the SDK ZIP and Python installer. GitHub Actions checks builds and tests, validates a release tag against the package version, and attaches the generated assets to a draft for review.

## What verification covers

The TypeScript check, all three integration tests, the SDK build, and the release package verification passed against the source revision covered here. The local test suite covers Tapo mixin event delivery, two-kiosk first-answer-wins ringing, two named door advertisements, kiosk-originated calls, audio in both directions, H.264 framing, and hangup. It exercises real FFmpeg processing of an AAC test feed and tests settings migration and device selection. The installer check compares both distribution payloads and simulates login, setup, and deploy.

The owner's live confirmation applied to the incoming-call build. The v0.3.0 reverse-call, multi-kiosk, and multicast paths still depend on the installation's network and hardware. A multicast or routing problem can affect discovery independently of incoming doorbell calls. Camera-side talkback also depends on the selected Scrypted device and stream.

## Protocol references

- [Kiosk Satellite intercom documentation](https://kiosksatellite.com/docs/intercom/)
- [Scrypted developer documentation](https://developer.scrypted.app/)
- [Tapo Doorbell Press source](https://github.com/codyc1515/scrypted-tapo-doorbell-press)
- [Scrypted Ring plugin source](https://github.com/koush/scrypted/tree/main/plugins/ring)
