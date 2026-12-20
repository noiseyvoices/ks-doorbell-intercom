import { createHash } from 'node:crypto';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { VERSION } from './discovery';
import { verify } from './wire';

export const CALL_PATH = '/api/intercom/call';
export const SIGNALING_LIMITS = {
    requestTimeout: 5000,
    headersTimeout: 5000,
    connectionsCheckingInterval: 1000,
};
const MAX_TOKEN_LENGTH = 2048;

export type PeerInvite = {
    callId: string;
    panelId: string;
    address: string;
    port: number;
    video: boolean;
};

export interface PeerCall {
    id: string;
    accept(): Promise<void>;
    canAttach(kind: 'audio' | 'video', address: string | undefined): boolean;
    authenticate(token: string): boolean;
    attachAudio(ws: WebSocket): void;
    attachVideo(ws: WebSocket): void;
    finish(notify: boolean): Promise<void>;
}

export function json(res: ServerResponse, status: number, data: object) {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
}

export function bearer(req: IncomingMessage): string | undefined {
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    if (token && token.length <= MAX_TOKEN_LENGTH) return token;
}

export async function readJson(req: IncomingMessage) {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.setTimeout(4000, () => req.destroy());
    for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 4096) throw new Error('Request too large.');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
}

export class DoorPeer {
    private readonly seenInvites = new Set<string>();
    private readonly websockets = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
    private readonly server = createServer(SIGNALING_LIMITS, (req, res) => {
        void this.handle(req, res).catch(() => {
            if (!res.headersSent && !res.destroyed) json(res, 400, { error: 'Invalid intercom request.' });
        });
    });
    private active?: PeerCall;
    private stopped = false;

    constructor(readonly id: string, readonly name: string, private key: string, private video: boolean,
        private invite: (invite: PeerInvite, release: () => void) => PeerCall | 'busy' | 'off',
        warn: (error: Error) => void) {
        this.server.on('error', warn);
        this.server.on('upgrade', (req, socket, head) => {
            const match = req.url?.match(/^\/api\/intercom\/(audio|video)\/([\w-]{1,128})(?:\?([^\s#]*))?$/);
            const call = this.active;
            const kind = match?.[1] as 'audio' | 'video' | undefined;
            const token = match && new URLSearchParams(match[3]).get('token');
            if (!kind || !call || match?.[2] !== call.id ||
                !call.canAttach(kind, req.socket.remoteAddress) ||
                !token || token.length > MAX_TOKEN_LENGTH || !call.authenticate(token)) {
                socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
                return;
            }
            this.websockets.handleUpgrade(req, socket, head, ws => {
                if (kind === 'audio') call.attachAudio(ws);
                else call.attachVideo(ws);
            });
        });
    }

    start(): Promise<number> {
        return new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(0, '0.0.0.0', () => {
                this.server.removeListener('error', reject);
                const address = this.server.address();
                if (this.stopped) this.server.close();
                if (!address || typeof address === 'string') reject(new Error('No intercom peer port.'));
                else resolve(address.port);
            });
        });
    }

    close() {
        this.stopped = true;
        void this.active?.finish(true);
        this.server.close();
        this.server.closeAllConnections();
        this.websockets.close();
    }

    private async handle(req: IncomingMessage, res: ServerResponse) {
        if (this.stopped) { json(res, 503, { status: 'off' }); return; }
        if (req.method === 'GET' && req.url === '/api/intercom/identity') {
            const address = this.server.address();
            json(res, 200, {
                id: this.id, name: this.name, enabled: true, dnd: false, video: this.video,
                version: VERSION, key: createHash('sha256').update(this.key).digest('hex').slice(0, 8),
                endpoint: { port: address && typeof address !== 'string' ? address.port : 0, tls: false },
            });
            return;
        }
        if (req.method !== 'POST') { json(res, 404, {}); return; }
        const token = bearer(req);
        if (!token) { json(res, 403, { status: 'key' }); return; }
        if (req.url === CALL_PATH) {
            const body = await readJson(req);
            const address = req.socket.remoteAddress;
            const callId = body?.call;
            const panelId = body?.from?.id;
            const port = body?.from?.port;
            if (!address || typeof callId !== 'string' || !/^[\w-]{1,128}$/.test(callId) ||
                typeof panelId !== 'string' || !panelId || panelId.length > 128 ||
                !Number.isInteger(port) || port < 1 || port > 65535) {
                json(res, 400, { status: 'invalid' });
                return;
            }
            if (!verify(this.key, token, callId, panelId, this.seenInvites)) {
                json(res, 403, { status: 'key' }); return;
            }
            setTimeout(() => this.seenInvites.delete(token), 65000).unref();
            if (this.stopped) { json(res, 503, { status: 'off' }); return; }
            if (body.from.tls === true) { json(res, 409, { status: 'tls' }); return; }
            if (body.kind !== 'call') { json(res, 200, { status: 'refused' }); return; }
            if (this.active) { json(res, 200, { status: 'busy' }); return; }
            const video = this.video && Boolean(body.video);
            const call: PeerCall | 'busy' | 'off' = this.invite({ callId, panelId, address, port, video },
                () => { if (this.active === call) this.active = undefined; });
            if (typeof call === 'string') { json(res, 200, { status: call }); return; }
            this.active = call;
            // Tell the caller we accepted the offer before signaling answer.
            // Kiosk Satellite can then make an independent video connection.
            json(res, 200, { status: 'auto', video });
            void call.accept();
            return;
        }
        const call = this.active;
        if (!call || req.url !== CALL_PATH + '/' + call.id) { json(res, 404, {}); return; }
        if (!call.authenticate(token)) { json(res, 403, {}); return; }
        const { action } = await readJson(req);
        if (action !== 'cancel' && action !== 'hangup') { json(res, 400, {}); return; }
        json(res, 200, { ok: true });
        void call.finish(false);
    }
}
