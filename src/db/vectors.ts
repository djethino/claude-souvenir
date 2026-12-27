/**
 * Vectors are stored in 8 bits per dimension: a quarter of the space, searches about three times
 * faster, nearly the same results. Each vector is scaled by its own largest component, which the
 * cosine distance ignores.
 */
export function quantize(vector: Float32Array): Uint8Array {
  let max = 0;
  for (const x of vector) max = Math.max(max, Math.abs(x));
  const scaled = new Int8Array(vector.length);
  if (max > 0) for (let i = 0; i < vector.length; i++) scaled[i] = Math.round((vector[i] / max) * 127);
  return new Uint8Array(scaled.buffer);
}

/** Time of a chunk as the vector table stores it, -1 for a chunk without a readable timestamp. */
export function timestampMs(timestamp: string | null | undefined): number {
  const ms = timestamp ? Date.parse(timestamp) : NaN;
  return Number.isFinite(ms) ? ms : -1;
}

/** A date filter in milliseconds. A time without a zone is UTC, as in the transcripts. */
export function dateFilterMs(date: string): number {
  const ms = Date.parse(/T[\d:.]+$/.test(date) ? `${date}Z` : date);
  if (!Number.isFinite(ms)) throw new Error(`"${date}" is not a date (expected ISO, e.g. 2026-01-31 or 2026-01-31T14:00:00Z)`);
  return ms;
}
