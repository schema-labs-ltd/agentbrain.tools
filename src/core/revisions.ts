/** Line numbers are one-based. A missing number means the line is absent on that side. */
export interface RevisionLine {
  before?: number;
  after?: number;
  text: string;
}

export const COMPARISON_BYTES = 128 * 1024;
export const COMPARISON_LINES = 2_000;

export const MAX_REVISION_PART_BYTES = 16 * 1024;

/** The extra byte tells us whether the proposed end falls inside a UTF-8 character. */
export function revisionPart(
  data: Uint8Array, bytes: number, offset: number, maxBytes: number,
  endOffset?: number, byteAfterRange?: number,
) {
  if (offset > bytes || (offset === bytes && bytes > 0)) return undefined;
  const continuation = (b: number) => (b & 0xc0) === 0x80;
  if (data.length && continuation(data[0]!)) return undefined;
  if (endOffset !== undefined && (endOffset > bytes || endOffset <= offset ||
    (endOffset < bytes && (byteAfterRange === undefined || continuation(byteAfterRange))))) return undefined;
  let end = Math.min(data.length, maxBytes, (endOffset ?? bytes) - offset);
  while (end > 0 && end < data.length && continuation(data[end]!)) end--;
  // Preserve a leading U+FEFF even when a page happens to start there.
  const markdown = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(data.subarray(0, end));
  const next = offset + end;
  const hasMore = next < (endOffset ?? bytes);
  return { markdown, bytes, offset, ...(endOffset === undefined ? {} : { endOffset }), hasMore, ...(hasMore ? { nextOffset: next } : {}) };
}

function lines(text: string): string[] {
  return text ? text.split(/\r\n?|\n/, COMPARISON_LINES + 1) : [];
}

/** Minimal line edits, treating CR, LF and CRLF as equivalent line breaks. */
export function compareLines(before: string, after: string): RevisionLine[] | undefined {
  const a = lines(before);
  const b = lines(after);
  if (a.length > COMPARISON_LINES || b.length > COMPARISON_LINES) return undefined;

  // Exclude the shared ends so a small edit to a long document stays cheap.
  const result: RevisionLine[] = [];
  let start = 0;
  while (start < a.length && a[start] === b[start]) {
    result.push({ before: start + 1, after: start + 1, text: a[start]! });
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  // Longest common subsequence lengths for the remaining suffixes.
  // The line limit bounds this table at 2,001² cells (under 8 MiB).
  const width = endB - start + 1;
  const common = new Uint16Array((endA - start + 1) * width);
  const index = (i: number, j: number) => (i - start) * width + j - start;
  for (let i = endA - 1; i >= start; i--) {
    for (let j = endB - 1; j >= start; j--) {
      const k = index(i, j);
      common[k] = a[i] === b[j] ? 1 + common[k + width + 1]! : Math.max(common[k + width]!, common[k + 1]!);
    }
  }

  let i = start;
  let j = start;
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) {
      result.push({ before: i + 1, after: j + 1, text: a[i]! });
      i++;
      j++;
    } else if (j === endB || (i < endA && common[index(i + 1, j)]! >= common[index(i, j + 1)]!)) {
      result.push({ before: i + 1, text: a[i]! });
      i++;
    } else {
      result.push({ after: j + 1, text: b[j]! });
      j++;
    }
  }
  for (; i < a.length; i++, j++) result.push({ before: i + 1, after: j + 1, text: a[i]! });
  return result;
}

type Change = RevisionLine & { part?: number; parts?: number };
const PART_LENGTH = 2_048;
const encoder = new TextEncoder();

/** Zero-based offsets count returned entries, including individual parts of very long lines. */
export function changePage(lines: RevisionLine[], offset: number) {
  let removedLines = 0;
  let addedLines = 0;
  const entries: Change[] = [];
  for (const line of lines) {
    if (line.before !== undefined && line.after !== undefined) continue;
    if (line.before !== undefined) removedLines++;
    else addedLines++;
    // Split on Unicode code points. Even if every character needs a JSON escape,
    // the first entry fits the page and the next offset always makes progress.
    const points = line.text.length > PART_LENGTH ? Array.from(line.text) : undefined;
    if (!points || points.length <= PART_LENGTH) {
      entries.push(line);
      continue;
    }
    const parts = Math.ceil(points.length / PART_LENGTH);
    for (let i = 0; i < parts; i++) {
      entries.push({ ...line, text: points.slice(i * PART_LENGTH, (i + 1) * PART_LENGTH).join(""), part: i + 1, parts });
    }
  }
  if (offset !== 0 && offset >= entries.length) return undefined;
  const changes: Change[] = [];
  let budget = 16 * 1024;
  for (const entry of entries.slice(offset, offset + 50)) {
    budget -= encoder.encode(JSON.stringify(entry.text)).length;
    if (budget < 0) break;
    changes.push(entry);
  }
  const next = offset + changes.length;
  const hasMore = next < entries.length;
  return { addedLines, removedLines, changes, hasMore, ...(hasMore ? { nextOffset: next } : {}) };
}
