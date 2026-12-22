import { settings } from './policy.ts';

interface Status {
  connected: boolean;
  error: string;
  clients: string[];
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const msg = (key: string, value = '') => chrome.i18n.getMessage(key, value);

document.documentElement.lang = chrome.i18n.getUILanguage();
for (const el of document.querySelectorAll<HTMLElement>('[data-i18n]')) el.textContent = msg(el.dataset['i18n']!);
$('host').setAttribute('aria-label', msg('add_label'));

const toggle = $<HTMLInputElement>('enabled');
const label = $<HTMLInputElement>('label');

async function readStatus(): Promise<Status> {
  const { status } = (await chrome.storage.session.get('status')) as { status?: Status };
  return status ?? { connected: false, error: '', clients: [] };
}

function statusText(on: boolean, s: Status): string {
  if (!on) return msg('off_hint');
  if (/not found|forbidden/i.test(s.error)) return msg('host_missing');
  if (s.error) return msg('host_error', s.error);
  return s.clients.length ? msg('busy', [...new Set(s.clients)].join(', ')) : msg('waiting');
}

async function render(): Promise<void> {
  const [own, s] = await Promise.all([settings(), readStatus()]);
  toggle.checked = own.enabled;
  $('title').textContent = msg(own.enabled ? 'on_title' : 'off_title');
  $('status').textContent = statusText(own.enabled, s);
  const failed = own.enabled && Boolean(s.error);
  $('command').hidden = !(failed && /not found|forbidden/i.test(s.error));
  document.body.classList.toggle('on', own.enabled && !failed);
  document.body.classList.toggle('failed', failed);
  if (document.activeElement !== label) label.value = own.label;
  $('blocked').replaceChildren(...own.blockedHosts.map(blockedRow));
  await Promise.all([renderBlockThis(own.blockedHosts), renderTabs()]);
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

async function renderTabs(): Promise<void> {
  const targets = (await chrome.debugger.getTargets()).filter((t) => t.attached && t.tabId !== undefined);
  $('tabs').hidden = !toggle.checked || !targets.length;
  $('tab-list').replaceChildren(
    ...targets.map((t) => {
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = t.title || t.url;
      button.addEventListener('click', () => void showTab(t.tabId!));
      li.append(button);
      return li;
    }),
  );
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
void render();
