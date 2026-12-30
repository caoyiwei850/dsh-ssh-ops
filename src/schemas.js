import { diagnosticStages } from "./connection-diagnostics.js";
/**
 * Zod schemas for the dsh-ssh-ops wire contract. Bundled into both faces:
 * the host typert manifest validates incoming args and outgoing results, and
 * the client contribution validates the same envelope on the browser side.
 */
import { z } from "zod";

export const sshErrorSchema = z.object({
  code: z.string(),
  message: z.string()
});

export function okSchema(value) {
  return z.object({ ok: z.literal(true), value });
}

export function resultSchema(value) {
  return z.union([
    okSchema(value),
    z.object({ ok: z.literal(false), error: sshErrorSchema })
  ]);
}

// ── auth ────────────────────────────────────────────────────────────────────

// A single authentication factor. Dual-factor devices (firewalls/switches
// with `AuthenticationMethods password,publickey` or the reverse) require two
// factors on the SAME connection, so a credential may carry a primary factor
// plus an optional secondary of the opposite kind.
export const passwordFactorSchema = z.object({
  kind: z.literal("password"),
  password: z.string()
});

export const keyFactorSchema = z.object({
  kind: z.literal("key"),
  privateKey: z.string(),
  passphrase: z.string().optional()
});

export const passwordAuthSchema = passwordFactorSchema.extend({
  // Optional second factor: a key, when the primary factor is the password.
  secondary: keyFactorSchema.optional()
});

export const keyAuthSchema = keyFactorSchema.extend({
  // Optional second factor: a password, when the primary factor is the key.
  secondary: passwordFactorSchema.optional()
});

export const authSchema = z.union([passwordAuthSchema, keyAuthSchema]);

// ── host-key TOFU policy ─────────────────────────────────────────────────────
// accept-new: trust on first use, reject on change (OpenSSH accept-new).
// verify:     reject unseen hosts, reject on change.
// off:        skip host-key verification entirely (not recommended).

export const hostKeyModeSchema = z.enum(["accept-new", "verify", "off"]);

// ── connect ─────────────────────────────────────────────────────────────────

export const connectRequestSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1),
  // A temporary connection may reference a saved shared credential.  In that
  // case the secret is resolved only in the service, never returned to React.
  auth: authSchema.optional(),
  credentialId: z.string().uuid().optional(),
  readyTimeout: z.number().int().min(1000).max(120000).optional(),
  // Legacy KEX opt-in for old VRP/IOS devices that only offer SHA-1 group14.
  // Omitted → the plugin retries once automatically when the handshake fails
  // on KEX selection; true → use the legacy set up front (no downgrade
  // warning); false → modern algorithms only, no automatic retry.
  legacy: z.boolean().optional(),
  // Opt-in SSH agent forwarding: hand the local ssh-agent to the remote host
  // so terminals opened on it can authenticate onward with the local keys.
  // Requires a running local agent (SSH_AUTH_SOCK); the connect fails fast
  // with an actionable message otherwise.
  agentForward: z.boolean().optional(),
  name: z.string().optional(),
  hostKeyMode: hostKeyModeSchema.optional(),
  proxyJump: z.array(z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535).optional(),
    username: z.string().min(1),
    auth: authSchema,
    readyTimeout: z.number().int().min(1000).max(120000).optional(),
    hostKeyMode: hostKeyModeSchema.optional()
  })).optional(),
  proxyJumpProfileIds: z.array(z.string().uuid()).max(8).optional()
}).refine((request) => request.auth !== undefined || request.credentialId !== undefined, {
  message: "auth or credentialId is required"
});

export const connectResultSchema = resultSchema(
  z.object({
    connectionId: z.string(),
    name: z.string().optional(),
    host: z.string(),
    port: z.number(),
    username: z.string(),
    // Set when the handshake needed the legacy KEX set; `warning` carries the
    // user-facing explanation so a weakened transport is never silent.
    legacyFallback: z.boolean().optional(),
    // Set when the peer's identification string had to be normalized before
    // ssh2 would accept it (see ssh-banner.js); also explained in `warning`.
    bannerRepair: z.boolean().optional(),
    warning: z.string().optional()
  })
);

// ── list ────────────────────────────────────────────────────────────────────

const conversationIdSchema = z.string().min(1).max(256);
export const listRequestSchema = z.object({
  conversationId: conversationIdSchema.optional(),
  includeSidebarPreference: z.boolean().optional()
});

export const connectionInfoSchema = z.object({
  connectionId: z.string(),
  name: z.string().optional(),
  host: z.string(),
  port: z.number(),
  username: z.string(),
  connected: z.boolean(),
  sessions: z.array(z.string()),
  // True while the connection has a live session opened by the agent
  // (ssh_connect_profile); the browser auto-reveals the SSH surface for it.
  agentSession: z.boolean().optional(),
  agentRevealId: z.string().optional()
});

// A saved SSH resource as the agent sees it (issue #25): coordinates only —
// no credentials, no credential ids, no jump chains.
export const savedResourceInfoSchema = z.object({
  profileId: z.string(),
  name: z.string(),
  host: z.string(),
  port: z.number(),
  username: z.string(),
  connected: z.boolean()
});

export const listResultSchema = resultSchema(
  z.object({
    connections: z.array(connectionInfoSchema),
    activeConnectionId: z.string().nullable(),
    pinnedConnectionId: z.string().optional(),
    // Present only while the operator's AI-auto-connect switch is on.
    resources: z.array(savedResourceInfoSchema).optional(),
    autoRevealSidebar: z.boolean().optional()
  })
);

// ── agent auto-connect settings (operator switch, issue #25) ────────────────

// The operator-level settings RPC now carries every global switch. The
// execution-policy fields are optional so an older panel build (which only
// knows agentAutoConnect) still round-trips through these schemas.
export const execPolicyModeSchema = z.enum(["standard", "custom", "allowAll"]);
export const execPolicyAllowSchema = z.array(z.string()).max(32);

export const agentSettingsGetRequestSchema = z.object({});
export const featureSettingsSchema = z.object({
  dbTools: z.boolean().optional(),
  tunnelTools: z.boolean().optional(),
  logTools: z.boolean().optional(),
  showDatabase: z.boolean().optional(),
  showTunnels: z.boolean().optional(),
  showSnippets: z.boolean().optional(),
  showLogs: z.boolean().optional(),
  autoRevealSidebar: z.boolean().optional()
});
export const agentSettingsResultSchema = resultSchema(z.object({
  agentAutoConnect: z.boolean(),
  features: featureSettingsSchema.optional(),
  toolRestartRequired: z.boolean().optional(),
  dbToolsLocked: z.boolean().optional(),
  execPolicy: execPolicyModeSchema.optional(),
  execPolicyAllow: execPolicyAllowSchema.optional(),
  execPolicyExact: z.array(z.string().min(1).max(512)).max(32).optional(),
  // Username the panel prefills into its new-server form; null = "root".
  defaultUsername: z.string().max(128).nullable().optional(),
  // The custom tier's checklist as served by the host (single source of truth).
  categories: z.array(z.object({ key: z.string(), label: z.string() })).optional()
}));
export const agentSettingsSaveRequestSchema = z.object({
  agentAutoConnect: z.boolean().optional(),
  features: featureSettingsSchema.optional(),
  execPolicy: execPolicyModeSchema.optional(),
  execPolicyAllow: execPolicyAllowSchema.optional(),
  execPolicyExact: z.array(z.string().min(1).max(512)).max(32).optional(),
  // Optional: absent keeps the stored value, null clears it back to "root".
  defaultUsername: z.string().max(128).nullable().optional()
});

// ── execution policy (session-scoped switching; operator-only RPC) ──────────

export const execPolicyGetRequestSchema = z.object({ connectionId: z.string().optional() });
export const execPolicyGetResultSchema = resultSchema(z.object({
  // The tier in force for this connection right now.
  effective: execPolicyModeSchema,
  // Where it came from: an operator session switch, the resource field, the
  // global setting, or the built-in default (no storage / nothing stored).
  source: z.enum(["session", "profile", "global", "default"]),
  // The custom tier's released-category keys (from the global setting).
  allow: z.array(z.string()),
  // Raw settings so the panel can render where each layer points.
  global: z.object({ policy: execPolicyModeSchema, allow: z.array(z.string()) }),
  profileOverride: execPolicyModeSchema.nullable()
}));
export const execPolicySetRequestSchema = z.object({ connectionId: z.string(), policy: execPolicyModeSchema });
export const execPolicySetResultSchema = execPolicyGetResultSchema;

// ── interface language (operator choice; null = follow DSH's own language) ──

const languageValueSchema = z.enum(["zh", "en"]);
export const languageGetRequestSchema = z.object({});
export const languageResultSchema = resultSchema(z.object({
  language: z.enum(["zh", "en"]).nullable(),
  // When false, the plugin never follows (or writes back) the host language:
  // the stored `language` value is authoritative. Absent means "true" (follow
  // the host), matching the behaviour of installs written before this field.
  autoApplySystemLanguage: z.boolean().optional()
}));
export const languageSaveRequestSchema = z.object({ language: languageValueSchema });

// ── saved SSH resources ────────────────────────────────────────────────────

const profileIdSchema = z.string().uuid();
const groupIdSchema = z.string().uuid();
const credentialIdSchema = z.string().uuid();
export const resourceBackupExportRequestSchema = z.object({ password: z.string().min(12).max(1024) });
export const resourceBackupExportResultSchema = resultSchema(z.object({ archive: z.string() }));
export const resourceBackupImportRequestSchema = z.object({ password: z.string().min(12).max(1024), archive: z.string().max(64 * 1024 * 1024), skipDuplicates: z.boolean().optional() });
export const profileMentionListResultSchema = resultSchema(z.object({ profiles: z.array(z.object({
  profileId: z.string().uuid(), name: z.string(), host: z.string(), port: z.number().int(),
  username: z.string(), connectionId: z.string().nullable()
})) }));
export const profileConnectionStatusResultSchema = resultSchema(z.object({ profileIds: z.array(z.string().uuid()) }));
// Outbound proxy for the FIRST TCP dial of a connection — the target itself
// when there is no jump chain, otherwise the first jump host. This mirrors
// OpenSSH's ProxyCommand semantics: the proxy wraps the connection this host
// initiates; later hops travel inside that transport and ignore it.
//
// The password is deliberately absent: it lives in the host credential store
// under a per-profile, per-revision ref. Only encrypted archives carry it.
export const proxyConfigSchema = z.object({
  type: z.enum(["socks5", "http"]),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  username: z.string().min(1).max(128).optional()
}).strict();

const openSshPreviewEntrySchema = z.object({
  name: z.string(), host: z.string(), username: z.string(), port: z.number().int(),
  hops: z.array(z.string()), issues: z.array(z.string()), unsupported: z.boolean(), existing: z.boolean(), authKind: z.enum(["key", "password"]),
  // Present when a standard ProxyCommand form was recognised on import.
  proxy: proxyConfigSchema.nullable().optional()
});
export const openSshImportRequestSchema = z.object({
  selection: z.object({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    names: z.array(z.string().min(1).max(120)).min(1).max(500),
    groupId: z.string().uuid().nullable()
  }).optional()
});
export const openSshImportResultSchema = resultSchema(z.union([
  z.object({ preview: z.object({ fingerprint: z.string(), entries: z.array(openSshPreviewEntrySchema).max(500) }) }),
  z.object({ imported: z.object({ created: z.number().int(), skipped: z.array(z.string()), failed: z.array(z.string()), details: z.array(z.object({ name: z.string(), reason: z.enum(["unsupported", "cycle", "repeated", "missing", "save"]), items: z.array(z.string()) })) }) })
]));
export const resourceBackupImportResultSchema = resultSchema(z.object({ profiles: z.number().int(), groups: z.number().int(), credentials: z.number().int(), duplicates: z.array(z.string()).max(5000).optional(), skipped: z.number().int().optional(), retained: z.array(z.string()).max(5000).optional() }));
export const profileAuthKindSchema = z.enum(["password", "key"]);
// A saved project directory is deliberately an absolute POSIX path.  It is
// passed to SFTP and to the guarded `changeDirectory` RPC, so accepting shell
// syntax, relative paths, or control characters here would create two subtly
// different meanings for one saved value.
const projectDirectorySchema = z.string().min(1).max(1024).refine(
  (path) => path.startsWith("/") && !/[\x00-\x1f\x7f]/.test(path),
  "项目目录必须是绝对路径，且不能包含控制字符" // i18n-ignore: schema-time message, frozen by design
);
// A saved login command replaces the resource's login shell for terminal
// sessions (exec + pty): `bash -l` drops into bash on a zsh-default server.
// Single line only — a saved value containing a newline would make it
// ambiguous what actually runs in the exec request.
const loginCommandSchema = z.string().min(1).max(1024).refine(
  (command) => !/[\x00-\x1f\x7f]/.test(command),
  "登录命令必须是单行命令，不能包含控制字符" // i18n-ignore: schema-time message, frozen by design
);
const legacySavedJumpSchema = z.object({
  host: z.string().min(1).max(255), port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1).max(128), authKind: z.enum(["credential", "password", "key"]).default("credential"), credentialId: credentialIdSchema.optional(),
  hostKeyMode: hostKeyModeSchema.optional()
});
const savedJumpSchema = z.union([z.object({ profileId: profileIdSchema }), legacySavedJumpSchema]);

const profileMetadataSchema = z.object({
  name: z.string().min(1).max(120),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1).max(128),
  authKind: profileAuthKindSchema,
  hostKeyMode: hostKeyModeSchema.default("accept-new"),
  // SSH agent forwarding (resolved false for records saved before this
  // field existed): forward the local ssh-agent so a terminal on this server
  // can authenticate onward with the local keys.
  agentForward: z.boolean().default(false),
  downloadRemoteHash: z.boolean().optional(),
  // Optional outbound proxy (null / absent = direct connection).
  proxy: proxyConfigSchema.nullable().optional()
});

export const profileSaveRequestSchema = profileMetadataSchema.extend({
  profileId: profileIdSchema.optional(),
  groupId: groupIdSchema.nullable().optional(),
  credentialId: credentialIdSchema.nullable().optional(),
  proxyJump: z.array(savedJumpSchema).max(8).optional(),
  defaultProjectPath: projectDirectorySchema.nullable().optional(),
  loginCommand: loginCommandSchema.nullable().optional(),
  // Execution policy override for this resource (null = follow the global
  // setting). Only the tier travels here; the custom tier's released-category
  // set stays a single global list in ssh_ops_settings.
  execPolicy: execPolicyModeSchema.nullable().optional()
});

export const profileCredentialRefsSchema = z.object({
  password: z.string(),
  privateKey: z.string(),
  passphrase: z.string(),
  // Per-profile proxy password slot (absent for resources without a proxy).
  proxyPassword: z.string().optional(),
  proxyJumpPasswords: z.array(z.string()).optional(),
  proxyJumpPrivateKeys: z.array(z.string()).optional(),
  proxyJumpPassphrases: z.array(z.string()).optional()
});

export const profileInfoSchema = profileMetadataSchema.extend({
  profileId: profileIdSchema,
  groupId: groupIdSchema.nullable(),
  groupName: z.string().nullable(),
  credentialConfigured: z.boolean(),
  passphraseConfigured: z.boolean(),
  // Optional second factor (dual-factor auth): whether the opposite-kind
  // secret is also configured. Resolved to false for records saved before
  // dual-factor support existed.
  secondaryConfigured: z.boolean(),
  connected: z.boolean()
  ,credentialId: credentialIdSchema.nullable(),
  credentialName: z.string().nullable(),
  proxyJump: z.array(savedJumpSchema),
  defaultProjectPath: projectDirectorySchema.nullable(),
  loginCommand: loginCommandSchema.nullable(),
  execPolicy: execPolicyModeSchema.nullable(),
  proxy: proxyConfigSchema.nullable(),
  proxyPasswordConfigured: z.boolean()
});

const credentialInfoSchema = z.object({ credentialId: credentialIdSchema, name: z.string(), authKind: profileAuthKindSchema, credentialConfigured: z.boolean(), passphraseConfigured: z.boolean(), secondaryConfigured: z.boolean() });
export const credentialListRequestSchema = z.object({});
export const credentialListResultSchema = resultSchema(z.object({ credentials: z.array(credentialInfoSchema) }));
export const credentialSaveRequestSchema = z.object({ credentialId: credentialIdSchema.optional(), name: z.string().min(1).max(120), authKind: profileAuthKindSchema });
export const credentialSaveResultSchema = resultSchema(z.object({ credential: credentialInfoSchema, credentialRefs: profileCredentialRefsSchema }));
export const credentialDeleteRequestSchema = z.object({ credentialId: credentialIdSchema });
export const credentialDeleteResultSchema = resultSchema(z.object({ deleted: z.boolean() }));

export const profileSaveResultSchema = resultSchema(
  z.object({
    profile: profileInfoSchema,
    credentialRefs: profileCredentialRefsSchema
  })
);

export const profileListRequestSchema = z.object({});
export const profileListResultSchema = resultSchema(
  z.object({ profiles: z.array(profileInfoSchema) })
);

// ── remote workspaces (issue #38) ───────────────────────────────────────────
//
// A workspace stays a host directory; only its *file work* is redirected to a
// saved SSH resource. `workspacePath` is the canonical directory DSH stores for
// the Workspace, so it doubles as the row identity.
export const remoteWorkspaceBindingSchema = z.object({
  workspacePath: z.string().min(1),
  remotePath: z.string().min(1),
  profileId: profileIdSchema,
  profileName: z.string(),
  host: z.string(),
  port: z.number().int(),
  username: z.string(),
  autoConnect: z.boolean(),
  // Whether the bound resource currently holds a live connection.
  connected: z.boolean(),
  // The binding points at a resource that was deleted.
  missingResource: z.boolean().optional()
});

export const remoteWorkspaceCandidateSchema = z.object({
  path: z.string().min(1),
  title: z.string()
});

export const remoteWorkspaceListRequestSchema = z.object({});
export const remoteWorkspaceListResultSchema = resultSchema(z.object({
  bindings: z.array(remoteWorkspaceBindingSchema),
  workspaces: z.array(remoteWorkspaceCandidateSchema)
}));

export const remoteWorkspaceSaveRequestSchema = z.object({
  workspacePath: z.string().min(1),
  profileId: profileIdSchema,
  remotePath: z.string().min(1),
  autoConnect: z.boolean().optional()
});
export const remoteWorkspaceSaveResultSchema = resultSchema(z.object({ binding: remoteWorkspaceBindingSchema }));

export const remoteWorkspaceDeleteRequestSchema = z.object({ workspacePath: z.string().min(1) });
export const remoteWorkspaceDeleteResultSchema = resultSchema(z.object({ removed: z.boolean() }));

export const profileDeleteRequestSchema = z.object({ profileId: profileIdSchema });
export const profileDeleteResultSchema = resultSchema(z.object({ deleted: z.boolean() }));

export const profileDisconnectRequestSchema = z.object({ profileId: profileIdSchema });
export const profileDisconnectResultSchema = resultSchema(z.object({ disconnected: z.number().int().min(0) }));

export const profileConnectRequestSchema = z.object({
  profileId: profileIdSchema,
  /** Join an already-live connection for this saved server when possible. */
  reuseExisting: z.boolean().optional(),
  /** UI connects pass a shorter handshake budget and zero retries to fail fast. */
  readyTimeout: z.number().int().positive().max(120000).optional(),
  retries: z.number().int().min(0).max(5).optional(),
  /** When supplied, override this saved resource's jump chain for one connect only. */
  proxyJumpProfileIds: z.array(profileIdSchema).max(8).optional()
});
export const profileConnectResultSchema = connectResultSchema;
export const profileDiagnoseRequestSchema = z.object({ profileId: profileIdSchema });
export const profileDiagnoseResultSchema = resultSchema(z.object({
  stages: z.array(z.object({
    stage: z.enum(diagnosticStages),
    status: z.enum(["ok", "failed", "not-run", "unrecorded"]),
    elapsedMs: z.number().int().nonnegative(),
    code: z.string().optional()
  }))
}));

export const cancelProfileConnectRequestSchema = z.object({ profileId: profileIdSchema.optional() });
export const cancelProfileConnectResultSchema = z.object({ cancelled: z.number().int().min(0) });

export const groupInfoSchema = z.object({
  groupId: groupIdSchema,
  name: z.string(),
  profileCount: z.number().int().nonnegative()
});
export const groupListRequestSchema = z.object({});
export const groupListResultSchema = resultSchema(z.object({ groups: z.array(groupInfoSchema) }));
export const groupSaveRequestSchema = z.object({ groupId: groupIdSchema.optional(), name: z.string().min(1).max(80) });
export const groupSaveResultSchema = resultSchema(z.object({ group: groupInfoSchema }));
export const groupDeleteRequestSchema = z.object({ groupId: groupIdSchema });
export const groupDeleteResultSchema = resultSchema(z.object({ deleted: z.boolean(), movedProfiles: z.number().int().nonnegative() }));

// ── select the connection the agent operates on ─────────────────────────────

export const selectConnectionRequestSchema = z.object({
  connectionId: z.string().min(1).nullable(),
  conversationId: conversationIdSchema.optional()
}).refine(({ connectionId, conversationId }) => connectionId !== null || conversationId !== undefined);

export const selectConnectionResultSchema = resultSchema(z.object({
  activeConnectionId: z.string().nullable()
}));

// ── open shell session ──────────────────────────────────────────────────────

export const openSessionRequestSchema = z.object({
  connectionId: z.string().min(1),
  cols: z.number().int().min(2).max(500).optional(),
  rows: z.number().int().min(1).max(200).optional(),
  openedBy: z.enum(["panel", "agent"]).optional()
});

export const sessionInfoSchema = z.object({
  sessionId: z.string(),
  connectionId: z.string(),
  cols: z.number(),
  rows: z.number(),
  alive: z.boolean()
});

export const openSessionResultSchema = resultSchema(sessionInfoSchema);

export const terminalContextSessionSchema = z.object({
  sessionId: z.string(), connectionId: z.string(), name: z.string().optional(), host: z.string(), port: z.number().int(),
  openedAt: z.string(), openedBy: z.enum(["panel", "agent"]), alive: z.boolean(), historyStart: z.number().int().nonnegative(), historyEnd: z.number().int().nonnegative()
});
export const terminalContextListRequestSchema = z.object({});
export const terminalContextListResultSchema = resultSchema(z.object({ sessions: z.array(terminalContextSessionSchema) }));
export const terminalContextReadRequestSchema = z.object({
  sessionId: z.string().min(1), after: z.number().int().nonnegative().safe().optional(), maxBytes: z.number().int().min(1024).max(98304).optional()
});
export const shellIntegrationStateSchema = z.object({
  atPrompt: z.boolean(),
  lastExitCode: z.number().nullable(),
  cwd: z.string().nullable(),
  lastCommandAt: z.string().nullable(),
  commands: z.number().int().nonnegative()
});

export const terminalContextReadResultSchema = resultSchema(z.object({
  sessionId: z.string(), data: z.string(), historyStart: z.number().int().nonnegative(), historyEnd: z.number().int().nonnegative(), offset: z.number().int().nonnegative(), nextOffset: z.number().int().nonnegative(), wasClamped: z.boolean(), hasMore: z.boolean(), alive: z.boolean(), exit: z.union([z.object({ code: z.number(), signal: z.number().optional(), reason: z.enum(["remote-exit", "remote-signal", "channel-closed", "channel-error", "transport-lost", "operator-close"]).optional() }), z.null()]), redacted: z.boolean(),
  // OSC 133 state when the shell emits it (enableShellIntegration); null before that.
  shell: shellIntegrationStateSchema.nullable()
}));

// ── write ───────────────────────────────────────────────────────────────────

export const writeRequestSchema = z.object({
  sessionId: z.string().min(1),
  data: z.string()
});

export const writeResultSchema = resultSchema(
  z.object({ written: z.number() })
);


// ── known-hosts management (operator only) ──────────────────────────────────

export const knownHostInfoSchema = z.object({
  host: z.string(),
  port: z.number().int(),
  algorithm: z.string(),
  fingerprint: z.string(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string()
});

export const listKnownHostsRequestSchema = z.object({});
export const listKnownHostsResultSchema = resultSchema(
  z.object({ hosts: z.array(knownHostInfoSchema) })
);

export const forgetHostKeyRequestSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22)
});
export const forgetHostKeyResultSchema = resultSchema(z.object({ forgotten: z.boolean() }));

// ── read ────────────────────────────────────────────────────────────────────

export const readRequestSchema = z.object({
  sessionId: z.string().min(1),
  timeoutMs: z.number().int().min(0).max(60000).optional(),
  after: z.number().int().nonnegative().safe().optional()
});

// Stream push: one sessionId, endless item stream. Each yielded item reuses
// the read() envelope so the client render path stays identical.
export const terminalStreamRequestSchema = z.object({
  sessionId: z.string().min(1),
  after: z.number().int().nonnegative().safe().optional()
});

export const changeDirectoryRequestSchema = z.object({
  sessionId: z.string().min(1),
  path: z.string().min(1).max(4096).refine((path) => path.startsWith("/") && !/[\x00-\x1f\x7f]/.test(path))
});

export const readResultSchema = resultSchema(
  z.object({
    data: z.string(),
    startOffset: z.number().int().nonnegative().optional(),
    offset: z.number().int().nonnegative().optional(),
    exit: z.union([z.object({ code: z.number(), signal: z.number().optional(), reason: z.enum(["remote-exit", "remote-signal", "channel-closed", "channel-error", "transport-lost", "operator-close"]).optional() }), z.null()])
  })
);

// ── resize ──────────────────────────────────────────────────────────────────

export const resizeRequestSchema = z.object({
  sessionId: z.string().min(1),
  cols: z.number().int().min(2).max(500),
  rows: z.number().int().min(1).max(200)
});

export const resizeResultSchema = resultSchema(
  z.object({ cols: z.number(), rows: z.number() })
);

// ── close session ───────────────────────────────────────────────────────────

export const closeSessionRequestSchema = z.object({
  sessionId: z.string().min(1)
});

export const closeSessionResultSchema = resultSchema(
  z.object({ closed: z.boolean() })
);

// ── disconnect ──────────────────────────────────────────────────────────────

export const disconnectRequestSchema = z.object({
  connectionId: z.string().min(1)
});

export const disconnectResultSchema = resultSchema(
  z.object({ disconnected: z.boolean() })
);

// ── SFTP ────────────────────────────────────────────────────────────────────

const sftpEntrySchema = z.object({
  name: z.string(),
  isDirectory: z.boolean(),
  size: z.number(),
  mtime: z.number(),
  mode: z.number()
});

export const sftpListRequestSchema = z.object({
  connectionId: z.string().optional(),
  path: z.string().optional()
});

export const sftpListResultSchema = resultSchema(
  z.object({ path: z.string(), entries: z.array(sftpEntrySchema) })
);

export const sftpStatRequestSchema = z.object({
  connectionId: z.string().optional(),
  path: z.string().min(1)
});

export const sftpStatResultSchema = resultSchema(sftpEntrySchema.and(z.object({ path: z.string() })));

export const sftpReadRequestSchema = z.object({
  connectionId: z.string().optional(),
  path: z.string().min(1),
  maxBytes: z.number().int().min(1024).max(16 * 1024 * 1024).optional()
});

export const sftpReadResultSchema = resultSchema(
  z.object({ path: z.string(), data: z.string(), truncated: z.boolean(), bytes: z.number() })
);

export const sftpWriteRequestSchema = z.object({
  connectionId: z.string().optional(),
  path: z.string().min(1),
  data: z.string()
});

export const sftpWriteResultSchema = resultSchema(
  z.object({ path: z.string(), bytes: z.number() })
);

export const sftpEditorSaveRequestSchema = z.object({
  connectionId: z.string().optional(), path: z.string().min(1),
  expected: z.string().max(14 * 1024 * 1024), data: z.string().max(14 * 1024 * 1024)
});
export const sftpEditorSaveResultSchema = resultSchema(z.object({ backup: z.string(), bytes: z.number() }));

// ── SCP fallback (single-file upload/download only) ─────────────────────────

export const scpReadRequestSchema = z.object({
  connectionId: z.string().optional(),
  path: z.string().min(1),
  maxBytes: z.number().int().min(1024).max(16 * 1024 * 1024).optional()
});

export const scpReadResultSchema = resultSchema(
  z.object({ path: z.string(), data: z.string(), truncated: z.boolean(), bytes: z.number() })
);

export const scpWriteRequestSchema = z.object({
  connectionId: z.string().optional(),
  path: z.string().min(1),
  data: z.string()
});

export const scpWriteResultSchema = resultSchema(
  z.object({ path: z.string(), bytes: z.number() })
);

export const sftpMkdirRequestSchema = z.object({
  connectionId: z.string().optional(),
  path: z.string().min(1)
});

export const sftpMkdirResultSchema = resultSchema(
  z.object({ path: z.string() })
);

export const sftpDeleteRequestSchema = z.object({
  connectionId: z.string().optional(),
  path: z.string().min(1)
});

export const sftpDeleteResultSchema = resultSchema(
  z.object({ path: z.string(), isDirectory: z.boolean() })
);

export const sftpRenameRequestSchema = z.object({
  connectionId: z.string().optional(),
  from: z.string().min(1),
  to: z.string().min(1)
});

export const sftpRenameResultSchema = resultSchema(
  z.object({ from: z.string(), to: z.string() })
);

export const sftpTransferListRequestSchema = z.object({ connectionId: z.string().min(1).optional() });
export const sftpTransferListResultSchema = resultSchema(z.object({ transfers: z.array(z.object({
  id: z.string(), connectionId: z.string().nullable(), server: z.string().optional(), source: z.string(), target: z.string(),
  status: z.enum(["running", "done", "failed", "cancelled"]), total: z.number(), sent: z.number(), speed: z.number().nonnegative().optional(), error: z.string()
})) }));
export const sftpTransferCancelRequestSchema = z.object({ connectionId: z.string().min(1), id: z.string().min(1) });
export const sftpTransferResumeRequestSchema = sftpTransferCancelRequestSchema;
export const sftpTransferResumeResultSchema = resultSchema(z.object({ taskId: z.string() }));
export const sftpTransferCancelResultSchema = resultSchema(z.object({ cancelled: z.boolean() }));
export const sftpTransferDiscardResultSchema = resultSchema(z.object({ discarded: z.boolean() }));

export const sftpUploadDirRequestSchema = z.object({
  connectionId: z.string().optional(),
  localPath: z.string().min(1),
  remotePath: z.string().min(1)
});

export const sftpDownloadDirRequestSchema = z.object({
  connectionId: z.string().optional(),
  remotePath: z.string().min(1),
  localPath: z.string().min(1)
});

export const sftpTransferDirResultSchema = resultSchema(
  z.object({
    source: z.string(),
    target: z.string(),
    directories: z.number(),
    files: z.number(),
    bytes: z.number(),
    failed: z.array(z.object({ path: z.string(), error: z.string() }))
  })
);

// ── Port forwarding ──────────────────────────────────────────────────────────

export const tunnelStartLocalRequestSchema = z.object({
  connectionId: z.string().optional(),
  bindAddr: z.string().optional(),
  bindPort: z.number().int().min(0).max(65535).optional(),
  remoteHost: z.string().min(1),
  remotePort: z.number().int().min(1).max(65535)
});

export const tunnelStartDynamicRequestSchema = z.object({
  connectionId: z.string().optional(),
  bindAddr: z.string().optional(),
  bindPort: z.number().int().min(0).max(65535).optional()
});

export const tunnelStartDynamicResultSchema = resultSchema(
  z.object({
    tunnelId: z.string(),
    kind: z.literal("dynamic"),
    bindAddr: z.string(),
    bindPort: z.number()
  })
);

export const tunnelStartLocalResultSchema = resultSchema(
  z.object({
    tunnelId: z.string(),
    kind: z.literal("local"),
    bindAddr: z.string(),
    bindPort: z.number(),
    remoteHost: z.string(),
    remotePort: z.number()
  })
);

export const tunnelStartRemoteRequestSchema = z.object({
  connectionId: z.string().optional(),
  bindAddr: z.string().optional(),
  bindPort: z.number().int().min(0).max(65535).optional(),
  remoteHost: z.string().min(1),
  remotePort: z.number().int().min(1).max(65535),
  targetHost: z.string().min(1),
  targetPort: z.number().int().min(1).max(65535)
});

export const tunnelStartRemoteResultSchema = resultSchema(
  z.object({
    tunnelId: z.string(),
    kind: z.literal("remote"),
    bindAddr: z.string(),
    bindPort: z.number(),
    remoteHost: z.string(),
    remotePort: z.number(),
    targetHost: z.string(),
    targetPort: z.number()
  })
);

export const tunnelStopRequestSchema = z.object({
  connectionId: z.string().optional(),
  tunnelId: z.string().min(1)
});

export const tunnelStopResultSchema = resultSchema(
  z.object({ tunnelId: z.string(), stopped: z.boolean() })
);

export const tunnelListRequestSchema = z.object({
  connectionId: z.string().optional()
});

export const tunnelListResultSchema = resultSchema(
  z.object({
    tunnels: z.array(z.object({
      tunnelId: z.string(),
      kind: z.string(),
      bindAddr: z.string(),
      bindPort: z.number(),
      remoteHost: z.string().optional(),
      remotePort: z.number().optional(),
      targetHost: z.string().optional(),
      targetPort: z.number().optional(),
      /** Dynamic tunnels only: accepted client connections right now. */
      connections: z.number().int().nonnegative().optional(),
      active: z.boolean()
    }))
  })
);

export const enableShellIntegrationRequestSchema = z.object({ sessionId: z.string().min(1) });
export const enableShellIntegrationResultSchema = resultSchema(
  z.object({ sessionId: z.string(), enabled: z.boolean() })
);

// ── session logs (recording) ─────────────────────────────────────────────────

export const sessionLogInfoSchema = z.object({
  sessionId: z.string(),
  connectionId: z.string().nullable(),
  name: z.string().nullable(),
  host: z.string().nullable(),
  port: z.number().nullable(),
  openedBy: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  exitCode: z.number().nullable(),
  bytes: z.number(),
  truncated: z.boolean()
});

export const sessionLogListRequestSchema = z.object({});
export const sessionLogListResultSchema = resultSchema(
  z.object({ enabled: z.boolean(), logs: z.array(sessionLogInfoSchema) })
);

export const sessionLogReadRequestSchema = z.object({
  sessionId: z.string().min(1),
  offset: z.number().int().min(0).optional(),
  maxBytes: z.number().int().min(1).max(4194304).optional()
});
export const sessionLogReadResultSchema = resultSchema(
  z.object({
    sessionId: z.string(),
    data: z.string(),
    startOffset: z.number(),
    nextOffset: z.number(),
    eof: z.boolean(),
    size: z.number()
  })
);

export const sessionLogSearchRequestSchema = z.object({
  sessionId: z.string().min(1),
  query: z.string().min(1),
  maxHits: z.number().int().min(1).max(1000).optional()
});
export const sessionLogSearchResultSchema = resultSchema(
  z.object({
    sessionId: z.string(),
    hits: z.array(z.object({ offset: z.number(), line: z.string() })),
    scannedBytes: z.number(),
    stoppedEarly: z.boolean()
  })
);

export const sessionLogDeleteRequestSchema = z.object({ sessionId: z.string().min(1).optional() });
export const sessionLogDeleteResultSchema = resultSchema(
  z.object({ deleted: z.number(), remaining: z.number() })
);

// ── Database ops ─────────────────────────────────────────────────────────────

export const dbTypeSchema = z.enum(["mysql", "postgresql", "opengauss", "sqlite", "clickhouse", "redis", "mongodb"]);
export const dbSslSchema = z.enum(["disabled", "preferred", "verify"]).default("disabled");

/**
 * Per-connection statement-deadline override ceiling (ms). The db layer's
 * default op ceiling stays 35s; a connection created with `queryTimeoutMs`
 * (0 = no per-statement ceiling, or 1000..this max) opts into longer
 * statements for slow databases and large exports. The db tool family
 * declares a budget above this ceiling so an override is never cut off by
 * the tool-level timeout.
 */
export const DB_QUERY_TIMEOUT_MAX_MS = 1_800_000;

/** Validation shared by the connect request and the db-profile record. */
export const dbQueryTimeoutSchema = z.number().int().refine(
  (v) => v === 0 || (v >= 1000 && v <= DB_QUERY_TIMEOUT_MAX_MS),
  "queryTimeoutMs 为 0（不限）或 1000..1800000 毫秒" // i18n-ignore: schema-time message, frozen by design
);

export const dbEnvironmentSchema = z.enum(["none", "production", "test", "development"]);
export const dbConnectRequestSchema = z.object({
  environment: dbEnvironmentSchema.optional(),
  readOnly: z.boolean().optional(),
  conversationId: z.string().optional(),
  type: dbTypeSchema,
  // Absent for SQLite (addressed by file path in `database`); every other
  // driver validates its presence in the host layer.
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  ssl: dbSslSchema,
  sshConnectionId: z.string().optional(),
  name: z.string().optional(),
  // Per-connection statement deadline override (ms); see DB_QUERY_TIMEOUT_MAX_MS.
  queryTimeoutMs: dbQueryTimeoutSchema.optional(),
  signal: z.any().optional()
});

export const dbConnectionInfoSchema = z.object({
  sshStorageId: z.string().optional(),
  sshProfileId: z.string().optional(),
  transactions: z.array(z.string()).optional(),
  once: z.boolean().optional(),
  expiresAt: z.number().optional(),
  bound: z.boolean().optional(),
  currentConversation: z.boolean().optional(),
  lastUsedAt: z.string().optional(),
  environment: dbEnvironmentSchema.optional(),
  readOnly: z.boolean().optional(),
  dbConnectionId: z.string(),
  name: z.string(),
  type: dbTypeSchema,
  host: z.string(),
  port: z.number(),
  database: z.string().nullable(),
  username: z.string().nullable(),
  ssl: z.string(),
  sshConnectionId: z.string().nullable(),
  // Present only when the connection was created with an override.
  queryTimeoutMs: dbQueryTimeoutSchema.optional(),
  createdAt: z.string()
});

export const dbConnectResultSchema = resultSchema(
  z.object({ dbConnectionId: z.string(), name: z.string(), type: dbTypeSchema })
);

export const dbListConnectionsRequestSchema = z.object({
  watchId: z.string().max(100).optional(),
  watchOnce: z.array(z.string()).optional(),
  conversationId: z.string().optional(), signal: z.any().optional() });
export const dbListConnectionsResultSchema = resultSchema(
  z.object({ connections: z.array(dbConnectionInfoSchema), boundId: z.string().optional() })
);

export const dbQueryRequestSchema = z.object({
  requestId: z.string().min(1).max(100).optional(),
  conversationId: z.string().optional(),
  dbConnectionId: z.string().min(1),
  sql: z.string().min(1),
  params: z.array(z.any()).optional(),
  signal: z.any().optional()
});
export const dbQueryResultSchema = resultSchema(
  z.object({
    columns: z.array(z.string()),
    rows: z.array(z.any()),
    rowCount: z.number(),
    truncated: z.boolean()
  })
);

export const dbExportRequestSchema = z.object({
  conversationId: z.string().optional(),
  dbConnectionId: z.string().min(1),
  sql: z.string().min(1),
  format: z.enum(["csv", "json"]).default("csv"),
  delimiter: z.enum(["comma", "tab", "semicolon", "pipe"]).optional(),
  header: z.boolean().optional(),
  path: z.string().optional(),
  maxRows: z.number().int().min(1).max(200000).optional(),
  params: z.array(z.any()).optional(),
  signal: z.any().optional()
});
export const dbExportResultSchema = resultSchema(
  z.object({
    format: z.enum(["csv", "json"]),
    columns: z.array(z.string()),
    rows: z.number(),
    bytes: z.number(),
    truncated: z.boolean(),
    path: z.string().nullable(),
    content: z.string().optional()
  })
);

export const dbExecuteRequestSchema = z.object({
  confirmed: z.boolean().optional(),
  conversationId: z.string().optional(),
  dbConnectionId: z.string().min(1),
  sql: z.string().min(1),
  params: z.array(z.any()).optional(),
  signal: z.any().optional()
});
export const dbExecuteResultSchema = resultSchema(
  z.object({
    affectedRows: z.number(),
    insertId: z.any().optional(),
    truncated: z.boolean()
  })
);

export const dbListTablesRequestSchema = z.object({
  conversationId: z.string().optional(), dbConnectionId: z.string().min(1), signal: z.any().optional() });
export const dbListTablesResultSchema = resultSchema(
  z.object({ tables: z.array(z.string()) })
);

export const dbDescribeTableRequestSchema = z.object({
  conversationId: z.string().optional(),
  dbConnectionId: z.string().min(1),
  table: z.string().min(1),
  signal: z.any().optional()
});
export const dbDescribeTableResultSchema = resultSchema(
  z.object({
    table: z.string(),
    columns: z.array(z.object({
      name: z.string(),
      type: z.string(),
      nullable: z.boolean(),
      key: z.string().optional(),
      default: z.any().optional(),
      comment: z.string().optional(),
      extra: z.string().nullable().optional()
    })),
    indexes: z.array(z.object({
      name: z.string(),
      unique: z.boolean(),
      columns: z.array(z.string()),
      definition: z.string().nullable()
    })),
    foreignKeys: z.array(z.object({
      name: z.string(),
      column: z.string(),
      foreignTable: z.string(),
      foreignColumn: z.string()
    })),
    ddl: z.string().nullable(),
    stats: z.object({
      estimatedRows: z.number().nullable(),
      dataBytes: z.number().nullable(),
      indexBytes: z.number().nullable()
    }).nullable()
  })
);

export const dbPreviewRequestSchema = z.object({
  conversationId: z.string().optional(),
  dbConnectionId: z.string().min(1),
  table: z.string().min(1),
  limit: z.number().int().min(1).max(5000).optional(),
  offset: z.number().int().min(0).optional(),
  signal: z.any().optional()
});
export const dbPreviewResultSchema = resultSchema(
  z.object({
    table: z.string(),
    columns: z.array(z.string()),
    rows: z.array(z.any()),
    rowCount: z.number(),
    truncated: z.boolean(),
    limit: z.number(),
    offset: z.number(),
    estimatedTotal: z.number().nullable()
  })
);

export const dbExplainRequestSchema = z.object({
  conversationId: z.string().optional(),
  dbConnectionId: z.string().min(1),
  sql: z.string().min(1),
  params: z.array(z.any()).optional(),
  signal: z.any().optional()
});
export const dbExplainResultSchema = resultSchema(
  z.object({ plan: z.any() })
);

export const dbTxBeginRequestSchema = z.object({
  conversationId: z.string().optional(), dbConnectionId: z.string().min(1), signal: z.any().optional() });
export const dbTxBeginResultSchema = resultSchema(
  z.object({ txId: z.string(), dbConnectionId: z.string() })
);

export const dbTxExecuteRequestSchema = z.object({
  conversationId: z.string().optional(),
  txId: z.string().min(1),
  sql: z.string().min(1),
  params: z.array(z.any()).optional(),
  signal: z.any().optional()
});
export const dbTxExecuteResultSchema = resultSchema(
  z.object({
    affectedRows: z.number(),
    rowCount: z.number(),
    truncated: z.boolean(),
    rows: z.array(z.any()),
    insertId: z.any().optional()
  })
);

export const dbTxCommitRequestSchema = z.object({
  conversationId: z.string().optional(), txId: z.string().min(1), signal: z.any().optional() });
export const dbTxCommitResultSchema = resultSchema(
  z.object({ txId: z.string(), finished: z.boolean(), committed: z.boolean() })
);

export const dbTxRollbackRequestSchema = z.object({
  conversationId: z.string().optional(), txId: z.string().min(1), signal: z.any().optional() });
export const dbTxRollbackResultSchema = resultSchema(
  z.object({ txId: z.string(), finished: z.boolean(), rolledBack: z.boolean() })
);

export const dbRunRequestSchema = z.object({
  conversationId: z.string().optional(),
  dbConnectionId: z.string().min(1),
  command: z.string().optional(),
  args: z.array(z.any()).optional(),
  collection: z.string().optional(),
  operation: z.string().optional(),
  filter: z.any().optional(),
  document: z.any().optional(),
  update: z.any().optional(),
  options: z.any().optional(),
  signal: z.any().optional()
});
export const dbRunResultSchema = resultSchema(z.object({ result: z.any() }));

export const dbDisconnectRequestSchema = z.object({
  conversationId: z.string().optional(), dbConnectionId: z.string().min(1), signal: z.any().optional() });
export const dbDisconnectResultSchema = resultSchema(
  z.object({ dbConnectionId: z.string(), disconnected: z.boolean() })
);

// ── Database profiles (durable connections) ──────────────────────────────────

export const dbProfileInfoSchema = z.object({
  environment: dbEnvironmentSchema.optional(),
  readOnly: z.boolean().optional(),
  dbProfileId: z.string().uuid(),
  name: z.string(),
  type: dbTypeSchema,
  host: z.string(),
  port: z.number().int(),
  database: z.string().nullable(),
  username: z.string().nullable(),
  ssl: z.string(),
  sshProfileId: z.string().uuid().nullable(),
  // Per-connection statement deadline (ms) applied on connect; null = default.
  queryTimeoutMs: dbQueryTimeoutSchema.nullable(),
  credentialConfigured: z.boolean(),
  connected: z.boolean()
});

export const dbProfileSaveRequestSchema = z.object({
  environment: dbEnvironmentSchema.optional(),
  readOnly: z.boolean().optional(),
  dbProfileId: z.string().uuid().optional(),
  name: z.string().min(1).max(120),
  type: dbTypeSchema,
  host: z.string().max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  ssl: dbSslSchema,
  sshProfileId: z.string().uuid().nullable().optional(),
  queryTimeoutMs: dbQueryTimeoutSchema.nullable().optional()
});

export const dbProfileSaveResultSchema = resultSchema(
  z.object({
    profile: dbProfileInfoSchema,
    credentialRefs: z.object({ password: z.string() })
  })
);

export const dbProfileListRequestSchema = z.object({});
export const dbProfileListResultSchema = resultSchema(
  z.object({ profiles: z.array(dbProfileInfoSchema) })
);

export const dbProfileDeleteRequestSchema = z.object({ dbProfileId: z.string().uuid() });
export const dbProfileDeleteResultSchema = resultSchema(z.object({ deleted: z.boolean() }));

export const dbProfileConnectRequestSchema = z.object({
  conversationId: z.string().optional(), dbProfileId: z.string().uuid() });
export const dbProfileConnectResultSchema = dbConnectResultSchema;

// ── batch exec (profile-selected, operator-confirmed) ────────────────────────

export const batchPlanRequestSchema = z.object({
  command: z.string().min(1),
  timeoutMs: z.number().int().min(1000).max(120000).optional()
});

export const batchTaskSchema = z.object({
  batchId: z.string(),
  command: z.string(),
  timeoutMs: z.number(),
  dangerous: z.boolean(),
  reason: z.string().nullable(),
  createdAt: z.string()
});

export const batchPlanResultSchema = resultSchema(z.object({ task: batchTaskSchema }));

export const batchTaskListRequestSchema = z.object({});
export const batchTaskListResultSchema = resultSchema(z.object({ tasks: z.array(batchTaskSchema) }));

export const batchRunRequestSchema = z.object({
  batchId: z.string(),
  profileIds: z.array(z.string()).min(1)
});

export const batchRunResultSchema = resultSchema(
  z.object({
    results: z.array(
      z.object({
        profileId: z.string(),
        name: z.string(),
        host: z.string(),
        ok: z.boolean(),
        exitCode: z.union([z.number(), z.null()]),
        stdout: z.string(),
        stderr: z.string(),
        error: z.string().nullable()
      })
    )
  })
);

export const batchCancelRequestSchema = z.object({ batchId: z.string() });
export const batchCancelResultSchema = resultSchema(z.object({ cancelled: z.boolean() }));

export const dbCancelRequestSchema = z.object({
  dbConnectionId: z.string().min(1), requestId: z.string().min(1).max(100), conversationId: z.string().optional()
});
export const dbCancelResultSchema = resultSchema(z.object({ cancelled: z.boolean() }));
export const dbTestRequestSchema = dbProfileSaveRequestSchema.extend({ conversationId: z.string().optional() });
export const dbTestResultSchema = resultSchema(z.object({ probe: z.string(), tunnel: z.boolean() }));
export const dbBindRequestSchema = z.object({
  conversationId: z.string().min(1), dbConnectionId: z.string().min(1).nullable()
});
export const dbBindResultSchema = resultSchema(z.object({ boundId: z.string().nullable() }));
export const dbSetModeRequestSchema = z.object({
  duration: z.enum(["once", "5", "30", "session"]).optional(),
  dbConnectionId: z.string().min(1), readOnly: z.boolean(), conversationId: z.string().optional()
});
export const dbSetModeResultSchema = resultSchema(z.object({ readOnly: z.boolean() }));
export const dbAuditEntrySchema = z.object({
  eventId: z.string().optional(),
  transaction: z.string().optional(), environment: dbEnvironmentSchema.optional(),
  at: z.number(), duration: z.number(), source: z.string(), conversation: z.string(),
  target: z.string(), connection: z.string(), action: z.string(), sql: z.string(),
  status: z.string(), rows: z.number().nullable(), error: z.string()
});
export const dbAuditRequestSchema = z.object({ days: z.number().int().min(1).max(365).optional() });
export const dbAuditResultSchema = resultSchema(z.object({
  days: z.number(), entries: z.array(dbAuditEntrySchema)
}));
