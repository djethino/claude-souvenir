/** Which files the folders and files added to the index stand for, and what is left out of them. */

import { readdirSync, statSync } from 'fs';
import { extname, join, relative, resolve } from 'path';
import { detectCategory } from './chunker.js';
import { getDocSources } from './store.js';
import type { DocCategory, DocSourceRow } from './store.js';

/** Larger files are not indexed: dumps, generated data. */
export const MAX_FILE_SIZE = 10 * 1024 * 1024;

/** Folders not read inside an added folder; one added by its own name is. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out',
  '__pycache__', '.venv', 'venv', '.claude',
  '.godot', '.import', 'addons',
]);

/** Hidden folders (starting with .) that are read. */
const VISIBLE_DOT_DIRS = new Set([
  '.claude-plugin', '.github', '.vscode', '.husky',
  '.circleci', '.devcontainer', '.docker',
]);

const SKIP_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
]);

export interface SourceFile {
  absolutePath: string;
  relativePath: string;
  category: DocCategory;
}

export type LeftOutReason = 'folder' | 'hidden folder' | 'link' | 'unreadable' | 'lock file' | 'type' | 'too large';

export interface LeftOut {
  path: string;
  reason: LeftOutReason;
}

interface Scan {
  files: Map<string, SourceFile>;
  leftOut: Map<string, LeftOut>;
}

/** Every file to index, from what was added. Read from the disk each time: new folders are found by themselves. */
export function resolveSourceFiles(projectRoot: string): SourceFile[] {
  return [...scanSources(projectRoot, getDocSources(projectRoot)).files.values()];
}

/** The files of an added file or folder (all of them by default), and what is left out, with the reason. */
export function describeSourceFiles(projectRoot: string, source?: DocSourceRow): { files: SourceFile[]; leftOut: LeftOut[] } {
  const scan = scanSources(projectRoot, source ? [source] : getDocSources(projectRoot));
  for (const [path, file] of scan.files) {
    let size;
    try {
      ({ size } = statSync(file.absolutePath));
    } catch {
      continue; // gone since the folder was read
    }
    if (size <= MAX_FILE_SIZE) continue;
    scan.files.delete(path);
    scan.leftOut.set(path, { path, reason: 'too large' });
  }
  // Left out of one added folder, but added by its own name (which does not lift the size limit)
  for (const { path } of getDocSources(projectRoot)) {
    if (scan.leftOut.get(path)?.reason !== 'too large') scan.leftOut.delete(path);
  }
  return { files: [...scan.files.values()], leftOut: [...scan.leftOut.values()].filter((l) => !scan.files.has(l.path)) };
}

function scanSources(projectRoot: string, sources: DocSourceRow[]): Scan {
  const scan: Scan = { files: new Map(), leftOut: new Map() };
  for (const source of sources) {
    const absolutePath = resolve(projectRoot, source.path);
    if (source.type === 'directory') {
      scanFolder(projectRoot, absolutePath, source, scan);
      continue;
    }
    // A file added by its name, with a category when its type is unknown, is always indexed
    const category = source.category ?? detectCategory(absolutePath);
    const relativePath = projectPath(projectRoot, absolutePath);
    if (category) scan.files.set(relativePath, { absolutePath, relativePath, category });
  }
  return scan;
}

function projectPath(projectRoot: string, absolutePath: string): string {
  return relative(projectRoot, absolutePath).replace(/\\/g, '/');
}

function scanFolder(projectRoot: string, folder: string, source: DocSourceRow, scan: Scan): void {
  const leaveOut = (absolutePath: string, reason: LeftOutReason) => {
    const path = projectPath(projectRoot, absolutePath);
    scan.leftOut.set(path, { path, reason });
  };

  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    leaveOut(folder, 'unreadable');
    return;
  }

  for (const entry of entries) {
    const absolutePath = join(folder, entry.name);
    if (entry.isDirectory()) {
      if (source.recursive === 0) continue;
      if (SKIP_DIRS.has(entry.name)) leaveOut(absolutePath, 'folder');
      else if (entry.name.startsWith('.') && !VISIBLE_DOT_DIRS.has(entry.name)) leaveOut(absolutePath, 'hidden folder');
      else scanFolder(projectRoot, absolutePath, source, scan);
      continue;
    }
    if (source.pattern && !matchSimplePattern(entry.name, source.pattern)) continue;
    if (!entry.isFile()) {
      if (entry.isSymbolicLink()) leaveOut(absolutePath, 'link');
      continue;
    }
    const detected = detectCategory(entry.name);
    if (SKIP_FILES.has(entry.name)) leaveOut(absolutePath, 'lock file');
    else if (!detected) leaveOut(absolutePath, 'type');
    else {
      const relativePath = projectPath(projectRoot, absolutePath);
      if (!scan.files.has(relativePath)) scan.files.set(relativePath, { absolutePath, relativePath, category: source.category ?? detected });
    }
  }
}

/** Simple pattern matching on a file name: "*.ext", "*.{ext1,ext2}" or an exact name. */
function matchSimplePattern(filename: string, pattern: string): boolean {
  const braceMatch = pattern.match(/^\*\.\{(.+)\}$/);
  if (braceMatch) {
    const extensions = braceMatch[1].split(',').map((e) => `.${e.trim()}`);
    return extensions.some((ext) => filename.endsWith(ext));
  }
  const starMatch = pattern.match(/^\*(\..+)$/);
  if (starMatch) return filename.endsWith(starMatch[1]);
  return filename === pattern;
}

const REASONS: Record<LeftOutReason, string> = {
  folder: 'folders of dependencies, builds or tools',
  'hidden folder': 'hidden folders',
  link: 'links, not followed',
  unreadable: 'folders that cannot be read',
  'lock file': 'lock files',
  type: 'file types not supported',
  'too large': `files over ${MAX_FILE_SIZE / 1024 / 1024} MB`,
};

/** What is left out, one line per reason: how many of each name, or every path with `paths`. */
export function formatLeftOut(leftOut: LeftOut[], { paths }: { paths: boolean }): string[] {
  if (leftOut.length === 0) return [];
  const lines = ['Left out of the index:'];
  for (const reason of Object.keys(REASONS) as LeftOutReason[]) {
    const items = leftOut.filter((l) => l.reason === reason).map((l) => l.path);
    if (items.length === 0) continue;
    lines.push(`  ${REASONS[reason]} (${items.length}): ${paths ? items.join(', ') : countNames(items, reason)}`);
  }
  const folder = leftOut.find((l) => l.reason === 'folder' || l.reason === 'hidden folder' || l.reason === 'link');
  const file = leftOut.find((l) => l.reason === 'type' || l.reason === 'lock file');
  if (folder) lines.push(`  To index such a folder anyway, add it by its own path: action="add" path="${folder.path}"`);
  if (file) lines.push(`  To index such a file anyway, add it with a category: action="add" path="${file.path}" category="doc"`);
  if (!paths) lines.push('  action="list" gives every path.');
  return lines;
}

/** Folder names, or file extensions, with how many there are of each. */
function countNames(paths: string[], reason: LeftOutReason): string {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const name = path.slice(path.lastIndexOf('/') + 1);
    const key = reason === 'type' ? extname(name) || name : name || '.';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => (n > 1 ? `${name} (${n})` : name)).join(', ');
}
