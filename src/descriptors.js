/**
 * Invocation descriptors for the `sshOps` Remote — one source of truth
 * consumed by both the host TYPERT manifest (typert.js) and the client
 * contribution (remote.js), mirroring the shape the repo's typert generator
 * emits.
 */
import * as S from "./schemas.js";

const PACKAGE = "dsh-ssh-ops";
const NS = "sshOps";

function def(method, requestSchema, requestType, resultSchema, resultType, options = {}) {
  return {
    id: `${PACKAGE}#${NS}/${method}`,
    service: NS,
    namespace: NS,
    method,
    // Stream methods ride the Gateway-owned WebSocket mux and deliver every
    // yielded item through the same strict result codec as unary results.
    ...(options.stream ? { mode: "stream", cancellation: { parameter: "signal" } } : {}),
    invocation: { kind: "direct" },
    parameters: [
      {
        name: "request",
        wire: "request",
        source: "json",
        // 0.1.6-alpha.2 requires create(); alpha.1 client face reads .schema — ship both.
        codec: { mode: "strict", typeSymbol: `${PACKAGE}/types#${requestType}`, schema: requestSchema, create: () => requestSchema }
      }
    ],
    result: {
      mode: "strict",
      typeSymbol: `${PACKAGE}/types#${resultType}`,
      schema: resultSchema,
      create: () => resultSchema
    },
    sourceLocation: { file: "src/index.js", line: 1, column: 1 }
  };
}

export const DESCRIPTORS = [
  def("list", S.listRequestSchema, "SshListRequest", S.listResultSchema, "SshListResult"),
  def("connect", S.connectRequestSchema, "SshConnectRequest", S.connectResultSchema, "SshConnectResult"),
  def("credentialList", S.credentialListRequestSchema, "SshCredentialListRequest", S.credentialListResultSchema, "SshCredentialListResult"),
  def("credentialSave", S.credentialSaveRequestSchema, "SshCredentialSaveRequest", S.credentialSaveResultSchema, "SshCredentialSaveResult"),
  def("credentialDelete", S.credentialDeleteRequestSchema, "SshCredentialDeleteRequest", S.credentialDeleteResultSchema, "SshCredentialDeleteResult"),
  def("profileList", S.profileListRequestSchema, "SshProfileListRequest", S.profileListResultSchema, "SshProfileListResult"),
  def("resourceBackupExport", S.resourceBackupExportRequestSchema, "ResourceBackupExportRequest", S.resourceBackupExportResultSchema, "ResourceBackupExportResult"),
  def("openSshImport", S.openSshImportRequestSchema, "OpenSshImportRequest", S.openSshImportResultSchema, "OpenSshImportResult"),
  def("resourceBackupPreview", S.resourceBackupImportRequestSchema, "ResourceBackupImportRequest", S.resourceBackupImportResultSchema, "ResourceBackupImportResult"),
  def("resourceBackupImport", S.resourceBackupImportRequestSchema, "ResourceBackupImportRequest", S.resourceBackupImportResultSchema, "ResourceBackupImportResult"),
  def("profileMentionList", S.profileListRequestSchema, "SshProfileListRequest", S.profileMentionListResultSchema, "SshProfileMentionListResult"),
  def("profileConnectionStatus", S.profileListRequestSchema, "SshProfileListRequest", S.profileConnectionStatusResultSchema, "ProfileConnectionStatusResult"),
  def("profileSave", S.profileSaveRequestSchema, "SshProfileSaveRequest", S.profileSaveResultSchema, "SshProfileSaveResult"),
  def("profileDelete", S.profileDeleteRequestSchema, "SshProfileDeleteRequest", S.profileDeleteResultSchema, "SshProfileDeleteResult"),
  // Remote workspaces (issue #38): panel-only RPCs. Binding never changes
  // DSH's own workspace model, so there are deliberately no agent tools here.
  def("remoteWorkspaceList", S.remoteWorkspaceListRequestSchema, "SshRemoteWorkspaceListRequest", S.remoteWorkspaceListResultSchema, "SshRemoteWorkspaceListResult"),
  def("remoteWorkspaceSave", S.remoteWorkspaceSaveRequestSchema, "SshRemoteWorkspaceSaveRequest", S.remoteWorkspaceSaveResultSchema, "SshRemoteWorkspaceSaveResult"),
  def("remoteWorkspaceDelete", S.remoteWorkspaceDeleteRequestSchema, "SshRemoteWorkspaceDeleteRequest", S.remoteWorkspaceDeleteResultSchema, "SshRemoteWorkspaceDeleteResult"),
  def("profileDisconnect", S.profileDisconnectRequestSchema, "SshProfileDisconnectRequest", S.profileDisconnectResultSchema, "SshProfileDisconnectResult"),
  def("profileDiagnose", S.profileDiagnoseRequestSchema, "SshProfileDiagnoseRequest", S.profileDiagnoseResultSchema, "SshProfileDiagnoseResult"),
  def("profileConnect", S.profileConnectRequestSchema, "SshProfileConnectRequest", S.profileConnectResultSchema, "SshProfileConnectResult"),
  def("cancelProfileConnect", S.cancelProfileConnectRequestSchema, "SshCancelProfileConnectRequest", S.cancelProfileConnectResultSchema, "SshCancelProfileConnectResult"),
  def("groupList", S.groupListRequestSchema, "SshGroupListRequest", S.groupListResultSchema, "SshGroupListResult"),
  def("groupSave", S.groupSaveRequestSchema, "SshGroupSaveRequest", S.groupSaveResultSchema, "SshGroupSaveResult"),
  def("groupDelete", S.groupDeleteRequestSchema, "SshGroupDeleteRequest", S.groupDeleteResultSchema, "SshGroupDeleteResult"),
  def("selectConnection", S.selectConnectionRequestSchema, "SshSelectConnectionRequest", S.selectConnectionResultSchema, "SshSelectConnectionResult"),
  def("agentSettingsGet", S.agentSettingsGetRequestSchema, "SshAgentSettingsGetRequest", S.agentSettingsResultSchema, "SshAgentSettingsResult"),
  def("agentSettingsSave", S.agentSettingsSaveRequestSchema, "SshAgentSettingsSaveRequest", S.agentSettingsResultSchema, "SshAgentSettingsResult"),
  // Execution policy: panel-only RPCs for the operator's tier pill. These are
  // deliberately NOT agent tools — an agent that could call execPolicySet
  // could lift its own gate right after a rejection.
  def("execPolicyGet", S.execPolicyGetRequestSchema, "ExecPolicyGetRequest", S.execPolicyGetResultSchema, "ExecPolicyGetResult"),
  def("execPolicySet", S.execPolicySetRequestSchema, "ExecPolicySetRequest", S.execPolicySetResultSchema, "ExecPolicySetResult"),
  def("languageGet", S.languageGetRequestSchema, "SshLanguageGetRequest", S.languageResultSchema, "SshLanguageResult"),
  def("languageSave", S.languageSaveRequestSchema, "SshLanguageSaveRequest", S.languageResultSchema, "SshLanguageResult"),
  def("openSession", S.openSessionRequestSchema, "SshOpenSessionRequest", S.openSessionResultSchema, "SshOpenSessionResult"),
  def("listTerminalContexts", S.terminalContextListRequestSchema, "SshTerminalContextListRequest", S.terminalContextListResultSchema, "SshTerminalContextListResult"),
  def("readTerminalContext", S.terminalContextReadRequestSchema, "SshTerminalContextReadRequest", S.terminalContextReadResultSchema, "SshTerminalContextReadResult"),
  def("changeDirectory", S.changeDirectoryRequestSchema, "SshChangeDirectoryRequest", S.writeResultSchema, "SshWriteResult"),
  def("enableShellIntegration", S.enableShellIntegrationRequestSchema, "EnableShellIntegrationRequest", S.enableShellIntegrationResultSchema, "EnableShellIntegrationResult"),
  def("write", S.writeRequestSchema, "SshWriteRequest", S.writeResultSchema, "SshWriteResult"),
  def("read", S.readRequestSchema, "SshReadRequest", S.readResultSchema, "SshReadResult"),
  def("terminalStream", S.terminalStreamRequestSchema, "SshTerminalStreamRequest", S.readResultSchema, "SshReadResult", { stream: true }),
  def("resize", S.resizeRequestSchema, "SshResizeRequest", S.resizeResultSchema, "SshResizeResult"),
  def("closeSession", S.closeSessionRequestSchema, "SshCloseSessionRequest", S.closeSessionResultSchema, "SshCloseSessionResult"),
  def("disconnect", S.disconnectRequestSchema, "SshDisconnectRequest", S.disconnectResultSchema, "SshDisconnectResult"),
  def("sftpList", S.sftpListRequestSchema, "SftpListRequest", S.sftpListResultSchema, "SftpListResult"),
  def("sftpStat", S.sftpStatRequestSchema, "SftpStatRequest", S.sftpStatResultSchema, "SftpStatResult"),
  def("sftpReadFile", S.sftpReadRequestSchema, "SftpReadRequest", S.sftpReadResultSchema, "SftpReadResult"),
  def("sftpWriteFile", S.sftpWriteRequestSchema, "SftpWriteRequest", S.sftpWriteResultSchema, "SftpWriteResult"),
  def("sftpEditorSave", S.sftpEditorSaveRequestSchema, "SftpEditorSaveRequest", S.sftpEditorSaveResultSchema, "SftpEditorSaveResult"),
  def("scpReadFile", S.scpReadRequestSchema, "ScpReadRequest", S.scpReadResultSchema, "ScpReadResult"),
  def("scpWriteFile", S.scpWriteRequestSchema, "ScpWriteRequest", S.scpWriteResultSchema, "ScpWriteResult"),
  def("sftpMkdir", S.sftpMkdirRequestSchema, "SftpMkdirRequest", S.sftpMkdirResultSchema, "SftpMkdirResult"),
  def("sftpDelete", S.sftpDeleteRequestSchema, "SftpDeleteRequest", S.sftpDeleteResultSchema, "SftpDeleteResult"),
  def("sftpRename", S.sftpRenameRequestSchema, "SftpRenameRequest", S.sftpRenameResultSchema, "SftpRenameResult"),
  def("sftpTransferResume", S.sftpTransferResumeRequestSchema, "SftpTransferResumeRequest", S.sftpTransferResumeResultSchema, "SftpTransferResumeResult"),
  def("sftpTransferList", S.sftpTransferListRequestSchema, "SftpTransferListRequest", S.sftpTransferListResultSchema, "SftpTransferListResult"),
  def("sftpTransferDiscard", S.sftpTransferCancelRequestSchema, "SftpTransferCancelRequest", S.sftpTransferDiscardResultSchema, "SftpTransferDiscardResult"),
  def("sftpTransferCancel", S.sftpTransferCancelRequestSchema, "SftpTransferCancelRequest", S.sftpTransferCancelResultSchema, "SftpTransferCancelResult"),
  def("sftpUploadDir", S.sftpUploadDirRequestSchema, "SftpUploadDirRequest", S.sftpTransferDirResultSchema, "SftpTransferDirResult"),
  def("sftpDownloadDir", S.sftpDownloadDirRequestSchema, "SftpDownloadDirRequest", S.sftpTransferDirResultSchema, "SftpTransferDirResult"),
  def("tunnelStartLocal", S.tunnelStartLocalRequestSchema, "TunnelStartLocalRequest", S.tunnelStartLocalResultSchema, "TunnelStartLocalResult"),
  def("tunnelStartRemote", S.tunnelStartRemoteRequestSchema, "TunnelStartRemoteRequest", S.tunnelStartRemoteResultSchema, "TunnelStartRemoteResult"),
  def("tunnelStartDynamic", S.tunnelStartDynamicRequestSchema, "TunnelStartDynamicRequest", S.tunnelStartDynamicResultSchema, "TunnelStartDynamicResult"),
  def("tunnelStop", S.tunnelStopRequestSchema, "TunnelStopRequest", S.tunnelStopResultSchema, "TunnelStopResult"),
  def("tunnelList", S.tunnelListRequestSchema, "TunnelListRequest", S.tunnelListResultSchema, "TunnelListResult"),
  def("sessionLogList", S.sessionLogListRequestSchema, "SessionLogListRequest", S.sessionLogListResultSchema, "SessionLogListResult"),
  def("sessionLogRead", S.sessionLogReadRequestSchema, "SessionLogReadRequest", S.sessionLogReadResultSchema, "SessionLogReadResult"),
  def("sessionLogSearch", S.sessionLogSearchRequestSchema, "SessionLogSearchRequest", S.sessionLogSearchResultSchema, "SessionLogSearchResult"),
  def("sessionLogDelete", S.sessionLogDeleteRequestSchema, "SessionLogDeleteRequest", S.sessionLogDeleteResultSchema, "SessionLogDeleteResult"),
  def("dbConnect", S.dbConnectRequestSchema, "DbConnectRequest", S.dbConnectResultSchema, "DbConnectResult"),
  def("dbBind", S.dbBindRequestSchema, "DbBindRequest", S.dbBindResultSchema, "DbBindResult"),
  def("dbCancel", S.dbCancelRequestSchema, "DbCancelRequest", S.dbCancelResultSchema, "DbCancelResult"),
  def("dbTest", S.dbTestRequestSchema, "DbTestRequest", S.dbTestResultSchema, "DbTestResult"),
  def("dbSetMode", S.dbSetModeRequestSchema, "DbSetModeRequest", S.dbSetModeResultSchema, "DbSetModeResult"),
  def("dbAudit", S.dbAuditRequestSchema, "DbAuditRequest", S.dbAuditResultSchema, "DbAuditResult"),
  def("dbListConnections", S.dbListConnectionsRequestSchema, "DbListConnectionsRequest", S.dbListConnectionsResultSchema, "DbListConnectionsResult"),
  def("dbQuery", S.dbQueryRequestSchema, "DbQueryRequest", S.dbQueryResultSchema, "DbQueryResult"),
  def("dbExecute", S.dbExecuteRequestSchema, "DbExecuteRequest", S.dbExecuteResultSchema, "DbExecuteResult"),
  def("dbExport", S.dbExportRequestSchema, "DbExportRequest", S.dbExportResultSchema, "DbExportResult"),
  def("dbListTables", S.dbListTablesRequestSchema, "DbListTablesRequest", S.dbListTablesResultSchema, "DbListTablesResult"),
  def("dbDescribeTable", S.dbDescribeTableRequestSchema, "DbDescribeTableRequest", S.dbDescribeTableResultSchema, "DbDescribeTableResult"),
  def("dbPreview", S.dbPreviewRequestSchema, "DbPreviewRequest", S.dbPreviewResultSchema, "DbPreviewResult"),
  def("dbExplain", S.dbExplainRequestSchema, "DbExplainRequest", S.dbExplainResultSchema, "DbExplainResult"),
  def("dbTxBegin", S.dbTxBeginRequestSchema, "DbTxBeginRequest", S.dbTxBeginResultSchema, "DbTxBeginResult"),
  def("dbTxExecute", S.dbTxExecuteRequestSchema, "DbTxExecuteRequest", S.dbTxExecuteResultSchema, "DbTxExecuteResult"),
  def("dbTxCommit", S.dbTxCommitRequestSchema, "DbTxCommitRequest", S.dbTxCommitResultSchema, "DbTxCommitResult"),
  def("dbTxRollback", S.dbTxRollbackRequestSchema, "DbTxRollbackRequest", S.dbTxRollbackResultSchema, "DbTxRollbackResult"),
  def("dbRun", S.dbRunRequestSchema, "DbRunRequest", S.dbRunResultSchema, "DbRunResult"),
  def("dbDisconnect", S.dbDisconnectRequestSchema, "DbDisconnectRequest", S.dbDisconnectResultSchema, "DbDisconnectResult"),
  def("dbProfileList", S.dbProfileListRequestSchema, "DbProfileListRequest", S.dbProfileListResultSchema, "DbProfileListResult"),
  def("dbProfileSave", S.dbProfileSaveRequestSchema, "DbProfileSaveRequest", S.dbProfileSaveResultSchema, "DbProfileSaveResult"),
  def("dbProfileDelete", S.dbProfileDeleteRequestSchema, "DbProfileDeleteRequest", S.dbProfileDeleteResultSchema, "DbProfileDeleteResult"),
  def("dbProfileConnect", S.dbProfileConnectRequestSchema, "DbProfileConnectRequest", S.dbProfileConnectResultSchema, "DbProfileConnectResult"),
  def("listKnownHosts", S.listKnownHostsRequestSchema, "ListKnownHostsRequest", S.listKnownHostsResultSchema, "ListKnownHostsResult"),
  def("forgetHostKey", S.forgetHostKeyRequestSchema, "ForgetHostKeyRequest", S.forgetHostKeyResultSchema, "ForgetHostKeyResult"),
  def("batchPlan", S.batchPlanRequestSchema, "BatchPlanRequest", S.batchPlanResultSchema, "BatchPlanResult"),
  def("batchTaskList", S.batchTaskListRequestSchema, "BatchTaskListRequest", S.batchTaskListResultSchema, "BatchTaskListResult"),
  def("batchRun", S.batchRunRequestSchema, "BatchRunRequest", S.batchRunResultSchema, "BatchRunResult"),
  def("batchCancel", S.batchCancelRequestSchema, "BatchCancelRequest", S.batchCancelResultSchema, "BatchCancelResult"),
];
