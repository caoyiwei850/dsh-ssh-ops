/**
 * Mirror the host's connection list and its current binding. The active
 * connection is host state, not a client guess: it is what the agent's
 * connection-less tool calls target, and a page reload must not invent a value
 * for it. The badge reads this field, so it always reports the host's truth.
 */
import { t } from "../../i18n/core.js";
import { sshUiSetActiveConnection, sshUiSetConnections, sshUiSetError } from "../store.js";

export async function refreshConnections(api) {
  try {
    const { connections, activeConnectionId } = await api.list();
    sshUiSetConnections(connections);
    sshUiSetActiveConnection(activeConnectionId ?? null);
  } catch (error) {
    sshUiSetError(t(`无法刷新 SSH 连接列表：${error?.message ?? String(error)}`));
  }
}
