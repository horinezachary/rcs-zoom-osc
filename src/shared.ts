// Types shared by the backend, the simulator and the tests. The UIs are plain JS and read the same shapes from
// the snapshot message.

export type Role = 'host' | 'cohost' | 'participant';
export type App = 'ZoomOSC' | 'ZoomISO' | '';
export type Engine = 'none' | 'disabled' | 'standby' | 'enabled' | 'unknown';

export interface Participant {
  /** Zoom's id for this person in this meeting. It changes every time they join, so it is never saved. */
  id: number;
  name: string;
  role: Role;
  /** Microphone: live, muted, or not known yet (only a name has arrived). */
  mic: 'live' | 'muted' | 'unknown';
  camera: boolean | null;
  hand: boolean;
  spotlight: boolean;
  /** The ZoomOSC or ZoomISO app's own account in the meeting. */
  me: boolean;
  /** Milliseconds since the epoch: when they joined (or when the module first heard of them). */
  joined: number;
  /** When the hand went up, for the raised-hands order. */
  handSince: number | null;
}

export interface IsoOutput {
  /** ZoomISO's output number, from 1. */
  number: number;
  name: string;
  enabled: boolean;
  /** ZoomISO's selection mode: Participant, Gallery Position, Spotlight, Active Speaker, and so on. */
  mode: string;
  /** The Zoom ID (Participant mode) or position the output follows. */
  selection: number;
  resolution: string;
  status: string;
  /** Who is on it now, when the module can tell. */
  who: { id: number; name: string } | null;
}

export interface MeetingView {
  /** Something arrived from the app in the last few pings. */
  connected: boolean;
  app: App;
  version: string;
  /** Licensed (Pro) build. Null until the first answer. */
  pro: boolean | null;
  inMeeting: boolean;
  status: number;
  statusText: string;
  participants: Participant[];
  /** Zoom ID of the active speaker, -1 for none. */
  speaker: number;
  outputs: IsoOutput[];
  engine: Engine;
  /** The app's gallery tracking mode as its ping answer reports it (1 is Zoom ID). Shown on the Meeting view only. */
  galleryTracking: number | null;
  /** Milliseconds since the epoch of the last message from the app, 0 for never. */
  lastHeard: number;
  /** The address the last message came from. */
  heardFrom: string;
  /** A plain sentence when the module can't listen or send. */
  error: string;
}

/** What an operator can ask for. src/zoom/control.ts turns these into OSC, and is the only code that does. */
export type ControlRequest =
  | { action: 'mute'; id: number; value: boolean }
  | { action: 'video'; id: number; value: boolean }
  | { action: 'spotlight'; id: number; value: boolean; add?: boolean }
  | { action: 'lowerHand'; id: number }
  | { action: 'output'; id: number; output: number }
  | { action: 'muteAll' }
  | { action: 'lowerAllHands' }
  | { action: 'clearSpotlight' };

export const MEETING_STATUS: Record<number, string> = {
  0: 'Not in a meeting',
  1: 'Connecting',
  2: 'Waiting for the host',
  3: 'In the meeting',
  4: 'Leaving',
  5: 'Reconnecting',
  6: 'Could not join',
  7: 'Meeting ended',
  8: 'In the meeting',
  9: 'Another meeting is running',
  10: 'In the waiting room',
  12: 'Moved to panelist',
  13: 'Moved to attendee',
  14: 'In a breakout room',
  15: 'Back from a breakout room',
  16: 'Backstage',
  17: 'Back from backstage'
};
