// The only code that builds commands for ZoomOSC and ZoomISO. Everything else the module sends is a read (ping,
// subscribe, list, getSpotOrder, getOutputRouting, getEngineState). The module calls this only for an operator's
// action with Allow controls on.
//
// Paths, from the Companion module (createCommand in its action-utils.ts):
//   /zoom/zoomID/mute [i id]            mute; unMute asks the participant to unmute (Zoom never forces it)
//   /zoom/zoomID/videoOn|videoOff       videoOn asks the participant to start their camera
//   /zoom/zoomID/spot                   spotlight this one person, replacing any others
//   /zoom/zoomID/addSpot                add a spotlight (licensed builds)
//   /zoom/zoomID/unSpot                 take the spotlight away
//   /zoom/zoomID/lowerHand
//   /zoom/zoomID/outputISO [i id] [i n] ZoomISO: put the participant on output n
//   /zoom/allExcept/zoomID/mute [ids]   mute everyone except these
//   /zoom/all/mute                      mute everyone (the app's own account and the host are left alone)
//   /zoom/lowerAllHands, /zoom/clearSpot

import type { OutArg } from '../osc/osc.js';
import type { ControlRequest } from '../shared.js';
import type { Meeting } from './meeting.js';

export interface Command {
  address: string;
  args: OutArg[];
}

export class ControlError extends Error {}

const int = (n: number): OutArg => ({ type: 'i', value: n });

/** Checks a request against what the module knows of the meeting, and returns the OSC to send. Throws a
 *  ControlError in plain words when it can't be sent. */
export function commandFor(m: Meeting, req: ControlRequest): Command {
  if (!m.inMeeting) throw new ControlError('Not sent: the app is not in a meeting.');
  const person = (id: number) => {
    const p = m.people.get(id);
    if (!p) throw new ControlError('Not sent: that participant has left the meeting.');
    return p;
  };
  switch (req.action) {
    case 'mute':
      person(req.id);
      return { address: `/zoom/zoomID/${req.value ? 'mute' : 'unMute'}`, args: [int(req.id)] };
    case 'video':
      person(req.id);
      return { address: `/zoom/zoomID/${req.value ? 'videoOn' : 'videoOff'}`, args: [int(req.id)] };
    case 'spotlight':
      person(req.id);
      if (req.value && req.add && m.pro === false) throw new ControlError('Not sent: adding a second spotlight needs a licensed ZoomOSC or ZoomISO.');
      return { address: `/zoom/zoomID/${req.value ? (req.add ? 'addSpot' : 'spot') : 'unSpot'}`, args: [int(req.id)] };
    case 'lowerHand':
      person(req.id);
      return { address: '/zoom/zoomID/lowerHand', args: [int(req.id)] };
    case 'output': {
      person(req.id);
      if (m.app !== 'ZoomISO') throw new ControlError('Not sent: outputs need ZoomISO.');
      if (!m.outputs.some((o) => o.number === req.output)) throw new ControlError(`Not sent: ZoomISO has no output ${req.output}.`);
      return { address: '/zoom/zoomID/outputISO', args: [int(req.id), int(req.output)] };
    }
    case 'muteAll': {
      // Hosts, co-hosts and the app's own account keep their microphones, so the producer and presenter can
      // still talk. Mute-all in Zoom mutes co-hosts too, which is why the Companion module lists them.
      const keep = [...m.people.values()].filter((p) => p.me || p.role === 'host' || p.role === 'cohost').map((p) => int(p.id));
      return keep.length ? { address: '/zoom/allExcept/zoomID/mute', args: keep } : { address: '/zoom/all/mute', args: [] };
    }
    case 'lowerAllHands':
      return { address: '/zoom/lowerAllHands', args: [] };
    case 'clearSpotlight':
      return { address: '/zoom/clearSpot', args: [] };
  }
}

/** A short description for the log and the confirmation, in plain words. Names stay out of the log. */
export function describe(req: ControlRequest, name?: string): string {
  const who = name ?? 'a participant';
  switch (req.action) {
    case 'mute':
      return req.value ? `mute ${who}` : `ask ${who} to unmute`;
    case 'video':
      return req.value ? `ask ${who} to start their camera` : `stop ${who}'s camera`;
    case 'spotlight':
      return req.value ? `${req.add ? 'add a spotlight on' : 'spotlight'} ${who}` : `take the spotlight off ${who}`;
    case 'lowerHand':
      return `lower ${who}'s hand`;
    case 'output':
      return `put ${who} on output ${req.output}`;
    case 'muteAll':
      return 'mute everyone except hosts and co-hosts';
    case 'lowerAllHands':
      return 'lower every raised hand';
    case 'clearSpotlight':
      return 'clear every spotlight';
  }
}

/** A control request from a UI, checked field by field. */
export function requestOf(r: any): ControlRequest | null {
  const id = Number(r?.id);
  const okId = Number.isInteger(id) && id >= 0 && id < 2 ** 53;
  const value = !!r?.value;
  switch (r?.action) {
    case 'mute':
    case 'video':
      return okId ? { action: r.action, id, value } : null;
    case 'spotlight':
      return okId ? { action: 'spotlight', id, value, ...(r.add ? { add: true } : {}) } : null;
    case 'lowerHand':
      return okId ? { action: 'lowerHand', id } : null;
    case 'output': {
      const output = Number(r.output);
      return okId && Number.isInteger(output) && output >= 1 && output <= 512 ? { action: 'output', id, output } : null;
    }
    case 'muteAll':
    case 'lowerAllHands':
    case 'clearSpotlight':
      return { action: r.action };
  }
  return null;
}
