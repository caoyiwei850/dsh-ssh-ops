// Diagnostic output consists of local stage names and codes. Server-supplied
// text, credentials, known-host keys and command output never enter the report.
// "proxy" is its own stage: an operator whose proxy rejects the connection needs
// to see that, not "network failed" (which reads as "the server is down").
export const diagnosticStages = ["configuration", "proxy", "jump", "network", "fingerprint", "handshake", "authentication", "terminal", "sftp"];

export function createConnectionDiagnostic() {
  const started = performance.now();
  const stages = new Map();
  return {
    record: null,
    stage: "configuration",
    mark(stage, status = "ok", code) {
      stages.set(stage, { stage, status, elapsedMs: Math.round(performance.now() - started), ...(code ? { code } : {}) });
    },
    report() {
      return { stages: diagnosticStages.map((stage) => stages.get(stage) ?? { stage, status: "not-run", elapsedMs: 0 }) };
    }
  };
}
