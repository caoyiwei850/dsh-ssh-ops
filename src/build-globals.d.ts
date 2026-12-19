import "react";

declare module "react" {
  interface InputHTMLAttributes<T> { webkitdirectory?: string }
}

// Injected by scripts/build-client.mjs.
declare global {
  const __DSH_SSH_OPS_VERSION__: string;
  const __DSH_HIGHLIGHT_WORKER_SOURCE__: string;
}
