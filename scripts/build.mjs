import { build } from 'esbuild';
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';

const out = 'dist';
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/extension/icons`, { recursive: true });

// Published code carries no developer comments: everything goes through the minifier.
const common = { bundle: true, minify: true, legalComments: 'none', logLevel: 'warning' };

const agent = await build({
  ...common,
  entryPoints: ['src/agent/index.ts'],
  format: 'iife',
  globalName: '__cmAgentModule',
  target: 'chrome125',
  write: false,
});
const agentSource = agent.outputFiles[0].text;

const agentPlugin = {
  name: 'agent-source',
  setup(b) {
    b.onResolve({ filter: /^agent:source$/ }, () => ({ path: 'agent', namespace: 'agent' }));
    b.onLoad({ filter: /.*/, namespace: 'agent' }, () => ({ contents: agentSource, loader: 'text' }));
  },
};

await build({
  ...common,
  entryPoints: { background: 'src/extension/background.ts', panel: 'src/extension/panel.ts' },
  outdir: `${out}/extension`,
  format: 'esm',
  target: 'chrome125',
  plugins: [agentPlugin],
});
await build({ ...common, entryPoints: ['src/extension/panel.css'], outdir: `${out}/extension` });
for (const f of ['manifest.json', 'managed-schema.json', 'panel.html', '_locales']) {
  await cp(`src/extension/${f}`, `${out}/extension/${f}`, { recursive: true });
}

await build({
  ...common,
  entryPoints: ['src/server/cli.ts'],
  outfile: `${out}/cli.js`,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: {
    js: "#!/usr/bin/env node\nimport{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);",
  },
});
await chmod(`${out}/cli.js`, 0o755);

for (const size of [16, 32, 48, 128]) {
  await writeFile(`${out}/extension/icons/${size}.png`, icon(size));
}

const manifest = JSON.parse(await readFile('src/extension/manifest.json', 'utf8'));
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const protocol = await readFile('src/shared/protocol.ts', 'utf8');
if (manifest.version !== pkg.version || !protocol.includes(`VERSION = '${pkg.version}'`)) {
  throw new Error('Version differs between package.json, manifest.json and protocol.ts');
}

/** A pointer inside a browser frame, rendered with 4x4 supersampling. */
function icon(size) {
  const px = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      px.set(sample(x, y, size), y * (size * 4 + 1) + 1 + x * 4);
    }
  }
  return png(size, px);
}
function sample(x, y, size) {
  const sum = [0, 0, 0, 0];
  for (let i = 0; i < 16; i++) {
    const c = color((x + ((i % 4) + 0.5) / 4) / size, (y + (Math.floor(i / 4) + 0.5) / 4) / size);
    for (let k = 0; k < 3; k++) sum[k] += c[k] * c[3];
    sum[3] += c[3];
  }
  const a = sum[3] || 1;
  return [sum[0] / a, sum[1] / a, sum[2] / a, (sum[3] / 16) * 255].map(Math.round);
}
function color(u, v) {
  const dx = Math.max(Math.abs(u - 0.5) - 0.26, 0);
  const dy = Math.max(Math.abs(v - 0.5) - 0.26, 0);
  if (Math.hypot(dx, dy) > 0.22) return [0, 0, 0, 0];
  if (inside(u, v)) return [255, 255, 255, 1];
  return [29, 78, 216, 1];
}
function inside(u, v) {
  const p = [[0.32, 0.22], [0.32, 0.74], [0.45, 0.62], [0.55, 0.82], [0.65, 0.77], [0.55, 0.58], [0.73, 0.57]];
  let hit = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i];
    const [xj, yj] = p[j];
    if (yi > v !== yj > v && u < ((xj - xi) * (v - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}
function png(size, raw) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}
