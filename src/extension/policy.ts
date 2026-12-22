export interface Settings {
  enabled: boolean;
  label: string;
  blockedHosts: string[];
}
interface Managed {
  allowedHosts?: string[];
  blockedHosts?: string[];
  disableEvaluate?: boolean;
}

const DEFAULTS: Settings = { enabled: false, label: '', blockedHosts: [] };

export async function settings(): Promise<Settings> {
  return (await chrome.storage.local.get({ ...DEFAULTS })) as unknown as Settings;
}

let asked: { answer: Promise<Managed>; at: number } | undefined;
const POLICY_MS = 500;

async function readPolicy(): Promise<Managed> {
  // Throws in browsers that were built without policy support.
  const policy = (await chrome.storage.managed.get(null).catch(() => ({}))) as Managed;
  const { policy: known } = await chrome.storage.local.get('policy');
  if (JSON.stringify(policy) !== JSON.stringify(known)) await chrome.storage.local.set({ policy });
  asked = undefined;
  return policy;
}

/**
 * The rules of the organization. Right after its start a browser can need a minute to answer,
 * so after a moment the rules it gave last time are used.
 */
async function managed(): Promise<Managed> {
  asked ??= { answer: readPolicy(), at: Date.now() };
  const left = Math.max(0, asked.at + POLICY_MS - Date.now());
  const last = new Promise((r) => setTimeout(r, left)).then(async () => (await chrome.storage.local.get({ policy: {} }))['policy'] as Managed);
  return Promise.race([asked.answer, last]);
}

export function hostMatches(host: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (p.startsWith('*.')) return host === p.slice(2) || host.endsWith(p.slice(1));
  return host === p || host.endsWith(`.${p}`);
}

export function verdict(url: string, blocked: string[], allowed: string[] | undefined): string | null {
  if (url === '' || url === 'about:blank') return null;
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (!parsed || !/^https?:$/.test(parsed.protocol)) return `Only http and https pages can be used, not ${url.slice(0, 80)}.`;
  // "bank.com." is the same site as "bank.com".
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (blocked.some((p) => hostMatches(host, p))) return `${host} is blocked in the extension settings.`;
  if (allowed && !allowed.some((p) => hostMatches(host, p))) return `${host} is not on the list your organization allows.`;
  return null;
}

let check: (url: string) => string | null = () => 'The site rules are not loaded yet.';

/** Reads the rules again. Everything else uses the copy, so checks can run inside event handlers. */
export async function loadRules(): Promise<void> {
  const [own, org] = await Promise.all([settings(), managed()]);
  const blocked = [...own.blockedHosts, ...(org.blockedHosts ?? [])];
  check = (url) => verdict(url, blocked, org.allowedHosts);
}

/** Why a page or frame is off limits. Frames with srcdoc or about addresses belong to the page that made them. */
export const offLimits = (url: string | undefined): string | null => {
  const page = (url ?? '').replace(/^blob:/, '').replace(/^ws(s?):/, 'http$1:');
  return /^https?:/.test(page) ? check(page) : null;
};

/** The same for a page to open, where only web addresses are allowed. */
export const cannotOpen = (url: string | undefined): string | null => check(url ?? '');

export async function assertUrl(url: string): Promise<void> {
  await loadRules();
  const reason = check(url);
  if (reason) throw new Error(reason);
}

export async function assertEvaluate(): Promise<void> {
  if ((await managed()).disableEvaluate) throw new Error('Your organization turned off running JavaScript in pages.');
}

export function normalizeUrl(input: string): string {
  const url = input.trim();
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i.test(url)) return url;
  const local = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/.test(url) || /^[^/]+\.(local|test|localhost)(:|\/|$)/.test(url);
  return `${local ? 'http' : 'https'}://${url}`;
}
