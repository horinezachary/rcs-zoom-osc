// The module against a simulated ZoomISO / ZoomOSC app and the SDK's fake controller: the source-of-truth rules
// (start, restore and reconnect only read; commands only on an operator action with Allow controls on), the keys,
// favourites, ISO outputs and the web view's messages.
import { createSocket } from 'node:dgram';
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { layout, type Config, type State } from '../src/index.js';
import { ZoomOscSimulator, type ZoomSimOptions } from '../src/sim/zoomosc.js';

let sim: TestModule<State, Config> | null = null;
let zoom: ZoomOscSimulator | null = null;

beforeAll(() => {
  process.env.RCS_ZOOM_SEARCH_MS = '100';
  process.env.RCS_ZOOM_PING_MS = '150';
  process.env.RCS_ZOOM_LOST_MS = '500';
  process.env.RCS_ZOOM_ISO_MS = '100';
});

afterEach(async () => {
  // The controller refuses longer key and strip labels (protocol limits.ts).
  for (const k of sim?.keys ?? []) {
    expect([...(k?.label ?? '')].length).toBeLessThanOrEqual(10);
    expect([...(k?.sublabel ?? '')].length).toBeLessThanOrEqual(12);
  }
  for (const i of sim?.strip ?? []) expect([...i.label].length).toBeLessThanOrEqual(8);
  await sim?.close();
  sim = null;
  await zoom?.close();
  zoom = null;
});

async function freePort(): Promise<number> {
  const s = createSocket('udp4');
  await new Promise<void>((r) => s.bind(0, '127.0.0.1', () => r()));
  const port = s.address().port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const last = () => (sim ? [...sim.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);

async function until(check: () => boolean, ms = 4000, what = ''): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${what}: ${JSON.stringify(last()?.meeting)} ${sim?.errors.map(String)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function start(o: ZoomSimOptions & { allow?: boolean; favourites?: string[]; state?: State; reason?: 'boot' | 'restore' | 'user'; deck?: { columns: number; rows: number } } = {}) {
  const listenPort = await freePort();
  zoom = new ZoomOscSimulator({ acceptMs: 50, ...o, target: { host: '127.0.0.1', port: listenPort } });
  const sendPort = await zoom.listen(0);
  const config: Config = { host: '127.0.0.1', sendPort, listenPort, favourites: o.favourites ?? [], allowControls: o.allow ?? false };
  sim = await startTestModule(mod, { config, state: o.state, reason: o.reason, deck: o.deck });
  await sim.settle();
  if (o.inMeeting !== false) await until(() => last()?.meeting?.connected && last().meeting.count === zoom!.people.size, 6000, 'for the meeting');
  else await until(() => last()?.meeting?.connected, 4000, 'for the app');
  await sim.settle();
  return { sim, zoom };
}

/** A participant from the snapshot, unpacked the way the UIs do it. */
const person = (name: string) => {
  const r = last().people.find((p: any) => p[1] === name);
  return r && { i: r[0], n: r[1], r: { h: 'host', c: 'cohost', p: 'participant' }[r[2] as 'h'], m: { l: 'live', m: 'muted', u: 'unknown' }[r[3] as 'l'], c: r[4] === null ? null : !!r[4], h: !!r[5], s: !!r[6], e: !!r[7] };
};
const keyOf = (name: string) => sim!.keys.findIndex((k) => k?.label === name.toUpperCase().slice(0, 10));
const L = layout({ columns: 5, rows: 3 });

describe('Zoom is the source of truth', () => {
  it.each(['boot', 'restore', 'user'] as const)('only reads on a %s start, whatever the save says', async (reason) => {
    const { zoom } = await start({ allow: true, reason, state: { filter: 'hands', page: 3, output: 2 } });
    await new Promise((r) => setTimeout(r, 300));
    expect(zoom.writes).toEqual([]);
    expect(new Set(zoom.received)).toEqual(new Set(['/zoom/ping', '/zoom/subscribe', '/zoom/list', '/zoom/getSpotOrder', '/zoom/getEngineState', '/zoom/getOutputRouting']));
    expect(Object.keys(sim!.state).sort()).toEqual(['filter', 'output', 'page']);
    // Nothing about the meeting lands in config or state.
    expect(JSON.stringify([sim!.config, sim!.state])).not.toMatch(/Okafor|Moreau|Production/);
  });

  it('reconnect only reads', async () => {
    const { zoom } = await start({ allow: true });
    await sim!.sendUi({ type: 'reconnect' });
    await new Promise((r) => setTimeout(r, 300));
    expect(zoom.writes).toEqual([]);
  });

  it('only subscribes when the app is not already sending everything', async () => {
    const { zoom } = await start();
    await new Promise((r) => setTimeout(r, 400));
    expect(zoom.received.filter((a) => a === '/zoom/subscribe')).toHaveLength(1);
  });

  it('forgets the meeting when the app stops answering, and reads it again when it is back', async () => {
    const { zoom } = await start();
    const port = (zoom as any).socket.address().port as number;
    await zoom.close();
    await until(() => last().meeting.connected === false, 3000, 'for the drop');
    expect(last().people).toEqual([]);
    expect(sim!.status?.connection).toBe('connecting');
    const again = new ZoomOscSimulator({ target: zoom.target });
    await again.listen(port);
    try {
      await until(() => last().meeting.connected && last().people.length === again.people.size, 3000, 'for the return');
      expect(again.writes).toEqual([]);
    } finally {
      await again.close();
    }
  });

  it('keeps names out of the logs', async () => {
    await start({ allow: true });
    await sim!.sendUi({ type: 'control', req: { action: 'mute', id: person('Casey Novak').i, value: true } });
    await until(() => person('Casey Novak').m === 'muted');
    expect(sim!.logs.some((l) => /mute a participant/.test(l.text))).toBe(true);
    expect(JSON.stringify(sim!.logs)).not.toMatch(/Casey|Novak/);
  });
});

describe('the meeting', () => {
  it('shows every participant with microphone, camera, hand and spotlight', async () => {
    await start();
    expect(person('Avery Okafor')).toMatchObject({ r: 'cohost', m: 'live', c: true, s: true, h: false });
    expect(person('Riley Moreau')).toMatchObject({ h: true, m: 'muted' });
    expect(person('Production Desk')).toMatchObject({ e: true, r: 'host' });
    expect(last().counts).toMatchObject({ total: 11, hands: 2 });
    expect(last().meeting).toMatchObject({ app: 'ZoomISO', pro: true, inMeeting: true });
    expect(sim!.status).toMatchObject({ connection: 'connected', text: '11 in the meeting' });
  });

  it('follows joins, leaves, hands and the speaker', async () => {
    const { zoom } = await start();
    const p = zoom.join('Tatum Holm');
    await until(() => !!person('Tatum Holm'));
    zoom.setHand(p, true);
    zoom.speak(zoom.byName('Casey Novak')!);
    await until(() => person('Tatum Holm').h && last().meeting.speaker === person('Casey Novak').i);
    zoom.leave(p);
    await until(() => !person('Tatum Holm'));
  });

  it('clears when the meeting ends and fills again when the app joins one', async () => {
    const { zoom } = await start();
    zoom.endMeeting();
    await until(() => last().meeting.inMeeting === false && last().people.length === 0);
    expect(sim!.keys[0]).toMatchObject({ label: 'NO MEETING' });
    zoom.joinMeeting();
    await until(() => last().meeting.inMeeting && last().people.length === zoom.people.size);
  });

  it('keeps a large meeting under the message limit', async () => {
    await start({ crowd: 1200, people: [{ name: 'Desk', role: 1, video: false, audio: false, hand: false, spot: false, me: true }] });
    expect(last().meeting.count).toBe(1201);
    expect(last().people.length).toBeLessThanOrEqual(700);
    expect(JSON.stringify(last()).length).toBeLessThan(64 * 1024);
  }, 20000);
});

describe('the keys', () => {
  it('show everyone by name and select on a press', async () => {
    await start();
    const k = keyOf('Avery Okafor');
    expect(k).toBeGreaterThanOrEqual(0);
    expect(k).toBeLessThan(10);
    await sim!.press(k);
    expect(last().selected).toBe(person('Avery Okafor').i);
    expect(sim!.keys[L.mic]).toMatchObject({ label: 'MIC LIVE', sublabel: 'AVERY OKAFOR' });
    // a second press on the same person clears the selection
    await sim!.press(k);
    expect(last().selected).toBe(-1);
  });

  it('page with key 10 when more people are in the meeting than keys', async () => {
    await start();
    expect(sim!.keys[9]).toMatchObject({ label: 'MORE ▶', sublabel: '1 of 2' });
    await sim!.press(9);
    expect(sim!.state.page).toBe(1);
    expect(sim!.keys[9]).toMatchObject({ sublabel: '2 of 2' });
  });

  it('show VIEW ONLY and send nothing while Allow controls is off', async () => {
    const { zoom } = await start();
    await sim!.press(keyOf('Casey Novak'));
    for (const k of [L.mic, L.camera, L.spotlight, L.muteAll, L.output]) await sim!.press(k);
    await sim!.press(L.muteAll);
    expect(sim!.keys[L.muteAll]).toMatchObject({ label: 'VIEW ONLY' });
    await new Promise((r) => setTimeout(r, 150));
    expect(zoom.writes).toEqual([]);
    expect(sim!.notifications.at(-1)?.text).toMatch(/only reads/);
    // and the backend refuses a UI's command too
    await sim!.sendUi({ type: 'control', req: { action: 'muteAll' } });
    expect(zoom.writes).toEqual([]);
  });

  it('mute, camera and spotlight act on one press, and the keys follow what Zoom reports', async () => {
    const { zoom } = await start({ allow: true });
    await sim!.press(keyOf('Casey Novak'));
    const id = person('Casey Novak').i;
    await sim!.press(L.mic);
    await until(() => person('Casey Novak').m === 'muted');
    expect(zoom.writes[0]).toEqual({ address: '/zoom/zoomID/mute', args: [id] });
    await until(() => sim!.keys[L.mic]?.label === 'MUTED');
    await sim!.press(L.mic); // ask to unmute; the sim's participant accepts
    await until(() => person('Casey Novak').m === 'live');
    await sim!.press(L.camera);
    await until(() => person('Casey Novak').c === false);
    await sim!.press(L.spotlight);
    await until(() => person('Casey Novak').s && !person('Avery Okafor').s);
    expect(zoom.writes.map((w) => w.address)).toEqual(['/zoom/zoomID/mute', '/zoom/zoomID/unMute', '/zoom/zoomID/videoOff', '/zoom/zoomID/spot']);
  });

  it('MUTE ALL arms on the first press and acts on the second', async () => {
    const { zoom } = await start({ allow: true });
    await sim!.press(L.muteAll);
    expect(sim!.keys[L.muteAll]).toMatchObject({ sublabel: 'PRESS AGAIN' });
    expect(last().armed?.what).toMatch(/mute everyone/);
    expect(zoom.writes).toEqual([]);
    await sim!.press(L.muteAll);
    await until(() => !person('Casey Novak') || person('Casey Novak').m === 'muted');
    expect(zoom.writes.map((w) => w.address)).toEqual(['/zoom/allExcept/zoomID/mute']);
    // the co-host and the app's own account keep their microphones
    expect(person('Avery Okafor').m).toBe('live');
  });

  it('MUTE ALL disarms after 3 seconds', async () => {
    const { zoom } = await start({ allow: true });
    await sim!.press(L.muteAll);
    await new Promise((r) => setTimeout(r, 3200));
    expect(last().armed).toBeNull();
    await sim!.press(L.muteAll);
    expect(zoom.writes).toEqual([]);
  });

  it('puts the selected participant on the next ZoomISO output', async () => {
    const { zoom } = await start({ allow: true });
    await until(() => last().meeting.outputs.length === 4);
    expect(sim!.keys[L.output]).toMatchObject({ label: 'TO OUT 1' });
    await sim!.press(keyOf('Quinn Haddad'));
    await sim!.press(L.output);
    await until(() => last().meeting.outputs[0].who?.name === 'Quinn Haddad', 3000, 'for output 1');
    // on to output 2, then 3 (output 4 is turned off in ZoomISO, so it is skipped)
    expect(sim!.state.output).toBe(2);
    await sim!.press(keyOf('Emerson Iyer'));
    await sim!.press(L.output);
    await until(() => last().meeting.outputs[1].who?.name === 'Emerson Iyer', 3000, 'for output 2');
    expect(sim!.state.output).toBe(3);
    await sim!.press(L.output);
    expect(sim!.state.output).toBe(1);
    expect(zoom.writes.map((w) => w.args)).toEqual([[person('Quinn Haddad').i, 1], [person('Emerson Iyer').i, 2], [person('Emerson Iyer').i, 3]]);
  });

  it('has no output key with ZoomOSC', async () => {
    await start({ app: 'ZoomOSC' });
    expect(sim!.keys[L.output]?.label).toBeUndefined();
    expect(last().meeting.outputs).toEqual([]);
  });

  it('show favourites in order, and the ones not in the meeting', async () => {
    await start({ favourites: ['Rowan Castillo', 'Sam Absent', 'avery okafor'] });
    expect(sim!.state.filter).toBe('favourites');
    expect(sim!.keys.slice(0, 4).map((k) => [k?.label, k?.sublabel])).toEqual([['ROWAN CAST', 'CO-HOST'], ['SAM ABSENT', 'NOT HERE'], ['AVERY OKAF', 'SPOTLIGHT'], [undefined, undefined]]);
    await sim!.press(1);
    expect(last().selected).toBe(-1);
    expect(sim!.notifications.at(-1)?.text).toMatch(/not in the meeting/);
  });

  it('show raised hands in the order they went up', async () => {
    const { zoom } = await start();
    await sim!.sendUi({ type: 'filter', filter: 'hands' });
    zoom.setHand(zoom.byName('Quinn Haddad')!, true);
    await until(() => person('Quinn Haddad').h);
    await until(() => sim!.keys[2]?.label === 'QUINN HADD');
    expect(sim!.keys.slice(0, 3).map((k) => k?.label)).toEqual(['RILEY MORE', 'SASHA BYRN', 'QUINN HADD']);
  });

  it('lay a larger deck out with more participants, lower hand and the filter key', async () => {
    await start({ allow: true, deck: { columns: 8, rows: 4 } });
    const L8 = layout({ columns: 8, rows: 4 });
    expect(L8.people).toHaveLength(24);
    expect(sim!.keys.slice(0, 12).every((k) => k?.label)).toBe(true);
    expect(sim!.keys[L8.filter!]).toMatchObject({ label: 'SHOW', sublabel: 'EVERYONE' });
    await sim!.press(L8.filter!);
    expect(sim!.state.filter).toBe('favourites');
    await sim!.press(L8.filter!);
    await sim!.press(0);
    expect(sim!.keys[L8.hand!]).toMatchObject({ label: 'LOWER HAND' });
    await sim!.press(L8.hand!);
    await until(() => last().counts.hands === 1);
  });
});

describe('the web view and panel', () => {
  it('star and unstar favourites by name', async () => {
    await start();
    await sim!.sendUi({ type: 'favourite', name: '  Casey   Novak ', on: true });
    await sim!.sendUi({ type: 'favourite', name: 'casey novak', on: true });
    await sim!.sendUi({ type: 'favourite', name: 'Quinn Haddad', on: true });
    expect(sim!.config.favourites).toEqual(['Casey Novak', 'Quinn Haddad']);
    await sim!.sendUi({ type: 'move-favourite', name: 'Quinn Haddad', by: -1 });
    expect(sim!.config.favourites).toEqual(['Quinn Haddad', 'Casey Novak']);
    await sim!.sendUi({ type: 'favourite', name: 'Quinn Haddad', on: false });
    expect(sim!.config.favourites).toEqual(['Casey Novak']);
  });

  it('send meeting-wide commands only after the page asked', async () => {
    const { zoom } = await start({ allow: true });
    await sim!.sendUi({ type: 'control', req: { action: 'lowerAllHands' }, from: 'web' });
    await until(() => last().counts.hands === 0);
    await sim!.sendUi({ type: 'control', req: { action: 'clearSpotlight' }, from: 'web' });
    await until(() => last().counts.spotlights === 0);
    expect(zoom.writes.map((w) => w.address)).toEqual(['/zoom/lowerAllHands', '/zoom/clearSpot']);
    expect(last().sent[0]).toMatchObject({ what: 'clear every spotlight', who: 'the web view' });
  });

  it('change the connection and listen on the new port', async () => {
    const { zoom } = await start();
    const listenPort = await freePort();
    zoom.target = { host: '127.0.0.1', port: listenPort };
    await sim!.sendUi({ type: 'connection', listenPort });
    expect(sim!.config.listenPort).toBe(listenPort);
    await until(() => last().meeting.connected && last().people.length > 0);
    await sim!.sendUi({ type: 'connection', host: 'not a host!' });
    expect(sim!.notifications.at(-1)?.text).toMatch(/not an IP address/);
    await sim!.sendUi({ type: 'connection', listenPort: 80 });
    expect(sim!.notifications.at(-1)?.text).toMatch(/1024 to 65535/);
  });

  it('say so in plain words when the listen port is taken', async () => {
    const { zoom } = await start();
    const s = createSocket('udp4');
    await new Promise<void>((r) => s.bind(0, () => r()));
    try {
      await sim!.sendUi({ type: 'connection', listenPort: s.address().port });
      await until(() => /already in use/.test(last().meeting?.error ?? ''));
      await until(() => sim!.status?.connection === 'disconnected');
    } finally {
      s.close();
    }
    expect(zoom.writes).toEqual([]);
  });

  it('asks for nothing and shows Setup with no address', async () => {
    sim = await startTestModule(mod, { config: { host: '', sendPort: 9090, listenPort: 1234, favourites: [], allowControls: false } });
    await sim.settle();
    expect(sim.status).toMatchObject({ connection: 'disconnected', text: 'Set the ZoomOSC address in Setup' });
    expect(sim.keys[0]).toMatchObject({ label: 'ZOOM', sublabel: 'SEE SETUP' });
    await sim.press(0);
    expect(last().view).toBe('setup');
  });
});
