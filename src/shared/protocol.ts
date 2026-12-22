export const VERSION = '0.2.0';
export const HOST_NAME = 'com.donedynamics.chromium_mcp';
export const EXTENSION_ID = 'hdgldcdieblkbmlfedjehljfklgjcfop';

export interface BrowserInfo {
  id: string;
  name: string;
  label: string;
  version: string;
  extensionVersion: string;
}

export interface Reply {
  text: string;
  image?: { data: string; mimeType: string };
}

/** Which agent run a request belongs to. Tabs are grouped and owned per session. */
export interface SessionRef {
  id: string;
  name: string;
  /** The program behind the server, such as claude-code, codex or opencode. */
  client?: string;
  /** The conversation inside that program, as its own resume command knows it. */
  run?: string;
  folder?: string;
}

/** A connected program, as the popup shows it. */
export interface Agent {
  client: string;
  run?: string;
  folder?: string;
  /** Time of its last request. */
  at: number;
  busy: boolean;
  tabs: { id: number; title: string }[];
}

export interface Request {
  t: 'req';
  id: number;
  method: string;
  params: Record<string, unknown>;
  session: SessionRef;
}
export interface Response {
  t: 'res';
  id: number;
  ok: boolean;
  result?: Reply;
  error?: string;
}

/** Server to host, over the local socket. */
export type ClientMessage = Request;
/** Host to server. */
export type HostMessage = { t: 'browser'; browser: BrowserInfo } | Response;
/** Host to extension, over native messaging. */
export type ToExtension = (Request & { client: number }) | { t: 'client_gone'; client: number };
/** Extension to host. */
export type FromExtension = { t: 'browser'; browser: BrowserInfo } | (Response & { client: number });
