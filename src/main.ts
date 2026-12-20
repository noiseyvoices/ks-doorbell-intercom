import sdk, {
    EventListener, FFmpegInput, Intercom, ScryptedDevice, ScryptedDeviceBase, ScryptedInterface,
    ScryptedMimeTypes, Setting, Settings, SettingValue, VideoCamera,
} from '@scrypted/sdk';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createTcpServer, Socket } from 'node:net';
import WebSocket from 'ws';
import {
    AudioFrames, FRAME_SIZE, sign, verify, VideoFrames, VideoSize, videoPacket,
} from './wire';

import { DoorDiscovery, discoveryRoute, VERSION } from './discovery';
import { bearer, CALL_PATH, DoorPeer, PeerInvite, readJson, SIGNALING_LIMITS } from './peer';

const { systemManager, mediaManager } = sdk;
type Camera = ScryptedDevice & VideoCamera & Intercom;
type Door = {
    name: string; eventDeviceId: string; cameraId: string; panelUrl: string;
    additionalPanels?: string[]; video?: boolean; streamId?: string; videoFit?: string;
};

type DoorSettings = Door & { id: string; allowCalls?: boolean };
const TAPO_PRESS_PLUGIN = 'scrypted-tapo-doorbell-press';
const DOOR_SETTINGS = 'doorSettings';
const MAX_DOORS = 8;
const DOORS_GROUP = 'Doorbells';
const PRESS_FILTER = `interfaces.includes('${ScryptedInterface.BinarySensor}')`;
const CAMERA_FILTER = `interfaces.includes('${ScryptedInterface.VideoCamera}') && interfaces.includes('${ScryptedInterface.Intercom}')`;
const VIDEO_FITS = ['Source', '16:9', '16:10', '4:3', '9:16', '10:16', '3:4'];

function videoFilter(fit: string | undefined): string {
    if (!fit || fit === 'Source' || !VIDEO_FITS.includes(fit))
        return 'pad=ceil(iw/2)*2:ceil(ih/2)*2:0:0,setsar=1,fps=12';
    const [width, height] = fit.split(':').map(Number);
    // Pad to an exact screen ratio with even offsets for 4:2:0 output.
    const size = `ceil(max(iw/${width}\\,ih/${height})/2)*2`;
    return `pad=${width}*${size}:${height}*${size}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=12`;
}

function panelOrigin(value: string): string {
    const url = new URL(value);
    if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' ||
        url.search || url.hash) throw new Error('Use the panel HTTP admin address, e.g. http://192.168.1.50:2324.');
    return url.origin;
}

async function request(url: URL, body?: object, token?: string) {
    const response = await fetch(url, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(4500),
        headers: body ? { 'content-type': 'application/json', authorization: 'Bearer ' + token } : {},
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Kiosk returned HTTP ' + response.status + '.');
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Kiosk returned an empty intercom response.');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) return JSON.parse(Buffer.concat(chunks, bytes).toString());
            bytes += value.byteLength;
            if (bytes > 16384) {
                await reader.cancel();
                throw new Error('Kiosk intercom response is too large.');
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
}

class FrontDoorIntercom extends ScryptedDeviceBase implements Settings {
    private readonly callerId = 'scrypted-front-door-' + randomUUID();
    private listeners: ReturnType<ScryptedDevice['listen']>[] = [];
    private readonly calls = new Map<string, DoorCall>();
    private starting?: Promise<number>;
    private peers: DoorPeer[] = [];
    private discovery?: DoorDiscovery;
    private readonly server = createServer(SIGNALING_LIMITS, (req, res) => {
        void this.signal(req, res).catch(() => {
            if (!res.headersSent) res.writeHead(400);
            res.end();
        });
    });

    constructor(nativeId?: string) {
        super(nativeId);
        try { this.bindDoors(); }
        catch (error) { this.console.error('Front Door Intercom configuration:', error); }
    }

    private loadDoors(): DoorSettings[] {
        const saved = this.storage.getItem(DOOR_SETTINGS);
        if (saved !== null && saved !== undefined) return JSON.parse(saved);
        const legacy: Door[] = JSON.parse(this.storage.getItem('doors') || '[]');
        const migrated = legacy.map(door => ({ ...door, id: randomUUID() }));
        if (migrated.length) this.saveDoors(migrated);
        return migrated;
    }

    private saveDoors(doors: DoorSettings[]) {
        this.storage.setItem(DOOR_SETTINGS, JSON.stringify(doors));
    }

    async getSettings(): Promise<Setting[]> {
        const doors = this.loadDoors();
        const settings: Setting[] = [
            { key: 'key', title: 'Kiosk intercom key', type: 'password',
                value: this.storage.getItem('key') || '' },
        ];
        for (const [index, door] of doors.entries()) {
            const prefix = `door:${door.id}:`;
            const fields: Setting[] = [
                { key: 'eventDeviceId', title: 'Doorbell button', type: 'device',
                    deviceFilter: PRESS_FILTER, value: door.eventDeviceId || undefined,
                    description: 'Choose the Scrypted device that reports a button press.' },
                { key: 'cameraId', title: 'Camera override', type: 'device',
                    deviceFilter: CAMERA_FILTER, value: door.cameraId || undefined,
                    description: 'Leave blank to use the doorbell button device for video and talkback.' },
                { key: 'panelUrl', title: 'Kiosk admin address', value: door.panelUrl,
                    placeholder: 'http://192.168.1.50:2324' },
                { key: 'additionalPanels', title: 'Additional kiosk addresses', type: 'textarea',
                    value: door.additionalPanels?.join('\n') || '',
                    description: 'Enter one HTTP address per line. All kiosks must share the configured intercom key.' },
                { key: 'name', title: 'Caller name', value: door.name,
                    description: 'Leave blank to use the doorbell device name.' },
                { key: 'video', title: 'Door video', type: 'boolean', value: door.video !== false },
                { key: 'videoFit', title: 'Video frame ratio', choices: VIDEO_FITS, value: door.videoFit || 'Source',
                    description: 'Use Source for the original framing. If the kiosk crops the edges, choose its screen ratio to add black bars without zooming.' },
                { key: 'streamId', title: 'Stream ID (optional)', value: door.streamId || '',
                    description: 'Leave blank for the default camera stream. Use webrtc for the Scrypted WebRTC stream on Ring.' },
                { key: 'allowCalls', title: 'Allow calls from kiosks', type: 'boolean', value: door.allowCalls === true,
                    description: 'Show this doorbell in Call a kiosk. Calls from kiosks with the intercom key are answered automatically.' },
                { key: 'test', title: 'Test kiosk call', type: 'button', console: true,
                    description: 'Ring the kiosk directly to check the intercom connection.' },
                { key: 'remove', title: 'Remove doorbell', type: 'button' },
            ];
            settings.push(...fields.map(field => ({
                ...field, key: prefix + field.key, group: DOORS_GROUP, subgroup: `Doorbell ${index + 1}`,
            })));
        }
        if (doors.length < MAX_DOORS) settings.push({
            key: 'addDoor', title: 'Add doorbell', type: 'button', group: DOORS_GROUP,
        });
        return settings;
    }

    async putSetting(key: string, value: SettingValue): Promise<void> {
        const text = value == null ? '' : String(value).trim();
        if (key === 'key') {
            this.storage.setItem(key, text);
        } else {
            const doors = this.loadDoors();
            if (key === 'addDoor') {
                if (doors.length >= MAX_DOORS) throw new Error('A maximum of eight doorbells can be added.');
                doors.push({ id: randomUUID(), name: '', eventDeviceId: '', cameraId: '', panelUrl: '' });
            } else {
                const [, id, field] = /^door:([^:]+):([^:]+)$/.exec(key) || [];
                const index = doors.findIndex(door => door.id === id);
                if (index === -1) return;
                const door = doors[index];
                if (field === 'test') {
                    const intercomKey = this.storage.getItem('key');
                    if (!intercomKey || !door.eventDeviceId || !door.panelUrl)
                        throw new Error('Save the intercom key, doorbell button and kiosk address first.');
                    await this.ring(this.resolveDoor(door), intercomKey);
                    return;
                }
                switch (field) {
                case 'remove': doors.splice(index, 1); break;
                case 'eventDeviceId':
                    if (text && doors.some(other => other !== door && other.eventDeviceId === text))
                        throw new Error('That doorbell button is already configured.');
                    door.eventDeviceId = text;
                    break;
                case 'cameraId': door.cameraId = text; break;
                case 'panelUrl': door.panelUrl = text ? panelOrigin(text) : ''; break;
                case 'additionalPanels':
                    door.additionalPanels = [...new Set(text.split(/[\n,]/).map(item => item.trim())
                        .filter(Boolean).map(panelOrigin))];
                    break;
                case 'name': door.name = text; break;
                case 'allowCalls': door.allowCalls = value === true || value === 'true'; break;
                case 'videoFit':
                    if (!VIDEO_FITS.includes(text)) throw new Error('Choose a video frame ratio.');
                    door.videoFit = text === 'Source' ? undefined : text;
                    break;
                case 'video': door.video = value === true || value === 'true'; break;
                case 'streamId': door.streamId = text || undefined; break;
                default: return;
                }
            }
            this.saveDoors(doors);
        }
        for (const call of this.calls.values()) void call.finish(true);
        this.bindDoors();
        await this.onDeviceEvent(ScryptedInterface.Settings, undefined);
    }

    private resolveDoor(row: DoorSettings): Door {
        const source = systemManager.getDeviceById(row.eventDeviceId);
        return {
            ...row, cameraId: row.cameraId || row.eventDeviceId,
            name: row.name || source?.name || 'Doorbell',
        };
    }

    private bindDoors() {
        this.listeners.forEach(listener => listener.removeListener());
        this.listeners = [];
        this.discovery?.close();
        this.discovery = undefined;
        this.peers.forEach(peer => peer.close());
        this.peers = [];
        const key = this.storage.getItem('key');
        if (!key) return;
        for (const row of this.loadDoors()) {
            if (!row.eventDeviceId || !row.panelUrl) continue;
            const source = systemManager.getDeviceById(row.eventDeviceId);
            const door = this.resolveDoor(row);
            if (row.allowCalls) this.publishDoor(row.id, door, key);
            if (!source?.interfaces.includes(ScryptedInterface.BinarySensor)) {
                this.console.warn(door.name + ': press source must expose BinarySensor.');
                continue;
            }
            const onPress: EventListener = (_src, _details, data) => {
                if (data !== true) return;
                this.console.log(door.name + ': doorbell press received');
                void this.ring(door, key);
            };
            const event = ScryptedInterface.BinarySensor;
            this.listeners.push(source.listen(event, onPress));
            // Scrypted sends a masked BinarySensor property change to the
            // original mixin's event channel when another source owns it.
            const tapoMixin = source.mixins?.find(id =>
                systemManager.getDeviceById(id)?.pluginId === TAPO_PRESS_PLUGIN);
            if (tapoMixin) this.listeners.push(source.listen({ event, mixinId: tapoMixin }, onPress));
        }
    }

    private cameraFor(door: Door): Camera | undefined {
        const camera = systemManager.getDeviceById<Camera>(door.cameraId);
        if (camera?.interfaces.includes(ScryptedInterface.VideoCamera) &&
            camera.interfaces.includes(ScryptedInterface.Intercom)) return camera;
    }

    private cameraBusy(door: Door): boolean {
        return [...this.calls.values()].some(call => call.door.cameraId === door.cameraId);
    }

    private panelBusy(address: string): boolean {
        return [...this.calls.values()].some(call => call.peerAddress === address);
    }

    private publishDoor(id: string, door: Door, key: string) {
        if (!this.cameraFor(door)) {
            this.console.warn(door.name + ': enable VideoCamera and Intercom before allowing calls.');
            return;
        }
        const warn = (error: Error) => this.console.warn(door.name + ': ' + error.message);
        const peer = new DoorPeer(id, door.name, key, door.video !== false, (invite, release) => {
            if (this.cameraBusy(door) || this.panelBusy(invite.address) || this.calls.has(invite.callId)) return 'busy';
            const camera = this.cameraFor(door);
            if (!camera) return 'off';
            const call = new DoorCall(door, camera, key, id, () => {
                this.calls.delete(invite.callId);
                release();
            }, message => this.console.log(door.name + ': ' + message), invite);
            this.calls.set(call.id, call);
            return call;
        }, warn);
        this.peers.push(peer);
        const routes = Promise.allSettled([door.panelUrl, ...(door.additionalPanels || [])].map(url => {
            const panel = new URL(url);
            return discoveryRoute(panel.hostname, Number(panel.port) || 80);
        }));
        void Promise.all([peer.start(), routes])
            .then(([port, candidates]) => {
                if (!this.peers.includes(peer)) return;
                const routes = candidates.flatMap(candidate => {
                    if (candidate.status === 'fulfilled') return [candidate.value];
                    warn(candidate.reason);
                    return [];
                });
                if (!routes.length) throw new Error('No IPv4 route to a configured kiosk.');
                this.discovery ??= new DoorDiscovery(error => this.console.warn('Doorbell discovery: ' + error.message));
                this.discovery.publish(id, door.name, port, routes);
                const addresses = [...new Set(routes.map(route => route.local))];
                this.console.log(`${door.name}: announced in Call a kiosk on port ${port} via ${addresses.join(', ')}`);
            }).catch(error => {
                warn(error);
                peer.close();
            });
    }

    private port(): Promise<number> {
        if (!this.starting) {
            this.starting = new Promise<number>((resolve, reject) => {
                this.server.once('error', reject);
                this.server.listen(0, '0.0.0.0', () => {
                    this.server.removeListener('error', reject);
                    const address = this.server.address();
                    if (address && typeof address !== 'string') resolve(address.port);
                    else reject(new Error('No intercom callback port.'));
                });
            }).catch(error => {
                this.starting = undefined;
                throw error;
            });
        }
        return this.starting;
    }

    private async ring(door: Door, key: string) {
        if (this.cameraBusy(door)) return;
        const camera = this.cameraFor(door);
        if (!camera) {
            this.console.warn(door.name + ': camera must expose VideoCamera and Intercom.');
            return;
        }
        const panels = [...new Set([door.panelUrl, ...(door.additionalPanels || [])].map(panelOrigin))]
            .filter(url => !this.panelBusy(new URL(url).hostname));
        const siblings: DoorCall[] = [];
        let winner: DoorCall | undefined;
        for (const panelUrl of panels) {
            const call = new DoorCall({ ...door, panelUrl }, camera, key, this.callerId,
                () => this.calls.delete(call.id),
                message => this.console.log(`${door.name} → ${panelUrl}: ${message}`), undefined, () => {
                    if (winner) return false;
                    winner = call;
                    for (const other of siblings) {
                        if (other !== call) void other.finish(true);
                    }
                    return true;
                });
            siblings.push(call);
            this.calls.set(call.id, call);
        }
        await Promise.all(siblings.map(async call => {
            try { await call.invite(await this.port()); }
            catch (error) {
                this.console.warn(`${door.name} → ${call.door.panelUrl}: ${(error as Error).message}`);
                await call.finish(true);
            }
        }));
    }

    private async signal(req: IncomingMessage, res: ServerResponse) {
        const id = req.url?.match(/^\/api\/intercom\/call\/([\w-]+)$/)?.[1];
        const call = id && this.calls.get(id);
        const token = bearer(req);
        if (req.method !== 'POST' || !call || !token || !call.authenticate(token)) {
            res.writeHead(403).end();
            return;
        }
        const { action } = await readJson(req);
        if (!['answer', 'decline', 'missed', 'hangup'].includes(action)) {
            res.writeHead(400).end();
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        if (action === 'answer') void call.answer();
        else void call.finish(false);
    }
}

class DoorCall {
    readonly id: string;
    private panel?: URL;
    private panelId = '';
    private seen = new Set<string>();
    private answered = false;
    private ended = false;
    private invited = false;
    private ws?: WebSocket;
    private video?: WebSocket;
    private videoEnabled = false;
    private videoSent = 0;
    private videoAcked = 0;
    private videoReceived = 0;
    private videoWaitingKey = true;
    private videoAnnounced = false;
    private timeout = setTimeout(() => void this.finish(true), 60000);
    private decoder?: ReturnType<typeof spawn>;
    private playback?: NodeJS.Timeout;
    private feeder?: ReturnType<typeof createTcpServer>;
    private input?: Socket;
    private micQueue: Buffer[] = [];
    private speakerStart?: Promise<void>;
    private receivingAudio = false;

    constructor(readonly door: Door, private camera: Camera, private key: string,
        private callerId: string, private release: () => void, private log: (message: string) => void,
        private incoming?: PeerInvite, private claimAnswer?: () => boolean) {
        this.id = incoming?.callId || randomUUID();
        if (incoming) {
            this.panel = new URL(`http://${incoming.address}:${incoming.port}`);
            this.panelId = incoming.panelId;
            this.videoEnabled = incoming.video;
            this.invited = true;
        }
    }

    get peerAddress() { return this.incoming?.address || new URL(this.door.panelUrl).hostname; }

    canAttach(kind: 'audio' | 'video', address: string | undefined) {
        if (this.ended || !this.incoming || address !== this.incoming.address) return false;
        return kind === 'audio' ? this.answered && !this.ws : this.videoEnabled && !this.video;
    }

    async accept() {
        // Let the kiosk process its auto-answer response before sending a
        // separate answer callback, so it has finished setting up the call.
        await new Promise(resolve => setTimeout(resolve, 400));
        if (!this.incoming || this.ended) return;
        this.answered = true;
        clearTimeout(this.timeout);
        this.timeout = setTimeout(() => void this.finish(true), 10000);
        try {
            await request(new URL(CALL_PATH + '/' + this.id, this.panel),
                { action: 'answer' }, this.token());
        } catch (error) {
            if (!this.ended) this.log('could not answer kiosk: ' + (error as Error).message);
            void this.finish(true);
        }
    }

    async invite(port: number) {
        if (this.ended) return;
        const admin = new URL(this.door.panelUrl);
        const identity = await request(new URL('/api/intercom/identity', admin));
        if (this.ended) return;
        if (!identity.enabled || identity.dnd) throw new Error('Kiosk intercom is off or on Do not disturb.');
        if (identity.key !== createHash('sha256').update(this.key).digest('hex').slice(0, 8))
            throw new Error('Intercom keys do not match.');
        if (identity.endpoint?.tls) throw new Error('This build requires HTTP intercom on the kiosk.');
        if (typeof identity.id !== 'string' || !identity.id || identity.id.length > 128)
            throw new Error('Kiosk did not return a valid intercom ID.');
        this.panel = new URL(admin);
        const mediaPort = identity.endpoint?.port;
        if (mediaPort !== undefined) {
            if (!Number.isInteger(mediaPort) || mediaPort < 1 || mediaPort > 65535)
                throw new Error('Kiosk did not return a valid intercom port.');
            this.panel.port = String(mediaPort);
        }
        this.panelId = identity.id;
        this.videoEnabled = this.door.video !== false && identity.video === true;
        const reply = await request(new URL(CALL_PATH, this.panel), {
            call: this.id, kind: 'call',
            ...(this.videoEnabled ? { video: { camera: false } } : {}),
            from: { id: this.callerId, name: this.door.name, port, version: VERSION, tls: false },
        }, this.token());
        this.invited = ['ringing', 'auto'].includes(reply.status);
        if (!this.invited) throw new Error('Kiosk declined invitation: ' + reply.status);
        if (this.ended) await this.sendEnd(this.answered ? 'hangup' : 'cancel');
        else if (!this.answered) this.log('ringing');
    }

    private token() { return sign(this.key, this.id, this.callerId); }

    authenticate(token: string) {
        return !this.ended && verify(this.key, token, this.id, this.panelId, this.seen);
    }

    async answer() {
        if (this.answered || this.ended || !this.panel) return;
        if (this.claimAnswer && !this.claimAnswer()) { await this.finish(true); return; }
        this.answered = true;
        clearTimeout(this.timeout);
        this.timeout = setTimeout(() => void this.finish(true), 110000);
        const url = new URL('/api/intercom/audio/' + this.id, this.panel);
        url.protocol = 'ws:';
        url.searchParams.set('token', this.token());
        this.attachAudio(new WebSocket(url, {
            handshakeTimeout: 5000, maxPayload: 16384, perMessageDeflate: false,
        }));
    }

    attachAudio(ws: WebSocket) {
        if (this.ended || this.ws) { ws.close(); return; }
        this.ws = ws;
        ws.on('error', () => {
            if (!this.ended) this.log('kiosk audio socket failed');
            void this.finish(true);
        });
        ws.on('close', () => void this.finish(false));
        ws.on('message', (data, binary) => {
            if (this.ended) return;
            if (binary && Buffer.isBuffer(data) && data.length === FRAME_SIZE) this.mic(data);
            else if (!binary) {
                try { if (JSON.parse(data.toString()).type === 'end') void this.finish(false); }
                catch { /* Ignore unknown control frames. */ }
            }
        });
        const onOpen = () => {
            if (this.ended) return;
            clearTimeout(this.timeout);
            this.timeout = setTimeout(() => void this.finish(true), 110000);
            this.log('answered');
            if (this.videoEnabled && !this.incoming) this.openVideo();
            void this.listen().catch(error => {
                if (!this.ended) this.log('door audio failed: ' + (error as Error).message);
                void this.finish(true);
            });
        };
        if (ws.readyState === WebSocket.OPEN) onOpen();
        else ws.once('open', onOpen);
    }

    private openVideo() {
        const url = new URL('/api/intercom/video/' + this.id, this.panel);
        url.protocol = 'ws:';
        url.searchParams.set('token', this.token());
        this.attachVideo(new WebSocket(url, {
            handshakeTimeout: 5000, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false,
        }));
    }

    attachVideo(video: WebSocket) {
        if (this.ended || this.video) { video.close(); return; }
        this.video = video;
        this.videoSent = this.videoAcked = this.videoReceived = 0;
        this.videoWaitingKey = true;
        this.videoAnnounced = false;
        video.on('error', () => {
            if (!this.ended) this.log('kiosk video socket failed; audio continues');
        });
        video.on('close', () => { if (this.video === video) this.video = undefined; });
        video.on('message', (data, binary) => {
            if (binary) {
                // Acknowledge unsolicited panel video, without keeping or forwarding it.
                this.videoReceived++;
                if (video.readyState === WebSocket.OPEN && video.bufferedAmount < 4096)
                    video.send(JSON.stringify({ type: 'ack', n: this.videoReceived }));
                return;
            }
            try {
                const message = JSON.parse(data.toString());
                if (message.type === 'key') this.videoWaitingKey = true;
                if (message.type === 'ack' && Number.isInteger(message.n) &&
                    message.n > this.videoAcked && message.n <= this.videoSent) {
                    this.videoAcked = message.n;
                }
            } catch { /* Ignore unknown control frames. */ }
        });
    }

    private sendVideo(frame: Buffer, key: boolean, size: VideoSize) {
        const video = this.video;
        if (video?.readyState !== WebSocket.OPEN) return;
        if (!this.videoAnnounced && key) {
            video.send('{"type":"camera","on":true}');
            this.videoAnnounced = true;
            this.log('sending door video');
        }
        if (this.videoSent - this.videoAcked >= 6 || video.bufferedAmount > 512 * 1024) {
            this.videoWaitingKey = true;
            return;
        }
        if (this.videoWaitingKey && !key) return;
        this.videoWaitingKey = false;
        this.videoSent++;
        video.send(videoPacket(frame, key, size));
    }

    private async listen() {
        const media = await this.camera.getVideoStream(
            this.door.streamId ? { id: this.door.streamId } : undefined);
        if (this.ended) return;
        const input: FFmpegInput = JSON.parse((await mediaManager.convertMediaObjectToBuffer(
            media, ScryptedMimeTypes.FFmpegInput)).toString());
        const args = input.inputArguments ?? (input.url ? ['-i', input.url] : []);
        if (!args.length) throw new Error('Scrypted camera returned no FFmpeg input.');
        const executable = await mediaManager.getFFmpegPath();
        if (this.ended) return;
        const videoArgs = this.videoEnabled ? [
            '-map', '0:v:0', '-an', '-vf',
            videoFilter(this.door.videoFit),
            '-threads', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
            '-pix_fmt', 'yuv420p', '-profile:v', 'baseline', '-g', '12', '-sc_threshold', '0',
            '-x264-params', 'aud=1:repeat-headers=1', '-b:v', '650k',
            '-flush_packets', '1', '-f', 'h264', 'pipe:3',
        ] : [];
        const decoder = this.decoder = spawn(executable, ['-hide_banner', '-loglevel', 'error',
            ...args, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000',
            '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1', ...videoArgs],
        { stdio: this.videoEnabled ? ['ignore', 'pipe', 'ignore', 'pipe'] : ['ignore', 'pipe', 'ignore'] });
        if (this.videoEnabled) {
            const frames = new VideoFrames((frame, key, size) => this.sendVideo(frame, key, size));
            decoder.stdio[3]?.on('data', (chunk: Buffer) => frames.push(chunk));
        }
        const pcm = new AudioFrames();
        decoder.stdout!.on('data', (chunk: Buffer) => {
            pcm.push(chunk);
            if (!this.receivingAudio && pcm.frames.length) {
                this.receivingAudio = true;
                this.log('receiving door audio');
                if (this.micQueue.length) this.startSpeaker();
            }
        });
        decoder.once('error', () => { this.log('could not start FFmpeg'); void this.finish(true); });
        decoder.once('exit', () => {
            if (!this.ended) this.log('door audio stream ended');
            void this.finish(true);
        });
        this.playback = setInterval(() => {
            const frame = pcm.frames.shift();
            if (frame && this.ws?.readyState === WebSocket.OPEN && this.ws.bufferedAmount < 4 * FRAME_SIZE)
                this.ws.send(frame);
        }, 80);
    }

    private mic(frame: Buffer) {
        if (this.input && !this.input.destroyed) {
            if (this.input.writableLength < 4 * FRAME_SIZE) this.input.write(frame);
            return;
        }
        this.micQueue.push(frame);
        if (this.micQueue.length > 8) this.micQueue.shift();
        if (this.receivingAudio) this.startSpeaker();
    }

    private startSpeaker() {
        if (this.speakerStart || this.ended) return;
        this.speakerStart = this.speak().catch(error => {
            if (!this.ended) this.log('talkback failed: ' + (error as Error).message);
        });
    }

    private async speak() {
        const feeder = this.feeder = createTcpServer(socket => {
            if (this.ended || this.input) { socket.destroy(); return; }
            this.input = socket;
            socket.setNoDelay(true);
            socket.on('error', () => { if (!this.ended) this.log('talkback input socket failed'); });
            for (const frame of this.micQueue) socket.write(frame);
            this.micQueue = [];
        });
        const port = await new Promise<number>((resolve, reject) => {
            feeder.once('error', reject);
            feeder.listen(0, '127.0.0.1', () => {
                const address = feeder.address();
                if (address && typeof address !== 'string') resolve(address.port);
                else reject(new Error('Talkback input could not bind.'));
            });
        });
        if (this.ended) { feeder.close(); return; }
        const media = await mediaManager.createFFmpegMediaObject({
            inputArguments: ['-f', 's16le', '-ar', '16000', '-ac', '1',
                '-probesize', '32', '-analyzeduration', '0', '-i', 'tcp://127.0.0.1:' + port],
        });
        if (this.ended) return;
        await this.camera.startIntercom(media);
        if (!this.ended) this.log('started Scrypted talkback');
    }

    private async sendEnd(action: string) {
        if (!this.panel) return;
        try { await request(new URL(CALL_PATH + '/' + this.id, this.panel), { action }, this.token()); }
        catch { /* Peer may already have hung up. */ }
    }

    async finish(notify: boolean) {
        if (this.ended) return;
        this.ended = true;
        clearTimeout(this.timeout);
        clearInterval(this.playback);
        this.decoder?.kill('SIGKILL');
        this.input?.destroy();
        if (this.feeder?.listening) this.feeder.close();
        this.micQueue = [];
        if (this.ws?.readyState === WebSocket.OPEN && notify) this.ws.send('{"type":"end"}');
        this.ws?.close();
        this.video?.close();
        if (notify && this.invited)
            void this.sendEnd(this.answered ? 'hangup' : this.incoming ? 'decline' : 'cancel');
        if (this.speakerStart) {
            try {
                // Let an in-flight start settle before telling the camera to stop.
                await Promise.race([this.speakerStart, new Promise(resolve => setTimeout(resolve, 5000).unref())]);
                await Promise.race([this.camera.stopIntercom(), new Promise(resolve => setTimeout(resolve, 5000).unref())]);
            } catch { this.log('camera talkback cleanup failed'); }
        }
        this.release();
    }
}

export default FrontDoorIntercom;
