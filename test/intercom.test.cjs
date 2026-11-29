const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createHash, createHmac } = require('node:crypto');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
const { createServer } = require('node:http');
const { createConnection } = require('node:net');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');
const { WebSocket, WebSocketServer } = require('ws');
const dns = require('dns-packet');

function load(name, mocks = {}) {
    const source = readFileSync(path.join(__dirname, '../src/', name + '.ts'), 'utf8');
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true, target: ts.ScriptTarget.ES2022 },
    });
    const exports = {};
    vm.runInThisContext('(function(require, exports) { ' + outputText + '\n})')(
        id => mocks[id] ?? require(id), exports);
    return exports;
}

const wire = load('wire');
function loadBridge(sdk, announce = () => {}) {
    const discovery = load('discovery', {
        'multicast-dns': options => Object.assign(new EventEmitter(), {
            respond(answers, target, done) {
                const packet = dns.encode({ type: 'response', answers });
                announce(dns.decode(packet).answers, options, typeof target === 'object' ? target : undefined);
                (done ?? target)(null);
            },
            destroy() {},
        }),
    });
    const peer = load('peer', { './discovery': discovery, './wire': wire });
    return load('main', { '@scrypted/sdk': sdk, './wire': wire, './discovery': discovery, './peer': peer }).default;
}
const key = 'mock-intercom-key';
const panelId = 'desk-panel';
function checkToken(token, call, from) {
    const [payload, mac] = token.split('.');
    const expected = createHmac('sha256', 'intercom:' + key).update(payload).digest('base64')
        .replace(/\+/g, '-').replace(/\//g, '_');
    assert.equal(mac, expected);
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    assert.equal(claims.intercom, call);
    assert.equal(claims.from, from);
    assert.ok(claims.exp > Date.now());
}

function bind(server) {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function slot() {
    let resolve;
    return { promise: new Promise(done => { resolve = done; }), resolve };
}

async function exerciseCall(t, reverse) {
    const temp = mkdtempSync(path.join(tmpdir(), 'ks-intercom-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const fixture = path.join(temp, 'camera.mkv');
    const sourceSize = reverse ? '350x622' : '320x240';
    const render = spawnSync('ffmpeg', ['-v', 'error',
        '-f', 'lavfi', '-i', `testsrc=size=${sourceSize}:rate=12`,
        '-f', 'lavfi', '-i', 'sine=frequency=600:sample_rate=48000',
        '-t', '6', '-c:v', 'mpeg4', '-c:a', 'aac', '-ac', '2', fixture]);
    assert.equal(render.status, 0, String(render.stderr));
    const invite = slot();
    const advertised = slot();
    const secondDoor = slot();
    const cancelled = slot();
    const spareInvite = slot();
    const receivedAnswer = slot();
    const incomingAudio = slot();
    const incomingVideo = slot();
    const incomingMic = slot();
    const stopped = slot();
    let press;
    let tapoPress;
    let doorInput;
    let announcedVideo = false;
    let cameraStarted = false;
    let doorId;
    let peerEndpoint;
    let videoSocket;
    let audioSocket;
    const peerCall = 'portal-to-front-door';
    const onMedia = (ws, video) => {
        let sequence = 0;
        ws.on('message', (data, binary) => {
            if (video) {
                if (!binary) {
                    announcedVideo = JSON.parse(data.toString()).on === true;
                    return;
                }
                ws.send(JSON.stringify({ type: 'ack', n: ++sequence }));
                if (sequence === 1) incomingVideo.resolve(data);
            } else if (binary) {
                incomingAudio.resolve(data);
                if (!cameraStarted) ws.send(Buffer.alloc(2560, 0x21));
            }
        });
    };
    function dial(kind) {
        const url = new URL('/api/intercom/' + kind + '/' + peerCall, peerEndpoint);
        url.protocol = 'ws:';
        url.searchParams.set('token', wire.sign(key, peerCall, panelId));
        const ws = new WebSocket(url);
        onMedia(ws, kind === 'video');
        return ws;
    }
    const panel = createServer(async (req, res) => {
        const send = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        if (req.url === '/api/intercom/identity') return send({
            enabled: true, dnd: false, id: panelId, video: true,
            key: createHash('sha256').update(key).digest('hex').slice(0, 8),
            endpoint: { port: panel.address().port, tls: false },
        });
        let payload = '';
        for await (const chunk of req) payload += chunk;
        const call = JSON.parse(payload);
        if (reverse && req.url === '/api/intercom/call/' + peerCall) {
            assert.equal(call.action, 'answer');
            checkToken(req.headers.authorization.slice(7), peerCall, doorId);
            send({ ok: true });
            audioSocket = dial('audio');
            receivedAnswer.resolve();
            return;
        }
        if (req.url !== '/api/intercom/call') return send({ ok: true });
        checkToken(req.headers.authorization.slice(7), call.call, call.from.id);
        assert.equal(call.from.name, 'Front Door');
        assert.deepEqual(call.video, { camera: false });
        send({ status: 'ringing' });
        invite.resolve(call);
    });
    const sockets = new WebSocketServer({ noServer: true });
    panel.on('upgrade', (req, socket, head) => {
        void invite.promise.then(call => {
            const url = new URL(req.url, 'http://localhost');
            checkToken(url.searchParams.get('token'), call.call, call.from.id);
            const video = url.pathname.includes('/video/');
            sockets.handleUpgrade(req, socket, head, ws => onMedia(ws, video));
        });
    });
    const port = await bind(panel);
    const spare = createServer(async (req, res) => {
        const send = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
        if (req.url === '/api/intercom/identity') return send({
            enabled: true, id: 'spare-panel', video: true,
            key: createHash('sha256').update(key).digest('hex').slice(0, 8),
            endpoint: { port: spare.address().port, tls: false },
        });
        let payload = '';
        for await (const chunk of req) payload += chunk;
        const call = JSON.parse(payload);
        if (req.url === '/api/intercom/call') {
            checkToken(req.headers.authorization.slice(7), call.call, call.from.id);
            send({ status: 'ringing' });
            spareInvite.resolve(call);
        } else {
            assert.equal(call.action, 'cancel');
            send({ ok: true });
            cancelled.resolve();
        }
    });
    const sparePort = reverse ? undefined : await bind(spare);
    const panelUrl = 'http://127.0.0.1:' + port;
    const doors = [{ name: 'Front Door', eventDeviceId: 'press', cameraId: 'camera',
        panelUrl, streamId: 'webrtc', allowCalls: reverse,
        videoFit: reverse ? '16:10' : undefined,
        additionalPanels: reverse ? [] : ['http://127.0.0.1:' + sparePort] }];
    if (reverse) doors.push({
        name: 'Side Door', eventDeviceId: 'sidePress', cameraId: 'sideCamera',
        panelUrl, allowCalls: true,
    });
    const settings = new Map([['key', key], ['doors', JSON.stringify(doors)]]);
    class Base {
        storage = { getItem: id => settings.get(id), setItem: (id, value) => settings.set(id, value) };
        console = console;
    }
    const camera = {
        interfaces: ['VideoCamera', 'Intercom'],
        async getVideoStream(options) {
            assert.deepEqual(options, { id: 'webrtc' });
            return { inputArguments: ['-re', '-i', fixture] };
        },
        async startIntercom(media) {
            cameraStarted = true;
            const address = new URL(media.inputArguments.at(-1));
            doorInput = createConnection(Number(address.port), '127.0.0.1');
            doorInput.once('data', incomingMic.resolve);
        },
        async stopIntercom() { doorInput?.destroy(); stopped.resolve(); },
    };
    const devices = {
        press: { interfaces: ['BinarySensor'], mixins: ['tapo'], listen(options, listener) {
            if (typeof options === 'object') {
                assert.deepEqual(options, { event: 'BinarySensor', mixinId: 'tapo' });
                tapoPress = listener;
            } else {
                assert.equal(options, 'BinarySensor');
                press = listener;
            }
            return { removeListener() {} };
        } },
        tapo: { pluginId: 'scrypted-tapo-doorbell-press' },
        sidePress: { interfaces: ['BinarySensor'], listen() { return { removeListener() {} }; } },
        sideCamera: { interfaces: ['VideoCamera', 'Intercom'] },
        camera,
    };
    const sdk = {
        ScryptedDeviceBase: Base,
        ScryptedInterface: Object.fromEntries(['BinarySensor', 'Intercom', 'VideoCamera'].map(x => [x, x])),
        ScryptedMimeTypes: { FFmpegInput: 'FFmpegInput' },
        systemManager: { getDeviceById: id => devices[id] },
        mediaManager: {
            convertMediaObjectToBuffer: async media => Buffer.from(JSON.stringify(media)),
            getFFmpegPath: async () => 'ffmpeg',
            createFFmpegMediaObject: async media => media,
        },
    };
    const Bridge = loadBridge(sdk, (records, options, target) => {
        const entries = records.find(record => record.type === 'TXT').data.map(field => field.toString());
        if (entries.includes('name=Front Door') && target) {
            assert.equal(options.interface, '127.0.0.1');
            assert.equal(options.bind, '0.0.0.0');
            assert.deepEqual(target, { address: '127.0.0.1', port: 5353 });
            advertised.resolve(records);
        }
        if (entries.includes('name=Side Door')) secondDoor.resolve(records);
    });
    const bridge = new Bridge();
    t.after(async () => {
        for (const call of bridge.calls.values()) await call.finish(false);
        bridge.discovery?.close();
        bridge.peers.forEach(peer => peer.close());
        bridge.server.close();
        spare.close();
        videoSocket?.terminate();
        audioSocket?.terminate();
        for (const socket of sockets.clients) socket.terminate();
        panel.close();
        sockets.close();
    });
    const signal = (endpoint, body, token) => fetch(endpoint, { method: 'POST',
        headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
    let endCall;
    if (reverse) {
        const records = await advertised.promise;
        const [ptr, srv, txt, address] = records;
        doorId = txt.data.map(field => field.toString()).find(field => field.startsWith('id=')).slice(3);
        assert.equal(ptr.name, '_kiosk-satellite._tcp.local');
        assert.equal(ptr.data, 'ks-' + doorId + '.' + ptr.name);
        assert.equal(srv.data.target, address.name);
        assert.equal(address.data, '127.0.0.1');
        peerEndpoint = 'http://127.0.0.1:' + srv.data.port;
        const identity = await fetch(peerEndpoint + '/api/intercom/identity').then(response => response.json());
        assert.equal(identity.id, doorId);
        assert.equal(identity.name, 'Front Door');
        assert.equal(identity.video, true);
        const sidePort = (await secondDoor.promise).find(record => record.type === 'SRV').data.port;
        assert.notEqual(sidePort, srv.data.port);
        const side = await fetch('http://127.0.0.1:' + sidePort + '/api/intercom/identity')
            .then(response => response.json());
        assert.equal(side.name, 'Side Door');
        assert.notEqual(side.id, doorId);
        const route = peerEndpoint + '/api/intercom/call';
        const body = { call: peerCall, kind: 'call', video: { camera: false },
            from: { id: panelId, address: '203.0.113.12', port } };
        assert.equal((await signal(route, body, 'invalid.token')).status, 403);
        const token = wire.sign(key, peerCall, panelId);
        assert.deepEqual(await (await signal(route, body, token)).json(), { status: 'auto', video: true });
        assert.equal((await signal(route, body, token)).status, 403);
        assert.deepEqual(await (await signal(route, { ...body, kind: 'broadcast' },
            wire.sign(key, peerCall, panelId))).json(), { status: 'refused' });
        videoSocket = dial('video');
        await once(videoSocket, 'open');
        await receivedAnswer.promise;
        endCall = () => signal(route + '/' + peerCall, { action: 'hangup' }, wire.sign(key, peerCall, panelId));
    } else {
        press(null, null, false);
        assert.equal(bridge.calls.size, 0);
        tapoPress(null, { mixinId: 'tapo', property: 'binaryState' }, true);
        const [call, sibling] = await Promise.all([invite.promise, spareInvite.promise]);
        const endpoint = 'http://127.0.0.1:' + call.from.port + '/api/intercom/call/';
        assert.equal((await signal(endpoint + call.call, { action: 'answer' }, 'invalid.token')).status, 403);
        const answer = wire.sign(key, call.call, panelId);
        assert.equal((await signal(endpoint + call.call, { action: 'answer' }, answer)).status, 200);
        await cancelled.promise;
        assert.equal((await signal(endpoint + sibling.call, { action: 'answer' },
            wire.sign(key, sibling.call, 'spare-panel'))).status, 403);
        assert.equal((await signal(endpoint + call.call, { action: 'answer' }, answer)).status, 403);
        endCall = () => signal(endpoint + call.call, { action: 'hangup' }, wire.sign(key, call.call, panelId));
    }
    const audio = await incomingAudio.promise;
    assert.equal(audio.length, 2560);
    assert.ok(audio.some(byte => byte));
    const mic = await incomingMic.promise;
    assert.ok(mic.length >= 2560 && mic.every(byte => byte === 0x21));
    const video = await incomingVideo.promise;
    assert.equal(announcedVideo, true);
    assert.equal(video[0], 1);
    assert.equal(video.readUInt16BE(1), reverse ? 1024 : 320);
    assert.equal(video.readUInt16BE(3), reverse ? 640 : 240);
    assert.ok(video.includes(Buffer.from([0, 0, 0, 1, 0x67])));
    assert.equal((await endCall()).status, 200);
    await stopped.promise;
}

test('door rings both kiosks and first answer wins', { timeout: 12000 }, t => exerciseCall(t, false));
test('portal discovers two doors and calls one with audio and video', { timeout: 12000 },
    t => exerciseCall(t, true));

test('video framing reports portrait dimensions across arbitrary input chunks', () => {
    const encoded = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi',
        '-i', 'testsrc=size=350x622:rate=12', '-frames:v', '4', '-pix_fmt', 'yuv420p',
        '-c:v', 'libx264', '-profile:v', 'baseline', '-tune', 'zerolatency',
        '-x264-params', 'aud=1:repeat-headers=1', '-f', 'h264', 'pipe:1']);
    assert.equal(encoded.status, 0, String(encoded.stderr));
    const frames = [];
    const decoder = new wire.VideoFrames((frame, key, size) => frames.push({ frame, key, size }));
    for (let i = 0; i < encoded.stdout.length; i += 79)
        decoder.push(encoded.stdout.subarray(i, i + 79));
    assert.equal(frames.length, 3);
    assert.equal(frames[0].key, true);
    for (const { size } of frames) assert.deepEqual(size, { width: 350, height: 622 });
});

test('door settings migrate legacy entries and accept devices from the pickers', async () => {
    const oldDoor = { name: 'Existing door', eventDeviceId: 'press', cameraId: 'media',
        panelUrl: 'http://127.0.0.1:2324', video: false, streamId: 'webrtc' };
    const stored = new Map([['key', key], ['doors', JSON.stringify([oldDoor])]]);
    const subscribed = new Set();
    const devices = Object.fromEntries(['press', 'ring'].map(id => [id, {
        name: id === 'ring' ? 'Ring Peephole' : 'Tapo Press',
        interfaces: ['BinarySensor'],
        listen(interfaceName, listener) {
            assert.equal(interfaceName, 'BinarySensor');
            subscribed.add(id);
            return { removeListener: () => subscribed.delete(id) };
        },
    }]));
    class Base {
        storage = { getItem: id => stored.get(id), setItem: (id, value) => stored.set(id, value) };
        console = console;
        async onDeviceEvent(event) { assert.equal(event, 'Settings'); }
    }
    const sdk = {
        ScryptedDeviceBase: Base,
        ScryptedInterface: Object.fromEntries(['BinarySensor', 'Intercom', 'VideoCamera', 'Settings'].map(x => [x, x])),
        systemManager: { getDeviceById: id => devices[id] },
        mediaManager: {},
    };
    const Bridge = loadBridge(sdk);
    const bridge = new Bridge();
    const initial = await bridge.getSettings();
    const field = (settings, index, key) => settings.find(
        setting => setting.subgroup === 'Doorbell ' + index && setting.key.endsWith(':' + key));
    assert.deepEqual([...subscribed], ['press']);
    assert.equal(field(initial, 1, 'video').value, false);
    assert.equal(field(initial, 1, 'streamId').value, 'webrtc');
    assert.equal(field(initial, 1, 'cameraId').value, 'media');
    assert.equal(field(initial, 1, 'eventDeviceId').type, 'device');
    assert.equal(field(initial, 1, 'test').type, 'button');
    assert.match(field(initial, 1, 'eventDeviceId').deviceFilter, /BinarySensor/);
    assert.match(field(initial, 1, 'cameraId').deviceFilter, /VideoCamera.*Intercom/);
    assert.equal(initial.find(setting => setting.key === 'addDoor').type, 'button');
    await bridge.putSetting('addDoor', undefined);
    const draft = await bridge.getSettings();
    const button = field(draft, 2, 'eventDeviceId').key;
    await assert.rejects(bridge.putSetting(field(draft, 2, 'test').key, true), /Save the intercom key/);
    await assert.rejects(bridge.putSetting(button, 'press'), /already configured/);
    await bridge.putSetting(button, 'ring');
    assert.deepEqual([...subscribed], ['press']);
    await bridge.putSetting(field(draft, 2, 'panelUrl').key, 'http://127.0.0.2:2324/');
    assert.deepEqual([...subscribed], ['press', 'ring']);
    let tested;
    bridge.ring = async (door, intercomKey) => { tested = { door, intercomKey }; };
    await bridge.putSetting(field(draft, 2, 'test').key, true);
    assert.equal(tested.door.cameraId, 'ring');
    assert.equal(tested.door.name, 'Ring Peephole');
    assert.equal(tested.intercomKey, key);
    const reloaded = new Bridge();
    const refreshed = await reloaded.getSettings();
    assert.equal(field(refreshed, 2, 'eventDeviceId').value, 'ring');
    assert.equal(field(refreshed, 2, 'panelUrl').value, 'http://127.0.0.2:2324');
    assert.equal(field(refreshed, 2, 'cameraId').value, undefined);
    await reloaded.putSetting(field(refreshed, 1, 'remove').key, true);
    const remaining = await reloaded.getSettings();
    assert.equal(field(remaining, 1, 'eventDeviceId').key, button);
    assert.deepEqual([...subscribed], ['ring']);
    assert.deepEqual(JSON.parse(stored.get('doors')), [oldDoor]);
});
