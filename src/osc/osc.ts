// A small OSC 1.0 reader and writer: enough for ZoomOSC and ZoomISO, and written so other OSC modules (QLab,
// X32, WING) can copy it. Nothing here opens a socket.
//
// Reading keeps each argument's type and turns a few into plain values:
//   i, f, d     numbers
//   h           a 64-bit integer as a plain number (ZoomOSC 5.0.1 and ZoomISO 3.0.7 send Zoom IDs that way in
//               gallery and spot order; they are far below 2^53, so the number is exact)
//   s, S        strings (UTF-8)
//   b           a Buffer
//   T, F        true and false
//   N, I        null
// Bundles are opened and every message in them returned in order.

export type OscType = 'i' | 'f' | 'd' | 'h' | 's' | 'S' | 'b' | 'T' | 'F' | 'N' | 'I' | 'c' | 't' | 'r' | 'm';
export type OscValue = number | string | boolean | Buffer | null;

export interface OscArg {
  type: OscType;
  value: OscValue;
}

export interface OscMessage {
  address: string;
  args: OscArg[];
}

/** An argument to send. A bare value gets its type: a string s, a whole number i, another number f, true T. */
export type OutArg = OscArg | string | number | boolean | Buffer;

export class OscError extends Error {}

const pad4 = (n: number) => (n + 3) & ~3;

function readString(buf: Buffer, at: number): [string, number] {
  let end = at;
  while (end < buf.length && buf[end] !== 0) end++;
  if (end >= buf.length) throw new OscError('string without an end');
  return [buf.toString('utf8', at, end), pad4(end + 1)];
}

function need(buf: Buffer, at: number, n: number): void {
  if (at + n > buf.length) throw new OscError('message ends early');
}

/** One message (not a bundle). */
export function decodeMessage(buf: Buffer): OscMessage {
  const [address, afterAddress] = readString(buf, 0);
  if (!address.startsWith('/')) throw new OscError('not an OSC address');
  if (afterAddress >= buf.length) return { address, args: [] };
  const [tags, start] = readString(buf, afterAddress);
  if (!tags.startsWith(',')) return { address, args: [] }; // very old senders leave the type tags out
  let at = start;
  const args: OscArg[] = [];
  for (const t of tags.slice(1)) {
    switch (t) {
      case 'i':
        need(buf, at, 4);
        args.push({ type: 'i', value: buf.readInt32BE(at) });
        at += 4;
        break;
      case 'f':
        need(buf, at, 4);
        args.push({ type: 'f', value: buf.readFloatBE(at) });
        at += 4;
        break;
      case 'd':
        need(buf, at, 8);
        args.push({ type: 'd', value: buf.readDoubleBE(at) });
        at += 8;
        break;
      case 'h':
      case 't':
        need(buf, at, 8);
        args.push({ type: t, value: Number(buf.readBigInt64BE(at)) });
        at += 8;
        break;
      case 's':
      case 'S': {
        const [s, next] = readString(buf, at);
        args.push({ type: t, value: s });
        at = next;
        break;
      }
      case 'b': {
        need(buf, at, 4);
        const n = buf.readInt32BE(at);
        if (n < 0) throw new OscError('blob with a negative size');
        need(buf, at + 4, n);
        args.push({ type: 'b', value: Buffer.from(buf.subarray(at + 4, at + 4 + n)) });
        at = pad4(at + 4 + n);
        break;
      }
      case 'c':
      case 'r':
      case 'm':
        need(buf, at, 4);
        args.push({ type: t, value: buf.readUInt32BE(at) });
        at += 4;
        break;
      case 'T':
        args.push({ type: 'T', value: true });
        break;
      case 'F':
        args.push({ type: 'F', value: false });
        break;
      case 'N':
      case 'I':
        args.push({ type: t, value: null });
        break;
      case '[':
      case ']':
        break; // arrays: their members are read as plain arguments
      default:
        throw new OscError(`unknown type tag ${t}`);
    }
  }
  return { address, args };
}

/** Every message in a packet: one message, or all of a bundle's (nested bundles too), in order. */
export function decodePacket(buf: Buffer, depth = 0): OscMessage[] {
  if (buf.length >= 16 && buf.toString('ascii', 0, 8) === '#bundle\0') {
    if (depth > 8) throw new OscError('bundles nested too deep');
    const out: OscMessage[] = [];
    let at = 16; // "#bundle\0" and the time tag
    while (at + 4 <= buf.length) {
      const n = buf.readInt32BE(at);
      if (n <= 0 || at + 4 + n > buf.length) throw new OscError('bundle element with a bad size');
      out.push(...decodePacket(buf.subarray(at + 4, at + 4 + n), depth + 1));
      at += 4 + n;
    }
    return out;
  }
  return [decodeMessage(buf)];
}

function writeString(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  const out = Buffer.alloc(pad4(b.length + 1));
  b.copy(out);
  return out;
}

function typed(a: OutArg): OscArg {
  if (typeof a === 'string') return { type: 's', value: a };
  if (typeof a === 'number') return { type: Number.isInteger(a) ? 'i' : 'f', value: a };
  if (typeof a === 'boolean') return { type: a ? 'T' : 'F', value: a };
  if (Buffer.isBuffer(a)) return { type: 'b', value: a };
  return a;
}

export function encodeMessage(address: string, args: OutArg[] = []): Buffer {
  if (!address.startsWith('/')) throw new OscError('an OSC address starts with /');
  const list = args.map(typed);
  const parts: Buffer[] = [writeString(address), writeString(',' + list.map((a) => a.type).join(''))];
  for (const a of list) {
    const v = a.value;
    switch (a.type) {
      case 'i': {
        const b = Buffer.alloc(4);
        b.writeInt32BE(Number(v));
        parts.push(b);
        break;
      }
      case 'f': {
        const b = Buffer.alloc(4);
        b.writeFloatBE(Number(v));
        parts.push(b);
        break;
      }
      case 'd': {
        const b = Buffer.alloc(8);
        b.writeDoubleBE(Number(v));
        parts.push(b);
        break;
      }
      case 'h':
      case 't': {
        const b = Buffer.alloc(8);
        b.writeBigInt64BE(BigInt(Math.trunc(Number(v))));
        parts.push(b);
        break;
      }
      case 's':
      case 'S':
        parts.push(writeString(String(v)));
        break;
      case 'b': {
        const data = Buffer.isBuffer(v) ? v : Buffer.alloc(0);
        const b = Buffer.alloc(4 + pad4(data.length));
        b.writeInt32BE(data.length);
        data.copy(b, 4);
        parts.push(b);
        break;
      }
      case 'T':
      case 'F':
      case 'N':
      case 'I':
        break;
      default:
        throw new OscError(`can't write type ${a.type}`);
    }
  }
  return Buffer.concat(parts);
}

/** A bundle of messages, sent "now" (time tag 1). */
export function encodeBundle(messages: Buffer[]): Buffer {
  const head = Buffer.alloc(16);
  head.write('#bundle\0', 0, 'ascii');
  head.writeUInt32BE(0, 8);
  head.writeUInt32BE(1, 12);
  return Buffer.concat([head, ...messages.flatMap((m) => {
    const n = Buffer.alloc(4);
    n.writeInt32BE(m.length);
    return [n, m];
  })]);
}

/** An argument as a number: ints, floats, 64-bit, true/false as 1/0, and numeric strings. NaN when it isn't one. */
export function num(a: OscArg | undefined): number {
  if (!a) return NaN;
  if (typeof a.value === 'number') return a.value;
  if (typeof a.value === 'boolean') return a.value ? 1 : 0;
  if (typeof a.value === 'string' && a.value.trim() !== '') return Number(a.value);
  return NaN;
}

export function str(a: OscArg | undefined): string {
  if (!a || a.value === null || a.value === undefined) return '';
  if (Buffer.isBuffer(a.value)) return '';
  return String(a.value);
}
