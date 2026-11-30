/**
 * Splits page text into retrievable chunks.
 *
 * Invariant (tested): for every chunk, `text.slice(charStart, charEnd) === chunk.text`,
 * so a citation can always be traced back to its exact place in the page.
 * Chunks end at paragraph, then sentence, then word boundaries where possible,
 * and never exceed `maxChars`.
 */

export interface TextChunk {
  ordinal: number;
  text: string;
  charStart: number;
  charEnd: number;
}

/** Best break position in text[start, limit): paragraph > line > sentence > space. */
const breakPoint = (text: string, start: number, limit: number, minLength: number): number => {
  const window = text.slice(start, limit);
  const floor = Math.min(minLength, window.length);
  for (const pattern of [/\n\n/g, /\n/g, /[.!?]["')\]]?\s/g, /\s/g]) {
    let best = -1;
    for (const m of window.matchAll(pattern)) {
      const end = (m.index ?? 0) + m[0].length;
      if (end >= floor) best = end;
    }
    if (best > 0) return start + best;
  }
  return limit; // no boundary: hard cut
};

export const chunkText = (text: string, maxChars = 900, minChars = 300): TextChunk[] => {
  const chunks: TextChunk[] = [];
  let pos = 0;
  while (pos < text.length) {
    // Skip leading whitespace so chunks start on content.
    while (pos < text.length && /\s/.test(text[pos])) pos++;
    if (pos >= text.length) break;

    const limit = Math.min(text.length, pos + maxChars);
    const end = limit === text.length ? limit : breakPoint(text, pos, limit, minChars);
    // Trim trailing whitespace without breaking the offset invariant.
    let trimmedEnd = end;
    while (trimmedEnd > pos && /\s/.test(text[trimmedEnd - 1])) trimmedEnd--;
    if (trimmedEnd > pos) {
      chunks.push({ ordinal: chunks.length, text: text.slice(pos, trimmedEnd), charStart: pos, charEnd: trimmedEnd });
    }
    pos = end;
  }
  return chunks;
};
