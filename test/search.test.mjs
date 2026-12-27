import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const lib = await import('../test-dist/lib.js');
const SESSION = '11111111-1111-4111-8111-111111111111';
const CONVERSATIONS = /^=== Conversations \(.+\) ===$/m;
const FILES = /^=== Indexed files \(current project only: /m;
let dir, root, server, embeddingDown;

/** One vector per text, from its letters: the same words give close vectors. */
function embed(text) {
  const v = new Array(26).fill(0.01);
  for (const c of text.toLowerCase()) if (c >= 'a' && c <= 'z') v[c.charCodeAt(0) - 97]++;
  return v;
}

// The project root is read once per process: all the tests share one project
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'souvenir-test-'));
  root = join(dir, 'work');
  mkdirSync(root);
  server = createServer(async (req, res) => {
    if (embeddingDown) return res.writeHead(400).end('embedding server down');
    let body = '';
    for await (const part of req) body += part;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'm:latest' }] }));
    res.end(JSON.stringify({ embeddings: [JSON.parse(body).input].flat().map(embed) }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.CLAUDE_PROJECT_DIR = root;
  process.env.CLAUDE_PLUGIN_OPTION_DB_PATH = '';
  process.env.CLAUDE_PLUGIN_OPTION_EMBEDDING_PROVIDER = 'ollama';
  process.env.CLAUDE_PLUGIN_OPTION_EMBEDDING_MODEL = 'm';
  process.env.CLAUDE_PLUGIN_OPTION_EMBEDDING_DIMENSIONS = '';
  process.env.CLAUDE_PLUGIN_OPTION_EMBEDDING_URL = `http://127.0.0.1:${server.address().port}`;
  addConversation(root, SESSION, 'the walrus sings');
});
beforeEach(() => { embeddingDown = false; });
after(async () => {
  await lib.disposeSingletonProvider();
  lib.closeDb();
  lib.closeDocsDb();
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function addConversation(cwd, sessionId, text) {
  const folder = join(dir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(folder, { recursive: true });
  const line = (type, uuid, content) => JSON.stringify({ type, uuid, sessionId, cwd, timestamp: '2026-12-01T10:00:00.000Z', message: { role: type, content } });
  writeFileSync(join(folder, `${sessionId}.jsonl`), `${line('user', 'u1', text)}\n${line('assistant', 'a1', [{ type: 'text', text: 'Noted.' }])}\n`);
}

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

  embeddingDown = true;
  const [textOnly, failed] = halves(await all());
  assert.match(textOnly, /semantic search unavailable[\s\S]*walrus sings/);
  assert.match(failed, /Error: .*embedding server down/);
});

test('an unreadable index of files does not prevent the start; both halves failing is an error', async () => {
  lib.closeDocsDb();
  writeFileSync(join(root, '.claude', 'ASymptOmatik', 'souvenir', 'docs.db'), 'not a database, only text '.repeat(500));
  assert.match(lib.buildInstructions(), /^souvenir searches/);
  assert.doesNotMatch(lib.buildInstructions(), /This project has/);
  embeddingDown = false;
  const [conversations, files] = halves(await all());
  assert.match(conversations, /walrus sings/);
  assert.match(files, /Error: .*not a database/);

  lib.closeDb();
  const db = join(dir, 'ASymptOmatik', 'souvenir', 'souvenir.db');
  for (const end of ['-wal', '-shm']) rmSync(db + end, { force: true });
  writeFileSync(db, 'not a database, only text '.repeat(500));
  await assert.rejects(all(), /not a database/);
});
