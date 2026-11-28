// What the module knows about the meeting, built only from what ZoomOSC or ZoomISO sends. Pure: no sockets and no
// timers, so the client and the tests feed it messages and read it back. Everything here is memory only and goes
// when the module stops; Zoom IDs change every time someone joins, so nothing here could be saved anyway.
//
// Messages, from the Companion module's handlers and the ZoomOSC docs (all start /zoomosc/):
//   pong                          {any} {s version} {i subscribeMode} {i galTrackMode} {i callStatus} {i targets}
//                                 {i users} {i isPro}
//   meetingStatusChanged [status] Zoom SDK meeting status; 0 idle and 7 ended clear the meeting
//   listCleared                   the participant list is about to be sent again
//   user|me/<event>               {i targetIndex} {s name} {i galleryIndex} {i zoomID} ... ; list and online carry
//                                 {i targetCount} {i listCount} {i role} {i online} {i video} {i audio} {i hand}
//   spotOrder [ids...]            everyone spotlighted
//   engineState [n]               ZoomISO: -1 none, 0 disabled, 1 standby, 2 enabled
//   outputRouting                 ZoomISO, one per output: {count} {number} {enabled} {name} {mode} {selection}
//                                 {resolution} {embedded audio} {status}

import { num, str, type OscMessage } from '../osc/osc.js';
import { MEETING_STATUS, type App, type Engine, type IsoOutput, type MeetingView, type Participant, type Role } from '../shared.js';

/** Statuses that mean the app is in the meeting. A join sends Connecting, Audio Ready, then In Meeting, but
 *  sometimes stops at Audio Ready. */
const IN_MEETING = new Set([3, 8, 14, 15, 16, 17]);
const ENDED = new Set([0, 6, 7]);

export const MAX_PARTICIPANTS = 2000;

const roleOf = (n: number): Role => (n === 1 ? 'host' : n === 2 ? 'cohost' : 'participant');

/** What the client should ask for after a message, so a joined meeting is read in full. Reads only. */
export interface Follow {
  list?: boolean;
  spotOrder?: boolean;
  subscribe?: boolean;
  iso?: boolean;
}

export class Meeting {
  app: App = '';
  version = '';
  pro: boolean | null = null;
  status = -1;
  inMeeting = false;
  subscribeMode: number | null = null;
  galleryTracking: number | null = null;
  speaker = -1;
  engine: Engine = 'unknown';
  lastHeard = 0;
  heardFrom = '';
  /** How many people the app's last ping answer said are in the meeting. */
  reportedUsers = 0;
  /** Pongs since the client last lost the app: the first one asks for the participant list. */
  pongs = 0;
  readonly people = new Map<number, Participant>();
  outputs: IsoOutput[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  /** The app went quiet: forget the meeting, but keep what kind of app it was. */
  lost(): void {
    this.pongs = 0;
    this.clear();
    this.status = -1;
    this.inMeeting = false;
  }

  private clear(): void {
    this.people.clear();
    this.outputs = [];
    this.speaker = -1;
  }

  /** Applies one message. Returns whether anything changed and what to read next. */
  apply(m: OscMessage, from = ''): { changed: boolean; follow: Follow } {
    const parts = m.address.split('/');
    if (parts[1] !== 'zoomosc') return { changed: false, follow: {} };
    this.lastHeard = this.now();
    if (from) this.heardFrom = from;
    const follow: Follow = {};
    let changed = true;
    const a = m.args;
    switch (parts[2]) {
      case 'pong': {
        const version = str(a[1]);
        const call = num(a[4]);
        this.version = version;
        this.app = version.startsWith('ZISO') ? 'ZoomISO' : version.startsWith('ZOSC') ? 'ZoomOSC' : this.app;
        this.subscribeMode = Number.isFinite(num(a[2])) ? num(a[2]) : null;
        this.galleryTracking = Number.isFinite(num(a[3])) ? num(a[3]) : null;
        this.pro = a[7] ? num(a[7]) === 1 : this.pro;
        this.reportedUsers = Number.isFinite(num(a[6])) ? num(a[6]) : 0;
        const wasIn = this.inMeeting;
        if (call === 1) {
          this.inMeeting = true;
          if (this.status < 0 || ENDED.has(this.status)) this.status = 3;
        } else if (call === 0) {
          if (this.inMeeting) this.clear();
          this.inMeeting = false;
          if (this.status < 0 || IN_MEETING.has(this.status)) this.status = 0;
        }
        this.pongs++;
        if (this.subscribeMode !== 2) follow.subscribe = true;
        // The app sends everyone when it joins, not again when asked to subscribe, so a module that starts while
        // the app is already in a meeting asks for the list once.
        if (this.inMeeting && (this.pongs === 1 || !wasIn)) {
          follow.list = true;
          follow.spotOrder = true;
        }
        if (this.inMeeting && this.app === 'ZoomISO') follow.iso = true;
        break;
      }
      case 'meetingStatusChanged':
      case 'meetingStatus': {
        const s = num(a[0]);
        if (!Number.isFinite(s)) return { changed: false, follow };
        this.status = s;
        if (ENDED.has(s)) {
          this.inMeeting = false;
          this.clear();
        } else if (IN_MEETING.has(s)) {
          if (!this.inMeeting) follow.spotOrder = true;
          this.inMeeting = true;
          if (this.app === 'ZoomISO') follow.iso = true;
        }
        break;
      }
      case 'listCleared':
        this.people.clear();
        this.speaker = -1;
        break;
      case 'me':
      case 'user':
        changed = this.user(parts[2] === 'me', parts[3] ?? '', m);
        break;
      case 'spotOrder': {
        const ids = new Set(a.map(num).filter(Number.isFinite));
        for (const p of this.people.values()) p.spotlight = ids.has(p.id);
        break;
      }
      case 'engineState': {
        const e = num(a[0]);
        this.engine = e === -1 ? 'none' : e === 0 ? 'disabled' : e === 1 ? 'standby' : e === 2 ? 'enabled' : 'unknown';
        break;
      }
      case 'outputRouting':
        changed = this.routing(m);
        break;
      default:
        changed = false;
    }
    return { changed, follow };
  }

  private user(me: boolean, event: string, m: OscMessage): boolean {
    const a = m.args;
    const id = Math.trunc(num(a[3]));
    // When a meeting ends the app lists former participants with Zoom ID -1, named USER OFFLINE: not people.
    if (!Number.isInteger(id) || id < 0) return false;
    const name = str(a[1]).slice(0, 200);
    let p = this.people.get(id);
    if (event === 'offline') {
      if (!p) return false;
      this.people.delete(id);
      if (this.speaker === id) this.speaker = -1;
      return true;
    }
    if (!p) {
      if (this.people.size >= MAX_PARTICIPANTS) return false;
      p = { id, name, role: 'participant', mic: 'unknown', camera: null, hand: false, spotlight: false, me, joined: this.now(), handSince: null };
      this.people.set(id, p);
    }
    if (me) p.me = true;
    if (name && event !== 'userNameChanged' && !p.name) p.name = name;
    switch (event) {
      case 'list':
      case 'online':
        if (name) p.name = name;
        if (a.length >= 11) {
          p.role = roleOf(num(a[6]));
          p.camera = num(a[8]) === 1;
          p.mic = num(a[9]) === 0 ? 'muted' : 'live';
          this.setHand(p, num(a[10]) === 1);
        }
        break;
      case 'videoOn':
        p.camera = true;
        break;
      case 'videoOff':
        p.camera = false;
        break;
      case 'mute':
        p.mic = 'muted';
        break;
      case 'unMute':
        p.mic = 'live';
        break;
      case 'handRaised':
        this.setHand(p, true);
        break;
      case 'handLowered':
        this.setHand(p, false);
        break;
      case 'spotlightOn':
        p.spotlight = true;
        break;
      case 'spotlightOff':
        p.spotlight = false;
        break;
      case 'activeSpeaker':
        if (this.speaker === id) return false;
        this.speaker = id;
        break;
      case 'roleChanged': {
        const r = num(a[4]);
        if (Number.isFinite(r)) p.role = roleOf(r);
        break;
      }
      case 'userNameChanged':
        if (name) p.name = name;
        break;
      default:
        // chat, questions, audio status, share status: not shown by this module
        return false;
    }
    return true;
  }

  private setHand(p: Participant, up: boolean): void {
    if (up && !p.hand) p.handSince = this.now();
    if (!up) p.handSince = null;
    p.hand = up;
  }

  private routing(m: OscMessage): boolean {
    const a = m.args;
    const count = Math.trunc(num(a[0]));
    const n = Math.trunc(num(a[1]));
    if (!Number.isInteger(n) || n < 0 || n > 512) return false;
    const o: IsoOutput = {
      number: n,
      name: str(a[3]).slice(0, 80) || `Output ${n}`,
      enabled: num(a[2]) === 1 || str(a[2]).toLowerCase() === 'true',
      mode: str(a[4]),
      selection: Math.trunc(num(a[5])),
      resolution: str(a[6]),
      status: str(a[8]),
      who: null
    };
    const list = this.outputs.filter((x) => x.number !== n);
    list.push(o);
    list.sort((x, y) => x.number - y.number);
    this.outputs = Number.isInteger(count) && count >= 0 ? list.filter((x) => x.number <= count || count === 0) : list;
    return true;
  }

  /** Who an output shows now, where its mode says so. */
  private who(o: IsoOutput): IsoOutput['who'] {
    const mode = o.mode.toLowerCase();
    const pick = (id: number) => {
      const p = this.people.get(id);
      return p ? { id, name: p.name } : null;
    };
    if (mode === 'participant') return pick(o.selection);
    if (mode === 'active speaker') return this.speaker >= 0 ? pick(this.speaker) : null;
    if (mode === 'spotlight') {
      const spot = [...this.people.values()].filter((p) => p.spotlight);
      const p = spot[o.selection - 1] ?? spot[o.selection];
      return p ? { id: p.id, name: p.name } : null;
    }
    return null;
  }

  view(connected: boolean, error: string): MeetingView {
    return {
      connected,
      app: this.app,
      version: this.version,
      pro: this.pro,
      inMeeting: this.inMeeting,
      status: this.status,
      statusText: !connected ? 'Not answering' : MEETING_STATUS[this.status] ?? (this.inMeeting ? 'In the meeting' : 'Not in a meeting'),
      participants: [...this.people.values()].map((p) => ({ ...p })),
      speaker: this.speaker,
      outputs: this.outputs.map((o) => ({ ...o, who: this.who(o) })),
      engine: this.engine,
      galleryTracking: this.galleryTracking,
      lastHeard: this.lastHeard,
      heardFrom: this.heardFrom,
      error
    };
  }
}
