/**
 * How the archive stores transcript lines and saved files (schema 6):
 * - blobs (archive_blobs): the images found in the lines as base64, and the saved files, each
 *   content once however many times it was written (Claude Code repeats an image in several entries);
 * - blocks (archive_blocks): runs of consecutive lines, without those images, compressed together.
 *
 * What is read back is what Claude Code wrote, byte for byte: a base64 text is only taken out when
 * encoding its content again gives the same text.
 *
 * Block content, compressed with brotli: a format byte, the size of the header (uint32), the
 * header, then the bytes of every line without its images. The header holds for each line the
 * number of those bytes, the number of images, and for each image the bytes since the previous one
 * and the hash of its content (numbers as LEB128).
 */

import { createHash } from 'crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'zlib';
import { allRows, getRow, type Db } from '../db/sqlite.js';

const BLOCK_FORMAT = 1;
const PREFIX_BYTES = 5;
/** A block is full from this size (before compression): larger ones compress little better and read slower. */
const BLOCK_BYTES = 256 * 1024;
/** Blocks not full at the end of a transcript (one per copy of its new lines) before they are joined. */
const MAX_OPEN_BLOCKS = 32;
const HASH_BYTES = 16;
/** Shorter base64 texts stay in the line: storing them apart would cost more than it saves. */
const BASE64_TEXT = /[A-Za-z0-9+/]{1024,}={0,2}/g;

function brotli(data: Buffer, quality: number): Buffer {
  return brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
}

export interface PreparedBlob {
  hash: Buffer;
  size: number;
  /** Whether data is compressed (an image rarely gets smaller: kept as it is) */
  packed: boolean;
  data: Buffer;
}

interface PreparedBlock {
  firstLine: number;
  lastLine: number;
  size: number;
  data: Buffer;
}

/** Lines ready to be written: everything slow is done before taking the write lock. */
export interface PreparedLines {
  blocks: PreparedBlock[];
  blobs: Map<string, PreparedBlob>;
}

export function prepareBlob(content: Buffer): PreparedBlob {
  const hash = createHash('sha256').update(content).digest().subarray(0, HASH_BYTES);
  const compressed = brotli(content, 4);
  const packed = compressed.length < content.length * 0.97;
  return { hash, size: content.length, packed, data: packed ? compressed : content };
}

/** Builds the content of one block. */
class BlockBuilder {
  private readonly header: number[] = [];
  private readonly body: Buffer[] = [];
  private bodyBytes = 0;
  private lines = 0;

  constructor(private readonly firstLine: number) {}

  get size(): number {
    return this.header.length + this.bodyBytes;
  }

  private number(value: number): void {
    while (value > 127) {
      this.header.push((value & 127) | 128);
      value = Math.floor(value / 128);
    }
    this.header.push(value);
  }

  add(line: Buffer, images: Array<{ start: number; length: number; hash: Buffer }>): void {
    const kept: Buffer[] = [];
    const gaps: number[] = [];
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

  build(): PreparedBlock {
    const data = packBlock([Buffer.from(this.header)], this.body);
    return { firstLine: this.firstLine, lastLine: this.firstLine + this.lines - 1, size: this.size, data };
  }
}

function packBlock(headers: Buffer[], bodies: Buffer[]): Buffer {
  const prefix = Buffer.alloc(PREFIX_BYTES);
  prefix.writeUInt8(BLOCK_FORMAT, 0);
  prefix.writeUInt32LE(headers.reduce((sum, h) => sum + h.length, 0), 1);
  return brotli(Buffer.concat([prefix, ...headers, ...bodies]), 5);
}

function unpackBlock(data: Uint8Array): { header: Buffer; body: Buffer } {
  const content = brotliDecompressSync(data);
  if (content[0] !== BLOCK_FORMAT) {
    throw new Error(`souvenir: archive block of format ${content[0]}, written by a newer souvenir (restart Claude Code)`);
  }
  const bodyAt = PREFIX_BYTES + content.readUInt32LE(1);
  return { header: content.subarray(PREFIX_BYTES, bodyAt), body: content.subarray(bodyAt) };
}

/** Cut consecutive lines, the first one numbered firstLine, into compressed blocks and blobs. */
export function prepareLines(firstLine: number, lines: Buffer[]): PreparedLines {
  const blobs = new Map<string, PreparedBlob>();
  const blocks: PreparedBlock[] = [];
  /** Base64 text → hash, for an image repeated in one line or in neighbouring ones */
  const known = new Map<string, Buffer>();
  let builder: BlockBuilder | null = null;
  lines.forEach((line, i) => {
    builder ??= new BlockBuilder(firstLine + i);
    const images: Array<{ start: number; length: number; hash: Buffer }> = [];
    for (const match of line.toString('latin1').matchAll(BASE64_TEXT)) {
      const text = match[0];
      if (text.length % 4 !== 0) continue;
      let hash = known.get(text);
      if (!hash) {
        const content = Buffer.from(text, 'base64');
        if (content.toString('base64') !== text) continue;
        const blob = prepareBlob(content);
        hash = blob.hash;
        known.set(text, hash);
        blobs.set(hash.toString('hex'), blob);
      }
      images.push({ start: match.index, length: text.length, hash });
    }
    builder.add(line, images);
    if (builder.size >= BLOCK_BYTES) {
      blocks.push(builder.build());
      builder = null;
    }
  });
  if (builder) blocks.push((builder as BlockBuilder).build());
  return { blocks, blobs };
}

/** Store a content unless it is there already, inside the caller's transaction. Returns its blob_id. */
export function storeBlob(db: Db, blob: PreparedBlob): number {
  db.prepare('INSERT OR IGNORE INTO archive_blobs (hash, size, packed, data) VALUES (?, ?, ?, ?)')
    .run(blob.hash, blob.size, blob.packed ? 1 : 0, blob.data);
  return getRow<{ blob_id: number }>(db, 'SELECT blob_id FROM archive_blobs WHERE hash = ?', blob.hash)!.blob_id;
}

function unpackBlob(row: { packed: number; data: Uint8Array }): Buffer {
  return row.packed ? brotliDecompressSync(row.data) : Buffer.from(row.data);
}

export function readBlob(db: Db, blobId: number): Buffer {
  const row = getRow<{ packed: number; data: Uint8Array }>(db, 'SELECT packed, data FROM archive_blobs WHERE blob_id = ?', blobId);
  if (!row) throw new Error(`souvenir: archived content ${blobId} is missing from the database`);
  return unpackBlob(row);
}

/** Delete these blobs when nothing uses them any more, inside the caller's transaction. */
export function releaseBlobs(db: Db, blobIds: number[]): void {
  const remove = db.prepare(`DELETE FROM archive_blobs WHERE blob_id = ?
    AND NOT EXISTS (SELECT 1 FROM archive_blob_refs r WHERE r.blob_id = archive_blobs.blob_id)
    AND NOT EXISTS (SELECT 1 FROM archive_attachments a WHERE a.blob_id = archive_blobs.blob_id)`);
  for (const id of blobIds) remove.run(id);
}

/** Write prepared lines of a transcript, inside the caller's transaction. */
export function writeLines(db: Db, fileId: number, prepared: PreparedLines): void {
  const addRef = db.prepare('INSERT OR IGNORE INTO archive_blob_refs (file_id, blob_id) VALUES (?, ?)');
  for (const blob of prepared.blobs.values()) addRef.run(fileId, storeBlob(db, blob));
  const addBlock = db.prepare('INSERT INTO archive_blocks (file_id, first_line, last_line, size, data) VALUES (?, ?, ?, ?, ?)');
  for (const block of prepared.blocks) addBlock.run(fileId, block.firstLine, block.lastLine, block.size, block.data);
}

/** Add new lines at the end of a transcript, inside the caller's transaction. */
export function appendLines(db: Db, fileId: number, prepared: PreparedLines): void {
  // Blocks left open before a full one would never be joined afterwards
  if (prepared.blocks[0]?.size >= BLOCK_BYTES) joinOpenBlocks(db, fileId, true);
  writeLines(db, fileId, prepared);
  joinOpenBlocks(db, fileId, false);
}

/**
 * Join the blocks at the end of a transcript that are not full, once together they fill one, there
 * are many, or a full one comes next: a session is copied a few lines at a time.
 */
function joinOpenBlocks(db: Db, fileId: number, fullBlockNext: boolean): void {
  const last = allRows<{ first_line: number; last_line: number; size: number }>(db,
    'SELECT first_line, last_line, size FROM archive_blocks WHERE file_id = ? ORDER BY first_line DESC LIMIT ?', fileId, MAX_OPEN_BLOCKS);
  const open: typeof last = [];
  let size = 0;
  for (const block of last) {
    // Blocks may not follow each other while older lines are still being converted (db/compact.ts)
    if (block.size >= BLOCK_BYTES || (open.length > 0 && open[0].first_line !== block.last_line + 1)) break;
    open.unshift(block);
    size += block.size;
    if (size >= BLOCK_BYTES) break;
  }
  if (open.length < 2 || (!fullBlockNext && size < BLOCK_BYTES && open.length < MAX_OPEN_BLOCKS)) return;

  const read = db.prepare('SELECT data FROM archive_blocks WHERE file_id = ? AND first_line = ?');
  const parts = open.map((b) => unpackBlock((read.get(fileId, b.first_line) as { data: Uint8Array }).data));
  const data = packBlock(parts.map((p) => p.header), parts.map((p) => p.body));
  const { first_line: first } = open[0];
  const { last_line: end } = open[open.length - 1];
  db.prepare('DELETE FROM archive_blocks WHERE file_id = ? AND first_line BETWEEN ? AND ?').run(fileId, first, end);
  db.prepare('INSERT INTO archive_blocks (file_id, first_line, last_line, size, data) VALUES (?, ?, ?, ?, ?)').run(fileId, first, end, size, data);
}

/**
 * The lines of the block that holds line `fromLine` of a transcript, from that line on; null when
 * no block holds it. One query: blocks are joined and added by other processes meanwhile.
 */
export function readBlockLines(db: Db, fileId: number, fromLine: number): Array<{ lineNumber: number; line: () => Buffer }> | null {
  const row = getRow<{ first_line: number; last_line: number; data: Uint8Array }>(db,
    'SELECT first_line, last_line, data FROM archive_blocks WHERE file_id = ? AND first_line <= ? ORDER BY first_line DESC LIMIT 1', fileId, fromLine);
  if (!row || row.last_line < fromLine) return null;

  const { header, body } = unpackBlock(row.data);
  let at = 0;
  const number = (): number => {
    let value = 0;
    for (let factor = 1; ; factor *= 128) {
      const byte = header[at++];
      value += (byte & 127) * factor;
      if (byte < 128) return value;
    }
  };
  const findBlob = db.prepare('SELECT packed, data FROM archive_blobs WHERE hash = ?');
  const lines: Array<{ lineNumber: number; line: () => Buffer }> = [];
  let start = 0;
  for (let lineNumber = row.first_line; lineNumber <= row.last_line; lineNumber++) {
    const from = start;
    const to = (start += number());
    const images = Array.from({ length: number() }, () => {
      const gap = number();
      const hash = header.subarray(at, (at += HASH_BYTES));
      return { gap, hash };
    });
    if (lineNumber < fromLine) continue;
    lines.push({
      lineNumber,
      line: () => {
        if (images.length === 0) return body.subarray(from, to);
        const parts: Buffer[] = [];
        let next = from;
        for (const { gap, hash } of images) {
          const blob = findBlob.get(hash) as { packed: number; data: Uint8Array } | undefined;
          if (!blob) throw new Error(`souvenir: an image of archived line ${lineNumber} is missing from the database`);
          parts.push(body.subarray(next, (next += gap)), Buffer.from(unpackBlob(blob).toString('base64'), 'latin1'));
        }
        parts.push(body.subarray(next, to));
        return Buffer.concat(parts);
      },
    });
  }
  return lines;
}

/** Delete the lines of a transcript and the images only it used, inside the caller's transaction. */
export function deleteLines(db: Db, fileId: number): void {
  const blobs = allRows<{ blob_id: number }>(db, 'SELECT blob_id FROM archive_blob_refs WHERE file_id = ?', fileId);
  db.prepare('DELETE FROM archive_blob_refs WHERE file_id = ?').run(fileId);
  db.prepare('DELETE FROM archive_blocks WHERE file_id = ?').run(fileId);
  releaseBlobs(db, blobs.map((b) => b.blob_id));
}
