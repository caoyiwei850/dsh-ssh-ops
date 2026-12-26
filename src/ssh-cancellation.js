// A shared operation (e.g. a shell probe) may outlive a single caller.
// Never abandon the underlying rejection, or accept a channel after cancellation.
export function waitForSsh(promise, signal, onLate) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then((value) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) onLate?.(value);
      else resolve(value);
    }, (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

export function closeSshChannel(stream) {
  // A late channel has no regular error handler yet.
  stream?.on?.("error", () => {});
  try { stream?.close(); } catch {}
}

export const SSH_TIMEOUT_WARNING = "Command timed out. A remote process may still be running. Check its state before retrying.";
