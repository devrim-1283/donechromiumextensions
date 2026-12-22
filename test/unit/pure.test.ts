import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { tighten, type Rule } from '../../src/host/chat/opencode.ts';
import { findProgram, inputText } from '../../src/host/chat/process.ts';
import { FrameReader, readLines, writeFrame } from '../../src/shared/framing.ts';
import { redact } from '../../src/server/audit.ts';
import { runOf, timeoutFor } from '../../src/server/serve.ts';
import { batchScript } from '../../src/server/install.ts';
import { checkUploadPath, isPrivate } from '../../src/server/upload.ts';
import { idleLimit } from '../../src/extension/cleanup.ts';
import { interpolate } from '../../src/extension/actions.ts';
import { matcher } from '../../src/extension/console.ts';
import { parseChord } from '../../src/extension/keys.ts';
import { hidePasswords } from '../../src/extension/network.ts';
import { diff, limitLines, splice } from '../../src/extension/page.ts';
import { hostMatches, normalizeUrl, verdict } from '../../src/extension/policy.ts';
import { docPrefix } from '../../src/extension/tab.ts';

vi.mock('agent:source', () => ({ default: '' }));

describe('runOf', () => {
  const env = { CLAUDE_CODE_SESSION_ID: 'claude-1' };
  it('finds the conversation of each program', () => {
    expect(runOf('claude-code', { 'claudecode/toolUseId': 'x' }, env)).toBe('claude-1');
    expect(runOf('opencode', { 'ai.opencode/sessionID': 'ses_1' }, env)).toBe('ses_1');
    expect(runOf('antigravity-client', { 'antigravity.google/conversation_id': 'c-1' }, env)).toBe('c-1');
  });
  it('does not take the id of the Claude Code that started another program', () => {
    expect(runOf('codex-mcp-client', undefined, env)).toBeUndefined();
  });
});

describe('isPrivate', () => {
  it.runIf(process.platform !== 'win32')('refuses app data and allows documents', () => {
    const at = (path: string) => isPrivate(`/Users/me/${path}`, '/Users/me');
    expect(['Library/Cookies/Cookies.binarycookies', 'AppData/Roaming/x', '.ssh/id', 'library/Keychains/x'].map(at)).toEqual([true, true, true, true]);
    const system = ['/etc/passwd', '/private/etc/passwd', '/proc/self/environ', '/System/Volumes/Data/Users/me/Library/Cookies/x'];
    expect(system.map((p) => isPrivate(p, '/Users/me'))).toEqual([true, true, true, true]);
    expect(['Documents/cv.pdf', 'Library/Mobile Documents/a.pdf', 'AppData/Local/Temp/a.png', 'Library.pdf'].map(at)).toEqual([false, false, false, false]);
  });
});

describe('batchScript', () => {
  it('quotes the path of node', () => {
    expect(batchScript('C:\\Program Files\\100%\\node.exe')).toContain('\r\n"C:\\Program Files\\100%%\\node.exe" "%~dp0app\\cli.js" host\r\n');
  });
});

describe('redact, for the audit log', () => {
  it('hides typed keys and lists of values', () => {
    const line = JSON.stringify(redact({ steps: [{ action: 'press', keys: 'Mod+hunter2' }, { action: 'fill', value: ['hunter2'] }] }));
    expect(line).not.toContain('hunter2');
  });
});

describe('hidePasswords', () => {
  const part = (name: string, value: string) => `--b1\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  it.each([
    ['{"user":"ada","password":["hunter2"],"a":{"new_passwd":{"x":"hunter2"}}}'],
    ['user=ada&pass%77ord=hunter2&x=1'],
    [`${part('user', 'ada')}${part('password', 'hunter2')}--b1--`],
    ['{"fields":[{"name":"password","value":"hunter2"}],"raw":"{\\"password\\":\\"hunter2\\"}"}'],
    ['payload=%7B%22password%22%3A%22hunter2%22%7D'],
    ['{"raw":"password=hunter2"}'],
    ['data=password%3Dhunter2'],
    ['data=my+password+is+hunter2'],
    ['{"Name":"password","Values":["hunter2"]}'],
    ['[["password","hunter2"]]'],
    ['<login><user>ada</user><password>hunter2</password></login>'],
    ['mutation{login(password:"hunter2"){token}}'],
    ['user:ada;password:hunter2'],
    ['<a b=c&password=hunter2'],
    ['<login user="ada" password="hunter2"/>'],
  ])('hides them in %s', (body) => expect(hidePasswords(body)).not.toContain('hunter2'));
  it('leaves the rest readable', () => {
    expect(hidePasswords('user=ada&password=x&n=1')).toBe('user=ada&password=<hidden>&n=1');
    expect(hidePasswords('{"q":"shoes"}')).toBe('{"q":"shoes"}');
  });
});

describe('chat', () => {
  it('starts programs only from folders with a full path', () => {
    const folder = mkdtempSync(join(tmpdir(), 'cm-path-'));
    const file = join(folder, process.platform === 'win32' ? 'tool.cmd' : 'tool');
    writeFileSync(file, '');
    expect(findProgram('tool', ['.', '', folder].join(delimiter))).toBe(file);
    expect(() => findProgram('package.json', '.')).toThrow('not installed');
  });
  it('makes opencode ask, but keeps what is forbidden', () => {
    const rule = (action: string, resource: string, effect: Rule['effect']) => ({ action, resource, effect });
    const starts = (pattern: string, value: string) => pattern === '*' || value.startsWith(pattern.replace('*', ''));
    const verdict = (rules: Rule[], action: string, value: string) => tighten(rules).findLast((r) => starts(r.action, action) && starts(r.resource, value))?.effect;
    const own = [rule('*', '*', 'allow'), rule('shell', 'git push*', 'deny'), rule('shell', 'git push --dry*', 'allow'), rule('webfetch', '*', 'deny')];
    expect(['ls', 'git push', 'git push --dry-run'].map((c) => verdict(own, 'shell', c))).toEqual(['ask', 'deny', 'ask']);
    expect([verdict(own, 'webfetch', 'x'), verdict(own, 'read', 'x'), verdict([], 'edit', 'x')]).toEqual(['deny', 'allow', 'ask']);
    expect(verdict([rule('*', '*', 'deny')], 'shell', 'ls')).toBe('deny');
    for (const [action, gated] of [['sh*', 'shell'], ['e*', 'execute'], ['?hell', 'shell'], ['shell *', 'shell'], ['web*', 'webfetch']] as const) {
      expect(tighten([rule(action, 'x', 'allow')])).toContainEqual(rule(gated, 'x', 'ask'));
    }
    expect(tighten([rule('read', '*', 'allow')]).at(-1)).toEqual(rule('read', '*', 'allow'));
  });
  it('shows everything that is asked for', () => {
    expect(inputText({ description: 'List files', command: 'ls', dangerouslyDisableSandbox: true }, ['command', 'description'])).toBe('ls\ndangerouslyDisableSandbox: true\ndescription: List files');
    expect(inputText({ description: 'command: ls', command: 'x'.repeat(500), unsafe: true }, ['command'])).toMatch(/^unsafe: true\ncommand: x+\ndescription: /);
  });
});

describe('idleLimit', () => {
  const min = 60_000;
  const limit = (workedFor: number, connected = false, saved = false) => idleLimit({ created: 0, used: workedFor * min, saved }, connected) / min;
  it('gives short visits little time and real work more', () => {
    expect([limit(0.1), limit(5), limit(90)]).toEqual([1, 5, 10]);
  });
  it('waits longest for work that was saved for someone', () => {
    expect([limit(0.1, true), limit(0.1, false, true)]).toEqual([10, 60]);
  });
});

describe('framing', () => {
  it('reads native messages split at any byte', async () => {
    const out = new PassThrough();
    const written: Buffer[] = [];
    out.on('data', (b: Buffer) => written.push(b));
    writeFrame(out, { a: 'ğüş' });
    writeFrame(out, { b: 2 });
    await new Promise((r) => setImmediate(r));
    const bytes = Buffer.concat(written);
    for (const size of [1, 3, 5, bytes.length]) {
      const got: unknown[] = [];
      const reader = new FrameReader((m) => got.push(m));
      for (let i = 0; i < bytes.length; i += size) reader.push(bytes.subarray(i, i + size));
      expect(got).toEqual([{ a: 'ğüş' }, { b: 2 }]);
    }
  });
  it('joins lines across chunks', async () => {
    const input = new PassThrough();
    const got: string[] = [];
    readLines(input, (l) => got.push(l));
    for (const part of ['{"a"', ':1}\n{"b":2}\n{"c', '":3}\n']) input.write(part);
    await new Promise((r) => setImmediate(r));
    expect(got).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });
});

describe('site rules', () => {
  it('matches hosts and their subdomains only', () => {
    expect(hostMatches('mail.bank.com', 'bank.com')).toBe(true);
    expect(hostMatches('evilbank.com', 'bank.com')).toBe(false);
    expect(hostMatches('bank.com', '*.bank.com')).toBe(true);
  });
  it('lets blocks win over the allowed list, and only allows web pages', () => {
    expect(verdict('https://a.com/', ['a.com'], ['a.com'])).toContain('blocked');
    expect(verdict('https://b.com/', [], ['a.com'])).toContain('organization');
    expect(verdict('https://a.com/', [], undefined)).toBeNull();
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:1', 'data:text/html,x', 'view-source:https://a.com']) {
      expect(verdict(url, [], undefined)).toContain('Only http');
    }
  });
  it('completes addresses', () => {
    expect(normalizeUrl('example.com/a')).toBe('https://example.com/a');
    expect(normalizeUrl('localhost:3000/x')).toBe('http://localhost:3000/x');
    expect(normalizeUrl('app.test:8080')).toBe('http://app.test:8080');
    expect(normalizeUrl('javascript:alert(1)')).toBe('javascript:alert(1)');
  });
});

describe('uploads', () => {
  it('refuses hidden files, also through a link', () => {
    const dir = mkdtempSync(join(tmpdir(), 'up-'));
    mkdirSync(join(dir, '.ssh'));
    writeFileSync(join(dir, '.ssh/id'), 'k');
    writeFileSync(join(dir, 'ok.txt'), 'k');
    symlinkSync(join(dir, '.ssh/id'), join(dir, 'innocent.txt'));
    expect(checkUploadPath(join(dir, 'ok.txt'))).toContain('ok.txt');
    expect(() => checkUploadPath(join(dir, 'innocent.txt'))).toThrow('Refused');
  });
});

describe('outline', () => {
  it('shows new, changed and removed lines, and ignores focus', () => {
    const before = ['textbox "A" [a1]', 'button "B" [a2] focused', 'old', 'x', 'x'];
    const after = ['  textbox "A" [a1] value="1"', 'button "B" [a2]', 'x', 'x', 'x'];
    expect(diff(before, after)).toEqual(['~ textbox "A" [a1] value="1"', '+ x', '- old']);
  });
  it('places nested frames under their iframe line', () => {
    const lines = splice(['main:', '  iframe "P" [a1]'], [
      { ref: 'a1', lines: ['iframe "Q" [b1]'] },
      { ref: 'b1', lines: ['deep'] },
    ]);
    expect(lines).toEqual(['main:', '  iframe "P" [a1]', '    iframe "Q" [b1]', '      deep']);
  });
  it('cuts at a line and says how much is left', () => {
    expect(limitLines(['aaaa', 'bbbb', 'cccc'], 11, 'Hint.')).toBe('aaaa\nbbbb\n… 1 more lines. Hint.');
  });
  it('numbers documents a, z, aa', () => {
    expect([0, 25, 26, 702].map(docPrefix)).toEqual(['a', 'z', 'aa', 'aaa']);
  });
});

describe('input', () => {
  it('parses chords', () => {
    expect(parseChord('Shift+a')).toMatchObject({ key: 'A', text: 'A', modifiers: 8 });
    expect(parseChord('Control+A')).toMatchObject({ code: 'KeyA', modifiers: 2 });
    expect(parseChord('Control+A').text).toBeUndefined();
    expect(parseChord('Control++')).toMatchObject({ key: '+', modifiers: 2 });
    expect(() => parseChord('Hyper+A')).toThrow('Unknown modifier');
    expect(() => parseChord('Entr')).toThrow('Unknown key');
  });
  it('fills in extracted values and complains about unknown ones', () => {
    expect(interpolate({ action: 'fill', value: 'No {{n}}' }, { n: '7' }).value).toBe('No 7');
    expect(() => interpolate({ action: 'fill', value: '{{x}}' }, {})).toThrow('"x"');
  });
  it('matches text and patterns', () => {
    expect(matcher('ERR')('an error')).toBe(true);
    expect(matcher('/^a.c$/i')('ABC')).toBe(true);
    expect(matcher('/api/items')('http://x/api/items?q=1')).toBe(true);
  });
});

describe('server', () => {
  it('keeps typed text, scripts and query strings out of the audit log', () => {
    const line = JSON.stringify(redact({ steps: [{ action: 'fill', value: 'hunter2', ref: 'a1' }], url: 'https://a.com/x?token=abc', expression: 'secret()' }));
    expect(line).not.toMatch(/hunter2|abc|secret/);
    expect(line).toContain('"ref":"a1"');
  });
  it('gives long batches enough time', () => {
    expect(timeoutFor('act', { steps: [{ action: 'wait', ms: 30_000 }] })).toBeGreaterThan(60_000);
  });
});
