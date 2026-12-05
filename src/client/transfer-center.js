const centers = new WeakMap();

/** Browser tasks survive pane remounts for the lifetime of the host API face. */
export function transferCenter(api) {
  if (centers.has(api)) return centers.get(api);
  const listeners = new Set();
  let tasks = [];
  let nextId = 0;
  const update = (next) => {
    tasks = next;
    for (const listener of listeners) listener();
  };
  const center = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => tasks,
    add(task, cancel) {
      const id = ++nextId;
      update([{ ...task, id, cancel: () => cancel(id) }, ...tasks.filter((item, index) => item.status === "running" || index < 49)]);
      return id;
    },
    patch(id, patch) {
      update(tasks.map((item) => {
        if (item.id !== id) return item;
        const next = { ...item, ...patch };
        if (next.status !== "running") delete next.cancel;
        return next;
      }));
    },
    clearFinished() {
      update(tasks.filter((item) => item.status === "running"));
    }
  };
  centers.set(api, center);
  return center;
}
