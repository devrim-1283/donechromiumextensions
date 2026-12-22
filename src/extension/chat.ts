import type { Agent, ChatAgent, ChatAsk, ChatCommand, ChatEvent, ChatInfo, ChatItem, ChatRef, ChatState, TabUser } from '../shared/protocol.ts';
import { chatAllowed, settings } from './policy.ts';

export const PROGRAMS: Record<ChatAgent, string> = { claude: 'Claude Code', opencode: 'opencode', agy: 'Antigravity (agy)' };

/** Programs by the name they give when they connect. */
export const CLIENTS: Record<string, { name: string; chat?: ChatAgent }> = {
  'claude-code': { name: PROGRAMS.claude, chat: 'claude' },
  opencode: { name: PROGRAMS.opencode, chat: 'opencode' },
  'antigravity-client': { name: PROGRAMS.agy, chat: 'agy' },
  'codex-mcp-client': { name: 'Codex' },
};
export const readAgents = async (): Promise<Agent[]> => (await chrome.runtime.sendMessage('agents').catch(() => null)) ?? [];

function chatOf(user: { client: string; run?: string } | null): ChatRef | undefined {
  const agent = user ? CLIENTS[user.client]?.chat : undefined;
  return agent && user?.run ? { agent, id: user.run } : undefined;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const msg = (key: string, value = '') => chrome.i18n.getMessage(key, value);
const message = $<HTMLTextAreaElement>('message');
const search = $<HTMLInputElement>('chat-search');
const EMPTY: ChatState = { running: false, asks: [], commands: [], title: '', folder: '' };

let port: chrome.runtime.Port | undefined;
let shown: ChatRef | undefined;
let state = EMPTY;
let failure = '';
const lists = new Map<ChatAgent, ChatInfo[]>();
const errors = new Map<ChatAgent, string>();

function post(command: ChatCommand): void {
  if (!port) {
    const opened = chrome.runtime.connect({ name: 'chat' });
    port = opened;
    opened.onMessage.addListener((event: ChatEvent) => onEvent(event));
    // The extension restarted. The next message connects again.
    opened.onDisconnect.addListener(() => (port = undefined));
  }
  port.postMessage(command);
}

const isShown = (ref: ChatRef) => shown?.agent === ref.agent && shown.id === ref.id;

function onEvent(event: ChatEvent): void {
  if (event.ev === 'list') return onList(event);
  if (!isShown(event)) return;
  if (event.ev === 'items') return renderItems(event.items, event.reset);
  if (event.ev === 'error') failure = event.text;
  else state = event.state;
  renderState();
}

// Views -------------------------------------------------------------------

type View = 'home' | 'settings-view' | 'all-view';
let view: View = 'home';
/** What the visible tab was last found to be used by. Only news changes what is shown. */
let followed = '';
/** Chosen by hand, so it stays although the visible tab belongs to nobody. */
let picked = false;
const drafts = new Map<string, string>();
const keyOf = (ref: ChatRef | undefined) => (ref ? `${ref.agent}:${ref.id}` : '');

export function startChat(): void {
  $('open-settings').addEventListener('click', () => void show('settings-view'));
  for (const back of document.querySelectorAll('.to-home')) back.addEventListener('click', () => void show('home'));
  $('all-back').addEventListener('click', () => void show('settings-view'));
  $('open-all').addEventListener('click', () => void show('all-view'));
  $('chat-on').addEventListener('click', () => void chrome.storage.local.set({ chat: true }));
  $('chat-disable').addEventListener('click', () => void chrome.storage.local.set({ chat: false }));
  $('stop').addEventListener('click', () => shown && post({ t: 'chat', op: 'stop', ...shown }));
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    send();
  });
  message.addEventListener('keydown', onKey);
  message.addEventListener('input', renderCommands);
  search.addEventListener('input', renderList);
  chrome.storage.onChanged.addListener((changes) => {
    if (changes['chat'] || changes['enabled'] || changes['policy']) void renderHome(true);
  });
  chrome.tabs.onActivated.addListener(() => void follow());
  setInterval(() => void follow(), 1000);
  void show('home');
}

function setView(next: View): void {
  view = next;
  for (const id of ['home', 'settings-view', 'all-view']) $(id).hidden = id !== next;
}

async function show(next: View): Promise<void> {
  setView(next);
  if (next === 'home') return renderHome(true);
  if (next === 'all-view' && (await chatAllowed())) {
    $('chat-note').textContent = msg('chat_loading');
    post({ t: 'chat', op: 'list' });
    search.focus();
  }
}

async function renderHome(again = false): Promise<void> {
  const allowed = await chatAllowed();
  $('open-all').hidden = $('chat-disable').hidden = !allowed;
  $('chat-is-off').hidden = allowed;
  if (!allowed) setShown(undefined);
  if (again) followed = '';
  $('chat-off').hidden = allowed;
  if (allowed) await follow();
  else $('chat-none').hidden = true;
}

/** The conversation that works in the tab the user looks at. */
async function visible(): Promise<{ ref: ChatRef | undefined; now: string }> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const user = tab?.id === undefined ? null : ((await chrome.runtime.sendMessage({ userOf: tab.id }).catch(() => null)) as TabUser | null);
  const ref = chatOf(user);
  return { ref, now: `${tab?.id} ${keyOf(ref)}` };
}

async function follow(): Promise<void> {
  if (view !== 'home' || !(await chatAllowed())) return;
  const { ref, now } = await visible();
  if (now !== followed) {
    const moved = now.split(' ')[0] !== followed.split(' ')[0];
    followed = now;
    if (ref || moved) picked = false;
    if (!picked) setShown(ref);
  }
  await renderNone();
}

/** Stays until the user goes to another tab. */
export async function pickChat(ref: ChatRef): Promise<void> {
  followed = (await visible()).now;
  picked = true;
  setView('home');
  setShown({ agent: ref.agent, id: ref.id });
  await renderNone();
}

function setShown(ref: ChatRef | undefined): void {
  if (keyOf(ref) !== keyOf(shown)) {
    drafts.set(keyOf(shown), message.value);
    shown = ref;
    [state, failure] = [EMPTY, ''];
    message.value = drafts.get(keyOf(ref)) ?? '';
    $('messages').replaceChildren();
    if (ref) post({ t: 'chat', op: 'open', agent: ref.agent, id: ref.id });
    else if (port) post({ t: 'chat', op: 'idle' });
  }
  $('chat-one').hidden = !ref;
  renderState();
}

/** Nobody works in this tab: says so, and offers the conversations that use other tabs. */
async function renderNone(): Promise<void> {
  $('chat-none').hidden = Boolean(shown);
  if (shown) return;
  const [{ enabled }, agents] = await Promise.all([settings(), readAgents()]);
  const users = new Map(agents.flatMap((a) => (chatOf(a) ? [[keyOf(chatOf(a)), a] as const] : [])));
  $('none-title').textContent = msg(enabled ? 'none_title' : 'off_title');
  $('none-text').textContent = msg(enabled ? 'none_text' : 'none_off');
  $('users-title').hidden = !users.size;
  const rows = [...users.values()].map((a) => ({ ref: chatOf(a)!, name: CLIENTS[a.client]!.name, about: [a.folder, ...a.tabs.map((t) => t.title)].filter(Boolean).join(', ') }));
  const news = JSON.stringify(rows);
  if (news === shownUsers) return;
  shownUsers = news;
  $('users').replaceChildren(...rows.map((r) => row(r.name, r.about, () => void pickChat(r.ref))));
}
let shownUsers = '[]';

// List --------------------------------------------------------------------

function onList(event: Extract<ChatEvent, { ev: 'list' }>): void {
  lists.set(event.agent, event.chats);
  errors.set(event.agent, event.error ? `${PROGRAMS[event.agent]}: ${event.error}` : '');
  renderList();
}

function renderList(): void {
  const query = search.value.trim().toLowerCase();
  const all = [...lists.values()].flat().sort((a, b) => b.at - a.at);
  const found = all.filter((c) => `${c.title} ${c.folder} ${PROGRAMS[c.agent]}`.toLowerCase().includes(query));
  $('chats').replaceChildren(...found.slice(0, 100).map(chatRow));
  const problems = [...errors.values()].filter(Boolean).join('\n');
  $('chat-note').textContent = problems || (found.length ? '' : msg(lists.size < 3 ? 'chat_loading' : 'chat_none'));
}

function chatRow(c: ChatInfo): HTMLLIElement {
  const li = row(c.title || msg('chat_untitled'), describe(c), () => void pickChat(c));
  li.classList.toggle('busy', c.elsewhere === 'busy');
  return li;
}

function row(title: string, about: string, act: () => void): HTMLLIElement {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.append(element('strong', '', title), element('span', '', about));
  button.addEventListener('click', act);
  li.append(button);
  return li;
}

const DAY = 86_400_000;
function describe(c: ChatInfo): string {
  const options: Intl.DateTimeFormatOptions = Date.now() - c.at < DAY ? { timeStyle: 'short' } : { dateStyle: 'medium' };
  const when = c.elsewhere === 'busy' ? msg('agent_busy') : new Date(c.at).toLocaleString(document.documentElement.lang, options);
  return `${PROGRAMS[c.agent]}, ${c.folder}, ${when}`;
}

function renderHead(): void {
  $('chat-title').textContent = shown ? state.title || PROGRAMS[shown.agent] : 'Chromium MCP';
  $('chat-where').textContent = shown ? [PROGRAMS[shown.agent], state.folder].filter(Boolean).join(', ') : '';
}

// Conversation ------------------------------------------------------------

function renderItems(items: ChatItem[], reset: boolean): void {
  const list = $('messages');
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  if (reset) list.replaceChildren();
  for (const item of items) {
    const li = messageRow(item);
    const old = [...list.children].find((c) => (c as HTMLElement).dataset['id'] === item.id);
    if (old) old.replaceWith(li);
    else list.append(li);
  }
  if (reset || atEnd) list.scrollTop = list.scrollHeight;
}

function messageRow(item: ChatItem): HTMLLIElement {
  const li = document.createElement('li');
  li.dataset['id'] = item.id;
  li.className = `${item.role} ${item.state ?? ''}`.trim();
  if (item.role === 'tool') [li.textContent, li.title] = [item.text, item.text];
  else li.append(...blocks(item.text));
  return li;
}

/** Code blocks, inline code and bold are enough to read an answer. Everything is set as text, never as HTML. */
function blocks(text: string): HTMLElement[] {
  return text.split(/^```.*$/m).flatMap((part, i) => {
    const body = part.replace(/^\n+|\n+$/g, '');
    if (!body) return [];
    if (i % 2) return [element('pre', '', body)];
    const p = document.createElement('p');
    p.append(...body.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map(inline));
    return [p];
  });
}
function inline(text: string): Node {
  if (/^`.+`$/.test(text)) return element('code', '', text.slice(1, -1));
  if (/^\*\*.+\*\*$/.test(text)) return element('strong', '', text.slice(2, -2));
  return document.createTextNode(text);
}

export function element(tag: string, className: string, text: string): HTMLElement {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function statusText(): string {
  if (failure) return failure;
  if (state.asks.length) return msg('chat_waits');
  if (state.running) return msg('chat_working');
  if (state.elsewhere) return msg(state.elsewhere === 'busy' ? 'chat_elsewhere_busy' : 'chat_elsewhere_idle');
  return '';
}

let shownAsks = '';
function renderState(): void {
  renderHead();
  const status = $('chat-status');
  status.textContent = statusText();
  status.classList.toggle('failed', Boolean(failure));
  $('send').hidden = state.running;
  $('stop').hidden = !state.running;
  $<HTMLButtonElement>('send').disabled = state.elsewhere === 'busy';
  const asks = JSON.stringify(state.asks);
  if (asks !== shownAsks) $('asks').replaceChildren(...state.asks.map(askCard));
  shownAsks = asks;
  renderCommands();
}

function askCard(ask: ChatAsk): HTMLElement {
  const card = element('div', 'ask', '');
  const buttons = document.createElement('div');
  buttons.append(answerButton(ask, true), answerButton(ask, false));
  card.append(element('strong', '', msg('chat_ask', ask.title)), element('pre', '', ask.detail), buttons);
  return card;
}

function answerButton(ask: ChatAsk, allowed: boolean): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = msg(allowed ? 'chat_allow' : 'chat_deny');
  if (allowed) button.className = 'main';
  // Someone who is typing must not allow something with a stray key or click.
  button.disabled = allowed;
  setTimeout(() => (button.disabled = false), 600);
  button.addEventListener('click', () => shown && post({ t: 'chat', op: 'answer', ...shown, ask: ask.id, allow: allowed }));
  return button;
}

function send(): void {
  const text = message.value.trim();
  if (!text || !shown || state.running || state.elsewhere === 'busy') return;
  failure = '';
  post({ t: 'chat', op: 'send', ...shown, text });
  message.value = '';
  renderCommands();
  $('messages').scrollTop = $('messages').scrollHeight;
}

function onKey(e: KeyboardEvent): void {
  // Enter also confirms a word of an input method.
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  send();
}

function renderCommands(): void {
  const typed = /^\/(\S*)$/.exec(message.value)?.[1]?.toLowerCase();
  const found = typed === undefined ? [] : state.commands.filter((c) => c.toLowerCase().includes(typed)).slice(0, 30);
  $('commands').hidden = !found.length;
  $('commands').replaceChildren(
    ...found.map((name) => {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `/${name}`;
      button.addEventListener('click', () => {
        message.value = `/${name} `;
        message.focus();
        renderCommands();
      });
      li.append(button);
      return li;
    }),
  );
}
