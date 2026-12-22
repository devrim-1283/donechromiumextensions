import type { SessionRef, TabUser } from '../shared/protocol.ts';
import { offLimits } from './policy.ts';

export interface SavedTab {
  tabId?: number;
  url: string;
  title: string;
  /** Opened by the session, as opposed to a tab the user already had. */
  own: boolean;
  opener?: number;
  /** When an agent last worked in it. */
  used?: number;
}
export interface Session {
  id: string;
  name: string;
  created: number;
  used: number;
  color: chrome.tabGroups.TabGroup['color'];
  note?: string;
  /** The conversation that worked here last. It stays known after its program has left. */
  by?: TabUser;
  /** Saved for someone to continue. */
  saved?: boolean;
  tabs: SavedTab[];
  current?: number;
  actions: Action[];
}
export interface Action {
  at: number;
  text: string;
  /** Seat and program that did it. */
  seat?: string;
  by?: string;
}
/** Where one connected server works. Several seats can share a session. */
export interface Seat {
  session: string;
  /** Each seat has its own current tab, so programs that share a session do not steer each other. */
  current?: number;
  /** Until when this seat knows what the others did. */
  seen: number;
}

const COLORS: Session['color'][] = ['blue', 'purple', 'cyan', 'orange', 'green', 'pink', 'yellow', 'red'];
const KEEP = 100;

let loaded: Promise<Record<string, Session>> | undefined;
let seated: Promise<Record<string, Seat>> | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

const all = () => (loaded ??= chrome.storage.local.get({ sessions: {} }).then((r) => r['sessions'] as Record<string, Session>));
/** Kept on disk, so a server finds its session again after the extension reloads. */
const seats = () => (seated ??= chrome.storage.local.get({ seats: {} }).then((r) => r['seats'] as Record<string, Seat>));

function persist(): void {
  clearTimeout(timer);
  timer = setTimeout(() => void flush(), 150);
}

/** Writes at once, for changes the user must not lose if the browser closes right after. */
export async function flush(): Promise<void> {
  clearTimeout(timer);
  await chrome.storage.local.set({ sessions: await all(), seats: await seats() });
}

export async function seatOf(ref: SessionRef): Promise<Seat> {
  const map = await seats();
  const seat = (map[ref.id] ??= { session: ref.id, seen: Date.now() });
  const old = Object.entries(map).sort(([, a], [, b]) => b.seen - a.seen).slice(KEEP);
  for (const [id] of old) delete map[id];
  return seat;
}

/**
 * A conversation that comes back with a new server, as with every turn from the side panel,
 * goes on in its earlier session and tabs, unless another program works there.
 */
export async function continueRun(ref: SessionRef, isFree: (session: string) => boolean): Promise<void> {
  const map = await seats();
  if (!ref.run || map[ref.id]) return;
  const mine = Object.values(await all()).filter((s) => s.by?.run === ref.run && s.by?.client === ref.client && s.tabs.length && isFree(s.id));
  const last = mine.sort((a, b) => b.used - a.used)[0];
  if (last) map[ref.id] = { session: last.id, seen: Date.now() };
}

export async function userOf(tabId: number): Promise<TabUser | null> {
  return (await ownerOf(tabId))?.by ?? null;
}

export async function sessionFor(ref: SessionRef): Promise<Session> {
  const session = await findOrCreate(ref);
  if (ref.client && ref.run) session.by = { client: ref.client, run: ref.run };
  return session;
}

async function findOrCreate(ref: SessionRef): Promise<Session> {
  const sessions = await all();
  const id = (await seatOf(ref)).session;
  const existing = sessions[id];
  if (existing) {
    existing.used = Date.now();
    persist();
    return existing;
  }
  const session: Session = {
    id,
    name: ref.name,
    created: Date.now(),
    used: Date.now(),
    color: COLORS[Object.keys(sessions).length % COLORS.length]!,
    tabs: [],
    actions: [],
  };
  sessions[id] = session;
  prune(sessions);
  persist();
  return session;
}

function prune(sessions: Record<string, Session>): void {
  const old = Object.values(sessions).sort((a, b) => b.used - a.used).slice(KEEP);
  for (const s of old) delete sessions[s.id];
}

/** What the other seats of the session did since this one last looked. */
export async function newsFor(ref: SessionRef): Promise<Action[]> {
  const [seat, session] = [await seatOf(ref), await sessionFor(ref)];
  const news = session.actions.filter((a) => a.seat !== undefined && a.seat !== ref.id && a.at > seat.seen);
  seat.seen = Date.now();
  persist();
  return news;
}

export const allSessions = async (): Promise<Session[]> => Object.values(await all());

/** The current tab of the session and of every program in it. */
export async function currentTabs(s: Session): Promise<(number | undefined)[]> {
  return [s.current, ...Object.values(await seats()).filter((x) => x.session === s.id).map((x) => x.current)];
}

export async function listSessions(): Promise<Session[]> {
  return Object.values(await all()).filter((s) => s.tabs.length || s.note).sort((a, b) => b.used - a.used);
}

export async function findSession(query: string): Promise<Session> {
  const q = query.toLowerCase();
  const list = Object.values(await all()).sort((a, b) => b.used - a.used);
  const exact = list.filter((s) => s.id === query || s.name.toLowerCase() === q);
  const found = exact.length ? exact : list.filter((s) => s.name.toLowerCase().includes(q));
  if (found.length === 0) throw new Error(`No session "${query}". Use sessions list.`);
  if (found.length > 1) throw new Error(`"${query}" matches several sessions: ${found.map((s) => `${s.id} "${s.name}"`).join(', ')}`);
  return found[0]!;
}

export async function deleteSession(id: string): Promise<void> {
  delete (await all())[id];
  await flush();
}

export async function ownerOf(tabId: number): Promise<Session | undefined> {
  return Object.values(await all()).find((s) => s.tabs.some((t) => t.tabId === tabId));
}

export function logAction(s: Session, ref: SessionRef, text: string): void {
  s.actions.push({ at: Date.now(), text: text.slice(0, 200), seat: ref.id, by: ref.client });
  if (s.actions.length > 50) s.actions.shift();
  persist();
}

export const changed = persist;

// Tabs --------------------------------------------------------------------

export async function addTab(s: Session, tab: chrome.tabs.Tab, own: boolean, opener?: number): Promise<void> {
  if (tab.id === undefined || s.tabs.some((t) => t.tabId === tab.id)) return;
  s.tabs.push({ tabId: tab.id, url: tab.pendingUrl ?? tab.url ?? '', title: tab.title ?? '', own, opener, used: Date.now() });
  persist();
  if (own) await group(s, tab);
}

async function group(s: Session, tab: chrome.tabs.Tab): Promise<void> {
  const existing = await groupOf(s, tab.windowId);
  try {
    const options = existing === undefined
      ? { tabIds: [tab.id!] as [number], createProperties: { windowId: tab.windowId } }
      : { tabIds: [tab.id!] as [number], groupId: existing };
    const groupId = await chrome.tabs.group(options);
    if (existing === undefined) await chrome.tabGroups.update(groupId, { title: s.name, color: s.color });
  } catch {
    // Popup windows have no tab strip, so nothing to group there.
  }
}

async function groupOf(s: Session, windowId: number): Promise<number | undefined> {
  for (const t of s.tabs) {
    if (!t.own || t.tabId === undefined) continue;
    const live = await chrome.tabs.get(t.tabId).catch(() => null);
    if (live && live.windowId === windowId && live.groupId !== -1) return live.groupId;
  }
  return undefined;
}

export async function renameGroup(s: Session): Promise<void> {
  for (const t of s.tabs) {
    if (!t.own || t.tabId === undefined) continue;
    const live = await chrome.tabs.get(t.tabId).catch(() => null);
    if (live && live.groupId !== -1) await chrome.tabGroups.update(live.groupId, { title: s.name });
  }
}

async function windowFor(s: Session): Promise<number | undefined> {
  const current = s.current === undefined ? null : await chrome.tabs.get(s.current).catch(() => null);
  if (current) return current.windowId;
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  return last?.type === 'normal' ? last.id : undefined;
}

async function createTab(s: Session, url: string): Promise<chrome.tabs.Tab> {
  const windowId = await windowFor(s);
  if (windowId !== undefined) return chrome.tabs.create({ url, active: false, windowId });
  return (await chrome.windows.create({ url, focused: false }))!.tabs![0]!;
}

export async function openTab(s: Session, url = 'about:blank'): Promise<chrome.tabs.Tab> {
  const tab = await createTab(s, url);
  await addTab(s, tab, true);
  s.current = tab.id;
  persist();
  return tab;
}

/** Tab ids change when the browser restarts, so a restored tab is known by its address. */
async function findRestored(open: chrome.tabs.Tab[], t: SavedTab): Promise<chrome.tabs.Tab | undefined> {
  for (const o of open) if (o.url === t.url && !(await ownerOf(o.id!))) return o;
  return undefined;
}

/** A tab with the same address may be the user's; the session's own ones come back in its group. */
async function inGroupOf(s: Session, tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.groupId === -1) return false;
  return (await chrome.tabGroups.get(tab.groupId).catch(() => null))?.title === s.name;
}

async function bringBack(s: Session, t: SavedTab, open: chrome.tabs.Tab[]): Promise<'kept' | 'opened'> {
  const same = open.find((o) => o.id === t.tabId);
  const live = same ?? (await findRestored(open, t));
  const tab = live ?? (await createTab(s, t.url));
  if (!same) t.own = !live || (t.own && (await inGroupOf(s, live)));
  t.tabId = tab.id;
  if (t.own && tab.groupId === -1) await group(s, tab);
  return live ? 'kept' : 'opened';
}

/** Brings a session's tabs back: live ones as they are, restored ones by address, the rest reopened. */
export async function reopen(s: Session): Promise<{ kept: number; opened: number }> {
  const open = await chrome.tabs.query({});
  const result = { kept: 0, opened: 0 };
  // Changed in place: another program may be working in these tabs right now.
  for (const t of [...s.tabs]) if (!offLimits(t.url)) result[await bringBack(s, t, open)]++;
  s.current = (s.tabs.find((t) => t.tabId === s.current) ?? s.tabs[0])?.tabId;
  persist();
  return result;
}

export async function onTabUpdated(tab: chrome.tabs.Tab): Promise<void> {
  const s = await ownerOf(tab.id!);
  const saved = s?.tabs.find((t) => t.tabId === tab.id);
  if (!saved) return;
  if (tab.url && tab.url !== 'about:blank') saved.url = tab.url;
  if (tab.title) saved.title = tab.title;
  persist();
}

export async function onTabRemoved(tabId: number, windowClosing: boolean): Promise<void> {
  const s = await ownerOf(tabId);
  if (!s) return;
  // Closing the window or quitting is not "I am done with these pages": keep them resumable.
  if (windowClosing) for (const t of s.tabs) t.tabId = t.tabId === tabId ? undefined : t.tabId;
  else s.tabs = s.tabs.filter((t) => t.tabId !== tabId);
  if (s.current === tabId) s.current = s.tabs.findLast((t) => t.tabId !== undefined)?.tabId;
  persist();
}

/** Tab ids start over with every browser run. */
export async function forgetTabIds(): Promise<void> {
  for (const s of Object.values(await all())) {
    for (const t of s.tabs) t.tabId = undefined;
    s.current = undefined;
  }
  for (const seat of Object.values(await seats())) seat.current = undefined;
  persist();
}
