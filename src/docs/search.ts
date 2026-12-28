import { searchDocsSemantic } from './store.js';
import type { DocCategory, DocVecSearchResult } from './store.js';
import { fileStateLookup } from './missing.js';
import type { FileState } from './missing.js';
import type { EmbeddingIdentity } from '../embedding/provider.js';

/** A deleted file ranks below a file on disk of close relevance, and stays found when it alone answers. */
const DELETED_WEIGHT = 0.8;
/** Most neighbours sqlite-vec returns. */
const MAX_NEIGHBOURS = 4096;

export interface FileSearchResult extends DocVecSearchResult {
  /** Similarity, lowered for a deleted file */
  score: number;
  state: FileState;
}

/**
 * The `count` best passages of the project's files, best first. Deleted files are ranked lower, so
 * more neighbours than asked are read, until nothing left unread can enter the list: pages follow
 * each other without a repeated or missing result.
 */
export function searchFiles(
  projectRoot: string,
  identity: EmbeddingIdentity,
  queryEmbedding: Float32Array,
  { count, category }: { count: number; category?: DocCategory },
): FileSearchResult[] {
  const stateOf = fileStateLookup(projectRoot);
  const states = new Map<string, FileState>();
  for (let topK = Math.min(count, MAX_NEIGHBOURS); ; topK = Math.min(topK * 2, MAX_NEIGHBOURS)) {
    const found = searchDocsSemantic(projectRoot, identity, queryEmbedding, { topK, category });
    const results = found.map((r) => {
      let state = states.get(r.file_path);
      if (!state) states.set(r.file_path, (state = stateOf(r.file_path)));
      const similarity = 1 - r.distance;
      return { ...r, state, score: state === 'deleted' && similarity > 0 ? similarity * DELETED_WEIGHT : similarity };
    });
    results.sort((a, b) => b.score - a.score || a.chunk_id - b.chunk_id);

    const complete = found.length < topK || topK === MAX_NEIGHBOURS;
    // Passages not read yet score at most as much as the last one read
    const bestUnread = found.length > 0 ? 1 - found[found.length - 1].distance : 0;
    if (complete || results.filter((r) => r.score > bestUnread).length >= count) return results.slice(0, count);
  }
}
