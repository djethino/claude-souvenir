/** What the tests use of the sources, bundled by scripts/test.mjs. */
export { getDb, closeDb, deleteProject, searchSemantic } from '../src/db/store.js';
export { handleSouvenirIndex } from '../src/tools/index-mgmt.js';
export { handleSouvenirSearch } from '../src/tools/search.js';
export { buildInstructions, MAX_INSTRUCTIONS } from '../src/instructions.js';
export { buildDocsIndex } from '../src/docs/indexer.js';
export { getConfig } from '../src/config.js';
export { disposeSingletonProvider, getOrCreateProvider } from '../src/tools/helpers.js';
export { conversionNote, busyAdvice } from '../src/tools/compact-notice.js';
export { compactStorage, compactProgress } from '../src/db/compact.js';
export { getDocsDb, closeDocsDb, searchDocsSemantic, insertDocChunks } from '../src/docs/store.js';
export { DOCS_CREATE_TABLES } from '../src/docs/schema.js';
export { inTransaction, openDatabase } from '../src/db/sqlite.js';
export { SCHEMA_5_TABLES, createChunkVectorsTable } from '../src/db/schema.js';
export { prepareLines, readBlockLines } from '../src/archive/blocks.js';
export { archivedLines, getArchivedFile, getAttachment } from '../src/archive/store.js';
export { archiveProjects } from '../src/archive/archiver.js';
