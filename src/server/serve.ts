import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DOCTOR } from '../shared/paths.ts';
import { VERSION, type Reply } from '../shared/protocol.ts';
import { audit, pruneAudit } from './audit.ts';
import { Bridge, type Caller } from './bridge.ts';
import { INSTRUCTIONS, TOOLS, type ToolSpec } from './tools.ts';
import { upload } from './upload.ts';

type Params = Record<string, unknown>;
const SAME_IMAGE = 'Not sent again: it is identical to your last picture. Use screenshot with again:true if you no longer have that one.';

export async function serve(): Promise<void> {
  const bridge = new Bridge({ id: randomUUID().slice(0, 8), name: defaultName(), folder: basename(process.cwd()) });
  const server = new McpServer({ name: 'chromium-mcp', version: VERSION }, { instructions: INSTRUCTIONS });

  for (const [name, spec] of Object.entries(TOOLS) as [string, ToolSpec][]) {
    server.registerTool(
      name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.schema,
        annotations: { readOnlyHint: spec.readOnly ?? false, openWorldHint: true },
      },
      (params: Params, extra) => {
        return run(bridge.as(runOf(bridge.session.client, extra._meta)), name, params);
      },
    );
  }

  server.server.oninitialized = () => {
    bridge.session.client = server.server.getClientVersion()?.name;
  };
  const stop = () => {
    bridge.close();
    process.exit(0);
  };
  process.stdin.on('end', stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  pruneAudit();
  await server.connect(new StdioServerTransport());
}

/**
 * opencode and Antigravity name the conversation in every call, because one server can serve several.
 * Claude Code names it in the environment, which programs started from Claude Code inherit, so the client must match.
 */
export function runOf(client: string | undefined, meta: Params = {}, env = process.env): string | undefined {
  const id = meta['ai.opencode/sessionID'] ?? meta['antigravity.google/conversation_id'] ?? (client === 'claude-code' ? env['CLAUDE_CODE_SESSION_ID'] : undefined);
  return typeof id === 'string' ? id.slice(0, 80) : undefined;
}

function defaultName(): string {
  const when = new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return process.env['CHROMIUM_MCP_SESSION'] ?? `${basename(process.cwd()) || 'Claude'} ${when}`;
}

async function run(bridge: Caller, tool: string, params: Params): Promise<CallToolResult> {
  const started = performance.now();
  let result: CallToolResult;
  try {
    result = toResult(await dispatch(bridge, tool, params), params['again'] === true, bridge.session.run);
  } catch (e) {
    result = { isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] };
  }
  audit({
    session: bridge.session.id,
    client: bridge.session.client,
    run: bridge.session.run,
    tool,
    params,
    ok: !result.isError,
    ms: Math.round(performance.now() - started),
  });
  return result;
}

function dispatch(bridge: Caller, tool: string, params: Params): Promise<Reply> {
  if (tool === 'browser') return browser(bridge, params);
  if (tool === 'upload') {
    const { paths, ...rest } = params;
    return upload(bridge, paths as string[], rest);
  }
  return bridge.call(tool, params, { timeoutMs: timeoutFor(tool, params) });
}

/** Long scripts and long waits must outlive the default bridge timeout. */
export function timeoutFor(tool: string, params: Params): number {
  if (tool === 'evaluate') return Number(params['timeout_ms'] ?? 30_000) + 10_000;
  if (tool !== 'act') return 60_000;
  const steps = params['steps'] as { action: string; ms?: number }[];
  return steps.reduce((sum, s) => sum + 15_000 + (s.ms ?? 0), 30_000);
}

const lastImage = new Map<string, string>();

/** Pictures stay in the conversation and are paid for on every turn, so the same one is not sent twice. */
function toResult(reply: Reply, again: boolean, run = ''): CallToolResult {
  if (!reply.image) return { content: [{ type: 'text', text: reply.text }] };
  const same = reply.image.data === lastImage.get(run) && !again;
  lastImage.set(run, reply.image.data);
  if (same) return { content: [{ type: 'text', text: `${reply.text}\n${SAME_IMAGE}` }] };
  return { content: [{ type: 'text', text: reply.text }, { type: 'image', ...reply.image }] };
}

async function browser(bridge: Caller, params: Params): Promise<Reply> {
  if (params['action'] === 'reload_extension') return bridge.call('reload_extension', {});
  if (params['action'] === 'select') {
    const b = await bridge.select(String(params['id'] ?? ''));
    return { text: `Using ${b.name} ${b.label}.` };
  }
  const list = await bridge.browsers();
  if (list.length === 0) return { text: `No browser is connected. To see why, run: ${DOCTOR}` };
  const lines = list.map(({ info, selected }) => {
    const old = info.extensionVersion === VERSION ? '' : ` (extension ${info.extensionVersion}, server ${VERSION}: update needed)`;
    return `${selected ? '*' : '-'} ${info.id.slice(0, 8)} ${info.name} ${info.version} "${info.label}"${old}`;
  });
  return { text: lines.join('\n') };
}
