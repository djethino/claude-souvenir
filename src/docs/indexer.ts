import { statSync } from 'fs';
import { logger } from '../utils/logger.js';
import { serialized } from '../utils/serial.js';
import { chunkFile } from './chunker.js';
import type { EmbeddingProvider } from '../embedding/provider.js';
import {
  getDocIndexState,
  setDocIndexState,
  insertDocChunks,
  insertDocSections,
  clearDocFile,
  prepareDocsVectorIndex,
} from './store.js';
import { MAX_FILE_SIZE, resolveSourceFiles } from './files.js';
import { fileStateLookup, removeLongDeletedFiles } from './missing.js';
import { dropOldVersions, filesWithUsableVersion, saveVersion } from './versions.js';

const EMBED_BATCH_SIZE = 32;

export interface DocsIndexProgress {
  phase: string;
  current: number;
  total: number;
  detail?: string;
}

/**
 * Build the docs semantic index for a project.
 * Scans configured sources, detects changes, chunks, and embeds.
 *
 * Builds in this process run one after the other: a "build" or "rebuild" from souvenir_docs can
 * otherwise overlap the background index, and a rebuild recreates the tables the other run writes to.
 */
export const buildDocsIndex = serialized(runBuildDocsIndex);

/** Save a version of a file; a failure is logged and does not stop the index. */
function keepVersion(projectRoot: string, absolutePath: string, relativePath: string): void {
  try {
    saveVersion(projectRoot, absolutePath, relativePath);
  } catch (err) {
    logger.error(`Version of ${relativePath} not saved:`, err);
  }
}

async function runBuildDocsIndex(
  projectRoot: string,
  provider: EmbeddingProvider,
  options: {
    rebuild?: boolean;
    onProgress?: (progress: DocsIndexProgress) => void;
    signal?: AbortSignal;
  } = {},
): Promise<{
  totalChunks: number;
  totalEmbedded: number;
  filesProcessed: number;
  skipped: number;
  /** Indexed files no longer on disk, still searchable */
  deletedFiles: number;
  /** Files deleted long ago, removed from the index by this run */
  removedFiles: number;
  errors: string[];
}> {
  const { rebuild = false, onProgress, signal } = options;

  // The provider's identity (model, vector size) decides how the index is prepared
  if (!provider.isReady()) {
    onProgress?.({ phase: 'Initializing embedding model', current: 0, total: 1 });
    await provider.initialize();
  }

  // A rebuild recreates the vector table, so it also adopts a new model or vector size;
  // otherwise this throws IndexMismatchError when the model changed
  if (rebuild) {
    logger.info('Rebuilding docs index from scratch...');
  }
  prepareDocsVectorIndex(projectRoot, provider.identity, { resetAll: rebuild });

  // Resolve all files from sources
  const files = resolveSourceFiles(projectRoot);
  const totalFiles = files.length;

  onProgress?.({ phase: 'Scanning sources', current: 0, total: totalFiles });

  const versioned = filesWithUsableVersion(projectRoot);
  let totalChunks = 0;
  let totalEmbedded = 0;
  let filesProcessed = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (let fi = 0; fi < files.length; fi++) {
    if (signal?.aborted) break;

    const { absolutePath, relativePath, category } = files[fi];

    onProgress?.({
      phase: 'Indexing docs',
      current: fi + 1,
      total: totalFiles,
      detail: relativePath,
    });

    try {
      const stat = statSync(absolutePath);

      // Skip files that are too large (avoids memory issues + noise)
      if (stat.size > MAX_FILE_SIZE) {
        skipped++;
        continue;
      }

      const fileMtime = stat.mtime.toISOString();

      // Check if file needs re-indexing
      if (!rebuild) {
        const indexState = getDocIndexState(projectRoot, relativePath);
        if (indexState && indexState.file_size === stat.size && indexState.file_mtime === fileMtime) {
          // Every tracked file has a version to restore, even one that has not changed for long
          if (!versioned.has(relativePath)) keepVersion(projectRoot, absolutePath, relativePath);
          skipped++;
          continue;
        }
      }

      keepVersion(projectRoot, absolutePath, relativePath);

      // Clear previous data for this file (re-index)
      clearDocFile(projectRoot, relativePath);

      // Chunk the file
      const { chunks, sections } = chunkFile(absolutePath, relativePath, category);

      if (chunks.length === 0) {
        setDocIndexState(projectRoot, relativePath, stat.size, fileMtime);
        skipped++;
        continue;
      }

      totalChunks += chunks.length;

      // Insert sections (no embedding needed)
      if (sections.length > 0) {
        insertDocSections(projectRoot, sections);
      }

      // Embed in batches
      const chunkData = chunks.map((c) => ({
        ...c,
        file_modified: fileMtime,
      }));

      for (let i = 0; i < chunkData.length; i += EMBED_BATCH_SIZE) {
        const batch = chunkData.slice(i, i + EMBED_BATCH_SIZE);
        const texts = batch.map((c) => c.embed_text);

        const embeddings = await provider.embed(texts);
        const inserted = insertDocChunks(projectRoot, batch, embeddings);
        totalEmbedded += inserted;
      }

      // Update index state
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
    // A file can be out of the index for now: its indexing failed or was stopped, or its drive is not there
    const followed = new Set(files.map((f) => f.relativePath));
    const stateOf = fileStateLookup(projectRoot);
    const dropped = dropOldVersions(projectRoot, (path) => followed.has(path) || stateOf(path) === 'unreachable');
    if (dropped > 0) logger.info(`Dropped ${dropped} old version(s)`);
  } catch (err) {
    logger.error('Old versions not dropped:', err);
  }

  logger.info(
    `Docs indexing complete: ${totalChunks} chunks, ${totalEmbedded} embedded, ` +
    `${filesProcessed} files, ${skipped} skipped`,
  );

  return { totalChunks, totalEmbedded, filesProcessed, skipped, deletedFiles, removedFiles, errors };
}
