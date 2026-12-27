/**
 * SQLite schema for the souvenir database: the archive of every transcript (the source of truth,
 * Claude Code deletes its own files after a while) and the semantic index built from it.
 */

/**
 * 2: vectors moved to chunk_vectors (project partition + filter metadata), embedding identity.
 * 3: transcript archive (transcript_files, transcript_lines, transcript_attachments); chunks keep
 *    their whole text (no embed_text copy), a long one is embedded in several parts.
 * 4: chunks of archived transcripts keep no text: where it is in the archive (lines, characters),
 *    re-made from the archive when read (embedding/chunk-text.ts). content_text stays for the chunks
 *    of partial sessions (their only copy) and for chunks made before.
 * 5: a chunk is unique per project too: one session id can exist in two projects (a moved project
 *    folder, short subagent ids), whose chunks must not refuse each other.
 * 6: compact storage (0.8.0): images and saved files stored once, lines compressed in blocks
 *    (archive/blocks.ts), vectors in 8 bits, session and project names not repeated in every row.
 *    Older tables are converted in the background, in the same file (db/compact.ts).
 */
export const SCHEMA_VERSION = 6;

/*
 * Schema 5 and before: created only to bring an older database to schema 5 before it is converted.
 */

/** The unique key of chunks (see chunksTableSql): a table without it is migrated. */
export const CHUNKS_UNIQUE_KEY = 'UNIQUE(session_id, project_dir, line_number, part)';

/**
 * The chunks table. content_text: the chunk's text, or NULL when it is re-made from the archive:
 * the text of the exchange starting at line_number and ending at end_line, cut at
 * [text_start, text_end), by the chunker of format text_format.
 */
export function chunksTableSql(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    project_dir TEXT NOT NULL,
    entry_uuid TEXT,
    role TEXT,
    content_text TEXT,
    timestamp TEXT,
    line_number INTEGER,
    part INTEGER NOT NULL DEFAULT 0,
    end_line INTEGER,
    text_start INTEGER,
    text_end INTEGER,
    text_format INTEGER,
    ${CHUNKS_UNIQUE_KEY}
  );`;
}

export const SCHEMA_5_TABLES = `
  CREATE TABLE IF NOT EXISTS metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  ${chunksTableSql('chunks')}

  CREATE TABLE IF NOT EXISTS index_state (
    file_path TEXT PRIMARY KEY,
    file_size INTEGER NOT NULL,
    last_line INTEGER NOT NULL,
    indexed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS transcript_files (
    file_key TEXT PRIMARY KEY,
    project_dir TEXT NOT NULL,
    session_id TEXT NOT NULL,
    parent_session_id TEXT,
    archived_bytes INTEGER NOT NULL DEFAULT 0,
    line_count INTEGER NOT NULL DEFAULT 0,
    entry_count INTEGER NOT NULL DEFAULT 0,
    first_timestamp TEXT,
    last_timestamp TEXT,
    first_prompt TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    custom_title TEXT NOT NULL DEFAULT '',
    git_branch TEXT NOT NULL DEFAULT '',
    project_path TEXT NOT NULL DEFAULT '',
    source_gone_at TEXT,
    error TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS transcript_lines (
    file_key TEXT NOT NULL,
    line_number INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (file_key, line_number)
  );

  CREATE TABLE IF NOT EXISTS transcript_attachments (
    file_key TEXT PRIMARY KEY,
    project_dir TEXT NOT NULL,
    session_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    data BLOB NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/** Vector table of schema 1 (no filter columns), migrated into CHUNK_VECTORS. */
export const LEGACY_VEC_TABLE = 'vec_chunks';

export const CHUNK_VECTORS = 'chunk_vectors';

/**
 * sqlite-vec table of schema 2 to 5 (needs the extension loaded). Search filters are columns of the vector table so that sqlite-vec
 * applies them during the KNN instead of after it: project_dir partitions the vectors, the
 * other columns are metadata. NULL is not allowed in metadata, '' stands for a missing timestamp.
 */
export function createChunkVectorsTable(dimensions: number): string {
  return `CREATE VIRTUAL TABLE ${CHUNK_VECTORS} USING vec0 (
    chunk_id INTEGER PRIMARY KEY,
    project_dir TEXT PARTITION KEY,
    session_id TEXT,
    role TEXT,
    has_user INTEGER,
    has_assistant INTEGER,
    timestamp TEXT,
    embedding float[${dimensions}] distance_metric=cosine
  );`;
}

/*
 * Schema 6.
 */

/** Rows of schema 5 waiting to be converted; these tables disappear once they are (db/compact.ts). */
export const OLD_LINES = 'old_transcript_lines';
export const OLD_ATTACHMENTS = 'old_transcript_attachments';
export const OLD_CHUNKS = 'old_chunks';

/** Name of the trigger that protects the excerpts of partial sessions. */
export const KEEP_PARTIAL_EXCERPTS = 'keep_partial_excerpts';
/** The same protection for the excerpts not converted yet. */
export const OLD_KEEP_PARTIAL_EXCERPTS = 'keep_partial_excerpts_old';

const KEPT = 'souvenir: the excerpts of a partial session are the only copy of it and are never deleted (only souvenir_projects clean, confirmed, removes a project)';

/**
 * The excerpts of a partial session (a chunk with its text whose transcript is not archived) are
 * the only copy left of that conversation: the database itself refuses to delete them, whatever
 * code asks. Only deleteProject (souvenir_projects clean, confirmed by the user) lifts it, inside
 * its transaction.
 */
export const KEEP_PARTIAL_EXCERPTS_TRIGGER = `
  CREATE TRIGGER IF NOT EXISTS ${KEEP_PARTIAL_EXCERPTS} BEFORE DELETE ON excerpts
  WHEN OLD.content_text IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM index_sessions s JOIN archive_files f ON f.session_id = s.session_id AND f.project_dir = s.project_dir WHERE s.id = OLD.session)
  BEGIN
    SELECT RAISE(ABORT, '${KEPT}');
  END;`;

/** An excerpt not converted yet may only be deleted once its copy is there, whole. */
export const OLD_KEEP_PARTIAL_TRIGGER = `
  CREATE TRIGGER IF NOT EXISTS ${OLD_KEEP_PARTIAL_EXCERPTS} BEFORE DELETE ON ${OLD_CHUNKS}
  WHEN OLD.content_text IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM archive_files f WHERE f.session_id = OLD.session_id AND f.project_dir = OLD.project_dir)
    AND NOT EXISTS (SELECT 1 FROM excerpts e WHERE e.chunk_id = OLD.chunk_id AND e.content_text = OLD.content_text)
  BEGIN
    SELECT RAISE(ABORT, '${KEPT}');
  END;`;

/**
 * archive_files: one row per transcript. archive_blocks: its lines (see archive/blocks.ts).
 * archive_blobs: images and saved files, each content once; archive_blob_refs: which transcripts
 * use them. excerpts: the chunks of the search index; content_text is the chunk's text, or NULL
 * when it is re-made from the archive: the text of the exchange from line_number to end_line, cut
 * at [text_start, text_end), by the chunker of format text_format.
 */
export const COMPACT_TABLES = `
  CREATE TABLE IF NOT EXISTS metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS index_state (
    file_path TEXT PRIMARY KEY,
    file_size INTEGER NOT NULL,
    last_line INTEGER NOT NULL,
    indexed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS archive_files (
    file_id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_key TEXT NOT NULL UNIQUE,
    project_dir TEXT NOT NULL,
    session_id TEXT NOT NULL,
    parent_session_id TEXT,
    archived_bytes INTEGER NOT NULL DEFAULT 0,
    line_count INTEGER NOT NULL DEFAULT 0,
    entry_count INTEGER NOT NULL DEFAULT 0,
    first_timestamp TEXT,
    last_timestamp TEXT,
    first_prompt TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    custom_title TEXT NOT NULL DEFAULT '',
    git_branch TEXT NOT NULL DEFAULT '',
    project_path TEXT NOT NULL DEFAULT '',
    source_gone_at TEXT,
    error TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_afiles_session ON archive_files(session_id);
  CREATE INDEX IF NOT EXISTS idx_afiles_project ON archive_files(project_dir);

  CREATE TABLE IF NOT EXISTS archive_blocks (
    file_id INTEGER NOT NULL,
    first_line INTEGER NOT NULL,
    last_line INTEGER NOT NULL,
    size INTEGER NOT NULL,
    data BLOB NOT NULL,
    PRIMARY KEY (file_id, first_line)
  );

  CREATE TABLE IF NOT EXISTS archive_blobs (
    blob_id INTEGER PRIMARY KEY AUTOINCREMENT,
    hash BLOB NOT NULL UNIQUE,
    size INTEGER NOT NULL,
    packed INTEGER NOT NULL,
    data BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS archive_blob_refs (
    file_id INTEGER NOT NULL,
    blob_id INTEGER NOT NULL,
    PRIMARY KEY (file_id, blob_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_blob_refs_blob ON archive_blob_refs(blob_id);

  CREATE TABLE IF NOT EXISTS archive_attachments (
    file_key TEXT PRIMARY KEY,
    project_dir TEXT NOT NULL,
    session_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    blob_id INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_aattach_session ON archive_attachments(session_id);
  CREATE INDEX IF NOT EXISTS idx_aattach_blob ON archive_attachments(blob_id);

  CREATE TABLE IF NOT EXISTS index_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    project_dir TEXT NOT NULL,
    UNIQUE (session_id, project_dir)
  );
  CREATE INDEX IF NOT EXISTS idx_isessions_project ON index_sessions(project_dir);

  CREATE TABLE IF NOT EXISTS excerpts (
    chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session INTEGER NOT NULL,
    entry_uuid TEXT,
    role TEXT,
    content_text TEXT,
    timestamp TEXT,
    line_number INTEGER,
    part INTEGER NOT NULL DEFAULT 0,
    end_line INTEGER,
    text_start INTEGER,
    text_end INTEGER,
    text_format INTEGER,
    UNIQUE (session, line_number, part)
  );
  ${KEEP_PARTIAL_EXCERPTS_TRIGGER}
`;

/**
 * chunk_rows: every chunk with its session and project, those not converted yet included.
 * chunk_sessions: the sessions that have chunks.
 */
export function chunkViewsSql(withOld: boolean): string {
  const columns = ['entry_uuid', 'role', 'content_text', 'timestamp', 'line_number', 'part', 'end_line', 'text_start', 'text_end', 'text_format'];
  return `
    DROP VIEW IF EXISTS chunk_rows;
    CREATE VIEW chunk_rows AS
      SELECT e.chunk_id, s.session_id, s.project_dir, ${columns.map((c) => `e.${c}`).join(', ')}
      FROM excerpts e JOIN index_sessions s ON s.id = e.session
      ${withOld ? `UNION ALL SELECT chunk_id, session_id, project_dir, ${columns.join(', ')} FROM ${OLD_CHUNKS}` : ''};
    DROP VIEW IF EXISTS chunk_sessions;
    CREATE VIEW chunk_sessions AS
      SELECT s.session_id, s.project_dir FROM index_sessions s WHERE EXISTS (SELECT 1 FROM excerpts e WHERE e.session = s.id)
      ${withOld ? `OR EXISTS (SELECT 1 FROM ${OLD_CHUNKS} c WHERE c.session_id = s.session_id AND c.project_dir = s.project_dir)` : ''};`;
}

/** attachment_rows: every saved file, those not converted yet included (without their content). */
export function attachmentViewSql(withOld: boolean): string {
  const columns = 'file_key, project_dir, session_id, size, mtime_ms';
  return `
    DROP VIEW IF EXISTS attachment_rows;
    CREATE VIEW attachment_rows AS SELECT ${columns} FROM archive_attachments
      ${withOld ? `UNION ALL SELECT ${columns} FROM ${OLD_ATTACHMENTS}` : ''};`;
}

export const EXCERPT_VECTORS = 'excerpt_vectors';

/**
 * sqlite-vec table of the search index, created once the embedding size is known. Search filters
 * are columns of the vector table so that sqlite-vec applies them during the KNN instead of after
 * it. ts: milliseconds, -1 for a chunk without timestamp.
 */
export function createExcerptVectorsTable(dimensions: number): string {
  return `CREATE VIRTUAL TABLE ${EXCERPT_VECTORS} USING vec0 (
    chunk_id INTEGER PRIMARY KEY,
    project_dir TEXT PARTITION KEY,
    session INTEGER,
    has_user BOOLEAN,
    has_assistant BOOLEAN,
    ts INTEGER,
    embedding int8[${dimensions}] distance_metric=cosine
  );`;
}
