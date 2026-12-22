import { HOST_NAME, type BrowserInfo, type ChatCommand, type ChatEvent, type FromExtension, type Reply, type ToExtension } from '../shared/protocol.ts';
import { closeUnused } from './cleanup.ts';
import { agents, attach, attachedTabs, clientGone, detachAll, dropClients, expectTab, forget, inUse, onDebuggerEvent, requestEnded, requestStarted } from './manager.ts';
import { invoke } from './methods.ts';
import { chatAllowed, loadRules, offLimits, settings } from './policy.ts';
import { addTab, continueRun, forgetTabIds, listSessions, onTabRemoved, onTabUpdated, ownerOf, sessionFor, userOf } from './sessions.ts';

let port: chrome.runtime.Port | undefined;

// Listeners are registered synchronously so a restarted worker still gets its events.
chrome.debugger.onEvent.addListener(onDebuggerEvent);
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId !== undefined) forget(source.tabId);
  // "Cancel" on the browser's debugging bar means stop.
  if (reason === 'canceled_by_user') void chrome.storage.local.set({ enabled: false });
});
chrome.tabs.onUpdated.addListener((_id, change, tab) => {
  if (change.url || change.title) void onTabUpdated(tab);
});
chrome.tabs.onRemoved.addListener((id, info) => {
  forget(id);
  void chrome.storage.session.remove(`docs:${id}`);
  void onTabRemoved(id, info.isWindowClosing);
});
chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => expectTab(adopt(d.sourceTabId, d.tabId)));
chrome.tabs.onActivated.addListener(({ windowId, tabId }) => {
  shown.set(windowId, [shown.get(windowId)?.[1], tabId]);
});
// Only the panel asks.
chrome.runtime.onMessage.addListener((msg: 'agents' | { userOf: number }, _sender, reply) => {
  if (msg === 'agents') void agents().then(reply, () => reply([]));
  else void userOf(msg.userOf).then(reply, () => reply(null));
  return true;
});
chrome.runtime.onStartup.addListener(() => void forgetTabIds().then(connect));
chrome.runtime.onInstalled.addListener(() => void connect());
void openFromToolbar();
chrome.alarms.onAlarm.addListener(() => {
  void connect();
  void closeUnused();
});
chrome.storage.onChanged.addListener((changes, area) => {
  void loadRules();
  void chatAllowed().then((allowed) => allowed || post({ t: 'chat', op: 'off' }));
  if (area !== 'local') return;
  if (changes['enabled']) void toggle();
  else if (changes['label']) void announce();
});
void chrome.alarms.create('connect', { periodInMinutes: 0.5 });
void connect();

/** The toolbar icon opens the side panel. Browsers without one, such as Opera, show the same page as a popup. */
async function openFromToolbar(): Promise<void> {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch {
    await chrome.action.setPopup({ popup: 'panel.html' });
  }
}

/**
 * A tab that a session's page opened joins that session.
 * tabs.onCreated cannot tell: for a background page it names the visible tab as the opener.
 */
async function adopt(sourceId: number, tabId: number): Promise<void> {
  const owner = await ownerOf(sourceId);
  const opened = await chrome.tabs.get(tabId);
  if (offLimits(opened.url || opened.pendingUrl)) return;
  if (!owner || !inUse(owner.id) || (await ownerOf(tabId))) return;
  // Follow only while Claude is attached, not when the user browses on in a session tab.
  if (!(await attachedTabs()).some((t) => t.id === sourceId)) return;
  const [source, tab] = await Promise.all([chrome.tabs.get(sourceId), chrome.tabs.get(tabId)]);
  await addTab(owner, tab, true, sourceId);
  if (tab.active && !source.active) await showPrevious(tab);
  await attach(tabId).catch(() => undefined);
}

/** The previous and the current visible tab of each window. */
const shown = new Map<number, [previous: number | undefined, current: number]>();

/** Links opened by a background page should not pull the user away from what they are reading. */
async function showPrevious(tab: chrome.tabs.Tab): Promise<void> {
  const pair = shown.get(tab.windowId);
  const back = pair?.[1] === tab.id ? pair?.[0] : (pair?.[1] ?? tab.openerTabId);
  if (back !== undefined) await chrome.tabs.update(back, { active: true }).catch(() => undefined);
}

async function toggle(): Promise<void> {
  const { enabled } = await settings();
  if (enabled) return connect();
  await detachAll();
  port?.disconnect();
  port = undefined;
  dropClients();
  await status({ connected: false });
}

async function status(s: { connected: boolean; error?: string }): Promise<void> {
  await chrome.storage.session.set({ status: { error: '', ...s } });
  await chrome.action.setBadgeText({ text: s.error ? '!' : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#b91c1c' });
}

interface Brand {
  brand: string;
  version: string;
}
function product(): { name: string; version: string } {
  const data = (navigator as unknown as { userAgentData?: { brands: Brand[] } }).userAgentData;
  const real = (data?.brands ?? []).filter((b) => !/Not.*Brand/i.test(b.brand));
  const best = real.find((b) => b.brand !== 'Chromium') ?? real[0];
  return { name: best?.brand ?? 'Chromium', version: best?.version ?? '' };
}

async function describeBrowser(): Promise<BrowserInfo> {
  const { id } = (await chrome.storage.local.get('id')) as { id?: string };
  const own = id ?? crypto.randomUUID();
  if (!id) await chrome.storage.local.set({ id: own });
  return {
    id: own,
    ...product(),
    label: (await settings()).label || `profile ${own.slice(0, 4)}`,
    extensionVersion: chrome.runtime.getManifest().version,
  };
}

const post = (msg: FromExtension) => port?.postMessage(msg);
const announce = async () => post({ t: 'browser', browser: await describeBrowser() });

let connecting = false;
async function connect(): Promise<void> {
  if (port || connecting) return;
  connecting = true;
  try {
    if ((await settings()).enabled) await openPort();
  } finally {
    connecting = false;
  }
}

async function openPort(): Promise<void> {
  // An open native port also keeps this worker alive.
  const opened = chrome.runtime.connectNative(HOST_NAME);
  port = opened;
  opened.onMessage.addListener((msg: ToExtension) => void onHost(msg));
  opened.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message ?? '';
    if (port !== opened) return;
    port = undefined;
    dropClients();
    void status({ connected: false, error: error || 'The local helper stopped.' });
    setTimeout(() => void connect(), 2000);
  });
  await announce();
  // The helper can be gone again by now, and has then reported why.
  if (port === opened) await status({ connected: true });
}

// Chat: passes messages between the side panels and the host. -------------

const panels = new Set<chrome.runtime.Port>();
chrome.runtime.onConnect.addListener((panel) => {
  if (panel.name !== 'chat' || !panel.sender?.url?.startsWith(chrome.runtime.getURL(''))) return;
  panels.add(panel);
  panel.onMessage.addListener((msg: ChatCommand) => void onPanel(panel, msg));
  panel.onDisconnect.addListener(() => {
    panels.delete(panel);
    if (!panels.size) post({ t: 'chat', op: 'idle' });
  });
});

async function onPanel(panel: chrome.runtime.Port, msg: ChatCommand): Promise<void> {
  if (!(await chatAllowed())) return;
  if (port) return void post({ ...msg, t: 'chat' });
  panel.postMessage({ t: 'chat', ev: 'list', agent: 'claude', chats: [], error: chrome.i18n.getMessage('chat_offline') } satisfies ChatEvent);
}

async function onHost(msg: ToExtension): Promise<void> {
  if (msg.t === 'chat') return panels.forEach((p) => p.postMessage(msg));
  if (msg.t === 'client_gone') {
    await clientGone(msg.client, async (id) => {
      const s = (await listSessions()).find((x) => x.id === id);
      return (s?.tabs ?? []).flatMap((t) => (t.tabId === undefined ? [] : [t.tabId]));
    });
    return;
  }
  const { client, id, session, method, params } = msg;
  // After a reconnect the same client number means another program.
  const asked = port;
  const answer = (res: { ok: boolean; result?: Reply; error?: string }) => {
    if (port === asked) post({ t: 'res', client, id, ...res });
  };
  try {
    await continueRun(session, (id) => !inUse(id));
    requestStarted(client, (await sessionFor(session)).id, session);
    const result = await invoke(session, method, params);
    answer({ ok: true, result });
  } catch (e) {
    answer({ ok: false, error: friendly(e) });
  } finally {
    const now = (await sessionFor(session)).id;
    if (port === asked) requestEnded(client, now);
  }
}

function friendly(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  if (/Cannot access|Cannot attach|chrome:\/\//i.test(text)) return `The browser does not allow extensions on this page. (${text})`;
  // Protocol errors arrive as JSON.
  const code = /^\{"code":-?\d+,"message":"(.*?)"/.exec(text);
  return code ? code[1]! : text;
}
