import { shellQuote } from "./safety.js";

const MAX_DIGEST_OUTPUT_BYTES = 256;

/** Read a SHA-256 digest through SSH, or return null when remote hashing is unavailable. */
export function readRemoteDigest(client, sftp, path, { signal, timeoutMs, canonicalize = false }) {
  signal.throwIfAborted();
  if (typeof client?.exec !== "function") return Promise.resolve(null);

  return new Promise((resolve, reject) => {
    let channel;
    let settled = false;
    const finish = (digest) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(signal.reason);
      else resolve(digest);
    };
    const close = (stream) => {
      try { stream?.close(); } catch { /* An unavailable connection is already unusable. */ }
    };
    const stop = () => {
      if (settled) return;
      finish(null);
      close(channel);
    };
    const timer = setTimeout(stop, timeoutMs);
    signal.addEventListener("abort", stop, { once: true });

    const start = (absolutePath) => {
      if (settled) return;
      if (typeof absolutePath !== "string" || !absolutePath.startsWith("/") || absolutePath.includes("\0")) {
        finish(null);
        return;
      }

      // The login shell gets a fixed command. Only POSIX sh sees the quoted
      // path, and hashing via stdin gives a filename-independent output line.
      const input = shellQuote(absolutePath);
      const script = `[ -f ${input} ] || exit 1
if command -v sha256sum >/dev/null 2>&1; then
  exec sha256sum < ${input}
else
  exec shasum -a 256 < ${input}
fi
`;
      try {
        client.exec("sh -s", { pty: false }, (error, stream) => {
          if (error) {
            finish(null);
            return;
          }
          channel = stream;
          stream.on("error", stop);
          stream.stderr.on("data", () => {});
          if (settled) {
            close(stream);
            return;
          }

          let stdout = "";
          stream.on("data", (chunk) => {
            if (settled) return;
            if (stdout.length + chunk.length > MAX_DIGEST_OUTPUT_BYTES) {
              stop();
              return;
            }
            stdout += chunk.toString("latin1");
          });
          stream.on("close", (code) => {
            const match = code === 0 && /^([a-f0-9]{64}) [ *]-\r?\n$/i.exec(stdout);
            finish(match ? match[1].toLowerCase() : null);
          });
          try { stream.end(script); } catch { stop(); }
        });
      } catch {
        stop();
      }
    };

    try {
      if (!canonicalize && path.startsWith("/")) start(path);
      else if (typeof sftp.realpath === "function") {
        // SFTP's starting directory can differ from the exec shell's cwd.
        sftp.realpath(path, (error, absolutePath) => {
          if (error) finish(null);
          else start(absolutePath);
        });
      } else finish(null);
    } catch {
      stop();
    }
  });
}
