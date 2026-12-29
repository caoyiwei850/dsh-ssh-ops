import timers from "node:timers/promises";

export const INTERACTIVE_UPLOAD_CHUNK_BYTES = 32 * 1024;
const INPUT_QUIET_MS = 75;
const MAX_YIELD_MS = 250;
const writes = new WeakMap();
const lastInput = new WeakMap();

export function noteTerminalInput(connection) {
  if (connection) lastInput.set(connection, performance.now());
}

/** Keep the pipeline window bounded so new input can take priority mid-upload. */
export function hasInteractiveTerminal(connection) {
  return (connection?.sessions?.size ?? 0) > 0;
}

function quietUntil(connection) {
  return (lastInput.get(connection) ?? -Infinity) + INPUT_QUIET_MS;
}

export function hasRecentTerminalInput(connection) {
  return hasInteractiveTerminal(connection) && performance.now() < quietUntil(connection);
}

/** Only writes arriving during typing join the per-connection queue. */
export async function scheduleUploadWrite(connection, signal, write) {
  signal?.throwIfAborted();
  if (!hasRecentTerminalInput(connection)) return write();
  const previous = writes.get(connection);
  /** @type {() => void} */
  let release;
  const current = new Promise((resolve) => { release = () => resolve(undefined); });
  writes.set(connection, current);
  try {
    await previous;
    const deadline = performance.now() + MAX_YIELD_MS;
    for (;;) {
      signal?.throwIfAborted();
      const now = performance.now();
      const wait = Math.min(deadline, quietUntil(connection)) - now;
      if (wait <= 0) break;
      await timers.setTimeout(Math.ceil(wait), undefined, { signal });
    }
    return await write();
  } finally {
    release();
    if (writes.get(connection) === current) writes.delete(connection);
  }
}
