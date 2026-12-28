/**
 * Indexed files that are no longer on disk. They stay searchable for a while, marked and ranked
 * lower: when a file was deleted by mistake, its passages can be all that is left of it.
 *
 * "A while" is counted in days of work in the project (days a Claude Code hook ran there), never in
 * calendar days: coming back after two months away must not erase anything.
 */

import { lstatSync, readdirSync, statSync } from 'fs';
import { dirname, resolve } from 'path';
import { inTransaction, allRows } from '../db/sqlite.js';
import { clearDocFile, docsIncrementalVacuum, getDocSources, getDocsDb } from './store.js';
import type { DocCategory, DocSourceRow } from './store.js';

/** Full days of work a deleted file stays in the index. */
export const DELETED_FILE_WORK_DAYS = 10;
/** Full days of work a snapshot is kept once a newer one replaced it. */
export const SNAPSHOT_WORK_DAYS = 3;

/**
 * 'unreachable': its drive, or the folder added to the index, is not there (unplugged, not
 * mounted), or the file cannot be looked at. Nothing says it was deleted.
 */
export type FileState = 'present' | 'deleted' | 'unreachable';

// ---------------------------------------------------------------------------
// Days of work
// ---------------------------------------------------------------------------

/** Note that the user works in this project today: called by the hooks, not when a server starts. */
export function recordWorkDay(projectRoot: string, now = new Date()): void {
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  const db = getDocsDb(projectRoot);
  if (db.prepare('SELECT 1 FROM work_days WHERE day = ?').get(day)) return;
  db.prepare('INSERT OR IGNORE INTO work_days (day, started_at) VALUES (?, ?)').run(day, now.toISOString());
}

/**
 * What is older than this time has seen `days` full days of work since (the current day, not over,
 * does not count); null while the project has not been worked in that long.
 */
export function workDaysAgo(projectRoot: string, days: number): string | null {
  const row = getDocsDb(projectRoot)
    .prepare('SELECT started_at FROM work_days ORDER BY day DESC LIMIT 1 OFFSET ?')
    .get(days) as { started_at: string } | undefined;
  return row?.started_at ?? null;
}

// ---------------------------------------------------------------------------
// State of the files
// ---------------------------------------------------------------------------

/** Whether an indexed file is still on disk, from its path relative to the project. */
export function fileStateLookup(projectRoot: string, sources: DocSourceRow[] = getDocSources(projectRoot)): (path: string) => FileState {
  const goneFolders = sources
    .filter((s) => s.type === 'directory' && s.path !== '' && !hasContent(resolve(projectRoot, s.path)))
    .map((s) => `${s.path}/`);
  return (path) => {
    const state = stateOnDisk(resolve(projectRoot, path));
    return state === 'deleted' && goneFolders.some((folder) => path.startsWith(folder)) ? 'unreachable' : state;
  };
}

/** False for a missing folder, and for an empty one: what is left of a drive that is not mounted. */
function hasContent(folder: string): boolean {
  try {
    return readdirSync(folder).length > 0;
  } catch {
    return false;
  }
}

function stateOnDisk(path: string): FileState {
  if (exists(path)) return 'present';
  // Deleted only if the closest parent still there is a real folder: not a missing drive, nor a
  // link to a place that is not there
  for (let p = path; ; p = dirname(p)) {
    let isLink;
    try {
      isLink = lstatSync(p).isSymbolicLink();
    } catch (err) {
      if (!isNotFound(err) || dirname(p) === p) return 'unreachable';
      continue;
    }
    return p === path || (isLink && !exists(p)) ? 'unreachable' : 'deleted';
  }
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function isNotFound(err: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
}

/** The indexed files by state. */
export function indexedFilesByState(projectRoot: string): Record<FileState, string[]> {
  const files: Record<FileState, string[]> = { present: [], deleted: [], unreachable: [] };
  const stateOf = fileStateLookup(projectRoot);
  // Not every file with passages is in doc_index_state: a migration empties it (see store.ts)
  const paths = allRows<{ file_path: string }>(getDocsDb(projectRoot), 'SELECT file_path FROM doc_chunks UNION SELECT file_path FROM doc_index_state');
  for (const { file_path } of paths) files[stateOf(file_path)].push(file_path);
  return files;
}

// ---------------------------------------------------------------------------
// Removal
// ---------------------------------------------------------------------------

/**
 * Note the files that disappeared since the last run, forget those that are back (or whose drive
 * is not there: their delay starts again), and remove from the index those deleted for
 * DELETED_FILE_WORK_DAYS. Their snapshots then go after SNAPSHOT_WORK_DAYS (see store.ts).
 */
export function removeLongDeletedFiles(projectRoot: string): { deleted: number; removed: number } {
  const db = getDocsDb(projectRoot);
  const deleted = new Set(indexedFilesByState(projectRoot).deleted);
  const known = new Map(allRows<{ file_path: string; noticed_at: string }>(db, 'SELECT * FROM doc_deleted_files').map((r) => [r.file_path, r.noticed_at]));

  const appeared = [...deleted].filter((path) => !known.has(path));
  const back = [...known.keys()].filter((path) => !deleted.has(path));
  if (appeared.length + back.length > 0) {
    const now = new Date().toISOString();
    inTransaction(db, () => {
      const add = db.prepare('INSERT OR IGNORE INTO doc_deleted_files (file_path, noticed_at) VALUES (?, ?)');
      const forget = db.prepare('DELETE FROM doc_deleted_files WHERE file_path = ?');
      for (const path of appeared) add.run(path, now);
      for (const path of back) forget.run(path);
    });
  }

  const limit = workDaysAgo(projectRoot, DELETED_FILE_WORK_DAYS);
  const expired = limit === null ? [] : [...deleted].filter((path) => (known.get(path) ?? limit) < limit);
  for (const path of expired) {
    clearDocFile(projectRoot, path);
    db.prepare('DELETE FROM doc_deleted_files WHERE file_path = ?').run(path);
  }
  if (expired.length > 0) docsIncrementalVacuum(projectRoot);
  return { deleted: deleted.size - expired.length, removed: expired.length };
}

/** Indexed files still on disk, per category, from the rows of a database opened by the caller. */
export function countPresent(projectRoot: string, files: Array<{ file_path: string; category: DocCategory }>): Array<{ category: DocCategory; files: number }> {
  const counts = new Map<DocCategory, number>();
  for (const { file_path, category } of files) {
    if (exists(resolve(projectRoot, file_path))) counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return [...counts].map(([category, n]) => ({ category, files: n })).sort((a, b) => b.files - a.files);
}
