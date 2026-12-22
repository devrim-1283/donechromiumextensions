import type { Reply } from '../shared/protocol.ts';
import { applyMetrics } from './emulate.ts';
import { frameOffset } from './page.ts';
import { sleep, type Tab } from './tab.ts';

/** Larger images are scaled down on the way to the model, which would shift every coordinate. */
const MAX_EDGE = 1568;
const MAX_AREA = 1_250_000;
const MAX_TALL = 2400;
const MAX_PAGE = 16_000;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface Label extends Box {
  ref: string;
}

/** Area of the document to capture, in CSS pixels, and image pixels per CSS pixel. */
interface Clip extends Box {
  zoom: number;
}

/** The browser crops and scales while painting: faster than a canvas, and enlarged areas stay sharp. */
async function grab(tab: Tab, c: Clip, dpr: number, beyond = false): Promise<string> {
  const clip = { x: c.x, y: c.y, width: c.width, height: c.height, scale: c.zoom / dpr };
  const options = { format: 'jpeg', quality: 85, optimizeForSpeed: true, clip, captureBeyondViewport: beyond };
  const shoot = () => tab.guarded(tab.send<{ data: string }>('Page.captureScreenshot', options));
  const quick = await Promise.race([shoot(), sleep(4000).then(() => null)]);
  if (quick) return quick.data;
  // Some systems do not paint a tab that is behind another one.
  await bringForward(tab);
  const late = await Promise.race([shoot(), sleep(15_000).then(() => null)]);
  if (!late) throw new Error('The browser did not paint this page in time. Try again, or use snapshot.');
  return late.data;
}

async function bringForward(tab: Tab): Promise<void> {
  await chrome.tabs.update(tab.id, { active: true });
  await sleep(150);
}

export const fit = (w: number, h: number) => Math.min(1, MAX_EDGE / Math.max(w, h), Math.sqrt(MAX_AREA / (w * h)));

const jpeg = (data: string) => ({ data, mimeType: 'image/jpeg' });

export interface ShotOptions {
  labels?: boolean;
  region?: number[];
  ref?: string;
  full_page?: boolean;
}

export async function screenshot(tab: Tab, o: ShotOptions): Promise<Reply> {
  if (o.full_page) return tab.exclusive(() => fullPage(tab));
  if (o.ref) return element(tab, o.ref);
  if (o.region) return region(tab, o.region);
  return viewport(tab, Boolean(o.labels));
}

async function viewport(tab: Tab, labels: boolean): Promise<Reply> {
  const [view, boxes] = await Promise.all([tab.agent(tab.main, 'viewport'), labels ? labelBoxes(tab) : []]);
  const scale = fit(view.width, view.height);
  const area = { x: view.scrollX, y: view.scrollY, width: view.width, height: view.height };
  const data = await grab(tab, { ...area, zoom: scale }, view.dpr);
  tab.shot = { scale };
  const below = Math.max(0, Math.round(view.pageHeight - view.height - view.scrollY));
  const size = `${Math.floor(view.width * scale)}x${Math.floor(view.height * scale)}`;
  const text = `${size}, scrolled ${Math.round(view.scrollY)} px, ${below} px below. Use pixels of this image as x/y.`;
  return { text, image: jpeg(boxes.length ? await withLabels(data, boxes, scale) : data) };
}

async function crop(tab: Tab, css: Box, label: string): Promise<Reply> {
  const view = await tab.agent(tab.main, 'viewport');
  const x = Math.max(0, css.x);
  const y = Math.max(0, css.y);
  const width = Math.min(view.width, css.x + css.width) - x;
  const height = Math.min(view.height, css.y + css.height) - y;
  if (width < 1 || height < 1) throw new Error('That area is outside the visible page.');
  // Small areas are enlarged so fine print becomes readable.
  const zoom = Math.min(4, MAX_EDGE / Math.max(width, height), Math.sqrt(MAX_AREA / (width * height)));
  const data = await grab(tab, { x: x + view.scrollX, y: y + view.scrollY, width, height, zoom }, view.dpr);
  return { text: `${label}, enlarged ${zoom.toFixed(1)}x. x/y still refer to the last whole screenshot.`, image: jpeg(data) };
}

function region(tab: Tab, [x0 = 0, y0 = 0, x1 = 0, y1 = 0]: number[]): Promise<Reply> {
  const { scale } = tab.shot;
  const box = { x: x0 / scale, y: y0 / scale, width: (x1 - x0) / scale, height: (y1 - y0) / scale };
  return crop(tab, box, `Region ${x0},${y0} to ${x1},${y1}`);
}

async function element(tab: Tab, ref: string): Promise<Reply> {
  const frame = tab.frameOfRef(ref);
  const box = await tab.agent(frame, 'rect', ref);
  const off = await frameOffset(tab, frame);
  return crop(tab, { x: box.x + off.x - 4, y: box.y + off.y - 4, width: box.width + 8, height: box.height + 8 }, `Element ${ref}`);
}

async function fullPage(tab: Tab): Promise<Reply> {
  const { cssContentSize: size } = await tab.send<{ cssContentSize: Box }>('Page.getLayoutMetrics');
  const { dpr } = await tab.agent(tab.main, 'viewport');
  const height = Math.min(size.height, MAX_PAGE);
  const zoom = Math.min(1, MAX_EDGE / size.width, MAX_TALL / height);
  const area = { x: 0, y: 0, width: size.width, height, zoom };
  const data = size.height > MAX_PAGE ? await grabTall(tab, area) : await grab(tab, area, dpr, true);
  const cut = height < size.height ? ` Cut at ${height} of ${Math.round(size.height)} px.` : '';
  return { text: `Whole page at ${Math.round(zoom * 100)}%.${cut} Not for x/y clicks.`, image: jpeg(data) };
}

/** On very long pages the browser can hang on captureBeyondViewport, so make the viewport itself tall for a moment. */
async function grabTall(tab: Tab, area: Clip): Promise<string> {
  const view = await tab.agent(tab.main, 'viewport');
  const scroll = (x: number, y: number) =>
    tab.send('Runtime.evaluate', { expression: `scrollTo({ left: ${x}, top: ${y}, behavior: 'instant' })` });
  const size = { mobile: false, ...tab.metrics, width: Math.round(area.width), height: area.height, deviceScaleFactor: 1 };
  try {
    await tab.send('Emulation.setDeviceMetricsOverride', size);
    await scroll(0, 0);
    return await grab(tab, area, 1);
  } finally {
    // A background tab keeps the tall size after a mere "clear", and also when "clear" comes before the page took the old size.
    for (let i = 0; i < 5; i++) {
      await tab.send('Emulation.setDeviceMetricsOverride', { width: view.width, height: view.height, deviceScaleFactor: 0, mobile: false });
      await hasHeight(tab, view.height);
      await applyMetrics(tab);
      if (await hasHeight(tab, view.height)) break;
    }
    await scroll(view.scrollX, view.scrollY);
  }
}

async function hasHeight(tab: Tab, height: number): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    if ((await tab.agent(tab.main, 'viewport')).height === height) return true;
    await sleep(20);
  }
  return false;
}

async function labelBoxes(tab: Tab): Promise<Label[]> {
  const frames = await tab.frames();
  const view = await tab.agent(tab.main, 'viewport');
  const lists = await Promise.all(
    frames.map(async (f) => {
      try {
        const [boxes, off] = await Promise.all([tab.agent(f, 'boxes'), frameOffset(tab, f, frames)]);
        return boxes.map((b) => ({ ...b, x: b.x + off.x, y: b.y + off.y }));
      } catch {
        return [];
      }
    }),
  );
  return lists.flat().filter((b) => b.x < view.width && b.y < view.height && b.x + b.width > 0 && b.y + b.height > 0);
}

const INKS = ['#c1121f', '#1d4ed8', '#15803d', '#7e22ce', '#b45309', '#0e7490'];

async function withLabels(data: string, boxes: Label[], scale: number): Promise<string> {
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  // A GPU canvas would have to wait for the GPU to hand the pixels back.
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  drawLabels(ctx, boxes, scale);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })).arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(binary);
}

function drawLabels(ctx: OffscreenCanvasRenderingContext2D, boxes: Label[], scale: number): void {
  ctx.font = 'bold 11px sans-serif';
  ctx.textBaseline = 'top';
  boxes.forEach((b, i) => {
    const ink = INKS[i % INKS.length]!;
    const [x, y] = [b.x * scale, b.y * scale];
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, y, b.width * scale, b.height * scale);
    const w = ctx.measureText(b.ref).width + 4;
    // Above the control when there is room, so its own text stays readable.
    const ty = y >= 13 ? y - 13 : y;
    ctx.fillStyle = ink;
    ctx.fillRect(x, ty, w, 13);
    ctx.fillStyle = '#fff';
    ctx.fillText(b.ref, x + 2, ty + 1);
  });
}
