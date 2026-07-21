export { AgentRuntime, contextWindowTokens, compactMessagesForTest } from "./runtime.js";
export type { Tool, ExecutionContext, AgentOptions } from "./runtime.js";
export { createBuiltinTools } from "./tools.js";
export type { BuiltinToolsOptions } from "./tools.js";
export {
  looksTaskComplete,
  shouldAutoContinue,
  CONTINUE_USER_PROMPT,
  looksLongRunLoopComplete,
  hasRecentVerificationEvidence,
  hasDeliverableEvidence,
  isEvidenceBasedComplete,
  hasAnyToolActivity,
  looksConversationComplete,
  shouldStopStaleContinue,
  shouldAbortContinueSpin,
  countToolResults,
  hasPaperArtifactEvidence,
} from "./completion.js";
export {
  parseDoneWhen,
  expandDoneWhenAliases,
  resolveDoneWhen,
  evaluateDoneWhen,
  buildDoneWhenSystemSuffix,
  buildDoneWhenContinuePrompt,
  execDoneWhenCommand,
  inferDoneWhenAuto,
  resolveDoneWhenForRun,
} from "./doneWhen.js";
export {
  createRouterDoneWhenJudge,
  summarizeStepsForJudge,
} from "./doneWhenJudge.js";
export type { DoneWhenJudge, DoneWhenJudgeInput, DoneWhenJudgeResult } from "./doneWhenJudge.js";
export type {
  DoneWhenSpec,
  DoneWhenClause,
  DoneWhenResult,
  DoneWhenCheck,
  DoneWhenMode,
} from "./doneWhen.js";
export {
  AGENT_PROFILES,
  DEFAULT_AGENT_PROFILE,
  resolveAgentProfile,
  mergeSystemPrompt,
} from "./agentProfile.js";
export type { AgentProfile, AgentProfileName } from "./agentProfile.js";
export {
  normalizeWorkspaceRelativePath,
  resolveWorkspacePath,
} from "./workspacePath.js";
export { blockedShellCommandMessage, assessShellCommand } from "./shellSafety.js";
export {
  assessSandboxedShellCommand,
  sandboxedShellCommandMessage,
  resolveTerminalSandboxMode,
  assertSandboxCwd,
  buildSandboxEnv,
  dockerSandboxAvailable,
  buildDockerRunArgs,
  execInDockerSandbox,
} from "./terminalSandbox.js";
export type { TerminalSandboxMode } from "./terminalSandbox.js";
export {
  resolveModelStrategy,
  isMultiModelStrategy,
  effectiveAutoRoute,
  singleModelLongRunOverrides,
} from "./modelStrategy.js";
export type { ModelStrategy } from "./modelStrategy.js";
export { unifiedDiff } from "./diff.js";
export { computeFileEdit } from "./fileEdit.js";
export { runLongRun, DEFAULT_LONG_RUN, mergeLongRunPartial } from "./longRunOrchestrator.js";
export {
  summarizeLoopSteps,
  buildContinuePrompt as buildLongRunContinuePrompt,
  appendProgressLog,
  formatProgressLog,
  appendLoopHistory,
  appendVerifyFailureLog,
  appendVerifyFailureHistory,
  persistProgressArtifact,
  LONG_RUN_PROGRESS_FILE,
} from "./longRunProgress.js";
export type { LongRunConfig, LongRunProgress, LongRunResult, LongRunVerifyOptions } from "./longRunOrchestrator.js";
export {
  buildCheckpointFeedbackPrompt,
} from "./checkpoint.js";
export type {
  CheckpointAction,
  CheckpointResult,
  CheckpointKind,
  CheckpointEvent,
  CheckpointHandler,
  LongRunCheckpointOptions,
} from "./checkpoint.js";
export { runConsensusPlan } from "./consensusOrchestrator.js";
export type { CompareModelResult, ConsensusPlan, ConsensusOptions } from "./consensusOrchestrator.js";
export {
  TASK_PLAYBOOKS,
  enrichTaskWithPlaybook,
  getTaskPlaybook,
  mergeLongRunConfig,
} from "./taskPlaybook.js";
export type { TaskPlaybook, TaskRunMode, TaskScale } from "./taskPlaybook.js";
export {
  detectVerifyGates,
  runVerifyGate,
  buildVerifyFixPrompt,
} from "./verifyGate.js";
export {
  resolveStageRoute,
  shouldSkipSynthesis,
  pickConsensusContent,
  buildModelChain,
  contentFingerprint,
} from "./stageRouter.js";
export type { PipelineStage, StageRouterConfig, StageRoute } from "./stageRouter.js";
export {
  inferTaskScale,
  resolveEffectiveRunBudget,
  PLAYBOOK_TOKEN_BUDGETS,
} from "./taskIntent.js";
export type { TaskIntent } from "./taskIntent.js";
export {
  createSubagentTool,
  runIsolatedSubagent,
  runParallelIsolatedSubagents,
  buildSubagentIntegrationSummary,
  buildSubagentBatchStats,
  formatSubagentBatchStats,
  collectSubagentChangedPaths,
  primaryModelFromSteps,
  subagentsEnabledForProfile,
} from "./subagent.js";
export type { SubagentToolOptions, SubagentRunResult, SubagentBatchStats } from "./subagent.js";
export { resolveSubagentModel, subagentModelFromEnv, resolveSubagentBudgets, subagentBudgetsFromEnv, createSubagentBudgetAbort } from "./subagentConfig.js";
export type { SubagentBudgetConfig } from "./subagentConfig.js";
export { suggestSubagentSplit, buildParallelDelegationPrompt, oneShotSystemSuffix, buildSubagentIntegrationPrompt } from "./subagentHint.js";
export { oneShotAutopilotFromEnv, resolveOneShotAutopilot } from "./oneShotAutopilot.js";
export {
  discoverWorkspacePackages,
  suggestSubagentTasksFromPackages,
  rankPackagesForTask,
} from "./subagentSplitTemplate.js";
export type { SubagentSplitSuggestion } from "./subagentHint.js";
export type {
  VerifyCommand,
  VerifyGateResult,
  VerifyStepResult,
  CommandExecutor,
} from "./verifyGate.js";
