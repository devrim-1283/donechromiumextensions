import {
  childrenOf, clean, inViewport, isIgnored, isInline, isInteractive, nameOf, namedByContent, roleOf, textOf, visibility,
} from './dom.ts';

export interface SnapshotOptions {
  mode: 'full' | 'interactive' | 'text';
  viewport?: boolean;
}

const CONTAINERS = new Set([
  'navigation', 'main', 'banner', 'contentinfo', 'complementary', 'form', 'dialog', 'alertdialog', 'alert', 'status', 'table',
  'grid', 'list', 'menu', 'menubar', 'tablist', 'tabpanel', 'toolbar', 'tree', 'region', 'search', 'group', 'radiogroup',
  'article', 'listbox', 'row', 'listitem',
]);
/** Worth a line only when they carry a name; otherwise their children stand alone. */
const NEEDS_NAME = new Set(['group', 'region', 'article', 'list', 'listitem', 'status', 'form']);
const MEDIA = new Set(['img', 'canvas', 'video', 'audio', 'progressbar', 'meter', 'iframe']);
const MAX_OPTIONS = 15;

/** Turns the page into indented lines. One instance per snapshot. */
export class Outline {
  readonly lines: string[] = [];
  private text = '';
  private depth = 0;

  constructor(
    private readonly refOf: (el: Element) => string,
    private readonly opts: SnapshotOptions,
  ) {}

  build(root: Element): string[] {
    this.visit(root, false);
    this.flush();
    return this.lines;
  }

  private emit(line: string): void {
    this.flush();
    this.lines.push('  '.repeat(this.depth) + line);
  }

  private flush(): void {
    const t = clean(this.text, 600);
    this.text = '';
    if (t && this.opts.mode !== 'interactive') this.lines.push('  '.repeat(this.depth) + t);
  }

  private visitChildren(el: Element, quiet: boolean): void {
    for (const c of childrenOf(el)) {
      if (c.nodeType === Node.TEXT_NODE) {
        if (!quiet) this.addText(c);
      } else if (c instanceof Element) this.visit(c, quiet);
    }
  }

  private addText(node: Node): void {
    if (this.opts.viewport && node.parentElement && !inViewport(node.parentElement)) return;
    this.text += node.nodeValue;
  }

  /** quiet: an ancestor already printed this text as its name, so only controls are still news. */
  private visit(el: Element, parentQuiet: boolean): void {
    if (isIgnored(el)) return;
    // The control prints its label as its name.
    const quiet = parentQuiet || (el instanceof HTMLLabelElement && Boolean(el.control));
    const v = visibility(el);
    if (v === 'skip') return;
    if (!isInline(el)) this.breakLine();
    if (v === 'visible') this.visitVisible(el, quiet);
    else this.visitChildren(el, quiet);
    if (!isInline(el)) this.breakLine();
  }

  private breakLine(): void {
    if (this.text.trim()) this.flush();
  }

  private visitVisible(el: Element, quiet: boolean): void {
    const role = roleOf(el);
    const leaf = isInteractive(role) || MEDIA.has(role);
    if (leaf && this.opts.viewport && !inViewport(el)) return;
    if (role === 'heading') return this.heading(el, quiet);
    if (leaf) return MEDIA.has(role) ? this.media(el, role, quiet) : this.control(el, role, quiet);
    if (quiet) return this.visitChildren(el, true);
    this.structure(el, role);
  }

  private structure(el: Element, role: string): void {
    if (role === 'row') return this.row(el);
    if (CONTAINERS.has(role)) return this.container(el, role);
    this.visitChildren(el, false);
  }

  private heading(el: Element, quiet: boolean): void {
    const level = el.getAttribute('aria-level') ?? el.localName.slice(1);
    const name = clean(textOf(el));
    if (name && !quiet) this.emit(`${'#'.repeat(Number(level) || 2)} ${name}`);
    this.nest(() => this.visitChildren(el, true));
  }

  private control(el: Element, role: string, quiet: boolean): void {
    const name = nameOf(el, role);
    const extra = states(el, role);
    this.emit(`${role} ${JSON.stringify(name)} [${this.refOf(el)}]${extra ? ' ' + extra : ''}`);
    if (el instanceof HTMLSelectElement || isTextEntry(el)) return;
    this.nest(() => this.visitChildren(el, quiet || namedByContent(role)));
  }

  private media(el: Element, role: string, quiet: boolean): void {
    const name = clean(nameOf(el, role), 100);
    const needsRef = role === 'iframe' || role === 'canvas' || role === 'video';
    if (needsRef) this.emit(`${role} ${JSON.stringify(name)} [${this.refOf(el)}]`);
    else if (name && !quiet && this.opts.mode !== 'interactive') this.emit(`${role} ${JSON.stringify(name)}`);
  }

  /** A table row reads best on one line; its controls follow underneath. */
  private row(el: Element): void {
    const cells = [...childrenOf(el)].filter((c): c is Element => c instanceof Element && visibility(c) !== 'skip');
    const line = cells.map((c) => clean(textOf(c), 120)).join(' | ');
    if (this.opts.viewport && !inViewport(el)) return;
    if (line.replace(/[\s|]/g, '') && this.opts.mode !== 'interactive') this.emit(`row: ${line}`);
    this.nest(() => this.visitChildren(el, true));
  }

  private container(el: Element, role: string): void {
    const name = clean(el.getAttribute('aria-label') ?? '', 100) || (el.hasAttribute('aria-labelledby') ? nameOf(el, role) : '');
    if (!name && NEEDS_NAME.has(role)) return this.visitChildren(el, false);
    const before = this.lines.length;
    this.emit(`${role}${name ? ' ' + JSON.stringify(name) : ''}:`);
    const at = this.lines.length;
    this.nest(() => this.visitChildren(el, false));
    if (this.lines.length === at) this.lines.length = Math.max(before, at - 1);
  }

  private nest(fn: () => void): void {
    this.flush();
    this.depth++;
    fn();
    this.flush();
    this.depth--;
  }
}

function isTextEntry(el: Element): boolean {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
}

type State = (el: Element, role: string) => string;

const STATES: State[] = [
  (el) => valueState(el),
  (el) => (isChecked(el) ? 'checked' : ''),
  (el) => ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true' ? 'disabled' : ''),
  (el) => ((el as HTMLInputElement).readOnly ? 'readonly' : ''),
  (el) => ((el as HTMLInputElement).required || el.getAttribute('aria-required') === 'true' ? 'required' : ''),
  (el) => (el.getAttribute('aria-invalid') === 'true' ? 'invalid' : ''),
  (el) => flag(el, 'aria-expanded', 'expanded', 'collapsed'),
  (el) => flag(el, 'aria-selected', 'selected', ''),
  (el) => flag(el, 'aria-pressed', 'pressed', ''),
  (el) => (el.getAttribute('aria-current') && el.getAttribute('aria-current') !== 'false' ? 'current' : ''),
  (el) => (el === (el.getRootNode() as Document).activeElement && el !== document.body ? 'focused' : ''),
  (el, role) => (role === 'link' ? shortHref(el) : ''),
  (el) => (el instanceof HTMLSelectElement ? optionList(el) : ''),
];

const states = (el: Element, role: string) => STATES.map((s) => s(el, role)).filter(Boolean).join(' ');

function isChecked(el: Element): boolean {
  if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) return el.checked;
  return el.getAttribute('aria-checked') === 'true';
}

function flag(el: Element, attr: string, on: string, off: string): string {
  const v = el.getAttribute(attr);
  if (v === null) return '';
  return v === 'true' ? on : off;
}

function valueState(el: Element): string {
  // The text of a rich editor follows as its own lines.
  if (el instanceof HTMLElement && el.isContentEditable) return '';
  const v = readValue(el);
  return v ? `value=${JSON.stringify(clean(v, 100))}` : '';
}

const NO_VALUE = new Set(['checkbox', 'radio', 'submit', 'button', 'reset', 'image']);

/** Passwords never leave the page. */
export function readValue(el: Element): string {
  if (el instanceof HTMLInputElement) return readInput(el);
  if (el instanceof HTMLTextAreaElement) return el.value;
  if (el instanceof HTMLSelectElement) return [...el.selectedOptions].map((o) => o.label).join(', ');
  if (el instanceof HTMLElement && el.isContentEditable) return el.innerText;
  return el.getAttribute('aria-valuetext') ?? el.getAttribute('aria-valuenow') ?? '';
}

function readInput(el: HTMLInputElement): string {
  if (NO_VALUE.has(el.type)) return '';
  if (el.type === 'password') return el.value ? '••••' : '';
  if (el.type === 'file') return [...(el.files ?? [])].map((f) => f.name).join(', ');
  return el.value;
}

function shortHref(el: Element): string {
  const a = el as HTMLAnchorElement;
  if (typeof a.href !== 'string') return '';
  if (a.origin !== location.origin) return `-> ${clean(a.href, 90)}`;
  return `-> ${clean(a.pathname + a.search + a.hash, 90)}`;
}

function optionList(el: HTMLSelectElement): string {
  const all = [...el.options].map((o) => clean(o.label, 40));
  const more = all.length > MAX_OPTIONS ? ` … ${all.length - MAX_OPTIONS} more` : '';
  return `options: ${all.slice(0, MAX_OPTIONS).join(' | ')}${more}`;
}
