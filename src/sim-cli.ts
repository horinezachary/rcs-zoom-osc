// Starts a simulated ZoomISO (or ZoomOSC) app in a meeting, for development. Nothing here talks to Zoom.
//
//   npm run sim                  ZoomISO on 127.0.0.1:9090, sending to 127.0.0.1:1234, people acting on their own
//   npm run sim -- zoomosc       ZoomOSC instead (no outputs)
//   npm run sim -- crowd         a 300-person meeting
//   npm run sim -- lite          an unlicensed build
//   npm run sim -- idle          not in a meeting (the meeting starts 10 seconds later)
//   npm run sim -- still         nobody moves: good for screenshots
//
// Then in Setup: ZoomOSC address 127.0.0.1, its receiving port 9090, listen port 1234 (the defaults).
// RCS_ZOOM_SIM_PORT, RCS_ZOOM_SIM_TARGET (host:port) change the ports.
import { ZoomOscSimulator } from './sim/zoomosc.js';

const args = new Set(process.argv.slice(2));
const [tHost, tPort] = (process.env.RCS_ZOOM_SIM_TARGET ?? '127.0.0.1:1234').split(':');
const sim = new ZoomOscSimulator({
  app: args.has('zoomosc') ? 'ZoomOSC' : 'ZoomISO',
  pro: !args.has('lite'),
  live: !args.has('still'),
  crowd: args.has('crowd') ? 300 : 0,
  inMeeting: !args.has('idle'),
  target: { host: tHost || '127.0.0.1', port: Number(tPort) || 1234 }
});
const port = await sim.listen(Number(process.env.RCS_ZOOM_SIM_PORT ?? 9090), process.env.RCS_ZOOM_SIM_HOST ?? '127.0.0.1');
console.log(`${sim.app} ${sim.version} listening on 127.0.0.1:${port}, sending to ${sim.target.host}:${sim.target.port}, ${sim.people.size} people`);
if (args.has('idle')) setTimeout(() => (sim.joinMeeting(), console.log('Joined the meeting')), 10_000);

const stop = async () => {
  await sim.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
