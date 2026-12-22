import { spawn } from 'cross-spawn';
import { homedir } from 'node:os';
import { findProgram, safeEnv } from './process.ts';

interface Rule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}
const ASK_FIRST: Rule[] = ['shell', 'edit', 'execute', 'webfetch', 'external_directory'].map((action) => ({ action, resource: '*', effect: 'ask' }));

/** Calls the server that opencode runs in the background. Its own command knows the address and the password. */
function api(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(findProgram('opencode'), ['api', ...args], { cwd: homedir(), env: safeEnv(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => (code ? reject(new Error(`opencode api ended with code ${code}.`)) : resolve(out)));
  });
}

// An empty list, because null leaves the rules as they are.
const setRules = (id: string, permissions: Rule[]) => api(['PATCH', `/api/session/${id}`, '--data', JSON.stringify({ permissions })]);

/**
 * opencode may be set up to run commands without a question. For a turn that starts in the browser
 * the conversation gets rules that ask, and its own rules back at the end.
 */
export async function askFirst(id: string): Promise<() => Promise<unknown>> {
  const session = JSON.parse(await api(['GET', `/api/session/${id}`])) as { data?: { permissions?: Rule[] | null } };
  const own = session.data?.permissions ?? [];
  // The last rule that matches wins. Rules that a stopped turn left behind are not the user's.
  const kept = own.filter((r) => !ASK_FIRST.some((a) => JSON.stringify(a) === JSON.stringify(r)));
  await setRules(id, [...kept, ...ASK_FIRST]);
  return () => setRules(id, kept);
}
