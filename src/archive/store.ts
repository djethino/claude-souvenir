/**
 * The transcript archive: every line of every Claude Code transcript, and the files Claude Code
 * keeps beside them (large tool results, images, subagent metadata), stored in the souvenir
 * database. Claude Code deletes its own files after a while (cleanupPeriodDays, 30 days by
 * default): the archive is what souvenir reads, the files are only where it copies from.
 *
 * Lines are read back as Claude Code wrote them (see blocks.ts for how they are stored), numbered
 * like the lines of the file (1-based, empty lines counted), so that line numbers shown by
 * souvenir_read and search results stay valid whether the file still exists or not.
 *
 * A database made before 0.8.0 is converted in the background (db/compact.ts): until then, reads
 * look at its old rows first, then at the new ones. Rows only ever move from old to new, so what
 * is no longer in the old ones is in the new ones, whatever another process converts meanwhile.
 */

import { inflateRawSync } from 'zlib';
import { getDb } from '../db/store.js';
import { getRow, allRows, type Db } from '../db/sqlite.js';
import { tableExists } from '../db/identity.js';
import { OLD_ATTACHMENTS, OLD_LINES } from '../db/schema.js';
import { readBlob, readBlockLines } from './blocks.js';

export interface ArchivedFileRow {
  file_id: number;
  /** Path of the transcript relative to Claude Code's projects folder, with '/' separators */
  file_key: string;
  project_dir: string;
  /** Session id for a main transcript, agent id (agent-…) for a subagent transcript */
  session_id: string;
  /** Main session of a subagent transcript, null for a main transcript */
  parent_session_id: string | null;
  /** Bytes of the source file copied so far (always the end of a complete line) */
  archived_bytes: number;
  /** Lines copied so far: the number of the last archived line */
  line_count: number;
  /** Entries souvenir_read pages through: lines of type user, assistant or summary */
  entry_count: number;
  first_timestamp: string | null;
  last_timestamp: string | null;
  first_prompt: string;
  /** Title Claude Code generated (ai-title) or an older summary entry */
  title: string;
  /** Title the user gave the session (/rename) */
  custom_title: string;
  git_branch: string;
  /** Project root the session ran in, when an entry recorded it */
  project_path: string;
  /** When souvenir found the source file deleted (by Claude Code's cleanup, usually) */
  source_gone_at: string | null;
  /** Why the source could not be archived further, null when it could */
  error: string | null;
  updated_at: string;
}

/** Lines not converted yet read at once. */
const OLD_LINES_PER_READ = 200;

export interface ArchivedLine {
  lineNumber: number;
  text: string;
}

export interface ArchivedAttachment {
  file_key: string;
  project_dir: string;
  session_id: string;
  size: number;
  mtime_ms: number;
  content: Buffer;
}

/** Rows of an old table, none when it is gone (another process may drop it at any time). */
function oldRows<T>(db: Db, table: string, sql: string, ...params: Array<string | number>): T[] {
  if (!tableExists(db, table)) return [];
  try {
    return allRows<T>(db, sql, ...params);
  } catch (err) {
    if (!tableExists(db, table)) return [];
    throw err;
  }
}

export function getArchivedFile(fileKey: string): ArchivedFileRow | null {
  return getRow<ArchivedFileRow>(getDb(), 'SELECT * FROM archive_files WHERE file_key = ?', fileKey);
}

/** Every archived transcript of a project (main and subagent ones). */
export function getArchivedFiles(projectDir: string): ArchivedFileRow[] {
  return allRows<ArchivedFileRow>(getDb(), 'SELECT * FROM archive_files WHERE project_dir = ?', projectDir);
}

/**
 * The archived transcripts of a session id (a main session or a subagent's agent id), in any
 * project or in the given one. Main transcripts first.
 */
export function findArchivedFiles(sessionId: string, projectDir?: string): ArchivedFileRow[] {
  return projectDir
    ? allRows<ArchivedFileRow>(getDb(), 'SELECT * FROM archive_files WHERE session_id = ? AND project_dir = ? ORDER BY parent_session_id IS NOT NULL', sessionId, projectDir)
    : allRows<ArchivedFileRow>(getDb(), 'SELECT * FROM archive_files WHERE session_id = ? ORDER BY parent_session_id IS NOT NULL', sessionId);
}

/** Subagent transcripts of a main session. */
export function getSubagentFiles(projectDir: string, sessionId: string): ArchivedFileRow[] {
  return allRows<ArchivedFileRow>(getDb(), 'SELECT * FROM archive_files WHERE project_dir = ? AND parent_session_id = ?', projectDir, sessionId);
}

/** Projects that have archived transcripts. */
export function getArchivedProjectDirs(): string[] {
  return allRows<{ project_dir: string }>(getDb(), 'SELECT DISTINCT project_dir FROM archive_files').map((r) => r.project_dir);
}

/**
 * The lines of an archived transcript from fromLine on, in order. Reads the database lazily:
 * a transcript of hundreds of MB is never held in memory at once.
 */
export function* archivedLines(fileKey: string, fromLine = 1): Generator<ArchivedLine> {
  const db = getDb();
  const file = getArchivedFile(fileKey);
  if (!file) return;
  for (let next = fromLine; ;) {
    // Read before the lines: another process may add some between two readings
    const total = getArchivedFile(fileKey)?.line_count ?? 0;
    const old = oldRows<{ line_number: number; data: Uint8Array }>(db, OLD_LINES,
      `SELECT line_number, data FROM ${OLD_LINES} WHERE file_key = ? AND line_number >= ? AND line_number < ? ORDER BY line_number`,
      fileKey, next, next + OLD_LINES_PER_READ);
    const taken = next;
    for (const row of old) {
      if (row.line_number !== next) break; // the lines before it are converted
      yield { lineNumber: next++, text: inflateRawSync(row.data).toString('utf8') };
    }
    if (next > taken) continue;

    const block = readBlockLines(db, file.file_id, next);
    if (block) {
      for (const { lineNumber, line } of block) {
        yield { lineNumber, text: line().toString('utf8') };
        next = lineNumber + 1;
      }
      continue;
    }
    // Lines are numbered without gaps: the end, or an archive that lost some (or was deleted meanwhile)
    if (next <= total && getArchivedFile(fileKey)) throw new Error(`souvenir: line ${next} of ${total} of ${fileKey} is missing from the archive`);
    return;
  }
}

/** Files Claude Code kept beside a session (tool-results/…, subagents/*.meta.json …). */
export function getAttachments(projectDir: string, sessionId: string): Array<Omit<ArchivedAttachment, 'content'>> {
  return allRows(getDb(),
    'SELECT file_key, project_dir, session_id, size, mtime_ms FROM attachment_rows WHERE project_dir = ? AND session_id = ? ORDER BY file_key',
    projectDir, sessionId);
}

export function getAttachment(fileKey: string): ArchivedAttachment | null {
  const db = getDb();
  const [old] = oldRows<Omit<ArchivedAttachment, 'content'> & { data: Uint8Array }>(db, OLD_ATTACHMENTS, `SELECT * FROM ${OLD_ATTACHMENTS} WHERE file_key = ?`, fileKey);
  if (old) {
    const { data, ...rest } = old;
    return { ...rest, content: inflateRawSync(data) };
  }
  const row = getRow<Omit<ArchivedAttachment, 'content'> & { blob_id: number }>(db, 'SELECT * FROM archive_attachments WHERE file_key = ?', fileKey);
  if (!row) return null;
  const { blob_id, ...rest } = row;
  return { ...rest, content: readBlob(db, blob_id) };
}

/** Size of the archive: transcripts, lines, compressed bytes, deleted sources, attachments. */
export function getArchiveStats(projectDir?: string): {
  files: number;
  sessions: number;
  lines: number;
  sourcesGone: number;
  errors: number;
  storedBytes: number;
  attachments: number;
  attachmentBytes: number;
} {
  const db = getDb();
  const where = projectDir ? 'WHERE project_dir = ?' : '';
  const params = projectDir ? [projectDir] : [];
  const files = getRow<{ files: number; sessions: number; lines: number; gone: number; errors: number }>(db, `
    SELECT COUNT(*) AS files, COUNT(DISTINCT CASE WHEN parent_session_id IS NULL THEN session_id END) AS sessions,
           COALESCE(SUM(line_count), 0) AS lines, COUNT(source_gone_at) AS gone, COUNT(error) AS errors
    FROM archive_files ${where}`, ...params)!;
  const bytesOf = (sql: string) => getRow<{ bytes: number }>(db, sql, ...params)!.bytes;
  const ofProject = projectDir ? 'WHERE file_id IN (SELECT file_id FROM archive_files WHERE project_dir = ?)' : '';
  const storedBytes = bytesOf(`SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM archive_blocks ${ofProject}`)
    + bytesOf(`SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM archive_blobs WHERE blob_id IN (SELECT blob_id FROM archive_blob_refs ${ofProject})`)
    + (oldRows<{ bytes: number }>(db, OLD_LINES, `SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM ${OLD_LINES}
        ${projectDir ? 'WHERE file_key IN (SELECT file_key FROM archive_files WHERE project_dir = ?)' : ''}`, ...params)[0]?.bytes ?? 0);
  const attachments = getRow<{ count: number }>(db, `SELECT COUNT(*) AS count FROM attachment_rows ${where}`, ...params)!;
  const attachmentBytes = bytesOf(`SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM archive_blobs WHERE blob_id IN (SELECT blob_id FROM archive_attachments ${where})`)
    + (oldRows<{ bytes: number }>(db, OLD_ATTACHMENTS, `SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM ${OLD_ATTACHMENTS} ${where}`, ...params)[0]?.bytes ?? 0);
  return {
    files: files.files,
    sessions: files.sessions,
    lines: files.lines,
    sourcesGone: files.gone,
    errors: files.errors,
    storedBytes,
    attachments: attachments.count,
    attachmentBytes,
  };
}
