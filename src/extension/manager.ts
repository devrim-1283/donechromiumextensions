import type { Agent, SessionRef } from '../shared/protocol.ts';
import { assertUrl, offLimits, settings } from './policy.ts';
import { addTab, changed, listSessions, openTab, ownerOf, seatOf, sessionFor, type Seat, type Session } from './sessions.ts';
import { CRASHED, Tab, within } from './tab.ts';

const attached = new Map<number, Promise<Tab>>();

export async function attachedTabs(): Promise<Tab[]> {
  const all = await Promise.allSettled(attached.values());
  return all.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}

export function onDebuggerEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
  if (source.tabId === undefined) return;
  live.get(source.tabId)?.handle(method, params, source.sessionId);
}
/** Same tabs as `attached`, reachable without waiting, because events arrive while attaching. */
const live = new Map<number, Tab>();

export function forget(tabId: number): void {
  attached.delete(tabId);
  live.delete(tabId);
}

export async function detach(tabId: number): Promise<void> {
  if (!attached.has(tabId)) return;
  forget(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => undefined);
}

export async function detachAll(): Promise<void> {
  await Promise.all([...attached.keys()].map(detach));
}

export function attach(tabId: number): Promise<Tab> {
  let t = attached.get(tabId);
  if (!t) {
    t = start(tabId);
    attached.set(tabId, t);
    t.catch(() => forget(tabId));
  }
  return t;
}

const START_MS = 20_000;
const NO_START = 'The page does not answer. Go to another address in this tab, or close it.';

async function start(tabId: number): Promise<Tab> {
  // A long batch must not attach again after the user switched off.
  if (!(await settings()).enabled) throw new Error('The user switched browser access off.');
  const key = `docs:${tabId}`;
  const stored = await chrome.storage.session.get({ [key]: 0 });
  const tab = new Tab(tabId, Number(stored[key]), (n) => void chrome.storage.session.set({ [key]: n }));
  live.set(tabId, tab);
  try {
    await within(tab.start(), START_MS, NO_START);
  } catch (e) {
    // The worker restarted while still attached: the old connection is unusable, so replace it.
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
    if (!/already attached/i.test(String(e))) throw e;
    await within(tab.start(), START_MS, NO_START);
  }
  return tab;
}

async function blank(tabId: number): Promise<void> {
  await chrome.tabs.update(tabId, { url: 'about:blank' });
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const { url, status } = await chrome.tabs.get(tabId);
    if (url === 'about:blank' && status === 'complete') return;
  }
}

/** Taking over a tab closes the page in it, so settings, local files and blocked sites stay as they are. */
function assertUsable({ id, url = '' }: chrome.tabs.Tab): void {
  const reason = offLimits(url);
  if (reason) throw new Error(reason);
  if (/^(file|chrome-extension):/.test(url)) throw new Error(`Tab ${id} shows a local or extension page. Open a new tab instead.`);
}

export class Context {
  private constructor(
    readonly session: Session,
    readonly seat: Seat,
    readonly ref: SessionRef,
  ) {}

  static async for(ref: SessionRef): Promise<Context> {
    return new Context(await sessionFor(ref), await seatOf(ref), ref);
  }

  get current(): number | undefined {
    const own = this.seat.current;
    return this.session.tabs.some((t) => t.tabId === own) ? own : this.session.current;
  }
  set current(tabId: number | undefined) {
    this.seat.current = tabId;
    this.session.current = tabId;
    changed();
  }

  async open(): Promise<chrome.tabs.Tab> {
    const tab = await openTab(this.session);
    this.current = tab.id;
    return tab;
  }

  /** The requested tab, or the session's current one, attached and checked against the site rules. */
  async tab(id?: number): Promise<Tab> {
    const tabId = id ?? this.current;
    if (tabId === undefined) throw new Error('This session has no tab yet. Use navigate with an address, tabs list and select, or sessions list and resume to continue earlier work.');
    const info = await chrome.tabs.get(tabId).catch(() => null);
    if (!info) throw new Error(`Tab ${tabId} is closed. Use tabs list.`);
    await this.claim(info);
    this.touch(tabId);
    await assertUrl(info.url ?? '');
    const tab = await attach(tabId);
    if (tab.crashed) throw new Error(CRASHED);
    return tab;
  }

  /** For going to a new address: the page being left does not matter, even when it cannot be attached. */
  async tabForNavigation(id?: number): Promise<Tab> {
    const tabId = id ?? this.current;
    const info = tabId === undefined ? null : await chrome.tabs.get(tabId).catch(() => null);
    if (!info && id !== undefined) throw new Error(`Tab ${id} is closed. Use tabs list.`);
    if (!info) return attach((await this.open()).id!);
    if (!this.session.tabs.some((t) => t.tabId === info.id)) assertUsable(info);
    await this.claim(info);
    // A page the debugger must not or cannot attach to is left first.
    if (offLimits(info.url) || !/^(https?:|about:blank)/.test(info.url ?? '')) await blank(info.id!);
    try {
      const tab = await attach(info.id!);
      if (!tab.crashed) await within(tab.send('Page.enable'), 2000, 'no answer');
      return tab;
    } catch {
      // Browser error pages, such as for a bad certificate, have a normal address but refuse the debugger.
      await detach(info.id!);
      await blank(info.id!);
      return attach(info.id!);
    }
  }

  private touch(tabId: number): void {
    const saved = this.session.tabs.find((t) => t.tabId === tabId);
    if (saved) saved.used = Date.now();
  }

  async claim(info: chrome.tabs.Tab, force = false): Promise<void> {
    const owner = await ownerOf(info.id!);
    if (owner?.id === this.session.id) return;
    if (owner && !force && inUse(owner.id)) {
      throw new Error(`Tab ${info.id} is in use by session "${owner.name}". Work in it together with sessions resume ${owner.id}, or take it with tabs select and force:true.`);
    }
    if (owner) owner.tabs = owner.tabs.filter((t) => t.tabId !== info.id);
    await addTab(this.session, info, false);
    changed();
  }
}

// Tabs that pages open. ----------------------------------------------------

const arriving = new Set<Promise<unknown>>();
export function expectTab(work: Promise<unknown>): void {
  const done = work.catch(() => undefined).finally(() => arriving.delete(done));
  arriving.add(done);
}
export const tabsArrived = () => Promise.all(arriving);

// Which sessions have a connected server. ---------------------------------

interface Connected {
  session: string;
  ref: SessionRef;
  at: number;
  /** Requests it is waiting for. */
  running: number;
}
const clients = new Map<number, Connected>();
export function requestStarted(client: number, session: string, ref: SessionRef): void {
  clients.set(client, { session, ref, at: Date.now(), running: (clients.get(client)?.running ?? 0) + 1 });
}
/** Resuming moves a client to another session. One that left during its request must not come back. */
export function requestEnded(client: number, session: string): void {
  const c = clients.get(client);
  if (c) clients.set(client, { ...c, session, at: Date.now(), running: c.running - 1 });
}

export async function agents(): Promise<Agent[]> {
  const sessions = await listSessions();
  return [...clients.values()].sort((a, b) => b.at - a.at).map((c) => ({
    client: c.ref.client ?? '',
    run: c.ref.run,
    folder: c.ref.folder,
    at: c.at,
    busy: c.running > 0,
    tabs: (sessions.find((s) => s.id === c.session)?.tabs ?? []).flatMap((t) =>
      t.tabId !== undefined && attached.has(t.tabId) ? [{ id: t.tabId, title: t.title || t.url }] : [],
    ),
  }));
}

/** Without a port nobody is connected, and nobody reports that they left. */
export const dropClients = () => clients.clear();

/** Programs connected to a session, without the one that asks. */
export const usersOf = (session: string, except?: SessionRef) =>
  [...clients.values()].filter((c) => c.session === session && c.ref.id !== except?.id).map((c) => c.ref.client ?? 'another program');
export const isBusy = (session: string) => [...clients.values()].some((c) => c.session === session && c.running > 0);
export const inUse = (session: string) => usersOf(session).length > 0;

export async function clientGone(client: number, tabsOf: (id: string) => Promise<number[]>): Promise<void> {
  const id = clients.get(client)?.session;
  clients.delete(client);
  if (id === undefined || inUse(id)) return;
  // The tabs stay open for a later resume; only the debugger bar goes away.
  await Promise.all((await tabsOf(id)).map(detach));
}
