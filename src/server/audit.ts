import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AUDIT_DIR } from '../shared/paths.ts';

/** Typed text, scripts and file contents stay out of the log. */
const SECRET_KEYS = new Set(['value', 'text', 'expression', 'data', 'note', 'prompt_text', 'query', 'keys']);

export function redact(input: unknown, key = ''): unknown {
  if (Array.isArray(input)) return input.map((v) => redact(v, key));
  if (input && typeof input === 'object') {
    return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, redact(v, k)]));
  }
  if (typeof input !== 'string') return input;
  if (SECRET_KEYS.has(key)) return `<${input.length} chars>`;
  return key === 'url' ? input.replace(/[?#].*$/, '?…') : input.slice(0, 200);
}

export function audit(entry: { session: string; client?: string; run?: string; tool: string; params: unknown; ok: boolean; ms: number }): void {
  const now = new Date().toISOString();
  try {
    mkdirSync(AUDIT_DIR, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({ ts: now, ...entry, params: redact(entry.params) });
    appendFileSync(join(AUDIT_DIR, `${now.slice(0, 10)}.jsonl`), line + '\n', { mode: 0o600 });
  } catch (e) {
    process.stderr.write(`chromium-mcp: audit log failed: ${String(e)}\n`);
  }
}

const KEEP_DAYS = 30;
export function pruneAudit(): void {
  const oldest = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
  try {
    for (const f of readdirSync(AUDIT_DIR)) if (f.slice(0, 10) < oldest) rmSync(join(AUDIT_DIR, f));
  } catch {
    // No log yet.
  }
}
