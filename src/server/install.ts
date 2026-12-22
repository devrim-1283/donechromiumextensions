import { existsSync, realpathSync, statSync } from 'node:fs';
import { chmod, cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_DIR, HOME_DIR } from '../shared/paths.ts';
import { EXTENSION_ID, HOST_NAME, VERSION } from '../shared/protocol.ts';
import { Bridge } from './bridge.ts';
import { targets } from './register.ts';

const WINDOWS = process.platform === 'win32';
const LAUNCHER = join(HOME_DIR, WINDOWS ? 'native-host.bat' : 'native-host');
const EXTENSION_DIR = join(HOME_DIR, 'extension');
const REINSTALL = 'Install again: https://github.com/devrim-1283/donechromiumextensions#install';

/** Prefers the PATH entry over the versioned folder, so a Node upgrade does not break the host. */
function stableNode(): string {
  const real = realpathSync(process.execPath);
  const candidates = (process.env['PATH'] ?? '').split(delimiter).map((d) => join(d, WINDOWS ? 'node.exe' : 'node'));
  const same = candidates.find((c) => isAbsolute(c) && existsSync(c) && realpathSync(c) === real);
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

  await writeFile(LAUNCHER, WINDOWS ? batchScript(stableNode()) : shellScript(stableNode()), { mode: 0o700 });
  await chmod(LAUNCHER, 0o700);

  const manifest = JSON.stringify({
    name: HOST_NAME,
    description: 'Chromium MCP native messaging host',
    path: LAUNCHER,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  }, null, 2);
  for (const target of targets(extraDirs)) {
    await target.add(manifest);
    say(`Registered with ${target.name}`);
  }
  const command = [stableNode(), join(APP_DIR, 'cli.js')];
  const line = command.map((part) => (part.includes(' ') ? `"${part}"` : part)).join(' ');
  say(`
Extension folder: ${EXTENSION_DIR}

Finish in the browser, once per profile:
1. Open chrome://extensions and turn on Developer mode.
2. Click "Load unpacked" and choose the folder above.
3. Click the Chromium MCP icon and switch it on.

Then connect your agents. All of them share the same sessions.

Claude Code:
claude mcp add --scope user chromium -- ${line}

Codex:
codex mcp add chromium -- ${line}

opencode, under mcp.servers in ~/.config/opencode/opencode.json:
"chromium": ${JSON.stringify({ type: 'local', command })}`);
}

/** Without folders of a project or a package run, and without those that everyone can write to. */
function safePath(): string {
  const isSafe = (folder: string) => isAbsolute(folder) && !/node_modules|_npx/.test(folder) && existsSync(folder) && !(statSync(folder).mode & 0o002);
  return [...new Set((process.env['PATH'] ?? '').split(delimiter))].filter(isSafe).join(delimiter);
}

function shellScript(node: string): string {
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  // Browsers start with a short PATH, in which the agents for the chat are not found.
  return `#!/bin/sh\nPATH=${quote(safePath())} CHROMIUM_MCP_HOME=${quote(HOME_DIR)} exec ${quote(node)} ${quote(join(APP_DIR, 'cli.js'))} host\n`;
}

/** %~dp0 is the folder of the script, which avoids writing a home folder with special characters into it. */
export function batchScript(node: string): string {
  const lines = ['@echo off', 'chcp 65001 >nul', 'set "CHROMIUM_MCP_HOME=%~dp0."', `"${node.replaceAll('%', '%%')}" "%~dp0app\\cli.js" host`];
  return lines.join('\r\n') + '\r\n';
}

async function copyApp(dist: string): Promise<void> {
  await cp(join(dist, 'cli.js'), join(APP_DIR, 'cli.js'));
  await writeFile(join(APP_DIR, 'package.json'), JSON.stringify({ type: 'module', version: VERSION }));
  await rm(EXTENSION_DIR, { recursive: true, force: true });
  await cp(join(dist, 'extension'), EXTENSION_DIR, { recursive: true });
}

export async function uninstall(): Promise<void> {
  for (const target of targets()) {
    await target.remove();
    say(`Unregistered from ${target.name}`);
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
  for (const target of targets()) check(target.has(), `${target.name} knows the native host`, REINSTALL);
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
