// Stands in for claude, opencode and agy: the same protocols, without a model.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [name, ...args] = process.argv.slice(2);
const home = process.env.FAKE_HOME;
const say = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const lines = createInterface({ input: process.stdin });
const rules = join(home, 'rules.json');

if (args[0] === 'api') {
  if (args[1] === 'PATCH') writeFileSync(rules, JSON.stringify(JSON.parse(args[4]).permissions));
  const rule = (action, resource, effect) => ({ action, resource, effect });
  if (args[2].startsWith('/api/agent')) console.log(JSON.stringify({ data: [{ id: 'build', permissions: [rule('*', '*', 'allow'), rule('shell', 'git push*', 'deny')] }] }));
  else if (args[2].startsWith('/api/config')) console.log('[]');
  else console.log(JSON.stringify({ data: { permissions: existsSync(rules) ? JSON.parse(readFileSync(rules, 'utf8')) : null } }));
  process.exit();
} else if (args[0] === 'acp') acp();
else claude();

function acp() {
  let asked = 0;
  const update = (sessionId, u) => say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
  const text = (kind, messageId, t) => ({ sessionUpdate: kind, messageId, content: { type: 'text', text: t } });
  const id = `${name}-1`;
  const tool = { toolCallId: 'c1', name: 'shell', rawInput: { command: 'rm -rf build' } };
  const answers = {
    initialize: () => ({ protocolVersion: 1 }),
    'session/list': () => ({ sessions: [{ sessionId: id, cwd: home, title: `${name} talk`, updatedAt: '2026-01-02T00:00:00Z' }] }),
    'session/load': () => {
      update(id, text('user_message_chunk', 'm1', 'Old question'));
      update(id, text('agent_message_chunk', 'm2', 'Old '));
      update(id, text('agent_message_chunk', 'm2', 'answer'));
      update(id, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }, { name: 'review' }] });
      return {};
    },
  };
  let prompt;
  lines.on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method === 'session/prompt') {
      prompt = m.id;
      update(id, { sessionUpdate: 'tool_call', status: 'pending', ...tool });
      say({ jsonrpc: '2.0', id: `p${++asked}`, method: 'session/request_permission', params: { sessionId: id, toolCall: tool, options: [{ optionId: 'y', kind: 'allow_once' }, { optionId: 'n', kind: 'reject_once' }] } });
    } else if (m.method === undefined) {
      const ok = m.result.outcome.optionId === 'y';
      update(id, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: ok ? 'completed' : 'failed' });
      update(id, text('agent_message_chunk', `m${asked + 9}`, ok ? 'It ran.' : 'It was refused.'));
      say({ jsonrpc: '2.0', id: prompt, result: { stopReason: 'end_turn' } });
    } else if (m.id !== undefined) say({ jsonrpc: '2.0', id: m.id, result: answers[m.method]?.() ?? {} });
  });
}

function claude() {
  const id = args[args.indexOf('--resume') + 1];
  const file = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'p', `${id}.jsonl`);
  const settings = args[args.indexOf('--settings') + 1];
  const add = (type, content) => appendFileSync(file, `${JSON.stringify({ type, uuid: crypto.randomUUID(), cwd: home, message: { role: type, content } })}\n`);
  lines.on('line', (line) => {
    const m = JSON.parse(line);
    if (m.type === 'user') {
      add('user', m.message.content);
      say({ type: 'system', subtype: 'init', slash_commands: ['compact', 'verify'] });
      add('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm publish' } }]);
      if (JSON.parse(settings).permissions.ask.includes('Bash')) say({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm publish' } } });
    }
    if (m.type === 'control_response') {
      const ok = m.response.response.behavior === 'allow';
      add('user', [{ type: 'tool_result', tool_use_id: 't1', is_error: !ok }]);
      add('assistant', [{ type: 'text', text: ok ? 'Published.' : 'Not published.' }]);
      say({ type: 'result', subtype: 'success', result: '' });
    }
  });
  lines.on('close', () => process.exit());
}
