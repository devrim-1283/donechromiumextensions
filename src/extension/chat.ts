import type { ChatAgent, ChatAsk, ChatCommand, ChatEvent, ChatInfo, ChatItem, ChatRef, ChatState } from '../shared/protocol.ts';
import { chatAllowed } from './policy.ts';

export const PROGRAMS: Record<ChatAgent, string> = { claude: 'Claude Code', opencode: 'opencode', agy: 'Antigravity (agy)' };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const msg = (key: string, value = '') => chrome.i18n.getMessage(key, value);
const message = $<HTMLTextAreaElement>('message');
const search = $<HTMLInputElement>('chat-search');
const EMPTY: ChatState = { running: false, asks: [], commands: [] };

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

export function startChat(): void {
  $('show-browser').addEventListener('click', () => void showView('browser'));
  $('show-chat').addEventListener('click', () => void showView('chat'));
  $('chat-on').addEventListener('click', () => void allow(true));
  $('chat-disable').addEventListener('click', () => void allow(false));
  $('chat-back').addEventListener('click', () => void leave());
  $('stop').addEventListener('click', () => shown && post({ t: 'chat', op: 'stop', ...shown }));
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    send();
  });
  message.addEventListener('keydown', onKey);
  message.addEventListener('input', renderCommands);
  search.addEventListener('input', renderList);
  void showView('browser');
}

async function showView(view: 'browser' | 'chat'): Promise<void> {
  for (const name of ['browser', 'chat']) {
    $(`${name}-view`).hidden = name !== view;
    $(`show-${name}`).ariaCurrent = String(name === view);
  }
  if (view === 'chat') await render();
  else if (port) post({ t: 'chat', op: 'idle' });
}

async function allow(chat: boolean): Promise<void> {
  await chrome.storage.local.set({ chat });
  shown = undefined;
  await render();
}

async function render(): Promise<void> {
  const allowed = await chatAllowed();
  $('chat-off').hidden = allowed;
  $('chat-list').hidden = !allowed || Boolean(shown);
  $('chat-one').hidden = !allowed || !shown;
  if (!allowed) return;
  if (shown) return post({ t: 'chat', op: 'open', agent: shown.agent, id: shown.id });
  $('chat-note').textContent = msg('chat_loading');
  post({ t: 'chat', op: 'list' });
}

export function openChat(ref: ChatRef): void {
  shown = { agent: ref.agent, id: ref.id };
  [state, failure] = [EMPTY, ''];
  $('messages').replaceChildren();
  renderHead();
  renderState();
  void showView('chat');
}

async function leave(): Promise<void> {
  shown = undefined;
  post({ t: 'chat', op: 'idle' });
  await render();
  search.focus();
}

// List --------------------------------------------------------------------

function onList(event: Extract<ChatEvent, { ev: 'list' }>): void {
  lists.set(event.agent, event.chats);
  errors.set(event.agent, event.error ? `${PROGRAMS[event.agent]}: ${event.error}` : '');
  renderList();
  renderHead();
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
  const li = document.createElement('li');
  li.classList.toggle('busy', c.elsewhere === 'busy');
  const button = document.createElement('button');
  button.type = 'button';
  button.append(element('strong', '', c.title || msg('chat_untitled')), element('span', '', describe(c)));
  button.addEventListener('click', () => openChat(c));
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
  if (!shown) return;
  const info = lists.get(shown.agent)?.find((c) => c.id === shown!.id);
  $('chat-title').textContent = info?.title || msg('chat_untitled');
  $('chat-where').textContent = [PROGRAMS[shown.agent], info?.folder].filter(Boolean).join(', ');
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

function element(tag: string, className: string, text: string): HTMLElement {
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
