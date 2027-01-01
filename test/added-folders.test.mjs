import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lib, startProject } from './project.mjs';

const HOOK = fileURLToPath(new URL('../test-dist/hook.js', import.meta.url));
const { dir, root, close } = await startProject();
after(close);

const write = (path, text = 'walrus') => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const docs = (params) => lib.handleSouvenirDocs(params, () => true);
const build = () => docs({ action: 'build' });
const found = async () => [...(await lib.handleSouvenirSearch({ query: 'walrus', source: 'project', max_results: 50 })).matchAll(/^File: (\S+)/gm)].map((m) => m[1]).sort();

beforeEach(() => {
  lib.closeDocsDb();
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
});

/** The background run a Claude Code hook starts, in its own process. */
async function runHook() {
  rmSync(join(dir, 'ASymptOmatik', 'souvenir', 'bg-index.last'), { force: true }); // runs are 30 s apart
  const hook = spawn(process.execPath, ['--no-warnings', HOOK], { stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  hook.stderr.on('data', (d) => { errors += d; });
  assert.equal(await new Promise((done) => hook.on('exit', done)), 0, errors);
}

test('new subfolders of an added folder are indexed by the background run, at any depth', async () => {
  write('docs/first.md');
  await docs({ action: 'add', path: 'docs' });
  await runHook();
  assert.deepEqual(await found(), ['docs/first.md']);
  write('docs/guides/new.md');
  await runHook();
  assert.deepEqual(await found(), ['docs/first.md', 'docs/guides/new.md']);
  write('docs/guides/api/v2/deep.ts', 'const walrus = 1;');
  await runHook();
  assert.deepEqual(await found(), ['docs/first.md', 'docs/guides/api/v2/deep.ts', 'docs/guides/new.md']);
});

test('what is left out of an added folder is said, with the reason', async () => {
  write('src/a.ts');
  write('src/dist/b.ts');
  write('src/pkg/dist/c.ts');
  write('src/.secret/d.md');
  write('src/.github/e.yml');
  write('src/logo.png');
  write('src/data.csv');
  write('src/package-lock.json', '{}');
  write('src/huge.json', 'x'.repeat(10 * 1024 * 1024 + 1));
  mkdirSync(join(dir, 'elsewhere'), { recursive: true });
  symlinkSync(join(dir, 'elsewhere'), join(root, 'src', 'link'), 'junction');
  const added = await docs({ action: 'add', path: 'src' });
  assert.match(added, /Files found: 2\n/);
  assert.match(added, /builds or tools \(2\): dist \(2\)/);
  assert.match(added, /hidden folders \(1\): \.secret/);
  assert.match(added, /links, not followed \(1\): link/);
  assert.match(added, /lock files \(1\): package-lock\.json/);
  assert.match(added, /not supported \(2\): (\.png, \.csv|\.csv, \.png)/);
  assert.match(added, /over 10 MB \(1\): huge\.json/);
  await build();
  assert.deepEqual(await found(), ['src/.github/e.yml', 'src/a.ts']);
  const status = await docs({ action: 'status' });
  assert.match(status, /dist \(2\)/);
  assert.doesNotMatch(status, /Pending/); // the file that is too large is not waiting
  const list = await docs({ action: 'list' });
  assert.match(list, /src\/dist, src\/pkg\/dist/);
  assert.match(list, /src\/huge\.json/);
  // Each says how to index it anyway, with a command that works as it is
  for (const text of [added, status, list]) {
    const [, folder] = text.match(/such a folder anyway.*path="([^"]+)"/);
    assert.match(folder, /^src\/(dist|\.secret|link|pkg\/dist)$/);
    assert.match(text, /such a file anyway.*path="src\/(logo\.png|data\.csv|package-lock\.json)" category="doc"/);
  }
});

test('a folder or file added by its own name is always indexed, and no longer said to be left out', async () => {
  write('src/a.ts');
  write('src/dist/b.ts');
  write('.notes/c.md');
  write('.notes/sub/d.md');
  write('addons/mine/e.gd');
  write('notes.walrus');
  await docs({ action: 'add', path: 'src' });
  for (const path of ['src/dist', '.notes', 'addons']) assert.match(await docs({ action: 'add', path }), /Files found: [12]\n/, path);
  await docs({ action: 'add', path: 'notes.walrus', category: 'doc' });
  await build();
  assert.deepEqual(await found(), ['.notes/c.md', '.notes/sub/d.md', 'addons/mine/e.gd', 'notes.walrus', 'src/a.ts', 'src/dist/b.ts']);
  assert.doesNotMatch(await docs({ action: 'list' }), /Left out/);
});

test('a forced folder under an added one is followed too; what is left out inside it stays out', async () => {
  write('docs/a.md');
  write('docs/build/b.md');
  write('docs/build/node_modules/c.md');
  write('docs/.private/d.md');
  for (const path of ['docs', 'docs/build', 'docs/.private']) await docs({ action: 'add', path });
  await runHook();
  assert.deepEqual(await found(), ['docs/.private/d.md', 'docs/a.md', 'docs/build/b.md']);
  write('docs/build/new/e.md');
  write('docs/.private/new/f.md');
  await runHook();
  assert.deepEqual(await found(), ['docs/.private/d.md', 'docs/.private/new/f.md', 'docs/a.md', 'docs/build/b.md', 'docs/build/new/e.md']);
  assert.match(await docs({ action: 'list' }), /Left out[\s\S]*docs\/build\/node_modules/);
});

test('a link, a lock file and a hidden settings file can be indexed; a file over 10 MB never', async () => {
  write('src/a.ts');
  write('src/.editorconfig', 'walrus = true');
  write('src/package-lock.json', '{"walrus": 1}');
  write('src/huge.json', 'walrus '.repeat(1.6 * 1024 * 1024));
  mkdirSync(join(dir, 'linked'), { recursive: true });
  writeFileSync(join(dir, 'linked', 'g.md'), 'walrus');
  symlinkSync(join(dir, 'linked'), join(root, 'src', 'link'), 'junction');
  for (const path of ['src', 'src/link', 'src/package-lock.json']) await docs({ action: 'add', path });
  assert.match(await docs({ action: 'add', path: 'src/huge.json' }), /over 10 MB/);
  await build();
  assert.deepEqual(await found(), ['src/.editorconfig', 'src/a.ts', 'src/link/g.md', 'src/package-lock.json']);
});

test('the project folder itself can be added: its files are counted', async () => {
  write('a.md');
  write('sub/b.md');
  assert.match(await docs({ action: 'add', path: '.' }), /Files found: 2\n/);
  await build();
  write('later/c.md');
  await build();
  assert.deepEqual(await found(), ['a.md', 'later/c.md', 'sub/b.md']);
});

test('a pattern still applies, and what it excludes is not said to be left out', async () => {
  write('src/a.ts');
  write('src/b.md');
  write('src/logo.png');
  const added = await docs({ action: 'add', path: 'src', pattern: '*.md' });
  assert.match(added, /Files found: 1\n/);
  assert.doesNotMatch(added, /Left out/);
});
