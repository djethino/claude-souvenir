import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { lib, startProject } from './project.mjs';

const { root, embedding, close } = await startProject();
after(close);

const MINUTE = 60_000;
const START = Date.parse('2026-12-01T08:00:00Z');
const path = (name) => join(root, name);
const write = (name, content) => { mkdirSync(dirname(path(name)), { recursive: true }); writeFileSync(path(name), content); };
const build = (options) => lib.buildDocsIndex(root, lib.getOrCreateProvider(lib.getConfig()), options);
const docs = (params) => lib.handleSouvenirDocs(params, () => true);
const rows = () => lib.getDocsDb(root).prepare('SELECT snapshot_id, content, created_at FROM doc_snapshots ORDER BY snapshot_id').all();
const ids = () => rows().map((r) => r.snapshot_id);
const restore = (name, id) => docs({ action: 'restore', path: name, snapshot_id: id });

beforeEach(async () => {
  embedding.down = false;
  lib.closeDocsDb();
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
  lib.getDocsDb(root).exec("INSERT INTO doc_sources (path, type, recursive, added_at) VALUES ('', 'directory', 1, 't')");
});

/** Save a version as the background run does, as if at this time; its content is the minute. */
async function saveAt(minute) {
  write('a.md', `minute ${minute}`);
  await build();
  lib.getDocsDb(root).prepare('UPDATE doc_snapshots SET created_at = ? WHERE snapshot_id = (SELECT MAX(snapshot_id) FROM doc_snapshots)').run(new Date(START + minute * MINUTE).toISOString());
}
const minutes = () => rows().map((r) => Number(r.content.slice(7)));

test('a burst of changes does not push out the version a file had before it', async () => {
  await saveAt(0);
  await saveAt(10); // the good one: saved right after another, then current for three days
  for (let i = 0; i < 40; i++) await saveAt(4320 + i / 2);
  const kept = minutes();
  assert.ok(kept.includes(10), `kept: ${kept}`);
  assert.ok(kept.length <= 10);
  assert.deepEqual(kept.slice(-5), [4337.5, 4338, 4338.5, 4339, 4339.5]);
});

test('hours of steady changes keep versions about an hour apart, never more than 10', async () => {
  for (let m = 0; m <= 600; m += 10) {
    await saveAt(m);
    assert.ok(rows().length <= 10);
  }
  const kept = minutes();
  assert.equal(kept.length, 10);
  assert.deepEqual(kept.slice(-5), [560, 570, 580, 590, 600]);
  const older = kept.slice(0, 5);
  for (let i = 1; i < 5; i++) assert.ok(older[i] - older[i - 1] >= 50 && older[i] - older[i - 1] <= 70, `older: ${older}`);
  assert.ok(older[0] <= 360, `older: ${older}`); // four hours of history, where the 10 latest would cover 90 minutes
});

test('the versions of a file that is not changed are kept, whatever the time', async () => {
  await saveAt(0);
  await saveAt(1);
  lib.getDocsDb(root).exec("UPDATE doc_snapshots SET created_at = '2020-01-01T00:00:00.000Z'");
  for (let d = 1; d <= 30; d++) lib.recordWorkDay(root, new Date(Date.now() + d * 1440 * MINUTE));
  await build();
  assert.equal(rows().length, 2);
});

const ENCODINGS = {
  'latin1.txt': Buffer.from('caf\xe9 \xe0 la cr\xe8me\r\n', 'latin1'),
  'utf16.txt': Buffer.from('\uFEFFcafé 漢字\r\n', 'utf16le'),
  'bom.txt': Buffer.from('\uFEFFcafé\r\n'),
  'plain.txt': Buffer.from('café 😀\n'),
  'nul.txt': Buffer.from('a\0b é'),
  'replacement.txt': Buffer.from('a real \uFFFD in UTF-8'),
  'empty.txt': Buffer.alloc(0),
};

test('restoring gives the same bytes back in any encoding, and can be undone', async () => {
  for (const [name, bytes] of Object.entries(ENCODINGS)) write(name, bytes);
  await build();
  for (const [name, bytes] of Object.entries(ENCODINGS)) {
    const id = lib.getFileVersions(root, name)[0].snapshot_id;
    const other = Buffer.concat([Buffer.from([0xe9, 0xff]), bytes]); // not UTF-8, never indexed
    write(name, other);
    assert.match(await restore(name, id), /^Restored/, name);
    assert.ok(readFileSync(path(name)).equals(bytes), name);
    const undo = lib.getFileVersions(root, name)[0].snapshot_id;
    assert.match(await restore(name, undo), /^Restored/, name);
    assert.ok(readFileSync(path(name)).equals(other), `${name}, undone`);
  }
});

test('a diff of a file not in UTF-8 says so, and sees a difference it cannot show', async () => {
  write('a.txt', Buffer.from('caf\xe9\nend\n', 'latin1'));
  await build();
  assert.match(await docs({ action: 'diff', path: 'a.txt' }), /^No differences/);
  write('a.txt', Buffer.from('caf\xe8\nend\n', 'latin1'));
  assert.match(await docs({ action: 'diff', path: 'a.txt' }), /not in UTF-8[\s\S]*differ, only by characters/);
  write('a.txt', Buffer.from('caf\xe9\nfin\n', 'latin1'));
  assert.match(await docs({ action: 'diff', path: 'a.txt' }), /not in UTF-8[\s\S]*-end[\s\S]*\+fin/);
});

test('a version souvenir 0.7 damaged is refused, the file untouched, and replaced by an exact one', async () => {
  const bytes = ENCODINGS['latin1.txt'];
  write('a.txt', bytes);
  await build();
  const text = bytes.toString('utf-8');
  const hash = createHash('sha256').update(text).digest('hex');
  lib.getDocsDb(root).prepare('UPDATE doc_snapshots SET content = ?, content_hash = ?').run(text, hash);
  const [damaged] = ids();
  write('a.txt', 'work in progress');
  const before = rows().length;
  assert.match(await restore('a.txt', damaged), /not restored, nothing was changed/);
  assert.equal(readFileSync(path('a.txt'), 'utf-8'), 'work in progress');
  assert.equal(rows().length, before);
  assert.match(await docs({ action: 'history', path: 'a.txt' }), /cannot be restored/);

  // Unchanged since 0.7 indexed it: the next run takes an exact version
  write('a.txt', bytes);
  await build();
  lib.getDocsDb(root).exec(`DELETE FROM doc_snapshots WHERE snapshot_id <> ${damaged}`);
  await build();
  assert.equal(rows().length, 2);
  rmSync(path('a.txt'));
  assert.match(await restore('a.txt', ids()[1]), /^Restored/);
  assert.ok(readFileSync(path('a.txt')).equals(bytes));

  // Deleted with nothing but the damaged version: its passages are given
  lib.getDocsDb(root).exec(`DELETE FROM doc_snapshots WHERE snapshot_id <> ${damaged}`);
  rmSync(path('a.txt'));
  assert.match(await docs({ action: 'history', path: 'a.txt' }), /no version left to restore[\s\S]*la cr/);
  assert.match(await lib.handleSouvenirSearch({ query: 'caf', source: 'project' }), /No version left to restore/);
});

test('a file is restored with its deleted folder', async () => {
  write('sub/deep/a.md', 'deep');
  await build();
  rmSync(path('sub'), { recursive: true });
  assert.match(await restore('sub/deep/a.md', ids()[0]), /^Restored/);
  assert.equal(readFileSync(path('sub/deep/a.md'), 'utf-8'), 'deep');
});

test('nothing is overwritten when the current file cannot be saved first', async () => {
  write('a.md', 'good');
  await build();
  write('a.md', 'not saved yet');
  lib.getDocsDb(root).exec("CREATE TRIGGER full BEFORE INSERT ON doc_snapshots BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.match(await restore('a.md', ids()[0]), /not restored.*disk full/);
  assert.equal(readFileSync(path('a.md'), 'utf-8'), 'not saved yet');
});

test('a rebuild that fails part way loses no version', async () => {
  write('a.md', 'alpha');
  write('b.md', 'beta');
  await build();
  await lib.buildDocsIndex(root, {
    isReady: () => true, identity: lib.getOrCreateProvider(lib.getConfig()).identity,
    embed: async () => { throw new Error('server stopped'); },
  }, { rebuild: true });
  assert.equal(lib.getDocsDb(root).prepare('SELECT COUNT(*) AS n FROM doc_chunks').get().n, 0);
  assert.deepEqual(rows().map((r) => r.content), ['alpha', 'beta']);
});
