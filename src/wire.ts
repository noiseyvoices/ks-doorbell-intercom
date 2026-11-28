import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

function encode(data: Buffer): string {
    return data.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
}

function signature(key: string, payload: string): string {
    return encode(createHmac('sha256', 'intercom:' + key).update(payload).digest());
}

export function sign(key: string, call: string, from: string, now = Date.now()): string {
    const payload = encode(Buffer.from(JSON.stringify({
        intercom: call, from, n: randomBytes(12).toString('hex'), exp: now + 60000,
    })));
    return payload + '.' + signature(key, payload);
}

export function verify(key: string, token: string, call: string, from: string,
    seen: Set<string>, now = Date.now()): boolean {
    const parts = token.split('.');
    if (parts.length !== 2 || seen.has(token)) return false;
    const [payload, mac] = parts;
    const expected = signature(key, payload);
    if (Buffer.byteLength(mac) !== expected.length ||
        !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return false;
    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
        if (claims.intercom !== call || claims.from !== from ||
            !Number.isSafeInteger(claims.exp) || claims.exp <= now || claims.exp > now + 65000)
            return false;
        seen.add(token);
        return true;
    } catch {
        return false;
    }
}

export const FRAME_SIZE = 2560; // 80 ms, 16 kHz mono PCM16.

export class AudioFrames {
    private pending = Buffer.alloc(0);
    readonly frames: Buffer[] = [];

    push(chunk: Buffer): void {
        const data = Buffer.concat([this.pending, chunk]);
        let offset = 0;
        for (; offset + FRAME_SIZE <= data.length; offset += FRAME_SIZE) {
            this.frames.push(data.subarray(offset, offset + FRAME_SIZE));
            if (this.frames.length > 8) this.frames.shift();
        }
        this.pending = data.subarray(offset);
    }
}

export const VIDEO_WIDTH = 640;
export const VIDEO_HEIGHT = 360;

// The FFmpeg encoder inserts an access-unit delimiter before every picture.
export class VideoFrames {
    private pending = Buffer.alloc(0);
    constructor(private emit: (frame: Buffer, key: boolean) => void) {}

    push(chunk: Buffer): void {
        this.pending = Buffer.concat([this.pending, chunk]);
        let unit = -1;
        let key = false;
        for (let i = 0; i + 4 < this.pending.length; i++) {
            if (this.pending[i] !== 0 || this.pending[i + 1] !== 0) continue;
            const prefix = this.pending[i + 2] === 1 ? 3
                : this.pending[i + 2] === 0 && this.pending[i + 3] === 1 ? 4 : 0;
            if (!prefix) continue;
            const type = this.pending[i + prefix] & 31;
            if (type === 9) {
                if (unit >= 0) this.emit(this.pending.subarray(unit, i), key);
                unit = i;
                key = false;
            } else if (type === 5) {
                key = true;
            }
            i += prefix;
        }
        if (unit >= 0 && this.pending.length - unit < 1024 * 1024)
            this.pending = this.pending.subarray(unit);
        else
            this.pending = this.pending.subarray(Math.max(0, this.pending.length - 4));
    }
}

export function videoPacket(frame: Buffer, key: boolean, now = Date.now()): Buffer {
    const header = Buffer.alloc(9);
    header[0] = key ? 1 : 0;
    header.writeUInt16BE(VIDEO_WIDTH, 1);
    header.writeUInt16BE(VIDEO_HEIGHT, 3);
    header.writeUInt32BE(now >>> 0, 5);
    return Buffer.concat([header, frame]);
}
