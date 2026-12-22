import {
  allElements, clean, fold, isEditableRoot, isInteractive, inViewport, nameOf, parentOf, roleOf, textOf, visibility,
} from './dom.ts';
import { Outline, readValue, type SnapshotOptions } from './snapshot.ts';

export interface Target {
  ref?: string;
  selector?: string;
  text?: string;
}
export interface Point {
  x: number;
  y: number;
  what: string;
}
export type FillPlan = { kind: 'done' | 'insert' | 'click' | 'none'; what: string };

/** Lives in an isolated world of one document. `prefix` is unique per document, so refs are never reused. */
export class Agent {
  private readonly refs = new Map<string, WeakRef<Element>>();
  private readonly ids = new WeakMap<Element, string>();
  private count = 0;

  constructor(readonly prefix: string) {}

  refOf = (el: Element): string => {
    let ref = this.ids.get(el);
    if (!ref) {
      ref = this.prefix + ++this.count;
      this.ids.set(el, ref);
      this.refs.set(ref, new WeakRef(el));
    }
    return ref;
  };

  snapshot(opts: SnapshotOptions, ref?: string): string[] {
    const root = ref ? this.byRef(ref) : document.body ?? document.documentElement;
    if (!root) return [];
    if (opts.mode === 'text') return this.article(root, Boolean(ref));
    return new Outline(this.refOf, opts).build(root);
  }

  /** Reader text: the main content when the page marks it, otherwise everything visible. */
  private article(root: Element, exact: boolean): string[] {
    const main = exact ? root : (root.querySelector('main, [role=main], article') ?? root);
    const text = main instanceof HTMLElement ? main.innerText : textOf(main);
    const picked = text.trim().length > 200 || exact ? text : (root as HTMLElement).innerText;
    return picked.split('\n').map((l) => l.trim()).filter(Boolean);
  }

  byRef(ref: string): Element {
    const el = this.refs.get(ref)?.deref();
    if (!el?.isConnected) throw new Error(`${ref} is no longer on the page. Take a new snapshot.`);
    return el;
  }

  find(t: Target): Element | null {
    if (t.ref) return this.byRef(t.ref);
    if (t.selector) return this.bySelector(t.selector);
    if (t.text) return this.byText(t.text);
    throw new Error('Give a ref, selector, text or x/y.');
  }

  exists(t: Target): boolean {
    if (t.ref) return Boolean(this.refs.get(t.ref)?.deref()?.checkVisibility({ visibilityProperty: true }));
    if (t.selector) return this.queryAll(t.selector).some(isShown);
    return fold(clean(textOf(document.documentElement), 1e7)).includes(fold(clean(t.text, 1e4)));
  }

  has(t: Target): boolean {
    return Boolean(this.find(t));
  }

  private queryAll(selector: string): Element[] {
    const light = [...document.querySelectorAll(selector)];
    if (light.length) return light;
    return [...allElements(document)].filter((el) => el.getRootNode() instanceof ShadowRoot && el.matches(selector));
  }

  private bySelector(selector: string): Element | null {
    const all = this.queryAll(selector);
    return all.find(isShown) ?? all[0] ?? null;
  }

  /** Controls win over plain text and exact names win over partial ones. */
  private byText(text: string): Element | null {
    const want = fold(clean(text, 1000));
    const shown = [...allElements(document.body)].filter(isShown);
    const controls = shown.filter((el) => isInteractive(roleOf(el)));
    const named = controls.map((el) => ({ el, name: fold(nameOf(el, roleOf(el))) }));
    const tiers = [
      () => named.filter((c) => c.name === want).map((c) => c.el),
      () => named.filter((c) => c.name.includes(want)).map((c) => c.el),
      () => shown.filter((el) => fold(clean(textOf(el), 1000)) === want),
      () => shown.filter((el) => ownText(el).includes(want)),
      () => shown.filter((el) => fold(el.getAttribute('aria-label') ?? '').includes(want)),
    ];
    for (const tier of tiers) {
      const found = innermost(tier());
      if (found.length) return this.onlyOne(found, text);
    }
    return null;
  }

  private onlyOne(found: Element[], text: string): Element {
    if (found.length === 1) return found[0]!;
    const visible = found.filter(inViewport);
    if (visible.length === 1) return visible[0]!;
    const list = found.slice(0, 8).map((el) => `  ${this.describe(el)}`).join('\n');
    throw new Error(`"${text}" matches ${found.length} elements. Use one of these refs:\n${list}`);
  }

  describe(el: Element): string {
    const role = roleOf(el) || el.localName;
    const label = nameOf(el, role) || clean(textOf(el), 60);
    return `${role} ${JSON.stringify(clean(label, 80))} [${this.refOf(el)}]`;
  }

  /** Scrolls the target into view and returns where to press, or why it cannot be pressed. */
  point(t: Target, force = false): Point | null {
    const found = this.find(t);
    if (!found) return null;
    const el = pressable(found);
    if ((found as HTMLButtonElement).disabled) throw new Error(`${this.describe(found)} is disabled.`);
    if (!fullyVisible(el)) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const spots = candidatePoints(el);
    if (!spots.length) throw new Error(`${this.describe(found)} has no visible area to click.`);
    const what = this.describe(found);
    const free = force ? spots[0] : spots.find((p) => receives(el, p));
    if (free) return { ...free, what };
    const cover = deepElementAt(spots[0]!);
    throw new Error(`${what} is covered by ${cover ? this.describe(cover) : 'nothing on screen'}. Close it first, or use force.`);
  }

  prepareFill(t: Target, value: string): FillPlan {
    const found = this.find(t);
    if (!found) return { kind: 'none', what: '' };
    const el = this.writable(found);
    const what = this.describe(el);
    if (el instanceof HTMLSelectElement) return { kind: 'done', what: `${what} = ${this.choose(el, [value])}` };
    if (el instanceof HTMLInputElement && TOGGLES.has(el.type)) return { kind: el.checked === isYes(value) ? 'done' : 'click', what };
    el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    if (el instanceof HTMLInputElement && SET_DIRECTLY.has(el.type)) {
      setNative(el, value);
      return { kind: 'done', what };
    }
    el.focus();
    selectAll(el);
    // The browser needs minutes to "type" a long text, because it lays the page out per line.
    if (value.length > LONG_TEXT && setAtOnce(el, value)) return { kind: 'done', what };
    return { kind: 'insert', what };
  }

  private writable(found: Element): HTMLElement {
    const el = editable(found);
    if (!el) throw new Error(`${this.describe(found)} is not a field. Use click, or target the input inside it.`);
    const { disabled, readOnly } = el as HTMLInputElement;
    if (disabled || readOnly) throw new Error(`${this.describe(el)} cannot be edited.`);
    return el;
  }

  /** Checks typed text arrived; some widgets drop it, so set it directly as a last resort. */
  finishFill(t: Target, value: string): string {
    const el = editable(this.find(t)!);
    if (!el) return '';
    if (isTextControl(el) && el.value !== value && !el.value) setNative(el, value);
    return el instanceof HTMLInputElement && el.type === 'password' ? value : readValue(el);
  }

  focus(t: Target): string | null {
    const el = this.find(t);
    if (!el) return null;
    const field = editable(el) ?? (el as HTMLElement);
    field.focus();
    return this.describe(field);
  }

  selectOptions(t: Target, wanted: string[]): string | null {
    const el = this.find(t);
    if (!el) return null;
    const select = el instanceof HTMLSelectElement ? el : editable(el);
    if (!(select instanceof HTMLSelectElement)) {
      throw new Error(`${this.describe(el)} is a custom list, not a native select. Click it, then click the option.`);
    }
    return `${this.describe(select)} = ${this.choose(select, wanted)}`;
  }

  private choose(el: HTMLSelectElement, wanted: string[]): string {
    const options = [...el.options];
    const picks = wanted.map((w) => {
      const hit = options.find((o) => o.value === w) ?? options.find((o) => fold(clean(o.label)) === fold(clean(w)));
      if (!hit) throw new Error(`No option "${w}". Options: ${options.slice(0, 40).map((o) => o.label).join(' | ')}`);
      return hit;
    });
    for (const o of options) o.selected = picks.includes(o);
    fire(el);
    return picks.map((o) => o.label).join(', ');
  }

  checked(t: Target): boolean | null {
    const el = this.find(t);
    if (!el) return null;
    const box = el instanceof HTMLLabelElement && el.control ? el.control : el;
    return box instanceof HTMLInputElement ? box.checked : box.getAttribute('aria-checked') === 'true';
  }

  scroll(t: Target, direction: string, amount?: number): string {
    const hasTarget = Boolean(t.ref ?? t.selector ?? t.text);
    const from = hasTarget ? this.find(t) : biggestScroller();
    if (!from) throw new Error('Nothing to scroll was found.');
    const el = scrollable(from, direction === 'left' || direction === 'right');
    if (hasTarget && !el) from.scrollIntoView({ block: 'center', behavior: 'instant' });
    const box = el ?? document.scrollingElement ?? document.documentElement;
    moveScroll(box, direction, amount);
    const left = box.scrollHeight - box.clientHeight - box.scrollTop;
    return `at ${Math.round(box.scrollTop)} px, ${Math.max(0, Math.round(left))} px below`;
  }

  reveal(t: Target): boolean {
    const el = this.find(t);
    el?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return Boolean(el);
  }

  extract(t: Target, attribute?: string): string | null {
    const el = this.find(t);
    if (!el) return null;
    if (el instanceof HTMLInputElement && el.type === 'password') return readValue(el);
    if (attribute) return attribute === 'href' ? ((el as HTMLAnchorElement).href ?? '') : (el.getAttribute(attribute) ?? '');
    return readValue(el) || clean(textOf(el), 100_000);
  }

  rect(ref: string): { x: number; y: number; width: number; height: number } {
    const el = this.byRef(ref);
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  }

  /** Boxes of the controls on screen, for labels drawn on a screenshot. */
  boxes(): { ref: string; x: number; y: number; width: number; height: number }[] {
    const out = [];
    for (const el of allElements(document.body)) {
      if (!isShown(el) || !isInteractive(roleOf(el)) || !inViewport(el)) continue;
      const box = pressable(el);
      if (!candidatePoints(box).some((p) => receives(box, p))) continue;
      const { x, y, width, height } = box.getBoundingClientRect();
      out.push({ ref: this.refOf(el), x, y, width, height });
    }
    return out;
  }

  viewport(): { width: number; height: number; dpr: number; scrollX: number; scrollY: number; pageHeight: number } {
    const pageHeight = document.documentElement.scrollHeight;
    return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, scrollX, scrollY, pageHeight };
  }

  private uploads = new Map<string, Uint8Array<ArrayBuffer>[]>();

  uploadChunk(key: string, b64: string): void {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    this.uploads.set(key, [...(this.uploads.get(key) ?? []), bytes]);
  }

  uploadFinish(t: Target, files: { key: string; name: string; type: string }[]): string | null {
    const el = this.find(t);
    if (!el) return null;
    const data = new DataTransfer();
    for (const f of files) {
      data.items.add(new File(this.uploads.get(f.key) ?? [], f.name, { type: f.type }));
      this.uploads.delete(f.key);
    }
    const input = fileInput(el);
    if (input) {
      if (files.length > 1 && !input.multiple) throw new Error('This input takes one file only.');
      input.files = data.files;
      fire(input);
      return `${this.describe(input)} = ${files.map((f) => f.name).join(', ')}`;
    }
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: data }));
    }
    return `dropped on ${this.describe(el)}`;
  }
}

const SET_DIRECTLY = new Set(['date', 'time', 'month', 'week', 'datetime-local', 'color', 'range']);

const TOGGLES = new Set(['checkbox', 'radio']);

const isYes = (v: string) => !['false', 'no', 'off', '0', ''].includes(v.toLowerCase());
const isShown = (el: Element) => visibility(el) === 'visible' && el.getAttribute('aria-hidden') !== 'true';
const isTextControl = (el: Element): el is HTMLInputElement | HTMLTextAreaElement =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;

function ownText(el: Element): string {
  let t = '';
  for (const n of el.childNodes) if (n.nodeType === Node.TEXT_NODE) t += n.nodeValue;
  return fold(clean(t, 1000));
}

function contains(outer: Element, inner: Element): boolean {
  for (let e: Element | null = inner; e; e = parentOf(e)) if (e === outer) return true;
  return false;
}

function innermost(list: Element[]): Element[] {
  return list.filter((el) => !list.some((other) => other !== el && contains(el, other)));
}

/** Styled checkboxes hide the real input; the label is what a person clicks. */
function pressable(el: Element): Element {
  const r = el.getBoundingClientRect();
  const label = (el as HTMLInputElement).labels?.[0];
  const hidden = r.width < 3 || r.height < 3 || getComputedStyle(el).opacity === '0';
  return hidden && label ? label : el;
}

function fullyVisible(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) return false;
  return candidatePoints(el).some((p) => receives(el, p));
}

function candidatePoints(el: Element): { x: number; y: number }[] {
  const points = [];
  // Wrapped links have several boxes, and the middle of the bounding box can miss all of them.
  for (const r of [...el.getClientRects()].slice(0, 4)) {
    if (r.width < 1 || r.height < 1) continue;
    for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]] as const) {
      points.push({ x: r.left + r.width * fx, y: r.top + r.height * fy });
    }
  }
  return points.filter((p) => p.x >= 0 && p.y >= 0 && p.x < innerWidth && p.y < innerHeight);
}

function deepElementAt(p: { x: number; y: number }): Element | null {
  let el = document.elementFromPoint(p.x, p.y);
  while (el?.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(p.x, p.y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

function receives(el: Element, p: { x: number; y: number }): boolean {
  const hit = deepElementAt(p);
  if (!hit) return false;
  if (contains(el, hit)) return true;
  const label = hit.closest('label');
  return Boolean(label && (label.control === el || label === el)) || isPlaceholderUnder(hit, el);
}

/** Custom selects draw their placeholder below an invisible input of the same small box; pressing that is the point. */
function isPlaceholderUnder(hit: Element, el: Element): boolean {
  const box = parentOf(el);
  if (!box || box === document.body || isInteractive(roleOf(el)) || !contains(box, hit)) return false;
  const [outer, inner, over] = [box, el, hit].map((e) => e.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
  return outer.height <= inner.height * 3 && over.height <= outer.height + 2 && over.width <= outer.width + 2;
}

const isField = (el: Element) => isTextControl(el) || el instanceof HTMLSelectElement || isEditableRoot(el);

/** The field a target stands for: itself, a label's control, the editor around it, or the first field inside. */
function editable(el: Element): HTMLElement | null {
  if (isField(el)) return el as HTMLElement;
  if (el instanceof HTMLLabelElement && el.control) return el.control;
  if (el instanceof HTMLElement && el.isContentEditable) return el.closest<HTMLElement>('[contenteditable]') ?? el;
  for (const e of allElements(el)) if (isField(e)) return e as HTMLElement;
  return null;
}

function selectAll(el: HTMLElement): void {
  if (isTextControl(el)) return el.select();
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

const LONG_TEXT = 2000;
function setAtOnce(el: HTMLElement, value: string): boolean {
  if (isTextControl(el)) {
    setNative(el, value);
    return true;
  }
  // Editors take over a paste and cancel the event.
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', value);
  return !el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true, composed: true }));
}

/** The prototype setter is what makes React and Vue notice the change. */
function setNative(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  if (value && !el.value) throw new Error(`"${value}" is not valid for this ${el.type} field. Dates look like 2026-12-31.`);
  fire(el);
}

function fire(el: Element): void {
  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function canScroll(el: Element, sideways: boolean): boolean {
  const room = sideways ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
  if (room < 2) return false;
  if (el === document.scrollingElement) return true;
  const style = getComputedStyle(el);
  return /auto|scroll|overlay/.test(sideways ? style.overflowX : style.overflowY);
}

function scrollable(from: Element, sideways: boolean): Element | null {
  for (let e: Element | null = from; e; e = parentOf(e)) if (canScroll(e, sideways)) return e;
  return null;
}

/** App shells scroll an inner pane instead of the document. */
function biggestScroller(): Element | null {
  const doc = document.scrollingElement;
  if (doc && canScroll(doc, false)) return doc;
  let best: Element | null = null;
  let area = 0;
  for (const el of allElements(document)) {
    const size = el.clientWidth * el.clientHeight;
    if (size > area && canScroll(el, false) && isShown(el)) [best, area] = [el, size];
  }
  return best ?? doc;
}

const VECTORS: Record<string, [x: number, y: number]> = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

function moveScroll(el: Element, direction: string, amount?: number): void {
  const vector = VECTORS[direction];
  if (!vector) return el.scrollTo({ top: direction === 'top' ? 0 : el.scrollHeight, behavior: 'instant' });
  const [x, y] = vector;
  const by = amount ?? (x ? el.clientWidth : el.clientHeight) * 0.8;
  el.scrollBy({ left: x * by, top: y * by, behavior: 'instant' });
}

function fileInput(el: Element): HTMLInputElement | null {
  if (el instanceof HTMLInputElement && el.type === 'file') return el;
  if (el instanceof HTMLLabelElement && el.control instanceof HTMLInputElement) return el.control;
  return el.querySelector('input[type=file]') ?? el.closest('form, [class*=upload]')?.querySelector('input[type=file]') ?? null;
}
