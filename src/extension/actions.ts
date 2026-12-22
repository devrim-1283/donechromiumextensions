import type { Target } from '../agent/index.ts';
import { modifierBits, parseChord, type Chord } from './keys.ts';
import { existsAnywhere, frameOffset, locate } from './page.ts';
import { assertUrl, normalizeUrl, offLimits } from './policy.ts';
import { settle, sleep, type Tab } from './tab.ts';

export interface Step extends Target {
  action: string;
  x?: number;
  y?: number;
  value?: string | string[];
  keys?: string;
  submit?: boolean;
  direction?: string;
  amount?: number;
  to?: Target & { x?: number; y?: number };
  url?: string;
  gone?: boolean;
  ms?: number;
  as?: string;
  attribute?: string;
  accept?: boolean;
  prompt_text?: string;
  force?: boolean;
  modifiers?: string[];
  tab?: number;
}
interface Spot {
  x: number;
  y: number;
  what: string;
}
export type Vars = Record<string, string>;
type Action = (tab: Tab, step: Step, vars: Vars) => Promise<string>;

const LEFT = { button: 'left', buttons: 1 };

function targetOf(s: Target): Target {
  return { ref: s.ref, selector: s.selector, text: s.text };
}
const hasTarget = (s: Target) => Boolean(s.ref ?? s.selector ?? s.text);

/** Finds where to press, in viewport pixels, once the element has stopped moving. */
async function spot(tab: Tab, s: Target & { x?: number; y?: number }, force = false): Promise<Spot> {
  if (!hasTarget(s)) return fromImage(tab, s);
  const t = targetOf(s);
  let { frame, value } = await locate(tab, t, (f) => tab.agent(f, 'point', t, force));
  for (let i = 0; i < 20; i++) {
    await sleep(16);
    const next = await locate(tab, t, (f) => tab.agent(f, 'point', t, force));
    const still = Math.abs(next.value.x - value.x) < 1 && Math.abs(next.value.y - value.y) < 1;
    ({ frame, value } = next);
    if (still) break;
  }
  const off = await frameOffset(tab, frame);
  return { x: value.x + off.x, y: value.y + off.y, what: value.what };
}

function fromImage(tab: Tab, s: { x?: number; y?: number }): Spot {
  if (s.x === undefined || s.y === undefined) throw new Error('Give a ref, text, selector, or x and y.');
  const { scale } = tab.shot;
  return { x: s.x / scale, y: s.y / scale, what: `(${s.x}, ${s.y})` };
}

const mouse = (tab: Tab, type: string, p: Spot, extra: object = {}) =>
  tab.guarded(tab.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, ...extra }));

async function press(tab: Tab, p: Spot, button: string, count: number, modifiers: number): Promise<void> {
  const buttons = button === 'right' ? 2 : 1;
  await mouse(tab, 'mouseMoved', p, { modifiers });
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    // Sent together: a page that redraws between press and release would swallow the click.
    await Promise.all([
      mouse(tab, 'mousePressed', p, { button, buttons, clickCount, modifiers }),
      mouse(tab, 'mouseReleased', p, { button, buttons: 0, clickCount, modifiers }),
    ]);
  }
}

const clicker = (label: string, button = 'left', count = 1): Action => async (tab, s) => {
  const p = await spot(tab, s, s.force);
  await press(tab, p, button, count, modifierBits(s.modifiers));
  return `${label} ${p.what}`;
};

export async function sendChord(tab: Tab, k: Chord): Promise<void> {
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode, modifiers: k.modifiers };
  const down = { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, text: k.text, unmodifiedText: k.text, commands: k.commands };
  await tab.guarded(tab.send('Input.dispatchKeyEvent', down));
  await tab.guarded(tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }));
}

function single(value: Step['value'], action: string): string {
  if (value === undefined) throw new Error(`${action} needs a value.`);
  return Array.isArray(value) ? value.join('\n') : value;
}

async function submit(tab: Tab, s: Step, said: string): Promise<string> {
  if (!s.submit) return said;
  await sendChord(tab, parseChord('Enter'));
  return `${said}, pressed Enter`;
}

const fill: Action = async (tab, s) => {
  const value = single(s.value, 'fill');
  if (!hasTarget(s)) {
    await press(tab, fromImage(tab, s), 'left', 3, 0);
    await tab.guarded(tab.send('Input.insertText', { text: value }));
    return submit(tab, s, `filled the field at (${s.x}, ${s.y})`);
  }
  const t = targetOf(s);
  const { frame, value: plan } = await locate(tab, t, async (f) => {
    const p = await tab.agent(f, 'prepareFill', t, value);
    return p.kind === 'none' ? null : p;
  });
  if (plan.kind === 'click') {
    const p = await spot(tab, s, s.force);
    await press(tab, p, 'left', 1, 0);
  }
  if (plan.kind !== 'insert') return submit(tab, s, `filled ${plan.what}`);
  if (value) await tab.guarded(tab.send('Input.insertText', { text: value }));
  else await sendChord(tab, parseChord('Backspace'));
  const now = await tab.agent(frame, 'finishFill', t, value).catch(() => value);
  const same = now.replace(/\s+/g, ' ').trim() === value.replace(/\s+/g, ' ').trim();
  return submit(tab, s, `filled ${plan.what}${same ? '' : `, the field now holds ${JSON.stringify(now.slice(0, 200))}`}`);
};

const MAX_TYPED = 2000;
const type: Action = async (tab, s) => {
  const value = single(s.value, 'type');
  if (value.length > MAX_TYPED) throw new Error(`type presses keys one by one, at most ${MAX_TYPED}. Use fill for long text.`);
  let what = 'the focused element';
  if (hasTarget(s)) {
    const t = targetOf(s);
    what = (await locate(tab, t, (f) => tab.agent(f, 'focus', t))).value;
  } else if (s.x !== undefined) {
    await press(tab, fromImage(tab, s), 'left', 1, 0);
  }
  for (const ch of value) {
    if (ch === '\n') await sendChord(tab, parseChord('Enter'));
    else if (ch >= ' ' && ch <= '~') await sendChord(tab, { ...parseChord(ch === ' ' ? 'Space' : ch), modifiers: 0 });
    else await tab.guarded(tab.send('Input.insertText', { text: ch }));
  }
  return submit(tab, s, `typed ${[...value].length} characters into ${what}`);
};

const pressKeys: Action = async (tab, s) => {
  if (!s.keys) throw new Error('press needs keys, e.g. "Enter".');
  if (hasTarget(s)) {
    const t = targetOf(s);
    await locate(tab, t, (f) => tab.agent(f, 'focus', t));
  }
  for (const chord of s.keys.trim().split(/\s+/)) await sendChord(tab, parseChord(chord));
  return `pressed ${s.keys}`;
};

const select: Action = async (tab, s) => {
  const wanted = Array.isArray(s.value) ? s.value : [single(s.value, 'select')];
  const t = targetOf(s);
  return `selected ${(await locate(tab, t, (f) => tab.agent(f, 'selectOptions', t, wanted))).value}`;
};

const setChecked = (want: boolean): Action => async (tab, s) => {
  const t = targetOf(s);
  const state = () => locate(tab, t, (f) => tab.agent(f, 'checked', t));
  if ((await state()).value === want) return `already ${want ? 'checked' : 'unchecked'}`;
  const p = await spot(tab, s, s.force);
  await press(tab, p, 'left', 1, 0);
  await sleep(30);
  if ((await state()).value !== want) throw new Error(`${p.what} did not change after the click.`);
  return `${want ? 'checked' : 'unchecked'} ${p.what}`;
};

const hover: Action = async (tab, s) => {
  const p = await spot(tab, s, true);
  await mouse(tab, 'mouseMoved', p);
  return `hovering ${p.what}`;
};

const scroll: Action = async (tab, s) => {
  const direction = s.direction ?? (hasTarget(s) && s.amount === undefined ? 'into view' : 'down');
  const t = targetOf(s);
  if (direction === 'into view') {
    await locate(tab, t, async (f) => (await tab.agent(f, 'reveal', t)) || null);
    return 'scrolled into view';
  }
  if (s.x !== undefined) return wheel(tab, s, direction);
  const frame = hasTarget(s) ? (await locate(tab, t, async (f) => (await tab.agent(f, 'reveal', t)) || null)).frame : tab.main;
  return `scrolled ${direction}, ${await tab.agent(frame, 'scroll', t, direction, s.amount)}`;
};

/** Maps and canvases listen for the wheel instead of scrolling an element. */
async function wheel(tab: Tab, s: Step, direction: string): Promise<string> {
  const by = (s.amount ?? 400) * (direction === 'up' || direction === 'left' ? -1 : 1);
  const sideways = direction === 'left' || direction === 'right';
  const p = fromImage(tab, s);
  await mouse(tab, 'mouseWheel', p, { deltaX: sideways ? by : 0, deltaY: sideways ? 0 : by });
  return `turned the wheel ${direction} at ${p.what}`;
}

const drag: Action = async (tab, s) => {
  if (!s.to) throw new Error('drag needs "to".');
  const from = await spot(tab, s, true);
  tab.dragData = undefined;
  // Without this, HTML5 drag and drop would start a real drag of the operating system.
  await tab.send('Input.setInterceptDrags', { enabled: true });
  try {
    await mouse(tab, 'mouseMoved', from);
    await mouse(tab, 'mousePressed', from, { ...LEFT, clickCount: 1 });
    const nudge = { ...from, x: from.x + 6, y: from.y + 6 };
    await mouse(tab, 'mouseMoved', nudge, LEFT);
    const to = await spot(tab, s.to, true);
    for (let i = 1; i <= 8; i++) {
      await mouse(tab, 'mouseMoved', { ...to, x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 }, LEFT);
    }
    await sleep(30);
    if (tab.dragData) await dropData(tab, to);
    await mouse(tab, 'mouseReleased', to, { button: 'left', buttons: 0, clickCount: 1 });
    return `dragged ${from.what} to ${to.what}`;
  } finally {
    await tab.send('Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
  }
};

async function dropData(tab: Tab, to: Spot): Promise<void> {
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await tab.guarded(tab.send('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: tab.dragData, modifiers: 0 }));
  }
}

const wait: Action = async (tab, s) => {
  if (!hasTarget(s) && !s.url) return pause(s.ms);
  const limit = s.ms ?? 10_000;
  const label = s.url ? `address containing ${s.url}` : JSON.stringify(s.text ?? s.selector ?? s.ref);
  if (await waitUntil(tab, s, limit)) return `${label} ${s.gone ? 'is gone' : 'appeared'}`;
  throw new Error(`${label} ${s.gone ? 'is still there' : 'did not appear'} after ${limit} ms.`);
};

async function pause(ms = 1000): Promise<string> {
  await sleep(ms);
  return `waited ${ms} ms`;
}

async function waitUntil(tab: Tab, s: Step, limit: number): Promise<boolean> {
  const end = Date.now() + limit;
  while ((await isThere(tab, s)) === Boolean(s.gone)) {
    if (Date.now() > end) return false;
    await sleep(100);
  }
  return true;
}

async function isThere(tab: Tab, s: Step): Promise<boolean> {
  if (!s.url) return existsAnywhere(tab, targetOf(s));
  const { url } = await chrome.tabs.get(tab.id);
  return !offLimits(url) && Boolean(url?.includes(s.url));
}

const extract: Action = async (tab, s, vars) => {
  const t = targetOf(s);
  const { value } = await locate(tab, t, (f) => tab.agent(f, 'extract', t, s.attribute));
  if (s.as) vars[s.as] = value;
  const shown = value.length > 1000 ? `${value.slice(0, 1000)}…` : value;
  return `extracted${s.as ? ` ${s.as}` : ''}: ${JSON.stringify(shown)}`;
};

export async function go(tab: Tab, input: string): Promise<string> {
  const url = normalizeUrl(input);
  await assertUrl(url);
  const from = { navigations: tab.navigations, request: tab.network.last };
  await tab.unfreeze();
  const r = await tab.send<{ errorText?: string; loaderId?: string }>('Page.navigate', { url });
  if (r.errorText && r.errorText !== 'net::ERR_ABORTED') throw new Error(`Could not open ${url}: ${r.errorText}`);
  if (r.loaderId && !r.errorText) await waitForNavigation(tab, from.navigations);
  await settle(tab, from, 6000, 2000);
  if (r.errorText) return `${url} started a download or was cancelled`;
  const open = tab.network.busy(from.request);
  return `opened ${url}${open ? `, ${open} request(s) still loading: wait for a text if something is missing` : ''}`;
}

export async function waitForNavigation(tab: Tab, before: number, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  const askBrowser = Date.now() + 1000;
  while (Date.now() < end) {
    if (tab.dialog || (tab.navigations > before && tab.domReady)) return;
    // The PDF viewer sends none of the page events.
    if (ms > 5000 && Date.now() > askBrowser && (await chrome.tabs.get(tab.id)).status === 'complete') {
      tab.domReady = true;
      return;
    }
    await sleep(15);
  }
  throw new Error(`The page did not finish loading in ${ms / 1000} s.`);
}

const dialog: Action = async (tab, s) => {
  // The next one of a series opens a moment after the last was answered.
  for (let i = 0; i < 50 && !tab.dialog; i++) await sleep(20);
  const open = tab.dialog;
  if (!open) throw new Error('No dialog is open.');
  const { type: kind, message } = open;
  const accept = s.accept ?? true;
  await tab.send('Page.handleJavaScriptDialog', { accept, promptText: s.prompt_text });
  // The next dialog of a series can be here before the answer to this one is.
  if (tab.dialog === open) tab.dialog = undefined;
  return `${accept ? 'accepted' : 'dismissed'} ${kind} ${JSON.stringify(message.slice(0, 200))}`;
};

export const ACTIONS: Record<string, Action> = {
  click: clicker('clicked'),
  double_click: clicker('double-clicked', 'left', 2),
  triple_click: clicker('triple-clicked', 'left', 3),
  right_click: clicker('right-clicked', 'right'),
  hover, fill, type, press: pressKeys, select, scroll, drag, wait, extract, dialog,
  check: setChecked(true),
  uncheck: setChecked(false),
  goto: (tab, s) => go(tab, s.url ?? ''),
};

/** Fills {{name}} with values that earlier extract steps stored. */
export function interpolate(step: Step, vars: Vars): Step {
  const put = (s: string) =>
    s.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
      const v = vars[name];
      if (v === undefined) throw new Error(`Nothing was extracted as "${name}".`);
      return v;
    });
  const value = Array.isArray(step.value) ? step.value.map(put) : step.value && put(step.value);
  return { ...step, value, url: step.url && put(step.url), text: step.text && put(step.text) };
}
