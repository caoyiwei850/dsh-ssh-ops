/** Bounded terminal history with UTF-16 offsets, shared by independent readers. */
export function createTerminalOutput(initial = '', maxBytes = 1024 * 1024) {
  let text = '';
  let end = 0;
  const limit = Number.isFinite(maxBytes) ? Math.max(0, maxBytes) : 1024 * 1024;
  const journal = {
    append(chunk) {
      end += chunk.length;
      const bytes = Buffer.from(text + chunk, 'utf8');
      let start = Math.max(0, bytes.length - limit);
      // Never retain half a UTF-8 code point: offsets must match decoded text.
      while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
      text = bytes.subarray(start).toString('utf8');
    },
    read(after) {
      const start = end - text.length;
      let from = Number.isSafeInteger(after) ? Math.min(end, Math.max(start, after)) : start;
      // A caller cannot start in the middle of a surrogate pair.
      const code = text.charCodeAt(from - start);
      if (code >= 0xdc00 && code <= 0xdfff) from++;
      return { data: text.slice(from - start), startOffset: from, offset: end };
    },
    readWindow(after, maxBytes) {
      const start = end - text.length;
      const limit = Number.isSafeInteger(maxBytes) ? Math.max(1, maxBytes) : 24 * 1024;
      let from = Number.isSafeInteger(after) ? Math.min(end, Math.max(start, after)) : start;
      const wasClamped = Number.isSafeInteger(after) && after < start;
      const code = text.charCodeAt(from - start);
      if (code >= 0xdc00 && code <= 0xdfff) from++;
      let available = text.slice(from - start);
      let bytes = Buffer.from(available, "utf8");
      if (bytes.length > limit) {
        if (after === undefined) {
          bytes = bytes.subarray(bytes.length - limit);
          while (bytes.length > 0 && (bytes[0] & 0xc0) === 0x80) bytes = bytes.subarray(1);
          available = bytes.toString("utf8");
          from = end - available.length;
        } else {
          bytes = bytes.subarray(0, limit);
          while (bytes.length > 0 && (bytes[bytes.length - 1] & 0xc0) === 0x80) bytes = bytes.subarray(0, bytes.length - 1);
          available = bytes.toString("utf8");
        }
      }
      const nextOffset = from + available.length;
      return { data: available, historyStart: start, historyEnd: end, offset: from, nextOffset, wasClamped, hasMore: nextOffset < end };
    }
  };
  journal.append(initial);
  return journal;
}

/**
 * Split one journal slice into wire-sized pieces that carry their own offsets.
 *
 * A journal offset counts UTF-16 code units, so a piece boundary is a code-unit
 * boundary; a surrogate pair must never be split across two pieces (the halves
 * would reach xterm as lone surrogates). A maxChars of 0 or less means "one
 * piece", which keeps the caller's old single-item shape for small slices.
 *
 * @param {string} text the slice, already clamped to the journal window
 * @param {number} startOffset journal offset of text[0]
 * @param {number} maxChars maximum code units per piece
 */
export function* streamChunks(text, startOffset, maxChars) {
  if (text.length === 0) return;
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.max(1, Math.floor(maxChars)) : text.length;
  let index = 0;
  while (index < text.length) {
    let end = Math.min(text.length, index + limit);
    const next = end < text.length ? text.charCodeAt(end) : 0;
    if (next >= 0xdc00 && next <= 0xdfff && end - index > 1) end -= 1;
    yield { data: text.slice(index, end), startOffset: startOffset + index, offset: startOffset + end };
    index = end;
  }
}
