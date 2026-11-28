import { createSocket } from 'node:dgram';
import mdns from 'multicast-dns';

export const VERSION = '0.3.0';
export const SERVICE = '_kiosk-satellite._tcp.local';

export function localAddress(target: string, port: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = createSocket('udp4');
        const fail = (error: Error) => {
            socket.close();
            reject(error);
        };
        socket.once('error', fail);
        // A UDP connect selects the source interface without sending a packet.
        socket.connect(port, target, () => {
            const { address } = socket.address();
            socket.close();
            resolve(address);
        });
    });
}

export class DoorDiscovery {
    private readonly socket = mdns({ loopback: false });
    private readonly doors = new Map<string, { id: string; name: string; address: string; port: number }>();
    private readonly interval: NodeJS.Timeout;
    private lastReply = 0;
    private stopped = false;

    constructor(private warn: (error: Error) => void) {
        this.socket.on('error', warn);
        this.socket.on('warning', warn);
        this.socket.on('query', query => {
            const now = Date.now();
            if (now - this.lastReply < 1000 ||
                !query.questions.some(question => question.name.toLowerCase() === SERVICE)) return;
            this.lastReply = now;
            this.announceAll();
        });
        this.interval = setInterval(() => this.announceAll(), 30000).unref();
    }

    publish(id: string, name: string, address: string, port: number) {
        if (this.stopped) return;
        const door = { id, name, address, port };
        this.doors.set(id, door);
        this.announce(door, 120);
    }

    private announceAll() {
        if (!this.stopped) {
            for (const door of this.doors.values()) this.announce(door, 120);
        }
    }

    private announce({ id, name, address, port }: { id: string; name: string; address: string; port: number },
        ttl: number, done?: () => void) {
        const host = `front-door-${id}.local`;
        const instance = `ks-${id}.${SERVICE}`;
        const record = { ttl, flush: true };
        this.socket.respond([
            { name: SERVICE, type: 'PTR', ttl, data: instance },
            { name: instance, type: 'SRV', ...record, data: { target: host, port, priority: 0, weight: 0 } },
            { name: instance, type: 'TXT', ...record, data: [
                Buffer.from('id=' + id), Buffer.from('name=' + name).subarray(0, 255),
                Buffer.from('version=' + VERSION), Buffer.from('port=' + port),
            ] },
            { name: host, type: 'A', ...record, data: address },
        ], error => {
            if (error && !this.stopped) this.warn(error);
            done?.();
        });
    }

    close() {
        this.stopped = true;
        clearInterval(this.interval);
        const doors = [...this.doors.values()];
        this.doors.clear();
        if (!doors.length) { this.socket.destroy(); return; }
        let pending = doors.length;
        for (const door of doors) this.announce(door, 0, () => {
            if (!--pending) this.socket.destroy();
        });
    }
}
