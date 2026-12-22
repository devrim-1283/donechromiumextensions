import agentSource from 'agent:source';
import type { Agent } from '../agent/index.ts';
import { ConsoleBuffer, exceptionText, type ExceptionDetails, type RemoteObject } from './console.ts';
import { NetworkBuffer } from './network.ts';
import { offLimits } from './policy.ts';

export interface Dialog {
  type: string;
  message: string;
  defaultPrompt?: string;
}
export interface Frame {
  id: string;
  url: string;
  parentId?: string;
  /** CDP session of the process that hosts this frame. Undefined for the page's own. */
  sessionId?: string;
}
interface FrameTree {
  frame: { id: string; url: string; parentId?: string };
  childFrames?: FrameTree[];
}
export interface Owner {
  ref: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
interface World {
  contextId: number;
  prefix: string;
}
interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
}
type AgentMethod = { [K in keyof Agent]: Agent[K] extends (...a: never[]) => unknown ? K : never }[keyof Agent];
type AgentResult<K extends AgentMethod> = Agent[K] extends (...a: never[]) => infer R ? R : never;
type AgentArgs<K extends AgentMethod> = Agent[K] extends (...a: infer A) => unknown ? A : never;

const WORLD = 'chromium-mcp';
const BODY_BUFFER = 50 * 1024 * 1024;

export const CRASHED = 'The page crashed. Use tabs reload.';
export class DialogOpenError extends Error {}

/** a, b … z, aa, ab … One per document, so a ref can never point into a later page. */
export function docPrefix(n: number): string {
  let s = '';
  for (let i = n; i >= 0; i = Math.floor(i / 26) - 1) s = String.fromCharCode(97 + (i % 26)) + s;
  return s;
}

export class Tab {
  readonly console = new ConsoleBuffer();
  readonly network = new NetworkBuffer();
  dialog: Dialog | undefined;
  attachedAt = Date.now();
  /** Main-frame navigations seen so far, and whether the latest has parsed. */
  navigations = 0;
  domReady = true;
  loading = false;
  crashed = false;
  dragData: unknown;
  /** Image pixels per CSS pixel of the last screenshot. */
  shot = { scale: 1 };
  /** Emulated size, if any. */
  metrics: object | undefined;
  lastOutline: string[] | undefined;
  private url = '';
  /** Address of what runs in a CDP session or script context, to tell which site a message came from. */
  private origins = new Map<string, string>();
  private mainFrame = '';
  private worlds = new Map<string, Promise<World>>();
  private prefixes = new Map<string, Frame>();
  private frameSessions = new Map<string, string>();
  private interrupts = new Set<(reason: Error) => void>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly id: number,
    private docCount: number,
    private readonly onDoc: (count: number) => void,
  ) {}

  async start(): Promise<void> {
    await chrome.debugger.attach({ tabId: this.id }, '1.3');
    await this.enable();
    const { frameTree } = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree');
    this.mainFrame = frameTree.frame.id;
    this.url = frameTree.frame.url;
    // Lets forms, menus and timers behave as if the tab were in front.
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  }

  private async enable(sessionId?: string): Promise<void> {
    const on = (method: string, params = {}) => this.send(method, params, sessionId).catch(() => undefined);
    await Promise.all([
      on('Runtime.enable'),
      on('Log.enable'),
      on('Network.enable', { maxTotalBufferSize: BODY_BUFFER, maxResourceBufferSize: BODY_BUFFER / 5, maxPostDataSize: 65536 }),
      on('Page.enable'),
      on('DOM.enable'),
      on('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }),
    ]);
  }

  async send<T = unknown>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const target = sessionId ? { tabId: this.id, sessionId } : { tabId: this.id };
    const work = chrome.debugger.sendCommand(target, method, params as Record<string, unknown>) as Promise<T>;
    // Scripts have limits of their own. Anything else that hangs would block the tab for good.
    return method.startsWith('Runtime.') ? work : within(work, SEND_MS, `The browser did not answer ${method}.`);
  }

  /** Rejects as soon as a dialog opens or the page crashes, because the page stops answering then. */
  async guarded<T>(work: Promise<T>): Promise<T> {
    work.catch(() => undefined);
    // A step can end up on a forbidden site while it runs, for example after a click.
    const reason = offLimits(this.url);
    if (reason) throw new Error(reason);
    if (this.dialog) throw new DialogOpenError(dialogText(this.dialog));
    if (this.crashed) throw new Error(CRASHED);
    let stop: (reason: Error) => void = () => undefined;
    const interrupted = new Promise<never>((_, reject) => {
      stop = reject;
      this.interrupts.add(stop);
    });
    try {
      return await Promise.race([work, interrupted]);
    } finally {
      this.interrupts.delete(stop);
    }
  }

  /** Calls on the same tab run one after another; different tabs run in parallel. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async frames(): Promise<Frame[]> {
    const out: Frame[] = [];
    const walk = (t: FrameTree, sessionId?: string) => {
      const { id, url, parentId } = t.frame;
      if (parentId && offLimits(url)) return;
      out.push({ id, url, parentId, sessionId });
      for (const c of t.childFrames ?? []) walk(c, sessionId);
    };
    const trees = [undefined, ...new Set(this.frameSessions.values())].map(async (s) => {
      const r = await this.send<{ frameTree: FrameTree }>('Page.getFrameTree', {}, s).catch(() => null);
      return r && { tree: r.frameTree, s };
    });
    for (const t of await this.guarded(Promise.all(trees))) if (t) walk(t.tree, t.s);
    // A frame that moved to its own process can be listed by both; the later, more specific one wins.
    return [...new Map(out.map((f) => [f.id, f])).values()];
  }

  get main(): Frame {
    return { id: this.mainFrame, url: '' };
  }

  /** Runs an agent method in a frame, setting the agent up on first use. */
  async agent<K extends AgentMethod>(frame: Frame, method: K, ...args: AgentArgs<K>): Promise<Awaited<AgentResult<K>>> {
    const expression = `__cm.${method}(...${JSON.stringify(args)})`;
    for (let attempt = 0; ; attempt++) {
      const world = await this.guarded(this.world(frame));
      try {
        return await this.evaluateIn(world.contextId, expression, frame.sessionId);
      } catch (e) {
        if (attempt > 2 || !isGoneContext(e)) throw e;
        this.worlds.delete(frame.id);
      }
    }
  }

  private async evaluateIn<T>(contextId: number, expression: string, sessionId?: string): Promise<T> {
    const work = this.send<{ result: RemoteObject; exceptionDetails?: ExceptionDetails }>(
      'Runtime.evaluate',
      { expression, contextId, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    const r = await this.guarded(within(work, BUSY_MS, FROZEN));
    if (r.exceptionDetails) throw new Error(exceptionText(r.exceptionDetails).split('\n    at ')[0]!.replace(/^Error: /, ''));
    return r.result.value as T;
  }

  /**
   * Leaves a page whose script never ends. Extensions may not use Runtime.terminateExecution,
   * and a reload would wait for the same script, but a blank page gets a new process.
   */
  async unfreeze(): Promise<boolean> {
    if (this.dialog) return false;
    const ping = this.send('Runtime.evaluate', { expression: '0' }).then(() => true, () => true);
    if (await Promise.race([ping, sleep(1000)])) return false;
    const before = this.navigations;
    await chrome.tabs.update(this.id, { url: 'about:blank' });
    for (let i = 0; i < 100 && this.navigations === before; i++) await sleep(50);
    return true;
  }

  private world(frame: Frame): Promise<World> {
    let w = this.worlds.get(frame.id);
    if (!w) {
      w = this.createWorld(frame);
      this.worlds.set(frame.id, w);
      w.catch(() => this.worlds.delete(frame.id));
    }
    return w;
  }

  private async createWorld(frame: Frame): Promise<World> {
    const { executionContextId: contextId } = await this.send<{ executionContextId: number }>(
      'Page.createIsolatedWorld',
      { frameId: frame.id, worldName: WORLD },
      frame.sessionId,
    );
    const fresh = docPrefix(this.docCount++);
    this.onDoc(this.docCount);
    // An earlier attachment may have left an agent here; keeping it keeps its refs valid.
    const expression = `globalThis.__cm ? __cm.prefix : (() => { ${agentSource}; globalThis.__cm = new __cmAgentModule.Agent(${JSON.stringify(fresh)}); return __cm.prefix })()`;
    const prefix = await this.evaluateIn<string>(contextId, expression, frame.sessionId);
    this.prefixes.set(prefix, frame);
    return { contextId, prefix };
  }

  /** Ref and position, inside the parent frame, of the iframe element that shows a frame. */
  async owner(frame: Frame, parent: Frame): Promise<Owner> {
    const { contextId } = await this.world(parent);
    const { backendNodeId } = await this.send<{ backendNodeId: number }>('DOM.getFrameOwner', { frameId: frame.id }, parent.sessionId);
    const { object } = await this.send<{ object: RemoteObject }>(
      'DOM.resolveNode',
      { backendNodeId, executionContextId: contextId },
      parent.sessionId,
    );
    const functionDeclaration = `function () {
      const r = this.getBoundingClientRect(), s = getComputedStyle(this);
      return { ref: __cm.refOf(this), width: r.width, height: r.height,
        x: r.x + this.clientLeft + parseFloat(s.paddingLeft), y: r.y + this.clientTop + parseFloat(s.paddingTop) };
    }`;
    const r = await this.send<{ result: { value: Owner } }>(
      'Runtime.callFunctionOn',
      { objectId: object.objectId, functionDeclaration, returnByValue: true },
      parent.sessionId,
    );
    return r.result.value;
  }

  /** The frame a ref belongs to. */
  frameOfRef(ref: string): Frame {
    const prefix = /^[a-z]+/.exec(ref)?.[0] ?? '';
    const frame = this.prefixes.get(prefix);
    if (!frame) throw new Error(`${ref} belongs to a page that is gone. Take a new snapshot.`);
    const reason = offLimits(frame.url);
    if (reason) throw new Error(reason);
    return frame;
  }

  /** The element as the page's own scripts see it, not as the isolated world does. */
  async elementHandle(frame: Frame, ref: string): Promise<string> {
    const { contextId } = await this.world(frame);
    const inAgent = await this.send<{ result: RemoteObject; exceptionDetails?: ExceptionDetails }>(
      'Runtime.evaluate',
      { expression: `__cm.byRef(${JSON.stringify(ref)})`, contextId },
      frame.sessionId,
    );
    if (inAgent.exceptionDetails) throw new Error(`${ref} is no longer on the page. Take a new snapshot.`);
    const { node } = await this.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { objectId: inAgent.result.objectId }, frame.sessionId);
    const { object } = await this.send<{ object: RemoteObject }>('DOM.resolveNode', { backendNodeId: node.backendNodeId }, frame.sessionId);
    return object.objectId!;
  }

  /** Execution context of the page's own scripts in a child frame. */
  mainContext(frame: Frame): number | undefined {
    return this.contexts.get(frame.id);
  }
  private contexts = new Map<string, number>();

  // Events -----------------------------------------------------------------

  handle(method: string, params: unknown, sessionId?: string): void {
    this.handlers[method]?.(params as never, sessionId);
  }

  private readonly handlers: Record<string, (p: never, sessionId?: string) => void> = {
    'Runtime.consoleAPICalled': (p: { executionContextId: number }, s) => this.console.onApi(p as never, this.siteOf(p.executionContextId, s), s),
    'Runtime.exceptionThrown': (p: { exceptionDetails: { executionContextId?: number } }, s) =>
      this.console.onException(p as never, this.siteOf(p.exceptionDetails.executionContextId, s), s),
    'Log.entryAdded': (p, s) => this.console.onLog(p, this.siteOf(undefined, s)),
    'Network.requestWillBeSent': (p, s) => this.network.onRequest(p, s),
    'Network.responseReceived': (p) => this.network.onResponse(p),
    'Network.loadingFinished': (p) => this.network.onFinished(p, this),
    'Network.loadingFailed': (p) => this.network.onFailed(p),
    'Network.webSocketCreated': (p, s) => this.network.onSocket(p, this.siteOf(undefined, s), s),
    'Network.webSocketFrameSent': (p) => this.network.onFrame(p, 'sent'),
    'Network.webSocketFrameReceived': (p) => this.network.onFrame(p, 'received'),
    'Runtime.executionContextCreated': (p: { context: { id: number; origin: string; auxData?: { frameId?: string; isDefault?: boolean } } }, s) => {
      this.origins.set(`${s ?? ''}:${p.context.id}`, p.context.origin);
      const aux = p.context.auxData;
      if (aux?.isDefault && aux.frameId) this.contexts.set(aux.frameId, p.context.id);
    },
    'Runtime.executionContextDestroyed': (p: { executionContextId: number }, s) => {
      this.origins.delete(`${s ?? ''}:${p.executionContextId}`);
    },
    'Page.javascriptDialogOpening': (p: Dialog) => this.onDialog(p),
    'Page.javascriptDialogClosed': () => (this.dialog = undefined),
    'Page.frameNavigated': (p: { frame: { id: string; url: string; parentId?: string } }, s) => this.onNavigated(p.frame, s),
    'Page.domContentEventFired': (_p, s) => {
      if (!s) this.domReady = true;
    },
    'Page.frameStartedLoading': (p: { frameId: string }) => {
      if (p.frameId === this.mainFrame) this.loading = true;
    },
    'Page.frameStoppedLoading': (p: { frameId: string }) => {
      if (p.frameId === this.mainFrame) [this.loading, this.domReady] = [false, true];
    },
    'Page.frameDetached': (p: { frameId: string }) => {
      this.worlds.delete(p.frameId);
    },
    'Target.attachedToTarget': (p: { sessionId: string; targetInfo: TargetInfo }) => {
      this.origins.set(p.sessionId, p.targetInfo.url);
      if (p.targetInfo.type === 'iframe') this.frameSessions.set(p.targetInfo.targetId, p.sessionId);
      void this.enable(p.sessionId);
    },
    'Target.detachedFromTarget': (p: { sessionId: string }) => {
      for (const key of this.origins.keys()) if (key.startsWith(p.sessionId)) this.origins.delete(key);
      for (const [frame, s] of this.frameSessions) if (s === p.sessionId) this.frameSessions.delete(frame);
    },
    'Input.dragIntercepted': (p: { data: unknown }) => (this.dragData = p.data),
    'Inspector.targetCrashed': () => {
      this.crashed = true;
      this.interrupt(new Error(CRASHED));
    },
    'Inspector.targetReloadedAfterCrash': () => (this.crashed = false),
  };

  /** The most restricted of the page, the frame's process and the script context. */
  private siteOf(context: number | undefined, sessionId?: string): string {
    const all = [this.url, this.origins.get(sessionId ?? '-'), this.origins.get(`${sessionId ?? ''}:${context}`)];
    return all.find((u) => offLimits(u)) ?? all.findLast(Boolean) ?? '';
  }

  private onDialog(d: Dialog): void {
    // Leaving the page was the caller's decision, so "unsaved changes" must not block it.
    if (d.type === 'beforeunload') {
      void this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
      return;
    }
    this.dialog = d;
    this.interrupt(new DialogOpenError(dialogText(d)));
  }

  private interrupt(reason: Error): void {
    for (const stop of this.interrupts) stop(reason);
  }

  private onNavigated(frame: { id: string; url: string; parentId?: string }, sessionId?: string): void {
    this.worlds.delete(frame.id);
    for (const [prefix, f] of this.prefixes) if (f.id === frame.id) this.prefixes.delete(prefix);
    if (sessionId && this.frameSessions.get(frame.id) === sessionId) this.origins.set(sessionId, frame.url);
    if (frame.parentId || sessionId) return;
    this.mainFrame = frame.id;
    this.url = frame.url;
    this.navigations++;
    this.console.onNavigated(frame.url);
    this.domReady = false;
    this.lastOutline = undefined;
  }
}

export const dialogText = (d: Dialog) =>
  `The page shows a ${d.type} dialog: ${JSON.stringify(d.message)}. Answer it with act, step {"action":"dialog","accept":true|false}.`;

const isGoneContext = (e: unknown) => /Cannot find context|context was destroyed|uniqueContextId/i.test(String((e as Error)?.message ?? e));

const SEND_MS = 45_000;
const BUSY_MS = 20_000;
const FROZEN = `The page's own script has kept it busy for ${BUSY_MS / 1000} s. Wait, or stop it with tabs reload.`;

export async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Waits until a navigation has parsed and the requests it or an action caused have calmed down.
 * After patience, a request that never ends, such as a long poll, no longer counts.
 */
export async function settle(tab: Tab, from: { navigations: number; request: number }, maxMs: number, patience?: number): Promise<void> {
  const end = Date.now() + maxMs;
  await sleep(40);
  let quietSince = Date.now();
  while (Date.now() < end && !tab.dialog) {
    const navigating = tab.loading && !tab.domReady;
    const busy = navigating || tab.network.busy(from.request, patience) > 0;
    if (busy) quietSince = Date.now();
    const need = tab.navigations > from.navigations ? 150 : 40;
    if (Date.now() - quietSince >= need) return;
    await sleep(20);
  }
}
