import { homedir } from 'node:os';
import type { ChatAgent, ChatInfo, ChatItem, ChatRef } from '../../shared/protocol.ts';
import { VERSION } from '../../shared/protocol.ts';
import { folderName, inputText, JsonProcess, MAX_ASK } from './process.ts';
import type { Conversation, Driver, View } from './view.ts';

interface Message {
  id?: number | string;
  method?: string;
  params?: { sessionId?: string; update?: Update; toolCall?: Update; options?: Option[] };
  result?: unknown;
  error?: { message?: string };
}
interface Option {
  optionId: string;
  kind: string;
}
interface Update {
  sessionUpdate?: string;
  messageId?: string;
  content?: { text?: string };
  toolCallId?: string;
  title?: string;
  name?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  availableCommands?: { name: string }[];
}
interface Listed {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

/** Agents that speak the Agent Client Protocol. One process serves all their conversations. */
export class AcpDriver implements Driver {
  private process: JsonProcess | undefined;
  private ready: Promise<unknown> | undefined;
  private nextId = 0;
  private waiting = new Map<number, { resolve: (r: unknown) => void; reject: (e: Error) => void }>();
  private open_ = new Map<string, AcpConversation>();
  private listed = new Map<string, Listed>();

  constructor(
    private readonly agent: ChatAgent,
    private readonly program: string,
    /** Makes the agent ask before it acts, for one turn. Gives back how to undo that. */
    readonly askFirst: (id: string) => Promise<() => Promise<unknown>> = async () => async () => undefined,
  ) {}

  async list(): Promise<ChatInfo[]> {
    const { sessions } = (await this.call('session/list', {})) as { sessions: Listed[] };
    this.listed = new Map(sessions.map((s) => [s.sessionId, s]));
    return sessions.map((s) => ({
      agent: this.agent,
      id: s.sessionId,
      title: s.title ?? '',
      folder: folderName(s.cwd),
      at: Date.parse(s.updatedAt ?? '') || 0,
    }));
  }

  async open(ref: ChatRef, view: View): Promise<Conversation> {
    const info = await this.find(ref.id);
    const conversation = new AcpConversation(this, info.sessionId, info.cwd, view);
    this.open_.set(ref.id, conversation);
    await conversation.load();
    return conversation;
  }

  async find(id: string): Promise<Listed> {
    if (!this.listed.has(id)) await this.list();
    const info = this.listed.get(id);
    if (!info) throw new Error('This conversation no longer exists.');
    return info;
  }

  forget(id: string): void {
    this.open_.delete(id);
  }

  /** A server behind the process can go on without it, so turns are cancelled first. */
  async close(): Promise<void> {
    const { process } = this;
    if (!process) return;
    for (const conversation of this.open_.values()) conversation.stop();
    await new Promise((r) => setTimeout(r, 1000));
    process.kill();
  }

  async call(method: string, params: object): Promise<unknown> {
    await this.start();
    return this.request(method, params);
  }

  notify(method: string, params: object): void {
    this.process?.send({ jsonrpc: '2.0', method, params });
  }
  reply(id: number | string, result: object): void {
    this.process?.send({ jsonrpc: '2.0', id, result });
  }

  private start(): Promise<unknown> {
    if (this.ready) return this.ready;
    const process = new JsonProcess(this.program, ['acp'], homedir(), (msg) => this.onMessage(msg as Message));
    this.process = process;
    void process.done.then(() => this.ended(`${this.program} stopped. ${process.complaint}`), (e: Error) => this.ended(e));
    this.ready = this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'chromium-mcp', version: VERSION } });
    return this.ready;
  }

  private ended(why: string | Error): void {
    this.process = undefined;
    this.ready = undefined;
    for (const w of this.waiting.values()) w.reject(why instanceof Error ? why : new Error(why));
    this.waiting.clear();
  }

  private request(method: string, params: object): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.process!.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private onMessage(msg: Message): void {
    if (msg.method) return this.onCall(msg);
    const w = this.waiting.get(Number(msg.id));
    this.waiting.delete(Number(msg.id));
    if (msg.error) w?.reject(new Error(msg.error.message ?? 'The agent refused.'));
    else w?.resolve(msg.result);
  }

  private onCall(msg: Message): void {
    const conversation = this.open_.get(msg.params?.sessionId ?? '');
    if (msg.method === 'session/update') return conversation?.onUpdate(msg.params!.update!);
    if (msg.id === undefined) return;
    if (msg.method === 'session/request_permission') return this.onPermission(msg.id, msg.params ?? {}, conversation);
    this.process?.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported' } });
  }

  private onPermission(id: number | string, p: NonNullable<Message['params']>, conversation: AcpConversation | undefined): void {
    // Nobody can answer for a conversation that is not open.
    if (conversation) conversation.onAsk(id, p.toolCall ?? {}, p.options ?? []);
    else this.reply(id, { outcome: { outcome: 'cancelled' } });
  }
}

const ROLES: Record<string, ChatItem['role']> = { user_message_chunk: 'user', agent_message_chunk: 'agent' };
const STATES: Record<string, ChatItem['state']> = { completed: 'done', failed: 'failed' };

class AcpConversation implements Conversation {
  private last: ChatItem | undefined;
  private count = 0;
  private seen = '';
  private asks = new Map<string, { id: number | string; options: Option[] }>();
  /** While a history is loading, its items collect here. */
  private loading: Map<string, ChatItem> | undefined;

  constructor(
    private readonly driver: AcpDriver,
    private readonly id: string,
    private readonly cwd: string,
    private readonly view: View,
  ) {}

  async load(): Promise<void> {
    this.seen = (await this.driver.find(this.id)).updatedAt ?? '';
    this.loading = new Map();
    [this.last, this.count] = [undefined, 0];
    try {
      await this.driver.call('session/load', { sessionId: this.id, cwd: this.cwd, mcpServers: [] });
    } finally {
      const items = [...this.loading.values()];
      this.loading = undefined;
      this.view.replace(items);
    }
  }

  async refresh(): Promise<void> {
    if (this.view.state.running) return;
    await this.driver.list();
    if (((await this.driver.find(this.id)).updatedAt ?? '') !== this.seen) await this.load();
  }

  async send(text: string): Promise<void> {
    const restore = await this.driver.askFirst(this.id).catch(() => {
      throw new Error('This version of the agent cannot be made to ask first, so nothing was sent.');
    });
    this.add('user', text, `sent-${this.count}`);
    try {
      await this.driver.call('session/prompt', { sessionId: this.id, prompt: [{ type: 'text', text }] });
      // Only now is the turn surely over. After a failure the rules that ask stay, and the next turn takes them away.
      await restore().catch(() => this.view.fail('The own permission rules of this conversation could not be restored. It keeps asking.'));
    } finally {
      for (const ask of this.asks.keys()) this.view.answered(ask);
      this.asks.clear();
      await this.driver.list().catch(() => undefined);
      this.seen = (await this.driver.find(this.id).catch(() => null))?.updatedAt ?? '';
    }
  }

  answer(ask: string, allow: boolean): void {
    const found = this.asks.get(ask);
    if (!found) return;
    // Only this once: rules for later belong in the settings of the agent.
    const option = found.options.find((o) => o.kind === (allow ? 'allow_once' : 'reject_once'));
    this.driver.reply(found.id, { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
    this.asks.delete(ask);
    this.view.answered(ask);
  }

  stop(): void {
    for (const ask of [...this.asks.keys()]) this.answer(ask, false);
    this.driver.notify('session/cancel', { sessionId: this.id });
  }

  close(): void {
    this.driver.forget(this.id);
  }

  onAsk(id: number | string, call: Update, options: Option[]): void {
    const ask = `ask-${id}`;
    const detail = inputText(call.rawInput ?? {}, MAIN) || (call.title ?? '');
    this.asks.set(ask, { id, options });
    // Too long to show in full, so nobody could judge it.
    if (detail.length > MAX_ASK) return this.answer(ask, false);
    this.view.ask({ id: ask, title: call.name ?? call.title ?? '', detail });
  }

  onUpdate(u: Update): void {
    const role = ROLES[u.sessionUpdate ?? ''];
    if (role) return this.add(role, u.content?.text ?? '', u.messageId);
    if (u.sessionUpdate === 'available_commands_update') return this.view.setState({ commands: (u.availableCommands ?? []).map((c) => c.name) });
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') this.tool(u);
  }

  /** Text arrives in pieces. A piece belongs to the last item unless the speaker or the message changed. */
  private add(role: ChatItem['role'], text: string, messageId?: string): void {
    const same = this.last?.role === role && (!messageId || this.last.id.endsWith(`:${messageId}`));
    this.last = same ? { ...this.last!, text: this.last!.text + text } : { id: `${this.count++}:${messageId ?? ''}`, role, text };
    this.put(this.last);
  }

  private tool(u: Update): void {
    const id = `tool:${u.toolCallId}`;
    const before = this.loading?.get(id) ?? this.view.get(id);
    this.last = undefined;
    this.put({ id, role: 'tool', text: describe(u) || before?.text || '', state: STATES[u.status ?? ''] ?? before?.state ?? 'running' });
  }

  private put(item: ChatItem): void {
    if (this.loading) this.loading.set(item.id, item);
    else this.view.put(item);
  }
}

const MAIN = ['command', 'CommandLine', 'file_path', 'filePath', 'path', 'Path', 'url', 'query'];
/** The command or file of a tool call, else its title. */
function describe(u: Update): string {
  const input = u.rawInput ?? {};
  const main = MAIN.map((k) => input[k]).find((v) => typeof v === 'string');
  return [u.name, main ?? u.title].filter((part, i, all) => part && all.indexOf(part) === i).join(': ');
}
