import { existsSync, mkdirSync, statSync, readFileSync, writeFileSync } from 'fs';
import { dirname, resolve, relative } from 'path';
import { getConfig } from '../config.js';
import { getOrCreateProvider } from './helpers.js';
import { logger } from '../utils/logger.js';
import type { DocCategory } from '../docs/store.js';
import {
  addDocSource,
  removeDocSource,
  getDocSources,
  getDocsIndexStatus,
  getDocIndexState,
  clearAllDocs,
  docsDbExists,
  getDocsDb,
  getDocSections,
  docsFullVacuum,
  getFilePassages,
} from '../docs/store.js';
import { DELETED_FILE_WORK_DAYS, fileStateLookup, indexedFilesByState } from '../docs/missing.js';
import { buildDocsIndex } from '../docs/indexer.js';
import { describeSourceFiles, formatLeftOut } from '../docs/files.js';
import { getFileVersions, getVersion, getVersionedFiles, getVersionStats, saveVersion } from '../docs/versions.js';
import { detectCategory } from '../docs/chunker.js';
import { computeDiff, formatUnifiedDiff } from '../docs/diff.js';
import { DECLINED, type Confirm } from './confirm.js';

export async function handleSouvenirDocs(params: {
  action: 'add' | 'remove' | 'list' | 'status' | 'build' | 'clear' | 'sections' | 'history' | 'diff' | 'restore' | 'vacuum';
  path?: string;
  pattern?: string;
  category?: DocCategory;
  source_id?: number;
  rebuild?: boolean;
  snapshot_id?: number;
}, confirm: Confirm): Promise<string> {
  const config = getConfig();
  const projectRoot = config.cwd;

  switch (params.action) {
    case 'add':
      return handleAdd(projectRoot, params);
    case 'remove':
      return handleRemove(projectRoot, params);
    case 'list':
      return handleList(projectRoot);
    case 'status':
      return handleStatus(projectRoot);
    case 'build':
      return handleBuild(projectRoot, config, params.rebuild ?? false, confirm);
    case 'clear':
      return handleClear(projectRoot, confirm);
    case 'sections':
      return handleSections(projectRoot, params);
    case 'history':
      return handleHistory(projectRoot, params);
    case 'diff':
      return handleFileDiff(projectRoot, params);
    case 'restore':
      return handleRestore(projectRoot, params, confirm);
    case 'vacuum':
      return handleVacuum(projectRoot);
    default:
      return `Unknown action: "${params.action}". Use "add", "remove", "list", "status", "build", "clear", "sections", "history", "diff", "restore", or "vacuum".`;
  }
}

// ---------------------------------------------------------------------------
// Add source
// ---------------------------------------------------------------------------

async function handleAdd(
  projectRoot: string,
  params: { path?: string; pattern?: string; category?: DocCategory },
): Promise<string> {
  if (!params.path) {
    return 'Error: "path" parameter is required for "add" action. Provide a file or directory path (relative to project root).';
  }

  const absolutePath = resolve(projectRoot, params.path);
  const relativePath = relative(projectRoot, absolutePath).replace(/\\/g, '/');

  if (!existsSync(absolutePath)) {
    return `Error: Path "${params.path}" does not exist (resolved to ${absolutePath}).`;
  }

  const stat = statSync(absolutePath);
  const type = stat.isDirectory() ? 'directory' : 'file';

  // Validate category for files
  if (type === 'file' && !params.category) {
    const detected = detectCategory(absolutePath);
    if (!detected) {
      return `Error: Could not auto-detect category for "${params.path}". ` +
        'Specify the "category" parameter ("doc", "code", or "config").';
    }
  }

  try {
    const source = addDocSource(
      projectRoot,
      relativePath,
      type as 'file' | 'directory',
      params.pattern,
      params.category,
    );

    const { files, leftOut } = describeSourceFiles(projectRoot, source);

    const lines = [
      `Added ${type} source: ${relativePath}`,
      `  Source ID: ${source.source_id}`,
    ];

    if (params.pattern) {
      lines.push(`  Pattern: ${params.pattern}`);
    }
    if (params.category) {
      lines.push(`  Category: ${params.category}`);
    } else if (type === 'file') {
      lines.push(`  Category: ${detectCategory(absolutePath)} (auto-detected)`);
    }

    if (type === 'directory') {
      const catCounts = new Map<string, number>();
      for (const f of files) {
        catCounts.set(f.category, (catCounts.get(f.category) || 0) + 1);
      }
      lines.push(`  Files found: ${files.length}`);
      for (const [cat, count] of catCounts) {
        lines.push(`    ${cat}: ${count}`);
      }
    }
    lines.push(...formatLeftOut(leftOut, { paths: false }).map((l) => `  ${l}`));

    lines.push('');
    lines.push('Run souvenir_docs action="build" to index the new content.');

    return lines.join('\n');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('UNIQUE constraint')) {
      return `Error: Source "${relativePath}" is already tracked. Use "list" to see all sources.`;
    }
    return `Error adding source: ${msg}`;
  }
}

// ---------------------------------------------------------------------------
// Remove source
// ---------------------------------------------------------------------------

async function handleRemove(
  projectRoot: string,
  params: { source_id?: number; path?: string },
): Promise<string> {
  if (!params.source_id && !params.path) {
    return 'Error: "source_id" or "path" parameter is required for "remove" action. Use "list" to see source IDs.';
  }

  if (params.source_id) {
    const removed = removeDocSource(projectRoot, params.source_id);
    if (!removed) {
      return `Error: Source ID ${params.source_id} not found. Use "list" to see all sources.`;
    }
    return `Removed source ID ${params.source_id}. Existing indexed chunks remain until you run "build" with rebuild or "clear".`;
  }

  // Remove by path
  const sources = getDocSources(projectRoot);
  const relativePath = relative(projectRoot, resolve(projectRoot, params.path!)).replace(/\\/g, '/');
  const match = sources.find((s) => s.path === relativePath);

  if (!match) {
    return `Error: No source found matching path "${params.path}". Use "list" to see all sources.`;
  }

  removeDocSource(projectRoot, match.source_id);
  return `Removed source "${match.path}" (ID ${match.source_id}). Existing indexed chunks remain until you run "build" with rebuild or "clear".`;
}

// ---------------------------------------------------------------------------
// List sources
// ---------------------------------------------------------------------------

async function handleList(projectRoot: string): Promise<string> {
  if (!docsDbExists(projectRoot)) {
    return 'No docs database found. Use souvenir_docs action="add" to start tracking files.';
  }

  const sources = getDocSources(projectRoot);

  if (sources.length === 0) {
    return 'No sources configured. Use souvenir_docs action="add" path="<file_or_dir>" to add files to index.';
  }

  const lines = [`Tracked sources (${sources.length}):\n`];

  for (const s of sources) {
    const catLabel = s.category ? ` [${s.category}]` : ' [auto-detect]';
    const patternLabel = s.pattern ? ` (pattern: ${s.pattern})` : '';
    lines.push(`  ${s.source_id}. [${s.type}] ${s.path}${catLabel}${patternLabel}`);
    lines.push(`     Added: ${s.added_at.slice(0, 19)}`);
  }

  // Show resolved file count
  const { files, leftOut } = describeSourceFiles(projectRoot);
  lines.push('');
  lines.push(`Total files resolved: ${files.length}`);
  const catCounts = new Map<string, number>();
  for (const f of files) {
    catCounts.set(f.category, (catCounts.get(f.category) || 0) + 1);
  }
  for (const [cat, count] of catCounts) {
    lines.push(`  ${cat}: ${count}`);
  }
  if (leftOut.length > 0) lines.push('', ...formatLeftOut(leftOut, { paths: true }));

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

async function handleStatus(projectRoot: string): Promise<string> {
  if (!docsDbExists(projectRoot)) {
    return 'No docs database found for this project. Use souvenir_docs action="add" to start tracking files.';
  }

  const status = getDocsIndexStatus(projectRoot);
  const lines = ['Docs Index Status:\n'];

  lines.push(`  Chunks indexed: ${status.totalChunks}`);
  const files = indexedFilesByState(projectRoot);
  lines.push(`  Files indexed: ${files.present.length}`);
  if (files.deleted.length > 0) {
    lines.push(`  Deleted files: ${files.deleted.length} more, no longer on disk (marked and ranked lower in searches, removed after ${DELETED_FILE_WORK_DAYS} days of work in this project; "build" with rebuild=true removes them now)`);
  }
  if (files.unreachable.length > 0) {
    lines.push(`  Not found: ${files.unreachable.length} more, on a drive or in a folder that is not available (kept; if the folder was deleted, "remove" it from the sources)`);
  }
  lines.push(`  Markdown sections: ${status.totalSections}`);

  if (status.categories.length > 0) {
    lines.push('');
    lines.push('  By category:');
    for (const c of status.categories) {
      lines.push(`    ${c.category}: ${c.chunkCount} chunks`);
    }
  }

  const dbSizeKb = (status.dbSizeBytes / 1024).toFixed(1);
  lines.push(`\n  Database size: ${dbSizeKb} KB`);

  if (status.sources.length > 0) {
    lines.push(`\n  Sources: ${status.sources.length}`);
    for (const s of status.sources) {
      lines.push(`    - [${s.type}] ${s.path}${s.pattern ? ` (${s.pattern})` : ''}`);
    }
  } else {
    lines.push('\n  No sources configured.');
  }

  const kept = getVersionStats(projectRoot);
  if (kept.versions > 0) {
    lines.push(`\n  Versions kept: ${kept.versions}, of ${kept.files} file(s) (${(kept.bytes / 1024).toFixed(1)} KB)`);
  }

  // Check for pending changes
  const { files: toIndex, leftOut } = describeSourceFiles(projectRoot);
  let pendingCount = 0;
  for (const f of toIndex) {
    try {
      const stat = statSync(f.absolutePath);
      const indexState = getDocIndexState(projectRoot, f.relativePath);
      if (!indexState || indexState.file_size !== stat.size || indexState.file_mtime !== stat.mtime.toISOString()) {
        pendingCount++;
      }
    } catch { /* skip */ }
  }

  if (pendingCount > 0) {
    lines.push(`\n  Pending: ${pendingCount} file(s) need (re-)indexing. Run souvenir_docs action="build".`);
  }
  if (leftOut.length > 0) lines.push('', ...formatLeftOut(leftOut, { paths: false }).map((l) => `  ${l}`));

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

async function handleBuild(
  projectRoot: string,
  config: ReturnType<typeof getConfig>,
  rebuild: boolean,
  confirm: Confirm,
): Promise<string> {
  const sources = docsDbExists(projectRoot) ? getDocSources(projectRoot) : [];

  if (sources.length === 0 && !docsDbExists(projectRoot)) {
    return 'No sources configured. Use souvenir_docs action="add" to track files first.';
  }

  if (sources.length === 0) {
    // DB exists but no sources — might have been cleared
    getDocsDb(projectRoot);
    const dbSources = getDocSources(projectRoot);
    if (dbSources.length === 0) {
      return 'No sources configured. Use souvenir_docs action="add" to track files first.';
    }
  }

  if (rebuild && !confirm(
    'souvenir: drop and re-index every tracked project file? Re-embedding can take several minutes.',
  )) {
    return DECLINED;
  }

  const provider = getOrCreateProvider(config);

  try {
    const result = await buildDocsIndex(projectRoot, provider, { rebuild });

    const lines = [
      `Docs indexing ${rebuild ? '(rebuild) ' : ''}complete!`,
      `  Chunks processed: ${result.totalChunks}`,
      `  Chunks embedded: ${result.totalEmbedded}`,
      `  Files processed: ${result.filesProcessed}`,
      `  Files skipped (unchanged): ${result.skipped}`,
    ];
    if (result.deletedFiles > 0) lines.push(`  Files no longer on disk: ${result.deletedFiles} (still searchable, marked [DELETED])`);
    if (result.removedFiles > 0) lines.push(`  Files deleted long ago, removed from the index: ${result.removedFiles}`);

    if (result.errors.length > 0) {
      lines.push('');
      lines.push(`  Errors (${result.errors.length}):`);
      for (const err of result.errors) {
        lines.push(`    - ${err}`);
      }
    }

    return lines.join('\n');
  } catch (err) {
    return `Docs indexing error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

// ---------------------------------------------------------------------------
// Clear
// ---------------------------------------------------------------------------

async function handleClear(projectRoot: string, confirm: Confirm): Promise<string> {
  if (!docsDbExists(projectRoot)) {
    return 'No docs database found. Nothing to clear.';
  }

  if (!confirm(
    'souvenir: clear the whole project file index (chunks, sections, index state)? ' +
    'The tracked sources are kept; "build" re-indexes them.',
  )) {
    return DECLINED;
  }

  clearAllDocs(projectRoot);
  return 'All docs index data cleared (chunks, sections, index state). Sources are preserved. Run "build" to re-index.';
}

// ---------------------------------------------------------------------------
// Sections (markdown TOC navigation)
// ---------------------------------------------------------------------------

async function handleSections(
  projectRoot: string,
  params: { path?: string },
): Promise<string> {
  if (!params.path) {
    return 'Error: "path" parameter is required for "sections" action. Provide a markdown file path.';
  }

  if (!docsDbExists(projectRoot)) {
    return 'No docs database found. Index the file first with souvenir_docs action="add" then action="build".';
  }

  const relativePath = relative(projectRoot, resolve(projectRoot, params.path)).replace(/\\/g, '/');
  const sections = getDocSections(projectRoot, relativePath);

  if (sections.length === 0) {
    return `No sections found for "${relativePath}". The file may not be indexed or may not contain markdown headers. Run souvenir_docs action="build" if needed.`;
  }

  const lines = [`Sections for ${relativePath} (${sections.length} headers):\n`];

  for (const s of sections) {
    const indent = '  '.repeat(s.level - 1);
    const lineRange = s.end_line
      ? `L${s.start_line}-${s.end_line}`
      : `L${s.start_line}+`;
    lines.push(`${indent}${'#'.repeat(s.level)} ${s.heading}  [${lineRange}]`);
  }

  lines.push('');
  lines.push('Use the Read tool with file_path and offset/limit to navigate to a specific section.');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// History (file version history)
// ---------------------------------------------------------------------------

/** A version saved by souvenir 0.7, whose original bytes are lost. */
const DAMAGED_NOTE = '[cannot be restored: an older souvenir saved this file, not in UTF-8, with unreadable characters replaced]';

async function handleHistory(
  projectRoot: string,
  params: { path?: string },
): Promise<string> {
  if (!docsDbExists(projectRoot)) {
    return 'No docs database found. Index files first to start capturing versions.';
  }

  if (params.path) {
    // Show snapshots for a specific file
    const relativePath = relative(projectRoot, resolve(projectRoot, params.path)).replace(/\\/g, '/');
    const snapshots = getFileVersions(projectRoot, relativePath);

    if (!snapshots.some((v) => !v.damaged)) {
      const passages = getFilePassages(projectRoot, relativePath);
      if (passages.length > 0 && fileStateLookup(projectRoot)(relativePath) === 'deleted') {
        // All that is left of the file: given whole, to write it again
        return [
          `"${relativePath}" was deleted and has no version left to restore. Its indexed passages (consecutive ones may share lines):`,
          ...passages.map((p) => `--- Lines ${p.start_line}-${p.end_line} ---\n${p.content_text}`),
        ].join('\n\n');
      }
    }
    if (snapshots.length === 0) {
      return `No version history for "${relativePath}". Only files added to the index have versions, saved when they are indexed (action="build", or in the background).`;
    }

    const lines = [`Version history for ${relativePath} (${snapshots.length} version(s)):\n`];

    for (const s of snapshots) {
      const sizeKb = (s.file_size / 1024).toFixed(1);
      const hashShort = s.content_hash.slice(0, 8);
      lines.push(`  #${s.snapshot_id}  ${s.created_at.slice(0, 19)}  ${sizeKb} KB  [${hashShort}]${s.damaged ? `  ${DAMAGED_NOTE}` : ''}`);
    }

    lines.push('');
    lines.push('Use souvenir_docs action="diff" path="..." snapshot_id=N to compare a version to the current file.');
    lines.push('Use souvenir_docs action="restore" path="..." snapshot_id=N to restore a version.');

    return lines.join('\n');
  }

  // Show all versioned files
  const versionedFiles = getVersionedFiles(projectRoot);

  if (versionedFiles.length === 0) {
    return 'No file versions captured yet. Run souvenir_docs action="build" to start capturing snapshots.';
  }

  const lines = [`Versioned files (${versionedFiles.length}):\n`];

  for (const f of versionedFiles) {
    const latestShort = f.latest.slice(0, 19);
    lines.push(`  ${f.file_path}  (${f.versions} version(s), latest: ${latestShort})`);
  }

  lines.push('');
  lines.push('Use souvenir_docs action="history" path="<file>" to see all versions of a specific file.');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Diff (compare snapshot to current file)
// ---------------------------------------------------------------------------

async function handleFileDiff(
  projectRoot: string,
  params: { path?: string; snapshot_id?: number },
): Promise<string> {
  if (!params.path) {
    return 'Error: "path" parameter is required for "diff" action.';
  }

  if (!docsDbExists(projectRoot)) {
    return 'No docs database found. Index files first.';
  }

  const relativePath = relative(projectRoot, resolve(projectRoot, params.path)).replace(/\\/g, '/');
  const absolutePath = resolve(projectRoot, params.path);

  // The chosen version, or the latest
  const id = params.snapshot_id ?? getFileVersions(projectRoot, relativePath, 1)[0]?.snapshot_id;
  if (id === undefined) return `No snapshots found for "${relativePath}". Only files added to the index have versions.`;
  const version = getVersion(projectRoot, id);
  if (!version) return `Error: Snapshot ID ${id} not found.`;
  if (version.file_path !== relativePath) return `Error: Snapshot #${id} belongs to "${version.file_path}", not "${relativePath}".`;

  // Read current file
  if (!existsSync(absolutePath)) {
    return `File "${relativePath}" no longer exists on disk. Use "restore" to recover it from a snapshot.`;
  }

  let current: Buffer;
  try {
    current = readFileSync(absolutePath);
  } catch (err) {
    return `Error reading current file: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (current.equals(version.bytes)) return `No differences between snapshot and current file "${relativePath}".`;

  // Shown as UTF-8: two different files in another encoding can look the same here
  const [before, after] = [version.bytes, current].map((b) => b.toString('utf-8'));
  const note = version.damaged ? `Snapshot #${id} ${DAMAGED_NOTE}\n\n`
    : [before, after].some((text) => text.includes('\uFFFD')) ? 'Note: this file is not in UTF-8. Characters shown as \uFFFD are intact in the snapshot and in the file; a difference between two of them does not show.\n\n'
    : '';
  const diff = computeDiff(before, after);
  if (diff.hunks.length === 0) return `${note}The snapshot and the current file "${relativePath}" differ, only by characters that cannot be shown.`;

  const label = `${relativePath} (snapshot #${id}, ${version.created_at.slice(0, 19)})`;
  return note + formatUnifiedDiff(diff, label, `${relativePath} (current)`);
}

// ---------------------------------------------------------------------------
// Restore (restore file from snapshot)
// ---------------------------------------------------------------------------

async function handleRestore(
  projectRoot: string,
  params: { path?: string; snapshot_id?: number },
  confirm: Confirm,
): Promise<string> {
  if (!params.path) {
    return 'Error: "path" parameter is required for "restore" action.';
  }
  if (!params.snapshot_id) {
    return 'Error: "snapshot_id" parameter is required for "restore" action. Use "history" to find snapshot IDs.';
  }

  if (!docsDbExists(projectRoot)) {
    return 'No docs database found.';
  }

  const relativePath = relative(projectRoot, resolve(projectRoot, params.path)).replace(/\\/g, '/');
  const absolutePath = resolve(projectRoot, params.path);

  // Get the snapshot to restore
  const snapshot = getVersion(projectRoot, params.snapshot_id);
  if (!snapshot) {
    return `Error: Snapshot ID ${params.snapshot_id} not found.`;
  }
  if (snapshot.file_path !== relativePath) {
    return `Error: Snapshot #${params.snapshot_id} belongs to "${snapshot.file_path}", not "${relativePath}".`;
  }
  if (snapshot.damaged) {
    return `Error: not restored, nothing was changed. Snapshot #${params.snapshot_id} ${DAMAGED_NOTE}. ${existsSync(absolutePath) ? 'What is left of its text: action="diff".' : 'What is left of its text: action="history", when no other version can be restored.'}`;
  }

  if (!confirm(
    `souvenir: overwrite "${relativePath}" with snapshot #${params.snapshot_id} (${snapshot.created_at.slice(0, 19)})? ` +
    'The current file is saved as a snapshot first, so this can be undone.',
  )) {
    return DECLINED;
  }

  // Save the current file state as a snapshot before overwriting, so the restore can be undone.
  // Without that backup the overwrite would lose the work done since the last snapshot: refuse.
  // false = the latest snapshot already holds exactly this content
  let backupSnapshotCreated: boolean | null = null;
  if (existsSync(absolutePath)) {
    try {
      backupSnapshotCreated = saveVersion(projectRoot, absolutePath, relativePath);
    } catch (err) {
      logger.error(`Failed to create backup snapshot for ${relativePath}:`, err);
      return `Error: not restored. The current "${relativePath}" could not be saved first (${err instanceof Error ? err.message : String(err)}): overwriting it would lose its unsaved changes.`;
    }
  }

  // Its folder may have been deleted with it
  try {
    mkdirSync(dirname(absolutePath), { recursive: true });
    writeFileSync(absolutePath, snapshot.bytes);
  } catch (err) {
    return `Error writing file: ${err instanceof Error ? err.message : String(err)}`;
  }

  const lines = [
    `Restored "${relativePath}" from snapshot #${params.snapshot_id} (${snapshot.created_at.slice(0, 19)}).`,
  ];

  if (backupSnapshotCreated === true) {
    lines.push('The previous state was saved as a new snapshot: restore it to undo this.');
  } else if (backupSnapshotCreated === false) {
    lines.push('The previous state was already the latest snapshot: restore it to undo this.');
  }

  lines.push('');
  lines.push('Use souvenir_docs action="history" path="..." to see all versions.');

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Vacuum (compact database)
// ---------------------------------------------------------------------------

async function handleVacuum(projectRoot: string): Promise<string> {
  if (!docsDbExists(projectRoot)) {
    return 'No docs database found. Nothing to vacuum.';
  }

  const statusBefore = getDocsIndexStatus(projectRoot);
  const sizeBefore = statusBefore.dbSizeBytes;

  docsFullVacuum(projectRoot);

  const statusAfter = getDocsIndexStatus(projectRoot);
  const sizeAfter = statusAfter.dbSizeBytes;

  const savedKb = ((sizeBefore - sizeAfter) / 1024).toFixed(1);
  const beforeKb = (sizeBefore / 1024).toFixed(1);
  const afterKb = (sizeAfter / 1024).toFixed(1);

  return `Docs database vacuumed: ${beforeKb} KB → ${afterKb} KB (${savedKb} KB reclaimed).`;
}
