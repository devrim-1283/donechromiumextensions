import type { ChatAsk, ChatEvent, ChatInfo, ChatItem, ChatRef, ChatState } from '../../shared/protocol.ts';

/** One kind of agent. */
export interface Driver {
  list(): Promise<ChatInfo[]>;
  open(ref: ChatRef, view: View): Promise<Conversation>;
  /** Cancels what runs. */
  close(): Promise<void>;
}

/** One open conversation. */
export interface Conversation {
  /** Reads again what other windows may have added. */
  refresh(): Promise<void>;
  /** Ends when the agent has finished its turn. */
  send(text: string): Promise<void>;
  answer(ask: string, allow: boolean): void;
  stop(): void;
  close(): void;
}

const MAX_ITEMS = 200;
const MAX_TEXT = 6000;
/** The browser drops the connection when one message passes 1 MB. */
const MAX_BATCH = 600_000;

export const clip = (text: string, max = MAX_TEXT) => (text.length > max ? `${text.slice(0, max)}\n… ${text.length - max} more characters` : text);

/** What the panel shows of one conversation. Sends only what changed. */
export class View {
  readonly state: ChatState = { running: false, asks: [], commands: [], title: '', folder: '' };
  private items = new Map<string, ChatItem>();
  private changed = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    readonly ref: ChatRef,
    private readonly emit: (event: ChatEvent) => void,
  ) {}

  get(id: string): ChatItem | undefined {
    return this.items.get(id);
  }

  put(item: ChatItem): void {
    const next = { ...item, text: clip(item.text) };
    if (JSON.stringify(this.items.get(item.id)) === JSON.stringify(next)) return;
    this.items.set(item.id, next);
    this.changed.add(item.id);
    this.timer ??= setTimeout(() => this.flush(), 80);
  }

  /** Puts a whole conversation in place, but stays silent when nothing is new. */
  replace(items: ChatItem[]): void {
    const last = items.slice(-MAX_ITEMS);
    const same = [...this.items.keys()].every((id, i) => last[i]?.id === id);
    if (!same) this.items.clear();
    for (const item of last) this.put(item);
    if (!same) this.sendAll();
  }

  sendAll(): void {
    this.changed.clear();
    this.sendItems([...this.items.values()].slice(-MAX_ITEMS), true);
    this.sendState();
  }

  setState(patch: Partial<ChatState>): void {
    const before = JSON.stringify(this.state);
    Object.assign(this.state, patch);
    if (JSON.stringify(this.state) === before) return;
    // The last words of a turn come before the news that it is over.
    this.flush();
    this.sendState();
  }

  /** False when it is too long to show in full. Nobody could judge it then, so the caller has to say no. */
  ask(ask: ChatAsk): boolean {
    const asks = [...this.state.asks, ask];
    if (Buffer.byteLength(JSON.stringify(asks)) > MAX_BATCH) return false;
    this.setState({ asks });
    return true;
  }
  answered(id: string): void {
    this.setState({ asks: this.state.asks.filter((a) => a.id !== id) });
  }

  fail(text: string): void {
    this.emit({ t: 'chat', ev: 'error', ...this.ref, text });
  }

  private sendState(): void {
    this.emit({ t: 'chat', ev: 'state', ...this.ref, state: { ...this.state } });
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const items = [...this.changed].flatMap((id) => this.items.get(id) ?? []);
    this.changed.clear();
    if (items.length) this.sendItems(items, false);
  }

  private sendItems(items: ChatItem[], reset: boolean): void {
    let batch: ChatItem[] = [];
    let size = 0;
    let first = reset;
    const send = () => {
      this.emit({ t: 'chat', ev: 'items', ...this.ref, items: batch, reset: first });
      [batch, size, first] = [[], 0, false];
    };
    for (const item of items) {
      batch.push(item);
      size += item.text.length * 3;
      if (size > MAX_BATCH) send();
    }
    if (batch.length || first) send();
  }
}
