import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { join } from 'node:path';
import { RUN_DIR } from './paths.ts';

const WINDOWS = process.platform === 'win32';

/**
 * Where a host listens. Each host has one file in the run folder, which only the user can open.
 * On macOS and Linux that file is the socket. Windows has named pipes instead, so there the file
 * holds the name of the pipe, which is random because other users can see and claim pipe names.
 */
export function listenAt(server: Server, name: string): string {
  mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
  chmodSync(RUN_DIR, 0o700);
  const file = join(RUN_DIR, `${name}.sock`);
  if (WINDOWS) {
    const pipe = `\\\\.\\pipe\\chromium-mcp-${randomUUID()}`;
    server.listen(pipe, () => writeFileSync(file, pipe));
  } else {
    server.listen(file, () => chmodSync(file, 0o600));
  }
  return file;
}

/**
 * The address to connect to, or nothing when the host has gone. The file name ends in the process id of the host.
 * Checking it matters on Windows, where another user could claim the pipe name of a host that was killed.
 */
export function addressOf(file: string): string | undefined {
  try {
    process.kill(Number(/-(\d+)\.sock$/.exec(file)?.[1]), 0);
    return WINDOWS ? readFileSync(file, 'utf8') : file;
  } catch {
    removeFile(file);
    return undefined;
  }
}

/** A host that was killed leaves its file behind. A missing pipe is ENOENT, a dead socket ECONNREFUSED. */
export const isDead = (code: string | undefined): boolean => code === (WINDOWS ? 'ENOENT' : 'ECONNREFUSED');

export function removeFile(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}
