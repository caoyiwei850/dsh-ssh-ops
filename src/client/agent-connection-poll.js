/** Keep agent-requested connections visible even while the SSH pane is closed. */
export function startAgentConnectionPoll(api, announce, timers = globalThis) {
  let stopped = false;
  let polling = false;
  let initialized = false;
  const poll = async () => {
    if (stopped || polling) return;
    polling = true;
    try {
      const { connections, autoRevealSidebar = true } = await api.list({ includeSidebarPreference: true });
      if (!stopped) {
        // The first successful list restores existing sessions after a reload.
        announce(connections, autoRevealSidebar && initialized);
        initialized = true;
      }
    } catch {
      // A temporarily unavailable host must not stop later polls.
    } finally {
      polling = false;
    }
  };
  void poll();
  const timer = timers.setInterval(poll, 2500);
  return () => {
    stopped = true;
    timers.clearInterval(timer);
  };
}
