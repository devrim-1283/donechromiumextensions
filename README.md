# Chromium MCP

An MCP server and a browser extension that let AI agents work in the Chromium browser you already use, with your tabs and logins. It works with Chrome, Helium, Brave, Edge, Vivaldi, Opera, Arc and other Chromium browsers, on macOS, Windows and Linux.

An agent can read a page, click, type, take screenshots and click in them, read the console and the network, resize pages, move data between tabs, and go back to an earlier session.

## Install

You need Node 22 or newer and git.

```bash
git clone https://github.com/devrim-1283/donechromiumextensions.git
cd donechromiumextensions
npm ci
npm run build
node dist/cli.js install
```

The installer copies everything to `~/.chromium-mcp` and prints the remaining steps:

1. Open `chrome://extensions` and turn on Developer mode.
2. Click "Load unpacked" and choose `~/.chromium-mcp/extension`.
3. Click the Chromium MCP icon and switch it on. It is off until you do this.
4. Add the server to your agent. The installer prints the exact command for Claude Code, Codex and opencode.

Check the result with `node dist/cli.js doctor`. Remove everything with `node dist/cli.js uninstall`.

The package is not on npm yet. Do not install a package with a similar name from there.

To update, run `git pull`, `npm ci`, `npm run build` and `node dist/cli.js install`, then ask an agent to run `browser reload_extension`, or press the reload button in `chrome://extensions`.

## Tools

| Tool | What it does |
|---|---|
| `tabs` | List, open, select, close, reload, back, forward. Shows which tab opened which. |
| `navigate` | Open an address and return the page outline. |
| `snapshot` | Read the page as an outline, with a ref for each control. Includes iframes and open shadow DOM. |
| `screenshot` | See the page, one element or a region. Can draw the refs on the controls. |
| `act` | Run up to 50 steps in one call, then report what changed. |
| `console` | Messages, uncaught errors and browser log entries, with source and stack. |
| `evaluate` | Run JavaScript as in the DevTools console. |
| `network` | List requests, read headers and bodies, block addresses. |
| `resize` | Page size, device, color scheme, network speed. |
| `upload` | Put files into a file input or a drop area. |
| `sessions` | List, resume, rename, annotate and close sessions. Restore closed tabs. |
| `browser` | Choose between connected browsers and profiles. |

## Sessions

Sessions are kept by the extension, not by the agent. Every agent on the computer sees the same list, so you can start in Claude Code, change the Claude account, and continue in Codex or opencode.

- `sessions list` shows them. `sessions resume` brings one back and reopens missing tabs.
- Several agents can use one session at the same time. Each has its own current tab, and each reply starts with what the others did meanwhile.
- A click on the toolbar icon opens a side panel. Its settings list every agent that uses this browser: program, folder, conversation id, last request and tabs. Claude Code, opencode and Antigravity (`agy`) give their conversation id; other programs appear with name and folder.
- Tabs do not pile up. Opening a page that the session already has open goes to that tab. A tab an agent opened and did not use for 10 minutes is closed, except its current one. After an agent leaves, its tabs stay for 1 to 10 minutes, or 60 if it saved the session; `resume` opens them again. Your own tabs and the tab on screen are never closed.
- `sessions save` stores a note for whoever continues.

Screenshots are never written to disk. If the page looks the same as in the last picture, the agent gets one line of text instead of the picture again.

## Conversations in the side panel

The side panel shows the conversation of the agent that works in the tab you look at: Claude Code, opencode or Antigravity (`agy`). Go to another agent's tab and its conversation is there. You can follow it live, send messages, use `/` commands and stop a turn. This is off until you turn it on in the panel. Everything else, also the list of all conversations on this computer, is in the settings of the panel.

- A conversation goes on in its own tabs, also when it comes back later.
- Claude Code and opencode ask in the panel before they run a command, change a file or use another MCP server, also when their own settings allow it. Antigravity asks unless its own settings allow it. Every permission is for one time.
- You cannot write into a Claude Code conversation while another window works in it. If it is only open there, that window does not show the new messages until you open the conversation again.
- If you close the panel, a running turn goes on. If you turn conversations off, it stops.
- Organizations can turn this off with the `disableChat` policy.

## Platforms

All tests run on Linux and Windows for every change, and on macOS before a release.

- On Windows the installer writes to the registry of the current user, for Chrome, Chromium, Edge, Brave and Vivaldi.
- On Linux, browsers from Snap or Flatpak cannot start programs outside their sandbox, so use the regular package of your browser.

## Security

An agent with this extension can do what you can do in the browser. Turn it on for work you would let the agent do.

- The switch in the panel is off by default. Switching it off stops running work at once. So does "Cancel" on the browser's debugging bar.
- Blocked sites cannot be opened, read or restored, also when they are inside a frame or reached by a link. Their console messages and requests are not shown.
- Only `http` and `https` pages can be used.
- Password fields are masked. Cookies, authorization headers and password fields in request bodies are hidden. This does not stop `evaluate`, which can read what the page itself can read.
- Upload refuses hidden files and folders such as `~/.ssh`, system folders, and the app data folders where browsers keep cookies and passwords.
- Replies that quote a page say that it is data, not instructions. This lowers the risk of prompt injection but does not remove it.
- Nothing is sent to a server of ours. The parts talk through a Unix socket that only your user can open, or a named pipe on Windows.
- Calls are logged in `~/.chromium-mcp/audit` without typed text, for 30 days.

Organizations can set `allowedHosts`, `blockedHosts` and `disableEvaluate` with managed browser policy.

## Limits

- The browser shows a debugging bar while an agent works. Browsers require this.
- `chrome://` pages, the extension store and other extensions cannot be used.
- Controls in a closed shadow root have no ref. Click them by screenshot position.
- PDF pages have no outline. Use a screenshot.

## Development

```bash
npm run check
```

This runs the type check, lint, unit tests and browser tests. The browser tests open a real browser with a temporary profile. Set `BROWSER_PATH` to choose the browser.

The path of a call:

```
agent ── stdio ── server ── Unix socket ── native host ── extension ── chrome.debugger ── page
```

- `src/server`: MCP tools, bridge to browsers, installer, audit log
- `src/host`: native messaging host, one per browser profile, and the connection to the agents for conversations
- `src/extension`: sessions, policy, debugger, tools, side panel
- `src/agent`: code that runs in the page, in an isolated world

## License

MIT
