import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { lib, startProject } from './project.mjs';

const MAIN = '11111111-1111-4111-8111-111111111111';
const OTHER = '33333333-3333-4333-8333-333333333333';
const AGENT = 'agent-a1b2c3';
const { dir, root, addConversation, close } = await startProject();
after(close);

before(async () => {
  addConversation(root, MAIN, 'the walrus sings');
  addConversation(root, OTHER, 'the walrus sleeps');
  const folder = join(dir, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'), MAIN, 'subagents');
  mkdirSync(folder, { recursive: true });
  // Many close passages: filtering after the search would leave the page short
  const line = (i) => JSON.stringify({ type: 'user', uuid: `s${i}`, isSidechain: true, agentId: 'a1b2c3', sessionId: MAIN, cwd: root, timestamp: `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z`, message: { role: 'user', content: `walrus hidden ${i}` } });
  writeFileSync(join(folder, `${AGENT}.jsonl`), Array.from({ length: 40 }, (_, i) => line(i)).join('\n') + '\n');
  await lib.handleSouvenirIndex({ action: 'build' });
  assert.match(await search({ mode: 'semantic', include_subagents: true }), /hidden/); // indexed
});

const search = (params) => lib.handleSouvenirSearch({ query: 'walrus', source: 'transcripts', ...params });

for (const mode of ['semantic', 'hybrid', 'text']) {
  test(`${mode} search leaves subagents out unless asked`, async () => {
    for (const project of [undefined, 'all']) {
      const answer = await search({ mode, project, max_results: 2 });
      assert.match(answer, /walrus sings/);
      assert.match(answer, /walrus sleeps/);
      assert.doesNotMatch(answer, /hidden/);
    }
    assert.match(await search({ mode, include_subagents: true, max_results: 50 }), /hidden/);
  });

  test(`${mode} search of one session: its subagents only if asked, a subagent named always`, async () => {
    const own = await search({ mode, session_id: MAIN });
    assert.match(own, /walrus sings/);
    assert.doesNotMatch(own, /hidden|sleeps/);
    const both = await search({ mode, session_id: MAIN, include_subagents: true, max_results: 50 });
    assert.match(both, /walrus sings/);
    assert.match(both, /hidden/);
    assert.doesNotMatch(both, /sleeps/);
    const named = await search({ mode, session_id: AGENT, max_results: 50 });
    assert.match(named, /hidden/);
    assert.doesNotMatch(named, /sings|sleeps/);
  });
}
