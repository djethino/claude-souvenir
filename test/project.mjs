/** A project in a temporary folder and a fake embedding server, for the tests that search. */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const lib = await import('../test-dist/lib.js');

/** One vector per text, from its letters: the same words give close vectors. */
function embed(text) {
  const v = new Array(26).fill(0.01);
  for (const c of text.toLowerCase()) if (c >= 'a' && c <= 'z') v[c.charCodeAt(0) - 97]++;
  return v;
}

/** The project root is read once per process: all the tests of a file share one project. */
export async function startProject() {
  const dir = mkdtempSync(join(tmpdir(), 'souvenir-test-'));
  const root = join(dir, 'work');
  mkdirSync(root);
  const embedding = { down: false };
  const server = createServer(async (req, res) => {
    if (embedding.down) return res.writeHead(400).end('embedding server down');
    let body = '';
    for await (const part of req) body += part;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'm:latest' }] }));
    res.end(JSON.stringify({ embeddings: [JSON.parse(body).input].flat().map(embed) }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  Object.assign(process.env, {
    CLAUDE_CONFIG_DIR: dir,
    CLAUDE_PROJECT_DIR: root,
    CLAUDE_PLUGIN_OPTION_DB_PATH: '',
    CLAUDE_PLUGIN_OPTION_EMBEDDING_PROVIDER: 'ollama',
    CLAUDE_PLUGIN_OPTION_EMBEDDING_MODEL: 'm',
    CLAUDE_PLUGIN_OPTION_EMBEDDING_DIMENSIONS: '',
    CLAUDE_PLUGIN_OPTION_EMBEDDING_URL: `http://127.0.0.1:${server.address().port}`,
  });
  return {
    dir, root, embedding,
    addConversation(cwd, sessionId, text) {
      const folder = join(dir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(folder, { recursive: true });
      const line = (type, uuid, content) => JSON.stringify({ type, uuid, sessionId, cwd, timestamp: '2026-12-01T10:00:00.000Z', message: { role: type, content } });
      writeFileSync(join(folder, `${sessionId}.jsonl`), `${line('user', 'u1', text)}\n${line('assistant', 'a1', [{ type: 'text', text: 'Noted.' }])}\n`);
    },
    async close() {
      await lib.disposeSingletonProvider();
      lib.closeDb();
      lib.closeDocsDb();
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
