import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { lib, dir, LINES, component, textOf, tables } from './database.mjs';

test('lines are read back byte for byte, images stored once', async () => {
  const project = join(dir, 'projects', 'p');
  mkdirSync(project, { recursive: true });
  const file = join(project, '11111111-1111-4111-8111-111111111111.jsonl');
  writeFileSync(file, '');
  const key = 'p/11111111-1111-4111-8111-111111111111.jsonl';
  // Copied a few lines at a time, as during a session: small blocks are joined
  for (let i = 0; i < 100; i++) {
    appendFileSync(file, `${LINES[i % LINES.length]}\n`);
    if (i % 2) assert.deepEqual((await lib.archiveProjects(['p'])).errors, []);
  }
  const expected = readFileSync(file, 'utf8').split('\n').slice(0, -1);
  assert.deepEqual(textOf(key), expected);
  assert.deepEqual(textOf(key, 57), expected.slice(56));
  const db = lib.getDb();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM archive_blobs').get().n, 1);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM archive_blocks').get().n < 40);
});

test('the vectors of project files are converted once, snapshots and search kept', () => {
  const folder = join(dir, '.claude', 'ASymptOmatik', 'souvenir');
  mkdirSync(folder, { recursive: true });
  const old = lib.openDatabase(join(folder, 'docs.db'), 'test');
  old.exec(lib.DOCS_CREATE_TABLES);
  old.exec('CREATE VIRTUAL TABLE doc_chunk_vectors USING vec0 (chunk_id INTEGER PRIMARY KEY, category TEXT, file_path TEXT, embedding float[8] distance_metric=cosine)');
  const identity = { provider: 'ollama', model: 'm', dimensions: 8, documentPrefix: '', queryPrefix: '' };
  old.prepare("INSERT INTO metadata VALUES ('embedding_identity', ?)").run(JSON.stringify(identity));
  old.exec("INSERT INTO doc_snapshots (file_path, content, content_hash, file_size) VALUES ('a.md', 'before', 'h', 6)");
  const vector = (i) => Float32Array.from({ length: 8 }, (_, k) => component(i, k));
  const row = (i) => ({ file_path: `f${i % 9}.md`, category: i % 2 ? 'doc' : 'code', content_text: `text ${i}`, start_line: i, end_line: i, part: 0, section_path: null, file_modified: 't' });
  for (let i = 1; i <= 1500; i++) {
    const c = row(i);
    old.prepare('INSERT INTO doc_chunks (chunk_id, file_path, category, content_text, start_line, end_line, part, file_modified) VALUES (?, ?, ?, ?, ?, ?, 0, ?)').run(i, c.file_path, c.category, c.content_text, i, i, 't');
    old.prepare('INSERT INTO doc_chunk_vectors VALUES (?, ?, ?, ?)').run(BigInt(i), c.category, c.file_path, new Uint8Array(vector(i).buffer));
  }
  old.close();

  const pages = () => lib.getDocsDb(dir).prepare('PRAGMA page_count').get().page_count;
  const before = readFileSync(join(folder, 'docs.db')).length / 4096;
  assert.ok(pages() < before);
  assert.equal(lib.getDocsDb(dir).prepare('PRAGMA freelist_count').get().freelist_count, 0);
  // Stopped before the space was given back: the next opening does it
  lib.getDocsDb(dir).exec("UPDATE metadata SET value = '4' WHERE key = 'schema_version'; CREATE TABLE filler (x); INSERT INTO filler VALUES (zeroblob(9000000)); DROP TABLE filler");
  lib.closeDocsDb();
  assert.ok(pages() < before);
  lib.closeDocsDb();

  const nearest = (i, options) => lib.searchDocsSemantic(dir, identity, vector(i), { topK: 5, ...options }).map((r) => r.chunk_id);
  for (let open = 0; open < 2; open++) {
    const db = lib.getDocsDb(dir);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM doc_vectors').get().n, 1500);
    assert.ok(!tables(db).some((t) => t.startsWith('doc_chunk_vectors')));
    assert.throws(() => db.prepare('SELECT * FROM doc_chunk_vectors'), /restart Claude Code/);
    assert.equal(db.prepare('SELECT content FROM doc_snapshots').get().content, 'before');
    for (const i of [1, 77, 1500]) assert.equal(nearest(i)[0], i);
    assert.ok(nearest(77, { category: 'code' }).every((id) => id % 2 === 0));
    lib.closeDocsDb();
  }
  assert.equal(lib.insertDocChunks(dir, [row(2000)], [vector(2000)]), 1);
  assert.equal(lib.searchDocsSemantic(dir, identity, vector(2000), { topK: 1 })[0].content_text, 'text 2000');
});

test('a full disk is reported as such', () => {
  const db = lib.getDb();
  const pages = db.prepare('PRAGMA page_count').get().page_count;
  db.exec(`PRAGMA max_page_count = ${pages}`);
  assert.throws(() => lib.inTransaction(db, () => {
    for (let i = 0; i < 100; i++) db.prepare('INSERT INTO metadata VALUES (?, ?)').run(`k${i}`, 'x'.repeat(5000));
  }), /full/);
});
