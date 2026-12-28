import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { lib, startProject } from './project.mjs';

const { dir, root, close } = await startProject();
after(close);

const DAY = 24 * 3600 * 1000;
const work = (...days) => days.forEach((d) => lib.recordWorkDay(root, new Date(Date.now() + d * DAY)));
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const write = (path, text) => writeFileSync(join(root, path), text);
const remove = (path) => rmSync(join(root, path), { recursive: true });
const build = async () => {
  const result = await lib.buildDocsIndex(root, lib.getOrCreateProvider(lib.getConfig()));
  assert.deepEqual(result.errors, []);
  return result;
};
const search = (params) => lib.handleSouvenirSearch({ query: 'walrus', source: 'project', ...params });
const docs = (params) => lib.handleSouvenirDocs(params, () => true);
const files = (answer) => [...answer.matchAll(/^File: (\S+)/gm)].map((m) => m[1]);
const count = (sql) => lib.getDocsDb(root).prepare(sql).get().n;

// Each test starts with an empty index and an empty project folder, added whole
beforeEach(() => {
  lib.closeDocsDb();
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
  addSource('', 'directory');
});
function addSource(path, type) {
  lib.getDocsDb(root).prepare("INSERT INTO doc_sources (path, type, recursive, added_at) VALUES (?, ?, 1, 't')").run(path, type);
}

test('a deleted file is marked at once and ranked lower, without waiting for the index', async () => {
  write('old.md', 'walrus '.repeat(8));
  write('new.md', `${'walrus '.repeat(8)}tusk tusk`);
  write('far.md', 'zzzz qqqq');
  await build();
  assert.deepEqual(files(await search()), ['old.md', 'new.md', 'far.md']);
  remove('old.md');
  const answer = await search();
  assert.deepEqual(files(answer), ['new.md', 'old.md', 'far.md']); // still far above what does not answer
  assert.match(answer, /old\.md \[doc\] \[DELETED: no longer on disk\]\n.*\n {2}Can be restored: .*path="old\.md"/);
  assert.match(answer, /after 10 days of work/);
  assert.match(lib.buildInstructions(), /has 2 indexed file/);
  assert.match(await docs({ action: 'status' }), /Files indexed: 2\n {2}Deleted files: 1 more/);

  write('old.md', 'walrus '.repeat(8));
  assert.doesNotMatch(await search(), /DELETED/);
});

test('pages of a search with many deleted files neither repeat nor miss a passage', async () => {
  for (let i = 0; i < 40; i++) write(`f${i}.md`, `walrus ${'tusk '.repeat(i)}`);
  await build();
  for (let i = 0; i < 40; i += 2) remove(`f${i}.md`);
  const pages = [];
  for (let offset = 0; offset < 40; offset += 7) pages.push(...files(await search({ max_results: 7, offset })));
  assert.equal(new Set(pages).size, 40);
  assert.deepEqual(pages, files(await search({ max_results: 50 })));
});

test('a deleted file leaves the index after 10 full days of work, not after 10 calendar days', async () => {
  write('gone.md', 'walrus gone');
  write('kept.md', 'walrus kept');
  work(0);
  await build();
  remove('gone.md');
  assert.equal((await build()).deletedFiles, 1);

  work(60); // back from two months away
  await build();
  assert.deepEqual(files(await search()), ['kept.md', 'gone.md']);
  work(...range(61, 69));
  work(69, 69); // several sessions a day are one day
  assert.equal((await build()).removedFiles, 0);
  work(70);
  assert.equal((await build()).removedFiles, 1);
  assert.deepEqual(files(await search()), ['kept.md']);
  for (const table of ['doc_chunks', 'doc_vectors', 'doc_index_state']) assert.equal(count(`SELECT COUNT(*) AS n FROM ${table}`), 1, table);
  assert.equal(count('SELECT COUNT(*) AS n FROM doc_deleted_files'), 0);
});

test('a file that came back starts a new delay if it is deleted again', async () => {
  write('a.md', 'walrus');
  await build();
  remove('a.md');
  await build();
  work(...range(1, 9));
  write('a.md', 'walrus');
  assert.equal((await build()).deletedFiles, 0);
  assert.equal(count('SELECT COUNT(*) AS n FROM doc_deleted_files'), 0);
});

test('files of a drive or folder that is not available are kept', async () => {
  const drive = join(dir, 'drive');
  mkdirSync(join(drive, 'sub'), { recursive: true });
  writeFileSync(join(drive, 'sub', 'linked.md'), 'walrus');
  mkdirSync(join(root, 'mount'));
  write('mount/mounted.md', 'walrus');
  addSource('mount', 'directory');
  symlinkSync(drive, join(root, 'link'), 'junction');
  addSource('link', 'directory');
  await build();
  const state = () => ['link/sub/linked.md', 'mount/mounted.md'].map(lib.fileStateLookup(root));
  assert.deepEqual(state(), ['present', 'present']);

  renameSync(drive, `${drive}-unplugged`);
  remove('mount/mounted.md'); // an empty folder, as an unmounted drive leaves
  assert.deepEqual(state(), ['unreachable', 'unreachable']);
  // The link is recognized without the folder added to the index, too
  lib.getDocsDb(root).exec("DELETE FROM doc_sources WHERE path = 'link'");
  assert.equal(state()[0], 'unreachable');
  assert.match(await search(), /linked\.md \[doc\] \[NOT FOUND/);
  await build();
  work(...range(1, 20));
  assert.deepEqual((({ deletedFiles, removedFiles }) => ({ deletedFiles, removedFiles }))(await build()), { deletedFiles: 0, removedFiles: 0 });
  assert.equal(files(await search()).length, 2);

  // The folder is taken out of the index: its missing file is a deleted one
  lib.getDocsDb(root).exec("DELETE FROM doc_sources WHERE path = 'mount'");
  assert.equal(state()[1], 'deleted');
  rmSync(`${drive}-unplugged`, { recursive: true });
});

/** Versions of a file, newest first; as if they had been saved `days` ago. */
const versions = () => lib.getDocsDb(root).prepare('SELECT content FROM doc_snapshots ORDER BY snapshot_id DESC').all().map((r) => r.content);
const age = (days) => lib.getDocsDb(root).prepare('UPDATE doc_snapshots SET created_at = ?').run(new Date(Date.now() - days * DAY).toISOString());

test('the last version is always kept; a replaced one, however old, for 3 full days of work', async () => {
  write('a.md', 'good');
  await build();
  age(90);
  work(...range(-20, 0));
  await build();
  assert.deepEqual(versions(), ['good']);
  write('a.md', 'damaged');
  await build(); // the good version is 90 days old, but was the current one until now
  assert.deepEqual(versions(), ['damaged', 'good']);
  work(1, 2, 3);
  await build();
  assert.deepEqual(versions(), ['damaged', 'good']);
  work(4);
  await build();
  assert.deepEqual(versions(), ['damaged']);
});

test('a tracked file without a version gets one, unchanged; a deleted one keeps its last until it leaves the index', async () => {
  write('a.md', 'walrus');
  await build();
  lib.getDocsDb(root).exec('DELETE FROM doc_snapshots');
  assert.equal((await build()).filesProcessed, 0);
  assert.deepEqual(versions(), ['walrus']);
  await build();
  assert.equal(versions().length, 1);
  remove('a.md');
  await build();
  work(...range(1, 10));
  await build();
  assert.deepEqual(versions(), ['walrus']);
  const id = count('SELECT snapshot_id AS n FROM doc_snapshots');
  assert.match(await docs({ action: 'restore', path: 'a.md', snapshot_id: id }), /Restored/);
  remove('a.md');
  work(11);
  assert.equal((await build()).removedFiles, 1);
  assert.deepEqual(versions(), []);
});

test('a deleted file without any version gives its passages', async () => {
  write('a.md', '# Walrus\n\nFirst version.\n');
  await build();
  lib.getDocsDb(root).exec('DELETE FROM doc_snapshots');
  remove('a.md');
  await build();
  assert.match(await docs({ action: 'history', path: 'a.md' }), /no version left[\s\S]*First version\./);
  assert.match(await search(), /No version left to restore/);
});
