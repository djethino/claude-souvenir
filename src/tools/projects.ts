import { existsSync } from 'fs';
import { parse } from 'path';
import { listProjectDirsOnDisk, listSourceFiles } from '../transcript/discovery.js';
import { ensureArchived, archiveErrorNote, getProjectInfo, getSessions, listProjectDirs } from '../archive/catalog.js';
import { getConfig } from '../config.js';
import { deleteProject } from '../db/store.js';
import { resolveProjectDir } from '../utils/paths.js';
import { DECLINED, type Confirm } from './confirm.js';
import { createProgressNotifier, type ToolContext } from './helpers.js';

export async function handleSouvenirProjects(params: {
  search?: string;
  action?: 'list' | 'clean';
  project?: string;
}, confirm: Confirm, ctx?: ToolContext): Promise<string> {
  // A filter the action ignores would make it act on other projects than the ones meant
  if (params.action === 'clean' && params.search !== undefined) {
    return 'Error: "search" only filters the list. To clean one project, give its directory name in "project".';
  }
  if (params.action !== 'clean' && params.project !== undefined) {
    return 'Error: "project" is only for action "clean". To filter the list, use "search".';
  }

  // Projects are read from the archive: copy what Claude Code wrote since the last copy first
  const note = archiveErrorNote(await ensureArchived(listProjectDirsOnDisk(), createProgressNotifier(ctx)));
  const noteBlock = note ? `${note}\n\n` : '';

  if (params.action === 'clean') {
    return noteBlock + (params.project !== undefined ? handleCleanOne(params.project, confirm) : handleClean(confirm));
  }

  const config = getConfig();
  const onDisk = new Set(listProjectDirsOnDisk());

  const projects = listProjectDirs()
    .map((dir) => getProjectInfo(dir))
    .filter((p): p is NonNullable<typeof p> => p !== null);

  let filtered = projects;
  if (params.search) {
    const term = params.search.toLowerCase();
    filtered = projects.filter(
      (p) =>
        (p.originalPath ?? '').toLowerCase().includes(term) ||
        p.dirName.toLowerCase().includes(term),
    );
  }

  filtered.sort((a, b) => {
    const dateA = a.latestDate ? new Date(a.latestDate).getTime() : 0;
    const dateB = b.latestDate ? new Date(b.latestDate).getTime() : 0;
    return dateB - dateA;
  });

  if (filtered.length === 0) {
    return noteBlock + (params.search
      ? `No projects found matching "${params.search}".`
      : 'No projects with conversations found.');
  }

  const lines = [`${noteBlock}Found ${filtered.length} project(s):\n`];

  for (let i = 0; i < filtered.length; i++) {
    const p = filtered[i];
    const latest = p.latestDate ? p.latestDate.slice(0, 10) : '???';
    const oldest = p.oldestDate ? p.oldestDate.slice(0, 10) : '???';

    const tags: string[] = [];
    if (p.dirName === config.currentProject) tags.push('[current]');
    else if (p.originalPath === null) tags.push('[path unknown]');
    else if (!driveAvailable(p.originalPath)) tags.push('[drive not available]');
    else if (!existsSync(p.originalPath)) tags.push('[folder deleted]');
    if (!onDisk.has(p.dirName)) tags.push('[transcripts deleted by Claude Code: read from the archive]');

    lines.push(`${i + 1}. ${p.originalPath ?? p.dirName}${tags.length ? ` ${tags.join(' ')}` : ''}`);
    lines.push(`   Dir: ${p.dirName}`);
    lines.push(`   Sessions: ${p.sessionCount}${p.partialSessions ? ` (${p.partialSessions} partial)` : ''} | Latest: ${latest} | Oldest: ${oldest}`);
    lines.push('');
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Delete what souvenir kept of projects: one named project, or those whose folder was deleted
// ---------------------------------------------------------------------------

/**
 * Mount points of removable or network drives on macOS and Linux: /Volumes/<name>,
 * /media/<user>/<name> (or /media/<name>), /run/media/<user>/<name>, /mnt/<name>. Two levels are
 * checked where a user folder may come first: when unsure, the drive counts as unavailable, and
 * the project is never offered for cleaning.
 */
const POSIX_MOUNT = /^(\/Volumes\/[^/]+|\/media\/[^/]+\/[^/]+|\/media\/[^/]+|\/run\/media\/[^/]+\/[^/]+|\/mnt\/[^/]+)/;

/** Whether the drive of a path is there: an unplugged or unmounted drive is not a deleted folder. */
function driveAvailable(path: string): boolean {
  if (!existsSync(parse(path).root)) return false; // Windows drive letter, network share
  const mount = POSIX_MOUNT.exec(path.replace(/\\/g, '/'));
  return !mount || existsSync(mount[1]);
}

function handleClean(confirm: Confirm): string {
  // Only projects whose folder is known to be gone: never one whose path is unknown, nor one on a
  // drive that is not available right now
  const deleted = listProjectDirs()
    .map((dir) => getProjectInfo(dir))
    .filter((p): p is NonNullable<typeof p> & { originalPath: string } =>
      p !== null && p.originalPath !== null && driveAvailable(p.originalPath) && !existsSync(p.originalPath));

  if (deleted.length === 0) {
    return 'No project with a deleted folder: nothing to clean.';
  }

  const question = [
    `souvenir: delete everything souvenir kept of ${deleted.length} project(s) whose folder no longer exists?`,
    'This deletes their archived conversations, not only the search index. When Claude Code already deleted their transcripts, souvenir\'s archive is the only copy left: it cannot be undone.',
    ...deleted.map((p) => `- ${p.originalPath} (${p.sessionCount} sessions, ${p.oldestDate?.slice(0, 10) ?? '???'} to ${p.latestDate?.slice(0, 10) ?? '???'})`),
  ];
  // Deletes the only copy of conversations: never without the user's answer
  if (!confirm(question.join('\n'), { required: true })) {
    return DECLINED;
  }

  const lines: string[] = [];
  for (const p of deleted) {
    try {
      deleteProject(p.dirName);
      lines.push(`Deleted ${p.originalPath}: ${p.sessionCount} sessions`);
    } catch (err) {
      lines.push(`Error deleting ${p.originalPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  lines.push('', 'Transcript files still in ~/.claude/projects/ are left to Claude Code: souvenir archives them again while they exist.');
  return lines.join('\n');
}

/**
 * Delete what souvenir kept of one project the user named, whether or not its folder exists (the
 * folder itself is never touched). Refused while Claude Code still has files of it: souvenir would
 * archive them again at once, and the excerpts of its partial sessions would be lost for nothing.
 */
function handleCleanOne(project: string, confirm: Confirm): string {
  const dir = resolveProjectDir(project);
  const info = listProjectDirs().includes(dir) ? getProjectInfo(dir) : null; // exact name only
  if (!info) {
    return `Error: no project "${dir}" in souvenir. Use action "list" to get the exact directory name.`;
  }

  const name = info.originalPath ?? dir;
  const source = listSourceFiles(dir);
  const remaining = source.transcripts.length + source.attachments.length;
  if (remaining > 0) {
    return `Error: Claude Code still has ${remaining} file(s) of ${name} in its projects folder: souvenir would archive them again. Nothing was deleted. The user must delete them first, or wait until Claude Code does.`;
  }

  const sessions = getSessions(dir).filter((s) => s.availability !== 'lost');
  const question = [
    `souvenir: delete everything souvenir kept of ${name} (${sessions.length} sessions and their subagents)?`,
    'This deletes its archived conversations, not only the search index. Claude Code no longer has their transcripts: souvenir\'s archive is the only copy left, it cannot be undone. The project folder is not touched.',
    ...sessions.map((s) => `- ${s.created.slice(0, 10) || '???'} ${s.summary || s.firstPrompt.replace(/\s+/g, ' ').slice(0, 80) || s.sessionId}`),
  ];
  // Deletes the only copy of conversations: never without the user's answer
  if (!confirm(question.join('\n'), { required: true })) {
    return DECLINED;
  }

  deleteProject(dir);
  return `Deleted ${name}: ${sessions.length} sessions.`;
}
