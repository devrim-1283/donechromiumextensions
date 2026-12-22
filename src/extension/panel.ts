import type { Agent, ChatAgent } from '../shared/protocol.ts';
import { openChat, PROGRAMS, startChat } from './chat.ts';
import { settings } from './policy.ts';

interface Status {
  connected: boolean;
  error: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const msg = (key: string, value = '') => chrome.i18n.getMessage(key, value);

document.documentElement.lang = chrome.i18n.getUILanguage();
for (const el of document.querySelectorAll<HTMLElement>('[data-i18n]')) el.textContent = msg(el.dataset['i18n']!);
for (const el of document.querySelectorAll<HTMLElement>('[data-i18n-label]')) {
  el.setAttribute('aria-label', msg(el.dataset['i18nLabel']!));
  if (!el.matches('ol')) el.setAttribute('placeholder', msg(el.dataset['i18nLabel']!));
}
$('host').setAttribute('aria-label', msg('add_label'));

const toggle = $<HTMLInputElement>('enabled');
const label = $<HTMLInputElement>('label');

async function readStatus(): Promise<Status> {
  const { status } = (await chrome.storage.session.get('status')) as { status?: Status };
  return status ?? { connected: false, error: '' };
}

function statusText(on: boolean, s: Status, count: number): string {
  if (!on) return msg('off_hint');
  if (/not found|forbidden/i.test(s.error)) return msg('host_missing');
  if (s.error) return msg('host_error', s.error);
  return count ? '' : msg('waiting');
}

async function render(): Promise<void> {
  const [own, s, agents] = await Promise.all([settings(), readStatus(), readAgents()]);
  toggle.checked = own.enabled;
  $('title').textContent = msg(own.enabled ? 'on_title' : 'off_title');
  $('status').textContent = statusText(own.enabled, s, agents.length);
  const failed = own.enabled && Boolean(s.error);
  $('command').hidden = !(failed && /not found|forbidden/i.test(s.error));
  document.body.classList.toggle('on', own.enabled && !failed);
  document.body.classList.toggle('failed', failed);
  if (document.activeElement !== label) label.value = own.label;
  $('blocked').replaceChildren(...own.blockedHosts.map(blockedRow));
  renderAgents(own.enabled ? agents : []);
  await renderBlockThis(own.blockedHosts);
}

function blockedRow(host: string): HTMLLIElement {
  const li = document.createElement('li');
  const name = document.createElement('span');
  name.textContent = host;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '×';
  remove.setAttribute('aria-label', msg('remove', host));
  remove.addEventListener('click', () => void setBlocked((list) => list.filter((h) => h !== host)));
  li.append(name, remove);
  return li;
}

async function setBlocked(change: (list: string[]) => string[]): Promise<void> {
  const { blockedHosts } = await settings();
  await chrome.storage.local.set({ blockedHosts: [...new Set(change(blockedHosts))].sort() });
}

const hostOf = (text: string): string => {
  const url = /^https?:\/\//.test(text) ? text : `https://${text.replace(/^\*\./, '')}`;
  return URL.canParse(url) ? new URL(url).hostname : '';
};

async function renderBlockThis(blocked: string[]): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const host = tab?.url?.startsWith('http') ? hostOf(tab.url) : '';
  const button = $<HTMLButtonElement>('block-this');
  button.hidden = !host || blocked.includes(host);
  button.textContent = msg('block_this', host);
  button.onclick = () => void setBlocked((list) => [...list, host]);
}

const CLIENTS: Record<string, { name: string; chat?: ChatAgent }> = {
  'claude-code': { name: PROGRAMS.claude, chat: 'claude' },
  opencode: { name: PROGRAMS.opencode, chat: 'opencode' },
  'antigravity-client': { name: PROGRAMS.agy, chat: 'agy' },
  'codex-mcp-client': { name: 'Codex' },
};
const readAgents = async (): Promise<Agent[]> => (await chrome.runtime.sendMessage('agents').catch(() => null)) ?? [];

/** Only the agents: drawing the rest again would take the focus away from the user. */
async function refreshAgents(): Promise<void> {
  if (!toggle.checked) return;
  const agents = await readAgents();
  if (Boolean(agents.length) === $('agents').hidden) return render();
  renderAgents(agents);
}

let shownAgents = '[]';
function renderAgents(agents: Agent[]): void {
  const rows = agents.map((a) => ({ ...a, when: a.busy ? msg('agent_busy') : ago(a.at), at: 0 }));
  // Drawing again would drop the focus and a selected id, so only do it for news.
  const now = JSON.stringify(rows);
  if (now === shownAgents) return;
  shownAgents = now;
  $('agents').hidden = !rows.length;
  $('agent-list').replaceChildren(...rows.map(agentRow));
}

function agentRow(a: Agent & { when: string }): HTMLLIElement {
  const li = document.createElement('li');
  li.classList.toggle('busy', a.busy);
  const head = element('div', 'agent');
  head.append(element('strong', '', CLIENTS[a.client]?.name ?? (a.client || msg('agent_unknown'))), element('span', '', a.when));
  li.append(head);
  if (a.folder) li.append(element('div', 'hint', msg('agent_folder', a.folder)));
  if (a.run) {
    const run = element('div', 'run', a.run);
    run.title = msg('agent_run');
    li.append(run);
  }
  li.append(...a.tabs.map(tabButton));
  const chat = CLIENTS[a.client]?.chat;
  if (chat && a.run) li.append(linkButton(msg('chat_open'), () => openChat({ agent: chat, id: a.run! })));
  return li;
}

function element(tag: string, className: string, text = ''): HTMLElement {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function tabButton(tab: Agent['tabs'][number]): HTMLButtonElement {
  return linkButton(tab.title, () => void showTab(tab.id));
}

function linkButton(text: string, act: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.addEventListener('click', act);
  return button;
}

function ago(at: number): string {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return msg('agent_now');
  const format = new Intl.RelativeTimeFormat(document.documentElement.lang, { numeric: 'auto', style: 'short' });
  return minutes < 60 ? format.format(-minutes, 'minute') : format.format(-Math.floor(minutes / 60), 'hour');
}

async function showTab(id: number): Promise<void> {
  const tab = await chrome.tabs.update(id, { active: true });
  if (tab) await chrome.windows.update(tab.windowId, { focused: true });
}

toggle.addEventListener('change', () => void chrome.storage.local.set({ enabled: toggle.checked }));
label.addEventListener('change', () => void chrome.storage.local.set({ label: label.value.trim() }));
$<HTMLFormElement>('add').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('host');
  const host = hostOf(input.value.trim());
  input.setCustomValidity(host.includes('.') || host === 'localhost' ? '' : msg('add_label'));
  if (!input.reportValidity()) return;
  input.value = '';
  void setBlocked((list) => [...list, host]);
});
$('host').addEventListener('input', () => $<HTMLInputElement>('host').setCustomValidity(''));
chrome.storage.onChanged.addListener(() => void render());
setInterval(() => void refreshAgents(), 1000);
startChat();
void render();
