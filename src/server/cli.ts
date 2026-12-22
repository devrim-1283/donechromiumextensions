import { runHost } from '../host/index.ts';
import { VERSION } from '../shared/protocol.ts';
import { doctor, install, uninstall } from './install.ts';
import { serve } from './serve.ts';

const HELP = `chromium-mcp ${VERSION}

  chromium-mcp                 Start the MCP server on stdio
  chromium-mcp install [dir…]  Install the native host and extension files.
                               Give browser profile roots to skip detection.
  chromium-mcp doctor          Check the installation and the connection
  chromium-mcp uninstall       Remove everything install created
`;

const COMMANDS: Record<string, (args: string[]) => unknown> = {
  serve: () => serve(),
  host: () => runHost(),
  install: (args) => install(args),
  uninstall: () => uninstall(),
  doctor: async () => {
    process.exitCode = (await doctor()) ? 0 : 1;
  },
};

const [name = 'serve', ...args] = process.argv.slice(2);
const command = COMMANDS[name];
if (command) await command(args);
else process.stdout.write(HELP);
