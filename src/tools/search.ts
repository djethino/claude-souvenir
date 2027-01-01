import { textSearch } from '../search/text-search.js';
import { formatSearchResult } from '../transcript/formatter.js';
import { archiveErrorNote, ensureArchived, findSession, listProjectDirs, resolveCurrentSession } from '../archive/catalog.js';
import { getConfig } from '../config.js';
import { resolveProjectDir } from '../utils/paths.js';
import { searchSemantic, getProjectChunkCount, getIndexProgress, isProjectIndexed } from '../db/store.js';
import type { TextChunkRow, VecSearchResult } from '../db/store.js';
import { withChunkText } from '../embedding/chunk-text.js';
import { getOrCreateProvider, errorMessage } from './helpers.js';
import { busyAdvice } from './compact-notice.js';
import { buildIndex } from '../db/indexer.js';
import { logger } from '../utils/logger.js';
import { applySessionDensityBoost } from '../search/density-boost.js';
import { CopyMerger, sessionsOf } from '../search/copies.js';
import type { SearchResult } from '../transcript/types.js';
import { docsDbExists, getDocsChunkCount } from '../docs/store.js';
import { getFileVersions } from '../docs/versions.js';
import type { DocCategory } from '../docs/store.js';
import { searchFiles } from '../docs/search.js';
import type { FileSearchResult } from '../docs/search.js';
import { DELETED_FILE_WORK_DAYS } from '../docs/missing.js';
import type { ToolContext } from './helpers.js';
import { createProgressNotifier } from './helpers.js';

/**
 * Number of results for a header: "N", or "N+" when more may exist beyond those fetched.
 */
function resultCount(total: number, more: boolean): string {
  return more ? `${total}+` : `${total}`;
}

/**
 * Pagination footer. `more`: results may exist beyond the `total` fetched (semantic searches fetch
 * only what the page needs plus one), so the next page is offered even when this one ends the list.
 * `nextScore`, the score of the first result of the next page, tells whether it is worth reading:
 * close to this page's scores, keep going; far below, the rest is weaker matches.
 */
function pageFooter(endIndex: number, maxResults: number, total: number, more: boolean, nextScore?: number): string {
  if (endIndex >= total && !more) return `\n--- All ${total} results shown ---`;
  const page = more
    ? `Page ${Math.ceil(endIndex / maxResults)}`
    : `Page ${Math.ceil(endIndex / maxResults)}/${Math.ceil(total / maxResults)}`;
  const remaining = endIndex < total ? `${total - endIndex}${more ? '+' : ''} more results` : 'more results';
  const best = nextScore !== undefined ? ` (best score: ${nextScore.toFixed(2)})` : '';
  return `\n--- ${page} | ${remaining}${best} | Next page: offset=${endIndex} ---`;
}

/**
 * Index new messages before a semantic search. Returns a note for the answer when the index may
 * lack recent messages: the search still runs on what is indexed, but Claude must know the
 * results can be incomplete instead of taking them as everything there is.
 */
/** Projects whose first indexation this process runs in the background. */
const firstIndexations = new Set<string>();

/** Start the first indexation of a project in the background, unless this process already runs it. */
function startFirstIndexation(provider: ReturnType<typeof getOrCreateProvider>, projectDir: string): void {
  if (firstIndexations.has(projectDir)) return;
  firstIndexations.add(projectDir);
  void buildIndex(provider, [projectDir], { rebuild: false })
    .catch((err) => logger.warn(`First indexation of ${projectDir} failed:`, err))
    .finally(() => firstIndexations.delete(projectDir));
}

/** What a search says while a project's first indexation runs: how far it is, what to do. */
function firstIndexationNote(projectDir: string): string {
  const { indexedLines, totalLines } = getIndexProgress(projectDir);
  const progress = totalLines === 0
    ? "its conversations are being copied into souvenir's database first"
    : `${Math.floor((indexedLines / totalLines) * 100)}% done (${indexedLines.toLocaleString('en-US')} of ${totalLines.toLocaleString('en-US')} transcript lines)`;
  return `Note: this project is being indexed for the first time, in the background: ${progress}. Semantic results only cover what is indexed so far: search again later for complete results (souvenir_index action="status" shows the progress). Text mode already searches every conversation.`;
}

async function indexBeforeSemanticSearch(
  provider: ReturnType<typeof getOrCreateProvider>,
  projectDirs: string[],
  ctx: ToolContext | undefined,
): Promise<string | null> {
  if (projectDirs.length !== 1) {
    // Several projects: indexing them all here could take minutes; the background index only covers the current one
    return 'Note: across several projects, only messages already indexed are searched: recent sessions of other projects may be missing (souvenir_index action="build" project="all" indexes them; text mode searches the whole archive).';
  }
  const projectDir = projectDirs[0];
  if (!isProjectIndexed(projectDir)) {
    // First indexation of the project: it can take long, it goes on in the background
    startFirstIndexation(provider, projectDir);
    return firstIndexationNote(projectDir);
  }
  try {
    // Every new message of the project is indexed first: the search covers the whole conversation
    const result = await buildIndex(provider, projectDirs, { rebuild: false, onProgress: createProgressNotifier(ctx) });
    if (result.errors.length === 0) return null;
    const count = result.errors.length >= 5 ? '5 or more' : String(result.errors.length); // buildIndex keeps the first 5
    return `Note: ${count} transcript(s) could not be indexed, so their newest messages may be missing from semantic results (first error: ${result.errors[0]}). Text mode searches the whole archive.`;
  } catch (err) {
    logger.warn('Indexing before search failed:', err);
    return `Note: indexing new messages failed (${errorMessage(err)}), so the latest messages may be missing from semantic results. Text mode searches the whole archive.`;
  }
}

/** Note for text matches when some transcripts could not be read (their matches are missing). */
function unreadableNote(unreadable: string[]): string | null {
  if (unreadable.length === 0) return null;
  return `Note: ${unreadable.length} transcript(s) could not be read, their matches are missing (${unreadable.slice(0, 3).join('; ')}${unreadable.length > 3 ? '; …' : ''}).`;
}

/** Session metadata for result lists, read once per session and search. */
function sessionMetadataLookup(): (sessionId: string, projectDir: string) => ReturnType<typeof findSession> {
  const cache = new Map<string, ReturnType<typeof findSession>>();
  return (sessionId, projectDir) => {
    if (!cache.has(sessionId)) cache.set(sessionId, findSession(sessionId, projectDir));
    return cache.get(sessionId) ?? null;
  };
}

/** Note for the semantic matches left out because their text could not be cut again from the archive. */
function chunkTextNote(problems: string[]): string | null {
  return problems.length > 0 ? `Note: some semantic matches are not shown: ${problems.join(' ')}` : null;
}

/** A semantic match (one indexed chunk) as a search result with the given score. */
function semanticResult(
  vr: VecSearchResult & TextChunkRow,
  score: number,
  query: string,
  metadataOf: ReturnType<typeof sessionMetadataLookup>,
): SearchResult {
  const meta = metadataOf(vr.session_id, vr.project_dir);
  return {
    sessionId: vr.session_id,
    projectDir: vr.project_dir,
    entryUuid: vr.entry_uuid || undefined,
    role: vr.role || 'turn',
    content: vr.content_text,
    snippet: extractSmartSnippet(vr.content_text, query),
    timestamp: vr.timestamp || undefined,
    lineNumber: vr.line_number || 0,
    score,
    sessionSummary: meta?.summary,
    sessionFirstPrompt: meta?.firstPrompt,
  };
}

/**
 * Extract a smart snippet from content, trying to center on query words.
 * For semantic search where we don't have exact match positions.
 */
function extractSmartSnippet(content: string, query: string, maxLen: number = 250): string {
  const contentLower = content.toLowerCase();
  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);

  // Try to find the first significant query word in content
  let bestPos = -1;
  for (const word of words) {
    const pos = contentLower.indexOf(word);
    if (pos !== -1) {
      bestPos = pos;
      break;
    }
  }

  if (bestPos === -1) {
    // No match found, return start of content
    const snippet = content.slice(0, maxLen);
    return (snippet.length < content.length ? snippet + '...' : snippet).replace(/\n/g, ' ');
  }

  // Center the snippet on the match
  const halfLen = Math.floor(maxLen / 2);
  const start = Math.max(0, bestPos - halfLen);
  const end = Math.min(content.length, bestPos + halfLen);

  let snippet = content.slice(start, end);
  if (start > 0) snippet = '...' + snippet;
  if (end < content.length) snippet = snippet + '...';

  return snippet.replace(/\n/g, ' ');
}

export type SearchSource = 'transcripts' | 'docs' | 'code' | 'config' | 'project' | 'all';

interface SearchParams {
  query: string;
  mode?: 'text' | 'semantic' | 'hybrid';
  source?: SearchSource;
  project?: string;
  session_id?: string;
  role?: 'user' | 'assistant' | 'both';
  date_from?: string;
  date_to?: string;
  include_subagents?: boolean;
  max_results?: number;
  offset?: number;
  case_sensitive?: boolean;
  regex?: boolean;
}

export async function handleSouvenirSearch(params: SearchParams, ctx?: ToolContext): Promise<string> {
  const source = params.source || 'transcripts';
  if (source === 'transcripts') return await searchConversations(params, source, ctx);
  if (source === 'all') return await searchEverything(params, ctx);
  return await performDocsSearch(params, getConfig(), source, params.mode || 'hybrid');
}

/**
 * source="all": the conversations, then the files, each with its own list and pages (their scores
 * do not compare). One that fails says so and leaves the other's results; both failing is an error.
 */
async function searchEverything(params: SearchParams, ctx?: ToolContext): Promise<string> {
  const config = getConfig();
  const failures: string[] = [];
  const attempt = async (search: () => Promise<string>): Promise<string> => {
    try {
      return await search();
    } catch (err) {
      const message = errorMessage(err);
      logger.warn('One half of a search of everything failed:', err);
      failures.push(message);
      return [`Error: ${message}`, busyAdvice(message)].filter(Boolean).join('\n');
    }
  };
  const conversations = await attempt(() => searchConversations(params, 'all', ctx));
  const files = await attempt(() => performDocsSearch(params, config, 'all', params.mode || 'hybrid'));
  if (failures.length === 2) throw new Error([...new Set(failures)].join('; '));

  const whose = params.project === 'all' ? 'all projects' : params.project ?? 'current project';
  const ignored = params.session_id || params.date_from || params.date_to || (params.role && params.role !== 'both');
  const filters = ignored ? '; the session, role and date filters do not apply to files' : '';
  return `=== Conversations (${whose}) ===\n${conversations}\n\n=== Indexed files (current project only: ${config.cwd}${filters}) ===\n${files}`;
}

async function searchConversations(params: SearchParams, source: 'transcripts' | 'all', ctx?: ToolContext): Promise<string> {
  const config = getConfig();
  const mode = params.mode || 'hybrid';

  // Resolve project dirs
  let projectDirs: string[];
  if (params.project === 'all') {
    projectDirs = listProjectDirs();
  } else if (params.project) {
    projectDirs = [resolveProjectDir(params.project)];
  } else if (config.currentProject) {
    projectDirs = [config.currentProject];
  } else {
    return 'Error: No project specified and could not detect current project. Use the "project" parameter or set "all" to search all projects.';
  }

  // Searches read the archive: copy what Claude Code wrote since the last copy first
  const archiveNote = archiveErrorNote(await ensureArchived(projectDirs, createProgressNotifier(ctx)));

  // Resolve "current" session_id
  if (params.session_id === 'current') {
    const resolved = resolveCurrentSession(config.currentProject || undefined);
    if (!resolved) {
      return 'Error: Could not determine current session.';
    }
    params = { ...params, session_id: resolved };
  }

  const maxResults = Math.min(params.max_results || 10, 50);

  let result: string;

  if (mode === 'text') {
    result = await performTextSearch(params, projectDirs, maxResults);
  } else if (mode === 'semantic') {
    result = await performSemanticSearch(params, projectDirs, maxResults, ctx);
  } else if (mode === 'hybrid') {
    result = await performHybridSearch(params, projectDirs, maxResults, ctx);
  } else {
    return `Unknown search mode: "${mode}". Use "text", "semantic", or "hybrid".`;
  }

  // Cross-reference hint: check docs DB for related content
  if (source === 'transcripts') {
    const docsHint = await getDocsXrefHint(params.query, config);
    if (docsHint) {
      result += `\n${docsHint}`;
    }
  }

  return archiveNote ? `${archiveNote}\n\n${result}` : result;
}

async function performTextSearch(
  params: {
    query: string;
    session_id?: string;
    role?: 'user' | 'assistant' | 'both';
    date_from?: string;
    date_to?: string;
    include_subagents?: boolean;
    max_results?: number;
    offset?: number;
    case_sensitive?: boolean;
    regex?: boolean;
  },
  projectDirs: string[],
  maxResults: number,
): Promise<string> {
  // Fetch all results (no pagination) so density boost can re-rank across sessions
  const result = await textSearch({
    query: params.query,
    projectDirs,
    sessionId: params.session_id,
    role: params.role || 'both',
    dateFrom: params.date_from,
    dateTo: params.date_to,
    includeSubagents: params.include_subagents ?? false,
    maxResults: Infinity,
    offset: 0,
    caseSensitive: params.case_sensitive ?? false,
    regex: params.regex ?? false,
  });

  const note = unreadableNote(result.unreadable);
  const noteBlock = note ? `${note}\n\n` : '';

  if (result.results.length === 0) {
    return `${noteBlock}No results found for "${params.query}" (searched ${result.filesSearched} files).`;
  }

  // Apply session density boost before pagination
  const { results: boostedResults, sessionHitCounts } = applySessionDensityBoost(result.results);

  const offset = params.offset || 0;
  const sliced = boostedResults.slice(offset, offset + maxResults);
  const total = boostedResults.length;
  const endIndex = offset + sliced.length;
  if (sliced.length === 0) return `${noteBlock}No results after offset ${offset} for "${params.query}" (${total} in all).`;

  const header = `${noteBlock}Found ${total} result(s) for "${params.query}" (showing ${offset + 1}-${endIndex}, searched ${result.filesSearched} files):\n`;

  const formatted = sliced.map((r, i) =>
    formatSearchResult(r, offset + i, sessionHitCounts.get(r.sessionId)),
  );

  let footer = pageFooter(endIndex, maxResults, total, false, boostedResults[endIndex]?.score);

  // Add semantic hint if index is available
  const hint = await getSemanticHint(params.query, projectDirs);
  if (hint) {
    footer += `\n${hint}`;
  }

  return header + '\n' + formatted.join('\n\n') + footer;
}

async function performSemanticSearch(
  params: {
    query: string;
    project?: string;
    session_id?: string;
    role?: 'user' | 'assistant' | 'both';
    date_from?: string;
    date_to?: string;
    include_subagents?: boolean;
    max_results?: number;
    offset?: number;
  },
  projectDirs: string[],
  maxResults: number,
  ctx?: ToolContext,
): Promise<string> {
  const config = getConfig();

  // Get singleton provider and initialize
  const provider = getOrCreateProvider(config);
  try {
    if (!provider.isReady()) {
      await provider.initialize();
    }

    const indexNote = await indexBeforeSemanticSearch(provider, projectDirs, ctx);

    const queryEmbedding = await provider.embedQuery(params.query);

    // Search each project dir (use first one for single project filter)
    const projectDir = projectDirs.length === 1 ? projectDirs[0] : undefined;

    // One more than the page needs: if it comes back, a next page exists
    const offset = params.offset || 0;
    const topK = offset + maxResults + 1;
    const found = searchSemantic(provider.identity, queryEmbedding, {
      topK,
      projectDir,
      sessionId: params.session_id,
      includeSubagents: params.include_subagents ?? false,
      speaker: params.role === 'both' ? undefined : params.role,
      dateFrom: params.date_from,
      dateTo: params.date_to,
    });
    const more = found.length === topK;
    const { chunks: vecResults, problems } = withChunkText(found);
    const notes = [indexNote, chunkTextNote(problems)].filter(Boolean).join('\n');
    const noteBlock = notes ? `${notes}\n\n` : '';

    if (vecResults.length === 0) {
      return indexNote
        ? `${noteBlock}No semantic results for "${params.query}" in what is indexed so far.`
        : `${noteBlock}No semantic results found for "${params.query}". The index may be empty for the specified project. Run souvenir_index with action="status" to check.`;
    }

    // Convert all results to SearchResult format (no pagination yet)
    const metadataOf = sessionMetadataLookup();
    // Parts of one long exchange share its line: the closest part (results are sorted by distance) stands for it
    const seen = new Set<string>();
    const distinct = vecResults.filter((vr) => {
      const key = `${vr.session_id}:${vr.line_number}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // A resumed session's copies of an exchange are merged into one result that names their sessions
    const copies = new CopyMerger();
    const allResults: SearchResult[] = distinct
      .map((vr) => semanticResult(vr, 1 - vr.distance, params.query, metadataOf)) // cosine distance → similarity
      .filter((r) => !copies.isCopy(r, r.content));

    // Apply session density boost before pagination
    const { results: boostedResults, sessionHitCounts } = applySessionDensityBoost(allResults);

    const sliced = boostedResults.slice(offset, offset + maxResults);
    const total = boostedResults.length;
    const endIndex = offset + sliced.length;
    if (sliced.length === 0) return `${noteBlock}No semantic results after offset ${offset} for "${params.query}" (${total} in all).`;

    const header = `${noteBlock}Found ${resultCount(total, more)} semantic result(s) for "${params.query}" (showing ${offset + 1}-${endIndex}):\n`;
    const formatted = sliced.map((r, i) => formatSearchResult(r, offset + i, sessionHitCounts.get(r.sessionId)));

    return header + '\n' + formatted.join('\n\n') + pageFooter(endIndex, maxResults, total, more, boostedResults[endIndex]?.score);
  } catch (err) {
    return `Semantic search error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function performHybridSearch(
  params: {
    query: string;
    project?: string;
    session_id?: string;
    role?: 'user' | 'assistant' | 'both';
    date_from?: string;
    date_to?: string;
    include_subagents?: boolean;
    max_results?: number;
    offset?: number;
    case_sensitive?: boolean;
    regex?: boolean;
  },
  projectDirs: string[],
  maxResults: number,
  ctx?: ToolContext,
): Promise<string> {
  // Each half fetches enough candidates for the requested page (twice its depth, as the merge
  // re-ranks them): fetching from the top for page 1 only made every later page empty
  const offset = params.offset || 0;
  const depth = (offset + maxResults) * 2;

  // Run text and semantic search in parallel
  const textPromise = textSearch({
    query: params.query,
    projectDirs,
    sessionId: params.session_id,
    role: params.role || 'both',
    dateFrom: params.date_from,
    dateTo: params.date_to,
    includeSubagents: params.include_subagents ?? false,
    maxResults: depth,
    offset: 0,
    caseSensitive: params.case_sensitive ?? false,
    regex: params.regex ?? false,
  }).then(
    (result) => ({ ...result, error: null as string | null }),
    (err) => {
      logger.warn('Text search failed in hybrid mode:', err);
      return { results: [] as SearchResult[], totalMatches: 0, filesSearched: 0, unreadable: [] as string[], error: errorMessage(err) };
    },
  );

  const semanticPromise = (async () => {
    try {
      const config = getConfig();
      const provider = getOrCreateProvider(config);
      if (!provider.isReady()) {
        await provider.initialize();
      }

      const indexNote = await indexBeforeSemanticSearch(provider, projectDirs, ctx);

      const queryEmbedding = await provider.embedQuery(params.query);
      const projectDir = projectDirs.length === 1 ? projectDirs[0] : undefined;

      const { chunks: results, problems } = withChunkText(searchSemantic(provider.identity, queryEmbedding, {
        topK: depth,
        projectDir,
        sessionId: params.session_id,
        includeSubagents: params.include_subagents ?? false,
        speaker: params.role === 'both' ? undefined : params.role,
        dateFrom: params.date_from,
        dateTo: params.date_to,
      }));

      return { results, error: null as string | null, indexNote: [indexNote, chunkTextNote(problems)].filter(Boolean).join('\n') || null };
    } catch (err) {
      logger.warn('Semantic search failed in hybrid mode:', err);
      return { results: [] as Array<VecSearchResult & TextChunkRow>, error: errorMessage(err), indexNote: null };
    }
  })();

  const [textResult, semantic] = await Promise.all([textPromise, semanticPromise]);
  const vecResults = semantic.results;
  // Hybrid degrades to one side when the other fails, or searches an incomplete index: say so instead of hiding it
  const notices = [
    semantic.error && `Note: semantic search unavailable, showing text matches only (${semantic.error})`,
    textResult.error && `Note: text search failed, showing semantic matches only (${textResult.error})`,
    unreadableNote(textResult.unreadable),
    semantic.indexNote,
  ].filter(Boolean).join('\n');
  const noticeBlock = notices ? `${notices}\n\n` : '';

  // Merge results
  const merged = new Map<string, SearchResult>();
  // Text results by entry: a semantic match on a copy of the same entry (resumed session) joins it
  const textByEntry = new Map<string, SearchResult>();

  // Add text results (copies across sessions already merged by textSearch)
  for (const r of textResult.results) {
    const result = { ...r, score: r.score * 0.4 }; // Text weight: 0.4
    merged.set(`${r.sessionId}:${r.lineNumber}`, result);
    if (r.entryUuid) textByEntry.set(r.entryUuid, result);
  }

  // Add/merge semantic results
  const metadataOf = sessionMetadataLookup();
  const copies = new CopyMerger();
  // Parts of one long exchange share its line: the closest part (vecResults are sorted by distance) stands for it
  const semanticKeys = new Set<string>();
  for (const vr of vecResults) {
    const key = `${vr.session_id}:${vr.line_number}`;
    if (semanticKeys.has(key)) continue;
    semanticKeys.add(key);
    const result = semanticResult(vr, (1 - vr.distance) * 0.6, params.query, metadataOf); // Semantic weight: 0.6
    if (copies.isCopy(result, result.content)) continue;

    // Found by both searches: in the same session at the same line, or as copies of one entry
    const textMatch = textByEntry.get(result.entryUuid ?? '');
    const sameEntry = textMatch && sessionsOf(textMatch).includes(result.sessionId) ? textMatch : undefined;
    const existing = merged.get(key) ?? sameEntry;
    if (existing) {
      existing.score += result.score;
    } else {
      merged.set(key, result);
    }
  }

  // Sort by combined score, then apply session density boost
  const allResults = [...merged.values()].sort((a, b) => b.score - a.score);
  const { results: boostedResults, sessionHitCounts } = applySessionDensityBoost(allResults);

  const sliced = boostedResults.slice(offset, offset + maxResults);
  const total = boostedResults.length;

  if (sliced.length === 0) {
    return total === 0
      ? `${noticeBlock}No results found for "${params.query}".`
      : `${noticeBlock}No hybrid results after offset ${offset} for "${params.query}" (${total} in all).`;
  }

  // Either half may hold candidates beyond the depth fetched
  const more = textResult.totalMatches > textResult.results.length || vecResults.length === depth;
  const endIndex = offset + sliced.length;

  const header = `${noticeBlock}Found ${resultCount(total, more)} hybrid result(s) for "${params.query}" (showing ${offset + 1}-${endIndex}):\n`;
  const formatted = sliced.map((r, i) => formatSearchResult(r, offset + i, sessionHitCounts.get(r.sessionId)));

  const footer = pageFooter(endIndex, maxResults, total, more, boostedResults[endIndex]?.score);

  return header + '\n' + formatted.join('\n\n') + footer;
}

/**
 * Generate a hint about semantic search availability for text search results.
 *
 * Two strategies depending on provider state:
 * - Provider loaded in memory: embed query + KNN count → "Hint: N+ semantic results (best: X.XX)"
 * - Provider not loaded: SQL COUNT on chunks → "Hint: Semantic index available (N chunks)"
 * - No DB: null (no hint)
 */
async function getSemanticHint(query: string, projectDirs: string[]): Promise<string | null> {
  try {
    // Check if there's an index at all before loading the provider
    const projectDir = projectDirs.length === 1 ? projectDirs[0] : undefined;
    if (projectDir) {
      const count = getProjectChunkCount(projectDir);
      if (count === 0) return null;
    }

    // Load provider (singleton — first call loads the model, subsequent calls are instant)
    const config = getConfig();
    const provider = getOrCreateProvider(config);
    if (!provider.isReady()) {
      await provider.initialize();
    }

    const queryEmbedding = await provider.embedQuery(query);
    const probeResults = searchSemantic(provider.identity, queryEmbedding, { topK: 5, projectDir });
    if (probeResults.length > 0) {
      const bestScore = (1 - probeResults[0].distance).toFixed(2);
      return `--- Hint: ${probeResults.length}+ semantic results available (best score: ${bestScore}). Use mode="semantic" or mode="hybrid" for meaning-based search. ---`;
    }

    return null;
  } catch {
    // Hint is non-critical — fail silently
    return null;
  }
}

// ---------------------------------------------------------------------------
// Docs search (source = docs/code/config/project, files half of all)
// ---------------------------------------------------------------------------

function formatRelativeTime(dateStr: string): string {
  const d = new Date(dateStr);
  const now = Date.now();
  const diffMs = now - d.getTime();
  if (diffMs < 0) return 'just now';
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  if (hours < 1) return `${Math.floor(diffMs / (1000 * 60))}min ago`;
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

const STATE_LABELS = {
  present: '',
  deleted: ' [DELETED: no longer on disk]',
  unreachable: ' [NOT FOUND: its drive or folder is not available]',
};

function formatDocResult(
  projectRoot: string,
  result: FileSearchResult,
  index: number,
): string {
  const score = result.score.toFixed(2);
  const modified = result.file_modified ? formatRelativeTime(result.file_modified) : '???';

  const lines = [
    `--- Result ${index + 1} (score: ${score}) ---`,
    `File: ${result.file_path} [${result.category}]${STATE_LABELS[result.state]}`,
    `  Lines ${result.start_line}-${result.end_line} | Modified: ${modified}`,
  ];

  if (result.state === 'deleted') {
    const history = `souvenir_docs action="history" path="${result.file_path}"`;
    lines.push(getFileVersions(projectRoot, result.file_path).some((v) => !v.damaged)
      ? `  Can be restored: ${history} lists its versions`
      : `  No version left to restore; its indexed passages: ${history}`);
  }

  if (result.section_path) {
    lines.push(`  Section: ${result.section_path}`);
  }

  // Snippet: first 250 chars of content
  const snippet = result.content_text.length > 250
    ? result.content_text.slice(0, 250).replace(/\n/g, ' ') + '...'
    : result.content_text.replace(/\n/g, ' ');
  lines.push(`> ${snippet}`);

  return lines.join('\n');
}

async function performDocsSearch(
  params: {
    query: string;
    mode?: 'text' | 'semantic' | 'hybrid';
    source?: SearchSource;
    max_results?: number;
    offset?: number;
  },
  config: ReturnType<typeof getConfig>,
  source: SearchSource,
  mode: string,
): Promise<string> {
  const projectRoot = config.cwd;

  if (!docsDbExists(projectRoot)) {
    return 'No docs database found. Use souvenir_docs action="add" to track project files first.';
  }

  // Determine category filter
  let categoryFilter: DocCategory | undefined;
  if (source === 'docs') categoryFilter = 'doc';
  else if (source === 'code') categoryFilter = 'code';
  else if (source === 'config') categoryFilter = 'config';
  // 'project' and 'all' = all categories in docs DB, no filter

  if (mode === 'text') {
    return 'Text search in docs is not yet supported. Use mode="semantic" or mode="hybrid" for docs search.';
  }

  // Semantic or hybrid search in docs
  const provider = getOrCreateProvider(config);
  if (!provider.isReady()) {
    await provider.initialize();
  }

  const queryEmbedding = await provider.embedQuery(params.query);
  const maxResults = Math.min(params.max_results || 10, 50);
  const offset = params.offset || 0;

  // One more than the page needs: if it comes back, a next page exists
  const topK = offset + maxResults + 1;
  const vecResults = searchFiles(projectRoot, provider.identity, queryEmbedding, { count: topK, category: categoryFilter });
  const more = vecResults.length === topK;

  if (vecResults.length === 0) {
    const label = categoryFilter ? `${categoryFilter} files` : 'project files';
    return `No results found for "${params.query}" in ${label}. Check that files are indexed with souvenir_docs action="status".`;
  }

  const sliced = vecResults.slice(offset, offset + maxResults);
  const total = vecResults.length;
  const endIndex = offset + sliced.length;
  if (sliced.length === 0) return `No results after offset ${offset} for "${params.query}" (${total} in all).`;

  const sourceLabel = categoryFilter || 'project';
  const header = `Found ${resultCount(total, more)} result(s) in ${sourceLabel} files for "${params.query}" (showing ${offset + 1}-${endIndex}):\n`;
  const formatted = sliced.map((r, i) => formatDocResult(projectRoot, r, offset + i));

  let footer = pageFooter(endIndex, maxResults, total, more, vecResults[endIndex]?.score);
  if (sliced.some((r) => r.state === 'deleted')) {
    footer += `\nFiles marked [DELETED] are ranked lower, and leave the index after ${DELETED_FILE_WORK_DAYS} days of work in this project.`;
  }

  // Cross-reference: check transcripts for related content, unless they are searched too
  const xrefHint = source === 'all' ? null : await getTranscriptsXrefHint(params.query, config);
  if (xrefHint) {
    footer += `\n${xrefHint}`;
  }

  return header + '\n' + formatted.join('\n\n') + footer;
}

// ---------------------------------------------------------------------------
// Cross-referencing hints
// ---------------------------------------------------------------------------

/**
 * Quick KNN probe in docs DB when searching transcripts.
 * Shows count + best score + most recent file modification.
 */
async function getDocsXrefHint(
  query: string,
  config: ReturnType<typeof getConfig>,
): Promise<string | null> {
  try {
    const projectRoot = config.cwd;
    if (!docsDbExists(projectRoot)) return null;

    const chunkCount = getDocsChunkCount(projectRoot);
    if (chunkCount === 0) return null;

    const provider = getOrCreateProvider(config);
    if (!provider.isReady()) {
      await provider.initialize();
    }

    const queryEmbedding = await provider.embedQuery(query);
    const probeResults = searchFiles(projectRoot, provider.identity, queryEmbedding, { count: 5 });

    if (probeResults.length > 0) {
      const bestScore = probeResults[0].score.toFixed(2);
      const bestFile = `${probeResults[0].file_path}${STATE_LABELS[probeResults[0].state]}`;
      const modified = probeResults[0].file_modified
        ? formatRelativeTime(probeResults[0].file_modified)
        : '';
      return `--- Docs hint: ${probeResults.length}+ results in project files (best: ${bestScore} in ${bestFile}${modified ? `, modified ${modified}` : ''}). Use source="project" to search docs/code. ---`;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Quick KNN probe in transcripts DB when searching docs.
 * Shows count + best score + recency.
 */
async function getTranscriptsXrefHint(
  query: string,
  config: ReturnType<typeof getConfig>,
): Promise<string | null> {
  try {
    const projectDir = config.currentProject;
    if (!projectDir) return null;

    const count = getProjectChunkCount(projectDir);
    if (count === 0) return null;

    const provider = getOrCreateProvider(config);
    if (!provider.isReady()) {
      await provider.initialize();
    }

    const queryEmbedding = await provider.embedQuery(query);
    const probeResults = searchSemantic(provider.identity, queryEmbedding, { topK: 5, projectDir });

    if (probeResults.length > 0) {
      const bestScore = (1 - probeResults[0].distance).toFixed(2);
      const ts = probeResults[0].timestamp
        ? formatRelativeTime(probeResults[0].timestamp)
        : '';
      return `--- Transcripts hint: ${probeResults.length}+ results in conversations (best: ${bestScore}${ts ? `, ${ts}` : ''}). Use source="transcripts" to search past discussions. ---`;
    }

    return null;
  } catch {
    return null;
  }
}
