#!/usr/bin/env node

/** Bundle the sources the tests use (test/lib.ts) where the vendored binaries are found, then run test/*.test.mjs. */

import { spawnSync } from 'child_process';
import { readdirSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'test-dist'); // beside dist/: the vendored binaries are found relative to it
await build({
  absWorkingDir: root,
  entryPoints: { lib: 'test/lib.ts', hook: 'src/background-index.ts' },
  outdir: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  banner: { js: "import { createRequire as __souvenirCreateRequire } from 'module';\nconst require = __souvenirCreateRequire(import.meta.url);" },
  logLevel: 'warning',
});
const tests = readdirSync(join(root, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => join(root, 'test', f));
const { status } = spawnSync(process.execPath, ['--no-warnings', '--test', ...tests], { stdio: 'inherit', cwd: root });
rmSync(out, { recursive: true, force: true });
process.exit(status ?? 1);
