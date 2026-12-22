import { homedir } from 'node:os';
import { join } from 'node:path';

export const HOME_DIR = process.env['CHROMIUM_MCP_HOME'] ?? join(homedir(), '.chromium-mcp');
export const RUN_DIR = join(HOME_DIR, 'run');
export const APP_DIR = join(HOME_DIR, 'app');
/** Works without the npm package. */
export const DOCTOR = `node "${join(APP_DIR, 'cli.js')}" doctor`;
export const AUDIT_DIR = join(HOME_DIR, 'audit');
