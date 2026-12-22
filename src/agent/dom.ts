/** DOM reading helpers. They run in an isolated world, so page code cannot see or change them. */

const ROLE_BY_TAG: Record<string, string> = {
  button: 'button', summary: 'button', textarea: 'textbox', nav: 'navigation', main: 'main', header: 'banner',
  footer: 'contentinfo', aside: 'complementary', form: 'form', dialog: 'dialog', table: 'table', tr: 'row', td: 'cell',
  th: 'columnheader', ul: 'list', ol: 'list', li: 'listitem', img: 'img', iframe: 'iframe', option: 'option',
  h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading', video: 'video',
  audio: 'audio', canvas: 'canvas', progress: 'progressbar', meter: 'meter', fieldset: 'group', article: 'article',
};
const ROLE_BY_INPUT: Record<string, string> = {
  button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio',
  range: 'slider', number: 'spinbutton', search: 'searchbox', file: 'file input', color: 'color input', date: 'date input',
  time: 'time input', month: 'month input', week: 'week input', 'datetime-local': 'datetime input',
};
const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'option', 'slider',
  'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'gridcell', 'clickable', 'file input',
  'color input', 'date input', 'time input', 'month input', 'week input', 'datetime input',
]);
const NAME_FROM_CONTENT = new Set([
  'button', 'link', 'option', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'heading', 'switch',
  'checkbox', 'radio', 'clickable', 'gridcell',
]);

export const isInteractive = (role: string) => INTERACTIVE.has(role);
export const namedByContent = (role: string) => NAME_FROM_CONTENT.has(role);

export const clean = (s: string | null | undefined, max = 200): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

/** Case-insensitive comparison that also treats Turkish İ, I and ı as i. */
export const fold = (s: string): string =>
  s.toLocaleLowerCase('en').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replaceAll('ı', 'i');

export function childrenOf(node: Element): Iterable<Node> {
  if (node.shadowRoot) return node.shadowRoot.childNodes;
  if (node instanceof HTMLSlotElement) {
    const assigned = node.assignedNodes();
    if (assigned.length) return assigned;
  }
  return node.childNodes;
}

export function parentOf(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

/** "skip" hides the whole subtree; "through" has no box itself but may have visible children. */
export function visibility(el: Element): 'visible' | 'through' | 'skip' {
  if (el.checkVisibility({ visibilityProperty: true })) return 'visible';
  const display = getComputedStyle(el).display;
  if (display === 'none') return 'skip';
  return 'through';
}

function inputRole(el: HTMLInputElement): string {
  if (el.type === 'hidden') return '';
  if (el.list) return 'combobox';
  return ROLE_BY_INPUT[el.type] ?? 'textbox';
}

function implicitRole(el: Element): string {
  if (el instanceof HTMLInputElement) return inputRole(el);
  if (el instanceof HTMLAnchorElement) return el.hasAttribute('href') ? 'link' : '';
  if (el instanceof HTMLSelectElement) return el.multiple ? 'listbox' : 'combobox';
  if (isEditableRoot(el)) return 'textbox';
  if (el instanceof SVGSVGElement) return 'img';
  return ROLE_BY_TAG[el.localName] ?? '';
}

export function isEditableRoot(el: Element): boolean {
  return el instanceof HTMLElement && el.isContentEditable && !el.parentElement?.isContentEditable;
}

const PRESENTATIONAL = new Set(['', 'none', 'presentation']);
/** A pointer cursor on these does not make the whole thing one control. */
const KEEPS_ROLE = new Set(['row', 'heading', 'form', 'table', 'list', 'navigation', 'main', 'dialog', 'iframe', 'canvas', 'video']);

export function roleOf(el: Element): string {
  const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0] ?? '';
  const role = PRESENTATIONAL.has(explicit) ? implicitRole(el) : explicit;
  if (INTERACTIVE.has(role) || KEEPS_ROLE.has(role)) return role;
  return looksClickable(el) ? 'clickable' : role;
}

function looksClickable(el: Element): boolean {
  if (!(el instanceof HTMLElement) || el instanceof HTMLLabelElement || el === document.body) return false;
  if (el.hasAttribute('onclick')) return true;
  if (getComputedStyle(el).cursor !== 'pointer') return false;
  // cursor is inherited: only the outermost element is the control.
  const parent = parentOf(el);
  return !parent || getComputedStyle(parent).cursor !== 'pointer';
}

function byIds(el: Element, ids: string): string {
  const root = el.getRootNode() as Document | ShadowRoot;
  return ids.split(/\s+/).map((id) => root.getElementById(id)?.textContent ?? '').join(' ');
}

const NAME_SOURCES: ((el: Element) => string | null | undefined)[] = [
  (el) => (el.hasAttribute('aria-labelledby') ? byIds(el, el.getAttribute('aria-labelledby')!) : ''),
  (el) => el.getAttribute('aria-label'),
  (el) => labelText(el),
  (el) => (el instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(el.type) ? el.value : ''),
  (el) => el.getAttribute('alt'),
  (el) => (el instanceof SVGElement ? el.querySelector('title')?.textContent : ''),
];
const NAME_FALLBACKS: ((el: Element) => string | null | undefined)[] = [
  (el) => el.getAttribute('placeholder'),
  (el) => el.getAttribute('aria-placeholder'),
  (el) => el.getAttribute('title'),
  (el) => el.getAttribute('name'),
];

let labelled: Map<Node, Map<Element, HTMLLabelElement[]>> | undefined;
/** `el.labels` searches the whole document for each control, which takes seconds on pages with thousands. */
function labelsOf(el: Element): HTMLLabelElement[] {
  if (!labelled) {
    labelled = new Map();
    // Good for this one pass over the page; the page may change after it.
    queueMicrotask(() => (labelled = undefined));
  }
  const root = el.getRootNode();
  let index = labelled.get(root);
  if (!index) labelled.set(root, (index = indexLabels(root as Document)));
  return index.get(el) ?? [];
}

function indexLabels(root: Document): Map<Element, HTMLLabelElement[]> {
  const index = new Map<Element, HTMLLabelElement[]>();
  for (const l of root.querySelectorAll('label')) {
    if (l.control) index.set(l.control, [...(index.get(l.control) ?? []), l]);
  }
  return index;
}

const labelText = (el: Element) => labelsOf(el).map((l) => textOf(l, el)).join(' ');

const firstName = (el: Element, sources: typeof NAME_SOURCES) => {
  for (const s of sources) {
    const t = clean(s(el), 120);
    if (t) return t;
  }
  return '';
};

export function nameOf(el: Element, role: string): string {
  const own = firstName(el, NAME_SOURCES);
  if (own) return own;
  const content = NAME_FROM_CONTENT.has(role) ? clean(textOf(el), 160) : '';
  return content || firstName(el, NAME_FALLBACKS) || iconName(el);
}

/** Icon-only controls often say what they are only in a child label or a test id. */
function iconName(el: Element): string {
  if (!isInteractive(roleOf(el))) return '';
  return clean(el.getAttribute('data-testid') ?? el.id, 60);
}

/** Visible text of a subtree, including shadow roots and image alternatives. */
export function textOf(el: Element, except?: Element): string {
  let out = '';
  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) out += node.nodeValue;
    if (!(node instanceof Element) || node === except || isIgnored(node)) return;
    const v = visibility(node);
    if (v === 'skip') return;
    out += altText(node);
    const block = !INLINE.has(node.localName);
    if (block) out += ' ';
    for (const c of childrenOf(node)) visit(c);
    if (block) out += ' ';
  };
  for (const c of childrenOf(el)) visit(c);
  return out;
}

function altText(el: Element): string {
  const alt = el.getAttribute('aria-label') ?? (el instanceof HTMLImageElement ? el.alt : '');
  return alt ? ` ${alt} ` : '';
}

const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'font', 'i', 'kbd', 'mark', 'q', 's', 'samp', 'small',
  'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr', 'slot',
]);
const IGNORED = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title']);

export const isInline = (el: Element) => INLINE.has(el.localName);
export const isIgnored = (el: Element) => IGNORED.has(el.localName) || el.getAttribute('aria-hidden') === 'true';

export function inViewport(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
}

/** Walks elements in the composed tree, shadow roots included. */
export function* allElements(root: Document | Element): Generator<Element> {
  const start = root instanceof Document ? root.documentElement : root;
  if (!start) return;
  yield start;
  for (const c of childrenOf(start)) if (c instanceof Element) yield* allElements(c);
}
