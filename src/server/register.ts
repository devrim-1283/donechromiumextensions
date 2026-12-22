import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOME_DIR } from '../shared/paths.ts';
import { HOST_NAME } from '../shared/protocol.ts';

/** Where one browser looks for native messaging hosts. */
export interface Target {
  name: string;
  has(): boolean;
  add(manifest: string): Promise<void>;
  remove(): Promise<void>;
}

/** Profile roots, relative to the per-user config folder. */
const FOLDERS: Record<string, { darwin: string; linux: string }> = {
  'Google Chrome': { darwin: 'Google/Chrome', linux: 'google-chrome' },
  'Google Chrome Beta': { darwin: 'Google/Chrome Beta', linux: 'google-chrome-beta' },
  'Google Chrome Canary': { darwin: 'Google/Chrome Canary', linux: 'google-chrome-unstable' },
  Chromium: { darwin: 'Chromium', linux: 'chromium' },
  Helium: { darwin: 'net.imput.helium', linux: 'net.imput.helium' },
  Brave: { darwin: 'BraveSoftware/Brave-Browser', linux: 'BraveSoftware/Brave-Browser' },
  'Microsoft Edge': { darwin: 'Microsoft Edge', linux: 'microsoft-edge' },
  Vivaldi: { darwin: 'Vivaldi', linux: 'vivaldi' },
  Opera: { darwin: 'com.operasoftware.Opera', linux: 'opera' },
  Arc: { darwin: 'Arc/User Data', linux: 'arc' },
  Dia: { darwin: 'Dia/User Data', linux: 'dia' },
};

/** Browsers without a key of their own read the one of Chrome or Chromium. */
const REGISTRY: Record<string, string> = {
  'Google Chrome': 'Google\\Chrome',
  Chromium: 'Chromium',
  'Microsoft Edge': 'Microsoft\\Edge',
  Brave: 'BraveSoftware\\Brave-Browser',
  Vivaldi: 'Vivaldi',
};

export function folderTarget(name: string, dir: string): Target {
  const folder = join(dir, 'NativeMessagingHosts');
  const file = join(folder, `${HOST_NAME}.json`);
  return {
    name,
    has: () => existsSync(file),
    add: async (manifest) => {
      await mkdir(folder, { recursive: true });
      await writeFile(file, manifest);
    },
    remove: () => rm(file, { force: true }),
  };
}

function registryTarget(name: string, vendor: string): Target {
  const key = `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${HOST_NAME}`;
  const file = join(HOME_DIR, `${HOST_NAME}.json`);
  // By full path, because Windows looks in the current folder first.
  const program = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'reg.exe');
  const reg = (...args: string[]) => execFileSync(program, args, { stdio: 'pipe', windowsHide: true });
  const has = () => {
    try {
      reg('query', key, '/ve');
      return true;
    } catch {
      return false;
    }
  };
  return {
    name,
    has,
    add: async (manifest) => {
      await writeFile(file, manifest);
      reg('add', key, '/ve', '/t', 'REG_SZ', '/d', file, '/f');
    },
    remove: async () => {
      if (has()) reg('delete', key, '/f');
    },
  };
}

/** Extra folders are browser profile roots. Windows has one registry for all profiles, so it ignores them. */
export function targets(extraDirs: string[] = []): Target[] {
  if (process.platform === 'win32') return Object.entries(REGISTRY).map(([name, vendor]) => registryTarget(name, vendor));
  if (extraDirs.length) return extraDirs.map((dir) => folderTarget(dir, dir));
  const mac = process.platform === 'darwin';
  const base = mac ? join(homedir(), 'Library/Application Support') : (process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config'));
  return Object.entries(FOLDERS)
    .map(([name, f]) => ({ name, dir: join(base, mac ? f.darwin : f.linux) }))
    .filter(({ dir }) => existsSync(dir))
    .map(({ name, dir }) => folderTarget(name, dir));
}
