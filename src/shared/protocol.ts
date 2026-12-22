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

/** The conversation that works in a tab. */
export interface TabUser {
  client: string;
  run: string;
}

/** A connected program, as the panel shows it. */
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

// Chat: the side panel shows and continues conversations of agents on this computer. ----

export type ChatAgent = 'claude' | 'opencode' | 'agy';
export interface ChatRef {
  agent: ChatAgent;
  id: string;
}
export interface ChatInfo extends ChatRef {
  title: string;
  folder: string;
  at: number;
  /** Open in a window of the agent, which may be working right now. */
  elsewhere?: 'idle' | 'busy';
}
export interface ChatItem {
  id: string;
  role: 'user' | 'agent' | 'tool';
  text: string;
  /** Tools: still running, done or failed. */
  state?: 'running' | 'done' | 'failed';
}
/** The agent wants to do something and waits for the user. */
export interface ChatAsk {
  id: string;
  title: string;
  detail: string;
}
export interface ChatState {
  running: boolean;
  elsewhere?: 'idle' | 'busy';
  asks: ChatAsk[];
  commands: string[];
  title: string;
  folder: string;
}

/** Panel to host, through the extension. */
export type ChatCommand = { t: 'chat' } & (
  | { op: 'list' }
  | ({ op: 'open' } & ChatRef)
  | ({ op: 'send'; text: string } & ChatRef)
  | ({ op: 'answer'; ask: string; allow: boolean } & ChatRef)
  | ({ op: 'stop' } & ChatRef)
  /** Chat was switched off, or no panel is open. Turns that run go on only in the second case. */
  | { op: 'off' }
  | { op: 'idle' }
);
export type ChatEvent = { t: 'chat' } & (
  | { ev: 'list'; agent: ChatAgent; chats: ChatInfo[]; error?: string }
  | ({ ev: 'items'; items: ChatItem[]; reset: boolean } & ChatRef)
  | ({ ev: 'state'; state: ChatState } & ChatRef)
  | ({ ev: 'error'; text: string } & ChatRef)
);

/** Server to host, over the local socket. */
export type ClientMessage = Request;
/** Host to server. */
export type HostMessage = { t: 'browser'; browser: BrowserInfo } | Response;
/** Host to extension, over native messaging. */
export type ToExtension = (Request & { client: number }) | { t: 'client_gone'; client: number } | ChatEvent;
/** Extension to host. */
export type FromExtension = { t: 'browser'; browser: BrowserInfo } | (Response & { client: number }) | ChatCommand;
