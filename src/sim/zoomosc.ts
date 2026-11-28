// A simulated ZoomOSC or ZoomISO app in a meeting, for development and tests. Nothing here talks to Zoom.
//
// Like the real app it listens on its Receiving Port and sends everything to one Transmission address and port,
// which is where the module listens. It answers the reads the module uses (ping, subscribe, list, getSpotOrder,
// getOutputRouting, getEngineState) and acts on the commands (mute, unMute, videoOn/Off, spot, addSpot, unSpot,
// lowerHand, lowerAllHands, clearSpot, allExcept mute, all mute, outputISO), then sends the same events the real
// app would. With `live` on, people talk, raise hands, join and leave on their own.
//
// The names are made up.

import { createSocket, type Socket } from 'node:dgram';
import { decodePacket, encodeMessage, num, type OscMessage, type OutArg } from '../osc/osc.js';

export interface SimPerson {
  id: number;
  name: string;
  role: 1 | 2 | 3;
  video: boolean;
  /** true: microphone live. */
  audio: boolean;
  hand: boolean;
  spot: boolean;
  me?: boolean;
}

export interface SimOutput {
  name: string;
  enabled: boolean;
  mode: string;
  selection: number;
  resolution: string;
}

export interface ZoomSimOptions {
  app?: 'ZoomOSC' | 'ZoomISO';
  version?: string;
  pro?: boolean;
  /** Where the app sends: the module's listen port. */
  target?: { host: string; port: number };
  inMeeting?: boolean;
  people?: Omit<SimPerson, 'id'>[];
  outputs?: SimOutput[];
  /** People act on their own: speaking, hands, joining and leaving. */
  live?: boolean;
  /** Milliseconds before a participant accepts a request to unmute or start their camera. */
  acceptMs?: number;
  /** Starts with this many extra made-up participants (a large meeting). */
  crowd?: number;
}

const FIRST = ['Avery', 'Jordan', 'Riley', 'Morgan', 'Casey', 'Quinn', 'Rowan', 'Sasha', 'Emerson', 'Harper', 'Finley', 'Dakota', 'Reese', 'Skyler', 'Parker', 'Hayden', 'Sage', 'Kendall', 'Tatum', 'Blair'];
const LAST = ['Okafor', 'Lindqvist', 'Moreau', 'Tanaka', 'Novak', 'Haddad', 'Castillo', 'Byrne', 'Iyer', 'Kowalski', 'Mensah', 'Delacroix', 'Varga', 'Nakamura', 'Ferreira', 'Holm', 'Ruiz', 'Achebe', 'Larsen', 'Petrov'];

export const DEFAULT_PEOPLE: Omit<SimPerson, 'id'>[] = [
  { name: 'Production Desk', role: 1, video: false, audio: false, hand: false, spot: false, me: true },
  { name: 'Avery Okafor', role: 2, video: true, audio: true, hand: false, spot: true },
  { name: 'Jordan Lindqvist', role: 3, video: true, audio: false, hand: false, spot: false },
  { name: 'Riley Moreau', role: 3, video: true, audio: false, hand: true, spot: false },
  { name: 'Morgan Tanaka', role: 3, video: false, audio: false, hand: false, spot: false },
  { name: 'Casey Novak', role: 3, video: true, audio: true, hand: false, spot: false },
  { name: 'Quinn Haddad', role: 3, video: true, audio: false, hand: false, spot: false },
  { name: 'Rowan Castillo', role: 2, video: true, audio: false, hand: false, spot: false },
  { name: 'Sasha Byrne', role: 3, video: false, audio: false, hand: true, spot: false },
  { name: 'Emerson Iyer', role: 3, video: true, audio: false, hand: false, spot: false },
  { name: 'Harper Kowalski', role: 3, video: true, audio: false, hand: false, spot: false },
  { name: 'Finley Mensah', role: 3, video: true, audio: false, hand: false, spot: false }
];

export const DEFAULT_OUTPUTS: SimOutput[] = [
  { name: 'Output 1', enabled: true, mode: 'Participant', selection: -1, resolution: '1920x1080', },
  { name: 'Output 2', enabled: true, mode: 'Participant', selection: -1, resolution: '1920x1080' },
  { name: 'Output 3', enabled: true, mode: 'Active Speaker', selection: 0, resolution: '1920x1080' },
  { name: 'Output 4', enabled: false, mode: 'Participant', selection: -1, resolution: '1280x720' }
];

const READS = new Set(['/zoom/ping', '/zoom/subscribe', '/zoom/list', '/zoom/getSpotOrder', '/zoom/getOutputRouting', '/zoom/getEngineState', '/zoom/getGalleryOrder', '/zoom/galleryCount', '/zoom/getAudioLevels', '/zoom/getAudioRouting']);

export class ZoomOscSimulator {
  readonly app: 'ZoomOSC' | 'ZoomISO';
  version: string;
  pro: boolean;
  target: { host: string; port: number };
  inMeeting: boolean;
  subscribeMode = 0;
  people = new Map<number, SimPerson>();
  outputs: SimOutput[];
  /** Every address received, in order. */
  readonly received: string[] = [];
  /** Commands received: anything not a read. */
  readonly writes: { address: string; args: unknown[] }[] = [];
  private socket: Socket | null = null;
  private nextId = 16778240;
  private speaker = -1;
  private liveTimer: NodeJS.Timeout | null = null;
  private readonly acceptMs: number;
  private timers = new Set<NodeJS.Timeout>();

  constructor(o: ZoomSimOptions = {}) {
    this.app = o.app ?? 'ZoomISO';
    this.version = o.version ?? (this.app === 'ZoomISO' ? 'ZISO_3.0.7_MAC' : 'ZOSC_5.0.1_MAC');
    this.pro = o.pro ?? true;
    this.target = o.target ?? { host: '127.0.0.1', port: 1234 };
    this.inMeeting = o.inMeeting ?? true;
    this.acceptMs = o.acceptMs ?? 400;
    for (const p of o.people ?? DEFAULT_PEOPLE) this.add(p);
    for (let i = 0; i < (o.crowd ?? 0); i++) this.add({ name: `${FIRST[i % FIRST.length]} ${LAST[Math.floor(i / FIRST.length) % LAST.length]}${i >= 400 ? ` ${Math.floor(i / 400) + 1}` : ''}`, role: 3, video: i % 3 !== 0, audio: false, hand: false, spot: false });
    this.outputs = (o.outputs ?? (this.app === 'ZoomISO' ? DEFAULT_OUTPUTS : [])).map((x) => ({ ...x }));
    if (this.app === 'ZoomISO') {
      const [a, b] = [...this.people.values()].filter((p) => !p.me);
      if (this.outputs[0] && a && this.outputs[0].selection === -1) this.outputs[0].selection = a.id;
      if (this.outputs[1] && b && this.outputs[1].selection === -1) this.outputs[1].selection = b.id;
    }
    this.speaker = [...this.people.values()].find((p) => p.audio)?.id ?? -1;
    if (o.live) this.liveTimer = setInterval(() => this.lifeTick(), 2500);
  }

  private add(p: Omit<SimPerson, 'id'>): SimPerson {
    const person = { ...p, id: this.nextId };
    this.nextId += 1024 + Math.floor(Math.random() * 64);
    this.people.set(person.id, person);
    return person;
  }

  async listen(port = 9090, host = '127.0.0.1'): Promise<number> {
    const s = createSocket(host.includes(':') ? 'udp6' : 'udp4');
    this.socket = s;
    s.on('message', (buf) => {
      try {
        for (const m of decodePacket(buf)) this.handle(m);
      } catch {
        // not OSC
      }
    });
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject);
      s.bind(port, host, () => resolve());
    });
    return s.address().port;
  }

  async close(): Promise<void> {
    if (this.liveTimer) clearInterval(this.liveTimer);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    const s = this.socket;
    this.socket = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  private out(address: string, args: OutArg[] = []): void {
    const s = this.socket;
    if (!s) return;
    s.send(encodeMessage(address, args), this.target.port, this.target.host);
  }

  private userArgs(p: SimPerson, full: boolean): OutArg[] {
    const base: OutArg[] = [{ type: 'i', value: 0 }, p.name, { type: 'i', value: 0 }, { type: 'i', value: p.id }];
    if (!full) return base;
    const n = this.people.size;
    return [...base, { type: 'i', value: n }, { type: 'i', value: n }, { type: 'i', value: p.role }, { type: 'i', value: 1 }, { type: 'i', value: p.video ? 1 : 0 }, { type: 'i', value: p.audio ? 1 : 0 }, { type: 'i', value: p.hand ? 1 : 0 }];
  }

  private event(p: SimPerson, event: string, extra: OutArg[] = []): void {
    this.out(`/zoomosc/${p.me ? 'me' : 'user'}/${event}`, [...this.userArgs(p, false), ...extra]);
  }

  private handle(m: OscMessage): void {
    this.received.push(m.address);
    if (!READS.has(m.address)) this.writes.push({ address: m.address, args: m.args.map((a) => a.value) });
    const ids = m.args.map(num).filter(Number.isFinite);
    const each = (fn: (p: SimPerson) => void) => ids.forEach((id) => { const p = this.people.get(id); if (p) fn(p); });
    switch (m.address) {
      case '/zoom/ping':
        return this.out('/zoomosc/pong', [num(m.args[0]) || 0, this.version, { type: 'i', value: this.subscribeMode }, { type: 'i', value: 1 }, { type: 'i', value: this.inMeeting ? 1 : 0 }, { type: 'i', value: 0 }, { type: 'i', value: this.people.size }, { type: 'i', value: this.pro ? 1 : 0 }]);
      case '/zoom/subscribe':
        this.subscribeMode = num(m.args[0]) || 0;
        return;
      case '/zoom/list':
        if (!this.inMeeting) return;
        return this.sendList();
      case '/zoom/getSpotOrder':
        if (!this.inMeeting) return;
        return this.out('/zoomosc/spotOrder', [...this.people.values()].filter((p) => p.spot).map((p) => ({ type: 'h' as const, value: p.id })));
      case '/zoom/getEngineState':
        if (this.app !== 'ZoomISO') return;
        return this.out('/zoomosc/engineState', [{ type: 'i', value: 2 }]);
      case '/zoom/getOutputRouting':
        if (this.app !== 'ZoomISO') return;
        this.outputs.forEach((o, i) => this.out('/zoomosc/outputRouting', [{ type: 'i', value: this.outputs.length }, { type: 'i', value: i + 1 }, { type: 'i', value: o.enabled ? 1 : 0 }, o.name, o.mode, { type: 'i', value: o.selection }, o.resolution, 'Embedded audio off', o.enabled ? 'Running' : 'Stopped']));
        return;
      case '/zoom/zoomID/mute':
        return each((p) => this.setAudio(p, false));
      case '/zoom/zoomID/unMute':
        return each((p) => this.later(this.acceptMs, () => this.setAudio(p, true)));
      case '/zoom/zoomID/videoOn':
        return each((p) => this.later(this.acceptMs, () => this.setVideo(p, true)));
      case '/zoom/zoomID/videoOff':
        return each((p) => this.setVideo(p, false));
      case '/zoom/zoomID/spot':
        for (const p of this.people.values()) if (p.spot && !ids.includes(p.id)) this.setSpot(p, false);
        return each((p) => this.setSpot(p, true));
      case '/zoom/zoomID/addSpot':
        if (!this.pro) return;
        return each((p) => this.setSpot(p, true));
      case '/zoom/zoomID/unSpot':
        return each((p) => this.setSpot(p, false));
      case '/zoom/clearSpot':
        for (const p of this.people.values()) if (p.spot) this.setSpot(p, false);
        return;
      case '/zoom/zoomID/lowerHand':
        return each((p) => this.setHand(p, false));
      case '/zoom/lowerAllHands':
        for (const p of this.people.values()) if (p.hand) this.setHand(p, false);
        return;
      case '/zoom/allExcept/zoomID/mute':
        for (const p of this.people.values()) if (!ids.includes(p.id) && p.audio) this.setAudio(p, false);
        return;
      case '/zoom/all/mute':
        for (const p of this.people.values()) if (!p.me && p.role !== 1 && p.audio) this.setAudio(p, false);
        return;
      case '/zoom/zoomID/outputISO': {
        const [id, n] = ids;
        const o = this.outputs[(n ?? 0) - 1];
        if (this.app !== 'ZoomISO' || !o || !this.people.has(id!)) return;
        o.mode = 'Participant';
        o.selection = id!;
        return;
      }
    }
  }

  setAudio(p: SimPerson, on: boolean): void {
    if (p.audio === on) return;
    p.audio = on;
    this.event(p, on ? 'unMute' : 'mute');
    if (!on && this.speaker === p.id) this.speaker = -1;
  }

  setVideo(p: SimPerson, on: boolean): void {
    if (p.video === on) return;
    p.video = on;
    this.event(p, on ? 'videoOn' : 'videoOff');
  }

  setSpot(p: SimPerson, on: boolean): void {
    if (p.spot === on) return;
    p.spot = on;
    this.event(p, on ? 'spotlightOn' : 'spotlightOff');
  }

  setHand(p: SimPerson, up: boolean): void {
    if (p.hand === up) return;
    p.hand = up;
    this.event(p, up ? 'handRaised' : 'handLowered');
  }

  speak(p: SimPerson): void {
    this.speaker = p.id;
    this.event(p, 'activeSpeaker');
  }

  join(name: string, o: Partial<SimPerson> = {}): SimPerson {
    const p = this.add({ name, role: 3, video: true, audio: false, hand: false, spot: false, ...o });
    if (this.inMeeting) this.out('/zoomosc/user/online', this.userArgs(p, true));
    return p;
  }

  leave(p: SimPerson): void {
    this.people.delete(p.id);
    if (this.inMeeting) this.event(p, 'offline');
  }

  rename(p: SimPerson, name: string): void {
    p.name = name;
    this.event(p, 'userNameChanged');
  }

  /** The app leaves or the host ends the meeting. */
  endMeeting(): void {
    this.inMeeting = false;
    this.out('/zoomosc/meetingStatusChanged', [{ type: 'i', value: 7 }]);
  }

  /** The app joins a meeting: it sends its status and then everyone in it. */
  joinMeeting(): void {
    this.inMeeting = true;
    this.out('/zoomosc/meetingStatusChanged', [{ type: 'i', value: 1 }]);
    this.out('/zoomosc/meetingStatusChanged', [{ type: 'i', value: 3 }]);
    this.sendList();
  }

  /** Everyone, a hundred at a time, as a busy app on a network would. */
  private sendList(): void {
    this.out('/zoomosc/listCleared');
    const all = [...this.people.values()];
    const batch = (from: number) => {
      for (const p of all.slice(from, from + 100)) if (this.people.has(p.id)) this.out(`/zoomosc/${p.me ? 'me' : 'user'}/list`, this.userArgs(p, true));
      if (from + 100 < all.length) this.later(5, () => batch(from + 100));
    };
    batch(0);
  }

  byName(name: string): SimPerson | undefined {
    return [...this.people.values()].find((p) => p.name === name);
  }

  private lifeTick(): void {
    if (!this.inMeeting) return;
    const others = [...this.people.values()].filter((p) => !p.me);
    const pick = () => others[Math.floor(Math.random() * others.length)];
    const live = others.filter((p) => p.audio);
    if (live.length && Math.random() < 0.7) this.speak(live[Math.floor(Math.random() * live.length)]!);
    const r = Math.random();
    if (r < 0.15) {
      const p = pick();
      if (p) this.setHand(p, !p.hand);
    } else if (r < 0.22 && others.length < 30) {
      this.join(`${FIRST[Math.floor(Math.random() * FIRST.length)]} ${LAST[Math.floor(Math.random() * LAST.length)]}`, { video: Math.random() < 0.7 });
    } else if (r < 0.27 && others.length > 6) {
      const p = pick();
      if (p && !p.spot && p.role === 3) this.leave(p);
    } else if (r < 0.35) {
      const p = pick();
      if (p) this.setVideo(p, !p.video);
    }
  }
}
