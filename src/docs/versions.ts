/**
 * Versions of the indexed files, kept in the background: exact copies, a few per file.
 *
 * A text that UTF-8 gives back to the byte is stored as text; anything else as its bytes, so that
 * restoring writes the very same file whatever its encoding. souvenir 0.7 stored every file as
 * text: the bytes it could not read became U+FFFD and are lost. A text with that character is
 * therefore a damaged version (a faithful file holding it is stored as bytes), never restored.
 */

import { readFileSync } from 'fs';
import { createHash } from 'crypto';
import { allRows, getRow, inTransaction } from '../db/sqlite.js';
import { docsIncrementalVacuum, getDocsDb } from './store.js';

/** Latest versions of a file that are always kept. */
const LATEST_VERSIONS = 5;
/** Older ones kept besides, this far apart: a burst of changes does not push out the version before it. */
const OLDER_VERSIONS = 5;
const OLDER_VERSIONS_GAP_MS = 60 * 60 * 1000;
export const MAX_VERSIONS = LATEST_VERSIONS + OLDER_VERSIONS;

const DAMAGED = "(typeof(content) = 'text' AND instr(content, char(65533)) > 0)";
const META = `snapshot_id, file_path, content_hash, file_size, created_at, ${DAMAGED} AS damaged`;

export interface FileVersion {
  snapshot_id: number;
  file_path: string;
  content_hash: string;
  file_size: number;
  created_at: string;
  /** 1 when its original bytes were lost (saved by souvenir 0.7): it cannot be restored */
  damaged: 0 | 1;
}

/** Save the current bytes of a file, unless its last version is the same. Returns whether one was added. */
export function saveVersion(projectRoot: string, absolutePath: string, filePath: string): boolean {
  const bytes = readFileSync(absolutePath);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const last = getFileVersions(projectRoot, filePath, 1)[0];
  if (last && last.content_hash === hash && !last.damaged) return false;
  getDocsDb(projectRoot)
    .prepare('INSERT INTO doc_snapshots (file_path, content, content_hash, file_size, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(filePath, exactText(bytes) ?? bytes, hash, bytes.length, new Date().toISOString());
  return true;
}

/** The text of a file when storing it as text loses nothing. */
function exactText(bytes: Buffer): string | null {
  const text = bytes.toString('utf-8');
  // SQL text functions stop at a NUL; U+FFFD marks the damaged versions of souvenir 0.7
  return !/[\0\uFFFD]/.test(text) && Buffer.from(text, 'utf-8').equals(bytes) ? text : null;
}

/** The versions of a file, latest first. */
export function getFileVersions(projectRoot: string, filePath: string, limit = -1): FileVersion[] {
  return allRows<FileVersion>(getDocsDb(projectRoot), `SELECT ${META} FROM doc_snapshots WHERE file_path = ? ORDER BY snapshot_id DESC LIMIT ?`, filePath, limit);
}

/** A version with its bytes (of a damaged one: what is left of its text). */
export function getVersion(projectRoot: string, id: number): (FileVersion & { bytes: Buffer }) | null {
  const row = getRow<FileVersion & { content: string | Uint8Array }>(getDocsDb(projectRoot), `SELECT ${META}, content FROM doc_snapshots WHERE snapshot_id = ?`, id);
  if (!row) return null;
  const { content, ...version } = row;
  return { ...version, bytes: typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content) };
}

export function getVersionedFiles(projectRoot: string): Array<{ file_path: string; versions: number; latest: string }> {
  return allRows(getDocsDb(projectRoot), 'SELECT file_path, COUNT(*) AS versions, MAX(created_at) AS latest FROM doc_snapshots GROUP BY file_path ORDER BY latest DESC');
}

/** The files whose last version can be restored. */
export function filesWithUsableVersion(projectRoot: string): Set<string> {
  const rows = allRows<{ file_path: string }>(getDocsDb(projectRoot),
    `SELECT file_path FROM doc_snapshots WHERE snapshot_id IN (SELECT MAX(snapshot_id) FROM doc_snapshots GROUP BY file_path) AND NOT ${DAMAGED}`);
  return new Set(rows.map((r) => r.file_path));
}

export function getVersionStats(projectRoot: string): { versions: number; files: number; bytes: number } {
  const row = getRow<{ versions: number; files: number; bytes: number }>(getDocsDb(projectRoot),
    'SELECT COUNT(*) AS versions, COUNT(DISTINCT file_path) AS files, COALESCE(SUM(file_size), 0) AS bytes FROM doc_snapshots');
  return row ?? { versions: 0, files: 0, bytes: 0 };
}

/**
 * Keep at most MAX_VERSIONS per file, and none of a file that left the index. `isFollowed` tells
 * the files out of the index that will be in it again (not indexed yet, or on a missing drive).
 * Returns how many versions went.
 */
export function dropOldVersions(projectRoot: string, isFollowed: (path: string) => boolean): number {
  const db = getDocsDb(projectRoot);
  const indexed = new Set(allRows<{ file_path: string }>(db, 'SELECT file_path FROM doc_index_state UNION SELECT file_path FROM doc_chunks').map((r) => r.file_path));
  const drop: number[] = [];
  for (const { file_path, versions } of getVersionedFiles(projectRoot)) {
    const gone = !indexed.has(file_path) && !isFollowed(file_path);
    if (!gone && versions <= LATEST_VERSIONS) continue;
    const all = getFileVersions(projectRoot, file_path);
    drop.push(...(gone ? all.map((v) => v.snapshot_id) : versionsToDrop(all)));
  }
  if (drop.length === 0) return 0;
  inTransaction(db, () => {
    const remove = db.prepare('DELETE FROM doc_snapshots WHERE snapshot_id = ?');
    for (const id of drop) remove.run(id);
  });
  docsIncrementalVacuum(projectRoot);
  return drop.length;
}

/**
 * Which versions of a file (latest first) go. An older one is kept when it was still the current
 * one an hour after the previous kept one was saved. Measured to its replacement, not to its own
 * date: the version a file had for months is kept, even saved right after another. What is kept
 * stays kept at the next runs (its replacement can only move later), until newer ones push it out.
 */
function versionsToDrop(versions: FileVersion[]): number[] {
  const time = (v: FileVersion) => Date.parse(v.created_at);
  const kept: FileVersion[] = [];
  const drop: number[] = [];
  for (let i = versions.length - 1; i >= LATEST_VERSIONS; i--) {
    const previous = kept[kept.length - 1];
    if (!previous || time(versions[i - 1]) - time(previous) >= OLDER_VERSIONS_GAP_MS) kept.push(versions[i]);
    else drop.push(versions[i].snapshot_id);
  }
  return [...drop, ...kept.slice(0, Math.max(0, kept.length - OLDER_VERSIONS)).map((v) => v.snapshot_id)];
}
