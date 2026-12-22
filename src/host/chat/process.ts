import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { spawn } from 'cross-spawn';

export class NotInstalled extends Error {}

/** A program that talks JSON, one message per line. */
export class JsonProcess {
  readonly done: Promise<number>;
  private readonly child: ChildProcess;
  private errors = '';

  constructor(program: string, args: string[], cwd: string, onMessage: (msg: Record<string, unknown>) => void) {
    if (!existsSync(cwd)) throw new Error(`The folder of this conversation is gone: ${cwd}`);
    // cross-spawn finds .cmd files on Windows and quotes for them.
    this.child = spawn(program, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.done = new Promise((resolve, reject) => {
      this.child.on('error', (e: NodeJS.ErrnoException) => reject(e.code === 'ENOENT' ? new NotInstalled(`${program} is not installed.`) : e));
      this.child.on('close', (code) => resolve(code ?? 1));
    });
    this.done.catch(() => undefined);
    this.child.stdin!.on('error', () => undefined);
    this.child.stderr!.on('data', (d: Buffer) => (this.errors = (this.errors + d.toString()).slice(-2000)));
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      const msg = parse(line);
      if (msg) onMessage(msg);
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }
  /** The last thing it complained about. */
  get complaint(): string {
    return this.errors.trim().split('\n').at(-1) ?? '';
  }
  send(msg: object): void {
    this.child.stdin!.write(`${JSON.stringify(msg)}\n`);
  }
  end(): void {
    this.child.stdin!.end();
  }
  kill(): void {
    this.child.kill();
  }
}

export function parse(line: string): Record<string, unknown> | undefined {
  try {
    const msg: unknown = JSON.parse(line);
    return msg && typeof msg === 'object' ? (msg as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export const folderName = (path: string) => (path === homedir() ? '~' : (path.split(/[\\/]/).filter(Boolean).at(-1) ?? path));
