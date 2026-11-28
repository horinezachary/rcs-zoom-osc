// ZoomOSC: watches a Zoom meeting through ZoomOSC or ZoomISO (Zoom's apps that open a meeting to OSC) and steers
// it from the panel, the keys and the web view: every participant with microphone, camera, raised hand, spotlight
// and the active speaker; with ZoomISO, who is on each ISO output.
//
// Zoom is the source of truth. Everything read is kept only in memory and goes when the module stops; Zoom IDs
// change every time someone joins, so nothing about a participant could be saved anyway. State holds the key
// filter and page and the output key 15 sends to next. Config holds the app's address and ports, the favourite
// names and the Allow controls switch. Starting, restoring a save, resuming after a power cut and reconnecting
// only read (ping, subscribe, list, spot order, ISO routing). Commands go out only on an operator's action and
// only with Allow controls on (off by default). Mute all arms on the first press and acts on a second press
// within 3 seconds; the participant keys act on one press, as in the module plan. Web pages ask with a dialog
// before mute all, lower all hands and clear spotlights.
//
// Participant names are personal data: they show on the panel and in the web view but stay out of the logs,
// config and state. Favourites are names the operator typed or starred, so they are in config (and saves).
// The app takes no login, so there are no secrets.
//
// Stream Deck (5 × 3):
//   keys 1-10  participants in the key filter (favourites, raised hands or everyone); press to select. Key 10
//              pages when there are more than 10
//   key 11     microphone of the selected participant: mute, or ask to unmute
//   key 12     camera of the selected participant: stop, or ask to start
//   key 13     spotlight the selected participant on / off
//   key 14     MUTE ALL except hosts and co-hosts (arms: press again within 3 s)
//   key 15     ZoomISO: put the selected participant on output N, then move on to the next output
//
// On a larger deck (controller 0.21.0+) every row but the last holds participants. The last row starts with the
// microphone, camera and spotlight keys, then lower hand and the key filter where there is room, and ends with
// MUTE ALL and the output key.

import { networkInterfaces } from 'node:os';
import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import { ControlError, describe, requestOf } from './zoom/control.js';
import { DEFAULT_LISTEN_PORT, DEFAULT_SEND_PORT, ZoomClient } from './zoom/client.js';
import type { ControlRequest, MeetingView, Participant } from './shared.js';

export type Filter = 'all' | 'favourites' | 'hands';
const FILTERS: Filter[] = ['favourites', 'hands', 'all'];

export interface State {
  /** Which participants the keys show. */
  filter: Filter;
  /** The keys' page in that list. */
  page: number;
  /** The ZoomISO output the output key sends to next. */
  output: number;
}

export interface Config {
  /** The computer running ZoomOSC or ZoomISO. */
  host: string;
  /** The app's Receiving Port. */
  sendPort: number;
  /** The port this unit listens on: the app's Transmission Port. */
  listenPort: number;
  /** Participant names for keys 1-10, in order. */
  favourites: string[];
  /** Lets the operator send commands. Off: the module only reads. */
  allowControls: boolean;
}

type C = Ctx<State, Config>;
export type View = 'participants' | 'outputs' | 'meeting' | 'setup';
const VIEWS: View[] = ['participants', 'outputs', 'meeting', 'setup'];

export const MAX_FAVOURITES = 32;
export const CONFIRM_MS = 3000;
/** Participants sent to the UIs in one snapshot, under the 64 KB message limit. */
export const SNAPSHOT_PEOPLE = 700;

const ACCENT = '#4C8DFF';
const ON_ACCENT = '#06122A';
const RED = '#7A2620';
const LIVE = '#1E5A32';
const HAND = '#6A4A0E';
const SPEAK = '#173A6E';
const ARMED = '#3A2A0E';

export interface Grid {
  columns: number;
  rows: number;
}

/** The deck as the controller describes it. Older controllers send no size: 5 × 3. */
export function grid(ctx: { host: { deck: { columns?: number; rows?: number } } }): Grid {
  return { columns: ctx.host.deck.columns ?? 5, rows: ctx.host.deck.rows ?? 3 };
}

export interface Layout {
  keys: number;
  /** Participant keys; the last pages when there are more than fit. */
  people: number[];
  mic: number;
  camera: number;
  spotlight: number;
  /** Lower the selected participant's hand, on decks 6 or more keys wide. */
  hand: number | null;
  /** Cycle the key filter, on decks 7 or more keys wide. */
  filter: number | null;
  muteAll: number;
  output: number;
}

/** Where everything goes on a deck of this size. On 5 × 3: people 0-9, then 10-14. */
export function layout(g: Grid): Layout {
  const C = g.columns;
  const keys = C * g.rows;
  const bottom = keys - C;
  return {
    keys,
    people: Array.from({ length: bottom }, (_, i) => i),
    mic: bottom,
    camera: bottom + 1,
    spotlight: bottom + 2,
    hand: C >= 6 ? bottom + 3 : null,
    filter: C >= 7 ? bottom + 4 : null,
    muteAll: keys - 2,
    output: keys - 1
  };
}

interface Armed {
  key: number;
  req: ControlRequest;
  timer: NodeJS.Timeout;
}

interface Runtime {
  client: ZoomClient;
  view: View;
  /** Zoom ID of the participant the keys and the panel act on, -1 for none. Memory only. */
  selected: number;
  armed: Armed | null;
  drawTimer: NodeJS.Timeout | null;
  /** Commands sent, for the Meeting view: time and what, without names. */
  sent: { time: number; what: string; who: string }[];
}
let rt: Runtime | null = null;

let configChain: Promise<unknown> = Promise.resolve();
/** Config edits run one after another, so two quick changes from a UI never overwrite each other. */
function serial(fn: () => Promise<void>): Promise<void> {
  const next = configChain.then(fn, fn);
  configChain = next.catch(() => {});
  return next;
}

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:]+\]?$/;
export const validAddress = (a: unknown): a is string => typeof a === 'string' && a !== '' && ADDRESS_RE.test(a);
const validPort = (p: unknown, min = 1): p is number => Number.isInteger(p) && (p as number) >= min && (p as number) <= 65535;
const cleanName = (n: unknown): string => (typeof n === 'string' ? n.replace(/\s+/g, ' ').trim().slice(0, 80) : '');
const nameKey = (n: string) => n.replace(/\s+/g, ' ').trim().toLocaleLowerCase();

export function cfg(ctx: C): Config {
  const c = (ctx.config ?? {}) as Partial<Config>;
  const favs: string[] = [];
  for (const f of Array.isArray(c.favourites) ? c.favourites : []) {
    const n = cleanName(f);
    if (n && !favs.some((x) => nameKey(x) === nameKey(n))) favs.push(n);
  }
  return {
    host: validAddress(c.host) ? c.host : '',
    sendPort: validPort(c.sendPort) ? c.sendPort : DEFAULT_SEND_PORT,
    listenPort: validPort(c.listenPort, 1024) ? c.listenPort : DEFAULT_LISTEN_PORT,
    favourites: favs.slice(0, MAX_FAVOURITES),
    allowControls: c.allowControls ?? false
  };
}

const short = (s: string | undefined, n: number): string => [...(s ?? '')].slice(0, n).join('');
const quiet = (p: Promise<unknown>): void => void p.catch(() => {});
const meeting = (): MeetingView | null => rt?.client.view() ?? null;
const people = (): Participant[] => meeting()?.participants ?? [];
const byName = (a: Participant, b: Participant) => (a.me === b.me ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id - b.id : a.me ? 1 : -1);

/** One slot in the key list: a participant, or a favourite who isn't in the meeting. */
interface Slot {
  p: Participant | null;
  name: string;
}

/** The participants the keys show, in order. */
export function keyList(ctx: C): Slot[] {
  const list = people();
  switch (ctx.state.value.filter) {
    case 'favourites': {
      const used = new Set<number>();
      return cfg(ctx).favourites.map((name) => {
        const p = list.find((x) => !used.has(x.id) && nameKey(x.name) === nameKey(name)) ?? null;
        if (p) used.add(p.id);
        return { p, name: p?.name ?? name };
      });
    }
    case 'hands':
      return list.filter((p) => p.hand).sort((a, b) => (a.handSince ?? 0) - (b.handSince ?? 0) || byName(a, b)).map((p) => ({ p, name: p.name }));
    default:
      return [...list].sort(byName).map((p) => ({ p, name: p.name }));
  }
}

function paging(n: number, slots: number): { perPage: number; pages: number } {
  const perPage = n > slots ? slots - 1 : slots;
  return { perPage, pages: Math.max(1, Math.ceil(n / Math.max(1, perPage))) };
}

function selectedPerson(): Participant | undefined {
  if (!rt || rt.selected < 0) return undefined;
  return people().find((p) => p.id === rt!.selected);
}

/** The enabled ZoomISO outputs, and the one the output key sends to next. */
function targetOutput(ctx: C) {
  const outs = (meeting()?.outputs ?? []).filter((o) => o.enabled);
  const want = ctx.state.value.output;
  return { outs, out: outs.find((o) => o.number === want) ?? outs[0] };
}

const isFav = (ctx: C, name: string) => cfg(ctx).favourites.some((f) => nameKey(f) === nameKey(name));

/** A participant as the UIs get it: [id, name, role, mic, camera, hand, spotlight, me, hand up since]. Short, so a
 *  big meeting fits in one 64 KB UI message. Role h/c/p (host, co-host, participant), mic l/m/u (live, muted,
 *  unknown), camera 1/0/null, hand, spotlight and me 1/0. */
function compact(p: Participant): (string | number | null)[] {
  return [p.id, short(p.name, 60), p.role === 'host' ? 'h' : p.role === 'cohost' ? 'c' : 'p', p.mic[0]!, p.camera === null ? null : p.camera ? 1 : 0, p.hand ? 1 : 0, p.spotlight ? 1 : 0, p.me ? 1 : 0, p.handSince];
}

function localAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flatMap((l) => l ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal)
    .map((a) => a.address)
    .slice(0, 6);
}

/** Drops people from the end until the list fits the UI message limit with room for the rest of the snapshot. */
function fit(rows: (string | number | null)[][]): (string | number | null)[][] {
  let size = JSON.stringify(rows).length;
  while (size > 52_000 && rows.length) size -= JSON.stringify(rows.pop()).length + 1;
  return rows;
}

export function snapshot(ctx: C) {
  const c = cfg(ctx);
  const m = meeting();
  const all = m?.participants ?? [];
  const sel = selectedPerson();
  const { out } = targetOutput(ctx);
  // A very large meeting: the selected person, raised hands, spotlights, favourites and the speaker first, so
  // nobody the operator is working with drops out of the snapshot.
  let list = all;
  if (all.length > SNAPSHOT_PEOPLE) {
    const rank = (p: Participant) => (p.id === sel?.id ? 0 : p.hand ? 1 : p.spotlight || p.id === m?.speaker ? 2 : isFav(ctx, p.name) ? 3 : p.role !== 'participant' ? 4 : 5);
    list = [...all].sort((a, b) => rank(a) - rank(b) || byName(a, b)).slice(0, SNAPSHOT_PEOPLE);
  }
  return {
    type: 'snapshot',
    view: rt?.view ?? 'participants',
    allowControls: c.allowControls,
    config: { host: c.host, sendPort: c.sendPort, listenPort: c.listenPort },
    favourites: c.favourites,
    addresses: localAddresses(),
    filter: ctx.state.value.filter,
    meeting: m ? { ...m, participants: undefined, count: all.length, shown: list.length } : null,
    people: fit(list.map(compact)),
    counts: {
      total: all.filter((p) => !p.me).length,
      hands: all.filter((p) => p.hand).length,
      live: all.filter((p) => p.mic === 'live').length,
      cameras: all.filter((p) => p.camera).length,
      spotlights: all.filter((p) => p.spotlight).length
    },
    selected: sel?.id ?? -1,
    target: out?.number ?? 0,
    armed: rt?.armed ? { key: rt.armed.key, what: describe(rt.armed.req) } : null,
    sent: rt?.sent.slice(-12).reverse() ?? []
  };
}

// ---- keys --------------------------------------------------------------------------------------

/** What a command key sends now, or null when it can't. */
export function commandFor(ctx: C, index: number): ControlRequest | null {
  const m = meeting();
  if (!rt || !m?.connected || !m.inMeeting) return null;
  const L = layout(grid(ctx));
  if (index === L.muteAll) return people().some((p) => p.mic === 'live') ? { action: 'muteAll' } : null;
  const p = selectedPerson();
  if (!p) return null;
  if (index === L.mic) return { action: 'mute', id: p.id, value: p.mic !== 'muted' };
  if (index === L.camera) return { action: 'video', id: p.id, value: p.camera === false };
  if (index === L.spotlight) return { action: 'spotlight', id: p.id, value: !p.spotlight };
  if (index === L.hand && p.hand) return { action: 'lowerHand', id: p.id };
  if (index === L.output && m.app === 'ZoomISO') {
    const { out } = targetOutput(ctx);
    return out ? { action: 'output', id: p.id, output: out.number } : null;
  }
  return null;
}

function keyFaces(ctx: C): KeySetParams[] {
  const c = cfg(ctx);
  const m = meeting();
  const L = layout(grid(ctx));
  const faces: KeySetParams[] = [];
  const blank = (index: number): KeySetParams => ({ index });
  const up = !!m?.connected;
  const sel = selectedPerson();

  // participants
  const slots = up && m?.inMeeting ? keyList(ctx) : [];
  const { perPage, pages } = paging(slots.length, L.people.length);
  const page = Math.min(ctx.state.value.page, pages - 1);
  for (const [i, k] of L.people.entries()) {
    if (i === L.people.length - 1 && pages > 1) {
      faces.push({ index: k, label: 'MORE ▶', sublabel: `${page + 1} of ${pages}` });
      continue;
    }
    const s = slots[page * perPage + i];
    if (!s) {
      faces.push(blank(k));
      continue;
    }
    const p = s.p;
    if (!p) {
      faces.push({ index: k, label: short(s.name.toUpperCase(), 10), sublabel: 'NOT HERE', color: '#8A8F98' });
      continue;
    }
    const speaking = p.id === m?.speaker;
    const isSel = p.id === sel?.id;
    const sub = speaking ? 'SPEAKING' : p.hand ? 'HAND UP' : p.spotlight ? 'SPOTLIGHT' : p.mic === 'live' ? 'MIC LIVE' : p.camera === false ? 'CAMERA OFF' : p.role === 'host' ? 'HOST' : p.role === 'cohost' ? 'CO-HOST' : '';
    const bg = isSel ? ACCENT : p.spotlight ? RED : p.hand ? HAND : speaking ? SPEAK : undefined;
    faces.push({ index: k, label: short(p.name.toUpperCase(), 10), sublabel: sub, ...(bg ? { background: bg } : {}), ...(isSel ? { color: ON_ACCENT } : {}) });
  }
  if (!up) faces[0] = { index: L.people[0]!, label: 'ZOOM', sublabel: c.host ? 'NOT HERE' : 'SEE SETUP' };
  else if (!m?.inMeeting) faces[0] = { index: L.people[0]!, label: 'NO MEETING', sublabel: short(m?.app || 'ZoomOSC', 12).toUpperCase() };
  else if (!slots.length) {
    const f = ctx.state.value.filter;
    faces[0] = { index: L.people[0]!, label: f === 'hands' ? 'NO HANDS' : f === 'favourites' ? 'NO FAVES' : 'NOBODY', sublabel: f === 'favourites' ? 'STAR IN UI' : '' };
  }

  // commands
  const armed = rt?.armed?.key ?? -1;
  const allow = c.allowControls;
  const cmd = (index: number, label: string, sublabel: string, bg?: string, color?: string): KeySetParams => {
    if (!allow) return { index, label, sublabel };
    if (!commandFor(ctx, index)) return { index, label, sublabel: sublabel || '–', color: '#8A8F98' };
    if (armed === index) return { index, label, sublabel: 'PRESS AGAIN', background: ARMED, color: '#FFE2B0' };
    return { index, label, sublabel, ...(bg ? { background: bg } : {}), ...(color ? { color } : {}) };
  };
  const who = sel ? short(sel.name.toUpperCase(), 12) : 'SELECT ONE';
  if (sel && up) {
    faces.push(cmd(L.mic, sel.mic === 'muted' ? 'MUTED' : sel.mic === 'live' ? 'MIC LIVE' : 'MIC', who, sel.mic === 'live' ? LIVE : sel.mic === 'muted' ? RED : undefined));
    faces.push(cmd(L.camera, sel.camera === false ? 'CAMERA OFF' : sel.camera ? 'CAMERA ON' : 'CAMERA', who, sel.camera ? LIVE : sel.camera === false ? RED : undefined));
    faces.push(cmd(L.spotlight, sel.spotlight ? 'SPOT ON' : 'SPOT OFF', who, sel.spotlight ? ACCENT : undefined, sel.spotlight ? ON_ACCENT : undefined));
    if (L.hand !== null) faces.push(sel.hand ? cmd(L.hand, 'LOWER HAND', who, HAND) : { index: L.hand, label: 'HAND', sublabel: 'DOWN' });
  } else {
    faces.push({ index: L.mic, label: 'MIC', sublabel: up ? who : '' }, { index: L.camera, label: 'CAMERA', sublabel: up ? who : '' }, { index: L.spotlight, label: 'SPOT', sublabel: up ? who : '' });
    if (L.hand !== null) faces.push(blank(L.hand));
  }
  if (L.filter !== null) {
    const f = ctx.state.value.filter;
    faces.push({ index: L.filter, label: 'SHOW', sublabel: f === 'favourites' ? 'FAVOURITES' : f === 'hands' ? 'RAISED HANDS' : 'EVERYONE' });
  }
  const live = people().filter((p) => p.mic === 'live' && !p.me && p.role === 'participant').length;
  faces.push(allow ? cmd(L.muteAll, 'MUTE ALL', live ? `${live} LIVE` : 'EXCEPT HOSTS', live ? RED : undefined) : { index: L.muteAll, label: 'VIEW ONLY', sublabel: 'see Setup' });
  if (up && m?.app === 'ZoomISO') {
    const { out } = targetOutput(ctx);
    faces.push(out ? cmd(L.output, `TO OUT ${out.number}`, short((out.who?.name ?? out.name).toUpperCase(), 12)) : { index: L.output, label: 'OUTPUTS', sublabel: 'NONE ON' });
  } else faces.push(blank(L.output));
  for (let k = 0; k < L.keys; k++) if (!faces.some((f) => f.index === k)) faces.push(blank(k));
  return faces;
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  const snap = snapshot(ctx);
  if (!clientId) {
    if (rt?.drawTimer) clearTimeout(rt.drawTimer);
    if (rt) rt.drawTimer = null;
    quiet(reportStatus(ctx));
    await ctx.keys.setMany(keyFaces(ctx));
  }
  await ctx.ui.send(snap, clientId);
}

/** Many events arrive at once in a big meeting: draw at most every 150 ms. */
function soon(ctx: C): void {
  if (!rt || rt.drawTimer) return;
  rt.drawTimer = setTimeout(() => {
    if (!rt) return;
    rt.drawTimer = null;
    quiet(draw(ctx));
  }, 150);
}

async function reportStatus(ctx: C): Promise<void> {
  const c = cfg(ctx);
  const m = meeting();
  if (!c.host) return ctx.status('disconnected', 'Set the ZoomOSC address in Setup');
  if (m?.error) return ctx.status('disconnected', m.error.split('. ')[0]);
  if (!m?.connected) return ctx.status('connecting', `Waiting for ZoomOSC at ${c.host}`);
  if (!m.inMeeting) return ctx.status('connected', `${m.app || 'ZoomOSC'}: not in a meeting`);
  const n = m.participants.filter((p) => !p.me).length;
  return ctx.status('connected', `${n} in the meeting`);
}

// ---- selection and the module's own settings --------------------------------------------------

async function setView(ctx: C, v: unknown): Promise<void> {
  if (!rt || !VIEWS.includes(v as View)) return;
  rt.view = v as View;
  quiet(ctx.strip.select(rt.view));
  await draw(ctx);
}

async function select(ctx: C, id: unknown): Promise<void> {
  if (!rt) return;
  const n = Number(id);
  const p = people().find((x) => x.id === n);
  const next = p ? p.id : -1;
  if (next !== rt.selected) disarm();
  rt.selected = next;
  await draw(ctx);
}

async function setFilter(ctx: C, f: unknown): Promise<void> {
  if (!FILTERS.includes(f as Filter)) return;
  await ctx.state.patch({ filter: f as Filter, page: 0 });
  await draw(ctx);
}

async function setTarget(ctx: C, n: unknown): Promise<void> {
  const out = (meeting()?.outputs ?? []).find((o) => o.number === Number(n));
  if (!out) return;
  if (rt?.armed?.key === layout(grid(ctx)).output) disarm();
  await ctx.state.patch({ output: out.number });
  await draw(ctx);
}

async function favourite(ctx: C, name: unknown, on: unknown): Promise<void> {
  const n = cleanName(name);
  if (!n) return;
  const c = cfg(ctx);
  const has = c.favourites.some((f) => nameKey(f) === nameKey(n));
  if (on && has) return;
  if (!on && !has) return;
  if (on && c.favourites.length >= MAX_FAVOURITES) return ctx.notify(`Up to ${MAX_FAVOURITES} favourites`, 'warning');
  const favourites = on ? [...c.favourites, n] : c.favourites.filter((f) => nameKey(f) !== nameKey(n));
  await ctx.setConfig({ ...c, favourites });
  await draw(ctx);
}

async function moveFavourite(ctx: C, name: unknown, by: unknown): Promise<void> {
  const c = cfg(ctx);
  const i = c.favourites.findIndex((f) => nameKey(f) === nameKey(cleanName(name)));
  const j = i + (by === -1 ? -1 : 1);
  if (i < 0 || j < 0 || j >= c.favourites.length) return;
  const list = [...c.favourites];
  [list[i], list[j]] = [list[j]!, list[i]!];
  await ctx.setConfig({ ...c, favourites: list });
  await draw(ctx);
}

async function setConnection(ctx: C, m: any): Promise<void> {
  const c = cfg(ctx);
  const host = typeof m.host === 'string' ? m.host.trim() : c.host;
  const sendPort = m.sendPort === undefined || m.sendPort === '' ? c.sendPort : Number(m.sendPort);
  const listenPort = m.listenPort === undefined || m.listenPort === '' ? c.listenPort : Number(m.listenPort);
  if (host && !validAddress(host)) return ctx.notify('That is not an IP address or host name', 'warning');
  if (!validPort(sendPort)) return ctx.notify('The ZoomOSC receiving port must be 1 to 65535', 'warning');
  if (!validPort(listenPort, 1024)) return ctx.notify('The listen port must be 1024 to 65535', 'warning');
  if (host === c.host && sendPort === c.sendPort && listenPort === c.listenPort) return;
  await ctx.setConfig({ ...c, host, sendPort, listenPort });
  await ctx.log('info', host ? `Listening for ZoomOSC at ${host} on port ${listenPort}, sending to ${sendPort}` : 'ZoomOSC address cleared');
  connect(ctx);
  await reportStatus(ctx);
  await draw(ctx);
}

async function setAllow(ctx: C, on: unknown): Promise<void> {
  await ctx.setConfig({ ...cfg(ctx), allowControls: !!on });
  if (!on) disarm();
  await ctx.log('info', on ? 'Controls allowed' : 'Controls turned off: the module only reads');
  await draw(ctx);
}

/** (Re)starts the connection from config. Reads only. */
function connect(ctx: C): void {
  if (!rt) return;
  rt.client.removeAllListeners();
  rt.client.stop();
  disarm();
  rt.selected = -1;
  const c = cfg(ctx);
  const env = (k: string) => Number(process.env[k]) || undefined;
  const client = new ZoomClient({ host: c.host || '127.0.0.1', sendPort: c.sendPort, listenPort: c.listenPort, pingMs: env('RCS_ZOOM_PING_MS'), searchMs: env('RCS_ZOOM_SEARCH_MS'), lostMs: env('RCS_ZOOM_LOST_MS'), isoMs: env('RCS_ZOOM_ISO_MS') });
  const r = rt;
  r.client = client;
  client.on('change', () => {
    if (rt !== r || r.client !== client) return;
    // The selected participant left: nothing is selected, so the keys can't act on someone else.
    if (r.selected >= 0 && !client.meeting.people.has(r.selected)) {
      r.selected = -1;
      disarm();
    }
    soon(ctx);
  });
  client.on('connection', (on) => {
    if (rt !== r || r.client !== client) return;
    quiet(ctx.log(on ? 'info' : 'warning', on ? `${client.meeting.app || 'ZoomOSC'} answering (${client.meeting.version || 'version unknown'})` : 'ZoomOSC stopped answering'));
    soon(ctx);
  });
  if (c.host) client.start(); // reads only: ping, then subscribe and list once it answers
}

// ---- operator actions: the only things that change the meeting --------------------------------

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

function nameOf(req: ControlRequest): string | undefined {
  return 'id' in req ? people().find((p) => p.id === req.id)?.name : undefined;
}

async function send(ctx: C, req: ControlRequest, from: string): Promise<boolean> {
  if (!rt) return false;
  if (!cfg(ctx).allowControls) {
    await ctx.notify('This module only reads. Turn on Allow controls in Setup to send commands.', 'warning');
    return false;
  }
  try {
    rt.client.control(req);
  } catch (e) {
    await ctx.notify(e instanceof ControlError ? e.message : `Not sent: ${(e as Error).message}`, 'error');
    return false;
  }
  // The log names the action, not the person: participant names are personal data.
  await ctx.log('info', `${describe(req)} (${from})`);
  rt.sent.push({ time: Date.now(), what: describe(req), who: from });
  if (rt.sent.length > 50) rt.sent.shift();
  if (req.action === 'output') {
    // On to the next enabled output, so the next press fills it.
    const { outs } = targetOutput(ctx);
    const i = outs.findIndex((o) => o.number === req.output);
    const next = outs[(i + 1) % Math.max(1, outs.length)];
    if (next) await ctx.state.patch({ output: next.number });
  }
  await ctx.notify(`Sent: ${describe(req, nameOf(req))}`);
  await draw(ctx);
  return true;
}

async function pressCommand(ctx: C, index: number): Promise<void> {
  if (!rt) return;
  const L = layout(grid(ctx));
  const req = commandFor(ctx, index);
  if (!cfg(ctx).allowControls) {
    if ([L.mic, L.camera, L.spotlight, L.hand, L.muteAll, L.output].includes(index)) await ctx.notify('This module only reads. Turn on Allow controls in Setup to send commands.', 'warning');
    return;
  }
  if (!req) return;
  if (index !== L.muteAll) {
    disarm();
    await send(ctx, req, 'the panel keys');
    return;
  }
  // Mute all is the one key that arms first.
  const a = rt.armed;
  if (a && a.key === index) {
    disarm();
    await send(ctx, req, 'the panel keys');
    return;
  }
  disarm();
  const r = rt;
  r.armed = {
    key: index,
    req,
    timer: setTimeout(() => {
      if (rt !== r || r.armed?.key !== index) return;
      r.armed = null;
      quiet(draw(ctx));
    }, CONFIRM_MS)
  };
  await draw(ctx); // the key and the screen say "press again"; nothing is sent yet
}

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  // Every key of a larger deck: more participants. Older controllers ignore this and send 15 keys.
  fullDeck: true,

  async deck(ctx) {
    if (!rt) return;
    disarm();
    await ctx.state.patch({ page: 0 });
    await ctx.keys.clear();
    await draw(ctx);
  },

  async start(ctx) {
    if (rt) {
      rt.client.removeAllListeners();
      rt.client.stop();
    }
    const c = cfg(ctx);
    await ctx.state.init({ filter: c.favourites.length ? 'favourites' : 'all', page: 0, output: 1 });
    const st = ctx.state.value as Partial<State>;
    if (!FILTERS.includes(st.filter as Filter) || !Number.isInteger(st.page) || !Number.isInteger(st.output)) {
      await ctx.state.patch({ filter: FILTERS.includes(st.filter as Filter) ? st.filter! : 'all', page: Number.isInteger(st.page) ? st.page! : 0, output: Number.isInteger(st.output) ? st.output! : 1 });
    }
    rt = { client: new ZoomClient({ host: '127.0.0.1', sendPort: 1, listenPort: 1 }), view: 'participants', selected: -1, armed: null, drawTimer: null, sent: [] };
    await ctx.strip.set([
      { id: 'participants', label: 'People', icon: 'assets/participants.svg' },
      { id: 'outputs', label: 'Outputs', icon: 'assets/outputs.svg' },
      { id: 'meeting', label: 'Meeting', icon: 'assets/meeting.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    connect(ctx); // reads only, whatever the start reason
    await reportStatus(ctx);
    await draw(ctx);
  },

  stop() {
    if (!rt) return;
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    disarm();
    rt.client.removeAllListeners();
    rt.client.stop();
    rt = null;
  },

  async keysOwned(ctx, owned) {
    if (!owned) disarm();
    if (owned) await draw(ctx);
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const L = layout(grid(ctx));
    const i = L.people.indexOf(index);
    if (i >= 0) {
      const m = meeting();
      if (!m?.connected) return setView(ctx, 'setup');
      const slots = m.inMeeting ? keyList(ctx) : [];
      const { perPage, pages } = paging(slots.length, L.people.length);
      const page = Math.min(ctx.state.value.page, pages - 1);
      if (i === L.people.length - 1 && pages > 1) {
        await ctx.state.patch({ page: (page + 1) % pages });
        return draw(ctx);
      }
      const s = slots[page * perPage + i];
      if (!s) return;
      if (!s.p) return ctx.notify(`${s.name} is not in the meeting`);
      return select(ctx, s.p.id === rt.selected ? -1 : s.p.id);
    }
    if (index === L.filter) {
      const f = ctx.state.value.filter;
      return setFilter(ctx, FILTERS[(FILTERS.indexOf(f) + 1) % FILTERS.length]);
    }
    await pressCommand(ctx, index);
  },

  async strip(ctx, id) {
    await setView(ctx, id);
  },

  async client(ctx, { clientId, action }) {
    if (action === 'connect') await draw(ctx, clientId);
  },

  async ui(ctx, { clientId, message: m }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    switch (m.type) {
      case 'hello':
        return draw(ctx, clientId);
      case 'view':
        return setView(ctx, m.view);
      case 'select':
        return select(ctx, m.id);
      case 'filter':
        return setFilter(ctx, m.filter);
      case 'target':
        return setTarget(ctx, m.output);
      case 'favourite':
        return serial(() => favourite(ctx, m.name, m.on));
      case 'move-favourite':
        return serial(() => moveFavourite(ctx, m.name, m.by));
      case 'connection':
        return serial(() => setConnection(ctx, m));
      case 'allow':
        return serial(() => setAllow(ctx, m.on));
      case 'reconnect':
        rt.client.refresh();
        return;
      case 'find': {
        // A search in a meeting too big for one snapshot: up to 200 matches, to the asking page only.
        const q = typeof m.q === 'string' ? nameKey(m.q).slice(0, 80) : '';
        const found = q ? people().filter((p) => nameKey(p.name).includes(q)).sort(byName).slice(0, 200) : [];
        await ctx.ui.send({ type: 'found', q: m.q, people: fit(found.map(compact)) }, clientId);
        return;
      }
      case 'control': {
        // From a screen: one tap for a participant's own controls, a dialog first for the whole meeting.
        const req = requestOf(m.req);
        if (!req) return;
        await send(ctx, req, m.from === 'web' ? 'the web view' : 'the panel');
        return;
      }
    }
  }
});
