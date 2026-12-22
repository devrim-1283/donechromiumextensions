import type { Tab } from './tab.ts';

export interface ResizeParams {
  preset?: string;
  width?: number;
  height?: number;
  scale?: number;
  mobile?: boolean;
  window?: boolean;
  color_scheme?: string;
  network?: string;
}
interface Device {
  width: number;
  height: number;
  scale: number;
  mobile: boolean;
}

const PRESETS: Record<string, Device> = {
  mobile: { width: 390, height: 844, scale: 3, mobile: true },
  tablet: { width: 820, height: 1180, scale: 2, mobile: true },
  laptop: { width: 1366, height: 768, scale: 1, mobile: false },
  desktop: { width: 1920, height: 1080, scale: 1, mobile: false },
};
/** latency in ms, download and upload in bytes per second */
const SPEEDS: Record<string, [offline: boolean, latency: number, down: number, up: number]> = {
  online: [false, 0, -1, -1],
  offline: [true, 0, 0, 0],
  slow3g: [false, 2000, 50_000, 50_000],
  fast3g: [false, 563, 180_000, 84_375],
  '4g': [false, 170, 1_125_000, 187_500],
};

export async function resize(tab: Tab, p: ResizeParams): Promise<string> {
  const done: string[] = [];
  if (p.preset === 'reset') done.push(await reset(tab));
  else if (p.window) done.push(await resizeWindow(tab, p));
  else if (p.preset || p.width || p.height) done.push(await setDevice(tab, p));
  if (p.color_scheme) {
    const value = p.color_scheme === 'auto' ? '' : p.color_scheme;
    await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
    done.push(`color scheme ${p.color_scheme}`);
  }
  if (p.network) done.push(await setSpeed(tab, p.network));
  if (!done.length) throw new Error('Give a preset, a size, color_scheme or network.');
  const v = await tab.agent(tab.main, 'viewport');
  return `${done.join(', ')}. The page is now ${v.width}x${v.height} at ${v.dpr}x.`;
}

function given({ width, height, scale, mobile }: ResizeParams): Partial<Device> {
  return Object.fromEntries(Object.entries({ width, height, scale, mobile }).filter(([, v]) => v !== undefined));
}

async function setDevice(tab: Tab, p: ResizeParams): Promise<string> {
  const now = await tab.agent(tab.main, 'viewport');
  const base = PRESETS[p.preset ?? ''] ?? { width: now.width, height: now.height, scale: 0, mobile: false };
  const d: Device = { ...base, ...given(p) };
  tab.metrics = {
    width: d.width,
    height: d.height,
    deviceScaleFactor: d.scale,
    mobile: d.mobile,
    screenOrientation: d.width > d.height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 },
  };
  await applyMetrics(tab);
  await tab.send('Emulation.setTouchEmulationEnabled', { enabled: d.mobile, maxTouchPoints: d.mobile ? 5 : 1 });
  await tab.send('Emulation.setUserAgentOverride', d.mobile ? mobileAgent() : { userAgent: '' });
  return `${p.preset ?? 'custom'} size${d.mobile ? ', touch. Reload if the server picks the layout' : ''}`;
}

/** Puts the page back to the size the session chose, or to its real size. */
export const applyMetrics = (tab: Tab): Promise<unknown> =>
  tab.metrics ? tab.send('Emulation.setDeviceMetricsOverride', tab.metrics) : tab.send('Emulation.clearDeviceMetricsOverride');

function mobileAgent(): object {
  const version = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? '140.0.0.0';
  const major = version.split('.')[0]!;
  const brands = [{ brand: 'Chromium', version: major }, { brand: 'Not_A Brand', version: '24' }];
  return {
    userAgent: `Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
    platform: 'Linux armv8l',
    userAgentMetadata: { brands, platform: 'Android', platformVersion: '15.0.0', architecture: '', model: 'Pixel 9', mobile: true },
  };
}

async function reset(tab: Tab): Promise<string> {
  tab.metrics = undefined;
  await applyMetrics(tab);
  await tab.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await tab.send('Emulation.setUserAgentOverride', { userAgent: '' });
  await tab.send('Emulation.setEmulatedMedia', { features: [] });
  await setSpeed(tab, 'online');
  return 'emulation off';
}

async function resizeWindow(tab: Tab, p: ResizeParams): Promise<string> {
  const { windowId } = await chrome.tabs.get(tab.id);
  const { width, height }: Partial<Device> = { ...PRESETS[p.preset ?? ''], ...given(p) };
  await chrome.windows.update(windowId, { state: 'normal' });
  const w = await chrome.windows.update(windowId, { width, height });
  return `window is ${w.width}x${w.height}`;
}

async function setSpeed(tab: Tab, name: string): Promise<string> {
  const [offline, latency, downloadThroughput, uploadThroughput] = SPEEDS[name]!;
  await tab.send('Network.emulateNetworkConditions', { offline, latency, downloadThroughput, uploadThroughput });
  return `network ${name}`;
}
