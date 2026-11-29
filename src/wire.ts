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

export type VideoSize = { width: number; height: number };

// The bridge's libx264 output uses baseline profile and 4:2:0 chroma.
function baselineSize(sps: Buffer): VideoSize | undefined {
    const rbsp: number[] = [];
    for (let i = 1, zeros = 0; i < sps.length; i++) {
        const byte = sps[i];
        if (zeros === 2 && byte === 3) { zeros = 0; continue; }
        rbsp.push(byte);
        zeros = byte === 0 ? zeros + 1 : 0;
    }
    if (rbsp[0] !== 66) return;
    let offset = 24;
    const bit = () => {
        if (offset >= rbsp.length * 8) throw new Error('Incomplete H.264 SPS');
        const value = (rbsp[offset >> 3] >> (7 - offset % 8)) & 1;
        offset++;
        return value;
    };
    const ue = () => {
        let leading = 0;
        while (!bit()) {
            if (++leading > 24) throw new Error('Invalid H.264 SPS');
        }
        let value = 1;
        while (leading--) value = value * 2 + bit();
        return value - 1;
    };
    try {
        ue(); // sequence parameter set ID
        ue(); // log2_max_frame_num_minus4
        const order = ue();
        if (order === 0) ue();
        // libx264's baseline encoder here uses picture order type 0 or 2.
        else if (order !== 2) return;
        ue(); // reference frames
        bit(); // gaps_in_frame_num_value_allowed_flag
        const codedWidth = (ue() + 1) * 16;
        const mapHeight = (ue() + 1) * 16;
        const frameOnly = bit();
        if (!frameOnly) bit();
        bit(); // direct_8x8_inference_flag
        let width = codedWidth;
        let height = mapHeight * (2 - frameOnly);
        if (bit()) {
            width -= 2 * (ue() + ue());
            height -= 2 * (2 - frameOnly) * (ue() + ue());
        }
        if (width > 0 && height > 0 && width <= 65535 && height <= 65535) return { width, height };
    } catch { /* Wait for a complete SPS on another keyframe. */ }
}

// The FFmpeg encoder inserts an access-unit delimiter before every picture.
export class VideoFrames {
    private pending = Buffer.alloc(0);
    private size?: VideoSize;
    constructor(private emit: (frame: Buffer, key: boolean, size: VideoSize) => void) {}

    private emitUnit(frame: Buffer, key: boolean, sps?: Buffer) {
        if (sps) this.size = baselineSize(sps);
        if (this.size) this.emit(frame, key, this.size);
    }

    push(chunk: Buffer): void {
        this.pending = Buffer.concat([this.pending, chunk]);
        let unit = -1;
        let key = false;
        let spsStart = -1;
        let sps: Buffer | undefined;
        for (let i = 0; i + 4 < this.pending.length; i++) {
            if (this.pending[i] !== 0 || this.pending[i + 1] !== 0) continue;
            const prefix = this.pending[i + 2] === 1 ? 3
                : this.pending[i + 2] === 0 && this.pending[i + 3] === 1 ? 4 : 0;
            if (!prefix) continue;
            if (spsStart >= 0) {
                sps = this.pending.subarray(spsStart, i);
                spsStart = -1;
            }
            const type = this.pending[i + prefix] & 31;
            if (type === 9) {
                if (unit >= 0) this.emitUnit(this.pending.subarray(unit, i), key, sps);
                unit = i;
                key = false;
                sps = undefined;
            } else if (type === 7) {
                spsStart = i + prefix;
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

export function videoPacket(frame: Buffer, key: boolean, { width, height }: VideoSize, now = Date.now()): Buffer {
    const header = Buffer.alloc(9);
    header[0] = key ? 1 : 0;
    header.writeUInt16BE(width, 1);
    header.writeUInt16BE(height, 3);
    header.writeUInt32BE(now >>> 0, 5);
    return Buffer.concat([header, frame]);
}
