import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = new URL('../', import.meta.url);
const template = await readFile(new URL('app/queue.html', root), 'utf8');
const bundle = await build({ absWorkingDir: fileURLToPath(root), entryPoints: ['app/queue.js'], bundle: true,
  format: 'esm', target: 'es2022', write: false, minify: true });
const script = bundle.outputFiles[0].text.replaceAll(/<\/script/gi, '<\\/script');
await writeFile(new URL('dist/queue-app.html', root), template.replace('/* QUEUE_APP */', () => script));
const packages = ['@modelcontextprotocol/ext-apps', '@modelcontextprotocol/client', '@modelcontextprotocol/core', 'zod'];
const licenses = await Promise.all(packages.map(async name => `${name}\n${await readFile(new URL(`node_modules/${name}/LICENSE`, root), 'utf8')}`));
await writeFile(new URL('dist/queue-app.LICENSE.txt', root), licenses.join('\n\n'));
