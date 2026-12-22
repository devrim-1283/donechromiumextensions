import { offLimits } from './policy.ts';
import { within, type Tab } from './tab.ts';

export interface RemoteObject {
  type: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  objectId?: string;
  unserializableValue?: string;
}
interface CallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}
interface StackTrace {
  callFrames: CallFrame[];
}
export interface ConsoleEntry {
  n: number;
  time: number;
  level: string;
  args: RemoteObject[];
  text: string;
  source: string;
  stack: string[];
  sessionId?: string;
  /** Address of the page or frame that wrote it. */
  site: string;
  repeat: number;
}

const MAX = 1000;
const RANK: Record<string, number> = { error: 3, warning: 2, info: 1, debug: 0 };
const LEVELS: Record<string, string> = {
  error: 'error', assert: 'error', warning: 'warning', debug: 'debug', trace: 'debug', verbose: 'debug',
};

const frameText = (f: CallFrame) => `${f.functionName || '(anonymous)'} ${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1}`;
const where = (s?: StackTrace) => {
  const f = s?.callFrames[0];
  return f ? `${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1}` : '';
};

export class ConsoleBuffer {
  entries: ConsoleEntry[] = [];
  last = 0;

  /** What may be shown: messages of sites that are now off limits stay out. */
  get visible(): ConsoleEntry[] {
    return this.entries.filter((e) => !offLimits(e.site));
  }

  private add(e: Omit<ConsoleEntry, 'n' | 'repeat'>): void {
    const prev = this.entries.at(-1);
    // A message in a loop should not push everything else out of the buffer.
    if (prev && !e.args.some((a) => a.objectId) && prev.level === e.level && prev.source === e.source && prev.site === e.site && prev.text === e.text) {
      prev.repeat++;
      prev.n = ++this.last;
      return;
    }
    this.entries.push({ ...e, n: ++this.last, repeat: 1 });
    if (this.entries.length > MAX) this.entries.shift();
  }

  onApi(p: { type: string; args: RemoteObject[]; timestamp: number; stackTrace?: StackTrace }, site: string, sessionId?: string): void {
    if (p.type === 'clear' || p.type === 'endGroup') return;
    const level = LEVELS[p.type] ?? 'info';
    this.add({
      time: p.timestamp,
      level,
      args: p.args,
      text: p.args.map(brief).join(' '),
      source: where(p.stackTrace),
      stack: level === 'error' ? (p.stackTrace?.callFrames ?? []).slice(0, 8).map(frameText) : [],
      sessionId,
      site,
    });
  }

  onException(p: { timestamp: number; exceptionDetails: ExceptionDetails }, site: string, sessionId?: string): void {
    const d = p.exceptionDetails;
    this.add({
      time: p.timestamp,
      level: 'error',
      args: [],
      text: `Uncaught ${exceptionText(d)}`,
      source: d.exception?.description?.includes('\n    at ') ? '' : where(d.stackTrace) || `${d.url ?? ''}:${d.lineNumber + 1}:${d.columnNumber + 1}`,
      stack: [],
      sessionId,
      site,
    });
  }

  onLog(p: { entry: { level: string; text: string; timestamp: number; url?: string; lineNumber?: number } }, site: string): void {
    const { entry } = p;
    const source = entry.url ? `${entry.url}${entry.lineNumber ? `:${entry.lineNumber + 1}` : ''}` : '';
    this.add({ time: entry.timestamp, level: LEVELS[entry.level] ?? 'info', args: [], text: entry.text, source, stack: [], site });
  }

  /** Messages outlive navigations, so mark where a new page began. */
  onNavigated(url: string): void {
    this.add({ time: Date.now(), level: 'info', args: [], text: `--- page ${url} ---`, source: '', stack: [], site: url });
  }

  errorsSince(n: number): ConsoleEntry[] {
    return this.visible.filter((e) => e.n > n && e.level === 'error');
  }

  select(f: { level?: string; query?: string; since?: number; limit?: number }): { shown: ConsoleEntry[]; total: number } {
    const min = f.level && f.level !== 'all' ? (RANK[f.level] ?? 0) : 0;
    const test = matcher(f.query);
    const hits = this.visible.filter((e) => (RANK[e.level] ?? 1) >= min && e.n > (f.since ?? 0) && test(`${e.text} ${e.source}`));
    return { shown: hits.slice(-(f.limit ?? 50)), total: hits.length };
  }
}

export interface ExceptionDetails {
  text: string;
  lineNumber: number;
  columnNumber: number;
  url?: string;
  exception?: RemoteObject;
  stackTrace?: StackTrace;
}
export function exceptionText(d: ExceptionDetails): string {
  return d.exception ? brief(d.exception) : d.text;
}

/** Plain text, /pattern/ or /pattern/i. */
export function matcher(query?: string): (s: string) => boolean {
  if (!query) return () => true;
  // Only the i flag, so that a path such as /api/items is still text.
  const re = /^\/(.+)\/(i?)$/.exec(query);
  if (re) {
    const compiled = new RegExp(re[1]!, re[2]);
    return (s) => compiled.test(s);
  }
  const q = query.toLowerCase();
  return (s) => s.toLowerCase().includes(q);
}

export function brief(o: RemoteObject): string {
  if (o.type === 'string') return String(o.value);
  if (o.unserializableValue) return o.unserializableValue;
  if (o.type === 'undefined') return 'undefined';
  if (o.value !== undefined) return JSON.stringify(o.value);
  return o.description ?? o.type;
}

/**
 * Runs in the page. Serializes what JSON.stringify cannot: cycles, DOM nodes,
 * Maps, Sets, errors and functions, with limits on depth and width.
 */
export const SERIALIZE = `function (skipGetters) {
  const seen = new Set();
  const special = (v) => {
    if (typeof v === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    if (typeof v === 'bigint') return v + 'n';
    if (typeof v === 'symbol') return String(v);
    if (v instanceof Error) return v.stack || String(v);
    if (typeof Element === 'function' && v instanceof Element) {
      const html = v.cloneNode(false).outerHTML;
      return html.length > 300 ? html.slice(0, 300) + '…' : html;
    }
    if (v instanceof Date) return isNaN(v) ? 'Invalid Date' : v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (v instanceof Promise) return '[Promise]';
  };
  const list = (v, d) => {
    const out = v.slice(0, 200).map((x) => walk(x, d + 1));
    if (v.length > 200) out.push('… ' + (v.length - 200) + ' more');
    return out;
  };
  const object = (v, d) => {
    if (v instanceof Map) return { '[Map]': list([...v], d) };
    if (v instanceof Set) return { '[Set]': list([...v], d) };
    if (Array.isArray(v) || ArrayBuffer.isView(v) || v instanceof NodeList || v instanceof HTMLCollection) return list(Array.from(v), d);
    const out = {};
    const own = Object.keys(v);
    const keys = own.length ? own : (Object.getPrototypeOf(v) === Object.prototype ? [] : Object.keys(Object.getPrototypeOf(v) || {}));
    for (const k of keys.slice(0, 100)) {
      try {
        const own = skipGetters && Object.getOwnPropertyDescriptor(v, k);
        out[k] = own && own.get ? '[Getter]' : walk(v[k], d + 1);
      } catch (e) { out[k] = '[' + e + ']'; }
    }
    if (keys.length > 100) out['…'] = keys.length - 100 + ' more keys';
    return out;
  };
  const walk = (v, d) => {
    const s = special(v);
    if (s !== undefined) return s;
    if (v === undefined) return '[undefined]';
    if (typeof v === 'number' && !isFinite(v)) return String(v);
    if (v === null || typeof v !== 'object') return v;
    if (seen.has(v)) return '[Circular]';
    if (d > 6) return Array.isArray(v) ? '[Array ' + v.length + ']' : '[Object]';
    seen.add(v);
    const r = object(v, d);
    seen.delete(v);
    return r;
  };
  const r = walk(this, 0);
  return typeof r === 'string' ? r : JSON.stringify(r, null, 1);
}`;

/** Objects are expanded when read, not when logged, so noisy pages cost nothing. */
export async function render(tab: Tab, e: ConsoleEntry): Promise<string> {
  const parts = await Promise.all(e.args.map((a) => expand(tab, a, e.sessionId, true)));
  const text = (parts.length ? parts.join(' ') : e.text).slice(0, 4000);
  const time = new Date(e.time).toISOString().slice(11, 23);
  const repeat = e.repeat > 1 ? ` (x${e.repeat})` : '';
  const source = e.source ? `\n    at ${e.source}` : '';
  const stack = e.stack.slice(1).map((s) => `\n    at ${s}`).join('');
  return `#${e.n} ${time} ${e.level}${repeat}: ${text}${source}${stack}`;
}

/** Reading the console must not run code of the page, so getters of logged objects are only named. */
export async function expand(tab: Tab, o: RemoteObject, sessionId?: string, skipGetters = false): Promise<string> {
  if (!o.objectId) return brief(o);
  try {
    const work = tab.send<{ result: RemoteObject }>(
      'Runtime.callFunctionOn',
      { objectId: o.objectId, functionDeclaration: SERIALIZE, arguments: [{ value: skipGetters }], returnByValue: true },
      sessionId,
    );
    const r = await tab.guarded(within(work, 5000, 'busy'));
    const text = String(r.result.value ?? brief(o));
    return text.length < 100 ? text.replace(/\s*\n\s*/g, ' ') : text;
  } catch {
    // The page navigated and took the object with it, or it is busy.
    return brief(o);
  }
}
