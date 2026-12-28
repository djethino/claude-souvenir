import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { lib, startProject } from './project.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const CONVERSATIONS = /^=== Conversations \(.+\) ===$/m;
const FILES = /^=== Indexed files \(current project only: /m;
const { dir, root, embedding, addConversation, close } = await startProject();

before(() => addConversation(root, SESSION, 'the walrus sings'));
beforeEach(() => { embedding.down = false; });
after(close);

const all = (params) => lib.handleSouvenirSearch({ query: 'walrus', source: 'all', ...params });
const halves = (answer) => {
  assert.match(answer, CONVERSATIONS);
  assert.match(answer, FILES);
  return answer.split(/\n\n(?==== Indexed files)/);
};

test('a project without indexed files: nothing at startup, source="all" still finds conversations', async () => {
  assert.doesNotMatch(lib.buildInstructions(), /This project has/);
  const [conversations, files] = halves(await all());
  assert.match(conversations, /=== Conversations \(current project\) ===[\s\S]*walrus sings/);
  assert.match(files, /No docs database found/);
  lib.getDocsDb(root); // a database with no file in it
  assert.doesNotMatch(lib.buildInstructions(), /This project has/);
});

test('a project with indexed files: told at startup, source="all" searches both', async () => {
  const add = lib.getDocsDb(root).prepare("INSERT INTO doc_sources (path, type, recursive, added_at) VALUES (?, 'file', 1, 't')");
  for (let i = 1; i <= 3; i++) {
    writeFileSync(join(root, `guide${i}.md`), `# Walrus ${i}\n\nFeeding the walrus, part ${i}.\n`);
    add.run(`guide${i}.md`);
  }
  writeFileSync(join(root, 'zoo.ts'), 'export function walrus() { return "code"; }\n');
  add.run('zoo.ts');
  const built = await lib.buildDocsIndex(root, lib.getOrCreateProvider(lib.getConfig()));
  assert.deepEqual(built.errors, []);

  const instructions = lib.buildInstructions();
  assert.match(instructions, /This project has 4 indexed file\(s\) \(doc, code\): souvenir_search source "all"/);
  assert.ok(instructions.length <= lib.MAX_INSTRUCTIONS, `${instructions.length} characters`);

  const [conversations, files] = halves(await all());
  assert.match(conversations, /walrus sings/);
  assert.doesNotMatch(conversations, /File: /);
  assert.match(files, /File: guide1\.md \[doc\]/);
  assert.match(files, /File: zoo\.ts \[code\]/);
  assert.doesNotMatch(files, /walrus sings|hint/i);

  // Each list has its own pages, with the same offset
  assert.match(halves(await all({ max_results: 1 }))[1], /showing 1-1[\s\S]*Next page: offset=1/);
  const [page2, files2] = halves(await all({ max_results: 1, offset: 1 }));
  assert.match(page2, /after offset 1/);
  assert.match(files2, /showing 2-2/);

  // The other sources are unchanged
  assert.doesNotMatch(await lib.handleSouvenirSearch({ query: 'walrus' }), /===|File: /);
  assert.doesNotMatch(await lib.handleSouvenirSearch({ query: 'walrus', source: 'project' }), /===|walrus sings/);
});

test('project="all" widens the conversations, never the files', async () => {
  addConversation(join(dir, 'other'), '22222222-2222-4222-8222-222222222222', 'the walrus sleeps elsewhere');
  const answer = await all({ project: 'all', mode: 'hybrid' });
  assert.match(answer, /=== Conversations \(all projects\) ===[\s\S]*sleeps elsewhere[\s\S]*=== Indexed files \(current project only/);
  assert.match(await all({ role: 'user' }), /role and date filters do not apply to files/);
  assert.doesNotMatch(await all({ role: 'both' }), /do not apply/);
});

test('one half that cannot be searched says why, the other is shown', async () => {
  const [conversations, files] = halves(await all({ mode: 'text' }));
  assert.match(conversations, /walrus sings/);
  assert.match(files, /not yet supported/);

  const [bad, stillThere] = halves(await all({ project: 'no-such-project' }));
  assert.doesNotMatch(bad, /walrus sings/);
  assert.match(stillThere, /File: guide1\.md/);

  embedding.down = true;
  const [textOnly, failed] = halves(await all());
  assert.match(textOnly, /semantic search unavailable[\s\S]*walrus sings/);
  assert.match(failed, /Error: .*embedding server down/);
});

test('an unreadable index of files does not prevent the start; both halves failing is an error', async () => {
  lib.closeDocsDb();
  writeFileSync(join(root, '.claude', 'ASymptOmatik', 'souvenir', 'docs.db'), 'not a database, only text '.repeat(500));
  assert.match(lib.buildInstructions(), /^souvenir searches/);
  assert.doesNotMatch(lib.buildInstructions(), /This project has/);
  embedding.down = false;
  const [conversations, files] = halves(await all());
  assert.match(conversations, /walrus sings/);
  assert.match(files, /Error: .*not a database/);

  lib.closeDb();
  const db = join(dir, 'ASymptOmatik', 'souvenir', 'souvenir.db');
  for (const end of ['-wal', '-shm']) rmSync(db + end, { force: true });
  writeFileSync(db, 'not a database, only text '.repeat(500));
  await assert.rejects(all(), /not a database/);
});
