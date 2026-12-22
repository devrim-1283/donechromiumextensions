import type { ChatAgent, ChatCommand, ChatEvent, ChatRef } from '../../shared/protocol.ts';
import { AcpDriver } from './acp.ts';
import { ClaudeDriver } from './claude.ts';
import { askFirst } from './opencode.ts';
import { NotInstalled } from './process.ts';
import { View, type Conversation, type Driver } from './view.ts';

interface Open {
  view: View;
  conversation: Promise<Conversation>;
}
type Of<Op> = Extract<ChatCommand, { op: Op }>;

const REFRESH_MS: Record<ChatAgent, number> = { claude: 1000, opencode: 4000, agy: 8000 };
const MAX_MESSAGE = 200_000;
const MAX_LISTED = 60;

/** The conversations that the side panel shows. */
export class Chats {
  private drivers: Record<ChatAgent, Driver>;
  private open = new Map<string, Open>();
  private shown: string | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly emit: (event: ChatEvent) => void,
    drivers?: Record<ChatAgent, Driver>,
  ) {
    this.drivers = drivers ?? { claude: new ClaudeDriver(), opencode: new AcpDriver('opencode', 'opencode', askFirst), agy: new AcpDriver('agy', 'agy') };
  }

  handle(c: ChatCommand): void {
    const actions: { [Op in ChatCommand['op']]: (c: Of<Op>) => unknown } = {
      list: () => this.list(),
      open: (m) => this.show(m),
      send: (m) => this.send(m, m.text),
      answer: (m) => this.with(m, (x) => x.answer(m.ask, m.allow)),
      stop: (m) => this.with(m, (x) => x.stop()),
      off: () => this.close(),
      idle: () => this.hide(),
    };
    (actions[c.op] as ((m: ChatCommand) => unknown) | undefined)?.(c);
  }

  async close(): Promise<void> {
    this.hide();
    this.open.clear();
    await Promise.all(Object.values(this.drivers).map((driver) => driver.close()));
  }

  private list(): void {
    for (const [agent, driver] of Object.entries(this.drivers) as [ChatAgent, Driver][]) {
      driver.list().then(
        (chats) => this.emit({ t: 'chat', ev: 'list', agent, chats: chats.sort((a, b) => b.at - a.at).slice(0, MAX_LISTED) }),
        (e: Error) => this.emit({ t: 'chat', ev: 'list', agent, chats: [], error: e instanceof NotInstalled ? undefined : e.message }),
      );
    }
  }

  private get(ref: ChatRef): Open {
    const key = keyOf(ref);
    let open = this.open.get(key);
    if (!open) {
      const view = new View({ agent: ref.agent, id: ref.id }, this.emit);
      open = { view, conversation: this.drivers[ref.agent].open(ref, view) };
      this.open.set(key, open);
      open.conversation.catch((e: Error) => {
        this.open.delete(key);
        view.fail(e.message);
      });
    }
    return open;
  }

  private show(ref: ChatRef): void {
    if (!this.drivers[ref.agent]) return;
    this.hide();
    const { view, conversation } = this.get(ref);
    this.shown = keyOf(ref);
    void conversation.then(() => view.sendAll()).catch(() => undefined);
    this.timer = setInterval(() => void conversation.then((c) => c.refresh()).catch(() => undefined), REFRESH_MS[ref.agent]);
  }

  /** What is not shown is closed, except for a turn that still runs. */
  private hide(): void {
    clearInterval(this.timer);
    const key = this.shown;
    this.shown = undefined;
    if (key) this.release(key);
  }

  private release(key: string): void {
    const open = this.open.get(key);
    if (!open || open.view.state.running || this.shown === key) return;
    this.open.delete(key);
    void open.conversation.then((c) => c.close()).catch(() => undefined);
  }

  private with(ref: ChatRef, act: (c: Conversation) => void): void {
    void this.open.get(keyOf(ref))?.conversation.then(act).catch(() => undefined);
  }

  private async send(ref: ChatRef, text: string): Promise<void> {
    const open = this.open.get(keyOf(ref));
    if (!open || open.view.state.running || !text.trim()) return;
    open.view.setState({ running: true });
    try {
      if (text.length > MAX_MESSAGE) throw new Error('The message is too long.');
      await (await open.conversation).send(text);
    } catch (e) {
      open.view.fail((e as Error).message);
    } finally {
      open.view.setState({ running: false });
      this.release(keyOf(ref));
    }
  }
}

const keyOf = (ref: ChatRef) => `${ref.agent}:${ref.id}`;
