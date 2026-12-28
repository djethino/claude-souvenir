import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lib, component, oldDatabase, textOf, tables } from './database.mjs';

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
