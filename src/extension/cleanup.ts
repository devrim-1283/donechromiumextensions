import { inUse, isBusy } from './manager.ts';
import { allSessions, currentTabs, flush, logAction, onTabRemoved, type SavedTab, type Session } from './sessions.ts';

const MINUTE = 60_000;

/**
 * How long a tab may stay unused. An agent that left keeps its tabs about as long as it worked, so a crash or an
 * account change can be continued, while scripts that connect for a few seconds do not pile up tabs.
 */
export function idleLimit(s: Pick<Session, 'saved' | 'used' | 'created'>, connected: boolean): number {
  if (connected) return 10 * MINUTE;
  if (s.saved) return 60 * MINUTE;
  return Math.min(Math.max(s.used - s.created, MINUTE), 10 * MINUTE);
}

/** Closes tabs that agents opened and no longer use. Tabs of the user, and the one on screen, stay. */
export async function closeUnused(): Promise<void> {
  let closed = 0;
  for (const s of await allSessions()) if (!isBusy(s.id)) closed += await closeUnusedOf(s);
  if (closed) await flush();
}

async function closeUnusedOf(s: Session): Promise<number> {
  const connected = inUse(s.id);
  const keep = connected ? await currentTabs(s) : [];
  const limit = idleLimit(s, connected);
  let closed = 0;
  for (const t of s.tabs.filter((x) => x.own && x.tabId !== undefined && !keep.includes(x.tabId))) {
    const lastUse = connected ? (t.used ?? s.used) : s.used;
    if ((await isUnused(t, lastUse, limit)) && !isBusy(s.id)) closed += await close(s, t, connected);
  }
  return closed;
}

/** Tab ids are used again after a restart, so the address must still be the one the agent left there. */
async function isUnused(t: SavedTab, lastUse: number, limit: number): Promise<boolean> {
  const tab = await chrome.tabs.get(t.tabId!).catch(() => null);
  if (!tab || tab.active || (tab.url !== t.url && tab.url !== 'about:blank')) return false;
  return Date.now() - Math.max(lastUse, tab.lastAccessed ?? 0) >= limit;
}

async function close(s: Session, t: SavedTab, connected: boolean): Promise<number> {
  const id = t.tabId!;
  if (connected) {
    await onTabRemoved(id, false);
    logAction(s, { id: 'cleanup', name: '', client: 'browser' }, `closed tab ${id}, because nobody used it for 10 minutes`);
  }
  // Without the id the address stays in the session, so resume can open the page again.
  t.tabId = undefined;
  await chrome.tabs.remove(id).catch(() => undefined);
  return 1;
}
