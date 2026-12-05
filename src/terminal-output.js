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

// 48 KiB of UTF-8 encodes to at most 64 KiB of base64 terminal data.
export const STREAM_CHUNK_BYTES = 48 * 1024;

/** Split on UTF-8 byte boundaries while reporting offsets in UTF-16 units. */
export function* streamChunks(text, startOffset, maxBytes = STREAM_CHUNK_BYTES) {
  // A single Unicode code point can require four UTF-8 bytes.
  const limit = Number.isSafeInteger(maxBytes) ? Math.max(4, maxBytes) : STREAM_CHUNK_BYTES;
  let start = 0;
  let end = 0;
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0);
    const width = point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
    if (bytes + width > limit) {
      yield { data: text.slice(start, end), startOffset: startOffset + start, offset: startOffset + end };
      start = end;
      bytes = 0;
    }
    end += character.length;
    bytes += width;
  }
  if (end > start) {
    yield { data: text.slice(start), startOffset: startOffset + start, offset: startOffset + end };
  }
}
