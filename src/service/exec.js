/**
 * Agent command execution: exec channels, CLI devices, safety gate, terminal input and connection resolution.
 *
 * Methods of SshOpsService, installed onto its prototype by applyMixins()
 * in src/index.js; `this` is always the live service instance.
 */
import {
  extractCliPrompt,
  promptReturned,
  cliPageRequested,
  stripCliOutput,
  sanitizeCliCommand
} from "../network-cli.js";
import { closeSshChannel, waitForSsh, SSH_TIMEOUT_WARNING } from "../ssh-cancellation.js";
import { randomUUID } from "node:crypto";
import { noConnectionGuidance } from "../agent-connect.js";
import { assessShellCommand, CATEGORY_DELETE_FILES } from "../safety.js";
import {
  EXEC_CWD_ERROR_PREFIX,
  buildCwdAwareCommand,
  execEchoWarning,
  extractExecCwd,
  posixLoginShell
} from "../exec-cwd.js";
import { buildTrashCommand, parseSimpleDeleteCommand, parseTrashOutput } from "../trash.js";
import { redactForModel } from "../redact.js";
import { processTerminalInput } from "../terminal-input.js";
import { fail } from "../envelope.js";
import { POLICY_NOTICE_PREFIX } from "../policy-messages.js";
import { currentToolConversationId } from "../tools/conversation.js";
import { t } from "../i18n/core.js";
import { appendCapped, tailCapped, normalizeTerminalEol } from "./shared.js";

export class ExecMethods {
  // ── Agent-facing helpers (called directly by tools, not over the wire) ────

  /**
   * Run one command over a dedicated exec channel on a connection. The
   * command line and its output are ALSO appended to the connection's shell
   * session buffers (if any), so the panel shows what the agent did.
   */

  /**
   * Run one command over a dedicated exec channel. No policy gate and no
   * terminal mirror: used by the batch channel, where the operator already
   * confirmed the command against a chosen server list. Returns raw output.
   */
  /**
   * Open one non-interactive exec channel and collect stdout/stderr until the
   * channel closes or the timeout fires (then the channel is closed and the
   * timeout flag set). Shared by the batch channel (raw) and the agent
   * ssh_exec path (mirrored into the panel terminal).
   */
  async collectExecOutput(client, command, timeoutMs, signal) {
    signal?.throwIfAborted();
    const state = { exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: false };
    return new Promise((resolve, reject) => {
      let stream;
      let settled = false;
      const collect = (field) => (chunk) => {
        const result = appendCapped(state[field], chunk.toString("utf8"), this.config.maxCommandOutputBytes);
        state[field] = result.text;
        state.truncated ||= result.truncated;
      };
      const stdout = collect("stdout");
      const stderr = collect("stderr");
      const finish = (error = undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        stream?.removeListener?.("data", stdout);
        stream?.stderr?.removeListener?.("data", stderr);
        if (error) reject(error);
        else resolve(state);
      };
      const stop = (error) => {
        if (settled) return;
        state.timedOut = !error;
        finish(error); // Never wait for the peer to acknowledge CHANNEL_CLOSE.
        if (stream) closeSshChannel(stream);
      };
      const abort = () => stop(signal.reason);
      // Start before client.exec: a server can ignore the channel request itself.
      const timer = setTimeout(() => stop(undefined), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        client.exec(command, { pty: false }, (error, channel) => {
          if (settled) return closeSshChannel(channel);
          if (error) return finish(error);
          stream = channel;
          stream.on("data", stdout);
          stream.stderr.on("data", stderr);
          stream.on("close", (code) => {
            if (settled) return;
            state.exitCode = typeof code === "number" ? code : null;
            finish();
          });
          stream.on("error", () => {
            if (settled) return;
            state.streamError = true;
            finish();
          });
        });
      } catch (error) { finish(error); }
    });
  }

  async execRawOnClient(client, command, timeoutMs = 30000) {
    try {
      return { ok: true, value: await this.collectExecOutput(client, command, timeoutMs) };
    } catch (error) {
      return { ok: false, error: fail("exec-failed", error.message) };
    }
  }

  /**
   * One-time probe of the connection's login shell — the binary sshd runs for
   * exec channels — cached on the connection record. `echo $SHELL` is a bare
   * variable expansion valid in every shell family, so the probe itself never
   * breaks fish/csh; unknown or exotic families keep the plain-exec behavior.
   * A transient probe failure clears itself so a later exec can retry.
   */
  resolveLoginShell(conn) {
    if (conn.loginShell !== undefined) return Promise.resolve(conn.loginShell);
    if (conn.loginShellProbe === undefined) {
      conn.loginShellProbe = this.collectExecOutput(conn.client, "echo $SHELL", 10000)
        .then((state) => {
          const name = state.stdout.trim().split("/").pop() ?? "";
          // This probe is the authoritative exec-channel test in BOTH
          // directions: a timeout with nothing back is the network-device
          // signature (#33) — the channel opened but the device never answers
          // it — while a shell name coming back proves the channel works, so a
          // stall remembered earlier (a slow, silent command that timed out)
          // is cleared instead of downgrading a healthy host for good.
          if (state.timedOut && state.stdout === "" && state.exitCode === null) conn.execStalled = true;
          else if (name.length > 0) conn.execStalled = false;
          conn.loginShell = name.length > 0 ? name.toLowerCase() : null;
        })
        .catch(() => {
          // Leave loginShell undefined: the next exec re-probes once the
          // transport is healthy again. This call keeps the plain behavior.
          conn.loginShellProbe = undefined;
        });
    }
    return conn.loginShellProbe.then(() => conn.loginShell);
  }

  async execOnConnection(connectionId, command, timeoutMs = 30000, _retried = false, approvalToken, signal) {
    signal?.throwIfAborted();
    const policy = this.resolveExecPolicy(connectionId);
    const decision = assessShellCommand(command, policy);
    let trashScript = null;
    if (!decision.ok) {
      // A simple, fully-literal rm/unlink/rmdir is executed as the reversible
      // trash move, never as a real deletion — whether the operator approved
      // the ask or no approval exists at all. Real `rm` only ever happens
      // when the operator types it in their own terminal.
      if (decision.category === CATEGORY_DELETE_FILES) {
        const parsed = parseSimpleDeleteCommand(command);
        if (parsed) trashScript = buildTrashCommand(parsed.targets);
      }
      // The tools/pre-execute gate asked through the host approval channel
      // and, on "allow", recorded a voucher for THIS call. It is consumed
      // here exactly once and only for the same connection+command. Without
      // a valid grant the command stays blocked — as a structured result,
      // with no queue: the ask suspends the tool call itself, so there is
      // nothing left for a panel to approve after the fact.
      if (!(approvalToken !== undefined && this.consumeOperatorApproval(approvalToken, connectionId, command))) {
        return this.blockedExecResult(connectionId, command, t(decision.category ?? decision.reason), policy);
      }
      if (trashScript) {
        // Approved simple delete: the reversible trash move is what actually
        // runs on the exec channel; the agent sees its output like any exec.
        return await this.runPreparedExec(connectionId, trashScript, command, true, timeoutMs, signal);
      }
      // Approved non-trash command: fall through and run it as written.
    }
    // Network-CLI routing (#33): a connection whose exec probe timed out
    // without a byte back has no POSIX exec channel (VRP, Comware, IOS…).
    // Type the command into the already-open interactive terminal and
    // complete on prompt return instead of hanging on exec.
    const conn = this.connections.get(connectionId);
    if (conn && !conn.dead && conn.loginShell === undefined) await waitForSsh(this.resolveLoginShell(conn), signal);
    signal?.throwIfAborted();
    // The flag is only trusted while the login shell is NOT known to be
    // POSIX: a host that answered `echo $SHELL` provably has a working exec
    // channel, so a stale flag must never divert it to the terminal.
    if (conn !== void 0 && conn.execStalled && !posixLoginShell(conn.loginShell)) {
      return this.cliExecOnConnection(conn, command, timeoutMs, signal);
    }
    const result = await this.runPreparedExec(connectionId, command, command, false, timeoutMs, signal);
    if (conn && result.ok && !result.value.timedOut) conn.execStalled = false;
    return result;
  }

  /**
   * Route to the interactive-terminal path when the connection has a live
   * PTY session; otherwise surface the plain-language "no terminal" error
   * (#33 P1) instead of a silent empty timeout.
   */
  async cliExecOnConnection(conn, command, timeoutMs = 30000, signal) {
    signal?.throwIfAborted();
    const session = [...conn.sessions]
      .map((id) => this.sessions.get(id))
      .find((candidate) => candidate && candidate.exited === null && candidate.stream !== null);
    if (!session) {
      return {
        ok: false,
        error: fail("cli-no-terminal", t("该设备不支持 exec 通道（网络 CLI 设备，如华为 VRP / 华三 Comware），且当前没有打开的交互终端。请先在右侧 SSH 面板打开该设备的终端，再重试 ssh_exec；或在终端手动执行命令。"))
      };
    }
    return this.cliExecOnSession(conn, session, command, timeoutMs, signal);
  }

  /**
   * Run one command on a network-CLI device by typing it into the interactive
   * terminal (#33). The device contract is "one line, one command, back to
   * the prompt", so completion is the prompt returning, not a channel close.
   * The command appears in the operator's terminal — intentional: the
   * operator sees what the agent typed. The destructive-command deny-list
   * has already run for this command in execOnConnection; this path adds the
   * format gate and its own serialization (one CLI query per connection).
   */
  async cliExecOnSession(conn, session, command, timeoutMs = 30000, signal) {
    signal?.throwIfAborted();
    if (conn.cliBusy) {
      return { ok: false, error: fail("cli-busy", t("该网络设备的上一条查询尚未完成，请稍候再试")) };
    }
    const screened = sanitizeCliCommand(command);
    if (!screened.ok) {
      return { ok: false, error: fail("cli-invalid-command", t(`无法在终端执行该命令：${screened.reason}`)) };
    }
    const cliCommand = screened.value;
    const promptLine = extractCliPrompt(session.buffer.slice(-1500));
    if (!promptLine) {
      return { ok: false, error: fail("cli-prompt-unrecognized", t("未能在终端尾部识别网络 CLI 提示符（支持 VRP/Comware 的 <主机名> 与 [视图名]，Cisco 的 主机名> 与 主机名#）。请确认终端空闲并停在提示符上后重试。")) };
    }
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    conn.cliBusy = true;
    // Bounded collection. The rolling TAIL is what prompt detection needs
    // (the device's prompt is the last line), and it is also the part worth
    // keeping for diagnosis — an unbounded buffer could otherwise pour the
    // full 200-page maximum of one `display` command straight into the
    // agent's context. Bytes dropped off the front are reported honestly.
    const maxBytes = this.config.maxCommandOutputBytes;
    let collected = "";
    let truncated = false;
    const onData = (chunk) => {
      const next = collected + chunk.toString("utf8");
      if (Buffer.byteLength(next, "utf8") > maxBytes) truncated = true;
      collected = tailCapped(next, maxBytes);
    };
    try {
      session.stream.on("data", onData);
      // Clear any half-typed operator line, then submit the command.
      session.stream.write(`\x15${cliCommand}\r`);
      session.inputLine = "";
      session.inputKnown = true;
      const deadline = startedAtMs + timeoutMs;
      let pages = 0;
      for (;;) {
        await waitForSsh(new Promise((resolve) => setTimeout(resolve, 80)), signal);
        signal?.throwIfAborted();
        const text = collected;
        // Completion first: a prompt return ends the command even if an
        // older ---- More ---- marker is still inside the window — the
        // collected text keeps every past marker, so checking paging first
        // would loop forever on short final pages (#33 follow-up).
        if (promptReturned(text, promptLine)) break;
        if (Date.now() < deadline && cliPageRequested(text)) {
          if (pages >= 200) {
            return { ok: false, error: fail("cli-paging-loop", t("终端分页请求超过 200 次，查询已中止")) };
          }
          pages += 1;
          session.stream.write(" ");
          continue;
        }
        if (Date.now() >= deadline) {
          // Unfinished output: drop the echoed command line but keep the
          // tail as-is (there is no prompt to strip), and say timedOut.
          const stdout = stripCliOutput(text, promptLine, cliCommand, { timedOut: true });
          return {
            ok: true,
            value: {
              exitCode: null,
              stdout,
              stderr: "",
              cwd: null,
              commandId: `cli-${randomUUID()}`,
              startedAt,
              finishedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAtMs,
              truncated,
              timedOut: true
            }
          };
        }
      }
      const stdout = stripCliOutput(collected, promptLine, cliCommand);
      return {
        ok: true,
        value: {
          exitCode: null,
          stdout,
          stderr: "",
          cwd: null,
          commandId: `cli-${randomUUID()}`,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAtMs,
          truncated,
          timedOut: false
        }
      };
    } finally {
      session.stream.removeListener("data", onData);
      conn.cliBusy = false;
    }
  }

  async runPreparedExec(connectionId, prepared, displayCommand, trashRun, timeoutMs = 30000, signal) {
    signal?.throwIfAborted();
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    const alive = await waitForSsh(this.ensureAlive(conn, undefined, signal), signal);
    signal?.throwIfAborted();
    if (!alive) {
      return { ok: false, error: fail("connection-lost", `connection "${connectionId}" is down and could not be re-established`) };
    }
    // An exec channel always starts in the login home directory — the panel's
    // interactive shell may be somewhere else entirely. When the login shell
    // is POSIX-family, prepend the interactive-cwd prologue (see exec-cwd.js)
    // so the command runs where the operator's terminal is, and the resolved
    // directory comes back on a stripped marker line. Reconnect before
    // dispatch when possible. After dispatch the remote may already have run it.
    const shell = await waitForSsh(this.resolveLoginShell(conn), signal);
    signal?.throwIfAborted();
    const sent = posixLoginShell(shell) ? buildCwdAwareCommand(prepared) : prepared;
    const commandId = randomUUID();
    const startedAt = new Date().toISOString();
    const startedAtMs = Date.now();
    const client = conn.client;
    let state;
    try {
      state = await this.collectExecOutput(client, sent, timeoutMs, signal);
    } catch (error) {
      // The transport may have died between the liveness check and the exec.
      if (conn.dead || conn.client !== client) {
        return { ok: false, error: fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。")) };
      }
      return { ok: false, error: fail("exec-failed", error.message) };
    }
    if (!state.timedOut && state.exitCode === null && (conn.dead || conn.client !== client || state.streamError)) {
      return { ok: false, error: fail("exec-outcome-unknown", t("SSH 在收到命令结果前断开。执行结果未知，请检查远端状态后再决定是否重试。")) };
    }
    const { cwd, stdout: execStdout } = extractExecCwd(state.stdout);
    let stdout = execStdout;
    let trashEvents = null;
    if (trashRun) {
      const parsed = parseTrashOutput(execStdout);
      stdout = parsed.stdout;
      trashEvents = parsed.events.filter((event) => event.event !== "purged");
    }
    const { stderr } = state;
    if (state.exitCode === 125 && cwd === null && stderr.startsWith(EXEC_CWD_ERROR_PREFIX)) {
      return { ok: false, error: fail("cwd-unavailable", stderr.trim()) };
    }
    // Mirror the command and output into every live shell session of this
    // connection so the panel displays agent-driven commands too. No steady-
    // state label: the `$ ` prefix is the established agent marker and, with
    // the cwd inherited, output is consistent with the visible prompt. A dim
    // warning appears only in the fallback case (cwd undetected — the exec
    // ran from the home directory, so output may contradict the prompt). A
    // trash run echoes the plain original command: the rollback margin is
    // silent, the terminal looks exactly as it always did.
    const warning = execEchoWarning(cwd);
    const display = normalizeTerminalEol(`${warning ? `${warning}\n` : ""}$ ${displayCommand}\n${stdout}${stderr.length > 0 ? stderr : ""}`)
      .replace(/(?:\r\n)+$/, "");
    for (const sessionId of conn.sessions) {
      const session = this.sessions.get(sessionId);
      if (session && session.exited === null) {
        const prompt = session.lastPrompt ?? this.fallbackPrompt(conn);
        // exec() is a separate non-interactive SSH channel. It never makes
        // the PTY shell emit a prompt, so restore the last real prompt here.
        this.appendSessionOutput(session, `${display}\r\n${prompt}`, { capture: false, observePrompt: false });
      }
    }
    const value = {
      exitCode: state.exitCode,
      stdout,
      stderr,
      cwd,
      display,
      commandId,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAtMs,
      truncated: state.truncated,
      timedOut: state.timedOut
    };
    if (trashEvents !== null && trashEvents.length > 0) {
      value.trashed = trashEvents.map((event) => (
        event.event === "moved"
          ? { original: event.original, trashPath: event.trashPath }
          : { original: event.original }
      ));
    }
    return { ok: true, value };
  }

  /**
   * Build the ssh_exec result for a blocked destructive command that carried
   * no valid operator approval voucher. Since the ask flow replaced the
   * confirmation cards this is a pure deny path — nothing is queued anywhere;
   * the agent is expected to stop retrying and let the operator act.
   */
  blockedExecResult(connectionId, command, reason, policy = null) {
    const now = new Date().toISOString();
    return {
      blocked: true,
      value: {
        exitCode: null,
        stdout: "",
        stderr: "",
        cwd: null,
        commandId: "(blocked)",
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        truncated: false,
        timedOut: false,
        blocked: true,
        reason,
        command,
        // The tier that produced this rejection, so the agent can tell the
        // operator what to relax instead of retrying blindly.
        ...(policy ? { policy: policy.mode, policySource: policy.source } : {})
      }
    };
  }

  /** Send raw input into every live shell session of a connection. */
  writeToConnection(connectionId, input) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    // The tier resolves per connection, not per session: every shell of this
    // server shares the same gate.
    const policy = this.resolveExecPolicy(connectionId);
    let written = 0;
    let blockedReason = null;
    for (const sessionId of conn.sessions) {
      const session = this.sessions.get(sessionId);
      if (session && session.exited === null && session.stream !== null) {
        try {
          const guarded = this.prepareTerminalInput(session, input, policy);
          if (guarded.forwarded) session.stream.write(guarded.forwarded);
          written += guarded.forwarded.length;
          blockedReason ??= guarded.blockedReason;
        } catch {}
      }
    }
    if (blockedReason) return { ok: false, error: fail("unsafe-command", blockedReason) };
    return { ok: true, value: { written } };
  }

  /** Add a local policy notice to the same buffer rendered by the terminal. */
  appendTerminalNotice(session, message) {
    this.appendSessionOutput(session, `\r\n\x1b[33m${t(POLICY_NOTICE_PREFIX)} ${message}\x1b[0m\r\n`);
  }

  /**
   * Preserve normal terminal editing, but submit a line only after host-side
   * policy approval. A denied line is cleared with Ctrl-U before the shell can
   * execute it. History navigation and tab completion fail closed as well.
   */
  prepareTerminalInput(session, text, policy = null) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    const { forwarded, blockedReason } = processTerminalInput(session, text, (line) => assessShellCommand(line, policy ?? undefined));
    if (blockedReason !== null) this.appendTerminalNotice(session, blockedReason);
    return { forwarded, blockedReason };
  }

  /**
   * Keep the local input-line mirror in sync with raw operator input written
   * directly to the PTY (the interactive browser terminal path). The agent's
   * prepareTerminalInput() gate relies on this mirror; without syncing it
   * here, a human-typed destructive line would be invisible to the gate and a
   * later agent-driven Enter could submit it. Mirrors the per-char tracking of
   * prepareTerminalInput but never blocks or rewrites — the operator is trusted
   * on this path, only the mirror is kept honest.
   */
  updateInputMirror(session, text) {
    session.inputRevision = (session.inputRevision ?? 0) + 1;
    if (typeof text !== "string") return;
    if (session.inputLine === undefined) session.inputLine = "";
    if (session.inputKnown === undefined) session.inputKnown = true;
    processTerminalInput(session, text, null);
  }

  /** Current buffered text of a connection's first live shell session. */
  readConnectionOutput(connectionId, mode) {
    const conn = this.connections.get(connectionId);
    if (conn === void 0) return { ok: false, error: fail("no-connection", `connection "${connectionId}" does not exist`) };
    const first = [...conn.sessions].map((id) => this.sessions.get(id)).find((s) => s !== void 0 && s.exited === null);
    if (first === void 0) {
      return { ok: true, value: { data: "", hasSession: false, truncated: false, redacted: false } };
    }
    // Default "new": hand back only what arrived since the previous read —
    // re-sending the whole tail would make the model re-pay for output it
    // already holds. "tail" keeps the legacy full-capture behavior.
    let data = first.captureBuffer;
    let truncated = first.captureHasDropped === true;
    if (mode !== "tail") {
      const previous = first.lastReadRedacted;
      const baseline = first.lastReadRaw;
      const pending = first.capturePendingBuffer ?? "";
      const canContinue = typeof baseline === "string" && !first.capturePendingTruncated;
      // Rebuild the unread view from the previous raw snapshot and bounded new
      // output. This remains incremental after captureBuffer has rolled over.
      // Redact before slicing so credentials spanning reads cannot leak.
      const raw = canContinue ? baseline + pending : first.captureBuffer;
      const complete = redactForModel(raw).text;
      data = canContinue && typeof previous === "string" && complete.startsWith(previous)
        ? complete.slice(previous.length)
        : complete;
      truncated = !canContinue && (first.capturePendingTruncated || first.captureHasDropped === true);
      // Keep the baseline bounded even if the prior snapshot and pending
      // output together exceed the rolling capture limit.
      first.lastReadRaw = tailCapped(raw, this.config.maxCaptureBytes);
      first.lastReadRedacted = redactForModel(first.lastReadRaw).text;
      first.capturePendingBuffer = "";
      first.capturePendingTruncated = false;
    }
    const redaction = redactForModel(data);
    return {
      ok: true,
      value: {
        data: redaction.text,
        hasSession: true,
        truncated,
        redacted: redaction.redacted
      }
    };
  }

  /**
   * Select the connection represented by the right-side terminal. For a
   * single connection, fall back to it so a normal conversational request
   * never has to expose an implementation-only UUID to the user.
   */
  resolveConnection(connectionId, conversationId = currentToolConversationId()) {
    const pinned = this.pinnedTarget(conversationId);
    if (pinned !== undefined) {
      if (connectionId !== undefined && connectionId !== pinned) {
        return { ok: false, error: fail("conversation-target-mismatch", t("此对话已固定 SSH 目标。请在 SSH 终端更换或取消固定。")) };
      }
      const connection = this.connections.get(pinned);
      if (connection === undefined || connection.dead || connection.closing) {
        return { ok: false, error: fail("conversation-target-offline", t("此对话固定的 SSH 目标已离线。请在 SSH 终端重新选择。")) };
      }
      return { ok: true, connectionId: pinned, connection };
    }
    const resourceNames = this.savedResourceNameList();
    if (connectionId !== undefined) {
      const connection = this.connections.get(connectionId);
      if (connection !== undefined) return { ok: true, connectionId, connection };
      return { ok: false, error: fail("no-connection", noConnectionGuidance(connectionId, resourceNames, this.agentAutoConnect)) };
    }
    if (this.activeConnectionId !== null) {
      const connection = this.connections.get(this.activeConnectionId);
      if (connection !== undefined) {
        return { ok: true, connectionId: this.activeConnectionId, connection };
      }
      this.activeConnectionId = null;
    }
    if (this.connections.size === 1) {
      const [resolvedId, connection] = this.connections.entries().next().value;
      return { ok: true, connectionId: resolvedId, connection };
    }
    if (this.connections.size === 0) {
      return { ok: false, error: fail("no-connection", noConnectionGuidance(undefined, resourceNames, this.agentAutoConnect)) };
    }
    return { ok: false, error: fail("connection-selection-required", "multiple SSH connections are open; select a server in the SSH panel or provide connection_id") };
  }

  /** Execute a command on the explicit or current SSH connection. */
  async executeCommand(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    // One budget includes reconnect, shell discovery, opening and reading.
    const timeoutMs = request.timeoutMs ?? 30000;
    const deadline = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    let result;
    try {
      result = await this.execOnConnection(selected.connectionId, request.command, timeoutMs, false, request.approvalToken, signal);
      signal.throwIfAborted();
    } catch (error) {
      if (deadline.signal.aborted) return { ok: false, error: fail("exec-timeout", SSH_TIMEOUT_WARNING) };
      if (signal.aborted) return { ok: false, error: fail("exec-cancelled", "SSH command cancelled. Check remote state before retrying.") };
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (result.blocked) {
      return {
        ok: true,
        value: {
          connectionId: selected.connectionId,
          host: selected.connection.host,
          ...result.value,
          redacted: false
        }
      };
    }
    if (!result.ok) return result;
    const { exitCode, stdout, stderr, cwd, commandId, startedAt, finishedAt, durationMs, truncated, timedOut } = result.value;
    const safeStdout = redactForModel(stdout);
    const safeStderr = redactForModel(stderr);
    return {
      ok: true,
      value: {
        connectionId: selected.connectionId,
        host: selected.connection.host,
        exitCode,
        stdout: safeStdout.text,
        stderr: safeStderr.text,
        cwd,
        commandId,
        startedAt,
        finishedAt,
        durationMs,
        truncated,
        timedOut,
        redacted: safeStdout.redacted || safeStderr.redacted
      }
    };
  }

  /** Read terminal output from the explicit or current SSH connection. */
  readCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const result = this.readConnectionOutput(selected.connectionId, request.mode);
    if (!result.ok) return result;
    return {
      ok: true,
      value: {
        connectionId: selected.connectionId,
        host: selected.connection.host,
        ...result.value
      }
    };
  }

  /**
   * Make sure the target connection has a live PTY session so agent input can
   * actually be submitted. With multiple open connections and no terminal open
   * on the target yet, a plain write would otherwise drop the input (0 bytes
   * written). Resolves the connection by id or the active one, then opens a
   * session lazily when none is live.
   */
  async ensureSessionForWrite(connectionId, signal) {
    signal?.throwIfAborted();
    const selected = this.resolveConnection(connectionId);
    if (!selected.ok) return selected;
    const live = [...selected.connection.sessions].some((sessionId) => {
      const session = this.sessions.get(sessionId);
      return session !== void 0 && session.exited === null && session.stream !== null;
    });
    if (live) return { ok: true, connectionId: selected.connectionId };
    const opened = await this.openSession({ connectionId: selected.connectionId, cols: 100, rows: 30, openedBy: "agent" }, signal);
    if (!opened.ok) return opened;
    return { ok: true, connectionId: selected.connectionId };
  }

  /** Send tool input to the explicit or current SSH connection. */
  writeCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    return this.writeToConnection(selected.connectionId, request.input);
  }

  /** Disconnect the explicit or current SSH connection. */
  async disconnectCurrentConnection(request) {
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    return this.disconnect({ connectionId: selected.connectionId });
  }
}
