/**
 * Background archiving and indexation entry point for souvenir hooks: archives every project's
 * transcripts (see archive/archiver.ts), then indexes the current project, then re-indexes a few
 * transcripts whose chunks were made before 0.6.0 (see upgradeOldChunks), then converts a database
 * made before 0.8.0 to the compact storage (see db/compact.ts).
 * Called async by Stop, PostToolUse, UserPromptSubmit, PreCompact hooks.
 *
 * Each hook is a new process, so coordination is file-based:
 * - bg-index.lock holds the PID of the run in progress: one indexation at a time across all
 *   sessions; a lock whose process no longer exists is stale and taken over.
 * - bg-index.last holds when the last run finished: runs are at least 30s apart.
 *
 * With Ollama provider: initialization is a simple HTTP check (~2ms).
 * The embedding model stays loaded in Ollama, shared across all processes.
 * - Async hook → never blocks Claude
 * - Incremental → only indexes new content
 */

import { readFileSync, writeFileSync, writeSync, mkdirSync, unlinkSync, openSync, closeSync } from 'fs';
import { join } from 'path';
import { constants, setPriority } from 'os';
import { getSouvenirDir } from './utils/paths.js';
import { getConfig } from './config.js';
import { createEmbeddingProvider } from './tools/helpers.js';
import { buildIndex, upgradeOldChunks } from './db/indexer.js';
import { buildDocsIndex } from './docs/indexer.js';
import { docsDbExists, getDocSources } from './docs/store.js';
import { recordWorkDay } from './docs/missing.js';
import { getDb, getTranscriptsWithOldChunks } from './db/store.js';
import { compactStorage } from './db/compact.js';
import { CHUNK_TEXT_FORMAT } from './embedding/chunker.js';
import { archiveProjects } from './archive/archiver.js';
import { listProjectDirsOnDisk } from './transcript/discovery.js';

const SOUVENIR_DIR = getSouvenirDir();
const LOCK_FILE = join(SOUVENIR_DIR, 'bg-index.lock');
const LAST_RUN_FILE = join(SOUVENIR_DIR, 'bg-index.last');
const MIN_INTERVAL_MS = 30_000; // 30s debounce
/** Time a run spends re-indexing chunks made before 0.6.0 (checked between transcripts): the next run goes on. */
const UPGRADE_BUDGET_MS = 5 * 60_000;
/** Time a run spends converting a database made before 0.8.0 (checked between batches): the next run goes on. */
const COMPACT_BUDGET_MS = 5 * 60_000;

mkdirSync(SOUVENIR_DIR, { recursive: true });

// ── Debounce: skip if the last run finished less than 30s ago ───────────────
try {
  const lastRun = parseInt(readFileSync(LAST_RUN_FILE, 'utf-8'), 10);
  if (!isNaN(lastRun) && Date.now() - lastRun < MIN_INTERVAL_MS) {
    process.exit(0);
  }
} catch {
  // No previous run recorded
}

/** Whether a process with this PID is running. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Create the lock atomically (O_EXCL); take over a stale lock once. Returns false if another run holds it. */
function acquireLock(): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(LOCK_FILE, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const holder = parseInt(readFileSync(LOCK_FILE, 'utf-8'), 10);
      if (!isNaN(holder) && isRunning(holder)) return false;
      // Stale lock (its process exited without cleaning up): remove it and retry
      try { unlinkSync(LOCK_FILE); } catch { /* another process took it over first */ }
    }
  }
  return false;
}

if (!acquireLock()) {
  process.exit(0);
}

// ── Run indexation ──────────────────────────────────────────────────────────
// The project comes from CLAUDE_PROJECT_DIR (see getConfig), not from the hook input's `cwd`,
// which follows Claude's `cd` and would miss the project (and its docs index) in a subfolder.
async function run(): Promise<void> {
  // 0. Archive every project's transcripts first: needs no embedding server, so the archive
  //    stays complete when it is down (and a project not opened for a month keeps its sessions)
  const archive = await archiveProjects(listProjectDirsOnDisk());
  for (const err of archive.errors) {
    process.stderr.write(`[souvenir] Archive error: ${err}\n`);
  }
  if (archive.errors.length > 0) process.exitCode = 1;

  try {
    await index();
  } finally {
    // Needs no embedding server: done even when the index could not be updated
    await compact();
  }
}

/** Convert a database made before 0.8.0, a few minutes per run, without slowing the machine down. */
async function compact(): Promise<void> {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  try {
    await compactStorage(getDb(), { deadline: Date.now() + COMPACT_BUDGET_MS });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not go on compacting the database (${reason}). Nothing is lost, the next run tries again${/full/i.test(reason) ? ': free some disk space' : ''}`);
  }
}

async function index(): Promise<void> {
  const config = getConfig();
  const projectRoot = config.cwd;
  const hasDocs = docsDbExists(projectRoot) && getDocSources(projectRoot).length > 0;
  if (hasDocs) recordWorkDay(projectRoot);
  const hasOutdated = getTranscriptsWithOldChunks(CHUNK_TEXT_FORMAT).length > 0;
  // Nothing to embed: the embedding server is not needed (nor reported when it is down)
  if (!config.currentProject && !hasDocs && !hasOutdated) return;

  const provider = createEmbeddingProvider(config);
  try {
    await provider.initialize();

    // 1. Index transcripts (global DB), when the project has a Claude Code history
    if (config.currentProject) {
      const result = await buildIndex(provider, [config.currentProject], { rebuild: false });
      if (result.totalEmbedded > 0) {
        process.stderr.write(`[souvenir] Background index: ${result.totalEmbedded} new transcript chunks\n`);
      }
    }

    // 2. Index docs (local DB) if sources are configured
    if (hasDocs) {
      const docsResult = await buildDocsIndex(projectRoot, provider, { rebuild: false });
      if (docsResult.totalEmbedded > 0) {
        process.stderr.write(`[souvenir] Background index: ${docsResult.totalEmbedded} new doc chunks\n`);
      }
    }

    // 3. Outdated chunks (made before 0.6.0, cut at 2,000 characters): cut them again from the
    //    archive, a few minutes per run, without the user doing anything; searches stay complete
    if (hasOutdated) {
      const upgrade = await upgradeOldChunks(provider, { deadline: Date.now() + UPGRADE_BUDGET_MS });
      for (const err of upgrade.errors) {
        process.stderr.write(`[souvenir] Re-index error: ${err}\n`);
      }
      if (upgrade.errors.length > 0) process.exitCode = 1;
    }
  } finally {
    await provider.dispose();
  }
}

run().catch((err) => {
  process.stderr.write(`[souvenir] Background index error: ${err?.message || err}\n`);
  process.exitCode = 1;
}).finally(() => {
  // Record the end of this run for the debounce, then let the next run take the lock
  writeFileSync(LAST_RUN_FILE, String(Date.now()));
  try { unlinkSync(LOCK_FILE); } catch { /* ignore */ }
});
