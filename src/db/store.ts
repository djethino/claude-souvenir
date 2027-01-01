import type { SQLInputValue } from 'node:sqlite';
import { existsSync, statSync as fsStatSync } from 'fs';
import { isAbsolute, relative, sep } from 'path';
import { getDbPath, getProjectsDir } from '../utils/paths.js';
import { logger } from '../utils/logger.js';
import {
  SCHEMA_5_TABLES, SCHEMA_VERSION, CHUNK_VECTORS, CHUNKS_UNIQUE_KEY, EXCERPT_VECTORS, LEGACY_VEC_TABLE, KEEP_PARTIAL_EXCERPTS,
  KEEP_PARTIAL_EXCERPTS_TRIGGER, OLD_ATTACHMENTS, OLD_CHUNKS, OLD_KEEP_PARTIAL_EXCERPTS, OLD_KEEP_PARTIAL_TRIGGER, OLD_LINES,
  chunksTableSql, createChunkVectorsTable, createExcerptVectorsTable,
} from './schema.js';
import { hasOldTables, switchToCompactStorage } from './compact.js';
import { dateFilterMs, quantize, timestampMs } from './vectors.js';
import { deleteLines, releaseBlobs } from '../archive/blocks.js';
import { type Db, openDatabase, inTransaction, vectorBlob, getRow, allRows, iterateRows } from './sqlite.js';
import {
  IndexMismatchError, assertSameIdentity, deleteOrphanVectors, getStoredIdentity, migrateLegacyIdentity,
  setStoredIdentity, tableExists, vectorTableDimensions,
} from './identity.js';
import type { EmbeddingIdentity } from '../embedding/provider.js';
import type { ArchivedFileRow } from '../archive/store.js';

export interface ChunkRow {
  chunk_id: number;
  session_id: string;
  project_dir: string;
  entry_uuid: string | null;
  role: string | null;
  /**
   * The text embedded for this chunk (one part of a long exchange, see embedding/chunker.ts), or
   * null for a chunk of an archived transcript: its text is re-made from the archive
   * (embedding/chunk-text.ts) with the fields below.
   */
  content_text: string | null;
  timestamp: string | null;
  line_number: number | null;
  part: number;
  /** Last archive line of the exchange the chunk was cut from (null when content_text is kept) */
  end_line: number | null;
  /** Where the chunk is in the exchange's text: [text_start, text_end) */
  text_start: number | null;
  text_end: number | null;
  /** Chunker format that made the chunk (CHUNK_TEXT_FORMAT), null when content_text is kept */
  text_format: number | null;
}

/** A chunk whose text is known: kept in the database, or re-made from the archive. */
export type TextChunkRow = ChunkRow & { content_text: string };

export interface VecSearchResult extends ChunkRow {
  distance: number;
}

export interface IndexStateRow {
  /** Archived transcript (transcript_files.file_key) */
  file_path: string;
  file_size: number;
  last_line: number;
  indexed_at: string;
}

let _db: Db | null = null;

/** Hint appended to index mismatch errors: a model change requires re-embedding everything. */
const REBUILD_HINT = 'rebuild it with souvenir_index action="rebuild" project="all" (re-embeds every indexed chunk)';

/** Metadata key marking a project whose chunks lack vectors (kept through an embedding model change). */
const PENDING_VECTORS_KEY = 'pending_vectors:';

/** Metadata key marking a project whose first indexation is done (see isProjectIndexed). */
const INDEXED_KEY = 'indexed:';

/**
 * Get or create the SQLite database connection. The vector table is created by
 * prepareVectorIndex() once the embedding size is known.
 */
export function getDb(): Db {
  if (_db) return _db;

  const db = openDatabase(getDbPath(), 'transcripts');
  try {
    if (!isUpToDate(db)) {
      if (hasOldTables(db)) upgradeToSchema5(db);
      switchToCompactStorage(db);
      markIndexedBeforeUpgrade(db);

      // Last: it says that all the above is done
      db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
        'schema_version',
        String(SCHEMA_VERSION),
      );
    }
  } catch (err) {
    // Keep no half-initialized connection: the next call retries from scratch
    db.close();
    throw err;
  }

  _db = db;
  logger.info('Database initialized');
  return db;
}

/** Whether the tables are those of this version: opening the database then writes nothing, so needs no lock. */
function isUpToDate(db: Db): boolean {
  return tableExists(db, 'metadata') && !hasOldTables(db)
    && getRow<{ value: string }>(db, "SELECT value FROM metadata WHERE key = 'schema_version'")?.value === String(SCHEMA_VERSION);
}

/** Bring a database of any older schema to schema 5, the one switchToCompactStorage starts from. */
function upgradeToSchema5(db: Db): void {
  try {
    db.exec(SCHEMA_5_TABLES);
    migrateLegacyIdentity(db);
    migrateLegacyVectors(db);
    migrateChunksTable(db);
    migrateIndexStateKeys(db);
  } catch (err) {
    // Another process went on to schema 6 meanwhile: its old tables are no longer there
    if (hasOldTables(db)) throw err;
  }
}

/**
 * Which speakers a chunk of schema 2 contains (a "turn" is a user message plus the reply that
 * follows it). BigInt because sqlite-vec INTEGER columns reject JS numbers (bound as REAL).
 */
function legacyChunkSpeakers(role: string | null, contentText: string): { hasUser: bigint; hasAssistant: bigint } {
  if (role === 'turn') return { hasUser: 1n, hasAssistant: contentText.includes('\nASSISTANT: ') ? 1n : 0n };
  if (role === 'assistant') return { hasUser: 0n, hasAssistant: 1n };
  return { hasUser: 0n, hasAssistant: 0n };
}

/**
 * Schema 1 kept vectors in vec_chunks without filter columns. Move them into chunk_vectors,
 * in one transaction (vec0 tables cannot be renamed). Also run when a session still on an older
 * version re-created vec_chunks after the migration: its rows are moved over the same way.
 */
function migrateLegacyVectors(db: Db): void {
  if (!tableExists(db, LEGACY_VEC_TABLE)) return;

  const started = Date.now();
  let moved = 0;

  // Write lock first, then check again: another process may have moved them meanwhile
  const migrated = inTransaction(db, () => {
    if (!tableExists(db, LEGACY_VEC_TABLE)) return false;
    const legacyDims = vectorTableDimensions(db, LEGACY_VEC_TABLE);
    const currentDims = tableExists(db, CHUNK_VECTORS) ? vectorTableDimensions(db, CHUNK_VECTORS) : null;
    if (currentDims !== null && currentDims !== legacyDims) {
      // Written by an older version with other settings: not comparable with the current index
      logger.warn(`Dropping ${LEGACY_VEC_TABLE} (${legacyDims}d): incompatible with ${CHUNK_VECTORS} (${currentDims}d)`);
    } else {
      if (currentDims === null) db.exec(createChunkVectorsTable(legacyDims));
      const page = db.prepare('SELECT chunk_id, project_dir, session_id, role, timestamp, content_text FROM chunks WHERE chunk_id > ? ORDER BY chunk_id LIMIT 5000');
      const legacyVector = db.prepare(`SELECT embedding FROM ${LEGACY_VEC_TABLE} WHERE chunk_id = ?`);
      const alreadyMoved = db.prepare(`SELECT chunk_id FROM ${CHUNK_VECTORS} WHERE chunk_id = ?`);
      const insert = db.prepare(`INSERT INTO ${CHUNK_VECTORS} (chunk_id, project_dir, session_id, role, has_user, has_assistant, timestamp, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (let last = 0; ;) {
        const rows = page.all(last) as unknown as TextChunkRow[]; // schema 1 chunks all have their text
        if (rows.length === 0) break;
        for (const r of rows) {
          const id = BigInt(r.chunk_id);
          const vector = legacyVector.get(id) as { embedding: Uint8Array } | undefined;
          if (!vector || alreadyMoved.get(id)) continue;
          const { hasUser, hasAssistant } = legacyChunkSpeakers(r.role, r.content_text);
          insert.run(id, r.project_dir, r.session_id, r.role ?? '', hasUser, hasAssistant, r.timestamp ?? '', vector.embedding);
          moved++;
        }
        last = rows[rows.length - 1].chunk_id;
      }
      const orphans = deleteOrphanVectors(db, CHUNK_VECTORS, 'chunks');
      if (orphans > 0) logger.info(`Deleted ${orphans} vectors of chunks that no longer exist`);
    }
    db.exec(`DROP TABLE ${LEGACY_VEC_TABLE}`);
    return true;
  });
  if (!migrated) return;

  // The copy went through the WAL and freed the old table's pages: give the space back
  db.exec('PRAGMA incremental_vacuum');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  logger.info(`Moved ${moved} vectors from ${LEGACY_VEC_TABLE} to ${CHUNK_VECTORS} in ${Date.now() - started} ms`);
}

/**
 * Re-create the chunks table of an older schema in the current form, keeping every chunk and its
 * chunk_id so that the vectors stay attached to their chunks:
 * - schema 2 kept a second, shorter copy of the text (embed_text, dropped) and had no part number;
 * - schema 3 required content_text; chunks now made from the archive keep no text;
 * - schema 4 had a unique key without the project (a session id found in two projects refused
 *   the chunks of one of them).
 * Every column the old table has is copied (the chunks kept keep their text and positions).
 */
function migrateChunksTable(db: Db): void {
  const current = () => getRow<{ sql: string }>(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunks'")?.sql.includes(CHUNKS_UNIQUE_KEY) ?? false;
  if (current()) return;

  const started = Date.now();
  // Write lock first, then check again: another process may have migrated (and indexed) meanwhile
  const migrated = inTransaction(db, () => {
    if (current()) return false;
    const old = new Set(allRows<{ name: string }>(db, 'PRAGMA table_info(chunks)').map((c) => c.name));
    const kept = ['chunk_id', 'session_id', 'project_dir', 'entry_uuid', 'role', 'content_text', 'timestamp', 'line_number',
      'part', 'end_line', 'text_start', 'text_end', 'text_format'].filter((c) => old.has(c));
    db.exec(`
      ${chunksTableSql('chunks_new')}
      INSERT INTO chunks_new (${kept.join(', ')}) SELECT ${kept.join(', ')} FROM chunks;
      DROP TABLE chunks;
      ALTER TABLE chunks_new RENAME TO chunks;
    `);
    // Ids above the highest kept one may be reused: no vector may remain for them
    if (tableExists(db, CHUNK_VECTORS)) {
      const orphans = deleteOrphanVectors(db, CHUNK_VECTORS, 'chunks');
      if (orphans > 0) logger.info(`Deleted ${orphans} vectors of chunks that no longer exist`);
    }
    return true;
  });
  if (!migrated) return;
  db.exec('PRAGMA incremental_vacuum');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  logger.info(`Chunks table migrated to schema 5 in ${Date.now() - started} ms`);
}

/**
 * Projects indexed before the first-indexation marker existed (an index built by an older
 * souvenir) count as indexed: only their new messages are left. Read from the index progress
 * (keyed <project>/<transcript> by migrateIndexStateKeys), which exists before the first archive
 * copy of an upgrade. Runs once.
 */
function markIndexedBeforeUpgrade(db: Db): void {
  if (getRow(db, 'SELECT 1 AS done FROM metadata WHERE key = ?', 'indexed_markers_initialized')) return;
  inTransaction(db, () => {
    if (getRow(db, 'SELECT 1 AS done FROM metadata WHERE key = ?', 'indexed_markers_initialized')) return;
    db.prepare(`INSERT OR IGNORE INTO metadata (key, value)
      SELECT ? || project_dir, ? FROM (
        SELECT DISTINCT substr(file_path, 1, instr(file_path, '/') - 1) AS project_dir FROM index_state WHERE instr(file_path, '/') > 1)`)
      .run(INDEXED_KEY, new Date().toISOString());
    db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)').run('indexed_markers_initialized', new Date().toISOString());
  });
}

/**
 * Schema 2 keyed the index progress by the transcript's absolute path; it is now keyed by the
 * archived transcript (path relative to the projects folder), whose line numbers are the same.
 */
function migrateIndexStateKeys(db: Db): void {
  const rows = allRows<{ file_path: string }>(db, 'SELECT file_path FROM index_state').filter((r) => isAbsolute(r.file_path));
  if (rows.length === 0) return;
  const projectsDir = getProjectsDir();
  const rename = db.prepare('UPDATE OR REPLACE index_state SET file_path = ? WHERE file_path = ?');
  inTransaction(db, () => {
    for (const { file_path } of rows) {
      rename.run(relative(projectsDir, file_path).split(sep).join('/'), file_path);
    }
  });
  logger.info(`Index progress of ${rows.length} transcripts keyed by archive path`);
}

/**
 * Make the vector table usable for the given embedding identity before indexing.
 * - No index yet: create the vector table with the identity's size.
 * - Same identity: nothing to do.
 * - Different identity: throw IndexMismatchError, unless resetAll, which drops every vector (they
 *   all need re-embedding with the new model) and recreates the table. Chunks of archived
 *   transcripts are deleted (re-created from the archive); the chunks of partial sessions are the
 *   only trace of them and are kept, marked to be embedded again (see getChunksWithoutVectors).
 */
export function prepareVectorIndex(identity: EmbeddingIdentity, options: { resetAll?: boolean } = {}): void {
  const db = getDb();
  const stored = getStoredIdentity(db);
  if (!options.resetAll) {
    assertSameIdentity(stored, identity, 'transcript', REBUILD_HINT);
  }

  inTransaction(db, () => {
    if (options.resetAll) {
      for (const table of vectorTables(db)) db.exec(`DROP TABLE ${table}`);
      // Chunks of archived transcripts only: a partial session of another project may share an id
      db.exec(`DELETE FROM excerpts WHERE session IN (
        SELECT s.id FROM index_sessions s JOIN archive_files f ON f.session_id = s.session_id AND f.project_dir = s.project_dir)`);
      if (tableExists(db, OLD_CHUNKS)) {
        db.exec(`DELETE FROM ${OLD_CHUNKS} WHERE EXISTS (
          SELECT 1 FROM archive_files f WHERE f.session_id = ${OLD_CHUNKS}.session_id AND f.project_dir = ${OLD_CHUNKS}.project_dir)`);
      }
      db.exec('DELETE FROM index_state');
      const markPending = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
      for (const { project_dir } of allRows<{ project_dir: string }>(db, 'SELECT DISTINCT project_dir FROM chunk_sessions')) {
        markPending.run(PENDING_VECTORS_KEY + project_dir, new Date().toISOString());
      }
      db.prepare('DELETE FROM metadata WHERE key LIKE ?').run(`${INDEXED_KEY}%`);
    }
    if (!tableExists(db, EXCERPT_VECTORS)) db.exec(createExcerptVectorsTable(identity.dimensions));
    setStoredIdentity(db, identity);
  });
}

/** The vector tables there are: the current one, and the old one while it is being converted. */
function vectorTables(db: Db): string[] {
  return [EXCERPT_VECTORS, CHUNK_VECTORS].filter((table) => tableExists(db, table));
}

/** Id of a session of a project in the search index, created when it has none. */
function indexSessionId(db: Db, sessionId: string, projectDir: string): number {
  db.prepare('INSERT OR IGNORE INTO index_sessions (session_id, project_dir) VALUES (?, ?)').run(sessionId, projectDir);
  return getRow<{ id: number }>(db, 'SELECT id FROM index_sessions WHERE session_id = ? AND project_dir = ?', sessionId, projectDir)!.id;
}

/**
 * Throw when the transcript index cannot be searched with the given identity: no index yet,
 * or built with other embedding settings.
 */
export function assertSearchable(identity: EmbeddingIdentity): void {
  const db = getDb();
  const stored = getStoredIdentity(db);
  if (!stored || !tableExists(db, EXCERPT_VECTORS)) {
    throw new IndexMismatchError('No semantic index found. Run souvenir_index with action="build" first to create the index.');
  }
  assertSameIdentity(stored, identity, 'transcript', REBUILD_HINT);
}

/** Identity the transcript index was built with, or null when there is none. */
export function getIndexIdentity(): EmbeddingIdentity | null {
  return getStoredIdentity(getDb());
}

/**
 * Close the database connection.
 */
export function closeDb(): void {
  if (_db) {
    _db.close();
    _db = null;
  }
}

export interface NewChunk {
  session_id: string;
  project_dir: string;
  entry_uuid?: string;
  role: string;
  /** Text to embed; not stored: it is re-made from the archive with the fields below */
  content_text: string;
  timestamp?: string;
  line_number: number;
  part: number;
  end_line: number;
  text_start: number;
  text_end: number;
  text_format: number;
  hasUser: boolean;
  hasAssistant: boolean;
}

/**
 * Add the chunks of an archived transcript's new lines and record it indexed up to `lastLine`, in
 * one transaction, only if its index progress is still `expectedLastLine` (null: never indexed).
 * Returns null, writing nothing, when another process indexed these lines meanwhile. The chunks'
 * text is not stored: the archive holds it (see embedding/chunk-text.ts).
 */
export function appendChunks(
  file: { file_key: string; archived_bytes: number },
  expectedLastLine: number | null,
  lastLine: number,
  chunks: NewChunk[],
  embeddings: Float32Array[],
): number | null {
  const db = getDb();
  return inTransaction(db, () => {
    const current = getRow<{ last_line: number }>(db, 'SELECT last_line FROM index_state WHERE file_path = ?', file.file_key);
    if ((current?.last_line ?? null) !== expectedLastLine) return null;
    const inserted = insertChunkRows(db, chunks, embeddings);
    db.prepare('INSERT OR REPLACE INTO index_state (file_path, file_size, last_line, indexed_at) VALUES (?, ?, ?, ?)')
      .run(file.file_key, file.archived_bytes, lastLine, new Date().toISOString());
    return inserted;
  });
}

/** Insert chunks and their vectors, inside the caller's transaction. Returns how many were new. */
function insertChunkRows(db: Db, chunks: NewChunk[], embeddings: Float32Array[]): number {
  if (chunks.length !== embeddings.length) {
    throw new Error(`Chunk count (${chunks.length}) doesn't match embedding count (${embeddings.length})`);
  }

  const insertChunk = db.prepare(`
    INSERT OR IGNORE INTO excerpts (session, entry_uuid, role, timestamp, line_number, part, end_line, text_start, text_end, text_format)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // The same chunk may be there already, not converted yet (db/compact.ts)
  const old = tableExists(db, OLD_CHUNKS)
    ? db.prepare(`SELECT 1 FROM ${OLD_CHUNKS} WHERE session_id = ? AND project_dir = ? AND line_number = ? AND part = ?`)
    : null;
  const sessions = new Map<string, number>();

  let inserted = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (old?.get(chunk.session_id, chunk.project_dir, chunk.line_number, chunk.part)) continue;
    const key = `${chunk.project_dir}/${chunk.session_id}`;
    const session = sessions.get(key) ?? indexSessionId(db, chunk.session_id, chunk.project_dir);
    sessions.set(key, session);
    const result = insertChunk.run(
      session, chunk.entry_uuid || null, chunk.role,
      chunk.timestamp || null, chunk.line_number, chunk.part,
      chunk.end_line, chunk.text_start, chunk.text_end, chunk.text_format,
    );

    if (result.changes > 0) {
      insertVector(db, BigInt(result.lastInsertRowid), chunk, chunk.hasUser, chunk.hasAssistant, embeddings[i]);
      inserted++;
    }
  }
  return inserted;
}

/** Delete chunks and their vectors, inside the caller's transaction. */
function deleteChunkRows(db: Db, chunkIds: number[]): void {
  for (const table of vectorTables(db)) {
    const deleteVector = db.prepare(`DELETE FROM ${table} WHERE chunk_id = ?`);
    for (const id of chunkIds) deleteVector.run(BigInt(id));
  }
  for (const table of ['excerpts', OLD_CHUNKS].filter((t) => tableExists(db, t))) {
    const deleteChunk = db.prepare(`DELETE FROM ${table} WHERE chunk_id = ?`);
    for (const id of chunkIds) deleteChunk.run(id);
  }
}

/**
 * Replace the chunks of an archived transcript's lines fromLine..toLine with chunks cut again
 * from the archive, in one transaction: searches see either the old chunks or the new ones, never
 * a gap. From line 1, chunks without a line number go too. Returns how many chunks were inserted.
 */
export function replaceTranscriptChunks(
  file: { session_id: string; project_dir: string },
  fromLine: number,
  toLine: number,
  chunks: NewChunk[],
  embeddings: Float32Array[],
): number {
  const db = getDb();
  return inTransaction(db, () => {
    const old = allRows<{ chunk_id: number }>(db, `
      SELECT chunk_id FROM chunk_rows WHERE session_id = ? AND project_dir = ?
        AND (line_number BETWEEN ? AND ?${fromLine === 1 ? ' OR line_number IS NULL' : ''})`,
      file.session_id, file.project_dir, fromLine, toLine);
    deleteChunkRows(db, old.map((r) => r.chunk_id));
    return insertChunkRows(db, chunks, embeddings);
  });
}

/** SQL condition: a chunk of an archived transcript made by an older chunker (or before 0.6.0, without format). */
const OUTDATED = '(c.text_format IS NULL OR c.text_format <> ?)';

/**
 * Whether lines fromLine..toLine of an archived transcript need re-indexing: a chunk there is
 * outdated, or none there is current.
 */
export function rangeNeedsReindex(file: { session_id: string; project_dir: string }, fromLine: number, toLine: number, format: number): boolean {
  const row = getRow<{ outdated: number; current: number }>(getDb(), `
    SELECT COALESCE(SUM(${OUTDATED}), 0) AS outdated, COALESCE(SUM(c.text_format = ?), 0) AS current FROM chunk_rows c
    WHERE c.session_id = ? AND c.project_dir = ? AND (c.line_number BETWEEN ? AND ?${fromLine === 1 ? ' OR c.line_number IS NULL' : ''})`,
    format, format, file.session_id, file.project_dir, fromLine, toLine)!;
  return row.outdated > 0 || row.current === 0;
}

/**
 * Archived transcripts that still have outdated chunks (made before 0.6.0: text kept, cut at
 * 2,000 characters, reply's first entry only; or by another chunker format), most recently
 * active first. Partial sessions are not among them: they have no archived transcript, their
 * chunks are their only copy.
 */
export function getTranscriptsWithOldChunks(format: number): ArchivedFileRow[] {
  return allRows<ArchivedFileRow>(getDb(), `
    SELECT f.* FROM archive_files f
    WHERE EXISTS (SELECT 1 FROM chunk_rows c WHERE c.session_id = f.session_id AND c.project_dir = f.project_dir AND ${OUTDATED})
    ORDER BY f.last_timestamp DESC`, format);
}

/** Chunks of archived transcripts made before 0.6.0, still to be cut again (see getTranscriptsWithOldChunks). */
export function countOldChunks(format: number, projectDir?: string): { chunks: number; transcripts: number } {
  return getRow<{ chunks: number; transcripts: number }>(getDb(), `
    SELECT COUNT(*) AS chunks, COUNT(DISTINCT c.session_id) AS transcripts FROM chunk_rows c
    WHERE ${OUTDATED} ${projectDir ? 'AND c.project_dir = ?' : ''}
      AND EXISTS (SELECT 1 FROM archive_files f WHERE f.session_id = c.session_id AND f.project_dir = c.project_dir)`,
    format, ...(projectDir ? [projectDir] : []))!;
}

/** sqlite-vec only accepts integer primary keys: a JS number binds as REAL, BigInt as INTEGER. */
function insertVector(
  db: Db,
  chunkId: bigint,
  chunk: { project_dir: string; session_id: string; timestamp?: string | null },
  hasUser: boolean,
  hasAssistant: boolean,
  embedding: Float32Array,
): void {
  db.prepare(`
    INSERT INTO ${EXCERPT_VECTORS} (chunk_id, project_dir, session, has_user, has_assistant, ts, embedding)
    VALUES (?, ?, ?, ?, ?, ?, vec_int8(?))
  `).run(
    chunkId, chunk.project_dir, BigInt(indexSessionId(db, chunk.session_id, chunk.project_dir)),
    hasUser ? 1n : 0n, hasAssistant ? 1n : 0n, BigInt(timestampMs(chunk.timestamp)), quantize(embedding),
  );
}

/** Whether the first indexation of a project is done: later builds only add its new messages. */
export function isProjectIndexed(projectDir: string): boolean {
  return getRow(getDb(), 'SELECT 1 AS done FROM metadata WHERE key = ?', INDEXED_KEY + projectDir) !== null;
}

/** Record that every archived transcript of a project has been indexed once. */
export function markProjectIndexed(projectDir: string): void {
  getDb().prepare('INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)').run(INDEXED_KEY + projectDir, new Date().toISOString());
}

/** How far a project's archived lines are indexed (lines of its transcripts, subagents included). */
export function getIndexProgress(projectDir: string): { indexedLines: number; totalLines: number } {
  return getRow<{ indexedLines: number; totalLines: number }>(getDb(), `
    SELECT COALESCE(SUM(MIN(COALESCE(s.last_line, 0), f.line_count)), 0) AS indexedLines, COALESCE(SUM(f.line_count), 0) AS totalLines
    FROM archive_files f LEFT JOIN index_state s ON s.file_path = f.file_key
    WHERE f.project_dir = ?`, projectDir)!;
}

/** Whether an embedding model change left chunks of this project without vectors (see prepareVectorIndex). */
export function hasPendingVectors(projectDir: string): boolean {
  return getRow(getDb(), 'SELECT 1 AS pending FROM metadata WHERE key = ?', PENDING_VECTORS_KEY + projectDir) !== null;
}

/**
 * One page of a project's chunks, in chunk id order after afterChunkId: those without a vector,
 * and the last chunk id of the page (null when the pages are done).
 */
export function getChunksWithoutVectors(projectDir: string, afterChunkId: number, limit: number): { missing: ChunkRow[]; lastChunkId: number | null } {
  const db = getDb();
  const page = allRows<ChunkRow>(db, 'SELECT * FROM chunk_rows WHERE project_dir = ? AND chunk_id > ? ORDER BY chunk_id LIMIT ?', projectDir, afterChunkId, limit);
  if (page.length === 0) return { missing: [], lastChunkId: null };
  const hasVector = vectorTables(db).map((table) => db.prepare(`SELECT 1 FROM ${table} WHERE chunk_id = ?`));
  return { missing: page.filter((c) => !hasVector.some((s) => s.get(BigInt(c.chunk_id)))), lastChunkId: page[page.length - 1].chunk_id };
}

/** Give vectors to existing chunks (re-embedded after a model change). */
export function insertVectors(chunks: TextChunkRow[], embeddings: Float32Array[]): void {
  const db = getDb();
  inTransaction(db, () => {
    chunks.forEach((c, i) => {
      const { hasUser, hasAssistant } = legacyChunkSpeakers(c.role, c.content_text);
      insertVector(db, BigInt(c.chunk_id), c, hasUser === 1n, hasAssistant === 1n, embeddings[i]);
    });
  });
}

/** The project's chunks all have vectors again. */
export function clearPendingVectors(projectDir: string): void {
  getDb().prepare('DELETE FROM metadata WHERE key = ?').run(PENDING_VECTORS_KEY + projectDir);
}

/**
 * Search for similar chunks using vector KNN. Filters are applied by sqlite-vec while it selects
 * the k nearest vectors (partition + metadata columns), so a filtered search still returns up to
 * topK matching chunks. Throws IndexMismatchError when the index was built with another identity.
 */
export function searchSemantic(
  identity: EmbeddingIdentity,
  queryEmbedding: Float32Array,
  options: {
    topK?: number;
    projectDir?: string;
    sessionId?: string;
    /** Also the subagents' chunks (those of sessionId when given). A subagent named by sessionId is always searched. */
    includeSubagents?: boolean;
    /** Only chunks containing a message from this speaker */
    speaker?: 'user' | 'assistant';
    dateFrom?: string;
    dateTo?: string;
  } = {},
): VecSearchResult[] {
  assertSearchable(identity);
  const db = getDb();
  const topK = options.topK || 10;
  const from = options.dateFrom ? dateFilterMs(options.dateFrom) : null;
  const to = options.dateTo ? dateFilterMs(options.dateTo) : null;

  // One reading of the database: chunks may be moving from the old table to the new one
  return inTransaction(db, () => {
    const nearest = new Map<number, number>();
    const add = (rows: Array<{ chunk_id: number; distance: number }>) => {
      for (const r of rows) if (!nearest.has(r.chunk_id)) nearest.set(r.chunk_id, r.distance);
    };
    type Filter = [sql: string, ...values: SQLInputValue[]];
    const search = (table: string, vector: string, blob: Uint8Array, filters: Filter[]) => add(allRows(db, `
      SELECT chunk_id, distance FROM ${table}
      WHERE embedding MATCH ${vector} AND k = ?${filters.map(([sql]) => ` AND ${sql}`).join('')}`,
      blob, topK, ...filters.flatMap(([, ...values]) => values)));

    const common: Filter[] = [
      ...(options.projectDir ? [['project_dir = ?', options.projectDir] as Filter] : []),
      ...(options.speaker === 'user' ? [['has_user = 1'] as Filter] : []),
      ...(options.speaker === 'assistant' ? [['has_assistant = 1'] as Filter] : []),
    ];
    const sessions = searchedSessions(options.sessionId, options.includeSubagents ?? false);
    const inSessions = (column: string, key: 'id' | 'session_id'): Filter[] =>
      (sessions ? [[`${column} IN (SELECT s.${key} FROM index_sessions s WHERE ${sessions.sql})`, ...sessions.values]] : []);

    // A chunk without timestamp has ts -1: a date filter excludes it
    const dated = from !== null || to !== null;
    search(EXCERPT_VECTORS, 'vec_int8(?)', quantize(queryEmbedding), [
      ...common,
      ...inSessions('session', 'id'),
      ...(dated ? [['ts >= ?', BigInt(Math.max(0, from ?? 0))] as Filter] : []),
      ...(to === null ? [] : [['ts <= ?', BigInt(to)] as Filter]),
    ]);

    if (tableExists(db, CHUNK_VECTORS)) {
      const iso = (ms: number) => new Date(ms).toISOString();
      search(CHUNK_VECTORS, '?', vectorBlob(queryEmbedding), [
        ...common,
        ...inSessions('session_id', 'session_id'),
        ...(dated ? [['timestamp >= ?', iso(Math.max(0, from ?? 0))] as Filter] : []),
        ...(to === null ? [] : [['timestamp <= ?', iso(to)] as Filter]),
      ]);
    }

    const row = db.prepare('SELECT * FROM chunk_rows WHERE chunk_id = ?');
    return [...nearest].sort((x, y) => x[1] - y[1]).slice(0, topK).flatMap(([id, distance]) => {
      const chunk = row.get(id) as unknown as ChunkRow | undefined;
      return chunk ? [{ ...chunk, distance }] : [];
    });
  }, 'read');
}

/** Which sessions a semantic search looks in, as a condition on index_sessions s; null for all of them. */
function searchedSessions(sessionId: string | undefined, includeSubagents: boolean): { sql: string; values: string[] } | null {
  const transcript = 'SELECT 1 FROM archive_files f WHERE f.session_id = s.session_id AND f.project_dir = s.project_dir';
  if (sessionId) {
    return includeSubagents
      ? { sql: `(s.session_id = ? OR EXISTS (${transcript} AND f.parent_session_id = ?))`, values: [sessionId, sessionId] }
      : { sql: 's.session_id = ?', values: [sessionId] };
  }
  // A partial subagent session has no transcript left: only its name (agent-…) tells it
  return includeSubagents ? null
    : { sql: `s.session_id NOT LIKE 'agent-%' AND NOT EXISTS (${transcript} AND f.parent_session_id IS NOT NULL)`, values: [] };
}

/**
 * Every chunk of a partial session, in transcript order: the only content left of it. Its chunks
 * keep their text (only chunks of archived transcripts are re-made from the archive).
 */
export function getSessionChunks(projectDir: string, sessionId: string): TextChunkRow[] {
  return allRows<TextChunkRow>(getDb(), 'SELECT * FROM chunk_rows WHERE project_dir = ? AND session_id = ? AND content_text IS NOT NULL ORDER BY line_number, part', projectDir, sessionId);
}

/**
 * Chunks of the partial sessions of a project (sessions with no archived transcript) whose text
 * matches, one at a time: LIKE for plain text (case-insensitive for ASCII), every chunk when the
 * caller filters them itself (regex, case-insensitive text beyond ASCII).
 */
export function iteratePartialSessionChunks(projectDir: string, likePattern: string | null): Generator<TextChunkRow> {
  const archived = 'session_id NOT IN (SELECT session_id FROM archive_files WHERE project_dir = ?) AND content_text IS NOT NULL';
  return likePattern === null
    ? iterateRows<TextChunkRow>(getDb(), `SELECT * FROM chunk_rows WHERE project_dir = ? AND ${archived}`, projectDir, projectDir)
    : iterateRows<TextChunkRow>(getDb(), `SELECT * FROM chunk_rows WHERE project_dir = ? AND ${archived} AND content_text LIKE ? ESCAPE '\\'`, projectDir, projectDir, likePattern);
}

/**
 * Get index state for an archived transcript.
 */
export function getIndexState(fileKey: string): IndexStateRow | null {
  const db = getDb();
  return getRow<IndexStateRow>(db, 'SELECT * FROM index_state WHERE file_path = ?', fileKey);
}

/**
 * Update index state for an archived transcript.
 */
export function setIndexState(fileKey: string, archivedBytes: number, lastLine: number): void {
  const db = getDb();
  db.prepare(`
    INSERT OR REPLACE INTO index_state (file_path, file_size, last_line, indexed_at)
    VALUES (?, ?, ?, ?)
  `).run(fileKey, archivedBytes, lastLine, new Date().toISOString());
}

/** Record an archived transcript indexed up to lastLine, unless its progress was recorded meanwhile. */
export function setIndexStateIfAbsent(fileKey: string, archivedBytes: number, lastLine: number): void {
  getDb().prepare('INSERT OR IGNORE INTO index_state (file_path, file_size, last_line, indexed_at) VALUES (?, ?, ?, ?)')
    .run(fileKey, archivedBytes, lastLine, new Date().toISOString());
}

/**
 * Get aggregate index status.
 */
export function getIndexStatus(projectDir?: string): {
  totalChunks: number;
  totalFiles: number;
  projects: Array<{
    projectDir: string;
    chunkCount: number;
    lastIndexed: string | null;
  }>;
  dbSizeBytes: number;
} {
  const db = getDb();

  const projectFilter = projectDir ? 'WHERE project_dir = ?' : '';
  const params = projectDir ? [projectDir] : [];

  const chunkStats = db.prepare(`
    SELECT project_dir, COUNT(*) as chunk_count
    FROM chunk_rows ${projectFilter}
    GROUP BY project_dir
  `).all(...params) as Array<{ project_dir: string; chunk_count: number }>;

  const fileStats = db.prepare(`
    SELECT COUNT(*) as total FROM index_state
  `).get() as { total: number };

  const lastIndexedOf = db.prepare("SELECT MAX(indexed_at) as last FROM index_state WHERE file_path LIKE ? ESCAPE '\\'");
  const projects = chunkStats.map((row) => ({
    projectDir: row.project_dir,
    chunkCount: row.chunk_count,
    lastIndexed: (lastIndexedOf.get(`${escapeLike(row.project_dir)}/%`) as { last: string | null } | undefined)?.last || null,
  }));

  const totalChunks = chunkStats.reduce((sum, r) => sum + r.chunk_count, 0);

  let dbSizeBytes = 0;
  try {
    dbSizeBytes = fsStatSync(getDbPath()).size;
  } catch { /* not created yet */ }

  return {
    totalChunks,
    totalFiles: fileStats.total,
    projects,
    dbSizeBytes,
  };
}

/** A string matched literally by LIKE … ESCAPE '\'. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Remove the transcripts archived twice under two spellings of one project folder (before 0.6.0
 * was released, a project known under another spelling opened the same folder on a
 * case-insensitive file system, see transcript/discovery.ts). A copy is removed only when its
 * spelling is not on disk, the other one is, and the other copy holds at least as many lines and
 * bytes (the same source file, copied as far or further). Its chunks go with it; when it had
 * some, the kept transcript's were refused as duplicates and it is indexed again. Chunks of
 * partial sessions are not touched. Returns how many transcripts and files were removed.
 */
export function removeCaseDuplicateArchives(onDisk: Set<string>): { transcripts: number; attachments: number } {
  const db = getDb();
  const pairs = allRows<{
    drop_id: number; drop_key: string; drop_dir: string; drop_session: string; drop_lines: number; drop_bytes: number;
    keep_key: string; keep_dir: string; keep_lines: number; keep_bytes: number;
  }>(db, `
    SELECT d.file_id AS drop_id, d.file_key AS drop_key, d.project_dir AS drop_dir, d.session_id AS drop_session, d.line_count AS drop_lines, d.archived_bytes AS drop_bytes,
           k.file_key AS keep_key, k.project_dir AS keep_dir, k.line_count AS keep_lines, k.archived_bytes AS keep_bytes
    FROM archive_files d JOIN archive_files k ON lower(d.file_key) = lower(k.file_key) AND d.file_key <> k.file_key
    WHERE lower(d.file_key) IN (SELECT lower(file_key) FROM archive_files GROUP BY lower(file_key) HAVING COUNT(*) > 1)`);

  let transcripts = 0;
  for (const p of pairs) {
    if (onDisk.has(p.drop_dir) || !onDisk.has(p.keep_dir)) continue; // the other row of the pair
    if (p.drop_lines > p.keep_lines || p.drop_bytes > p.keep_bytes) {
      logger.warn(`${p.drop_key} holds more than ${p.keep_key}: both kept`);
      continue;
    }
    inTransaction(db, () => {
      const chunkIds = allRows<{ chunk_id: number }>(db, 'SELECT chunk_id FROM chunk_rows WHERE session_id = ? AND project_dir = ?', p.drop_session, p.drop_dir);
      deleteChunkRows(db, chunkIds.map((r) => r.chunk_id));
      db.prepare('DELETE FROM index_state WHERE file_path = ?').run(p.drop_key);
      // The removed copy's chunks took the session's keys: the kept copy's were refused, index it again
      if (chunkIds.length > 0) db.prepare('DELETE FROM index_state WHERE file_path = ?').run(p.keep_key);
      deleteArchivedLines(db, p.drop_id, p.drop_key);
      db.prepare('DELETE FROM archive_files WHERE file_id = ?').run(p.drop_id);
    });
    transcripts++;
  }

  const attachments = allRows<{ drop_key: string; drop_dir: string; keep_dir: string }>(db, `
    SELECT d.file_key AS drop_key, d.project_dir AS drop_dir, k.project_dir AS keep_dir
    FROM attachment_rows d JOIN attachment_rows k
      ON lower(d.file_key) = lower(k.file_key) AND d.file_key <> k.file_key AND k.size >= d.size
    WHERE lower(d.file_key) IN (SELECT lower(file_key) FROM attachment_rows GROUP BY lower(file_key) HAVING COUNT(*) > 1)`)
    .filter((a) => !onDisk.has(a.drop_dir) && onDisk.has(a.keep_dir));
  if (attachments.length > 0) {
    inTransaction(db, () => {
      deleteAttachments(db, 'file_key', attachments.map((a) => a.drop_key));
    });
  }

  if (transcripts > 0 || attachments.length > 0) {
    logger.info(`Removed ${transcripts} transcripts and ${attachments.length} files archived twice under another spelling of their project folder`);
    incrementalVacuum();
  }
  return { transcripts, attachments: attachments.length };
}

/** Delete the lines of a transcript, converted or not, inside the caller's transaction. */
function deleteArchivedLines(db: Db, fileId: number, fileKey: string): void {
  if (tableExists(db, OLD_LINES)) db.prepare(`DELETE FROM ${OLD_LINES} WHERE file_key = ?`).run(fileKey);
  deleteLines(db, fileId);
}

/** Delete saved files by key or project, converted or not, inside the caller's transaction. */
function deleteAttachments(db: Db, column: 'file_key' | 'project_dir', values: string[]): void {
  for (const value of values) {
    if (tableExists(db, OLD_ATTACHMENTS)) db.prepare(`DELETE FROM ${OLD_ATTACHMENTS} WHERE ${column} = ?`).run(value);
    const blobs = allRows<{ blob_id: number }>(db, `SELECT blob_id FROM archive_attachments WHERE ${column} = ?`, value);
    db.prepare(`DELETE FROM archive_attachments WHERE ${column} = ?`).run(value);
    releaseBlobs(db, blobs.map((b) => b.blob_id));
  }
}

/**
 * Delete everything souvenir kept of a project: archived transcripts and files, chunks, vectors.
 * For a project whose transcripts Claude Code deleted, this is the last copy of its conversations:
 * only on the user's explicit request (souvenir_projects action="clean").
 */
export function deleteProject(projectDir: string): void {
  const db = getDb();

  inTransaction(db, () => {
    const chunkIds = allRows<{ chunk_id: number }>(db, 'SELECT chunk_id FROM chunk_rows WHERE project_dir = ?', projectDir);
    // The user confirmed deleting this project's last copy: lift the protection of partial excerpts here only
    db.exec(`DROP TRIGGER IF EXISTS ${KEEP_PARTIAL_EXCERPTS}`);
    db.exec(`DROP TRIGGER IF EXISTS ${OLD_KEEP_PARTIAL_EXCERPTS}`);
    deleteChunkRows(db, chunkIds.map((r) => r.chunk_id));
    db.exec(KEEP_PARTIAL_EXCERPTS_TRIGGER);
    if (tableExists(db, OLD_CHUNKS)) db.exec(OLD_KEEP_PARTIAL_TRIGGER);
    db.prepare('DELETE FROM index_sessions WHERE project_dir = ?').run(projectDir);
    db.prepare('DELETE FROM index_state WHERE file_path IN (SELECT file_key FROM archive_files WHERE project_dir = ?)').run(projectDir);
    for (const file of allRows<ArchivedFileRow>(db, 'SELECT * FROM archive_files WHERE project_dir = ?', projectDir)) deleteArchivedLines(db, file.file_id, file.file_key);
    db.prepare('DELETE FROM archive_files WHERE project_dir = ?').run(projectDir);
    deleteAttachments(db, 'project_dir', [projectDir]);
    db.prepare('DELETE FROM metadata WHERE key IN (?, ?)').run(PENDING_VECTORS_KEY + projectDir, INDEXED_KEY + projectDir);
  }); // the write lock from the start: no other process writes while the protection is lifted

  incrementalVacuum();
}

/**
 * Reclaim disk space from deleted rows (incremental auto-vacuum).
 */
export function incrementalVacuum(): void {
  try {
    const db = getDb();
    db.exec('PRAGMA incremental_vacuum');
  } catch (err) {
    logger.error('Incremental vacuum error:', err);
  }
}

/**
 * Full VACUUM — compacts the entire database. Slower but reclaims all free space.
 */
export function fullVacuum(): void {
  const db = getDb();
  db.exec('VACUUM');
}

/**
 * Get the number of indexed chunks for a project.
 * Does NOT create the DB if it doesn't exist — returns 0 silently.
 */
export function getProjectChunkCount(projectDir: string): number {
  try {
    const dbPath = getDbPath();
    if (!existsSync(dbPath)) return 0;
    const db = getDb();
    const row = db.prepare('SELECT COUNT(*) as cnt FROM chunk_rows WHERE project_dir = ?').get(projectDir) as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  } catch {
    return 0;
  }
}
