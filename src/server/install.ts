import { existsSync, realpathSync } from 'node:fs';
import { chmod, cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_DIR, HOME_DIR } from '../shared/paths.ts';
import { EXTENSION_ID, HOST_NAME, VERSION } from '../shared/protocol.ts';
import { Bridge } from './bridge.ts';

const LAUNCHER = join(HOME_DIR, 'native-host');
const EXTENSION_DIR = join(HOME_DIR, 'extension');
const REINSTALL = 'Run the install command again';

/** Profile roots of the Chromium browsers we know, relative to the per-user config folder. */
const BROWSERS: Record<string, { darwin: string; linux: string }> = {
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

function platform(): 'darwin' | 'linux' {
  if (process.platform === 'darwin' || process.platform === 'linux') return process.platform;
  throw new Error('Only macOS and Linux are supported.');
}

function installedBrowsers(): { name: string; dir: string }[] {
  const os = platform();
  const base = os === 'darwin' ? join(homedir(), 'Library/Application Support') : join(homedir(), '.config');
  return Object.entries(BROWSERS)
    .map(([name, dirs]) => ({ name, dir: join(base, dirs[os]) }))
    .filter((b) => existsSync(b.dir));
}

/** Prefers the PATH entry over the versioned folder, so a Node upgrade does not break the host. */
function stableNode(): string {
  const real = realpathSync(process.execPath);
  const candidates = (process.env['PATH'] ?? '').split(delimiter).map((d) => join(d, 'node'));
  const same = candidates.find((c) => existsSync(c) && realpathSync(c) === real);
  return same ?? process.execPath;
}

/**
 * Copies the app out of the checkout: a browser may not read ~/Desktop or
 * ~/Documents on macOS, and an unpacked extension must keep its folder.
 */
export async function install(extraDirs: string[]): Promise<void> {
  const dist = dirname(fileURLToPath(import.meta.url));
  await mkdir(APP_DIR, { recursive: true, mode: 0o700 });
  await chmod(HOME_DIR, 0o700);
  if (dist !== realpathSync(APP_DIR)) await copyApp(dist);

  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  const env = `CHROMIUM_MCP_HOME=${quote(HOME_DIR)}`;
  const script = `#!/bin/sh\n${env} exec ${quote(stableNode())} ${quote(join(APP_DIR, 'cli.js'))} host\n`;
  await writeFile(LAUNCHER, script, { mode: 0o700 });

  const manifest = JSON.stringify({
    name: HOST_NAME,
    description: 'Chromium MCP native messaging host',
    path: LAUNCHER,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  }, null, 2);
  const targets = extraDirs.length ? extraDirs.map((dir) => ({ name: dir, dir })) : installedBrowsers();
  for (const { name, dir } of targets) {
    const folder = join(dir, 'NativeMessagingHosts');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${HOST_NAME}.json`), manifest);
    say(`Registered with ${name}`);
  }
  const command = [stableNode(), join(APP_DIR, 'cli.js')];
  say(`
Extension folder: ${EXTENSION_DIR}

Finish in the browser, once per profile:
1. Open chrome://extensions and turn on Developer mode.
2. Click "Load unpacked" and choose the folder above.
3. Click the Chromium MCP icon and switch it on.

Then connect your agents. All of them share the same sessions.

Claude Code:
claude mcp add --scope user chromium -- ${command.join(' ')}

Codex:
codex mcp add chromium -- ${command.join(' ')}

opencode, under mcp.servers in ~/.config/opencode/opencode.json:
"chromium": ${JSON.stringify({ type: 'local', command })}`);
}

async function copyApp(dist: string): Promise<void> {
  await cp(join(dist, 'cli.js'), join(APP_DIR, 'cli.js'));
  await writeFile(join(APP_DIR, 'package.json'), JSON.stringify({ type: 'module', version: VERSION }));
  await rm(EXTENSION_DIR, { recursive: true, force: true });
  await cp(join(dist, 'extension'), EXTENSION_DIR, { recursive: true });
}

export async function uninstall(): Promise<void> {
  for (const { name, dir } of installedBrowsers()) {
    await rm(join(dir, 'NativeMessagingHosts', `${HOST_NAME}.json`), { force: true });
    say(`Unregistered from ${name}`);
  }
  await rm(HOME_DIR, { recursive: true, force: true });
  say('Removed. Delete the extension in chrome://extensions, and run: claude mcp remove chromium');
}

export async function doctor(): Promise<boolean> {
  let ok = true;
  const check = (pass: boolean, label: string, fix: string) => {
    ok &&= pass;
    say(`${pass ? 'ok  ' : 'FAIL'} ${label}${pass ? '' : `\n     ${fix}`}`);
  };
  check(existsSync(LAUNCHER), 'Native host is installed', REINSTALL);
  check(existsSync(join(EXTENSION_DIR, 'manifest.json')), 'Extension files are in place', REINSTALL);
  for (const { name, dir } of installedBrowsers()) {
    const file = join(dir, 'NativeMessagingHosts', `${HOST_NAME}.json`);
    check(existsSync(file), `${name} knows the native host`, REINSTALL);
  }
  const bridge = new Bridge({ id: 'doctor', name: 'doctor' });
  const found = await bridge.browsers();
  check(found.length > 0, `${found.length} browser profile(s) connected`, `Load ${EXTENSION_DIR} in chrome://extensions, then switch it on from its toolbar icon.`);
  for (const { info } of found) {
    say(`     ${info.id.slice(0, 8)} ${info.name} ${info.version} "${info.label}"`);
    check(info.extensionVersion === VERSION, `Extension version is ${VERSION}`, `${REINSTALL}, then reload the extension.`);
  }
  bridge.close();
  const logs = await readdir(join(HOME_DIR, 'audit')).catch(() => []);
  say(`     Audit log: ${join(HOME_DIR, 'audit')} (${logs.length} day(s))`);
  return ok;
}

function say(line: string): void {
  process.stdout.write(line + '\n');
}
