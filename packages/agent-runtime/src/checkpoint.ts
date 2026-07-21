export type CheckpointAction = "approve" | "reject" | "continue_with_feedback" | "rollback";

export interface CheckpointResult {
  action: CheckpointAction;
  feedback?: string;
}

export type CheckpointKind = "verify_fail" | "milestone" | "exhausted_retries";

export interface CheckpointEvent {
  kind: CheckpointKind;
  loop?: number;
  summary: string;
  verifyLog?: string;
  failedGate?: string;
}

export type CheckpointHandler = (event: CheckpointEvent) => Promise<CheckpointResult>;

export interface LongRunCheckpointOptions {
  handler: CheckpointHandler;
  /** Project scale: verify pass pauses as milestone instead of finishing. */
  milestoneMode?: boolean;
  pauseOnVerifyFail?: boolean;
}

export function buildCheckpointFeedbackPrompt(
  task: string,
  feedback: string,
  context: string
): string {
  return `${task}

--- User checkpoint feedback ---
${feedback.trim()}

--- Context ---
${context.slice(0, 4000)}

Continue per feedback; do not ask the user.`;
}
