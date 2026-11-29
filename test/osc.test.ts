// The OSC reader and writer, and the meeting model fed with the messages ZoomOSC and ZoomISO send.
import { describe, expect, it } from 'vitest';
import { decodeMessage, decodePacket, encodeBundle, encodeMessage, num } from '../src/osc/osc.js';
import { commandFor, ControlError, requestOf } from '../src/zoom/control.js';
import { Meeting } from '../src/zoom/meeting.js';

const msg = (address: string, ...args: Parameters<typeof encodeMessage>[1] & object) => decodeMessage(encodeMessage(address, args));

describe('OSC', () => {
  it('writes and reads every type the module uses', () => {
    const m = msg('/zoomosc/user/list', 1, 'Jordan Lindqvist', 2.5, { type: 'h', value: 33557504 }, true, false, Buffer.from([1, 2, 3]), { type: 'd', value: 0.125 });
    expect(m.address).toBe('/zoomosc/user/list');
    expect(m.args.map((a) => a.type)).toEqual(['i', 's', 'f', 'h', 'T', 'F', 'b', 'd']);
    expect(m.args.map((a) => (Buffer.isBuffer(a.value) ? [...a.value] : a.value))).toEqual([1, 'Jordan Lindqvist', 2.5, 33557504, true, false, [1, 2, 3], 0.125]);
  });

  it('pads strings to four bytes, as OSC 1.0 asks', () => {
    expect(encodeMessage('/zoom/ping').length).toBe(16); // "/zoom/ping\0\0" + ",\0\0\0"
    expect(encodeMessage('/abc', ['abcd']).length).toBe(8 + 4 + 8);
  });

  it('reads UTF-8 names', () => {
    expect(msg('/x', 'Zoë Ångström 李').args[0]!.value).toBe('Zoë Ångström 李');
  });

  it('opens bundles, nested ones too', () => {
    const inner = encodeBundle([encodeMessage('/b', [2])]);
    const all = decodePacket(encodeBundle([encodeMessage('/a', [1]), inner]));
    expect(all.map((m) => [m.address, num(m.args[0])])).toEqual([['/a', 1], ['/b', 2]]);
  });

  it('refuses broken packets instead of guessing', () => {
    expect(() => decodePacket(Buffer.from('no slash\0\0\0\0'))).toThrow();
    const ok = encodeMessage('/x', [1]);
    expect(() => decodePacket(ok.subarray(0, ok.length - 2))).toThrow();
  });
});

const user = (event: string, id: number, name: string, extra: Parameters<typeof encodeMessage>[1] = []) => msg(`/zoomosc/user/${event}`, 0, name, 0, id, ...(extra ?? []));
const listed = (id: number, name: string, o: { role?: number; video?: number; audio?: number; hand?: number } = {}) =>
  user('list', id, name, [5, 5, o.role ?? 3, 1, o.video ?? 1, o.audio ?? 0, o.hand ?? 0]);
const pong = (call: number, version = 'ZISO_3.0.7_MAC', pro = 1, subscribe = 2) => msg('/zoomosc/pong', 0, version, subscribe, 1, call, 0, 4, pro);

describe('the meeting, from what the app sends', () => {
  it('learns the app and asks for the list once a meeting is running', () => {
    const m = new Meeting();
    const r = m.apply(pong(1));
    expect(m.app).toBe('ZoomISO');
    expect(m.pro).toBe(true);
    expect(m.inMeeting).toBe(true);
    expect(r.follow).toMatchObject({ list: true, spotOrder: true, iso: true });
    expect(r.follow.subscribe).toBeUndefined();
    // later pongs don't ask again
    expect(m.apply(pong(1)).follow.list).toBeUndefined();
  });

  it('asks the app to send everything when it is not subscribed yet', () => {
    const m = new Meeting();
    expect(m.apply(pong(0, 'ZOSC_5.0.1_MAC', 0, 0)).follow).toEqual({ subscribe: true });
    expect(m.app).toBe('ZoomOSC');
    expect(m.pro).toBe(false);
  });

  it('builds participants from the list and follows their changes', () => {
    const m = new Meeting();
    m.apply(pong(1));
    m.apply(listed(100, 'Avery Okafor', { role: 2, audio: 1 }));
    m.apply(listed(200, 'Riley Moreau', { video: 0, hand: 1 }));
    expect(m.people.get(100)).toMatchObject({ role: 'cohost', mic: 'live', camera: true, hand: false });
    expect(m.people.get(200)).toMatchObject({ role: 'participant', mic: 'muted', camera: false, hand: true });
    m.apply(user('mute', 100, 'Avery Okafor'));
    m.apply(user('handLowered', 200, 'Riley Moreau'));
    m.apply(user('videoOn', 200, 'Riley Moreau'));
    m.apply(user('spotlightOn', 200, 'Riley Moreau'));
    m.apply(user('activeSpeaker', 100, 'Avery Okafor'));
    m.apply(user('userNameChanged', 200, 'Riley M (Stage)'));
    m.apply(msg('/zoomosc/user/roleChanged', 0, 'Riley M (Stage)', 0, 200, 2));
    expect(m.people.get(100)!.mic).toBe('muted');
    expect(m.people.get(200)).toMatchObject({ hand: false, camera: true, spotlight: true, name: 'Riley M (Stage)', role: 'cohost' });
    expect(m.speaker).toBe(100);
    m.apply(user('offline', 100, 'Avery Okafor'));
    expect(m.people.has(100)).toBe(false);
    expect(m.speaker).toBe(-1);
  });

  it('takes spotlights from the spot order, 64-bit IDs included', () => {
    const m = new Meeting();
    m.apply(pong(1));
    m.apply(listed(100, 'A'));
    m.apply(listed(200, 'B'));
    m.apply(msg('/zoomosc/spotOrder', { type: 'h', value: 200 }));
    expect([m.people.get(100)!.spotlight, m.people.get(200)!.spotlight]).toEqual([false, true]);
  });

  it('ignores the USER OFFLINE entries at the end of a meeting, and clears on the end', () => {
    const m = new Meeting();
    m.apply(pong(1));
    m.apply(listed(100, 'A'));
    m.apply(msg('/zoomosc/me/list', 0, 'USER OFFLINE', 0, -1, 1, 1, 1, 0, 0, 0, 0));
    expect(m.people.size).toBe(1);
    m.apply(msg('/zoomosc/meetingStatusChanged', 7));
    expect(m.inMeeting).toBe(false);
    expect(m.people.size).toBe(0);
  });

  it('reads ZoomISO outputs and who is on them', () => {
    const m = new Meeting();
    m.apply(pong(1));
    m.apply(listed(100, 'Avery'));
    m.apply(msg('/zoomosc/outputRouting', 2, 1, 1, 'Program', 'Participant', 100, '1920x1080', 'off', 'Running'));
    m.apply(msg('/zoomosc/outputRouting', 2, 2, 0, 'Spare', 'Active Speaker', 0, '1280x720', 'off', 'Stopped'));
    m.apply(msg('/zoomosc/engineState', 2));
    const v = m.view(true, '');
    expect(v.engine).toBe('enabled');
    expect(v.outputs.map((o) => [o.number, o.name, o.enabled, o.who?.name ?? null])).toEqual([[1, 'Program', true, 'Avery'], [2, 'Spare', false, null]]);
  });
});

describe('commands', () => {
  const meeting = () => {
    const m = new Meeting();
    m.apply(pong(1));
    m.apply(msg('/zoomosc/me/list', 0, 'Desk', 0, 1, 3, 3, 1, 1, 0, 0, 0));
    m.apply(listed(100, 'Avery', { role: 2 }));
    m.apply(listed(200, 'Riley'));
    m.apply(msg('/zoomosc/outputRouting', 1, 1, 1, 'Program', 'Participant', 100, '1920x1080', 'off', 'Running'));
    return m;
  };

  it('addresses one participant by Zoom ID', () => {
    const m = meeting();
    expect(commandFor(m, { action: 'mute', id: 200, value: true })).toEqual({ address: '/zoom/zoomID/mute', args: [{ type: 'i', value: 200 }] });
    expect(commandFor(m, { action: 'mute', id: 200, value: false }).address).toBe('/zoom/zoomID/unMute');
    expect(commandFor(m, { action: 'video', id: 200, value: false }).address).toBe('/zoom/zoomID/videoOff');
    expect(commandFor(m, { action: 'spotlight', id: 200, value: true }).address).toBe('/zoom/zoomID/spot');
    expect(commandFor(m, { action: 'spotlight', id: 200, value: true, add: true }).address).toBe('/zoom/zoomID/addSpot');
    expect(commandFor(m, { action: 'spotlight', id: 200, value: false }).address).toBe('/zoom/zoomID/unSpot');
    expect(commandFor(m, { action: 'output', id: 200, output: 1 })).toEqual({ address: '/zoom/zoomID/outputISO', args: [{ type: 'i', value: 200 }, { type: 'i', value: 1 }] });
  });

  it('mutes everyone but the hosts, co-hosts and the app itself', () => {
    expect(commandFor(meeting(), { action: 'muteAll' })).toEqual({ address: '/zoom/allExcept/zoomID/mute', args: [{ type: 'i', value: 1 }, { type: 'i', value: 100 }] });
  });

  it('refuses what the meeting cannot take, in plain words', () => {
    const m = meeting();
    expect(() => commandFor(m, { action: 'mute', id: 999, value: true })).toThrow(ControlError);
    expect(() => commandFor(m, { action: 'output', id: 200, output: 4 })).toThrow(/no output 4/);
    m.apply(msg('/zoomosc/meetingStatusChanged', 0));
    expect(() => commandFor(m, { action: 'lowerAllHands' })).toThrow(/not in a meeting/);
  });

  it('checks requests from a UI field by field', () => {
    expect(requestOf({ action: 'mute', id: '200', value: 1 })).toEqual({ action: 'mute', id: 200, value: true });
    expect(requestOf({ action: 'mute', id: -1 })).toBeNull();
    expect(requestOf({ action: 'output', id: 2, output: 0 })).toBeNull();
    expect(requestOf({ action: 'reboot' })).toBeNull();
    expect(requestOf({ action: 'muteAll', id: 'x' })).toEqual({ action: 'muteAll' });
  });
});
