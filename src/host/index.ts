import { chmodSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { RUN_DIR } from '../shared/paths.ts';
import { FrameReader, readLines, writeFrame } from '../shared/framing.ts';
import type { BrowserInfo, ClientMessage, FromExtension, HostMessage, ToExtension } from '../shared/protocol.ts';

/** Chrome drops the connection when a message to the extension passes 1 MB. */
const MAX_TO_EXTENSION = 1024 * 1024 - 1024;

/**
 * Native messaging host. The browser starts one per profile; it only routes
 * messages between the extension (stdio) and MCP servers (a private socket).
 */
export function runHost(): void {
  const clients = new Map<number, Socket>();
  let nextClient = 1;
  let socketPath = '';
  let browser: BrowserInfo | undefined;

  const toExtension = (msg: ToExtension) => writeFrame(process.stdout, msg);
  const toClient = (socket: Socket, msg: HostMessage) => socket.write(JSON.stringify(msg) + '\n');

  const onClientLine = (client: number, socket: Socket, line: string) => {
    if (Buffer.byteLength(line) > MAX_TO_EXTENSION) {
      const { id } = JSON.parse(line) as ClientMessage;
      toClient(socket, { t: 'res', id, ok: false, error: 'Request is larger than the 1 MB browser limit.' });
      return;
    }
    toExtension({ ...(JSON.parse(line) as ClientMessage), client });
  };

  const server = createServer((socket) => {
    const client = nextClient++;
    clients.set(client, socket);
    if (browser) toClient(socket, { t: 'browser', browser });
    readLines(socket, (line) => onClientLine(client, socket, line));
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clients.delete(client);
      toExtension({ t: 'client_gone', client });
    });
  });

  const listen = (id: string) => {
    mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
    chmodSync(RUN_DIR, 0o700);
    socketPath = join(RUN_DIR, `${id.slice(0, 8)}-${process.pid}.sock`);
    server.listen(socketPath, () => chmodSync(socketPath, 0o600));
  };

  const onBrowser = (info: BrowserInfo) => {
    browser = info;
    if (!socketPath) listen(info.id);
    for (const socket of clients.values()) toClient(socket, { t: 'browser', browser: info });
  };

  const onExtension = (msg: FromExtension) => {
    if (msg.t === 'browser') return onBrowser(msg.browser);
    const { client, ...res } = msg;
    const socket = clients.get(client);
    if (socket) toClient(socket, res);
  };

  const shutdown = () => {
    try {
      if (socketPath) unlinkSync(socketPath);
    } catch {
      // Already removed.
    }
    process.exit(0);
  };

  const reader = new FrameReader((msg) => onExtension(msg as FromExtension));
  process.stdin.on('data', (chunk: Buffer) => reader.push(chunk));
  process.stdin.on('end', shutdown);
  process.stdout.on('error', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
