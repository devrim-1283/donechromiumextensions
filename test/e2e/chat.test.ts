import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXTENSION_ID } from '../../src/shared/protocol.ts';
import { Rig, startSite } from './harness.ts';

const home = mkdtempSync(join(tmpdir(), 'cm-chat-'));
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
const transcript = join(home, 'claude/projects/p', `${CLAUDE_ID}.jsonl`);
let rig: Rig;
let panel: Page;
let site: Awaited<ReturnType<typeof startSite>>;

function fakePrograms(): void {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const script = join(import.meta.dirname, 'fake-agent.mjs');
  for (const name of ['claude', 'opencode', 'agy']) {
    writeFileSync(join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${script}' ${name} "$@"\n`);
    chmodSync(join(bin, name), 0o755);
    writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${script}" ${name} %*\r\n`);
  }
  Object.assign(process.env, { PATH: `${bin}${delimiter}${process.env['PATH']}`, FAKE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude') });
}

function fakeTranscript(): void {
  mkdirSync(join(home, 'claude/projects/p'), { recursive: true });
  const line = (type: string, content: unknown, more = {}) => JSON.stringify({ type, uuid: Math.random().toString(36), cwd: home, message: { role: type, content }, ...more });
  writeFileSync(transcript, [
    line('user', 'Fix the **login** page<system-reminder>hidden note</system-reminder>'),
    line('user', 'meta text', { isMeta: true }),
    line('assistant', [{ type: 'text', text: 'Done:\n```js\nlogin("<img src=x onerror=alert(1)>")\n```\nTry it.' }]),
    JSON.stringify({ type: 'ai-title', aiTitle: 'Login page' }),
  ].join('\n') + '\n');
}

beforeAll(async () => {
  fakePrograms();
  fakeTranscript();
  site = await startSite();
  rig = new Rig();
  rig.install();
  await rig.launch();
  panel = await rig.context.newPage();
  await panel.setViewportSize({ width: 380, height: 720 });
  await panel.goto(`chrome-extension://${EXTENSION_ID}/panel.html`);
}, 90_000);
afterAll(async () => {
  await rig.stop();
  site.server.closeAllConnections();
  site.server.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}, 30_000);

const shot = (name: string) => (process.env['SHOTS'] ? panel.screenshot({ path: join(process.env['SHOTS'], `${name}.png`) }) : undefined);
const open = async (title: string) => {
  if (await panel.locator('#open-settings').isVisible()) {
    await panel.locator('#open-settings').click();
    await panel.locator('#open-all').click();
  }
  await panel.locator('#chats button', { hasText: title }).click();
};
const say = async (text: string) => {
  await panel.locator('#message').fill(text);
  await panel.locator('#message').press('Enter');
};

describe('conversations in the side panel', () => {
  it('stay off until the user turns them on', async () => {
    await panel.locator('#chat-on').waitFor();
    await shot('off');
    await panel.locator('#chat-on').click();
    await panel.locator('#none-title').waitFor();
    await shot('none');
    await panel.locator('#open-settings').click();
    await shot('settings');
    await panel.locator('#open-all').click();
    await expect.poll(() => panel.locator('#chats li').count(), { timeout: 20_000 }).toBe(3);
    await shot('list');
    await panel.locator('#chat-search').fill('login');
    expect(await panel.locator('#chats li').count()).toBe(1);
    await panel.locator('#chat-search').fill('');
  });

  it('show what was said, as text and without hidden notes', async () => {
    await open('Login page');
    await panel.locator('#messages pre').waitFor();
    const text = await panel.locator('#messages').innerText();
    expect(text).toContain('Fix the login page');
    expect(text).toContain('login("<img src=x onerror=alert(1)>")');
    expect(text).not.toMatch(/hidden note|meta text/);
    expect(await panel.locator('#messages img').count()).toBe(0);
  });

  it('follow what another window writes', async () => {
    writeFileSync(transcript, `${JSON.stringify({ type: 'assistant', uuid: 'x1', cwd: home, message: { role: 'assistant', content: [{ type: 'text', text: 'From the terminal' }] } })}\n`, { flag: 'a' });
    await panel.locator('#messages li', { hasText: 'From the terminal' }).waitFor({ timeout: 5000 });
  });

  it('ask before Claude Code runs a command, and pass on the answer', async () => {
    await say('Publish it');
    await panel.locator('.ask', { hasText: 'npm publish' }).waitFor();
    await shot('ask');
    expect(await panel.locator('#stop').isVisible()).toBe(true);
    await panel.locator('.ask button').nth(1).click();
    await panel.locator('#messages li', { hasText: 'Not published.' }).waitFor();
    await panel.locator('#send').waitFor();
    await say('Publish it now');
    await panel.locator('.ask .main').click();
    await panel.locator('#messages li', { hasText: /^Published\.$/ }).waitFor();
    await panel.locator('#send').waitFor();
    await shot('done');
  });

  it('do not write into a conversation that is working elsewhere', async () => {
    mkdirSync(join(home, 'claude/sessions'), { recursive: true });
    const window = join(home, 'claude/sessions/1.json');
    writeFileSync(window, JSON.stringify({ pid: process.pid, sessionId: CLAUDE_ID, status: 'busy' }));
    await expect.poll(() => panel.locator('#send').isDisabled(), { timeout: 5000 }).toBe(true);
    rmSync(window);
    await expect.poll(() => panel.locator('#send').isDisabled(), { timeout: 5000 }).toBe(false);
  });

  it.each(['opencode', 'agy'])('continue %s and offer its commands', async (name) => {
    await open(`${name} talk`);
    await panel.locator('#messages li', { hasText: 'Old answer' }).waitFor();
    await panel.locator('#message').fill('/rev');
    await panel.locator('#commands button', { hasText: '/review' }).click();
    expect(await panel.locator('#message').inputValue()).toBe('/review ');
    await say('Clean up');
    await panel.locator('.ask', { hasText: 'rm -rf build' }).waitFor();
    if (name === 'opencode') expect(readFileSync(join(home, 'rules.json'), 'utf8')).toMatch(/"shell","resource":"\*","effect":"ask".*"git push\*","effect":"deny"\}\]$/);
    await panel.locator('.ask .main').click();
    await panel.locator('#messages li', { hasText: 'It ran.' }).waitFor();
    await panel.locator('#send').waitFor();
    if (name === 'opencode') expect(readFileSync(join(home, 'rules.json'), 'utf8')).toBe('[]');
  });

  it('belong to the tab that the user looks at', async () => {
    const mine = await rig.context.newPage();
    await mine.goto(`${site.url}/?mine`);
    await panel.locator('#none-title').waitFor();
    const talk = (id: string) => rig.client('talk', 'claude-code', { CLAUDE_CODE_SESSION_ID: id });
    const agent = await talk(CLAUDE_ID);
    await agent.call('navigate', { url: `${site.url}/second.html` });
    // It works in the background, and is offered for as long as the user is elsewhere.
    await panel.locator('#users button', { hasText: 'Claude Code' }).waitFor();
    await shot('users');
    const theirs = rig.context.pages().find((p) => p.url().endsWith('/second.html'))!;
    await theirs.bringToFront();
    await panel.locator('#messages li', { hasText: 'From the terminal' }).waitFor();
    expect(await panel.locator('#chat-title').innerText()).toBe('Login page');
    await panel.locator('#message').fill('half a thought');
    await mine.bringToFront();
    await panel.locator('#none-title').waitFor();
    await theirs.bringToFront();
    await expect.poll(() => panel.locator('#message').inputValue()).toBe('half a thought');
    await panel.locator('#message').fill('');

    // The next turn has a server of its own and still goes on in the same tab.
    await agent.client.close();
    const next = await talk(CLAUDE_ID);
    expect(await next.call('snapshot')).toContain('# Second page');
    await next.client.close();
    const stranger = await talk('99999999-2222-4333-8444-555555555555');
    expect(await stranger.fails('snapshot')).toContain('no tab yet');
    await stranger.client.close();
    await mine.close();
  });

  it('stop at once when switched off', async () => {
    await say('Clean up again');
    await panel.locator('.ask').waitFor();
    await rig.setSettings({ chat: false });
    await panel.locator('#chat-on').waitFor();
    expect(existsSync(transcript)).toBe(true);
  });
});
