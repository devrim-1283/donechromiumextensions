import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ChatInfo, ChatItem, ChatRef } from '../../shared/protocol.ts';
import { folderName, inputText, JsonProcess, NotInstalled, parse } from './process.ts';
import type { Conversation, Driver, View } from './view.ts';

const HOME = process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude');
const MAX_LISTED = 60;
/** Asking wins over what the user allows in the terminal: a message from the browser must not run anything unseen. */
const ASK_FIRST = JSON.stringify({
  permissions: { ask: ['Bash', 'PowerShell', 'Monitor', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'CronCreate', 'RemoteTrigger', 'mcp__*'] },
  sandbox: { autoAllowBashIfSandboxed: false },
});
const TAIL = 64 * 1024;
const HISTORY = 3 * 1024 * 1024;

type Line = Record<string, unknown>;
interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
}
interface Registered {
  pid: number;
  sessionId: string;
  name?: string;
  status?: string;
}
interface File {
  path: string;
  id: string;
  at: number;
}

/** Claude Code keeps each conversation in a file, and continues it with --resume. */
export class ClaudeDriver implements Driver {
  private running = new Set<ClaudeConversation>();

  async list(): Promise<ChatInfo[]> {
    const files = transcripts().sort((a, b) => b.at - a.at).slice(0, MAX_LISTED);
    const windows = registered();
    const infos = await Promise.all(files.map(async (f) => ({ f, about: about(await tail(f.path, TAIL)) })));
    return infos
      .filter(({ about }) => about.cwd)
      .map(({ f, about }) => {
        const w = windows.get(f.id);
        return { agent: 'claude' as const, id: f.id, title: w?.name ?? about.title, folder: folderName(about.cwd), at: f.at, elsewhere: elsewhere(w) };
      });
  }

  async open(ref: ChatRef, view: View): Promise<Conversation> {
    const file = transcripts().find((f) => f.id === ref.id);
    if (!file) throw new Error('This conversation no longer exists.');
    const conversation = new ClaudeConversation(file.path, ref.id, view);
    await conversation.refresh();
    this.running.add(conversation);
    return conversation;
  }

  async close(): Promise<void> {
    for (const c of this.running) c.kill();
  }
}

function transcripts(): File[] {
  const root = join(HOME, 'projects');
  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    throw new NotInstalled('claude is not installed.');
  }
  return projects.flatMap((project) => filesIn(join(root, project)));
}

function filesIn(folder: string): File[] {
  try {
    return readdirSync(folder)
      .filter((name) => /^[0-9a-f-]{36}\.jsonl$/.test(name))
      .map((name) => ({ path: join(folder, name), id: name.slice(0, 36), at: statSync(join(folder, name)).mtimeMs }));
  } catch {
    return [];
  }
}

/** Claude Code windows that are open now. */
function registered(): Map<string, Registered> {
  const folder = join(HOME, 'sessions');
  const out = new Map<string, Registered>();
  try {
    for (const name of readdirSync(folder)) {
      const r = name.endsWith('.json') && (parse(readFileSync(join(folder, name), 'utf8')) as unknown as Registered | undefined);
      if (r && isAlive(r.pid)) out.set(r.sessionId, r);
    }
  } catch {
    // Older versions have no such folder.
  }
  return out;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const elsewhere = (r: Registered | undefined) => (r ? (r.status === 'busy' ? 'busy' : 'idle') : undefined);

async function tail(path: string, bytes: number): Promise<Line[]> {
  const file = await open(path);
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await file.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    // The first line is cut off unless the file was read from its start.
    return (start ? lines.slice(1) : lines).map(parse).filter((l) => l !== undefined);
  } finally {
    await file.close();
  }
}

function about(lines: Line[]): { title: string; cwd: string } {
  const last = (key: string) => lines.findLast((l) => typeof l[key] === 'string')?.[key] as string | undefined;
  return { title: last('customTitle') ?? last('aiTitle') ?? last('summary') ?? last('lastPrompt') ?? '', cwd: last('cwd') ?? '' };
}

/** Notes that Claude Code adds to messages are not part of what was said. */
const visible = (text: string) => text.replace(/<(system-reminder|local-command-caveat|command-message)>[^]*?<\/\1>/g, '').trim();
const NOTICE = /^<(task-notification|local-command-stdout|bash-|user-memory)/;

export function toItems(lines: Line[]): ChatItem[] {
  const items = new Map<string, ChatItem>();
  for (const line of lines) if (!line['isMeta'] && !line['isSidechain']) addLine(items, line);
  return [...items.values()];
}

function addLine(items: Map<string, ChatItem>, line: Line): void {
  if (line['type'] !== 'user' && line['type'] !== 'assistant') return;
  const { content } = (line['message'] ?? {}) as { content?: string | Block[] };
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (content ?? []);
  blocks.forEach((b, i) => addBlock(items, b, `${String(line['uuid'])}:${i}`, line['type'] === 'user' ? 'user' : 'agent'));
}

function addBlock(items: Map<string, ChatItem>, b: Block, id: string, role: 'user' | 'agent'): void {
  if (b.type === 'tool_use') items.set(b.id!, { id: b.id!, role: 'tool', text: describe(b.name, b.input), state: 'running' });
  const tool = b.type === 'tool_result' && items.get(b.tool_use_id!);
  if (tool) tool.state = b.is_error ? 'failed' : 'done';
  const text = b.type === 'text' ? commandOf(visible(b.text ?? '')) : '';
  if (text && !NOTICE.test(text)) items.set(id, { id, role, text });
}

/** A slash command is stored as tags. */
function commandOf(text: string): string {
  const name = /<command-name>(.*?)<\/command-name>/.exec(text)?.[1];
  return name ? `${name} ${/<command-args>([^]*?)<\/command-args>/.exec(text)?.[1] ?? ''}`.trim() : text;
}

const MAIN = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'skill'];
function describe(name = '', input: Record<string, unknown> = {}): string {
  const main = MAIN.map((k) => input[k]).find((v) => typeof v === 'string');
  return main ? `${name}: ${String(main)}` : name;
}

interface Control {
  type?: string;
  subtype?: string;
  request_id?: string;
  request?: { subtype?: string; tool_name?: string; input?: Record<string, unknown> };
  slash_commands?: string[];
  is_error?: boolean;
  result?: string;
}

class ClaudeConversation implements Conversation {
  private child: JsonProcess | undefined;
  private cwd = '';
  private stamp = '';
  private asks = new Map<string, Record<string, unknown>>();

  constructor(
    private readonly path: string,
    private readonly id: string,
    private readonly view: View,
  ) {}

  async refresh(): Promise<void> {
    const window = registered().get(this.id);
    this.view.setState({ elsewhere: window && window.pid !== this.child?.pid ? elsewhere(window) : undefined });
    const { size, mtimeMs } = statSync(this.path);
    if (`${size}:${mtimeMs}` === this.stamp) return;
    this.stamp = `${size}:${mtimeMs}`;
    const lines = await tail(this.path, HISTORY);
    const { title, cwd } = about(lines);
    this.cwd = cwd || this.cwd;
    this.view.setState({ title: window?.name ?? (title || this.view.state.title), folder: folderName(this.cwd) });
    this.view.replace(toItems(lines));
  }

  async send(text: string): Promise<void> {
    await this.refresh();
    if (this.view.state.elsewhere === 'busy') throw new Error('This conversation is working in another window. Wait until it is done.');
    const watch = setInterval(() => void this.refresh().catch(() => undefined), 500);
    let failure = '';
    const args = ['-p', '--resume', this.id, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio', '--permission-mode', 'default', '--settings', ASK_FIRST];
    const child = new JsonProcess('claude', args, this.cwd, (msg) => {
      const m = msg as Control;
      if (m.type === 'result' && m.is_error) failure = m.result ?? 'Claude Code reported an error.';
      this.onMessage(child, m);
    });
    this.child = child;
    try {
      child.send({ type: 'user', message: { role: 'user', content: text } });
      const code = await child.done;
      if (failure || code) throw new Error(failure || child.complaint || `Claude Code ended with code ${code}.`);
    } finally {
      clearInterval(watch);
      this.child = undefined;
      for (const ask of this.asks.keys()) this.view.answered(ask);
      this.asks.clear();
      await this.refresh().catch(() => undefined);
    }
  }

  private onMessage(child: JsonProcess, m: Control): void {
    if (m.type === 'system' && m.slash_commands) this.view.setState({ commands: m.slash_commands });
    if (m.type === 'result') child.end();
    if (m.type === 'control_request') this.onRequest(child, m);
  }

  private onRequest(child: JsonProcess, m: Control): void {
    const { subtype, tool_name: tool, input = {} } = m.request ?? {};
    if (subtype !== 'can_use_tool') return;
    // The panel has no form for choices, so they are asked for as text.
    if (tool === 'AskUserQuestion') return respond(child, m.request_id!, { behavior: 'deny', message: 'Ask your question as normal text and end your turn.' });
    const shown = this.view.ask({ id: m.request_id!, title: tool ?? '', detail: inputText(input, MAIN) });
    if (!shown) return respond(child, m.request_id!, { behavior: 'deny', message: 'This is too long to show to the user. Do it in smaller steps.' });
    this.asks.set(m.request_id!, input);
  }

  answer(ask: string, allow: boolean): void {
    const input = this.asks.get(ask);
    if (!input || !this.child) return;
    respond(this.child, ask, allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user said no.' });
    this.asks.delete(ask);
    this.view.answered(ask);
  }

  stop(): void {
    const child = this.child;
    child?.send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } });
    setTimeout(() => child?.kill(), 5000).unref();
  }

  kill(): void {
    this.child?.kill();
  }
  close(): void {
    this.kill();
  }
}

const respond = (child: JsonProcess, id: string, response: object) =>
  child.send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
