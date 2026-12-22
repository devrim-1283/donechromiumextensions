import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { open } from 'node:fs/promises';
import { basename, extname, relative, resolve, sep } from 'node:path';
import type { Reply } from '../shared/protocol.ts';
import type { Bridge } from './bridge.ts';

const CHUNK = 512 * 1024;
const MAX_FILE = 100 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.csv': 'text/csv', '.txt': 'text/plain', '.json': 'application/json',
  '.zip': 'application/zip', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.html': 'text/html',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

/** Browsers and mail programs keep cookies and passwords here. The exceptions hold ordinary documents. */
const APP_DATA = [/^Library\/(?!Mobile Documents\/|CloudStorage\/)/, /^AppData\/(?!Local\/Temp\/)/i];

export function isPrivate(real: string, home = realpathSync.native(homedir())): boolean {
  if (real.split(sep).some((part) => part.startsWith('.'))) return true;
  const inHome = relative(home, real).replaceAll(sep, '/');
  return APP_DATA.some((folder) => folder.test(inHome));
}

/** A page must not be able to talk the model into uploading ~/.ssh or a .env file. */
export function checkUploadPath(path: string): string {
  // The native variant also expands the short names of Windows, such as APPDAT~1.
  const real = realpathSync.native(resolve(path));
  if (isPrivate(real)) {
    throw new Error(`Refused: ${path} is hidden, or sits in a hidden or an app data folder. Copy it elsewhere first.`);
  }
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error(`${path} is not a file.`);
  if (stat.size > MAX_FILE) throw new Error(`${path} is larger than 100 MB.`);
  return real;
}

/** Sends the bytes through the bridge, since extensions cannot hand a page a local path. */
export async function upload(bridge: Bridge, paths: string[], params: Record<string, unknown>): Promise<Reply> {
  const files = [];
  for (const path of paths.map(checkUploadPath)) {
    const key = randomUUID();
    await sendFile(bridge, path, key);
    files.push({ key, name: basename(path), type: MIME[extname(path).toLowerCase()] ?? 'application/octet-stream' });
  }
  return bridge.call('upload', { ...params, files });
}

async function sendFile(bridge: Bridge, path: string, key: string): Promise<void> {
  const file = await open(path);
  try {
    const buf = Buffer.alloc(CHUNK);
    for (;;) {
      const { bytesRead } = await file.read(buf, 0, CHUNK);
      if (bytesRead === 0) return;
      await bridge.call('upload_chunk', { key, data: buf.toString('base64', 0, bytesRead) });
    }
  } finally {
    await file.close();
  }
}
