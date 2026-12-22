import type { Readable, Writable } from 'node:stream';

/** Native messaging frames: a 32-bit little-endian length, then UTF-8 JSON. */
export class FrameReader {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly onMessage: (msg: unknown) => void) {}

  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    for (let frame = this.next(); frame; frame = this.next()) {
      this.onMessage(JSON.parse(frame.toString('utf8')));
    }
  }

  private next(): Buffer | undefined {
    if (this.size < 4) return undefined;
    // Joining only once the length is known keeps large screenshots linear.
    if (this.chunks[0]!.length < 4) this.join();
    const need = 4 + this.chunks[0]!.readUInt32LE(0);
    if (this.size < need) return undefined;
    this.join();
    const all = this.chunks[0]!;
    this.chunks = all.length > need ? [all.subarray(need)] : [];
    this.size -= need;
    return all.subarray(4, need);
  }

  private join(): void {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
  }
}

export function writeFrame(out: Writable, msg: unknown): void {
  const body = Buffer.from(JSON.stringify(msg));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  out.write(Buffer.concat([head, body]));
}

export function readLines(input: Readable, onLine: (line: string) => void): void {
  let pending: string[] = [];
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    const parts = chunk.split('\n');
    pending.push(parts[0]!);
    for (const part of parts.slice(1)) {
      const line = pending.join('');
      pending = [part];
      if (line) onLine(line);
    }
  });
}
