import { readdirSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { addressOf, isDead, removeFile } from '../shared/channel.ts';
import { readLines } from '../shared/framing.ts';
import { RUN_DIR } from '../shared/paths.ts';
import type { BrowserInfo, HostMessage, Reply, Request, SessionRef } from '../shared/protocol.ts';

const CONNECT_WAIT_MS = 4000;

const NOT_CONNECTED = `No browser is connected.
1. The browser must be running with the Chromium MCP extension loaded.
2. The extension must be switched on: click its toolbar icon.
Run "npx @donedynamics/chromium-mcp doctor" in a terminal to see what is missing.`;

interface Pending {
  resolve: (r: Reply) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface CallOptions {
  timeoutMs?: number;
}

/** One connection to one native host, which stands for one browser profile. */
class HostLink {
  browser: BrowserInfo | undefined;
  private pending = new Map<number, Pending>();

  constructor(
    readonly socket: Socket,
    onClose: () => void,
  ) {
    readLines(socket, (line) => this.onMessage(JSON.parse(line) as HostMessage));
    socket.on('close', () => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('The browser disconnected during this call.'));
      }
      this.pending.clear();
      onClose();
    });
  }

  send(req: Request, timeoutMs: number): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        reject(new Error(`The browser did not answer "${req.method}" in ${timeoutMs / 1000} s.`));
      }, timeoutMs);
      this.pending.set(req.id, { resolve, reject, timer });
      this.socket.write(JSON.stringify(req) + '\n');
    });
  }

  private onMessage(msg: HostMessage): void {
    if (msg.t === 'browser') {
      this.browser = msg.browser;
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result ?? { text: 'ok' });
    else p.reject(new Error(msg.error ?? 'Unknown browser error'));
  }
}

/** One conversation of the program behind this server. */
export type Caller = Pick<Bridge, 'session' | 'call' | 'browsers' | 'select'>;

export class Bridge {
  private opening = new Map<string, Promise<void>>();
  private links = new Map<string, HostLink>();
  private nextId = 1;
  private selected = process.env['CHROMIUM_MCP_BROWSER'];

  constructor(readonly session: SessionRef) {}

  async browsers(): Promise<{ info: BrowserInfo; selected: boolean }[]> {
    const end = Date.now() + 1500;
    do await this.refresh();
    while (!this.live().length && Date.now() < end && (await pause(100)));
    const live = this.live();
    const chosen = this.match(live);
    return live.map((l) => ({ info: l.browser!, selected: l === chosen }));
  }

  async select(query: string): Promise<BrowserInfo> {
    await this.refresh();
    const found = this.live().filter((l) => matches(l.browser!, query));
    if (found.length !== 1) {
      throw new Error(`"${query}" matches ${found.length} browsers. Use the id from the browser list.`);
    }
    this.selected = found[0]!.browser!.id;
    return found[0]!.browser!;
  }

  /** The same connection, for one conversation: several can call at the same time. */
  as(run: string | undefined): Caller {
    const session = { ...this.session, run };
    return {
      session,
      call: (method, params, opts) => this.call(method, params, opts, session),
      browsers: () => this.browsers(),
      select: (query) => this.select(query),
    };
  }

  async call(method: string, params: Record<string, unknown>, opts: CallOptions = {}, session = this.session): Promise<Reply> {
    const link = await this.link();
    const req: Request = { t: 'req', id: this.nextId++, method, params, session };
    return link.send(req, opts.timeoutMs ?? 60_000);
  }

  close(): void {
    for (const l of this.links.values()) l.socket.destroy();
  }

  private live(): HostLink[] {
    return [...this.links.values()].filter((l) => l.browser);
  }

  private match(live: HostLink[]): HostLink | undefined {
    if (this.selected) return live.find((l) => matches(l.browser!, this.selected!));
    return live.length === 1 ? live[0] : undefined;
  }

  private async link(): Promise<HostLink> {
    const deadline = Date.now() + CONNECT_WAIT_MS;
    // The extension reconnects by itself after an update or a crash, so wait briefly.
    for (;;) {
      await this.refresh();
      const live = this.live();
      const link = this.match(live);
      if (link) return link;
      if (live.length > 1 && !this.selected) throw new Error(this.ambiguous(live));
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const live = this.live();
    throw new Error(live.length ? this.ambiguous(live) : NOT_CONNECTED);
  }

  private ambiguous(live: HostLink[]): string {
    const list = live.map((l) => `- ${l.browser!.id.slice(0, 8)} ${l.browser!.name} ${l.browser!.label}`);
    return `Choose a browser first with the browser tool (action "select"):\n${list.join('\n')}`;
  }

  private async refresh(): Promise<void> {
    let files: string[] = [];
    try {
      files = readdirSync(RUN_DIR).filter((f) => f.endsWith('.sock'));
    } catch {
      return;
    }
    await Promise.all(files.filter((f) => !this.links.has(f)).map((f) => this.openOnce(f)));
  }

  /** Calls that start together share one connection. */
  private openOnce(file: string): Promise<void> {
    const running = this.opening.get(file) ?? this.open(file).finally(() => this.opening.delete(file));
    this.opening.set(file, running);
    return running;
  }

  private open(file: string): Promise<void> {
    const path = join(RUN_DIR, file);
    const address = addressOf(path);
    if (!address) return Promise.resolve();
    return new Promise((resolve) => {
      const socket = connect(address);
      socket.once('error', (e: NodeJS.ErrnoException) => {
        if (isDead(e.code)) removeFile(path);
        resolve();
      });
      socket.once('connect', () => {
        const link = new HostLink(socket, () => this.links.delete(file));
        this.links.set(file, link);
        socket.on('error', () => socket.destroy());
        waitFor(() => link.browser !== undefined, 1000).then(resolve, resolve);
      });
    });
  }
}

async function pause(ms: number): Promise<true> {
  await new Promise((r) => setTimeout(r, ms));
  return true;
}

function matches(b: BrowserInfo, query: string): boolean {
  const q = query.toLowerCase();
  return b.id.startsWith(q) || b.label.toLowerCase() === q || b.name.toLowerCase() === q;
}

async function waitFor(done: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
}
