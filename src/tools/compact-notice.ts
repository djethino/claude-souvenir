/**
 * What Claude is told while a database made before 0.8.0 is being converted (db/compact.ts).
 * Only when old rows are really there at that moment: a converted database never mentions it.
 */

import { isConverting } from '../db/compact.js';
import { getDb } from '../db/store.js';

/** Tools reading the conversations. souvenir_index is not one: its status tells it in detail. */
const CONVERSATION_TOOLS = new Set(['souvenir_search', 'souvenir_read', 'souvenir_sessions', 'souvenir_projects']);

const CONVERTING = "souvenir is converting its database to a smaller format in the background (once, after an update)";

let told = false;

/** Whether the conversion is going on; false when the database cannot tell. */
function converting(): boolean {
  try {
    return isConverting(getDb());
  } catch {
    return false; // the caller is already reporting an error: this one would hide it
  }
}

/** A note to add to a tool's result: once per session, during the conversion only. */
export function conversionNote(tool: string): string | null {
  if (told || !CONVERSATION_TOOLS.has(tool) || !converting()) return null;
  told = true;
  return `Note: ${CONVERTING}. Nothing is missing from results because of it; calls may only be slower meanwhile. Nothing to do.`;
}

/** What to do about an error saying the database is busy, null for any other error. */
export function busyAdvice(message: string): string | null {
  if (!/database is locked|SQLITE_BUSY/i.test(message)) return null;
  const why = converting() ? CONVERTING : 'another Claude Code session is writing to it';
  return `The database is busy: ${why}. Nothing is lost: call this tool again in a few seconds. Do not delete, move or repair the database files.`;
}
