import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { lib, dir, oldDatabase } from './database.mjs';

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
