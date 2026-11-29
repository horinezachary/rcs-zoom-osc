# ZoomOSC

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for Zoom meetings run through
ZoomOSC or ZoomISO, the Zoom apps that open a meeting to OSC control (ZoomISO also sends each participant out
as a separate video feed). It shows everyone in the meeting with their microphone, camera, raised hand,
spotlight and who is speaking, and with ZoomISO who is on each ISO output. The Stream Deck selects people and
mutes them, asks them to unmute, stops or asks for their camera, spotlights them and puts them on the next ISO
output.

- **Participants** (People on the strip): a tile per person with microphone, camera, hand, spotlight, role and
  the speaker marked. Show favourites, raised hands (in the order they went up) or everyone. Tap a tile to
  select someone; the side card has their state and buttons, and a star to make them a favourite.
- **Outputs**: ZoomISO's outputs with who is on each, the mode, resolution and state. Tap one to make it the
  next output on the output key; put the selected person on any output from the side card.
- **Meeting**: the meeting's state, the app and its licence, counts (people, live microphones, cameras, raised
  hands), who is spotlighted, the hosts and co-hosts, Lower all hands, Mute all and Clear spotlights (each asks
  first), and the commands sent from this unit.
- **Setup**: the address of the computer running the app, its receiving port, the port this unit listens on,
  what to set in the app, Allow controls and the favourites.

On a taller touchscreen (1920×1080) Participants shows more rows of larger tiles and the Meeting lists run
longer. The 1920×440 bar is unchanged.

The web view has the full participant list with search and groups (raised hands, spotlighted, hosts,
favourites, microphone live, camera off), buttons on every row, output assignment, the favourites list with
order, and Setup with a host name field.

## Stream Deck

| Key | Does |
| --- | --- |
| 1-10 | Participants in the key filter: favourites in their order (a favourite not in the meeting shows NOT HERE), raised hands in the order they went up, or everyone by name. Key 10 pages when there are more. Press to select, again to clear |
| 11 | Microphone of the selected person: MIC LIVE mutes them, MUTED asks them to unmute |
| 12 | Camera of the selected person: CAMERA ON stops it, CAMERA OFF asks them to start it |
| 13 | Spotlight the selected person (replacing any other spotlight) or take it off |
| 14 | MUTE ALL except hosts, co-hosts and the app's own account. Arms on the first press (PRESS AGAIN), acts on a second within 3 seconds |
| 15 | ZoomISO: put the selected person on output N (TO OUT N), then move on to the next output that is turned on |

Keys show what Zoom reports, not the last press. Colours: selected in the accent, spotlighted red, hand up
amber, speaking blue.

On a larger deck (an XL, 8×4, or a Stream Deck + XL, 9×4) every row but the last holds participants. The last
row starts with microphone, camera and spotlight, then LOWER HAND for the selected person and SHOW, which cycles
the key filter, and ends with MUTE ALL and the output key. This needs controller 0.21.0 or later; older
controllers show the 15-key layout.

The participant keys act on one press with Allow controls on, as the module plan has it. MUTE ALL is the one
that arms first. On the web view, Lower all hands, Mute all and Clear spotlights ask with a dialog.

## Zoom is the source of truth

Everything shown is read from the app and kept only in memory. Zoom IDs change every time someone joins, so
nothing about a participant is saved. State holds the key filter and page and the output the output key sends
to next; config holds the app's address and ports, the favourite names and the Allow controls switch, so named
saves carry exactly those. Starting, restoring a save, resuming after a power cut and reconnecting only read. A
command goes out only when someone presses a key or a button, and only with **Allow controls** on in Setup (off
by default).

Participant names are personal data. They show on the panel and the web view, but not in the logs: a log line
says "mute a participant (the panel keys)". Favourites are names the operator chose, so they are in config and
saves.

The app takes no login, so the module keeps no secrets.

## Setting up ZoomOSC or ZoomISO

ZoomOSC and ZoomISO send everything to one address and port. In the app's settings:

| Setting | Value |
| --- | --- |
| Transmission IP | this unit's address (Setup shows it) |
| Transmission Port | the port this unit listens on (1234 unless changed in Setup) |
| Receiving Port | the port the module sends to (9090 unless changed in Setup) |
| OSC Output Rate | Fastest Possible |

Only one program can hear the app at a time. If Companion uses the same app, turn on the Companion module's
OSC forwarding to pass the messages on to this unit, or run a second app. The Companion module needs ZoomOSC
4.2 or ZoomISO 2.0.6 and recommends the licensed builds; a second spotlight (Add spotlight) needs a licensed
build.

## What it reads and sends

OSC 1.0 over UDP. The module listens on one port and sends from it to the app's receiving port.

| | Messages |
| --- | --- |
| Reads | `/zoom/ping` every 2 s until the app answers, then every 5 s (16 s of silence is "not answering"); `/zoom/subscribe 2` only when the app's ping answer says it isn't sending everything yet; `/zoom/list` and `/zoom/getSpotOrder` once a meeting is running (the list again, at most twice, if fewer people arrive than the app reported); ZoomISO: `/zoom/getEngineState` and `/zoom/getOutputRouting` every 2 s |
| Heard | `/zoomosc/pong`, `meetingStatusChanged`, `listCleared`, `user/…` and `me/…` (`list`, `online`, `offline`, `mute`, `unMute`, `videoOn`, `videoOff`, `handRaised`, `handLowered`, `spotlightOn`, `spotlightOff`, `activeSpeaker`, `roleChanged`, `userNameChanged`), `spotOrder`, `engineState`, `outputRouting` |
| Commands | `/zoom/zoomID/mute`, `unMute`, `videoOn`, `videoOff`, `spot`, `addSpot`, `unSpot`, `lowerHand` with the Zoom ID; `/zoom/zoomID/outputISO` with the Zoom ID and output; `/zoom/allExcept/zoomID/mute` with the hosts, co-hosts and the app's own ID (or `/zoom/all/mute` when there are none); `/zoom/lowerAllHands`; `/zoom/clearSpot` |

The module does not send `/zoom/galTrackMode` (an app setting the operator may rely on elsewhere) and does
not read chat or the gallery order.

Caveats, all from the Companion module's source and help rather than a real app:

- **Zoom never forces an unmute or a camera on.** `unMute` and `videoOn` ask the participant; the keys change
  when they accept.
- **Mute all** leaves hosts and co-hosts on, because Zoom's own mute-all mutes co-hosts too.
- **ZoomISO doesn't push output changes**, so the module reads them every 2 seconds and right after it puts
  someone on an output.
- **ZoomOSC 5 and ZoomISO 3 send Zoom IDs in spot order as 64-bit integers**; the OSC reader handles both.
  Spot order after joining a meeting with people already spotlighted can come back empty (a known app issue).
- **A large meeting's list arrives as hundreds of UDP packets at once.** The module asks for a 4 MB receive
  buffer and asks for the list again if people are missing. The UIs get the 700 most relevant people (selected,
  hands, spotlights, speaker, favourites, hosts first); the web view's search asks the module for the rest.
- **Commands have only been tried against the simulator.** Ask before pointing a development build with Allow
  controls on at a real meeting.

## Develop

Node.js 22 or later, and a checkout of the main `rack-control-surface` repo, which holds the SDK until it is
published to npm.

```sh
# next to this folder: git clone …/rack-control-surface && cd rack-control-surface && npm install && npm run build
npm install            # links the SDK from ../rack-control-surface when it is there
npm test               # OSC, meeting and module tests against the simulator and the SDK's fake controller
npm run sim            # a simulated ZoomISO on 127.0.0.1:9090, sending to 127.0.0.1:1234, people moving on their own
npm run dev            # then set 127.0.0.1 in Setup (the ports are the defaults)
```

`npm run sim -- zoomosc` is ZoomOSC (no outputs), `crowd` a 300-person meeting, `lite` an unlicensed build,
`idle` not in a meeting for 10 seconds, `still` nobody moving. `RCS_ZOOM_SIM_PORT` and `RCS_ZOOM_SIM_TARGET`
(host:port) change its ports. `RCS_ZOOM_PING_MS`, `RCS_ZOOM_LOST_MS` and `RCS_ZOOM_ISO_MS` change the module's
timing.

## Releasing

Every merge to `master` (the default branch) is a release (`.github/workflows/release.yml`), versioned from the
PR title: `feat:` is a minor bump, `!:` or `BREAKING CHANGE` a major one, anything else a patch; `[skip release]`
skips it. The workflow tests, stamps the version into `module.json`, packs, signs and publishes
`zoom-osc-<version>.zip` and its `.sig` as a GitHub release here, where units find it through the module index
in [horinezachary/rcs-releases](https://github.com/horinezachary/rcs-releases).

It needs two Actions secrets:

- `RCS_SIGNING_KEY`: the module's private signing key, made with
  `node node_modules/@rcs/module-sdk/dist/pack-cli.js keygen`. Its public key is this module's entry in
  `index.json` in rcs-releases.
- `RCS_SOURCE_TOKEN`: a fine-grained token with Contents read-only on `rack-control-surface`, so the workflows
  can link the SDK from it. CI uses the tag in `package.json` `rcs.sdkRef`.

## Icon and colour

`assets/icon.svg` is a plain glyph (a video camera with a person in it), not Zoom's logo. The accent colour is
a blue close to Zoom's, darker in Light. Zoom is a trademark of Zoom Video Communications, Inc.; ZoomOSC and
ZoomISO are its products. This module is not made or endorsed by Zoom.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The module backend: views, keys, MUTE ALL arming, config and the messages its UIs send |
| `src/osc/osc.ts` | OSC 1.0 reader and writer (no sockets), written to be copied by other OSC modules |
| `src/zoom/client.ts` | The UDP connection: pings, reads, reconnects |
| `src/zoom/meeting.ts` | The meeting as the app reports it, in memory only |
| `src/zoom/control.ts` | The only code that builds commands |
| `src/sim/`, `src/sim-cli.ts` | A simulated ZoomOSC / ZoomISO in a meeting |
| `ui/index.html` | The panel UI |
| `web/index.html` | The web view's pages |
| `scripts/link-sdk.mjs` | Links `@rcs/*` from a main repo checkout |
