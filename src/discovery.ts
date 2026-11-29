import { createSocket } from 'node:dgram';
import mdns from 'multicast-dns';

export const VERSION = '0.3.1';
export const SERVICE = '_kiosk-satellite._tcp.local';

type DiscoveryRoute = { local: string; kiosk: string };

export function discoveryRoute(target: string, port: number): Promise<DiscoveryRoute> {
    return new Promise((resolve, reject) => {
        const socket = createSocket('udp4');
        const fail = (error: Error) => {
            socket.close();
            reject(error);
        };
        socket.once('error', fail);
        // A UDP connect selects the source interface without sending a packet.
        socket.connect(port, target, () => {
            const local = socket.address().address;
            const kiosk = socket.remoteAddress().address;
            socket.close();
            resolve({ local, kiosk });
        });
    });
}

type Advertisement = { id: string; name: string; port: number; kiosks: Set<string> };
type DiscoveryInterface = {
    socket: ReturnType<typeof mdns>;
    doors: Map<string, Advertisement>;
};

export class DoorDiscovery {
    private readonly interfaces = new Map<string, DiscoveryInterface>();
    private readonly interval: NodeJS.Timeout;
    private stopped = false;

    constructor(private warn: (error: Error) => void) {
        this.interval = setInterval(() => {
            for (const [address, entry] of this.interfaces) {
                for (const door of entry.doors.values()) this.announce(address, entry, door, 120);
            }
        }, 30000).unref();
    }

    private openInterface(address: string): DiscoveryInterface {
        // Bind the listener to all addresses for multicast reception and pin
        // outgoing multicast to the interface selected by the kiosk route.
        const socket = mdns({ bind: '0.0.0.0', interface: address });
        const entry: DiscoveryInterface = { socket, doors: new Map() };
        this.interfaces.set(address, entry);
        socket.on('error', this.warn);
        socket.on('warning', this.warn);
        let lastReply = 0;
        socket.on('query', query => {
            const now = Date.now();
            if (this.stopped || now - lastReply < 1000 ||
                !query.questions.some(question => question.name.toLowerCase() === SERVICE)) return;
            lastReply = now;
            for (const door of entry.doors.values()) this.announce(address, entry, door, 120);
        });
        return entry;
    }

    publish(id: string, name: string, port: number, routes: DiscoveryRoute[]) {
        if (this.stopped) return;
        const byInterface = new Map<string, Set<string>>();
        for (const { local, kiosk } of routes) {
            let kiosks = byInterface.get(local);
            if (!kiosks) byInterface.set(local, kiosks = new Set());
            kiosks.add(kiosk);
        }
        for (const [address, kiosks] of byInterface) {
            const entry = this.interfaces.get(address) ?? this.openInterface(address);
            const door = { id, name, port, kiosks };
            entry.doors.set(id, door);
            this.announce(address, entry, door, 120);
        }
    }

    private announce(address: string, entry: DiscoveryInterface, { id, name, port, kiosks }: Advertisement,
        ttl: number, done?: () => void) {
        const host = `front-door-${id}.local`;
        const instance = `ks-${id}.${SERVICE}`;
        const record = { ttl, flush: true };
        const answers: Parameters<DiscoveryInterface['socket']['respond']>[0] = [
            { name: SERVICE, type: 'PTR', ttl, data: instance },
            { name: instance, type: 'SRV', ...record, data: { target: host, port, priority: 0, weight: 0 } },
            { name: instance, type: 'TXT', ...record, data: [
                Buffer.from('id=' + id), Buffer.from('name=' + name).subarray(0, 255),
                Buffer.from('version=' + VERSION), Buffer.from('port=' + port),
            ] },
            { name: host, type: 'A', ...record, data: address },
        ];
        let pending = kiosks.size + 1;
        const complete = (error: Error | null) => {
            if (error && !this.stopped) this.warn(error);
            if (!--pending) done?.();
        };
        entry.socket.respond(answers, complete);
        // Also deliver directly to configured panels when multicast is
        // filtered. This is the same mDNS record set, sent to UDP 5353.
        for (const kiosk of kiosks) entry.socket.respond(answers, { address: kiosk, port: 5353 }, complete);
    }

    close() {
        if (this.stopped) return;
        this.stopped = true;
        clearInterval(this.interval);
        for (const [address, entry] of this.interfaces) {
            let pending = entry.doors.size;
            for (const door of entry.doors.values()) this.announce(address, entry, door, 0, () => {
                if (!--pending) entry.socket.destroy();
            });
        }
        this.interfaces.clear();
    }
}
