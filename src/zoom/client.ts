// The connection to ZoomOSC or ZoomISO: OSC over UDP in both directions. The app sends everything to one address
// and port, set in its own settings (Transmission IP and Port), so the module listens on a fixed local port and
// sends its own messages from that same port to the app's Receiving Port. Only one program can hear the app at a
// time: if Companion listens to it too, one of them has to pass the messages on.
//
// Reads only, on start and on every reconnect: ping (until it answers, then every few seconds to notice it
// going away), subscribe when the app isn't sending everything yet, list and getSpotOrder once a meeting is
// running, and with ZoomISO getOutputRouting and getEngineState every couple of seconds (ZoomISO doesn't push
// them). Commands go through control() only.

import { createSocket, type Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { decodePacket, encodeMessage, type OutArg } from '../osc/osc.js';
import type { ControlRequest, MeetingView } from '../shared.js';
import { commandFor } from './control.js';
import { Meeting, type Follow } from './meeting.js';

export const DEFAULT_SEND_PORT = 9090;
export const DEFAULT_LISTEN_PORT = 1234;

export interface ClientOptions {
  host: string;
  sendPort: number;
  listenPort: number;
  /** Ping while waiting for the first answer. */
  searchMs?: number;
  /** Ping once connected, to notice the app going away. */
  pingMs?: number;
  /** Nothing heard for this long: not answering. */
  lostMs?: number;
  /** ZoomISO output routing and engine state. */
  isoMs?: number;
}

export declare interface ZoomClient {
  on(event: 'change', fn: () => void): this;
  on(event: 'sent', fn: (address: string, kind: 'read' | 'command') => void): this;
  on(event: 'connection', fn: (connected: boolean) => void): this;
}

export class ZoomClient extends EventEmitter {
  readonly meeting = new Meeting();
  private socket: Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private isoTimer: NodeJS.Timeout | null = null;
  private listTimer: NodeJS.Timeout | null = null;
  private connected = false;
  private error = '';
  private stopped = false;
  private readonly o: Required<ClientOptions>;

  constructor(opts: ClientOptions) {
    super();
    this.o = { searchMs: 2000, pingMs: 5000, lostMs: 16000, isoMs: 2000, ...opts };
  }

  get isConnected(): boolean {
    return this.connected;
  }

  view(): MeetingView {
    return this.meeting.view(this.connected, this.error);
  }

  start(): void {
    this.stopped = false;
    const s = createSocket({ type: this.o.host.includes(':') ? 'udp6' : 'udp4', reuseAddr: false });
    this.socket = s;
    s.on('message', (buf, rinfo) => this.receive(buf, rinfo.address));
    s.on('error', (e: NodeJS.ErrnoException) => {
      if (this.socket !== s) return;
      this.error =
        e.code === 'EADDRINUSE'
          ? `Port ${this.o.listenPort} is already in use on this unit. Pick another listen port in Setup, and set the same port as the Transmission Port in ZoomOSC.`
          : e.code === 'EACCES'
            ? `This unit can't listen on port ${this.o.listenPort}. Pick a port above 1023.`
            : `Can't listen for ZoomOSC: ${e.message}`;
      this.emit('change');
      this.closeSocket();
      // Try again later: the port may come free (another module stopping).
      if (!this.stopped) this.timer = setTimeout(() => this.start(), 10_000);
    });
    s.bind(this.o.listenPort, () => {
      if (this.socket !== s) return;
      // A big meeting's list arrives as hundreds of packets at once; the default buffer drops some.
      try {
        s.setRecvBufferSize(4 * 1024 * 1024);
      } catch {
        // the system keeps its own limit
      }
      this.error = '';
      this.emit('change');
      this.ping();
    });
  }

  stop(): void {
    this.stopped = true;
    this.closeSocket();
    this.setConnected(false);
  }

  private closeSocket(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.isoTimer) clearTimeout(this.isoTimer);
    if (this.listTimer) clearTimeout(this.listTimer);
    this.timer = this.isoTimer = this.listTimer = null;
    const s = this.socket;
    this.socket = null;
    try {
      s?.close();
    } catch {
      // already closed
    }
  }

  /** Reads again now: a ping, and the list and outputs once it answers. */
  refresh(): void {
    if (!this.socket) return;
    if (this.timer) clearTimeout(this.timer);
    this.meeting.pongs = 0;
    this.ping();
  }

  private ping(): void {
    if (!this.socket) return;
    if (this.connected && Date.now() - this.meeting.lastHeard > this.o.lostMs) {
      this.meeting.lost();
      this.setConnected(false);
      this.emit('change');
    }
    this.read('/zoom/ping');
    this.timer = setTimeout(() => this.ping(), this.connected ? this.o.pingMs : this.o.searchMs);
  }

  private setConnected(on: boolean): void {
    if (this.connected === on) return;
    this.connected = on;
    if (!on && this.isoTimer) {
      clearTimeout(this.isoTimer);
      this.isoTimer = null;
    }
    this.emit('connection', on);
  }

  private receive(buf: Buffer, from: string): void {
    let messages;
    try {
      messages = decodePacket(buf);
    } catch {
      return; // not OSC, or not complete: ignore it
    }
    let changed = false;
    const follow: Follow = {};
    for (const m of messages) {
      const r = this.meeting.apply(m, from);
      changed ||= r.changed;
      Object.assign(follow, Object.fromEntries(Object.entries(r.follow).filter(([, v]) => v)));
    }
    if (this.meeting.lastHeard && !this.connected && messages.some((m) => m.address.startsWith('/zoomosc/'))) this.setConnected(true);
    if (follow.subscribe) this.read('/zoom/subscribe', [{ type: 'i', value: 2 }]);
    if (follow.list) this.askList(2);
    if (follow.spotOrder) this.read('/zoom/getSpotOrder');
    if (follow.iso) this.startIso();
    if (changed) this.emit('change');
  }

  /** Asks for everyone, and asks again (up to `tries` more times) if fewer arrive than the app said are there:
   *  UDP drops packets when a large list comes at once. */
  private askList(tries: number): void {
    if (this.listTimer) clearTimeout(this.listTimer);
    this.read('/zoom/list');
    this.listTimer = setTimeout(() => {
      this.listTimer = null;
      const m = this.meeting;
      if (tries > 0 && this.socket && this.connected && m.inMeeting && m.people.size < m.reportedUsers) this.askList(tries - 1);
    }, 3000);
  }

  private startIso(): void {
    if (this.isoTimer || !this.socket) return;
    const tick = () => {
      this.isoTimer = null;
      if (!this.socket || !this.connected || !this.meeting.inMeeting || this.meeting.app !== 'ZoomISO') return;
      this.readIso();
      this.isoTimer = setTimeout(tick, this.o.isoMs);
    };
    tick();
  }

  private readIso(): void {
    this.read('/zoom/getEngineState');
    this.read('/zoom/getOutputRouting');
  }

  private read(address: string, args: OutArg[] = []): void {
    this.send(address, args, 'read');
  }

  private send(address: string, args: OutArg[], kind: 'read' | 'command'): void {
    const s = this.socket;
    if (!s) return;
    const buf = encodeMessage(address, args);
    s.send(buf, this.o.sendPort, this.o.host, (e) => {
      if (e && this.socket === s && !this.error) {
        this.error = `Can't send to ${this.o.host}: ${e.message}`;
        this.emit('change');
      }
    });
    this.emit('sent', address, kind);
  }

  /** Sends an operator's command. The caller has checked Allow controls and any confirmation. Throws a
   *  ControlError when the meeting can't take it. */
  control(req: ControlRequest): void {
    if (!this.socket || !this.connected) throw new Error('ZoomOSC is not answering.');
    const c = commandFor(this.meeting, req);
    this.send(c.address, c.args, 'command');
    // ZoomISO doesn't report routing changes: read them back straight away.
    if (req.action === 'output') setTimeout(() => this.socket && this.readIso(), 150);
  }
}
