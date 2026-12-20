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

  return compareParts(a, b);
}

function compareParts(a: string[], b: string[]): RevisionLine[] {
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

export interface WordPart {
  text: string;
  changed: boolean;
}

const words = new Intl.Segmenter("en", { granularity: "word" });

/** Optional emphasis for the website. Keep the original rows and line numbers intact. */
export function wordChanges(lines: RevisionLine[]): Map<RevisionLine, WordPart[]> {
  const result = new Map<RevisionLine, WordPart[]>();
  // Bound both segmentation and matching, even on pages full of tiny edits.
  let characters = 32_768;
  let cellsLeft = 1_048_576; // At most 2 MiB of additional 16-bit edit tables.
  for (let i = 0; i < lines.length && characters > 0 && cellsLeft > 0;) {
    if (lines[i]!.before && lines[i]!.after) { i++; continue; }
    // Only pair an isolated replacement. Adjacent edits could be unrelated lines.
    const start = i;
    while (i < lines.length && !(lines[i]!.before && lines[i]!.after)) i++;
    const left = lines[start]!, right = lines[start + 1];
    if (i - start !== 2 || !left.before || !right?.after) continue;
    const a = left.text.trimEnd(), b = right.text.trimEnd();
    if (!a || !b || a === b || a.length > 8192 || b.length > 8192) continue;

    if (a.length + b.length > characters) break;
    characters -= a.length + b.length;
    const before = Array.from(words.segment(a), s => s.segment);
    const after = Array.from(words.segment(b), s => s.segment);
    const cells = (before.length + 1) * (after.length + 1);
    if (cells > 262_144) continue;
    if (cells > cellsLeft) break;
    cellsLeft -= cells;
    const edits = compareParts(before, after);
    // Require at least half the words or numbers on the two sides to match.
    let common = 0, different = 0;
    for (const part of edits) {
      if (!/[\p{L}\p{N}]/u.test(part.text)) continue;
      if (part.before && part.after) common++;
      else different++;
    }
    if (common === 0 || different > common * 2) continue;
    for (const [side, line] of [["before", left], ["after", right]] as const) {
      const parts: WordPart[] = [];
      for (const edit of edits) {
        if (!edit[side]) continue;
        const changed = !edit.before || !edit.after;
        const previous = parts.at(-1);
        if (previous?.changed === changed) previous.text += edit.text;
        else parts.push({ text: edit.text, changed });
      }
      result.set(line, parts);
    }
  }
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
