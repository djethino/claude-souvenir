import { createRequire as __souvenirCreateRequire } from 'module';
const require = __souvenirCreateRequire(import.meta.url);

// src/background-index.ts
import { readFileSync as readFileSync5, writeFileSync, writeSync, mkdirSync as mkdirSync2, unlinkSync, openSync as openSync2, closeSync as closeSync2 } from "fs";
import { join as join6 } from "path";
import { constants as constants2, setPriority } from "os";

// src/utils/paths.ts
import { homedir } from "os";
import { join } from "path";

// src/options.ts
import { isAbsolute } from "path";
var PROVIDERS = ["ollama", "openai"];
function option(key) {
  const value = process.env[`CLAUDE_PLUGIN_OPTION_${key}`]?.trim();
  return value ? value : void 0;
}
function readPluginOptions() {
  const provider = option("EMBEDDING_PROVIDER") ?? "ollama";
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`Invalid embedding_provider "${provider}": use ${PROVIDERS.join(" or ")}`);
  }
  const dimensionsText = option("EMBEDDING_DIMENSIONS");
  let embeddingDimensions;
  if (dimensionsText !== void 0) {
    embeddingDimensions = Number(dimensionsText);
    if (!Number.isInteger(embeddingDimensions) || embeddingDimensions <= 0) {
      throw new Error(`Invalid embedding_dimensions "${dimensionsText}": expected a positive integer`);
    }
  }
  const dbPath = option("DB_PATH");
  if (dbPath !== void 0 && !isAbsolute(dbPath)) {
    throw new Error(`Invalid db_path "${dbPath}": it must be an absolute path`);
  }
  return {
    embeddingProvider: provider,
    embeddingUrl: option("EMBEDDING_URL"),
    embeddingModel: option("EMBEDDING_MODEL"),
    embeddingDimensions,
    embeddingApiKey: option("EMBEDDING_API_KEY"),
    dbPath
  };
}

// src/utils/paths.ts
function getClaudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}
function getProjectsDir() {
  return join(getClaudeDir(), "projects");
}
function getSouvenirDir() {
  return join(getClaudeDir(), "ASymptOmatik", "souvenir");
}
function getDbPath() {
  return readPluginOptions().dbPath ?? join(getSouvenirDir(), "souvenir.db");
}
function cwdToProjectDir(cwd) {
  return cwd.replace(/[\\/]+$/, "").replace(/[^a-zA-Z0-9]/g, "-");
}
function isProjectPath(path, projectDir) {
  return cwdToProjectDir(path).toLowerCase() === projectDir.toLowerCase();
}
function getProjectTranscriptDir(projectDir) {
  return join(getProjectsDir(), projectDir);
}

// src/config.ts
import { existsSync } from "fs";
import { join as join2 } from "path";

// src/utils/logger.ts
var LEVELS = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3
};
var currentLevel = process.env.SOUVENIR_LOG_LEVEL || "warn";
function shouldLog(level) {
  return LEVELS[level] >= LEVELS[currentLevel];
}
function formatMessage(level, ...args) {
  const timestamp = (/* @__PURE__ */ new Date()).toISOString().slice(11, 23);
  const prefix = `[souvenir${timestamp} ${level.toUpperCase()}]`;
  const message = args.map((a) => typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a)).join(" ");
  return `${prefix} ${message}`;
}
var logger = {
  debug(...args) {
    if (shouldLog("debug")) console.error(formatMessage("debug", ...args));
  },
  info(...args) {
    if (shouldLog("info")) console.error(formatMessage("info", ...args));
  },
  warn(...args) {
    if (shouldLog("warn")) console.error(formatMessage("warn", ...args));
  },
  error(...args) {
    if (shouldLog("error")) console.error(formatMessage("error", ...args));
  },
  setLevel(level) {
    currentLevel = level;
  }
};

// src/config.ts
var PROVIDER_DEFAULTS = {
  ollama: { url: "http://localhost:11434", model: "embeddinggemma" },
  openai: { url: "https://api.openai.com/v1", model: "text-embedding-3-small" }
};
var _config = null;
function resolvePathToProject(path) {
  const projectDir = cwdToProjectDir(path);
  const projectPath2 = join2(getProjectsDir(), projectDir);
  if (existsSync(projectPath2)) {
    return projectDir;
  }
  return null;
}
function getConfig() {
  if (_config) return _config;
  const fromEnv = process.env.CLAUDE_PROJECT_DIR;
  const cwd = fromEnv || process.cwd();
  const options = readPluginOptions();
  const defaults = PROVIDER_DEFAULTS[options.embeddingProvider];
  const detectedProject = resolvePathToProject(cwd);
  const source = fromEnv ? "CLAUDE_PROJECT_DIR" : "working directory (CLAUDE_PROJECT_DIR not set)";
  if (detectedProject) {
    logger.info(`Current project from ${source}: ${detectedProject}`);
  } else {
    logger.info(`${source} "${cwd}" has no Claude Code history: no current project.`);
  }
  _config = {
    cwd,
    currentProject: detectedProject,
    embedding: {
      provider: options.embeddingProvider,
      url: (options.embeddingUrl ?? defaults.url).replace(/\/+$/, ""),
      model: options.embeddingModel ?? defaults.model,
      dimensions: options.embeddingDimensions,
      apiKey: options.embeddingApiKey
    }
  };
  return _config;
}

// src/embedding/models.ts
var REPRESENT_QUERY = "Represent this sentence for searching relevant passages: ";
var RETRIEVAL_TASK = "Given a web search query, retrieve relevant passages that answer the query";
var KNOWN_MODELS = [
  // google/embeddinggemma-2 and google/embeddinggemma-300m
  { match: "embeddinggemma", documentPrefix: "title: none | text: ", queryPrefix: "task: search result | query: " },
  // nomic-ai/nomic-embed-text-v1.5 and -v2-moe
  { match: "nomic-embed-text", documentPrefix: "search_document: ", queryPrefix: "search_query: " },
  // Snowflake/snowflake-arctic-embed-l-v2.0 (Ollama: snowflake-arctic-embed2)
  { match: "snowflake-arctic-embed2", documentPrefix: "", queryPrefix: "query: " },
  { match: "snowflake-arctic-embed-l-v2", documentPrefix: "", queryPrefix: "query: " },
  { match: "snowflake-arctic-embed-m-v2", documentPrefix: "", queryPrefix: "query: " },
  // Snowflake/snowflake-arctic-embed (v1), mixedbread-ai/mxbai-embed-large-v1, BAAI/bge-large-en-v1.5
  { match: "snowflake-arctic-embed", documentPrefix: "", queryPrefix: REPRESENT_QUERY },
  { match: "mxbai-embed-large", documentPrefix: "", queryPrefix: REPRESENT_QUERY },
  { match: "bge-large", documentPrefix: "", queryPrefix: REPRESENT_QUERY },
  // intfloat/multilingual-e5-large-instruct (space after "Query:")
  { match: "e5-large-instruct", documentPrefix: "", queryPrefix: `Instruct: ${RETRIEVAL_TASK}
Query: ` },
  // intfloat/multilingual-e5-* and e5-*-v2
  { match: "multilingual-e5", documentPrefix: "passage: ", queryPrefix: "query: " },
  { match: "e5-small", documentPrefix: "passage: ", queryPrefix: "query: " },
  { match: "e5-base", documentPrefix: "passage: ", queryPrefix: "query: " },
  { match: "e5-large", documentPrefix: "passage: ", queryPrefix: "query: " },
  // Qwen/Qwen3-Embedding-* (official template: no space after "Query:")
  { match: "qwen3-embedding", documentPrefix: "", queryPrefix: `Instruct: ${RETRIEVAL_TASK}
Query:` },
  // No prefixes
  { match: "bge-m3", documentPrefix: "", queryPrefix: "" },
  { match: "all-minilm", documentPrefix: "", queryPrefix: "" },
  { match: "granite-embedding", documentPrefix: "", queryPrefix: "" },
  { match: "paraphrase-multilingual", documentPrefix: "", queryPrefix: "" },
  { match: "text-embedding-3", documentPrefix: "", queryPrefix: "" }
];
function normalizeModelName(model) {
  const withoutTag = model.trim().toLowerCase().replace(/:[^/]*$/, "");
  return withoutTag.slice(withoutTag.lastIndexOf("/") + 1);
}
function findModelPrompts(model) {
  const name = normalizeModelName(model);
  return KNOWN_MODELS.find((m) => name.includes(m.match)) ?? null;
}

// src/embedding/provider.ts
function sameIdentity(a, b) {
  return a.provider === b.provider && a.model === b.model && a.dimensions === b.dimensions && a.documentPrefix === b.documentPrefix && a.queryPrefix === b.queryPrefix;
}
function describeIdentity(identity) {
  return `${identity.provider} (${identity.model}, ${identity.dimensions} dimensions)`;
}
var BaseEmbeddingProvider = class {
  constructor(settings, maxBatchSize) {
    this.settings = settings;
    this.maxBatchSize = maxBatchSize;
    this.name = `${settings.provider} (${settings.model})`;
    const prompts = findModelPrompts(settings.model);
    if (!prompts) {
      logger.warn(`No known input prefixes for model "${settings.model}": texts are embedded as is`);
    }
    this.documentPrefix = prompts?.documentPrefix ?? "";
    this.queryPrefix = prompts?.queryPrefix ?? "";
  }
  settings;
  maxBatchSize;
  name;
  ready = false;
  _identity = null;
  documentPrefix;
  queryPrefix;
  get identity() {
    if (!this._identity) {
      throw new Error(`Embedding provider ${this.name} is not initialized`);
    }
    return this._identity;
  }
  isReady() {
    return this.ready;
  }
  async initialize() {
    if (this.ready) return;
    await this.prepare();
    const [probe] = await this.request([this.queryPrefix + "dimension probe"]);
    if (this.settings.dimensions !== void 0 && probe.length !== this.settings.dimensions) {
      throw new Error(
        `${this.name} returned ${probe.length}-dimension vectors although embedding_dimensions is ${this.settings.dimensions}: this model or server does not support shortened vectors. Clear the embedding_dimensions option to use the native size.`
      );
    }
    this._identity = {
      provider: this.settings.provider,
      model: this.settings.model,
      dimensions: probe.length,
      documentPrefix: this.documentPrefix,
      queryPrefix: this.queryPrefix
    };
    this.ready = true;
    logger.info(`Embedding provider ready: ${describeIdentity(this._identity)}`);
  }
  async embed(texts) {
    if (!this.ready) await this.initialize();
    const results = [];
    for (let i = 0; i < texts.length; i += this.maxBatchSize) {
      const batch = texts.slice(i, i + this.maxBatchSize).map((t) => this.documentPrefix + t);
      results.push(...(await this.request(batch)).map((v) => new Float32Array(v)));
    }
    return results;
  }
  async embedQuery(text) {
    if (!this.ready) await this.initialize();
    const [vector] = await this.request([this.queryPrefix + text]);
    return new Float32Array(vector);
  }
  async dispose() {
    this.ready = false;
  }
};

// src/embedding/ollama.ts
var MAX_BATCH_SIZE = 64;
var REQUEST_TIMEOUT_MS = 12e4;
var OllamaEmbeddingProvider = class extends BaseEmbeddingProvider {
  constructor(settings) {
    super(settings, MAX_BATCH_SIZE);
  }
  async prepare() {
    logger.info(`Connecting to Ollama at ${this.settings.url}...`);
    const models = await this.listModels();
    if (models === null) {
      throw new Error(
        `Ollama is not running at ${this.settings.url}. Start it with "ollama serve" or install from https://ollama.com`
      );
    }
    const { model } = this.settings;
    if (!models.some((m) => m === model || m === `${model}:latest`)) {
      logger.info(`Model "${model}" not found. Pulling...`);
      await this.pullModel();
      logger.info(`Model "${model}" pulled successfully.`);
    }
  }
  /** Installed model names, or null when the server does not answer. */
  async listModels() {
    try {
      const response = await fetch(`${this.settings.url}/api/tags`, {
        signal: AbortSignal.timeout(5e3)
      });
      if (!response.ok) return null;
      const data = await response.json();
      return (data.models ?? []).map((m) => m.name);
    } catch {
      return null;
    }
  }
  async pullModel() {
    const { model } = this.settings;
    try {
      const response = await fetch(`${this.settings.url}/api/pull`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: model, stream: false }),
        signal: AbortSignal.timeout(6e5)
        // 10 min for pull
      });
      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Pull failed (${response.status}): ${errText}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Pull failed")) throw err;
      throw new Error(
        `Failed to pull model "${model}" from Ollama. Ensure Ollama is running and try manually: ollama pull ${model}
Error: ${err instanceof Error ? err.message : err}`
      );
    }
  }
  async request(texts, retries = 3) {
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const response = await fetch(`${this.settings.url}/api/embed`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: this.settings.model,
            input: texts,
            ...this.settings.dimensions !== void 0 && { dimensions: this.settings.dimensions }
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (!response.ok) {
          const errText = await response.text();
          if (response.status === 404 && attempt === 0) {
            logger.warn(`Model "${this.settings.model}" not loaded. Attempting pull...`);
            await this.pullModel();
            continue;
          }
          throw new Error(`Ollama embed API error (${response.status}): ${errText}`);
        }
        const data = await response.json();
        if (!data.embeddings || data.embeddings.length !== texts.length) {
          throw new Error(
            `Unexpected Ollama response: expected ${texts.length} embeddings, got ${data.embeddings?.length ?? 0}`
          );
        }
        return data.embeddings;
      } catch (err) {
        if (attempt === retries - 1) throw err;
        const isRetryable = err instanceof Error && (err.message.includes("ECONNREFUSED") || err.message.includes("ECONNRESET") || err.message.includes("timeout"));
        if (!isRetryable) throw err;
        const delay = Math.pow(2, attempt) * 1e3;
        logger.warn(`Ollama request failed, retrying in ${delay}ms:`, err);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw new Error("All retries exhausted");
  }
};

// src/embedding/openai.ts
var MAX_BATCH_SIZE2 = 100;
var OpenAIEmbeddingProvider = class extends BaseEmbeddingProvider {
  constructor(settings) {
    super(settings, MAX_BATCH_SIZE2);
  }
  async prepare() {
    logger.info(`Using OpenAI-compatible embeddings at ${this.settings.url} (model ${this.settings.model})`);
  }
  async request(texts, retries = 3) {
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const response = await fetch(`${this.settings.url}/embeddings`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...this.settings.apiKey && { Authorization: `Bearer ${this.settings.apiKey}` }
          },
          body: JSON.stringify({
            model: this.settings.model,
            input: texts,
            ...this.settings.dimensions !== void 0 && { dimensions: this.settings.dimensions }
          })
        });
        if (!response.ok) {
          const error = await response.text();
          if (response.status === 429 && attempt < retries - 1) {
            const delay = Math.pow(2, attempt) * 1e3;
            logger.warn(`Rate limited, retrying in ${delay}ms...`);
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          const hint = response.status === 401 || response.status === 403 ? " Check the embedding_api_key option." : "";
          throw new Error(`Embedding API error at ${this.settings.url} (${response.status}): ${error}${hint}`);
        }
        const data = await response.json();
        if (!Array.isArray(data.data) || data.data.length !== texts.length) {
          throw new Error(
            `Unexpected embedding API response: expected ${texts.length} embeddings, got ${data.data?.length ?? 0}`
          );
        }
        return data.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
      } catch (err) {
        if (attempt === retries - 1) throw err;
        const delay = Math.pow(2, attempt) * 1e3;
        logger.warn(`API error, retrying in ${delay}ms:`, err);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw new Error("All retries exhausted");
  }
};

// src/tools/helpers.ts
function createEmbeddingProvider(config) {
  switch (config.embedding.provider) {
    case "ollama":
      return new OllamaEmbeddingProvider(config.embedding);
    case "openai":
      return new OpenAIEmbeddingProvider(config.embedding);
  }
}

// src/utils/serial.ts
function serialized(fn) {
  let queue = Promise.resolve();
  return (...args) => {
    const run2 = queue.then(() => fn(...args));
    queue = run2.catch(() => {
    });
    return run2;
  };
}

// src/archive/store.ts
import { inflateRawSync as inflateRawSync2 } from "zlib";

// src/db/store.ts
import { isAbsolute as isAbsolute2, relative, sep } from "path";

// src/db/schema.ts
var SCHEMA_VERSION = 6;
var CHUNKS_UNIQUE_KEY = "UNIQUE(session_id, project_dir, line_number, part)";
function chunksTableSql(name) {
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
var SCHEMA_5_TABLES = `
  CREATE TABLE IF NOT EXISTS metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  ${chunksTableSql("chunks")}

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
var LEGACY_VEC_TABLE = "vec_chunks";
var CHUNK_VECTORS = "chunk_vectors";
function createChunkVectorsTable(dimensions) {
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
var OLD_LINES = "old_transcript_lines";
var OLD_ATTACHMENTS = "old_transcript_attachments";
var OLD_CHUNKS = "old_chunks";
var KEEP_PARTIAL_EXCERPTS = "keep_partial_excerpts";
var OLD_KEEP_PARTIAL_EXCERPTS = "keep_partial_excerpts_old";
var KEPT = "souvenir: the excerpts of a partial session are the only copy of it and are never deleted (only souvenir_projects clean, confirmed, removes a project)";
var KEEP_PARTIAL_EXCERPTS_TRIGGER = `
  CREATE TRIGGER IF NOT EXISTS ${KEEP_PARTIAL_EXCERPTS} BEFORE DELETE ON excerpts
  WHEN OLD.content_text IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM index_sessions s JOIN archive_files f ON f.session_id = s.session_id AND f.project_dir = s.project_dir WHERE s.id = OLD.session)
  BEGIN
    SELECT RAISE(ABORT, '${KEPT}');
  END;`;
var OLD_KEEP_PARTIAL_TRIGGER = `
  CREATE TRIGGER IF NOT EXISTS ${OLD_KEEP_PARTIAL_EXCERPTS} BEFORE DELETE ON ${OLD_CHUNKS}
  WHEN OLD.content_text IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM archive_files f WHERE f.session_id = OLD.session_id AND f.project_dir = OLD.project_dir)
    AND NOT EXISTS (SELECT 1 FROM excerpts e WHERE e.chunk_id = OLD.chunk_id AND e.content_text = OLD.content_text)
  BEGIN
    SELECT RAISE(ABORT, '${KEPT}');
  END;`;
var COMPACT_TABLES = `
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
function chunkViewsSql(withOld) {
  const columns = ["entry_uuid", "role", "content_text", "timestamp", "line_number", "part", "end_line", "text_start", "text_end", "text_format"];
  return `
    DROP VIEW IF EXISTS chunk_rows;
    CREATE VIEW chunk_rows AS
      SELECT e.chunk_id, s.session_id, s.project_dir, ${columns.map((c) => `e.${c}`).join(", ")}
      FROM excerpts e JOIN index_sessions s ON s.id = e.session
      ${withOld ? `UNION ALL SELECT chunk_id, session_id, project_dir, ${columns.join(", ")} FROM ${OLD_CHUNKS}` : ""};
    DROP VIEW IF EXISTS chunk_sessions;
    CREATE VIEW chunk_sessions AS
      SELECT s.session_id, s.project_dir FROM index_sessions s WHERE EXISTS (SELECT 1 FROM excerpts e WHERE e.session = s.id)
      ${withOld ? `OR EXISTS (SELECT 1 FROM ${OLD_CHUNKS} c WHERE c.session_id = s.session_id AND c.project_dir = s.project_dir)` : ""};`;
}
function attachmentViewSql(withOld) {
  const columns = "file_key, project_dir, session_id, size, mtime_ms";
  return `
    DROP VIEW IF EXISTS attachment_rows;
    CREATE VIEW attachment_rows AS SELECT ${columns} FROM archive_attachments
      ${withOld ? `UNION ALL SELECT ${columns} FROM ${OLD_ATTACHMENTS}` : ""};`;
}
var EXCERPT_VECTORS = "excerpt_vectors";
function createExcerptVectorsTable(dimensions) {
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

// src/db/compact.ts
import { setTimeout as sleep } from "timers/promises";
import { inflateRawSync } from "zlib";

// src/archive/blocks.ts
import { createHash } from "crypto";
import { brotliCompressSync, brotliDecompressSync, constants } from "zlib";

// src/db/sqlite.ts
import { createRequire } from "module";
import { existsSync as existsSync2, mkdirSync } from "fs";
import { dirname } from "path";
import { fileURLToPath } from "url";
var MIN_NODE = [22, 13];
var VEC_BINARIES = {
  "win32-x64": "windows-x64/vec0.dll",
  "linux-x64": "linux-x64/vec0.so",
  "darwin-x64": "darwin-x64/vec0.dylib",
  "darwin-arm64": "darwin-arm64/vec0.dylib"
};
function assertNodeVersion() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < MIN_NODE[0] || major === MIN_NODE[0] && minor < MIN_NODE[1]) {
    throw new Error(
      `souvenir requires Node.js >= ${MIN_NODE.join(".")} (built-in node:sqlite), found ${process.versions.node}`
    );
  }
}
function sqliteVecPath() {
  const platform = `${process.platform}-${process.arch}`;
  const relative4 = VEC_BINARIES[platform];
  if (!relative4) {
    throw new Error(
      `souvenir: no sqlite-vec binary for ${platform} (supported: ${Object.keys(VEC_BINARIES).join(", ")})`
    );
  }
  const path = fileURLToPath(new URL(`../vendor/sqlite-vec/bin/${relative4}`, import.meta.url));
  if (!existsSync2(path)) {
    throw new Error(`souvenir: sqlite-vec binary missing at ${path}`);
  }
  return path;
}
function sqlite() {
  assertNodeVersion();
  return createRequire(import.meta.url)("node:sqlite");
}
function openDatabase(dbPath, label) {
  const { DatabaseSync } = sqlite();
  const dir = dirname(dbPath);
  if (!existsSync2(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  logger.info(`Opening ${label} database at ${dbPath}`);
  const db = new DatabaseSync(dbPath, { allowExtension: true });
  try {
    configure(db, label);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}
function configure(db, label) {
  db.loadExtension(sqliteVecPath());
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA journal_size_limit = 67108864");
  const { auto_vacuum: autoVacuum } = db.prepare("PRAGMA auto_vacuum").get();
  if (autoVacuum !== 2) {
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    db.exec("VACUUM");
    logger.info(`${label} database: enabled incremental auto_vacuum (one-time migration)`);
  }
}
function inTransaction(db, fn, mode = "write") {
  db.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    rollback(db);
    throw err;
  }
}
function rollback(db) {
  try {
    db.exec("ROLLBACK");
  } catch (err) {
    if (!(err instanceof Error && /no transaction is active/i.test(err.message))) throw err;
  }
}
function getRow(db, sql, ...params) {
  return db.prepare(sql).get(...params) ?? null;
}
function allRows(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}
var statementsInUse = /* @__PURE__ */ new Set();
function* iterateRows(db, sql, ...params) {
  const statement = db.prepare(sql);
  statementsInUse.add(statement);
  try {
    for (const row of statement.iterate(...params)) yield row;
  } finally {
    statementsInUse.delete(statement);
  }
}

// src/archive/blocks.ts
var BLOCK_FORMAT = 1;
var PREFIX_BYTES = 5;
var BLOCK_BYTES = 256 * 1024;
var MAX_OPEN_BLOCKS = 32;
var HASH_BYTES = 16;
var BASE64_TEXT = /[A-Za-z0-9+/]{1024,}={0,2}/g;
function brotli(data, quality) {
  return brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
}
function prepareBlob(content) {
  const hash = createHash("sha256").update(content).digest().subarray(0, HASH_BYTES);
  const compressed = brotli(content, 4);
  const packed = compressed.length < content.length * 0.97;
  return { hash, size: content.length, packed, data: packed ? compressed : content };
}
var BlockBuilder = class {
  constructor(firstLine) {
    this.firstLine = firstLine;
  }
  firstLine;
  header = [];
  body = [];
  bodyBytes = 0;
  lines = 0;
  get size() {
    return this.header.length + this.bodyBytes;
  }
  number(value) {
    while (value > 127) {
      this.header.push(value & 127 | 128);
      value = Math.floor(value / 128);
    }
    this.header.push(value);
  }
  add(line, images) {
    const kept = [];
    const gaps = [];
    let at = 0;
    for (const image of images) {
      kept.push(line.subarray(at, image.start));
      gaps.push(image.start - at);
      at = image.start + image.length;
    }
    kept.push(line.subarray(at));
    const bytes = kept.reduce((sum, part) => sum + part.length, 0);
    this.number(bytes);
    this.number(images.length);
    images.forEach((image, i) => {
      this.number(gaps[i]);
      this.header.push(...image.hash);
    });
    this.body.push(...kept);
    this.bodyBytes += bytes;
    this.lines++;
  }
  build() {
    const data = packBlock([Buffer.from(this.header)], this.body);
    return { firstLine: this.firstLine, lastLine: this.firstLine + this.lines - 1, size: this.size, data };
  }
};
function packBlock(headers, bodies) {
  const prefix = Buffer.alloc(PREFIX_BYTES);
  prefix.writeUInt8(BLOCK_FORMAT, 0);
  prefix.writeUInt32LE(headers.reduce((sum, h) => sum + h.length, 0), 1);
  return brotli(Buffer.concat([prefix, ...headers, ...bodies]), 5);
}
function unpackBlock(data) {
  const content = brotliDecompressSync(data);
  if (content[0] !== BLOCK_FORMAT) {
    throw new Error(`souvenir: archive block of format ${content[0]}, written by a newer souvenir (restart Claude Code)`);
  }
  const bodyAt = PREFIX_BYTES + content.readUInt32LE(1);
  return { header: content.subarray(PREFIX_BYTES, bodyAt), body: content.subarray(bodyAt) };
}
function prepareLines(firstLine, lines) {
  const blobs = /* @__PURE__ */ new Map();
  const blocks = [];
  const known = /* @__PURE__ */ new Map();
  let builder = null;
  lines.forEach((line, i) => {
    builder ??= new BlockBuilder(firstLine + i);
    const images = [];
    for (const match of line.toString("latin1").matchAll(BASE64_TEXT)) {
      const text = match[0];
      if (text.length % 4 !== 0) continue;
      let hash = known.get(text);
      if (!hash) {
        const content = Buffer.from(text, "base64");
        if (content.toString("base64") !== text) continue;
        const blob = prepareBlob(content);
        hash = blob.hash;
        known.set(text, hash);
        blobs.set(hash.toString("hex"), blob);
      }
      images.push({ start: match.index, length: text.length, hash });
    }
    builder.add(line, images);
    if (builder.size >= BLOCK_BYTES) {
      blocks.push(builder.build());
      builder = null;
    }
  });
  if (builder) blocks.push(builder.build());
  return { blocks, blobs };
}
function storeBlob(db, blob) {
  db.prepare("INSERT OR IGNORE INTO archive_blobs (hash, size, packed, data) VALUES (?, ?, ?, ?)").run(blob.hash, blob.size, blob.packed ? 1 : 0, blob.data);
  return getRow(db, "SELECT blob_id FROM archive_blobs WHERE hash = ?", blob.hash).blob_id;
}
function unpackBlob(row) {
  return row.packed ? brotliDecompressSync(row.data) : Buffer.from(row.data);
}
function readBlob(db, blobId) {
  const row = getRow(db, "SELECT packed, data FROM archive_blobs WHERE blob_id = ?", blobId);
  if (!row) throw new Error(`souvenir: archived content ${blobId} is missing from the database`);
  return unpackBlob(row);
}
function releaseBlobs(db, blobIds) {
  const remove = db.prepare(`DELETE FROM archive_blobs WHERE blob_id = ?
    AND NOT EXISTS (SELECT 1 FROM archive_blob_refs r WHERE r.blob_id = archive_blobs.blob_id)
    AND NOT EXISTS (SELECT 1 FROM archive_attachments a WHERE a.blob_id = archive_blobs.blob_id)`);
  for (const id of blobIds) remove.run(id);
}
function writeLines(db, fileId, prepared) {
  const addRef = db.prepare("INSERT OR IGNORE INTO archive_blob_refs (file_id, blob_id) VALUES (?, ?)");
  for (const blob of prepared.blobs.values()) addRef.run(fileId, storeBlob(db, blob));
  const addBlock = db.prepare("INSERT INTO archive_blocks (file_id, first_line, last_line, size, data) VALUES (?, ?, ?, ?, ?)");
  for (const block of prepared.blocks) addBlock.run(fileId, block.firstLine, block.lastLine, block.size, block.data);
}
function appendLines(db, fileId, prepared) {
  if (prepared.blocks[0]?.size >= BLOCK_BYTES) joinOpenBlocks(db, fileId, true);
  writeLines(db, fileId, prepared);
  joinOpenBlocks(db, fileId, false);
}
function joinOpenBlocks(db, fileId, fullBlockNext) {
  const last = allRows(
    db,
    "SELECT first_line, last_line, size FROM archive_blocks WHERE file_id = ? ORDER BY first_line DESC LIMIT ?",
    fileId,
    MAX_OPEN_BLOCKS
  );
  const open = [];
  let size = 0;
  for (const block of last) {
    if (block.size >= BLOCK_BYTES || open.length > 0 && open[0].first_line !== block.last_line + 1) break;
    open.unshift(block);
    size += block.size;
    if (size >= BLOCK_BYTES) break;
  }
  if (open.length < 2 || !fullBlockNext && size < BLOCK_BYTES && open.length < MAX_OPEN_BLOCKS) return;
  const read = db.prepare("SELECT data FROM archive_blocks WHERE file_id = ? AND first_line = ?");
  const parts = open.map((b) => unpackBlock(read.get(fileId, b.first_line).data));
  const data = packBlock(parts.map((p) => p.header), parts.map((p) => p.body));
  const { first_line: first } = open[0];
  const { last_line: end } = open[open.length - 1];
  db.prepare("DELETE FROM archive_blocks WHERE file_id = ? AND first_line BETWEEN ? AND ?").run(fileId, first, end);
  db.prepare("INSERT INTO archive_blocks (file_id, first_line, last_line, size, data) VALUES (?, ?, ?, ?, ?)").run(fileId, first, end, size, data);
}
function readBlockLines(db, fileId, fromLine) {
  const row = getRow(
    db,
    "SELECT first_line, last_line, data FROM archive_blocks WHERE file_id = ? AND first_line <= ? ORDER BY first_line DESC LIMIT 1",
    fileId,
    fromLine
  );
  if (!row || row.last_line < fromLine) return null;
  const { header, body } = unpackBlock(row.data);
  let at = 0;
  const number = () => {
    let value = 0;
    for (let factor = 1; ; factor *= 128) {
      const byte = header[at++];
      value += (byte & 127) * factor;
      if (byte < 128) return value;
    }
  };
  const findBlob = db.prepare("SELECT packed, data FROM archive_blobs WHERE hash = ?");
  const lines = [];
  let start = 0;
  for (let lineNumber = row.first_line; lineNumber <= row.last_line; lineNumber++) {
    const from = start;
    const to = start += number();
    const images = Array.from({ length: number() }, () => {
      const gap = number();
      const hash = header.subarray(at, at += HASH_BYTES);
      return { gap, hash };
    });
    if (lineNumber < fromLine) continue;
    lines.push({
      lineNumber,
      line: () => {
        if (images.length === 0) return body.subarray(from, to);
        const parts = [];
        let next = from;
        for (const { gap, hash } of images) {
          const blob = findBlob.get(hash);
          if (!blob) throw new Error(`souvenir: an image of archived line ${lineNumber} is missing from the database`);
          parts.push(body.subarray(next, next += gap), Buffer.from(unpackBlob(blob).toString("base64"), "latin1"));
        }
        parts.push(body.subarray(next, to));
        return Buffer.concat(parts);
      }
    });
  }
  return lines;
}
function deleteLines(db, fileId) {
  const blobs = allRows(db, "SELECT blob_id FROM archive_blob_refs WHERE file_id = ?", fileId);
  db.prepare("DELETE FROM archive_blob_refs WHERE file_id = ?").run(fileId);
  db.prepare("DELETE FROM archive_blocks WHERE file_id = ?").run(fileId);
  releaseBlobs(db, blobs.map((b) => b.blob_id));
}

// src/db/identity.ts
var IDENTITY_KEY = "embedding_identity";
var LEGACY_PREFIXES = {
  ollama: { documentPrefix: "title: none | text: ", queryPrefix: "task: search result | query: " },
  openai: { documentPrefix: "", queryPrefix: "" }
};
var IndexMismatchError = class extends Error {
};
function getStoredIdentity(db) {
  const row = getRow(db, "SELECT value FROM metadata WHERE key = ?", IDENTITY_KEY);
  return row ? JSON.parse(row.value) : null;
}
function setStoredIdentity(db, identity) {
  db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)").run(IDENTITY_KEY, JSON.stringify(identity));
}
function migrateLegacyIdentity(db) {
  if (!getStoredIdentity(db)) {
    const name = getRow(db, "SELECT value FROM metadata WHERE key = ?", "embedding_provider")?.value;
    const dims = getRow(db, "SELECT value FROM metadata WHERE key = ?", "embedding_dimensions")?.value;
    const match = name?.match(/^(ollama|openai) \((.+)\)$/);
    if (match && dims) {
      const provider = match[1];
      setStoredIdentity(db, { provider, model: match[2], dimensions: Number(dims), ...LEGACY_PREFIXES[provider] });
    }
  }
  db.prepare("DELETE FROM metadata WHERE key IN ('embedding_provider', 'embedding_dimensions')").run();
}
function assertSameIdentity(stored, current, label, rebuildHint) {
  if (!stored || sameIdentity(stored, current)) return;
  throw new IndexMismatchError(
    `The ${label} index was built with ${describeIdentity(stored)}, but the current embedding settings give ${describeIdentity(current)}. Vectors from different models cannot be compared. Either restore the previous embedding settings (/plugin configure asymptomatik-souvenir), or ${rebuildHint}.`
  );
}
function tableExists(db, table) {
  return getRow(db, "SELECT 1 AS found FROM sqlite_master WHERE name = ? AND type = 'table'", table) !== null;
}
function deleteOrphanVectors(db, vectorTable, chunkTable) {
  const ids = db.prepare(`SELECT chunk_id FROM ${vectorTable}`).all();
  const chunkExists = db.prepare(`SELECT 1 FROM ${chunkTable} WHERE chunk_id = ?`);
  const remove = db.prepare(`DELETE FROM ${vectorTable} WHERE chunk_id = ?`);
  let removed = 0;
  for (const { chunk_id } of ids) {
    if (!chunkExists.get(chunk_id)) {
      remove.run(BigInt(chunk_id));
      removed++;
    }
  }
  return removed;
}
function vectorTableDimensions(db, table) {
  const sql = getRow(db, "SELECT sql FROM sqlite_master WHERE name = ? AND type = 'table'", table)?.sql;
  const match = sql?.match(/float\[(\d+)\]/i);
  if (!match) {
    throw new Error(`Cannot read the vector size of table ${table}`);
  }
  return Number(match[1]);
}

// src/db/vectors.ts
function quantize(vector) {
  let max = 0;
  for (const x of vector) max = Math.max(max, Math.abs(x));
  const scaled = new Int8Array(vector.length);
  if (max > 0) for (let i = 0; i < vector.length; i++) scaled[i] = Math.round(vector[i] / max * 127);
  return new Uint8Array(scaled.buffer);
}
function timestampMs(timestamp) {
  const ms = timestamp ? Date.parse(timestamp) : NaN;
  return Number.isFinite(ms) ? ms : -1;
}

// src/db/compact.ts
var BATCH_BYTES = 4 * 1024 * 1024;
var BATCH_LINES = 1e3;
var BATCH_CHUNKS = 1e3;
var RECLAIM_STEP_MS = 250;
var RECLAIM_STEP_PAGES = 1e3;
var PAUSE_MS = 120;
var RECLAIM_BYTES = 64 * 1024 * 1024;
var RESTART_MESSAGE = "souvenir was updated: restart Claude Code to use it in this session";
var GUARDED_NAMES = ["transcript_files", "transcript_lines", "transcript_attachments", "chunks"];
function hasOldTables(db) {
  return tableExists(db, "chunks");
}
function guardOldNames(db) {
  for (const name of GUARDED_NAMES) db.exec(`CREATE VIEW IF NOT EXISTS ${name} AS SELECT * FROM "${RESTART_MESSAGE}"`);
}
function switchToCompactStorage(db) {
  const switched = inTransaction(db, () => {
    const old = tableExists(db, "chunks");
    if (old) {
      db.exec(`DROP TRIGGER IF EXISTS ${KEEP_PARTIAL_EXCERPTS}`);
      db.exec(`ALTER TABLE transcript_lines RENAME TO ${OLD_LINES}`);
      db.exec(`ALTER TABLE transcript_attachments RENAME TO ${OLD_ATTACHMENTS}`);
      db.exec(`ALTER TABLE chunks RENAME TO ${OLD_CHUNKS}`);
      db.exec("DROP INDEX IF EXISTS idx_chunks_role");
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
  if (switched) logger.info("Compact storage: old tables set aside, conversion goes on in the background");
}
function setViews(db) {
  db.exec(chunkViewsSql(tableExists(db, OLD_CHUNKS)));
  db.exec(attachmentViewSql(tableExists(db, OLD_ATTACHMENTS)));
}
function isConverted(db) {
  return ![OLD_LINES, OLD_ATTACHMENTS, OLD_CHUNKS].some((table) => tableExists(db, table));
}
function pragma(db, name) {
  return Object.values(getRow(db, `PRAGMA ${name}`))[0];
}
function freeBytes(db) {
  return pragma(db, "freelist_count") * pragma(db, "page_size");
}
async function compactStorage(db, options) {
  const converted = isConverted(db);
  if (converted && freeBytes(db) < RECLAIM_BYTES) return true;
  const more = () => Date.now() < options.deadline && !options.signal?.aborted;
  const steps = [
    [OLD_LINES, convertLines],
    [OLD_ATTACHMENTS, convertAttachments],
    [OLD_CHUNKS, convertChunks]
  ];
  for (const [table, convertBatch] of steps) {
    const started = Date.now();
    while (tableExists(db, table)) {
      if (!more()) return false;
      try {
        if (!convertBatch(db)) dropConverted(db, table);
      } catch (err) {
        if (!(err instanceof Error && /no such table/i.test(err.message)) || tableExists(db, table)) throw err;
      }
      await sleep(PAUSE_MS);
    }
    if (!converted) logger.info(`Compact storage: ${table} done (${Date.now() - started} ms in this run)`);
  }
  return reclaimSpace(db, more);
}
function dropConverted(db, table) {
  inTransaction(db, () => {
    if (!tableExists(db, table)) return;
    if (getRow(db, `SELECT 1 FROM ${table} LIMIT 1`)) return;
    db.exec(`DROP TABLE ${table}`);
    if (table === OLD_CHUNKS && tableExists(db, CHUNK_VECTORS)) db.exec(`DROP TABLE ${CHUNK_VECTORS}`);
    setViews(db);
  });
}
function takeOldRows(deleted, expected) {
  if (Number(deleted) !== expected) throw new BatchTaken();
}
var BatchTaken = class extends Error {
};
function inBatch(db, write) {
  try {
    inTransaction(db, write);
  } catch (err) {
    if (!(err instanceof BatchTaken)) throw err;
  }
}
function convertLines(db) {
  const next = getRow(db, `SELECT file_key FROM ${OLD_LINES} ORDER BY file_key LIMIT 1`);
  if (!next) return false;
  const file = getRow(db, "SELECT file_id FROM archive_files WHERE file_key = ?", next.file_key);
  if (!file) throw new Error(`souvenir: archived lines of ${next.file_key} belong to no transcript: left as they are`);
  const rows = allRows(
    db,
    `SELECT line_number, data FROM ${OLD_LINES} WHERE file_key = ? ORDER BY line_number LIMIT ?`,
    next.file_key,
    BATCH_LINES
  );
  if (rows.length === 0) return true;
  const first = rows[0].line_number;
  const lines = [];
  let bytes = 0;
  for (const row of rows) {
    if (row.line_number !== first + lines.length || bytes >= BATCH_BYTES) break;
    const line = inflateRawSync(row.data);
    lines.push(line);
    bytes += line.length;
  }
  const prepared = prepareLines(first, lines);
  inBatch(db, () => {
    takeOldRows(db.prepare(`DELETE FROM ${OLD_LINES} WHERE file_key = ? AND line_number BETWEEN ? AND ?`).run(next.file_key, first, first + lines.length - 1).changes, lines.length);
    writeLines(db, file.file_id, prepared);
    for (let i = 0; i < lines.length; ) {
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
function convertAttachments(db) {
  const keys = allRows(db, `SELECT file_key FROM ${OLD_ATTACHMENTS} LIMIT 20`);
  for (const { file_key } of keys) {
    const row = getRow(
      db,
      `SELECT * FROM ${OLD_ATTACHMENTS} WHERE file_key = ?`,
      file_key
    );
    if (!row) continue;
    const content = inflateRawSync(row.data);
    const blob = prepareBlob(content);
    inBatch(db, () => {
      takeOldRows(db.prepare(`DELETE FROM ${OLD_ATTACHMENTS} WHERE file_key = ?`).run(file_key).changes, 1);
      const blobId = storeBlob(db, blob);
      if (!readBlob(db, blobId).equals(content)) throw new Error(`souvenir: ${file_key} differs once converted: nothing changed`);
      db.prepare("INSERT INTO archive_attachments (file_key, project_dir, session_id, size, mtime_ms, blob_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(file_key, row.project_dir, row.session_id, row.size, row.mtime_ms, blobId, row.updated_at);
    });
  }
  return keys.length > 0;
}
var EXCERPT_COLUMNS = ["entry_uuid", "role", "content_text", "timestamp", "line_number", "part", "end_line", "text_start", "text_end", "text_format"];
function convertChunks(db) {
  const ids = allRows(db, `SELECT chunk_id FROM ${OLD_CHUNKS} ORDER BY chunk_id LIMIT ?`, BATCH_CHUNKS);
  if (ids.length === 0) return false;
  const range = [ids[0].chunk_id, ids[ids.length - 1].chunk_id];
  const hasVectors = tableExists(db, CHUNK_VECTORS) && tableExists(db, EXCERPT_VECTORS);
  inBatch(db, () => {
    const inserted = db.prepare(`INSERT INTO excerpts (chunk_id, session, ${EXCERPT_COLUMNS.join(", ")})
      SELECT c.chunk_id, s.id, ${EXCERPT_COLUMNS.map((c) => `c.${c}`).join(", ")}
      FROM ${OLD_CHUNKS} c JOIN index_sessions s ON s.session_id = c.session_id AND s.project_dir = c.project_dir
      WHERE c.chunk_id BETWEEN ? AND ?`).run(...range).changes;
    takeOldRows(inserted, ids.length);
    const same = getRow(db, `SELECT COUNT(*) AS n FROM ${OLD_CHUNKS} c
      JOIN excerpts e ON e.chunk_id = c.chunk_id
      JOIN index_sessions s ON s.id = e.session AND s.session_id = c.session_id AND s.project_dir = c.project_dir
      WHERE c.chunk_id BETWEEN ? AND ? AND ${EXCERPT_COLUMNS.map((c) => `e.${c} IS c.${c}`).join(" AND ")}`, ...range).n;
    if (same !== ids.length) throw new Error(`souvenir: chunks ${range.join("-")} differ once converted: nothing changed`);
    if (hasVectors) {
      const oldVector = db.prepare(`SELECT has_user, has_assistant, timestamp, project_dir, embedding FROM ${CHUNK_VECTORS} WHERE chunk_id = ?`);
      const session = db.prepare("SELECT session FROM excerpts WHERE chunk_id = ?");
      const insert = db.prepare(`INSERT INTO ${EXCERPT_VECTORS} (chunk_id, project_dir, session, has_user, has_assistant, ts, embedding) VALUES (?, ?, ?, ?, ?, ?, vec_int8(?))`);
      for (const { chunk_id } of ids) {
        const id = BigInt(chunk_id);
        const v = oldVector.get(id);
        if (!v) continue;
        const vector = new Float32Array(v.embedding.slice().buffer);
        insert.run(
          id,
          v.project_dir,
          BigInt(session.get(chunk_id).session),
          BigInt(v.has_user),
          BigInt(v.has_assistant),
          BigInt(timestampMs(v.timestamp)),
          quantize(vector)
        );
      }
    }
    takeOldRows(db.prepare(`DELETE FROM ${OLD_CHUNKS} WHERE chunk_id BETWEEN ? AND ?`).run(...range).changes, ids.length);
  });
  return true;
}
async function reclaimSpace(db, more) {
  const started = Date.now();
  const before = freeBytes(db);
  if (before < RECLAIM_BYTES) return true;
  for (let free = pragma(db, "freelist_count"); free > 0; ) {
    if (!more()) return false;
    inTransaction(db, () => {
      const stepEnd = Date.now() + RECLAIM_STEP_MS;
      for (const _page of iterateRows(db, `PRAGMA incremental_vacuum(${RECLAIM_STEP_PAGES})`)) {
        if (Date.now() >= stepEnd) break;
      }
    });
    const left = pragma(db, "freelist_count");
    if (left >= free) break;
    free = left;
    await sleep(PAUSE_MS);
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  logger.info(`Compact storage: ${Math.round((before - freeBytes(db)) / 1024 ** 2)} MB given back in ${Date.now() - started} ms`);
  return freeBytes(db) < RECLAIM_BYTES;
}

// src/db/store.ts
var _db = null;
var REBUILD_HINT = 'rebuild it with souvenir_index action="rebuild" project="all" (re-embeds every indexed chunk)';
var PENDING_VECTORS_KEY = "pending_vectors:";
var INDEXED_KEY = "indexed:";
function getDb() {
  if (_db) return _db;
  const db = openDatabase(getDbPath(), "transcripts");
  try {
    if (!isUpToDate(db)) {
      if (hasOldTables(db)) upgradeToSchema5(db);
      switchToCompactStorage(db);
      markIndexedBeforeUpgrade(db);
      db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)").run(
        "schema_version",
        String(SCHEMA_VERSION)
      );
    }
  } catch (err) {
    db.close();
    throw err;
  }
  _db = db;
  logger.info("Database initialized");
  return db;
}
function isUpToDate(db) {
  return tableExists(db, "metadata") && !hasOldTables(db) && getRow(db, "SELECT value FROM metadata WHERE key = 'schema_version'")?.value === String(SCHEMA_VERSION);
}
function upgradeToSchema5(db) {
  try {
    db.exec(SCHEMA_5_TABLES);
    migrateLegacyIdentity(db);
    migrateLegacyVectors(db);
    migrateChunksTable(db);
    migrateIndexStateKeys(db);
  } catch (err) {
    if (hasOldTables(db)) throw err;
  }
}
function legacyChunkSpeakers(role, contentText) {
  if (role === "turn") return { hasUser: 1n, hasAssistant: contentText.includes("\nASSISTANT: ") ? 1n : 0n };
  if (role === "assistant") return { hasUser: 0n, hasAssistant: 1n };
  return { hasUser: 0n, hasAssistant: 0n };
}
function migrateLegacyVectors(db) {
  if (!tableExists(db, LEGACY_VEC_TABLE)) return;
  const started = Date.now();
  let moved = 0;
  const migrated = inTransaction(db, () => {
    if (!tableExists(db, LEGACY_VEC_TABLE)) return false;
    const legacyDims = vectorTableDimensions(db, LEGACY_VEC_TABLE);
    const currentDims = tableExists(db, CHUNK_VECTORS) ? vectorTableDimensions(db, CHUNK_VECTORS) : null;
    if (currentDims !== null && currentDims !== legacyDims) {
      logger.warn(`Dropping ${LEGACY_VEC_TABLE} (${legacyDims}d): incompatible with ${CHUNK_VECTORS} (${currentDims}d)`);
    } else {
      if (currentDims === null) db.exec(createChunkVectorsTable(legacyDims));
      const page = db.prepare("SELECT chunk_id, project_dir, session_id, role, timestamp, content_text FROM chunks WHERE chunk_id > ? ORDER BY chunk_id LIMIT 5000");
      const legacyVector = db.prepare(`SELECT embedding FROM ${LEGACY_VEC_TABLE} WHERE chunk_id = ?`);
      const alreadyMoved = db.prepare(`SELECT chunk_id FROM ${CHUNK_VECTORS} WHERE chunk_id = ?`);
      const insert = db.prepare(`INSERT INTO ${CHUNK_VECTORS} (chunk_id, project_dir, session_id, role, has_user, has_assistant, timestamp, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (let last = 0; ; ) {
        const rows = page.all(last);
        if (rows.length === 0) break;
        for (const r of rows) {
          const id = BigInt(r.chunk_id);
          const vector = legacyVector.get(id);
          if (!vector || alreadyMoved.get(id)) continue;
          const { hasUser, hasAssistant } = legacyChunkSpeakers(r.role, r.content_text);
          insert.run(id, r.project_dir, r.session_id, r.role ?? "", hasUser, hasAssistant, r.timestamp ?? "", vector.embedding);
          moved++;
        }
        last = rows[rows.length - 1].chunk_id;
      }
      const orphans = deleteOrphanVectors(db, CHUNK_VECTORS, "chunks");
      if (orphans > 0) logger.info(`Deleted ${orphans} vectors of chunks that no longer exist`);
    }
    db.exec(`DROP TABLE ${LEGACY_VEC_TABLE}`);
    return true;
  });
  if (!migrated) return;
  db.exec("PRAGMA incremental_vacuum");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  logger.info(`Moved ${moved} vectors from ${LEGACY_VEC_TABLE} to ${CHUNK_VECTORS} in ${Date.now() - started} ms`);
}
function migrateChunksTable(db) {
  const current = () => getRow(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunks'")?.sql.includes(CHUNKS_UNIQUE_KEY) ?? false;
  if (current()) return;
  const started = Date.now();
  const migrated = inTransaction(db, () => {
    if (current()) return false;
    const old = new Set(allRows(db, "PRAGMA table_info(chunks)").map((c) => c.name));
    const kept = [
      "chunk_id",
      "session_id",
      "project_dir",
      "entry_uuid",
      "role",
      "content_text",
      "timestamp",
      "line_number",
      "part",
      "end_line",
      "text_start",
      "text_end",
      "text_format"
    ].filter((c) => old.has(c));
    db.exec(`
      ${chunksTableSql("chunks_new")}
      INSERT INTO chunks_new (${kept.join(", ")}) SELECT ${kept.join(", ")} FROM chunks;
      DROP TABLE chunks;
      ALTER TABLE chunks_new RENAME TO chunks;
    `);
    if (tableExists(db, CHUNK_VECTORS)) {
      const orphans = deleteOrphanVectors(db, CHUNK_VECTORS, "chunks");
      if (orphans > 0) logger.info(`Deleted ${orphans} vectors of chunks that no longer exist`);
    }
    return true;
  });
  if (!migrated) return;
  db.exec("PRAGMA incremental_vacuum");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  logger.info(`Chunks table migrated to schema 5 in ${Date.now() - started} ms`);
}
function markIndexedBeforeUpgrade(db) {
  if (getRow(db, "SELECT 1 AS done FROM metadata WHERE key = ?", "indexed_markers_initialized")) return;
  inTransaction(db, () => {
    if (getRow(db, "SELECT 1 AS done FROM metadata WHERE key = ?", "indexed_markers_initialized")) return;
    db.prepare(`INSERT OR IGNORE INTO metadata (key, value)
      SELECT ? || project_dir, ? FROM (
        SELECT DISTINCT substr(file_path, 1, instr(file_path, '/') - 1) AS project_dir FROM index_state WHERE instr(file_path, '/') > 1)`).run(INDEXED_KEY, (/* @__PURE__ */ new Date()).toISOString());
    db.prepare("INSERT INTO metadata (key, value) VALUES (?, ?)").run("indexed_markers_initialized", (/* @__PURE__ */ new Date()).toISOString());
  });
}
function migrateIndexStateKeys(db) {
  const rows = allRows(db, "SELECT file_path FROM index_state").filter((r) => isAbsolute2(r.file_path));
  if (rows.length === 0) return;
  const projectsDir = getProjectsDir();
  const rename = db.prepare("UPDATE OR REPLACE index_state SET file_path = ? WHERE file_path = ?");
  inTransaction(db, () => {
    for (const { file_path } of rows) {
      rename.run(relative(projectsDir, file_path).split(sep).join("/"), file_path);
    }
  });
  logger.info(`Index progress of ${rows.length} transcripts keyed by archive path`);
}
function prepareVectorIndex(identity, options = {}) {
  const db = getDb();
  const stored = getStoredIdentity(db);
  if (!options.resetAll) {
    assertSameIdentity(stored, identity, "transcript", REBUILD_HINT);
  }
  inTransaction(db, () => {
    if (options.resetAll) {
      for (const table of vectorTables(db)) db.exec(`DROP TABLE ${table}`);
      db.exec(`DELETE FROM excerpts WHERE session IN (
        SELECT s.id FROM index_sessions s JOIN archive_files f ON f.session_id = s.session_id AND f.project_dir = s.project_dir)`);
      if (tableExists(db, OLD_CHUNKS)) {
        db.exec(`DELETE FROM ${OLD_CHUNKS} WHERE EXISTS (
          SELECT 1 FROM archive_files f WHERE f.session_id = ${OLD_CHUNKS}.session_id AND f.project_dir = ${OLD_CHUNKS}.project_dir)`);
      }
      db.exec("DELETE FROM index_state");
      const markPending = db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)");
      for (const { project_dir } of allRows(db, "SELECT DISTINCT project_dir FROM chunk_sessions")) {
        markPending.run(PENDING_VECTORS_KEY + project_dir, (/* @__PURE__ */ new Date()).toISOString());
      }
      db.prepare("DELETE FROM metadata WHERE key LIKE ?").run(`${INDEXED_KEY}%`);
    }
    if (!tableExists(db, EXCERPT_VECTORS)) db.exec(createExcerptVectorsTable(identity.dimensions));
    setStoredIdentity(db, identity);
  });
}
function vectorTables(db) {
  return [EXCERPT_VECTORS, CHUNK_VECTORS].filter((table) => tableExists(db, table));
}
function indexSessionId(db, sessionId, projectDir) {
  db.prepare("INSERT OR IGNORE INTO index_sessions (session_id, project_dir) VALUES (?, ?)").run(sessionId, projectDir);
  return getRow(db, "SELECT id FROM index_sessions WHERE session_id = ? AND project_dir = ?", sessionId, projectDir).id;
}
function getIndexIdentity() {
  return getStoredIdentity(getDb());
}
function appendChunks(file, expectedLastLine, lastLine, chunks, embeddings) {
  const db = getDb();
  return inTransaction(db, () => {
    const current = getRow(db, "SELECT last_line FROM index_state WHERE file_path = ?", file.file_key);
    if ((current?.last_line ?? null) !== expectedLastLine) return null;
    const inserted = insertChunkRows(db, chunks, embeddings);
    db.prepare("INSERT OR REPLACE INTO index_state (file_path, file_size, last_line, indexed_at) VALUES (?, ?, ?, ?)").run(file.file_key, file.archived_bytes, lastLine, (/* @__PURE__ */ new Date()).toISOString());
    return inserted;
  });
}
function insertChunkRows(db, chunks, embeddings) {
  if (chunks.length !== embeddings.length) {
    throw new Error(`Chunk count (${chunks.length}) doesn't match embedding count (${embeddings.length})`);
  }
  const insertChunk = db.prepare(`
    INSERT OR IGNORE INTO excerpts (session, entry_uuid, role, timestamp, line_number, part, end_line, text_start, text_end, text_format)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const old = tableExists(db, OLD_CHUNKS) ? db.prepare(`SELECT 1 FROM ${OLD_CHUNKS} WHERE session_id = ? AND project_dir = ? AND line_number = ? AND part = ?`) : null;
  const sessions = /* @__PURE__ */ new Map();
  let inserted = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (old?.get(chunk.session_id, chunk.project_dir, chunk.line_number, chunk.part)) continue;
    const key = `${chunk.project_dir}/${chunk.session_id}`;
    const session = sessions.get(key) ?? indexSessionId(db, chunk.session_id, chunk.project_dir);
    sessions.set(key, session);
    const result = insertChunk.run(
      session,
      chunk.entry_uuid || null,
      chunk.role,
      chunk.timestamp || null,
      chunk.line_number,
      chunk.part,
      chunk.end_line,
      chunk.text_start,
      chunk.text_end,
      chunk.text_format
    );
    if (result.changes > 0) {
      insertVector(db, BigInt(result.lastInsertRowid), chunk, chunk.hasUser, chunk.hasAssistant, embeddings[i]);
      inserted++;
    }
  }
  return inserted;
}
function deleteChunkRows(db, chunkIds) {
  for (const table of vectorTables(db)) {
    const deleteVector = db.prepare(`DELETE FROM ${table} WHERE chunk_id = ?`);
    for (const id of chunkIds) deleteVector.run(BigInt(id));
  }
  for (const table of ["excerpts", OLD_CHUNKS].filter((t) => tableExists(db, t))) {
    const deleteChunk = db.prepare(`DELETE FROM ${table} WHERE chunk_id = ?`);
    for (const id of chunkIds) deleteChunk.run(id);
  }
}
function replaceTranscriptChunks(file, fromLine, toLine, chunks, embeddings) {
  const db = getDb();
  return inTransaction(db, () => {
    const old = allRows(
      db,
      `
      SELECT chunk_id FROM chunk_rows WHERE session_id = ? AND project_dir = ?
        AND (line_number BETWEEN ? AND ?${fromLine === 1 ? " OR line_number IS NULL" : ""})`,
      file.session_id,
      file.project_dir,
      fromLine,
      toLine
    );
    deleteChunkRows(db, old.map((r) => r.chunk_id));
    return insertChunkRows(db, chunks, embeddings);
  });
}
var OUTDATED = "(c.text_format IS NULL OR c.text_format <> ?)";
function rangeNeedsReindex(file, fromLine, toLine, format) {
  const row = getRow(
    getDb(),
    `
    SELECT COALESCE(SUM(${OUTDATED}), 0) AS outdated, COALESCE(SUM(c.text_format = ?), 0) AS current FROM chunk_rows c
    WHERE c.session_id = ? AND c.project_dir = ? AND (c.line_number BETWEEN ? AND ?${fromLine === 1 ? " OR c.line_number IS NULL" : ""})`,
    format,
    format,
    file.session_id,
    file.project_dir,
    fromLine,
    toLine
  );
  return row.outdated > 0 || row.current === 0;
}
function getTranscriptsWithOldChunks(format) {
  return allRows(getDb(), `
    SELECT f.* FROM archive_files f
    WHERE EXISTS (SELECT 1 FROM chunk_rows c WHERE c.session_id = f.session_id AND c.project_dir = f.project_dir AND ${OUTDATED})
    ORDER BY f.last_timestamp DESC`, format);
}
function insertVector(db, chunkId, chunk, hasUser, hasAssistant, embedding) {
  db.prepare(`
    INSERT INTO ${EXCERPT_VECTORS} (chunk_id, project_dir, session, has_user, has_assistant, ts, embedding)
    VALUES (?, ?, ?, ?, ?, ?, vec_int8(?))
  `).run(
    chunkId,
    chunk.project_dir,
    BigInt(indexSessionId(db, chunk.session_id, chunk.project_dir)),
    hasUser ? 1n : 0n,
    hasAssistant ? 1n : 0n,
    BigInt(timestampMs(chunk.timestamp)),
    quantize(embedding)
  );
}
function markProjectIndexed(projectDir) {
  getDb().prepare("INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)").run(INDEXED_KEY + projectDir, (/* @__PURE__ */ new Date()).toISOString());
}
function hasPendingVectors(projectDir) {
  return getRow(getDb(), "SELECT 1 AS pending FROM metadata WHERE key = ?", PENDING_VECTORS_KEY + projectDir) !== null;
}
function getChunksWithoutVectors(projectDir, afterChunkId, limit) {
  const db = getDb();
  const page = allRows(db, "SELECT * FROM chunk_rows WHERE project_dir = ? AND chunk_id > ? ORDER BY chunk_id LIMIT ?", projectDir, afterChunkId, limit);
  if (page.length === 0) return { missing: [], lastChunkId: null };
  const hasVector = vectorTables(db).map((table) => db.prepare(`SELECT 1 FROM ${table} WHERE chunk_id = ?`));
  return { missing: page.filter((c) => !hasVector.some((s) => s.get(BigInt(c.chunk_id)))), lastChunkId: page[page.length - 1].chunk_id };
}
function insertVectors(chunks, embeddings) {
  const db = getDb();
  inTransaction(db, () => {
    chunks.forEach((c, i) => {
      const { hasUser, hasAssistant } = legacyChunkSpeakers(c.role, c.content_text);
      insertVector(db, BigInt(c.chunk_id), c, hasUser === 1n, hasAssistant === 1n, embeddings[i]);
    });
  });
}
function clearPendingVectors(projectDir) {
  getDb().prepare("DELETE FROM metadata WHERE key = ?").run(PENDING_VECTORS_KEY + projectDir);
}
function getIndexState(fileKey) {
  const db = getDb();
  return getRow(db, "SELECT * FROM index_state WHERE file_path = ?", fileKey);
}
function setIndexStateIfAbsent(fileKey, archivedBytes, lastLine) {
  getDb().prepare("INSERT OR IGNORE INTO index_state (file_path, file_size, last_line, indexed_at) VALUES (?, ?, ?, ?)").run(fileKey, archivedBytes, lastLine, (/* @__PURE__ */ new Date()).toISOString());
}
function removeCaseDuplicateArchives(onDisk) {
  const db = getDb();
  const pairs = allRows(db, `
    SELECT d.file_id AS drop_id, d.file_key AS drop_key, d.project_dir AS drop_dir, d.session_id AS drop_session, d.line_count AS drop_lines, d.archived_bytes AS drop_bytes,
           k.file_key AS keep_key, k.project_dir AS keep_dir, k.line_count AS keep_lines, k.archived_bytes AS keep_bytes
    FROM archive_files d JOIN archive_files k ON lower(d.file_key) = lower(k.file_key) AND d.file_key <> k.file_key
    WHERE lower(d.file_key) IN (SELECT lower(file_key) FROM archive_files GROUP BY lower(file_key) HAVING COUNT(*) > 1)`);
  let transcripts = 0;
  for (const p of pairs) {
    if (onDisk.has(p.drop_dir) || !onDisk.has(p.keep_dir)) continue;
    if (p.drop_lines > p.keep_lines || p.drop_bytes > p.keep_bytes) {
      logger.warn(`${p.drop_key} holds more than ${p.keep_key}: both kept`);
      continue;
    }
    inTransaction(db, () => {
      const chunkIds = allRows(db, "SELECT chunk_id FROM chunk_rows WHERE session_id = ? AND project_dir = ?", p.drop_session, p.drop_dir);
      deleteChunkRows(db, chunkIds.map((r) => r.chunk_id));
      db.prepare("DELETE FROM index_state WHERE file_path = ?").run(p.drop_key);
      if (chunkIds.length > 0) db.prepare("DELETE FROM index_state WHERE file_path = ?").run(p.keep_key);
      deleteArchivedLines(db, p.drop_id, p.drop_key);
      db.prepare("DELETE FROM archive_files WHERE file_id = ?").run(p.drop_id);
    });
    transcripts++;
  }
  const attachments = allRows(db, `
    SELECT d.file_key AS drop_key, d.project_dir AS drop_dir, k.project_dir AS keep_dir
    FROM attachment_rows d JOIN attachment_rows k
      ON lower(d.file_key) = lower(k.file_key) AND d.file_key <> k.file_key AND k.size >= d.size
    WHERE lower(d.file_key) IN (SELECT lower(file_key) FROM attachment_rows GROUP BY lower(file_key) HAVING COUNT(*) > 1)`).filter((a) => !onDisk.has(a.drop_dir) && onDisk.has(a.keep_dir));
  if (attachments.length > 0) {
    inTransaction(db, () => {
      deleteAttachments(db, "file_key", attachments.map((a) => a.drop_key));
    });
  }
  if (transcripts > 0 || attachments.length > 0) {
    logger.info(`Removed ${transcripts} transcripts and ${attachments.length} files archived twice under another spelling of their project folder`);
    incrementalVacuum();
  }
  return { transcripts, attachments: attachments.length };
}
function deleteArchivedLines(db, fileId, fileKey) {
  if (tableExists(db, OLD_LINES)) db.prepare(`DELETE FROM ${OLD_LINES} WHERE file_key = ?`).run(fileKey);
  deleteLines(db, fileId);
}
function deleteAttachments(db, column, values) {
  for (const value of values) {
    if (tableExists(db, OLD_ATTACHMENTS)) db.prepare(`DELETE FROM ${OLD_ATTACHMENTS} WHERE ${column} = ?`).run(value);
    const blobs = allRows(db, `SELECT blob_id FROM archive_attachments WHERE ${column} = ?`, value);
    db.prepare(`DELETE FROM archive_attachments WHERE ${column} = ?`).run(value);
    releaseBlobs(db, blobs.map((b) => b.blob_id));
  }
}
function incrementalVacuum() {
  try {
    const db = getDb();
    db.exec("PRAGMA incremental_vacuum");
  } catch (err) {
    logger.error("Incremental vacuum error:", err);
  }
}

// src/archive/store.ts
var OLD_LINES_PER_READ = 200;
function oldRows(db, table, sql, ...params) {
  if (!tableExists(db, table)) return [];
  try {
    return allRows(db, sql, ...params);
  } catch (err) {
    if (!tableExists(db, table)) return [];
    throw err;
  }
}
function getArchivedFile(fileKey) {
  return getRow(getDb(), "SELECT * FROM archive_files WHERE file_key = ?", fileKey);
}
function getArchivedFiles(projectDir) {
  return allRows(getDb(), "SELECT * FROM archive_files WHERE project_dir = ?", projectDir);
}
function findArchivedFiles(sessionId, projectDir) {
  return projectDir ? allRows(getDb(), "SELECT * FROM archive_files WHERE session_id = ? AND project_dir = ? ORDER BY parent_session_id IS NOT NULL", sessionId, projectDir) : allRows(getDb(), "SELECT * FROM archive_files WHERE session_id = ? ORDER BY parent_session_id IS NOT NULL", sessionId);
}
function* archivedLines(fileKey, fromLine = 1) {
  const db = getDb();
  const file = getArchivedFile(fileKey);
  if (!file) return;
  for (let next = fromLine; ; ) {
    const total = getArchivedFile(fileKey)?.line_count ?? 0;
    const old = oldRows(
      db,
      OLD_LINES,
      `SELECT line_number, data FROM ${OLD_LINES} WHERE file_key = ? AND line_number >= ? AND line_number < ? ORDER BY line_number`,
      fileKey,
      next,
      next + OLD_LINES_PER_READ
    );
    const taken = next;
    for (const row of old) {
      if (row.line_number !== next) break;
      yield { lineNumber: next++, text: inflateRawSync2(row.data).toString("utf8") };
    }
    if (next > taken) continue;
    const block = readBlockLines(db, file.file_id, next);
    if (block) {
      for (const { lineNumber, line } of block) {
        yield { lineNumber, text: line().toString("utf8") };
        next = lineNumber + 1;
      }
      continue;
    }
    if (next <= total && getArchivedFile(fileKey)) throw new Error(`souvenir: line ${next} of ${total} of ${fileKey} is missing from the archive`);
    return;
  }
}

// src/transcript/parser.ts
var SKIPPED_LINE_MARKER = '"file-history-snapshot"';
var DEFAULT_ENTRY_TYPES = ["user", "assistant", "summary"];
function* readTranscript(fileKey, options = {}) {
  const {
    includeTypes = DEFAULT_ENTRY_TYPES,
    fromLine = 1,
    toLine,
    maxEntries,
    containsText,
    caseInsensitive = true
  } = options;
  const searchText = containsText && caseInsensitive ? containsText.toLowerCase() : containsText;
  let yielded = 0;
  for (const { lineNumber, text: line } of archivedLines(fileKey, fromLine)) {
    if (toLine !== void 0 && lineNumber > toLine) break;
    if (maxEntries && yielded >= maxEntries) break;
    if (!line.trim()) continue;
    if (line.includes(SKIPPED_LINE_MARKER)) continue;
    if (searchText) {
      const haystack = caseInsensitive ? line.toLowerCase() : line;
      if (!haystack.includes(searchText)) continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      logger.debug(`Skipping corrupt line ${lineNumber} in ${fileKey}`);
      continue;
    }
    if (!includeTypes.includes(entry.type)) continue;
    yielded++;
    yield { entry, lineNumber, rawLength: line.length };
  }
}
function toolResultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((b) => b?.type === "text" && typeof b.text === "string" ? b.text : "").filter(Boolean).join("\n");
  }
  return "";
}
function extractText(entry) {
  switch (entry.type) {
    case "user": {
      const user = entry;
      if (typeof user.message.content === "string") {
        return user.message.content;
      }
      return user.message.content.map((block) => {
        if (block.type === "text") return block.text;
        if (block.type === "tool_result") return toolResultText(block.content);
        return "";
      }).filter(Boolean).join("\n");
    }
    case "assistant": {
      const asst = entry;
      return asst.message.content.map((block) => {
        if (block.type === "text") return block.text;
        if (block.type === "tool_use") {
          const tool = block;
          return `[Tool: ${tool.name}]`;
        }
        return "";
      }).filter(Boolean).join("\n");
    }
    case "summary":
      return entry.summary || "";
    default:
      return "";
  }
}
function isToolResultEntry(entry) {
  if (entry.type !== "user") return false;
  const content = entry.message.content;
  return Array.isArray(content) && content.length > 0 && content.every((b) => b.type === "tool_result");
}

// src/embedding/chunker.ts
var EMBED_WINDOW_CHARS = 1600;
var WINDOW_OVERLAP_CHARS = 200;
var CHUNK_TEXT_FORMAT = 1;
function windows(text, size = EMBED_WINDOW_CHARS) {
  if (text.length <= size) return [{ start: 0, end: text.length }];
  const parts = [];
  let start = 0;
  for (; ; ) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(" ", end);
      if (space > start + size * 0.7) end = space;
    }
    parts.push({ start, end });
    if (end >= text.length) return parts;
    start = Math.max(end - WINDOW_OVERLAP_CHARS, start + 1);
  }
}
function chunkSources(fileKey, fromLine, toLine) {
  const entries = [];
  for (const parsed of readTranscript(fileKey, { includeTypes: ["user", "assistant", "summary"], fromLine, toLine })) {
    entries.push(parsed);
  }
  const sources = [];
  const single = (at, role, text, hasAssistant = false) => {
    sources.push({ ...at, endLine: at.lineNumber, role, text, userEnd: 0, hasAssistant, firstPartOnly: role === "tool_result" });
  };
  let i = 0;
  while (i < entries.length) {
    const current = entries[i];
    const { entry } = current;
    if (entry.type === "summary") {
      const text2 = extractText(entry);
      if (text2.trim()) single(current, "summary", text2);
      i++;
      continue;
    }
    if (entry.type === "user" && isToolResultEntry(entry)) {
      const text2 = extractText(entry);
      if (text2.trim()) single(current, "tool_result", `TOOL RESULT: ${text2}`);
      i++;
      continue;
    }
    if (entry.type === "user") {
      const userPart = `USER: ${extractText(entry)}`;
      const replies = [];
      let endLine = current.lineNumber;
      const inside = [];
      i++;
      while (i < entries.length) {
        const next = entries[i];
        if (next.entry.type === "assistant") {
          const text3 = extractText(next.entry);
          if (text3.trim()) replies.push(text3);
        } else if (next.entry.type === "user" && isToolResultEntry(next.entry)) {
          const text3 = extractText(next.entry);
          if (text3.trim()) inside.push({ ...next, endLine: next.lineNumber, role: "tool_result", text: `TOOL RESULT: ${text3}`, userEnd: 0, hasAssistant: false, firstPartOnly: true });
        } else if (next.entry.type === "summary") {
          const text3 = extractText(next.entry);
          if (text3.trim()) inside.push({ ...next, endLine: next.lineNumber, role: "summary", text: text3, userEnd: 0, hasAssistant: false, firstPartOnly: false });
        } else {
          break;
        }
        endLine = next.lineNumber;
        i++;
      }
      const text2 = replies.length > 0 ? `${userPart}
ASSISTANT: ${replies.join("\n")}` : userPart;
      if (text2.trim() !== "USER:") {
        sources.push({ ...current, endLine, role: "turn", text: text2, userEnd: userPart.length, hasAssistant: replies.length > 0, firstPartOnly: false });
      }
      sources.push(...inside);
      continue;
    }
    const text = extractText(entry);
    if (text.trim()) single(current, "assistant", `ASSISTANT: ${text}`, true);
    i++;
  }
  return sources;
}
function sourceParts(source) {
  const parts = windows(source.text);
  return source.firstPartOnly ? parts.slice(0, 1) : parts;
}
function chunkTranscript(file, fromLine) {
  const toLine = file.line_count;
  const sources = chunkSources(file.file_key, fromLine, toLine);
  const chunks = [];
  for (const source of sources) {
    sourceParts(source).forEach(({ start, end }, part) => {
      chunks.push({
        session_id: file.session_id,
        project_dir: file.project_dir,
        entry_uuid: source.entry.uuid,
        role: source.role,
        content_text: source.text.slice(start, end),
        timestamp: source.entry.timestamp,
        line_number: source.lineNumber,
        part,
        end_line: source.endLine,
        text_start: start,
        text_end: end,
        text_format: CHUNK_TEXT_FORMAT,
        hasUser: start < source.userEnd,
        hasAssistant: source.hasAssistant && end > source.userEnd
      });
    });
  }
  logger.debug(`Chunked ${file.file_key} from line ${fromLine}: ${sources.length} texts -> ${chunks.length} chunks`);
  return { chunks, lastLine: toLine };
}

// src/embedding/chunk-text.ts
var ChunkTextError = class extends Error {
};
function withChunkText(chunks) {
  const sources = /* @__PURE__ */ new Map();
  const withText = [];
  const problems = /* @__PURE__ */ new Set();
  for (const chunk of chunks) {
    if (chunk.content_text !== null) {
      withText.push(chunk);
      continue;
    }
    try {
      withText.push({ ...chunk, content_text: rebuildText(chunk, sources) });
    } catch (err) {
      if (!(err instanceof ChunkTextError)) throw err;
      problems.add(err.message);
    }
  }
  return { chunks: withText, problems: [...problems] };
}
function rebuildText(chunk, cache) {
  const rebuildHint = `rebuild the index of this project (souvenir_index action="rebuild" project="${chunk.project_dir}")`;
  if (chunk.text_format !== CHUNK_TEXT_FORMAT) {
    throw new ChunkTextError(`A chunk of session ${chunk.session_id} was cut by another version of souvenir (format ${chunk.text_format}, now ${CHUNK_TEXT_FORMAT}): ${rebuildHint}.`);
  }
  if (chunk.line_number === null || chunk.end_line === null || chunk.text_start === null || chunk.text_end === null) {
    throw new ChunkTextError(`A chunk of session ${chunk.session_id} records no position in the archive: ${rebuildHint}.`);
  }
  const file = findArchivedFiles(chunk.session_id, chunk.project_dir)[0];
  if (!file) {
    throw new ChunkTextError(`Session ${chunk.session_id} is indexed but not archived in ${chunk.project_dir}: ${rebuildHint}.`);
  }
  const key = `${file.file_key}\0${chunk.line_number}\0${chunk.end_line}`;
  let sources = cache.get(key);
  if (!sources) {
    sources = chunkSources(file.file_key, chunk.line_number, chunk.end_line);
    cache.set(key, sources);
  }
  const source = sources.find((s) => s.lineNumber === chunk.line_number && s.role === chunk.role);
  if (!source || chunk.text_end > source.text.length) {
    throw new ChunkTextError(`The text of a chunk of session ${chunk.session_id} (line ${chunk.line_number}) no longer matches the archive: ${rebuildHint}.`);
  }
  return source.text.slice(chunk.text_start, chunk.text_end);
}

// src/archive/archiver.ts
import { closeSync, openSync, readFileSync as readFileSync2, readSync, statSync as statSync2 } from "fs";
import { setImmediate as nextTick } from "timers/promises";

// src/transcript/discovery.ts
import { readFileSync, readdirSync, existsSync as existsSync3, statSync } from "fs";
import { join as join3, basename, relative as relative2, sep as sep2 } from "path";
var SESSION_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function listProjectDirsOnDisk() {
  const projectsDir = getProjectsDir();
  if (!existsSync3(projectsDir)) return [];
  return readdirSync(projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
}
function projectFolder(projectDir) {
  return listProjectDirsOnDisk().includes(projectDir) ? getProjectTranscriptDir(projectDir) : null;
}
function listSourceFiles(projectDir) {
  const dir = projectFolder(projectDir);
  const transcripts = [];
  const attachments = [];
  if (!dir) return { transcripts, attachments };
  const keyOf = (path) => relative2(getProjectsDir(), path).split(sep2).join("/");
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join3(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      transcripts.push({ path, fileKey: keyOf(path), sessionId: basename(entry.name, ".jsonl"), parentSessionId: null });
      continue;
    }
    if (!entry.isDirectory() || !SESSION_DIR.test(entry.name)) continue;
    const sessionId = entry.name;
    for (const file of walkFiles(path)) {
      const inSubagents = relative2(path, file).split(sep2)[0] === "subagents";
      if (inSubagents && file.endsWith(".jsonl")) {
        if (basename(file).includes("aprompt_suggestion")) continue;
        transcripts.push({ path: file, fileKey: keyOf(file), sessionId: basename(file, ".jsonl"), parentSessionId: sessionId });
      } else if (!(inSubagents && basename(file).includes("aprompt_suggestion"))) {
        attachments.push({ path: file, fileKey: keyOf(file), sessionId });
      }
    }
  }
  return { transcripts, attachments };
}
function walkFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join3(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

// src/archive/archiver.ts
var BATCH_BYTES2 = 8 * 1024 * 1024;
var FIRST_PROMPT_LABEL_CHARS = 1e3;
var COUNTED_TYPES = /* @__PURE__ */ new Set(["user", "assistant", "summary"]);
var NEWLINE = 10;
var REWRITTEN = "the transcript was rewritten";
var archiveProjects = serialized(runArchive);
var running = null;
async function runArchive(projectDirs, options = {}) {
  try {
    return await copyProjects(projectDirs, {
      ...options,
      onProgress: (progress) => {
        running = progress;
        options.onProgress?.(progress);
      }
    });
  } finally {
    running = null;
  }
}
async function copyProjects(projectDirs, options) {
  const report = { filesUpdated: 0, linesAdded: 0, attachmentsUpdated: 0, sourcesGone: 0, errors: [] };
  removeCaseDuplicateArchives(new Set(listProjectDirsOnDisk()));
  for (const projectDir of projectDirs) {
    if (options.signal?.aborted) break;
    const { transcripts, attachments } = listSourceFiles(projectDir);
    const total = transcripts.length + attachments.length;
    let current = 0;
    for (const source of transcripts) {
      if (options.signal?.aborted) break;
      options.onProgress?.({ phase: `Archiving ${projectDir}`, current: ++current, total, detail: source.fileKey });
      try {
        const added = await archiveTranscript(projectDir, source, options.signal);
        if (added > 0) {
          report.filesUpdated++;
          report.linesAdded += added;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Could not archive ${source.path}:`, msg);
        report.errors.push(`${source.fileKey}: ${msg}`);
      }
    }
    for (const attachment of attachments) {
      if (options.signal?.aborted) break;
      options.onProgress?.({ phase: `Archiving ${projectDir}`, current: ++current, total, detail: attachment.fileKey });
      try {
        if (await archiveAttachment(projectDir, attachment)) report.attachmentsUpdated++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Could not archive ${attachment.path}:`, msg);
        report.errors.push(`${attachment.fileKey}: ${msg}`);
      }
      await nextTick();
    }
    if (!options.signal?.aborted) {
      report.sourcesGone += await markSourcesGone(projectDir, new Set(transcripts.map((t) => t.fileKey)));
    }
  }
  if (report.linesAdded > 0 || report.attachmentsUpdated > 0) {
    logger.info(`Archived ${report.linesAdded} lines in ${report.filesUpdated} transcripts, ${report.attachmentsUpdated} attached files`);
  }
  return report;
}
async function archiveTranscript(projectDir, source, signal) {
  const db = getDb();
  db.prepare(`
    INSERT OR IGNORE INTO archive_files (file_key, project_dir, session_id, parent_session_id, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(source.fileKey, projectDir, source.sessionId, source.parentSessionId, (/* @__PURE__ */ new Date()).toISOString());
  let added = 0;
  for (; ; ) {
    if (signal?.aborted) return added;
    const state = getArchivedFile(source.fileKey);
    let size;
    try {
      size = statSync2(source.path).size;
    } catch {
      return added;
    }
    if (size < state.archived_bytes) {
      if (state.error?.startsWith(REWRITTEN)) return added;
      const reason = `${REWRITTEN}: it is now ${size} bytes, smaller than the ${state.archived_bytes} bytes already archived; the archived copy is kept unchanged and new lines are not archived`;
      db.prepare("UPDATE archive_files SET error = ?, updated_at = ? WHERE file_key = ?").run(reason, (/* @__PURE__ */ new Date()).toISOString(), source.fileKey);
      throw new Error(reason);
    }
    if (size === state.archived_bytes) {
      if (state.error) db.prepare("UPDATE archive_files SET error = NULL WHERE file_key = ?").run(source.fileKey);
      return added;
    }
    const batch = readCompleteLines(source.path, state.archived_bytes, size);
    if (!batch) return added;
    const written = await writeBatchWhenFree(projectDir, state, batch.lines, batch.bytes);
    if (written === null) continue;
    added += written;
    await nextTick();
  }
}
function readCompleteLines(path, offset, size) {
  const fd = openSync(path, "r");
  try {
    let length = Math.min(BATCH_BYTES2, size - offset);
    for (; ; ) {
      const buf = Buffer.alloc(length);
      const read = readSync(fd, buf, 0, length, offset);
      const data = buf.subarray(0, read);
      const lastNewline = data.lastIndexOf(NEWLINE);
      if (lastNewline === -1) {
        if (offset + read >= size) return null;
        length = Math.min(length * 2, size - offset);
        continue;
      }
      const lines = [];
      let start = 0;
      for (let nl = data.indexOf(NEWLINE); nl !== -1 && nl <= lastNewline; nl = data.indexOf(NEWLINE, start)) {
        const end = nl > start && data[nl - 1] === 13 ? nl - 1 : nl;
        lines.push(data.subarray(start, end));
        start = nl + 1;
      }
      return { lines, bytes: lastNewline + 1 };
    }
  } finally {
    closeSync(fd);
  }
}
var WRITE_ATTEMPTS = 6;
async function writeBatchWhenFree(projectDir, state, lines, bytes) {
  const prepared = prepareLines(state.line_count + 1, lines);
  const meta = readMetadata(projectDir, state, lines);
  return whenWriteLockFree(state.file_key, () => writeBatch(state, prepared, lines.length, meta, bytes));
}
async function whenWriteLockFree(fileKey, write) {
  for (let attempt = 1; ; attempt++) {
    try {
      return write();
    } catch (err) {
      const busy = err instanceof Error && /database is locked|SQLITE_BUSY/i.test(err.message);
      if (!busy || attempt >= WRITE_ATTEMPTS) throw err;
      logger.debug(`Archive write of ${fileKey} waiting for another process (attempt ${attempt})`);
      await nextTick();
    }
  }
}
function writeBatch(state, prepared, lineCount, meta, bytes) {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getArchivedFile(state.file_key);
    if (current.archived_bytes !== state.archived_bytes || current.line_count !== state.line_count) {
      db.exec("ROLLBACK");
      return null;
    }
    appendLines(db, state.file_id, prepared);
    db.prepare(`
      UPDATE archive_files SET
        archived_bytes = ?, line_count = ?, entry_count = entry_count + ?,
        first_timestamp = COALESCE(first_timestamp, ?),
        last_timestamp = CASE WHEN ? IS NOT NULL AND (last_timestamp IS NULL OR ? > last_timestamp) THEN ? ELSE last_timestamp END,
        first_prompt = CASE WHEN first_prompt = '' THEN ? ELSE first_prompt END,
        title = CASE WHEN ? != '' THEN ? ELSE title END,
        custom_title = CASE WHEN ? != '' THEN ? ELSE custom_title END,
        git_branch = CASE WHEN git_branch = '' THEN ? ELSE git_branch END,
        project_path = CASE WHEN project_path = '' THEN ? ELSE project_path END,
        parent_session_id = COALESCE(parent_session_id, ?),
        source_gone_at = NULL, error = NULL, updated_at = ?
      WHERE file_key = ?
    `).run(
      state.archived_bytes + bytes,
      state.line_count + lineCount,
      meta.entries,
      meta.firstTimestamp,
      meta.lastTimestamp,
      meta.lastTimestamp,
      meta.lastTimestamp,
      meta.firstPrompt,
      meta.title,
      meta.title,
      meta.customTitle,
      meta.customTitle,
      meta.gitBranch,
      meta.projectPath,
      meta.parentSessionId,
      (/* @__PURE__ */ new Date()).toISOString(),
      state.file_key
    );
    db.exec("COMMIT");
    return lineCount;
  } catch (err) {
    rollback(db);
    throw err;
  }
}
function readMetadata(projectDir, state, lines) {
  const meta = {
    entries: 0,
    firstTimestamp: null,
    lastTimestamp: null,
    firstPrompt: "",
    title: "",
    customTitle: "",
    gitBranch: "",
    projectPath: "",
    parentSessionId: null
  };
  const needsParent = state.parent_session_id === null && state.session_id.startsWith("agent-");
  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line.toString("utf8"));
    } catch {
      continue;
    }
    const type = typeof entry.type === "string" ? entry.type : "";
    if (COUNTED_TYPES.has(type)) meta.entries++;
    const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;
    if (ts) {
      if (!meta.firstTimestamp) meta.firstTimestamp = ts;
      if (!meta.lastTimestamp || ts > meta.lastTimestamp) meta.lastTimestamp = ts;
    }
    if (type === "summary" && typeof entry.summary === "string" && entry.summary) meta.title = entry.summary;
    if (type === "ai-title" && typeof entry.aiTitle === "string" && entry.aiTitle) meta.title = entry.aiTitle;
    if (type === "custom-title" && typeof entry.customTitle === "string" && entry.customTitle) meta.customTitle = entry.customTitle;
    if (!meta.gitBranch && typeof entry.gitBranch === "string") meta.gitBranch = entry.gitBranch;
    if (!meta.projectPath && typeof entry.cwd === "string" && isProjectPath(entry.cwd, projectDir)) meta.projectPath = entry.cwd;
    if (needsParent && !meta.parentSessionId && typeof entry.sessionId === "string" && entry.sessionId !== state.session_id) {
      meta.parentSessionId = entry.sessionId;
    }
    if (!state.first_prompt && !meta.firstPrompt && type === "user" && !entry.isMeta) {
      meta.firstPrompt = promptText(entry).slice(0, FIRST_PROMPT_LABEL_CHARS);
    }
  }
  return meta;
}
function promptText(entry) {
  const content = entry.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content.find((b) => b?.type === "text" && typeof b.text === "string");
    return text ? text.text : "";
  }
  return "";
}
async function archiveAttachment(projectDir, source) {
  const stat = statSync2(source.path);
  const db = getDb();
  const existing = getRow(db, "SELECT size, mtime_ms FROM attachment_rows WHERE file_key = ?", source.fileKey);
  if (existing && existing.size === stat.size && existing.mtime_ms === stat.mtimeMs) return false;
  const blob = prepareBlob(readFileSync2(source.path));
  await whenWriteLockFree(source.fileKey, () => inTransaction(db, () => {
    const replaced = getRow(db, "SELECT blob_id FROM archive_attachments WHERE file_key = ?", source.fileKey);
    if (tableExists(db, OLD_ATTACHMENTS)) db.prepare(`DELETE FROM ${OLD_ATTACHMENTS} WHERE file_key = ?`).run(source.fileKey);
    db.prepare(`
      INSERT OR REPLACE INTO archive_attachments (file_key, project_dir, session_id, size, mtime_ms, blob_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(source.fileKey, projectDir, source.sessionId, stat.size, stat.mtimeMs, storeBlob(db, blob), (/* @__PURE__ */ new Date()).toISOString());
    if (replaced) releaseBlobs(db, [replaced.blob_id]);
  }));
  return true;
}
async function markSourcesGone(projectDir, present) {
  const gone = getArchivedFiles(projectDir).filter((f) => f.source_gone_at === null && !present.has(f.file_key));
  if (gone.length === 0) return 0;
  const db = getDb();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const mark = db.prepare("UPDATE archive_files SET source_gone_at = ? WHERE file_key = ? AND source_gone_at IS NULL");
  await whenWriteLockFree(projectDir, () => inTransaction(db, () => {
    for (const f of gone) mark.run(now, f.file_key);
  }));
  logger.info(`${gone.length} transcript(s) of ${projectDir} deleted by Claude Code: the archived copies are kept`);
  return gone.length;
}

// src/db/indexer.ts
var EMBED_BATCH_SIZE = 32;
var REINDEX_BATCH_CHUNKS = 256;
var PENDING_PAGE_SIZE = 2e3;
function buildIndex(...args) {
  return exclusive(() => runBuildIndex(...args));
}
var exclusive = serialized((task) => task());
async function runBuildIndex(provider, projectDirs, options = {}) {
  const { sessionId, includeSubagents = true, rebuild = false, onProgress, signal } = options;
  const archive = await archiveProjects(projectDirs, { onProgress, signal });
  if (!provider.isReady()) {
    onProgress?.({ phase: "Initializing embedding model", current: 0, total: 1 });
    await provider.initialize();
  }
  const stored = getIndexIdentity();
  const resetAll = rebuild && stored !== null && !sameIdentity(stored, provider.identity);
  if (resetAll) {
    logger.info("Embedding model changed: resetting the vectors of every project");
  }
  prepareVectorIndex(provider.identity, { resetAll });
  if (rebuild && !resetAll) {
    logger.info("Rebuilding index from the archive...");
  }
  let totalChunks = 0;
  let totalEmbedded = 0;
  let filesProcessed = 0;
  let skipped = 0;
  const errors = [];
  for (const projectDir of projectDirs) {
    let complete = !sessionId;
    const files = getArchivedFiles(projectDir).filter((f) => {
      if (f.parent_session_id !== null && !includeSubagents) return false;
      return !sessionId || f.session_id === sessionId || f.parent_session_id === sessionId;
    });
    const totalFiles = files.length;
    onProgress?.({ phase: `Indexing ${projectDir}`, current: 0, total: totalFiles });
    for (let fi = 0; fi < files.length; fi++) {
      if (signal?.aborted) {
        complete = false;
        break;
      }
      const file = files[fi];
      onProgress?.({
        phase: `Indexing ${projectDir}`,
        current: fi + 1,
        total: totalFiles,
        detail: `Session ${file.session_id.slice(0, 8)}...`
      });
      try {
        let replaced = 0;
        if (rebuild && !resetAll) {
          const outcome = await reindexTranscript(provider, file, { onlyOutdated: false, signal });
          replaced = outcome.embedded;
          totalEmbedded += outcome.embedded;
          totalChunks += outcome.embedded;
          if (!outcome.done) break;
        }
        const indexState = getIndexState(file.file_key);
        if (indexState && indexState.last_line >= file.line_count) {
          if (replaced > 0) filesProcessed++;
          else skipped++;
          continue;
        }
        const fromLine = indexState ? indexState.last_line + 1 : 1;
        const { chunks, lastLine } = chunkTranscript(file, fromLine);
        let expected = indexState?.last_line ?? null;
        let added = 0;
        let stopped = false;
        for (const batch of textBatches(chunks, lastLine)) {
          if (signal?.aborted) {
            stopped = true;
            break;
          }
          const embeddings = await embedAll(provider, batch.chunks, signal);
          if (!embeddings) {
            stopped = true;
            break;
          }
          const inserted = appendChunks(file, expected, batch.upToLine, batch.chunks, embeddings);
          if (inserted === null) break;
          added += inserted;
          totalChunks += batch.chunks.length;
          expected = batch.upToLine;
        }
        totalEmbedded += added;
        if (stopped) {
          if (added > 0) filesProcessed++;
          complete = false;
          break;
        }
        if (added > 0 || replaced > 0) filesProcessed++;
        else skipped++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Error indexing ${file.file_key}:`, msg);
        if (errors.length < 5) {
          errors.push(`${file.session_id.slice(0, 8)}...: ${msg.slice(0, 200)}`);
        }
      }
    }
    if (complete && !signal?.aborted) markProjectIndexed(projectDir);
    if (!signal?.aborted && hasPendingVectors(projectDir)) {
      try {
        totalEmbedded += await embedPendingChunks(provider, projectDir, onProgress, signal);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Error re-embedding the kept chunks of ${projectDir}:`, msg);
        if (errors.length < 5) errors.push(`${projectDir} (kept chunks): ${msg.slice(0, 200)}`);
      }
    }
  }
  logger.info(`Indexing complete: ${totalChunks} chunks, ${totalEmbedded} embedded, ${filesProcessed} files, ${skipped} skipped`);
  return { totalChunks, totalEmbedded, filesProcessed, skipped, errors, resetAll, archive };
}
function textBatches(chunks, lastLine) {
  const batches = [];
  let current = [];
  let coveredTo = 0;
  for (const chunk of chunks) {
    if (current.length >= REINDEX_BATCH_CHUNKS && chunk.line_number > coveredTo) {
      batches.push({ chunks: current, upToLine: chunk.line_number - 1 });
      current = [];
    }
    current.push(chunk);
    coveredTo = Math.max(coveredTo, chunk.end_line);
  }
  batches.push({ chunks: current, upToLine: lastLine });
  return batches;
}
async function embedAll(provider, chunks, signal) {
  const embeddings = [];
  for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
    if (signal?.aborted) return null;
    embeddings.push(...await provider.embed(chunks.slice(i, i + EMBED_BATCH_SIZE).map((c) => c.content_text)));
  }
  return embeddings;
}
function archiveBehindIndex(file) {
  const indexed = getIndexState(file.file_key);
  return indexed !== null && indexed.last_line > file.line_count;
}
async function reindexTranscript(provider, file, options) {
  const indexed = getIndexState(file.file_key);
  if (indexed && indexed.last_line > file.line_count) {
    throw new Error(`${indexed.last_line} lines were indexed but the archive holds ${file.line_count}: not re-indexed until the archive catches up`);
  }
  const upToLine = indexed ? indexed.last_line : file.line_count;
  const { chunks } = chunkTranscript({ ...file, line_count: upToLine }, 1);
  let embedded = 0;
  let fromLine = 1;
  for (const batch of textBatches(chunks, upToLine)) {
    const toLine = batch.upToLine;
    if (!options.onlyOutdated || rangeNeedsReindex(file, fromLine, toLine, CHUNK_TEXT_FORMAT)) {
      if (options.signal?.aborted || options.deadline !== void 0 && Date.now() >= options.deadline) {
        return { embedded, done: false };
      }
      const embeddings = await embedAll(provider, batch.chunks, options.signal);
      if (!embeddings) return { embedded, done: false };
      embedded += replaceTranscriptChunks(file, fromLine, toLine, batch.chunks, embeddings);
    }
    fromLine = toLine + 1;
  }
  if (!indexed) setIndexStateIfAbsent(file.file_key, file.archived_bytes, upToLine);
  return { embedded, done: true };
}
function upgradeOldChunks(provider, options) {
  return exclusive(async () => {
    prepareVectorIndex(provider.identity);
    const pending = getTranscriptsWithOldChunks(CHUNK_TEXT_FORMAT);
    const result = { transcripts: 0, chunks: 0, remaining: pending.length, errors: [] };
    for (const file of pending) {
      if (Date.now() >= options.deadline || options.signal?.aborted) break;
      if (archiveBehindIndex(file)) continue;
      try {
        const outcome = await reindexTranscript(provider, file, { onlyOutdated: true, deadline: options.deadline, signal: options.signal });
        result.chunks += outcome.embedded;
        if (!outcome.done) break;
        result.transcripts++;
        result.remaining--;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(`Error re-indexing ${file.file_key}:`, msg);
        result.errors.push(`${file.file_key}: ${msg}`);
      }
    }
    if (result.transcripts > 0) {
      logger.info(`Old index format: ${result.transcripts} transcripts re-indexed (${result.chunks} chunks), ${result.remaining} left`);
    }
    return result;
  });
}
async function embedPendingChunks(provider, projectDir, onProgress, signal) {
  let embedded = 0;
  for (let after = 0; ; ) {
    if (signal?.aborted) return embedded;
    const { missing, lastChunkId } = getChunksWithoutVectors(projectDir, after, PENDING_PAGE_SIZE);
    if (lastChunkId === null) break;
    for (let i = 0; i < missing.length; i += EMBED_BATCH_SIZE) {
      const { chunks: batch, problems } = withChunkText(missing.slice(i, i + EMBED_BATCH_SIZE));
      if (problems.length > 0) throw new Error(problems.join(" "));
      insertVectors(batch, await provider.embed(batch.map((c) => c.content_text)));
      embedded += batch.length;
    }
    onProgress?.({ phase: `Re-embedding kept excerpts of ${projectDir}`, current: embedded, total: 0 });
    after = lastChunkId;
  }
  clearPendingVectors(projectDir);
  return embedded;
}

// src/docs/indexer.ts
import { statSync as statSync5 } from "fs";

// src/docs/chunker.ts
import { readFileSync as readFileSync3 } from "fs";
import { basename as basename2, extname } from "path";
var CATEGORY_MAP = {
  // doc
  ".md": "doc",
  ".txt": "doc",
  ".rst": "doc",
  ".adoc": "doc",
  // code
  ".ts": "code",
  ".tsx": "code",
  ".js": "code",
  ".jsx": "code",
  ".mjs": "code",
  ".cjs": "code",
  ".py": "code",
  ".go": "code",
  ".rs": "code",
  ".java": "code",
  ".cs": "code",
  ".c": "code",
  ".cpp": "code",
  ".h": "code",
  ".hpp": "code",
  ".rb": "code",
  ".php": "code",
  ".swift": "code",
  ".kt": "code",
  ".lua": "code",
  ".sh": "code",
  ".bash": "code",
  ".ps1": "code",
  ".bat": "code",
  ".vue": "code",
  ".svelte": "code",
  ".css": "code",
  ".scss": "code",
  ".less": "code",
  ".html": "code",
  ".xml": "code",
  ".sql": "code",
  ".graphql": "code",
  ".gql": "code",
  ".gd": "code",
  ".gdshader": "code",
  // config
  ".json": "config",
  ".yaml": "config",
  ".yml": "config",
  ".toml": "config",
  ".ini": "config",
  ".editorconfig": "config"
};
function detectCategory(filePath) {
  const ext = (extname(filePath) || basename2(filePath)).toLowerCase();
  return CATEGORY_MAP[ext] ?? null;
}
function blockChunks(lines, first, base, location) {
  const last = first + lines.length - 1;
  const budget = Math.max(EMBED_WINDOW_CHARS - location(last, last).length - 1, EMBED_WINDOW_CHARS / 2);
  const chunks = [];
  const push = (text, startLine, endLine, part) => {
    if (!text.trim()) return;
    chunks.push({ ...base, content_text: text, embed_text: `${location(startLine, endLine)}
${text}`, start_line: startLine, end_line: endLine, part });
  };
  let start = 0;
  while (start < lines.length) {
    if (lines[start].length > budget) {
      const line = lines[start];
      windows(line, budget).forEach(({ start: s, end: e }, part) => push(line.slice(s, e), first + start, first + start, part));
      start++;
      continue;
    }
    let end = start;
    let length = -1;
    while (end < lines.length && lines[end].length <= budget && length + 1 + lines[end].length <= budget) {
      length += 1 + lines[end].length;
      end++;
    }
    if (end < lines.length) {
      let upTo = length;
      for (let k = end - 1; k > start; k--) {
        upTo -= 1 + lines[k].length;
        if (upTo < budget * 0.7) break;
        if (lines[k - 1].trim() === "") {
          end = k;
          break;
        }
      }
    }
    push(lines.slice(start, end).join("\n"), first + start, first + end - 1, 0);
    if (end >= lines.length) break;
    let next = end;
    if (lines[end].length <= budget) {
      let shared = 0;
      while (next - 1 > start && shared + lines[next - 1].length + 1 <= WINDOW_OVERLAP_CHARS) {
        next--;
        shared += lines[next].length + 1;
      }
    }
    start = next;
  }
  return chunks;
}
function parseMarkdownHeaders(lines) {
  const headers = [];
  let inCodeBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (line.startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    const match = line.match(/^(#{1,6})\s+(.+)/);
    if (match) {
      headers.push({
        level: match[1].length,
        text: match[2].replace(/\s+#+\s*$/, "").trim(),
        // Remove trailing # markers
        lineIndex: i
      });
    }
  }
  return headers;
}
function buildSectionPath(headers, currentIndex) {
  const current = headers[currentIndex];
  const parts = [];
  let targetLevel = current.level - 1;
  for (let i = currentIndex - 1; i >= 0 && targetLevel >= 1; i--) {
    if (headers[i].level === targetLevel) {
      parts.unshift(`${"#".repeat(headers[i].level)} ${headers[i].text}`);
      targetLevel--;
    }
  }
  parts.push(`${"#".repeat(current.level)} ${current.text}`);
  return parts.join(" > ");
}
function chunkMarkdown(lines, relativePath) {
  const headers = parseMarkdownHeaders(lines);
  const chunks = [];
  const sections = [];
  const inFile = () => `[${relativePath}]`;
  const preEnd = headers.length > 0 ? headers[0].lineIndex : lines.length;
  if (preEnd > 0) {
    chunks.push(...blockChunks(lines.slice(0, preEnd), 1, { file_path: relativePath, category: "doc", section_path: null }, inFile));
  }
  for (let hi = 0; hi < headers.length; hi++) {
    const header = headers[hi];
    const startLine = header.lineIndex;
    const endLine = hi + 1 < headers.length ? headers[hi + 1].lineIndex : lines.length;
    const sectionPath = buildSectionPath(headers, hi);
    sections.push({
      file_path: relativePath,
      heading: header.text,
      level: header.level,
      start_line: startLine + 1,
      // 1-based for user display
      end_line: endLine < lines.length ? endLine : null,
      section_path: sectionPath
    });
    chunks.push(...blockChunks(
      lines.slice(startLine, endLine),
      startLine + 1,
      { file_path: relativePath, category: "doc", section_path: sectionPath },
      () => `[${sectionPath}]`
    ));
  }
  return { chunks, sections };
}
function chunkCode(lines, relativePath) {
  const chunks = blockChunks(
    lines,
    1,
    { file_path: relativePath, category: "code", section_path: null },
    (start, end) => `[${relativePath}:${start}-${end}]`
  );
  return { chunks, sections: [] };
}
function chunkConfig(lines, relativePath) {
  const chunks = blockChunks(
    lines,
    1,
    { file_path: relativePath, category: "config", section_path: null },
    () => `[config: ${relativePath}]`
  );
  return { chunks, sections: [] };
}
function chunkFile(filePath, relativePath, category) {
  const resolvedCategory = category || detectCategory(filePath);
  if (!resolvedCategory) {
    return { chunks: [], sections: [] };
  }
  const content = readFileSync3(filePath, "utf-8");
  const lines = content.split("\n");
  switch (resolvedCategory) {
    case "doc":
      return chunkMarkdown(lines, relativePath);
    case "code":
      return chunkCode(lines, relativePath);
    case "config":
      return chunkConfig(lines, relativePath);
    default:
      return { chunks: [], sections: [] };
  }
}

// src/docs/store.ts
import { existsSync as existsSync4, statSync as fsStatSync } from "fs";
import { join as join4 } from "path";

// src/docs/schema.ts
var DOCS_SCHEMA_VERSION = 5;
function docChunksTableSql(name) {
  return `CREATE TABLE IF NOT EXISTS ${name} (
    chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT NOT NULL,
    category TEXT NOT NULL CHECK(category IN ('doc', 'code', 'config')),
    content_text TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    part INTEGER NOT NULL DEFAULT 0,
    section_path TEXT,
    file_modified TEXT NOT NULL,
    UNIQUE(file_path, start_line, part)
  );`;
}
var DOCS_CREATE_TABLES = `
  CREATE TABLE IF NOT EXISTS metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS doc_sources (
    source_id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK(type IN ('file', 'directory')),
    pattern TEXT,
    category TEXT CHECK(category IS NULL OR category IN ('doc', 'code', 'config')),
    recursive INTEGER NOT NULL DEFAULT 1,
    added_at TEXT NOT NULL
  );

  ${docChunksTableSql("doc_chunks")}

  CREATE TABLE IF NOT EXISTS doc_sections (
    section_id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT NOT NULL,
    heading TEXT NOT NULL,
    level INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER,
    section_path TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS doc_index_state (
    file_path TEXT PRIMARY KEY,
    file_size INTEGER NOT NULL,
    file_mtime TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS doc_snapshots (
    snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_path TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    file_size INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Files of the index no longer on disk (see missing.ts)
  CREATE TABLE IF NOT EXISTS doc_deleted_files (
    file_path TEXT PRIMARY KEY,
    noticed_at TEXT NOT NULL
  );

  -- Days the user worked in the project: the local date, and when its first hook ran (UTC)
  CREATE TABLE IF NOT EXISTS work_days (
    day TEXT PRIMARY KEY,
    started_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_doc_chunks_file ON doc_chunks(file_path);
  CREATE INDEX IF NOT EXISTS idx_doc_chunks_category ON doc_chunks(category);
  CREATE INDEX IF NOT EXISTS idx_doc_sections_file ON doc_sections(file_path);
  CREATE INDEX IF NOT EXISTS idx_snapshots_path ON doc_snapshots(file_path);
  CREATE INDEX IF NOT EXISTS idx_snapshots_created ON doc_snapshots(created_at);
`;
var OLD_DOC_VECTOR_TABLES = ["doc_chunk_vectors", "vec_doc_chunks"];
var DOC_VECTORS = "doc_vectors";
function createDocVectorsTable(dimensions) {
  return `CREATE VIRTUAL TABLE ${DOC_VECTORS} USING vec0 (
    chunk_id INTEGER PRIMARY KEY,
    category TEXT,
    file_path TEXT,
    embedding int8[${dimensions}] distance_metric=cosine
  );`;
}

// src/docs/store.ts
var _docsDb = null;
var _docsDbPath = null;
var DOCS_REBUILD_HINT = 'rebuild it with souvenir_docs action="build" rebuild=true (re-embeds every indexed file)';
function getLocalDocsDbPath(projectRoot) {
  return join4(projectRoot, ".claude", "ASymptOmatik", "souvenir", "docs.db");
}
function getDocsDb(projectRoot) {
  const dbPath = getLocalDocsDbPath(projectRoot);
  if (_docsDb && _docsDbPath === dbPath) return _docsDb;
  if (_docsDb) {
    _docsDb.close();
    _docsDb = null;
    _docsDbPath = null;
  }
  const db = openDatabase(dbPath, "docs");
  try {
    db.exec(DOCS_CREATE_TABLES);
    migrateLegacyIdentity(db);
    migrateDocChunksTable(db);
    migrateOldDocVectors(db);
    const version = getRow(db, "SELECT value FROM metadata WHERE key = 'schema_version'")?.value;
    if (version !== String(DOCS_SCHEMA_VERSION)) {
      db.exec("PRAGMA incremental_vacuum");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)").run(
      "schema_version",
      String(DOCS_SCHEMA_VERSION)
    );
  } catch (err) {
    db.close();
    throw err;
  }
  _docsDb = db;
  _docsDbPath = dbPath;
  logger.info("Docs database initialized");
  return db;
}
function migrateOldDocVectors(db) {
  const oldTables = () => OLD_DOC_VECTOR_TABLES.filter((table) => tableExists(db, table));
  if (oldTables().length === 0) return;
  const started = Date.now();
  let moved = 0;
  inTransaction(db, () => {
    for (const table of oldTables()) moved += moveDocVectors(db, table);
    db.exec(`CREATE VIEW IF NOT EXISTS ${OLD_DOC_VECTOR_TABLES[0]} AS SELECT * FROM "${RESTART_MESSAGE}"`);
  });
  logger.info(`Moved ${moved} doc vectors to ${DOC_VECTORS} in ${Date.now() - started} ms`);
}
function moveDocVectors(db, table) {
  const identity = getStoredIdentity(db);
  const dimensions = vectorTableDimensions(db, table);
  let moved = 0;
  if (identity && identity.dimensions !== dimensions) {
    logger.warn(`Dropping ${table} (${dimensions}d): incompatible with the current index (${identity.dimensions}d)`);
  } else {
    if (!tableExists(db, DOC_VECTORS)) db.exec(createDocVectorsTable(dimensions));
    const oldVector = db.prepare(`SELECT embedding FROM ${table} WHERE chunk_id = ?`);
    const existing = db.prepare(`SELECT 1 FROM ${DOC_VECTORS} WHERE chunk_id = ?`);
    const insert = insertDocVector(db);
    for (const c of allRows(db, "SELECT chunk_id, category, file_path FROM doc_chunks")) {
      const id = BigInt(c.chunk_id);
      const vector = oldVector.get(id);
      if (!vector) continue;
      if (!existing.get(id)) {
        insert.run(id, c.category, c.file_path, quantize(new Float32Array(vector.embedding.slice().buffer)));
        moved++;
      }
      if (!existing.get(id)) throw new Error(`souvenir: the vector of doc chunk ${id} was not moved: nothing changed`);
    }
  }
  db.exec(`DROP TABLE ${table}`);
  return moved;
}
function insertDocVector(db) {
  return db.prepare(`INSERT INTO ${DOC_VECTORS} (chunk_id, category, file_path, embedding) VALUES (?, ?, ?, vec_int8(?))`);
}
function migrateDocChunksTable(db) {
  const hasEmbedText = () => allRows(db, "PRAGMA table_info(doc_chunks)").some((c) => c.name === "embed_text");
  if (!hasEmbedText()) return;
  const migrated = inTransaction(db, () => {
    if (!hasEmbedText()) return false;
    db.exec(`
      ${docChunksTableSql("doc_chunks_new")}
      INSERT INTO doc_chunks_new (chunk_id, file_path, category, content_text, start_line, end_line, part, section_path, file_modified)
        SELECT chunk_id, file_path, category, content_text, start_line, end_line, 0, section_path, file_modified FROM doc_chunks;
      DROP TABLE doc_chunks;
      ALTER TABLE doc_chunks_new RENAME TO doc_chunks;
      DELETE FROM doc_index_state;
    `);
    return true;
  });
  if (!migrated) return;
  logger.info(`Doc chunks table migrated to schema ${DOCS_SCHEMA_VERSION}: every file will be indexed again`);
}
function prepareDocsVectorIndex(projectRoot, identity, options = {}) {
  const db = getDocsDb(projectRoot);
  if (!options.resetAll) {
    assertSameIdentity(getStoredIdentity(db), identity, "docs", DOCS_REBUILD_HINT);
  }
  inTransaction(db, () => {
    if (options.resetAll) {
      if (tableExists(db, DOC_VECTORS)) db.exec(`DROP TABLE ${DOC_VECTORS}`);
      db.prepare("DELETE FROM doc_chunks").run();
      db.prepare("DELETE FROM doc_sections").run();
      db.prepare("DELETE FROM doc_index_state").run();
    }
    if (!tableExists(db, DOC_VECTORS)) db.exec(createDocVectorsTable(identity.dimensions));
    setStoredIdentity(db, identity);
  });
}
function docsDbExists(projectRoot) {
  return existsSync4(getLocalDocsDbPath(projectRoot));
}
function getDocSources(projectRoot) {
  const db = getDocsDb(projectRoot);
  return allRows(db, "SELECT * FROM doc_sources ORDER BY added_at");
}
function insertDocChunks(projectRoot, chunks, embeddings) {
  const db = getDocsDb(projectRoot);
  if (chunks.length !== embeddings.length) {
    throw new Error(`Chunk count (${chunks.length}) doesn't match embedding count (${embeddings.length})`);
  }
  const insertChunk = db.prepare(`
    INSERT OR IGNORE INTO doc_chunks (file_path, category, content_text, start_line, end_line, part, section_path, file_modified)
    VALUES (@file_path, @category, @content_text, @start_line, @end_line, @part, @section_path, @file_modified)
  `);
  const insertVec = insertDocVector(db);
  let inserted = 0;
  inTransaction(db, () => {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const result = insertChunk.run({
        file_path: chunk.file_path,
        category: chunk.category,
        content_text: chunk.content_text,
        start_line: chunk.start_line,
        end_line: chunk.end_line,
        part: chunk.part,
        section_path: chunk.section_path,
        file_modified: chunk.file_modified
      });
      if (result.changes > 0) {
        insertVec.run(BigInt(result.lastInsertRowid), chunk.category, chunk.file_path, quantize(embeddings[i]));
        inserted++;
      }
    }
  });
  return inserted;
}
function insertDocSections(projectRoot, sections) {
  const db = getDocsDb(projectRoot);
  const insert = db.prepare(`
    INSERT INTO doc_sections (file_path, heading, level, start_line, end_line, section_path)
    VALUES (@file_path, @heading, @level, @start_line, @end_line, @section_path)
  `);
  inTransaction(db, () => {
    for (const section of sections) {
      insert.run({
        file_path: section.file_path,
        heading: section.heading,
        level: section.level,
        start_line: section.start_line,
        end_line: section.end_line,
        section_path: section.section_path
      });
    }
  });
}
function getDocIndexState(projectRoot, filePath) {
  const db = getDocsDb(projectRoot);
  return getRow(db, "SELECT * FROM doc_index_state WHERE file_path = ?", filePath);
}
function setDocIndexState(projectRoot, filePath, fileSize, fileMtime) {
  const db = getDocsDb(projectRoot);
  db.prepare(`
    INSERT OR REPLACE INTO doc_index_state (file_path, file_size, file_mtime, indexed_at)
    VALUES (?, ?, ?, ?)
  `).run(filePath, fileSize, fileMtime, (/* @__PURE__ */ new Date()).toISOString());
}
function clearDocFile(projectRoot, filePath) {
  const db = getDocsDb(projectRoot);
  inTransaction(db, () => {
    const chunkIds = db.prepare("SELECT chunk_id FROM doc_chunks WHERE file_path = ?").all(filePath);
    if (tableExists(db, DOC_VECTORS)) {
      const deleteVector = db.prepare(`DELETE FROM ${DOC_VECTORS} WHERE chunk_id = ?`);
      for (const { chunk_id } of chunkIds) {
        deleteVector.run(BigInt(chunk_id));
      }
    }
    db.prepare("DELETE FROM doc_chunks WHERE file_path = ?").run(filePath);
    db.prepare("DELETE FROM doc_sections WHERE file_path = ?").run(filePath);
    db.prepare("DELETE FROM doc_index_state WHERE file_path = ?").run(filePath);
  });
}
function docsIncrementalVacuum(projectRoot) {
  try {
    const db = getDocsDb(projectRoot);
    db.exec("PRAGMA incremental_vacuum");
  } catch (err) {
    logger.error("Docs incremental vacuum error:", err);
  }
}

// src/docs/files.ts
import { readdirSync as readdirSync2, statSync as statSync3 } from "fs";
import { extname as extname2, join as join5, relative as relative3, resolve } from "path";
var MAX_FILE_SIZE = 10 * 1024 * 1024;
var SKIP_DIRS = /* @__PURE__ */ new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  "dist",
  "build",
  "out",
  "__pycache__",
  ".venv",
  "venv",
  ".claude",
  ".godot",
  ".import",
  "addons"
]);
var VISIBLE_DOT_DIRS = /* @__PURE__ */ new Set([
  ".claude-plugin",
  ".github",
  ".vscode",
  ".husky",
  ".circleci",
  ".devcontainer",
  ".docker"
]);
var SKIP_FILES = /* @__PURE__ */ new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml"
]);
function resolveSourceFiles(projectRoot) {
  return [...scanSources(projectRoot, getDocSources(projectRoot)).files.values()];
}
function scanSources(projectRoot, sources) {
  const scan = { files: /* @__PURE__ */ new Map(), leftOut: /* @__PURE__ */ new Map() };
  for (const source of sources) {
    const absolutePath = resolve(projectRoot, source.path);
    if (source.type === "directory") {
      scanFolder(projectRoot, absolutePath, source, scan);
      continue;
    }
    const category = source.category ?? detectCategory(absolutePath);
    const relativePath = projectPath(projectRoot, absolutePath);
    if (category) scan.files.set(relativePath, { absolutePath, relativePath, category });
  }
  return scan;
}
function projectPath(projectRoot, absolutePath) {
  return relative3(projectRoot, absolutePath).replace(/\\/g, "/");
}
function scanFolder(projectRoot, folder, source, scan) {
  const leaveOut = (absolutePath, reason) => {
    const path = projectPath(projectRoot, absolutePath);
    scan.leftOut.set(path, { path, reason });
  };
  let entries;
  try {
    entries = readdirSync2(folder, { withFileTypes: true });
  } catch {
    leaveOut(folder, "unreadable");
    return;
  }
  for (const entry of entries) {
    const absolutePath = join5(folder, entry.name);
    if (entry.isDirectory()) {
      if (source.recursive === 0) continue;
      if (SKIP_DIRS.has(entry.name)) leaveOut(absolutePath, "folder");
      else if (entry.name.startsWith(".") && !VISIBLE_DOT_DIRS.has(entry.name)) leaveOut(absolutePath, "hidden folder");
      else scanFolder(projectRoot, absolutePath, source, scan);
      continue;
    }
    if (source.pattern && !matchSimplePattern(entry.name, source.pattern)) continue;
    if (!entry.isFile()) {
      if (entry.isSymbolicLink()) leaveOut(absolutePath, "link");
      continue;
    }
    const detected = detectCategory(entry.name);
    if (SKIP_FILES.has(entry.name)) leaveOut(absolutePath, "lock file");
    else if (!detected) leaveOut(absolutePath, "type");
    else {
      const relativePath = projectPath(projectRoot, absolutePath);
      if (!scan.files.has(relativePath)) scan.files.set(relativePath, { absolutePath, relativePath, category: source.category ?? detected });
    }
  }
}
function matchSimplePattern(filename, pattern) {
  const braceMatch = pattern.match(/^\*\.\{(.+)\}$/);
  if (braceMatch) {
    const extensions = braceMatch[1].split(",").map((e) => `.${e.trim()}`);
    return extensions.some((ext) => filename.endsWith(ext));
  }
  const starMatch = pattern.match(/^\*(\..+)$/);
  if (starMatch) return filename.endsWith(starMatch[1]);
  return filename === pattern;
}
var REASONS = {
  folder: "folders of dependencies, builds or tools",
  "hidden folder": "hidden folders",
  link: "links, not followed",
  unreadable: "folders that cannot be read",
  "lock file": "lock files",
  type: "file types not supported",
  "too large": `files over ${MAX_FILE_SIZE / 1024 / 1024} MB`
};

// src/docs/missing.ts
import { lstatSync, readdirSync as readdirSync3, statSync as statSync4 } from "fs";
import { dirname as dirname2, resolve as resolve2 } from "path";
var DELETED_FILE_WORK_DAYS = 10;
function recordWorkDay(projectRoot, now = /* @__PURE__ */ new Date()) {
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  const db = getDocsDb(projectRoot);
  if (db.prepare("SELECT 1 FROM work_days WHERE day = ?").get(day)) return;
  db.prepare("INSERT OR IGNORE INTO work_days (day, started_at) VALUES (?, ?)").run(day, now.toISOString());
}
function workDaysAgo(projectRoot, days) {
  const row = getDocsDb(projectRoot).prepare("SELECT started_at FROM work_days ORDER BY day DESC LIMIT 1 OFFSET ?").get(days);
  return row?.started_at ?? null;
}
function fileStateLookup(projectRoot, sources = getDocSources(projectRoot)) {
  const goneFolders = sources.filter((s) => s.type === "directory" && s.path !== "" && !hasContent(resolve2(projectRoot, s.path))).map((s) => `${s.path}/`);
  return (path) => {
    const state = stateOnDisk(resolve2(projectRoot, path));
    return state === "deleted" && goneFolders.some((folder) => path.startsWith(folder)) ? "unreachable" : state;
  };
}
function hasContent(folder) {
  try {
    return readdirSync3(folder).length > 0;
  } catch {
    return false;
  }
}
function stateOnDisk(path) {
  if (exists(path)) return "present";
  for (let p = path; ; p = dirname2(p)) {
    let isLink;
    try {
      isLink = lstatSync(p).isSymbolicLink();
    } catch (err) {
      if (!isNotFound(err) || dirname2(p) === p) return "unreachable";
      continue;
    }
    return p === path || isLink && !exists(p) ? "unreachable" : "deleted";
  }
}
function exists(path) {
  try {
    statSync4(path);
    return true;
  } catch {
    return false;
  }
}
function isNotFound(err) {
  return ["ENOENT", "ENOTDIR"].includes(err.code ?? "");
}
function indexedFilesByState(projectRoot) {
  const files = { present: [], deleted: [], unreachable: [] };
  const stateOf = fileStateLookup(projectRoot);
  const paths = allRows(getDocsDb(projectRoot), "SELECT file_path FROM doc_chunks UNION SELECT file_path FROM doc_index_state");
  for (const { file_path } of paths) files[stateOf(file_path)].push(file_path);
  return files;
}
function removeLongDeletedFiles(projectRoot) {
  const db = getDocsDb(projectRoot);
  const deleted = new Set(indexedFilesByState(projectRoot).deleted);
  const known = new Map(allRows(db, "SELECT * FROM doc_deleted_files").map((r) => [r.file_path, r.noticed_at]));
  const appeared = [...deleted].filter((path) => !known.has(path));
  const back = [...known.keys()].filter((path) => !deleted.has(path));
  if (appeared.length + back.length > 0) {
    const now = (/* @__PURE__ */ new Date()).toISOString();
    inTransaction(db, () => {
      const add = db.prepare("INSERT OR IGNORE INTO doc_deleted_files (file_path, noticed_at) VALUES (?, ?)");
      const forget = db.prepare("DELETE FROM doc_deleted_files WHERE file_path = ?");
      for (const path of appeared) add.run(path, now);
      for (const path of back) forget.run(path);
    });
  }
  const limit = workDaysAgo(projectRoot, DELETED_FILE_WORK_DAYS);
  const expired = limit === null ? [] : [...deleted].filter((path) => (known.get(path) ?? limit) < limit);
  for (const path of expired) {
    clearDocFile(projectRoot, path);
    db.prepare("DELETE FROM doc_deleted_files WHERE file_path = ?").run(path);
  }
  if (expired.length > 0) docsIncrementalVacuum(projectRoot);
  return { deleted: deleted.size - expired.length, removed: expired.length };
}

// src/docs/versions.ts
import { readFileSync as readFileSync4 } from "fs";
import { createHash as createHash2 } from "crypto";
var LATEST_VERSIONS = 5;
var OLDER_VERSIONS = 5;
var OLDER_VERSIONS_GAP_MS = 60 * 60 * 1e3;
var MAX_VERSIONS = LATEST_VERSIONS + OLDER_VERSIONS;
var DAMAGED = "(typeof(content) = 'text' AND instr(content, char(65533)) > 0)";
var META = `snapshot_id, file_path, content_hash, file_size, created_at, ${DAMAGED} AS damaged`;
function saveVersion(projectRoot, absolutePath, filePath) {
  const bytes = readFileSync4(absolutePath);
  const hash = createHash2("sha256").update(bytes).digest("hex");
  const last = getFileVersions(projectRoot, filePath, 1)[0];
  if (last && last.content_hash === hash && !last.damaged) return false;
  getDocsDb(projectRoot).prepare("INSERT INTO doc_snapshots (file_path, content, content_hash, file_size, created_at) VALUES (?, ?, ?, ?, ?)").run(filePath, exactText(bytes) ?? bytes, hash, bytes.length, (/* @__PURE__ */ new Date()).toISOString());
  return true;
}
function exactText(bytes) {
  const text = bytes.toString("utf-8");
  return !/[\0\uFFFD]/.test(text) && Buffer.from(text, "utf-8").equals(bytes) ? text : null;
}
function getFileVersions(projectRoot, filePath, limit = -1) {
  return allRows(getDocsDb(projectRoot), `SELECT ${META} FROM doc_snapshots WHERE file_path = ? ORDER BY snapshot_id DESC LIMIT ?`, filePath, limit);
}
function getVersionedFiles(projectRoot) {
  return allRows(getDocsDb(projectRoot), "SELECT file_path, COUNT(*) AS versions, MAX(created_at) AS latest FROM doc_snapshots GROUP BY file_path ORDER BY latest DESC");
}
function filesWithUsableVersion(projectRoot) {
  const rows = allRows(
    getDocsDb(projectRoot),
    `SELECT file_path FROM doc_snapshots WHERE snapshot_id IN (SELECT MAX(snapshot_id) FROM doc_snapshots GROUP BY file_path) AND NOT ${DAMAGED}`
  );
  return new Set(rows.map((r) => r.file_path));
}
function dropOldVersions(projectRoot, isFollowed) {
  const db = getDocsDb(projectRoot);
  const indexed = new Set(allRows(db, "SELECT file_path FROM doc_index_state UNION SELECT file_path FROM doc_chunks").map((r) => r.file_path));
  const drop = [];
  for (const { file_path, versions } of getVersionedFiles(projectRoot)) {
    const gone = !indexed.has(file_path) && !isFollowed(file_path);
    if (!gone && versions <= LATEST_VERSIONS) continue;
    const all = getFileVersions(projectRoot, file_path);
    drop.push(...gone ? all.map((v) => v.snapshot_id) : versionsToDrop(all));
  }
  if (drop.length === 0) return 0;
  inTransaction(db, () => {
    const remove = db.prepare("DELETE FROM doc_snapshots WHERE snapshot_id = ?");
    for (const id of drop) remove.run(id);
  });
  docsIncrementalVacuum(projectRoot);
  return drop.length;
}
function versionsToDrop(versions) {
  const time = (v) => Date.parse(v.created_at);
  const kept = [];
  const drop = [];
  for (let i = versions.length - 1; i >= LATEST_VERSIONS; i--) {
    const previous = kept[kept.length - 1];
    if (!previous || time(versions[i - 1]) - time(previous) >= OLDER_VERSIONS_GAP_MS) kept.push(versions[i]);
    else drop.push(versions[i].snapshot_id);
  }
  return [...drop, ...kept.slice(0, Math.max(0, kept.length - OLDER_VERSIONS)).map((v) => v.snapshot_id)];
}

// src/docs/indexer.ts
var EMBED_BATCH_SIZE2 = 32;
var buildDocsIndex = serialized(runBuildDocsIndex);
function keepVersion(projectRoot, absolutePath, relativePath) {
  try {
    saveVersion(projectRoot, absolutePath, relativePath);
  } catch (err) {
    logger.error(`Version of ${relativePath} not saved:`, err);
  }
}
async function runBuildDocsIndex(projectRoot, provider, options = {}) {
  const { rebuild = false, onProgress, signal } = options;
  if (!provider.isReady()) {
    onProgress?.({ phase: "Initializing embedding model", current: 0, total: 1 });
    await provider.initialize();
  }
  if (rebuild) {
    logger.info("Rebuilding docs index from scratch...");
  }
  prepareDocsVectorIndex(projectRoot, provider.identity, { resetAll: rebuild });
  const files = resolveSourceFiles(projectRoot);
  const totalFiles = files.length;
  onProgress?.({ phase: "Scanning sources", current: 0, total: totalFiles });
  const versioned = filesWithUsableVersion(projectRoot);
  let totalChunks = 0;
  let totalEmbedded = 0;
  let filesProcessed = 0;
  let skipped = 0;
  const errors = [];
  for (let fi = 0; fi < files.length; fi++) {
    if (signal?.aborted) break;
    const { absolutePath, relativePath, category } = files[fi];
    onProgress?.({
      phase: "Indexing docs",
      current: fi + 1,
      total: totalFiles,
      detail: relativePath
    });
    try {
      const stat = statSync5(absolutePath);
      if (stat.size > MAX_FILE_SIZE) {
        skipped++;
        continue;
      }
      const fileMtime = stat.mtime.toISOString();
      if (!rebuild) {
        const indexState = getDocIndexState(projectRoot, relativePath);
        if (indexState && indexState.file_size === stat.size && indexState.file_mtime === fileMtime) {
          if (!versioned.has(relativePath)) keepVersion(projectRoot, absolutePath, relativePath);
          skipped++;
          continue;
        }
      }
      keepVersion(projectRoot, absolutePath, relativePath);
      clearDocFile(projectRoot, relativePath);
      const { chunks, sections } = chunkFile(absolutePath, relativePath, category);
      if (chunks.length === 0) {
        setDocIndexState(projectRoot, relativePath, stat.size, fileMtime);
        skipped++;
        continue;
      }
      totalChunks += chunks.length;
      if (sections.length > 0) {
        insertDocSections(projectRoot, sections);
      }
      const chunkData = chunks.map((c) => ({
        ...c,
        file_modified: fileMtime
      }));
      for (let i = 0; i < chunkData.length; i += EMBED_BATCH_SIZE2) {
        const batch = chunkData.slice(i, i + EMBED_BATCH_SIZE2);
        const texts = batch.map((c) => c.embed_text);
        const embeddings = await provider.embed(texts);
        const inserted = insertDocChunks(projectRoot, batch, embeddings);
        totalEmbedded += inserted;
      }
      setDocIndexState(projectRoot, relativePath, stat.size, fileMtime);
      filesProcessed++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(`Error processing doc ${relativePath}:`, msg);
      if (errors.length < 5) {
        errors.push(`${relativePath}: ${msg.slice(0, 200)}`);
      }
    }
  }
  let deletedFiles = 0;
  let removedFiles = 0;
  if (!signal?.aborted) {
    ({ deleted: deletedFiles, removed: removedFiles } = removeLongDeletedFiles(projectRoot));
    if (removedFiles > 0) logger.info(`Removed ${removedFiles} long deleted file(s) from the index`);
  }
  try {
    const followed = new Set(files.map((f) => f.relativePath));
    const stateOf = fileStateLookup(projectRoot);
    const dropped = dropOldVersions(projectRoot, (path) => followed.has(path) || stateOf(path) === "unreachable");
    if (dropped > 0) logger.info(`Dropped ${dropped} old version(s)`);
  } catch (err) {
    logger.error("Old versions not dropped:", err);
  }
  logger.info(
    `Docs indexing complete: ${totalChunks} chunks, ${totalEmbedded} embedded, ${filesProcessed} files, ${skipped} skipped`
  );
  return { totalChunks, totalEmbedded, filesProcessed, skipped, deletedFiles, removedFiles, errors };
}

// src/background-index.ts
var SOUVENIR_DIR = getSouvenirDir();
var LOCK_FILE = join6(SOUVENIR_DIR, "bg-index.lock");
var LAST_RUN_FILE = join6(SOUVENIR_DIR, "bg-index.last");
var MIN_INTERVAL_MS = 3e4;
var UPGRADE_BUDGET_MS = 5 * 6e4;
var COMPACT_BUDGET_MS = 5 * 6e4;
mkdirSync2(SOUVENIR_DIR, { recursive: true });
try {
  const lastRun = parseInt(readFileSync5(LAST_RUN_FILE, "utf-8"), 10);
  if (!isNaN(lastRun) && Date.now() - lastRun < MIN_INTERVAL_MS) {
    process.exit(0);
  }
} catch {
}
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}
function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync2(LOCK_FILE, "wx");
      writeSync(fd, String(process.pid));
      closeSync2(fd);
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const holder = parseInt(readFileSync5(LOCK_FILE, "utf-8"), 10);
      if (!isNaN(holder) && isRunning(holder)) return false;
      try {
        unlinkSync(LOCK_FILE);
      } catch {
      }
    }
  }
  return false;
}
if (!acquireLock()) {
  process.exit(0);
}
async function run() {
  const archive = await archiveProjects(listProjectDirsOnDisk());
  for (const err of archive.errors) {
    process.stderr.write(`[souvenir] Archive error: ${err}
`);
  }
  if (archive.errors.length > 0) process.exitCode = 1;
  try {
    await index();
  } finally {
    await compact();
  }
}
async function compact() {
  setPriority(constants2.priority.PRIORITY_BELOW_NORMAL);
  try {
    await compactStorage(getDb(), { deadline: Date.now() + COMPACT_BUDGET_MS });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`could not go on compacting the database (${reason}). Nothing is lost, the next run tries again${/full/i.test(reason) ? ": free some disk space" : ""}`);
  }
}
async function index() {
  const config = getConfig();
  const projectRoot = config.cwd;
  const hasDocs = docsDbExists(projectRoot) && getDocSources(projectRoot).length > 0;
  if (hasDocs) recordWorkDay(projectRoot);
  const hasOutdated = getTranscriptsWithOldChunks(CHUNK_TEXT_FORMAT).length > 0;
  if (!config.currentProject && !hasDocs && !hasOutdated) return;
  const provider = createEmbeddingProvider(config);
  try {
    await provider.initialize();
    if (config.currentProject) {
      const result = await buildIndex(provider, [config.currentProject], { rebuild: false });
      if (result.totalEmbedded > 0) {
        process.stderr.write(`[souvenir] Background index: ${result.totalEmbedded} new transcript chunks
`);
      }
    }
    if (hasDocs) {
      const docsResult = await buildDocsIndex(projectRoot, provider, { rebuild: false });
      if (docsResult.totalEmbedded > 0) {
        process.stderr.write(`[souvenir] Background index: ${docsResult.totalEmbedded} new doc chunks
`);
      }
    }
    if (hasOutdated) {
      const upgrade = await upgradeOldChunks(provider, { deadline: Date.now() + UPGRADE_BUDGET_MS });
      for (const err of upgrade.errors) {
        process.stderr.write(`[souvenir] Re-index error: ${err}
`);
      }
      if (upgrade.errors.length > 0) process.exitCode = 1;
    }
  } finally {
    await provider.dispose();
  }
}
run().catch((err) => {
  process.stderr.write(`[souvenir] Background index error: ${err?.message || err}
`);
  process.exitCode = 1;
}).finally(() => {
  writeFileSync(LAST_RUN_FILE, String(Date.now()));
  try {
    unlinkSync(LOCK_FILE);
  } catch {
  }
});
