/**
 * Moves a database made before 0.8.0 to the compact storage (schema 6), in the same file:
 * nothing of the old one is left behind, and the file shrinks at the end.
 *
 * 1. switchToCompactStorage: when a database is first opened, in one short transaction: the old
 *    tables are set aside under other names and the new ones created. From then on new
 *    conversations are written in the new form, and reads look in both (see archive/store.ts and
 *    the views of schema.ts), so everything stays readable meanwhile.
 * 2. compactStorage: a few minutes per background run, the old rows are converted a batch at a
 *    time. In ONE transaction, a batch is written, read back, compared with the original byte for
 *    byte, and only then are its old rows deleted. Whenever it stops (process killed, power cut,
 *    full disk), every row is whole in one form or the other and the next run goes on from there.
 * 3. The freed space is then given back to the file system in small steps: each holds the write
 *    lock for a fraction of a second, so that open sessions can write meanwhile.
 *
 * Vectors are converted last, into the space the lines freed: the file hardly grows meanwhile.
 *
 * Sessions still running an older souvenir do not check the schema version: they would show
 * conversations with holes. The old table names are therefore views that fail with a message
 * asking to restart Claude Code (see guardOldNames).
 */

import { setTimeout as sleep } from 'timers/promises';
import { inflateRawSync } from 'zlib';
import { logger } from '../utils/logger.js';
import { prepareBlob, prepareLines, readBlob, readBlockLines, storeBlob, writeLines } from '../archive/blocks.js';
import { allRows, getRow, inTransaction, iterateRows, type Db } from './sqlite.js';
import { tableExists, vectorTableDimensions } from './identity.js';
import {
  COMPACT_TABLES, CHUNK_VECTORS, EXCERPT_VECTORS, KEEP_PARTIAL_EXCERPTS, OLD_ATTACHMENTS, OLD_CHUNKS, OLD_LINES,
  OLD_KEEP_PARTIAL_TRIGGER, chunkViewsSql, attachmentViewSql, createExcerptVectorsTable,
} from './schema.js';
import { quantize, timestampMs } from './vectors.js';

/** Bytes of transcript lines (before compression) converted per transaction. */
const BATCH_BYTES = 4 * 1024 * 1024;
const BATCH_LINES = 1000;
const BATCH_CHUNKS = 1000;
/** How long one step giving space back may hold the write lock. */
const RECLAIM_STEP_MS = 250;
/** Pages one step may move: they go through the log first, which must fit on a nearly full disk. */
const RECLAIM_STEP_PAGES = 1000;
/**
 * Pause between two transactions, for the other sessions waiting to write: SQLite does not queue
 * them, each tries again every 100 ms at most. A shorter pause could make them miss every turn.
 */
const PAUSE_MS = 120;
/** Free space inside the file worth giving back (new conversations reuse less than that). */
const RECLAIM_BYTES = 64 * 1024 * 1024;

/** What an older souvenir still running gets, as the name of a missing table. */
export const RESTART_MESSAGE = 'souvenir was updated: restart Claude Code to use it in this session';
const GUARDED_NAMES = ['transcript_files', 'transcript_lines', 'transcript_attachments', 'chunks'];

/** Whether the database still has the tables of a souvenir before 0.8.0 under their own names. */
export function hasOldTables(db: Db): boolean {
  return tableExists(db, 'chunks');
}

/** Make an older souvenir still running in another session fail with a clear message. */
function guardOldNames(db: Db): void {
  for (const name of GUARDED_NAMES) db.exec(`CREATE VIEW IF NOT EXISTS ${name} AS SELECT * FROM "${RESTART_MESSAGE}"`);
}

/** Create the compact tables, for a new database or beside the old tables set aside. */
export function switchToCompactStorage(db: Db): void {
  const switched = inTransaction(db, () => {
    const old = tableExists(db, 'chunks'); // checked under the write lock: another process may have switched
    if (old) {
      db.exec(`DROP TRIGGER IF EXISTS ${KEEP_PARTIAL_EXCERPTS}`);
      db.exec(`ALTER TABLE transcript_lines RENAME TO ${OLD_LINES}`);
      db.exec(`ALTER TABLE transcript_attachments RENAME TO ${OLD_ATTACHMENTS}`);
      db.exec(`ALTER TABLE chunks RENAME TO ${OLD_CHUNKS}`);
      // Read through a view, SQLite would prefer it to the index on sessions: half a second per session
      db.exec('DROP INDEX IF EXISTS idx_chunks_role');
    }
    db.exec(COMPACT_TABLES);
    if (old) {
      const columns = `file_key, project_dir, session_id, parent_session_id, archived_bytes, line_count, entry_count, first_timestamp,
        last_timestamp, first_prompt, title, custom_title, git_branch, project_path, source_gone_at, error, updated_at`;
      db.exec(`
        INSERT INTO archive_files (${columns}) SELECT ${columns} FROM transcript_files;
        DROP TABLE transcript_files;
        INSERT OR IGNORE INTO index_sessions (session_id, project_dir) SELECT DISTINCT session_id, project_dir FROM ${OLD_CHUNKS};
        INSERT INTO sqlite_sequence (name, seq) SELECT 'excerpts', COALESCE(MAX(chunk_id), 0) FROM ${OLD_CHUNKS};
        ${OLD_KEEP_PARTIAL_TRIGGER}`);
      if (tableExists(db, CHUNK_VECTORS)) db.exec(createExcerptVectorsTable(vectorTableDimensions(db, CHUNK_VECTORS)));
      setViews(db);
    } else if (!getRow(db, "SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'chunk_rows'")) {
      setViews(db);
    }
    guardOldNames(db);
    return old;
  });
  if (switched) logger.info('Compact storage: old tables set aside, conversion goes on in the background');
}

/** The views reading old and new rows together, while there are old ones. */
function setViews(db: Db): void {
  db.exec(chunkViewsSql(tableExists(db, OLD_CHUNKS)));
  db.exec(attachmentViewSql(tableExists(db, OLD_ATTACHMENTS)));
}

export interface CompactProgress {
  lines: number;
  attachments: number;
  chunks: number;
  /** Bytes free inside the database file, given back once everything is converted */
  freeBytes: number;
}

/** What is left to convert, null when the storage is compact and its free space given back. */
export function compactProgress(db: Db): CompactProgress | null {
  const count = (table: string) => (tableExists(db, table) ? getRow<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${table}`)!.n : 0);
  return inTransaction(db, () => {
    const progress = { lines: count(OLD_LINES), attachments: count(OLD_ATTACHMENTS), chunks: count(OLD_CHUNKS), freeBytes: freeBytes(db) };
    return isConverted(db) && progress.freeBytes < RECLAIM_BYTES ? null : progress;
  }, 'read');
}

/** Whether old rows are still being converted. False for a converted database, even with space to give back. */
export function isConverting(db: Db): boolean {
  return !isConverted(db);
}

function isConverted(db: Db): boolean {
  return ![OLD_LINES, OLD_ATTACHMENTS, OLD_CHUNKS].some((table) => tableExists(db, table));
}

function pragma(db: Db, name: string): number {
  return Object.values(getRow<Record<string, number>>(db, `PRAGMA ${name}`)!)[0];
}

function freeBytes(db: Db): number {
  return pragma(db, 'freelist_count') * pragma(db, 'page_size');
}

export interface CompactOptions {
  /** Stop before a batch once this time has passed: the next run goes on */
  deadline: number;
  signal?: AbortSignal;
}

/**
 * Convert old rows, then give the freed space back, until done or the deadline. Returns whether
 * all is done. Safe to run in several processes at once: a batch another one converted meanwhile
 * is found gone under the write lock and left.
 */
export async function compactStorage(db: Db, options: CompactOptions): Promise<boolean> {
  const converted = isConverted(db);
  if (converted && freeBytes(db) < RECLAIM_BYTES) return true;
  const more = () => Date.now() < options.deadline && !options.signal?.aborted;
  const steps: Array<[string, (db: Db) => boolean]> = [
    [OLD_LINES, convertLines],
    [OLD_ATTACHMENTS, convertAttachments],
    [OLD_CHUNKS, convertChunks],
  ];
  for (const [table, convertBatch] of steps) {
    const started = Date.now();
    while (tableExists(db, table)) {
      if (!more()) return false;
      try {
        if (!convertBatch(db)) dropConverted(db, table);
      } catch (err) {
        // Another process converted the last rows and dropped the table meanwhile
        if (!(err instanceof Error && /no such table/i.test(err.message)) || tableExists(db, table)) throw err;
      }
      await sleep(PAUSE_MS);
    }
    if (!converted) logger.info(`Compact storage: ${table} done (${Date.now() - started} ms in this run)`);
  }
  return reclaimSpace(db, more);
}

/** Drop an old table, only when it is empty. */
function dropConverted(db: Db, table: string): void {
  inTransaction(db, () => {
    if (!tableExists(db, table)) return; // another process did it
    if (getRow(db, `SELECT 1 FROM ${table} LIMIT 1`)) return; // rows left: the next batch takes them
    db.exec(`DROP TABLE ${table}`);
    if (table === OLD_CHUNKS && tableExists(db, CHUNK_VECTORS)) db.exec(`DROP TABLE ${CHUNK_VECTORS}`);
    setViews(db);
  });
}

/** Delete old rows just converted, or undo the whole batch when another process took some of them. */
function takeOldRows(deleted: number | bigint, expected: number): void {
  if (Number(deleted) !== expected) throw new BatchTaken();
}

/** Another process converted this batch first. */
class BatchTaken extends Error {}

function inBatch(db: Db, write: () => void): void {
  try {
    inTransaction(db, write);
  } catch (err) {
    if (!(err instanceof BatchTaken)) throw err;
  }
}

/** Convert the next lines of one transcript. False when no old line is left. */
function convertLines(db: Db): boolean {
  const next = getRow<{ file_key: string }>(db, `SELECT file_key FROM ${OLD_LINES} ORDER BY file_key LIMIT 1`);
  if (!next) return false;
  const file = getRow<{ file_id: number }>(db, 'SELECT file_id FROM archive_files WHERE file_key = ?', next.file_key);
  if (!file) throw new Error(`souvenir: archived lines of ${next.file_key} belong to no transcript: left as they are`);

  const rows = allRows<{ line_number: number; data: Uint8Array }>(db,
    `SELECT line_number, data FROM ${OLD_LINES} WHERE file_key = ? ORDER BY line_number LIMIT ?`, next.file_key, BATCH_LINES);
  if (rows.length === 0) return true; // taken by another process
  const first = rows[0].line_number;
  const lines: Buffer[] = [];
  let bytes = 0;
  for (const row of rows) {
    // Blocks hold consecutive lines: a missing number starts another batch
    if (row.line_number !== first + lines.length || bytes >= BATCH_BYTES) break;
    const line = inflateRawSync(row.data);
    lines.push(line);
    bytes += line.length;
  }
  const prepared = prepareLines(first, lines);

  inBatch(db, () => {
    takeOldRows(db.prepare(`DELETE FROM ${OLD_LINES} WHERE file_key = ? AND line_number BETWEEN ? AND ?`)
      .run(next.file_key, first, first + lines.length - 1).changes, lines.length);
    writeLines(db, file.file_id, prepared);
    for (let i = 0; i < lines.length;) {
      const written = readBlockLines(db, file.file_id, first + i);
      if (!written) throw new Error(`souvenir: line ${first + i} of ${next.file_key} was not converted: nothing changed`);
      for (const { lineNumber, line } of written) {
        if (lineNumber !== first + i || !line().equals(lines[i])) {
          throw new Error(`souvenir: line ${first + i} of ${next.file_key} differs once converted: nothing changed`);
        }
        i++;
      }
    }
  });
  return true;
}

/** Convert the next saved files. False when none is left. */
function convertAttachments(db: Db): boolean {
  const keys = allRows<{ file_key: string }>(db, `SELECT file_key FROM ${OLD_ATTACHMENTS} LIMIT 20`);
  for (const { file_key } of keys) {
    const row = getRow<{ project_dir: string; session_id: string; size: number; mtime_ms: number; data: Uint8Array; updated_at: string }>(db,
      `SELECT * FROM ${OLD_ATTACHMENTS} WHERE file_key = ?`, file_key);
    if (!row) continue;
    const content = inflateRawSync(row.data);
    const blob = prepareBlob(content);
    inBatch(db, () => {
      takeOldRows(db.prepare(`DELETE FROM ${OLD_ATTACHMENTS} WHERE file_key = ?`).run(file_key).changes, 1);
      const blobId = storeBlob(db, blob);
      if (!readBlob(db, blobId).equals(content)) throw new Error(`souvenir: ${file_key} differs once converted: nothing changed`);
      db.prepare('INSERT INTO archive_attachments (file_key, project_dir, session_id, size, mtime_ms, blob_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(file_key, row.project_dir, row.session_id, row.size, row.mtime_ms, blobId, row.updated_at);
    });
  }
  return keys.length > 0;
}

const EXCERPT_COLUMNS = ['entry_uuid', 'role', 'content_text', 'timestamp', 'line_number', 'part', 'end_line', 'text_start', 'text_end', 'text_format'];

/** Convert the next chunks with their vectors. False when none is left. */
function convertChunks(db: Db): boolean {
  const ids = allRows<{ chunk_id: number }>(db, `SELECT chunk_id FROM ${OLD_CHUNKS} ORDER BY chunk_id LIMIT ?`, BATCH_CHUNKS);
  if (ids.length === 0) return false;
  const range = [ids[0].chunk_id, ids[ids.length - 1].chunk_id];
  const hasVectors = tableExists(db, CHUNK_VECTORS) && tableExists(db, EXCERPT_VECTORS);

  inBatch(db, () => {
    const inserted = db.prepare(`INSERT INTO excerpts (chunk_id, session, ${EXCERPT_COLUMNS.join(', ')})
      SELECT c.chunk_id, s.id, ${EXCERPT_COLUMNS.map((c) => `c.${c}`).join(', ')}
      FROM ${OLD_CHUNKS} c JOIN index_sessions s ON s.session_id = c.session_id AND s.project_dir = c.project_dir
      WHERE c.chunk_id BETWEEN ? AND ?`).run(...range).changes;
    takeOldRows(inserted, ids.length);
    const same = getRow<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${OLD_CHUNKS} c
      JOIN excerpts e ON e.chunk_id = c.chunk_id
      JOIN index_sessions s ON s.id = e.session AND s.session_id = c.session_id AND s.project_dir = c.project_dir
      WHERE c.chunk_id BETWEEN ? AND ? AND ${EXCERPT_COLUMNS.map((c) => `e.${c} IS c.${c}`).join(' AND ')}`, ...range)!.n;
    if (same !== ids.length) throw new Error(`souvenir: chunks ${range.join('-')} differ once converted: nothing changed`);

    if (hasVectors) {
      const oldVector = db.prepare(`SELECT has_user, has_assistant, timestamp, project_dir, embedding FROM ${CHUNK_VECTORS} WHERE chunk_id = ?`);
      const session = db.prepare('SELECT session FROM excerpts WHERE chunk_id = ?');
      const insert = db.prepare(`INSERT INTO ${EXCERPT_VECTORS} (chunk_id, project_dir, session, has_user, has_assistant, ts, embedding) VALUES (?, ?, ?, ?, ?, ?, vec_int8(?))`);
      for (const { chunk_id } of ids) {
        const id = BigInt(chunk_id);
        const v = oldVector.get(id) as { has_user: number; has_assistant: number; timestamp: string; project_dir: string; embedding: Uint8Array } | undefined;
        if (!v) continue; // waiting for its vector since a model change (see hasPendingVectors)
        const vector = new Float32Array(v.embedding.slice().buffer);
        insert.run(id, v.project_dir, BigInt((session.get(chunk_id) as { session: number }).session),
          BigInt(v.has_user), BigInt(v.has_assistant), BigInt(timestampMs(v.timestamp)), quantize(vector));
      }
    }
    takeOldRows(db.prepare(`DELETE FROM ${OLD_CHUNKS} WHERE chunk_id BETWEEN ? AND ?`).run(...range).changes, ids.length);
  });
  return true;
}

/** Give the free space inside the file back to the file system, in short steps. */
async function reclaimSpace(db: Db, more: () => boolean): Promise<boolean> {
  const started = Date.now();
  const before = freeBytes(db);
  if (before < RECLAIM_BYTES) return true;
  for (let free = pragma(db, 'freelist_count'); free > 0;) {
    if (!more()) return false;
    inTransaction(db, () => {
      // One row per page moved: the time is checked at each, a page costs far more in a large database
      const stepEnd = Date.now() + RECLAIM_STEP_MS;
      for (const _page of iterateRows(db, `PRAGMA incremental_vacuum(${RECLAIM_STEP_PAGES})`)) {
        if (Date.now() >= stepEnd) break;
      }
    });
    const left = pragma(db, 'freelist_count');
    if (left >= free) break; // other sessions free pages as fast: the next run goes on
    free = left;
    await sleep(PAUSE_MS);
  }
  // The file itself shrinks when the log is folded back into it
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  logger.info(`Compact storage: ${Math.round((before - freeBytes(db)) / 1024 ** 2)} MB given back in ${Date.now() - started} ms`);
  return freeBytes(db) < RECLAIM_BYTES;
}
