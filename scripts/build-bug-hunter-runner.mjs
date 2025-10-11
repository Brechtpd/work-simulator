#!/usr/bin/env node
/*
 * Build the forkable Bug Hunter runner as a single-file CJS bundle.
 * - Output: dist/agents/bug-hunter-runner.cjs
 * - Supports --watch
 */
import { build, context } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const root = join(__dirname, '..');
const entry = join(root, 'src', 'main', 'agents', 'bug-hunter-runner.ts');
const outfile = join(root, 'dist', 'agents', 'bug-hunter-runner.cjs');

/** @type {import('esbuild').BuildOptions} */
const base = {
  entryPoints: [entry],
  outfile,
  platform: 'node',
  format: 'cjs',
  target: ['node18'],
  bundle: true,
  minify: false,
  sourcemap: false,
  logLevel: 'info'
};

const watch = process.argv.includes('--watch');

async function main() {
  if (watch) {
    const ctx = await context(base);
    await ctx.watch();
    // Keep process alive while watching
    // eslint-disable-next-line no-console
    console.log('[bug-hunter] watching runner…');
  } else {
    await build(base);
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('[bug-hunter] build failed', err);
  process.exit(1);
});

