import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';

const lib = await import('../test-dist/lib.js');
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'souvenir-test-'));
  process.env.CLAUDE_CONFIG_DIR = dir;
});
afterEach(() => {
  lib.closeDb();
  lib.closeDocsDb();
  rmSync(dir, { recursive: true, force: true });
});

const image = randomBytes(30_001).toString('base64'); // ends with padding
const LINES = [
  '', 'plain', 'é漢字 😀', JSON.stringify({ a: image, b: image }), `${image}\\n${image}`,
  'A'.repeat(1025), // not a multiple of 4: not base64
  `${'A'.repeat(1023)}B==`, // decodes, but encodes back differently
  'x-'.repeat(150_000), JSON.stringify({ again: image }),
];

/** Pseudo-random, the same at every run. */
function component(i, k) {
  const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
  return x - Math.floor(x) - 0.5;
}

/** A database as souvenir 0.7 wrote it: an archived project and a partial session. */
function oldDatabase() {
  mkdirSync(join(dir, 'ASymptOmatik', 'souvenir'), { recursive: true });
  const db = lib.openDatabase(join(dir, 'ASymptOmatik', 'souvenir', 'souvenir.db'), 'test');
  db.exec(lib.SCHEMA_5_TABLES);
  db.exec(lib.createChunkVectorsTable(8));
  const identity = { provider: 'ollama', model: 'm', dimensions: 8, documentPrefix: '', queryPrefix: '' };
  db.prepare("INSERT INTO metadata VALUES ('embedding_identity', ?)").run(JSON.stringify(identity));
  const lines = Array.from({ length: 1200 }, (_, i) => `${i} ${LINES[i % LINES.length]}`);
  db.exec('BEGIN');
  for (const p of ['p1', 'p2']) {
    db.prepare('INSERT INTO transcript_files (file_key, project_dir, session_id, line_count, updated_at) VALUES (?, ?, ?, ?, ?)').run(`${p}/s.jsonl`, p, 's', lines.length, 't');
    const add = db.prepare('INSERT INTO transcript_lines VALUES (?, ?, ?)');
    lines.forEach((l, i) => add.run(`${p}/s.jsonl`, i + 1, deflateRawSync(l)));
    db.prepare('INSERT INTO transcript_attachments VALUES (?, ?, ?, ?, ?, ?, ?)').run(`${p}/s/a.png`, p, 's', 3, 1.5, deflateRawSync('abc'), 't');
  }
  const chunk = db.prepare('INSERT INTO chunks (chunk_id, session_id, project_dir, role, content_text, timestamp, line_number, part) VALUES (?, ?, ?, ?, ?, ?, ?, 0)');
  const vector = db.prepare('INSERT INTO chunk_vectors (chunk_id, project_dir, session_id, role, has_user, has_assistant, timestamp, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (let i = 1; i <= 2200; i++) {
    const [session, project] = i % 2 ? ['s', 'p1'] : ['gone', 'p3'];
    const time = i % 5 ? new Date(1.7e12 + i * 1000).toISOString() : null;
    chunk.run(i, session, project, 'turn', `text ${i}`, time, i);
    vector.run(BigInt(i), project, session, 'turn', 1n, 0n, time ?? '', new Uint8Array(Float32Array.from({ length: 8 }, (_, k) => component(i, k)).buffer));
  }
  db.exec('COMMIT');
  db.close();
  return { lines, identity };
}

const textOf = (key, from) => [...lib.archivedLines(key, from)].map((l) => l.text);
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);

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

test('an old database is converted in place, readable at every step, nothing left behind', async () => {
  const { lines, identity } = oldDatabase();
  const db = lib.getDb();
  const query = Float32Array.from({ length: 8 }, (_, k) => component(77, k));
  const search = (options) => lib.searchSemantic(identity, query, { topK: 5, ...options }).map((r) => r.chunk_id);
  const check = () => {
    assert.deepEqual(textOf('p1/s.jsonl'), lines);
    assert.deepEqual(textOf('p2/s.jsonl', 734), lines.slice(733));
    assert.equal(lib.getAttachment('p1/s/a.png').content.toString(), 'abc');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chunk_rows').get().n, 2200);
    assert.equal(search()[0], 77);
    assert.ok(search({ projectDir: 'p3' }).every((id) => id % 2 === 0));
    assert.ok(search({ sessionId: 's' }).every((id) => id % 2 === 1));
    assert.ok(search({ dateTo: new Date(1.7e12 + 500_000).toISOString() }).every((id) => id <= 500 && id % 5));
    assert.throws(() => db.prepare('SELECT * FROM chunks'), /restart Claude Code/);
  };
  check();
  let runs = 0;
  // A deadline a few milliseconds away: each run converts one batch or so
  while (!(await lib.compactStorage(db, { deadline: Date.now() + 5 }))) {
    check();
    assert.ok(++runs < 200);
  }
  check();
  assert.ok(runs > 3);
  assert.equal(lib.compactProgress(db), null);
  assert.deepEqual(tables(db).filter((t) => /^(old_|transcript_|chunk)/.test(t)), []);
});

test('the excerpts of a partial session cannot be deleted, converted or not; clean deletes a project only', async () => {
  const { lines } = oldDatabase();
  const db = lib.getDb();
  assert.throws(() => db.exec('DELETE FROM old_chunks WHERE chunk_id = 2'), /never deleted/);
  await lib.compactStorage(db, { deadline: Date.now() + 60_000 });
  assert.throws(() => db.exec('DELETE FROM excerpts WHERE chunk_id = 2'), /never deleted/);
  lib.deleteProject('p1');
  assert.equal(lib.getArchivedFile('p1/s.jsonl'), null);
  assert.deepEqual(textOf('p2/s.jsonl'), lines); // the images both projects share are kept
  lib.deleteProject('p2');
  lib.deleteProject('p3');
  for (const t of ['archive_blobs', 'archive_blocks', 'archive_blob_refs', 'excerpts', 'index_sessions']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, t);
  }
});

test('Claude is told about the conversion while it goes on, never afterwards', async () => {
  const locked = 'database is locked';
  // A new database, then a converted one with plenty of free space: nothing to tell
  const quiet = () => {
    assert.equal(lib.conversionNote('souvenir_search'), null);
    assert.match(lib.busyAdvice(locked), /another Claude Code session/);
    assert.doesNotMatch(lib.busyAdvice(locked), /convert/);
  };
  lib.getDb();
  quiet();
  lib.closeDb();
  rmSync(join(dir, 'ASymptOmatik'), { recursive: true, force: true });

  oldDatabase();
  const db = lib.getDb();
  assert.match(lib.busyAdvice(locked), /converting its database/);
  assert.equal(lib.busyAdvice('fetch failed'), null);
  await lib.compactStorage(db, { deadline: Date.now() + 60_000 });
  db.exec("CREATE TABLE filler (x); INSERT INTO filler VALUES (zeroblob(80000000)); DROP TABLE filler");
  assert.ok(lib.compactProgress(db).freeBytes > 64 * 1024 * 1024);
  quiet();

  lib.closeDb();
  rmSync(join(dir, 'ASymptOmatik'), { recursive: true, force: true });
  oldDatabase();
  assert.equal(lib.conversionNote('souvenir_tree'), null);
  assert.match(lib.conversionNote('souvenir_read'), /Nothing is missing/);
  assert.equal(lib.conversionNote('souvenir_read'), null); // once per session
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
