/** Line numbers are one-based. A missing number means the line is absent on that side. */
export interface RevisionLine {
  before?: number;
  after?: number;
  text: string;
}

export const COMPARISON_BYTES = 128 * 1024;
export const COMPARISON_LINES = 2_000;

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
