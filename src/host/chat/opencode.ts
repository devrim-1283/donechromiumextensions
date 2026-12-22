import { spawn } from 'cross-spawn';
import { homedir } from 'node:os';
import { findProgram, safeEnv } from './process.ts';

export interface Rule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}
const GATED = ['shell', 'edit', 'execute', 'webfetch', 'external_directory'];
const ask = (action: string, resource: string): Rule => ({ action, resource, effect: 'ask' });
/** Everything after this rule is ours, also when a turn was cut off and could not clean up. */
const MARK = ask('chromium-mcp', '*');
const isMark = (r: Rule) => r.action === MARK.action;

/** Matches as opencode does: * is any text, ? one character, and " *" at the end can also be missing. */
function covers(pattern: string, action: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.').replace(/ \.\*$/, '( .*)?');
  return new RegExp(`^${source}$`, 'is').test(action);
}

/**
 * Turns "allow" into "ask" for everything that acts, and leaves the rest as it is. The last rule that matches wins,
 * so the order stays and what the user forbids is still forbidden.
 */
export function tighten(rules: Rule[]): Rule[] {
  const one = (r: Rule) => (r.effect === 'allow' ? [r, ...GATED.filter((action) => covers(r.action, action)).map((action) => ask(action, r.resource))] : [r]);
  return [...GATED.map((action) => ask(action, '*')), ...rules.flatMap(one)];
}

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

interface Session {
  agent?: string;
  location?: { directory?: string };
  permissions?: Rule[] | null;
}
interface AgentInfo {
  id: string;
  permissions?: Rule[];
}

/** The rules of the agent that works in this conversation, which include the general ones. */
async function agentRules(session: Session): Promise<Rule[]> {
  const where = `location[directory]=${encodeURIComponent(session.location?.directory ?? homedir())}`;
  const [agents, config] = await Promise.all([api(['GET', `/api/agent?${where}`]), api(['GET', `/api/config?${where}`])]);
  const documents = JSON.parse(config) as { info?: { default_agent?: string } }[];
  const name = session.agent ?? documents.findLast((d) => d.info?.default_agent)?.info?.default_agent ?? 'build';
  const agent = (JSON.parse(agents) as { data: AgentInfo[] }).data.find((a) => a.id === name);
  if (!agent) throw new Error(`The rules of the agent "${name}" could not be read.`);
  return agent.permissions ?? [];
}

/**
 * opencode may be set up to run commands without a question. For a turn that starts in the browser
 * the conversation gets rules that ask, and its own rules back at the end.
 */
export async function askFirst(id: string): Promise<() => Promise<unknown>> {
  const session = (JSON.parse(await api(['GET', `/api/session/${id}`])) as { data: Session }).data;
  const own = session.permissions ?? [];
  const mark = own.findIndex(isMark);
  const kept = mark < 0 ? own : own.slice(0, mark);
  await setRules(id, [...kept, MARK, ...tighten([...(await agentRules(session)), ...kept])]);
  return () => setRules(id, kept);
}
