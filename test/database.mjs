/** A temporary database for each test, and a database as souvenir 0.7 wrote it. */

import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import { deflateRawSync } from 'node:zlib';

export const lib = await import('../test-dist/lib.js');
/** The temporary folder of the running test: Claude Code's configuration folder for it. */
export let dir;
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
export const LINES = [
  '', 'plain', 'é漢字 😀', JSON.stringify({ a: image, b: image }), `${image}\\n${image}`,
  'A'.repeat(1025), // not a multiple of 4: not base64
  `${'A'.repeat(1023)}B==`, // decodes, but encodes back differently
  'x-'.repeat(150_000), JSON.stringify({ again: image }),
];

/** Pseudo-random, the same at every run. */
export function component(i, k) {
  const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
  return x - Math.floor(x) - 0.5;
}

/** A database as souvenir 0.7 wrote it: an archived project and a partial session. */
export function oldDatabase() {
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

export const textOf = (key, from) => [...lib.archivedLines(key, from)].map((l) => l.text);
export const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
