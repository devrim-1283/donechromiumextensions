import type { ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'cross-spawn';

export class NotInstalled extends Error {}

const ENDINGS = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];

/** Only from folders with a full path: a conversation can belong to a folder with untrusted files in it. */
export function findProgram(name: string, path = process.env['PATH'] ?? ''): string {
  const folders = path.split(delimiter).filter(isAbsolute);
  const found = folders.flatMap((folder) => ENDINGS.map((ending) => join(folder, name + ending))).find(isFile);
  if (!found) throw new NotInstalled(`${name} is not installed.`);
  return found;
}
/** For the shell that starts .cmd files on Windows, which else looks for node in the current folder first. */
export function safeEnv(): NodeJS.ProcessEnv {
  const PATH = (process.env['PATH'] ?? '').split(delimiter).filter(isAbsolute).join(delimiter);
  return { ...process.env, PATH, NoDefaultCurrentDirectoryInExePath: '1' };
}
const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** The part that matters first, then everything else the agent asked for, so that nothing is approved unseen. */
export const MAX_ASK = 100_000;
export function inputText(input: Record<string, unknown>, main: string[]): string {
  const key = main.find((k) => typeof input[k] === 'string');
  const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
  const rest = Object.entries(input).filter(([k]) => k !== key).map(([k, v]) => `${k}: ${text(v)}`);
  // Short settings must not hide below a long text.
  const first = key === undefined ? [] : [text(input[key])];
  if (first[0] && first[0].length > 400) rest.push(...first.splice(0));
  return [...first, ...rest.sort((a, b) => a.length - b.length)].join('\n');
}

/** A program that talks JSON, one message per line. */
export class JsonProcess {
  readonly done: Promise<number>;
  private readonly child: ChildProcess;
  private errors = '';

  constructor(program: string, args: string[], cwd: string, onMessage: (msg: Record<string, unknown>) => void) {
    if (!existsSync(cwd)) throw new Error(`The folder of this conversation is gone: ${cwd}`);
    // cross-spawn finds .cmd files on Windows and quotes for them.
    this.child = spawn(findProgram(program), args, { cwd, env: safeEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.done = new Promise((resolve, reject) => {
      this.child.on('error', reject);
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
