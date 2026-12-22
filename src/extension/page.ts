import type { Target } from '../agent/index.ts';
import type { SnapshotOptions } from '../agent/snapshot.ts';
import { DialogOpenError, sleep, type Frame, type Owner, type Tab } from './tab.ts';

const MIN_FRAME = 20;

async function owner(tab: Tab, frame: Frame, frames: Frame[]): Promise<(Owner & { parent: Frame }) | null> {
  const parent = frames.find((f) => f.id === frame.parentId);
  if (!parent) return null;
  const box = await tab.owner(frame, parent).catch(() => null);
  return box && { ...box, parent };
}

/** Where a frame's top-left corner is in the page's viewport. */
export async function frameOffset(tab: Tab, frame: Frame, frames?: Frame[]): Promise<{ x: number; y: number }> {
  if (frame.id === tab.main.id) return { x: 0, y: 0 };
  const all = frames ?? (await tab.frames());
  const box = await owner(tab, all.find((f) => f.id === frame.id) ?? frame, all);
  if (!box) throw new Error('The frame of this element is gone. Take a new snapshot.');
  const up = await frameOffset(tab, box.parent, all);
  return { x: up.x + box.x, y: up.y + box.y };
}

/** Outline of the page with every frame's outline placed under its iframe line. */
export async function outline(tab: Tab, opts: SnapshotOptions, ref?: string): Promise<string[]> {
  if (ref) return tab.agent(tab.frameOfRef(ref), 'snapshot', opts, ref);
  const frames = await tab.frames();
  const main = tab.main;
  const lines = await tab.agent(main, 'snapshot', opts);
  const children = frames.filter((f) => f.id !== main.id);
  const parts = await Promise.all(children.map((f) => childOutline(tab, f, frames, opts)));
  return splice(lines, parts.filter((p) => p !== null));
}

interface ChildOutline {
  ref: string;
  lines: string[];
}

async function childOutline(tab: Tab, f: Frame, frames: Frame[], opts: SnapshotOptions): Promise<ChildOutline | null> {
  const box = await owner(tab, f, frames);
  if (!box || box.width < MIN_FRAME || box.height < MIN_FRAME) return null;
  const lines = await tab.agent(f, 'snapshot', opts).catch((e: unknown) => {
    if (e instanceof DialogOpenError) throw e;
    return [];
  });
  return { ref: box.ref, lines };
}

export function splice(lines: string[], parts: ChildOutline[]): string[] {
  const byRef = new Map(parts.map((p) => [p.ref, p.lines]));
  const used = new Set<string>();
  const expand = (list: string[], indent: string): string[] =>
    list.flatMap((l) => {
      const line = indent + l;
      const ref = /^\s*iframe .*\[([a-z]+\d+)\]/.exec(l)?.[1];
      const child = ref && byRef.get(ref);
      if (!child) return [line];
      used.add(ref);
      return [line, ...expand(child, `${/^\s*/.exec(line)![0]}  `)];
    });
  const out = expand(lines, '');
  // Text mode prints no iframe lines, so frames follow at the end.
  const rest = parts.filter((p) => !used.has(p.ref) && p.lines.length && !lines.some((l) => l.includes('[')));
  return [...out, ...rest.flatMap((p) => ['--- frame ---', ...p.lines])];
}

export interface Located<T> {
  frame: Frame;
  value: T;
}

/** Tries the page, then its frames. The callback returns null for "not here". */
async function inFrames<T>(tab: Tab, t: Target, fn: (f: Frame) => Promise<T | null>): Promise<Located<T> | null> {
  if (t.ref) {
    const frame = tab.frameOfRef(t.ref);
    const value = await fn(frame);
    return value === null ? null : { frame, value };
  }
  const first = await fn(tab.main);
  if (first !== null) return { frame: tab.main, value: first };
  for (const frame of (await tab.frames()).filter((f) => f.id !== tab.main.id)) {
    const value = await fn(frame).catch((e: unknown) => {
      if (/matches \d+ elements|dialog/.test(String(e))) throw e;
      return null;
    });
    if (value !== null) return { frame, value };
  }
  return null;
}

const FINAL = /matches \d+ elements|no longer on the page|belongs to a page|not a valid selector|dialog|custom list|not a field|No option|is not valid|is blocked in|organization allows/;

/** Retries while the element is missing, covered or disabled: pages often need a moment. */
export async function locate<T>(tab: Tab, t: Target, fn: (f: Frame) => Promise<T | null>, waitMs = 5000): Promise<Located<T>> {
  const end = Date.now() + waitMs;
  let failure = new Error(`Nothing on the page matches ${JSON.stringify(t.text ?? t.selector ?? t.ref)}. If a screenshot shows it, use its x and y.`);
  for (;;) {
    try {
      const hit = await inFrames(tab, t, fn);
      if (hit) return hit;
    } catch (e) {
      if (e instanceof DialogOpenError || FINAL.test(String(e))) throw e;
      failure = e as Error;
    }
    if (Date.now() > end) throw failure;
    await sleep(80);
  }
}

export async function existsAnywhere(tab: Tab, t: Target): Promise<boolean> {
  const frames = t.ref ? [tab.frameOfRef(t.ref)] : await tab.frames();
  const hits = await Promise.all(frames.map((f) => tab.agent(f, 'exists', t).catch(() => false)));
  return hits.some(Boolean);
}

const refIn = (l: string) => /\[([a-z]+\d+)\]/.exec(l)?.[1];

/** Lines that are only in a. Indentation, order and focus do not count as a difference. */
function only(a: string[], b: string[]): string[] {
  const plain = (l: string) => l.trim().replace(/ focused\b/, '');
  const count = new Map<string, number>();
  for (const l of b) count.set(plain(l), (count.get(plain(l)) ?? 0) + 1);
  return a.filter((l) => {
    const left = count.get(plain(l)) ?? 0;
    count.set(plain(l), left - 1);
    return left <= 0;
  });
}

/** "+" is new, "~" is a control whose state changed, "-" is gone. */
export function diff(before: string[], after: string[]): string[] {
  const added = only(after, before);
  const removed = only(before, after);
  const old = new Set(removed.map(refIn).filter(Boolean));
  const kept = new Set(added.map(refIn).filter(Boolean));
  return [
    ...added.map((l) => `${old.has(refIn(l)) ? '~' : '+'} ${l.trim()}`),
    ...removed.filter((l) => !kept.has(refIn(l))).map((l) => `- ${l.trim()}`),
  ];
}

export function limitLines(lines: string[], max: number, hint: string): string {
  let size = 0;
  for (let i = 0; i < lines.length; i++) {
    size += lines[i]!.length + 1;
    if (size > max) return [...lines.slice(0, i), `… ${lines.length - i} more lines. ${hint}`].join('\n');
  }
  return lines.join('\n');
}
