import { getConfig } from './config.js';
import { readIndexedFiles } from './docs/store.js';
import { countPresent } from './docs/missing.js';
import { errorMessage } from './tools/helpers.js';
import { logger } from './utils/logger.js';

/** Claude Code cuts the instructions of an MCP server at this length (test/search.test.mjs checks it). */
export const MAX_INSTRUCTIONS = 2048;

const INTRO = `souvenir searches this user's past Claude Code conversations and the project's indexed files. It archives every session in full, so sessions stay searchable and readable after Claude Code deletes its own transcripts (after 30 days by default).`;

const GUIDE = `- When the user refers to earlier work ("like we did for X", "as decided last time", "the previous version"), search with souvenir_search before asking them or looking elsewhere, then souvenir_read around_uuid for the full context.
- After a context compaction, when the summary lacks a detail (a decision, an error message, a value), find it in the current session (souvenir_search with session_id "current") instead of asking the user to repeat it.
- For an overview of a directory, use souvenir_tree rather than chains of ls/find/Glob: one call, noise hidden, with line counts (show_lines), recent changes (show_modified) and an extension filter (pattern).
- When a file was damaged or lost (bad edit, wrong checkout, deletion), look at souvenir_docs "history" before any other attempt. Only the files added to souvenir_docs are kept (per project, on request: "list" shows them), snapshotted at most every ~30 s: the last version always, replaced ones for 3 days of work. Before "restore", "diff" the chosen snapshot against the current file to see what restoring would erase. Restore saves the current state as a snapshot first (it can be undone), unlike git checkout, which loses uncommitted work.
- For work done in another project, search with project "all" (souvenir_projects lists them).
- To learn why some code or a commit changed, search the commit hash or the file name in the conversations: the session that made the change holds the reason.
- Past sessions are also resources (souvenir://session/<session_id>) that the user can cite with @; the @ list holds the 50 most recent of the project, souvenir_sessions lists them all, page by page.`;

/**
 * What Claude reads at the start of every session (MCP server instructions): when to reach for
 * souvenir, and that this project has indexed files, only when it has some.
 */
export function buildInstructions(): string {
  return `${INTRO}\n\n${indexedFilesLine()}${GUIDE}`;
}

function indexedFilesLine(): string {
  try {
    const root = getConfig().cwd;
    const counts = countPresent(root, readIndexedFiles(root));
    if (counts.length === 0) return '';
    const files = counts.reduce((sum, c) => sum + c.files, 0);
    return `- This project has ${files} indexed file(s) (${counts.map((c) => c.category).join(', ')}): souvenir_search source "all" searches conversations and files, "project" files only.\n`;
  } catch (err) {
    // The server must start all the same (unreadable index, invalid option): the tools report the error to Claude
    logger.warn(`Cannot tell whether the project has indexed files: ${errorMessage(err)}`);
    return '';
  }
}
