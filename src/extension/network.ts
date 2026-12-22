import type { Tab } from './tab.ts';
import { matcher } from './console.ts';
import { offLimits } from './policy.ts';

type Headers = Record<string, string>;
export interface NetEntry {
  n: number;
  id: string;
  sessionId?: string;
  url: string;
  /** Address of the page or frame that asked for it. */
  site: string;
  method: string;
  type: string;
  started: number;
  /** Wall clock, for telling how long it has been open. */
  since: number;
  ended?: number;
  status?: number;
  statusText?: string;
  mime?: string;
  size: number;
  error?: string;
  cached: boolean;
  requestHeaders: Headers;
  responseHeaders: Headers;
  postData?: string;
  hasPostData?: boolean;
  frames: string[];
  initiator?: string;
  body?: string;
}
interface RequestEvent {
  requestId: string;
  documentURL: string;
  type?: string;
  timestamp: number;
  request: { url: string; method: string; headers: Headers; postData?: string; hasPostData?: boolean };
  redirectResponse?: ResponseInfo;
  initiator?: { type: string; url?: string; stack?: { callFrames: { url: string; lineNumber: number }[] } };
}
interface ResponseInfo {
  status: number;
  statusText: string;
  mimeType: string;
  headers: Headers;
  fromDiskCache?: boolean;
}

const MAX = 1000;
const KEEP_BODY = new Set(['XHR', 'Fetch']);
const MAX_KEPT = 100;
const MAX_KEPT_BODY = 200_000;
const SECRET = /cookie|authorization|token|api-?key|secret|password|session/i;
const PASSWORD = /passw|passphrase|passcode|secret|\bpin\b|\botp\b/i;
const HIDDEN = '<hidden>';

/** Password fields in JSON, form and multipart bodies. */
export function hidePasswords(body: string): string {
  if (!PASSWORD.test(decode(body))) return body;
  try {
    return JSON.stringify(JSON.parse(body, hideKey), null, 1);
  } catch {
    // Not JSON.
  }
  const parts = /^--(\S+)\r?\n/.exec(body);
  if (parts) return body.split(`--${parts[1]}`).map(hidePart).join(`--${parts[1]}`);
  if (/^[^=&\s]+=/.test(body)) return body.split('&').map(hideField).join('&');
  return '<hidden, because it has a password field>';
}
const hidePart = (part: string) => (PASSWORD.test(part.split(/\r?\n\r?\n/, 1)[0]!) ? part.replace(/(\r?\n\r?\n)[^]*$/, `$1${HIDDEN}\r\n`) : part);
function hideField(field: string): string {
  const name = field.split('=', 1)[0]!;
  if (PASSWORD.test(decode(name))) return `${name}=${HIDDEN}`;
  const value = decode(field.slice(name.length + 1));
  const safe = NESTED.test(value) ? hidePasswords(value) : value;
  return safe === value ? field : `${name}=${safe}`;
}

/** A body inside a body: JSON or a form sent as text. */
const NESTED = /^\s*[[{]|^[^=&\s]+=[^&]*&/;
/** Also covers lists of fields, such as {"name": "password", "value": "…"}. */
function hideKey(key: string, value: unknown): unknown {
  if (PASSWORD.test(key)) return HIDDEN;
  if (typeof value === 'string') return NESTED.test(value) ? hidePasswords(value) : value;
  if (!value || typeof value !== 'object' || !('value' in value)) return value;
  const field = value as { name?: unknown; key?: unknown; id?: unknown };
  return [field.name, field.key, field.id].some((n) => typeof n === 'string' && PASSWORD.test(n)) ? { ...value, value: HIDDEN } : value;
}
function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Requests that can stay open forever must not hold up "the page has settled". */
const LONG_LIVED = new Set(['WebSocket', 'EventSource', 'Media', 'Ping', 'Preflight', 'Other']);

export class NetworkBuffer {
  entries: NetEntry[] = [];
  last = 0;
  lastActivity = 0;
  private open = new Map<string, NetEntry>();
  private kept: NetEntry[] = [];

  /** What may be shown: traffic of sites that are now off limits stays out. */
  get visible(): NetEntry[] {
    return this.entries.filter((e) => !offLimits(e.site) && !offLimits(e.url));
  }

  private add(e: Omit<NetEntry, 'n' | 'since' | 'size' | 'cached' | 'frames' | 'responseHeaders'>): NetEntry {
    const entry: NetEntry = { ...e, n: ++this.last, since: Date.now(), size: 0, cached: false, frames: [], responseHeaders: {} };
    this.entries.push(entry);
    this.open.set(e.id, entry);
    if (this.entries.length > MAX) this.open.delete(this.entries.shift()!.id);
    this.lastActivity = Date.now();
    return entry;
  }

  onRequest(p: RequestEvent, sessionId?: string): void {
    if (p.redirectResponse) this.redirect(p);
    const top = p.initiator?.stack?.callFrames[0];
    this.add({
      id: p.requestId,
      sessionId,
      url: p.request.url,
      site: p.documentURL,
      method: p.request.method,
      type: p.type ?? 'Other',
      started: p.timestamp,
      requestHeaders: p.request.headers,
      postData: p.request.postData,
      hasPostData: p.request.hasPostData,
      initiator: top ? `${top.url}:${top.lineNumber + 1}` : p.initiator?.url,
    });
  }

  private redirect(p: RequestEvent): void {
    this.onResponse({ requestId: p.requestId, response: p.redirectResponse! });
    this.finish(p.requestId, p.timestamp);
  }

  onResponse(p: { requestId: string; response: ResponseInfo; type?: string }): void {
    const e = this.open.get(p.requestId);
    if (!e) return;
    const { status, statusText, mimeType, headers, fromDiskCache } = p.response;
    Object.assign(e, { status, statusText, mime: mimeType, responseHeaders: headers, cached: Boolean(fromDiskCache) });
    if (p.type) e.type = p.type;
  }

  onFinished(p: { requestId: string; timestamp: number; encodedDataLength: number }, tab: Tab): void {
    const e = this.open.get(p.requestId);
    if (e && KEEP_BODY.has(e.type) && p.encodedDataLength < MAX_KEPT_BODY) void this.keepBody(tab, e);
    this.finish(p.requestId, p.timestamp, { size: p.encodedDataLength });
  }

  onFailed(p: { requestId: string; timestamp: number; errorText: string; blockedReason?: string; canceled?: boolean }): void {
    const reason = p.blockedReason ? `blocked (${p.blockedReason}) ${p.errorText}`.trim() : p.errorText;
    this.finish(p.requestId, p.timestamp, { error: p.canceled ? 'canceled' : reason || 'failed' });
  }

  /** The browser drops bodies when the page navigates, which is just when a login or checkout call matters. */
  private async keepBody(tab: Tab, e: NetEntry): Promise<void> {
    e.body = (await fetchBody(tab, e)) ?? undefined;
    this.kept.push(e);
    if (this.kept.length > MAX_KEPT) this.kept.shift()!.body = undefined;
  }

  private finish(id: string, at: number, extra: Partial<NetEntry> = {}): void {
    const e = this.open.get(id);
    if (!e) return;
    Object.assign(e, extra, { ended: at });
    this.open.delete(id);
    this.lastActivity = Date.now();
  }

  onSocket(p: { requestId: string; url: string }, site: string, sessionId?: string): void {
    this.add({ id: p.requestId, sessionId, url: p.url, site, method: 'GET', type: 'WebSocket', started: Date.now() / 1000, requestHeaders: {} });
  }

  onFrame(p: { requestId: string; response: { payloadData: string } }, direction: string): void {
    const e = this.open.get(p.requestId);
    if (!e) return;
    e.frames.push(`${direction} ${p.response.payloadData.slice(0, 2000)}`);
    if (e.frames.length > 100) e.frames.shift();
  }

  /** Requests started after n that the page is still waiting for, without those open for longer than patience. */
  busy(since: number, patience = Infinity): number {
    let count = 0;
    const oldest = Date.now() - patience;
    for (const e of this.open.values()) if (e.n > since && e.since >= oldest && !LONG_LIVED.has(e.type)) count++;
    return count;
  }

  failuresSince(n: number): NetEntry[] {
    return this.visible.filter((e) => e.n > n && isError(e) && e.error !== 'canceled');
  }

  clear(): void {
    this.entries = [];
    this.kept = [];
    this.open.clear();
  }

  select(f: { query?: string; type?: string; method?: string; status?: string; since?: number; limit?: number }) {
    const url = matcher(f.query);
    const status = statusTest(f.status);
    const type = f.type?.toLowerCase();
    const method = f.method?.toUpperCase();
    const hits = this.visible.filter(
      (e) => e.n > (f.since ?? 0) && url(e.url) && status(e) && (!type || e.type.toLowerCase() === type) && (!method || e.method === method),
    );
    return { shown: hits.slice(-(f.limit ?? 50)), total: hits.length };
  }
}

export const isError = (e: NetEntry) => Boolean(e.error) || (e.status ?? 0) >= 400;

function statusTest(want?: string): (e: NetEntry) => boolean {
  if (!want) return () => true;
  if (want === 'failed') return (e) => Boolean(e.error);
  if (want === 'error') return isError;
  const cls = /^([1-5])xx$/i.exec(want);
  if (cls) return (e) => Math.floor((e.status ?? 0) / 100) === Number(cls[1]);
  return (e) => String(e.status) === want;
}

export function line(e: NetEntry): string {
  const state = e.error ? `FAILED ${e.error}` : (e.status ?? 'pending');
  const ms = e.ended ? ` ${Math.round((e.ended - e.started) * 1000)}ms` : '';
  const size = e.size ? ` ${e.size < 1024 ? `${e.size}B` : `${Math.round(e.size / 1024)}KB`}` : '';
  const url = e.url.length > 200 ? `${e.url.slice(0, 200)}…` : e.url;
  return `#${e.n} ${state} ${e.method} ${e.type.toLowerCase()}${ms}${size}${e.cached ? ' cached' : ''} ${url}`;
}

const headerLines = (h: Headers) =>
  Object.entries(h).map(([k, v]) => `  ${k}: ${SECRET.test(k) ? '<hidden>' : v}`).join('\n');

export async function details(tab: Tab, e: NetEntry, query: string | undefined, max: number): Promise<string> {
  const [sent, received] = await Promise.all([requestBody(tab, e), responseBody(tab, e)]);
  const parts = [
    line(e),
    e.initiator ? `Started by ${e.initiator}` : '',
    `Request headers:\n${headerLines(e.requestHeaders)}`,
    sent ? `Request body:\n${cut(pretty(hidePasswords(sent)), max)}` : '',
    `Response headers:\n${headerLines(e.responseHeaders)}`,
    e.frames.length ? `Messages:\n${cut(e.frames.join('\n'), max)}` : '',
    received ? `Response body:\n${cut(grep(pretty(received), query), max)}` : '',
  ];
  return parts.filter(Boolean).join('\n\n');
}

async function requestBody(tab: Tab, e: NetEntry): Promise<string> {
  if (e.postData || !e.hasPostData) return e.postData ?? '';
  const r = await tab.send<{ postData: string }>('Network.getRequestPostData', { requestId: e.id }, e.sessionId).catch(() => null);
  return r?.postData ?? '';
}

async function responseBody(tab: Tab, e: NetEntry): Promise<string> {
  if (e.type === 'WebSocket' || !e.ended || e.error) return '';
  return e.body ?? (await fetchBody(tab, e)) ?? '<no longer kept by the browser; repeat the request to read it>';
}

async function fetchBody(tab: Tab, e: NetEntry): Promise<string | null> {
  try {
    const r = await tab.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: e.id }, e.sessionId);
    return r.base64Encoded ? `<binary, ${Math.round((r.body.length * 3) / 4)} bytes, ${e.mime}>` : r.body;
  } catch {
    return null;
  }
}

function pretty(body: string): string {
  if (!/^\s*[[{]/.test(body)) return body;
  try {
    return JSON.stringify(JSON.parse(body), null, 1);
  } catch {
    return body;
  }
}

function grep(body: string, query?: string): string {
  if (!query) return body;
  const test = matcher(query);
  const hits = body.split('\n').filter(test);
  return hits.length ? hits.join('\n') : `<no line contains ${query}>`;
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n… ${s.length - max} more characters` : s);
