import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lib, oldDatabase, textOf } from './database.mjs';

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
