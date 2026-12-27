import { existsSync, statSync } from 'fs';
import { getConfig } from '../config.js';
import { resolveProjectDir, getDbPath } from '../utils/paths.js';
import { getSessions, listProjectDirs } from '../archive/catalog.js';
import { getArchiveStats } from '../archive/store.js';
import { archiveBacklog, archiveInProgress } from '../archive/archiver.js';
import { listProjectDirsOnDisk } from '../transcript/discovery.js';
import { buildIndex } from '../db/indexer.js';
import { getDb, getIndexStatus, getIndexIdentity, fullVacuum, countOldChunks, getIndexProgress, isProjectIndexed } from '../db/store.js';
import { compactProgress } from '../db/compact.js';
import { docsDbExists, getDocsIndexIdentity, getDocsChunkCount } from '../docs/store.js';
import { describeIdentity, sameIdentity } from '../embedding/provider.js';
import { findModelPrompts } from '../embedding/models.js';
import { CHUNK_TEXT_FORMAT } from '../embedding/chunker.js';
import { getOrCreateProvider, createProgressNotifier, errorMessage } from './helpers.js';
import type { ToolContext } from './helpers.js';
import { DECLINED, type Confirm } from './confirm.js';

export async function handleSouvenirIndex(params: {
  action: 'status' | 'build' | 'rebuild' | 'vacuum' | 'check';
  project?: string;
  session_id?: string;
}, ctx: ToolContext, confirm: Confirm): Promise<string> {
  let config: ReturnType<typeof getConfig>;
  try {
    config = getConfig();
  } catch (err) {
    return `Configuration error: ${errorMessage(err)}\nFix it with /plugin configure asymptomatik-souvenir, then /reload-plugins.`;
  }

  switch (params.action) {
    case 'status':
      return getStatusReport(params.project);

    case 'check':
      return await runCheck(config);

    case 'build':
    case 'rebuild':
      return await runBuild(config, { ...params, action: params.action as 'build' | 'rebuild' }, ctx, confirm);

    case 'vacuum':
      return runVacuum();

    default:
      return `Unknown action: "${params.action}". Use "status", "check", "build", "rebuild", or "vacuum".`;
  }
}

function getStatusReport(projectFilter?: string): string {
  // Opening the DB reads the status without loading any embedding provider
  getDb();
  const projectDir = projectFilter && projectFilter !== 'all' ? resolveProjectDir(projectFilter) : undefined;
  const identity = getIndexIdentity();
  const status = getIndexStatus(projectDir);
  const archive = getArchiveStats(projectDir);

  const lines = ['Archive (every line of every transcript, kept after Claude Code deletes its files):'];
  // The copy runs in the background (server start, after each interaction): say when it is not done
  const copying = archiveInProgress();
  const backlog = archiveBacklog(projectDir ? [projectDir] : listProjectDirsOnDisk());
  if (copying) {
    lines.push(`  Copy in progress (${copying.phase}: ${copying.current}/${copying.total}): the figures below are not final yet.`);
  }
  if (backlog.transcripts > 0) {
    lines.push(`  Not archived yet: ${formatSize(backlog.bytes)} in ${backlog.transcripts} transcript(s) (copied at server start, after each interaction, and before reading or searching a project).`);
  }
  lines.push(`  Sessions: ${archive.sessions} (${archive.files} transcripts with subagents) | Lines: ${archive.lines} | ${formatSize(archive.storedBytes)} compressed`);
  lines.push(`  Saved files (tool results, images …): ${archive.attachments} | ${formatSize(archive.attachmentBytes)} compressed`);
  lines.push(`  Transcripts Claude Code deleted, read from the archive: ${archive.sourcesGone}`);
  if (archive.errors > 0) lines.push(`  Transcripts that could not be archived further: ${archive.errors} (souvenir_sessions and souvenir_read report why)`);
  const compacting = compactProgress(getDb());
  if (compacting) {
    const { lines: oldLines, attachments, chunks, freeBytes } = compacting;
    lines.push(oldLines + attachments + chunks > 0
      ? `  Being compacted in the background (everything stays readable meanwhile): ${oldLines} lines, ${attachments} saved files and ${chunks} chunks left, then the database file shrinks.`
      : `  Free space in the database file: ${formatSize(freeBytes)}, given back to the disk in the background.`);
  }
  lines.push('');
  lines.push('Semantic Index Status:');
  lines.push(`  Built with: ${identity ? describeIdentity(identity) : 'not built yet'}`);
  lines.push(`  Total chunks: ${status.totalChunks}`);
  lines.push(`  Transcripts indexed: ${status.totalFiles}`);
  const old = countOldChunks(CHUNK_TEXT_FORMAT, projectDir);
  if (old.chunks > 0) {
    lines.push(`  Made before 0.6.0 (or by an older souvenir), being re-indexed in the background: ${old.chunks} chunks of ${old.transcripts} transcripts (each one replaced at once, search stays complete)`);
  }
  lines.push('');

  if (status.projects.length === 0) {
    lines.push('  No projects indexed yet. Run souvenir_index with action="build".');
  } else {
    for (const p of status.projects) {
      const sessions = getSessions(p.projectDir);
      const partial = sessions.filter((s) => s.availability === 'partial').length;
      lines.push(`  ${p.projectDir}:`);
      lines.push(`    Chunks: ${p.chunkCount} | Sessions: ${sessions.length}${partial ? ` (${partial} partial: excerpts only)` : ''}`);
      if (!isProjectIndexed(p.projectDir)) {
        const { indexedLines, totalLines } = getIndexProgress(p.projectDir);
        if (totalLines > 0) lines.push(`    First indexation in progress: ${Math.floor((indexedLines / totalLines) * 100)}% (${indexedLines} of ${totalLines} transcript lines)`);
      }
      if (p.lastIndexed) lines.push(`    Last indexed: ${p.lastIndexed}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Check the effective configuration end to end: settings, embedding server, a real embedding,
 * and whether the existing indexes were built with the same model.
 */
async function runCheck(config: ReturnType<typeof getConfig>): Promise<string> {
  const { embedding } = config;
  const lines = ['Souvenir configuration check:', ''];
  const prompts = findModelPrompts(embedding.model);

  lines.push(`  Provider: ${embedding.provider} at ${embedding.url}`);
  lines.push(`  Model: ${embedding.model} (${prompts ? 'known model: its input prefixes are applied' : 'unknown model: texts are embedded without prefixes'})`);
  lines.push(`  Dimensions: ${embedding.dimensions ? `${embedding.dimensions} requested` : 'native size of the model'}`);
  if (embedding.provider === 'openai') {
    lines.push(`  API key: ${embedding.apiKey ? 'set' : 'not set (fine for local servers)'}`);
  }

  const dbPath = getDbPath();
  lines.push(`  Transcript database: ${dbPath} (${existsSync(dbPath) ? formatSize(databaseSize(dbPath)) : 'not created yet'})`);
  lines.push('');

  const provider = getOrCreateProvider(config);
  const started = Date.now();
  try {
    await provider.initialize();
    await provider.embedQuery('souvenir configuration check');
  } catch (err) {
    lines.push(`  Embedding: FAILED — ${errorMessage(err)}`);
    if (embedding.provider === 'ollama') {
      lines.push('  Make sure Ollama is installed and running (https://ollama.com), or change embedding_url.');
    } else {
      lines.push('  Check embedding_url (base URL ending in /v1), embedding_model and embedding_api_key.');
    }
    lines.push('  Settings: /plugin configure asymptomatik-souvenir, then /reload-plugins.');
    return lines.join('\n');
  }
  const identity = provider.identity;
  lines.push(`  Embedding: OK — ${identity.dimensions}-dimension vectors (${Date.now() - started} ms including model load)`);

  const transcripts = getIndexIdentity();
  if (!transcripts) {
    lines.push('  Transcript index: not built yet — run souvenir_index action="build" (or project="all").');
  } else if (sameIdentity(transcripts, identity)) {
    lines.push(`  Transcript index: compatible (${getIndexStatus().totalChunks} chunks)`);
  } else {
    lines.push(`  Transcript index: INCOMPATIBLE — built with ${describeIdentity(transcripts)}.`);
    lines.push('    Restore the previous settings, or re-embed everything: souvenir_index action="rebuild" project="all".');
  }

  if (docsDbExists(config.cwd)) {
    const docs = getDocsIndexIdentity(config.cwd);
    if (!docs) {
      lines.push('  Docs index (this project): no indexed files yet.');
    } else if (sameIdentity(docs, identity)) {
      lines.push(`  Docs index (this project): compatible (${getDocsChunkCount(config.cwd)} chunks)`);
    } else {
      lines.push(`  Docs index (this project): INCOMPATIBLE — built with ${describeIdentity(docs)}.`);
      lines.push('    Re-embed it: souvenir_docs action="build" rebuild=true.');
    }
  }

  return lines.join('\n');
}

async function runBuild(
  config: ReturnType<typeof getConfig>,
  params: { action: 'build' | 'rebuild'; project?: string; session_id?: string },
  ctx: ToolContext,
  confirm: Confirm,
): Promise<string> {
  // Resolve project dirs
  let projectDirs: string[];
  if (params.project === 'all') {
    projectDirs = listProjectDirs();
  } else if (params.project) {
    projectDirs = [resolveProjectDir(params.project)];
  } else if (config.currentProject) {
    projectDirs = [config.currentProject];
  } else {
    return 'Error: No project specified and could not detect current project.';
  }

  // Get singleton embedding provider
  const provider = getOrCreateProvider(config);

  const isRebuild = params.action === 'rebuild';
  if (isRebuild) {
    const target = params.project === 'all' ? `all ${projectDirs.length} projects` : projectDirs[0];
    if (!confirm(
      `souvenir: re-create the search index of ${target} from the archive? Re-embedding can take a long time (minutes to hours for large histories). ` +
      'The archived conversations are not touched, nor the excerpts of partial sessions. ' +
      'If the embedding model changed since the index was built, the vectors of every project are reset.',
    )) {
      return DECLINED;
    }
  }

  try {
    const result = await buildIndex(provider, projectDirs, {
      sessionId: params.session_id,
      rebuild: isRebuild,
      onProgress: createProgressNotifier(ctx),
    });

    const lines = [
      `Indexing ${isRebuild ? '(rebuild) ' : ''}complete!`,
      `  Archived first: ${result.archive.linesAdded} new lines in ${result.archive.filesUpdated} transcripts, ${result.archive.attachmentsUpdated} saved files`,
      `  Chunks processed: ${result.totalChunks}`,
      `  Chunks embedded: ${result.totalEmbedded}`,
      `  Files processed: ${result.filesProcessed}`,
      `  Files skipped (unchanged): ${result.skipped}`,
    ];

    if (result.resetAll) {
      lines.push('');
      lines.push(`  The embedding model changed, so the vectors of every project were reset and rebuilt with ${describeIdentity(provider.identity)}.`);
      lines.push('  The archive and the excerpts of partial sessions were kept; those excerpts are embedded again with each project.');
      if (params.project !== 'all') {
        lines.push('  Other projects are re-indexed on their next search, or now with project="all".');
      }
    }

    if (result.archive.errors.length > 0) {
      lines.push('');
      lines.push(`  Archiving errors (${result.archive.errors.length}):`);
      for (const err of result.archive.errors) lines.push(`    - ${err}`);
    }

    if (result.errors.length > 0) {
      lines.push('');
      lines.push(`  Errors (${result.errors.length}${result.errors.length >= 5 ? '+' : ''}):`);
      for (const err of result.errors) {
        lines.push(`    - ${err}`);
      }
    }

    return lines.join('\n');
  } catch (err) {
    return `Indexing error: ${errorMessage(err)}`;
  }
}

/** Size of the database including its write-ahead log. */
function databaseSize(dbPath: string): number {
  const size = (path: string) => (existsSync(path) ? statSync(path).size : 0);
  return size(dbPath) + size(`${dbPath}-wal`);
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.ceil(bytes / 1024)} KB`;
}

function runVacuum(): string {
  const dbPath = getDbPath();
  if (!existsSync(dbPath)) {
    return 'No index database found. Nothing to vacuum.';
  }

  const db = getDb();
  const sizeBefore = databaseSize(dbPath);
  fullVacuum();
  // VACUUM goes through the WAL: fold it back into the database file before measuring
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const sizeAfter = databaseSize(dbPath);

  return `Index database vacuumed: ${formatSize(sizeBefore)} → ${formatSize(sizeAfter)} ` +
    `(${formatSize(Math.max(0, sizeBefore - sizeAfter))} reclaimed).`;
}
