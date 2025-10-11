export type BugHunterRunId = string;
export type BugHunterTaskId = string;

export type BugHunterTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'canceled';

export type TaskProgressPhase =
  | 'scanning'
  | 'reading'
  | 'analyzing'
  | 'summarizing';

export interface BugHunterInstruction {
  instruction: string;
  options?: {
    maxAgents?: number;
    globalTimeoutMs?: number;
    plannerModel?: string | null;
    plannerEffort?: 'low'|'medium'|'high'|'minimal' | null;
    reviewModel?: string | null;
    reviewEffort?: 'low'|'medium'|'high'|'minimal' | null;
    triageModel?: string | null;
    triageEffort?: 'low'|'medium'|'high'|'minimal' | null;
  };
}

export interface BugHunterTaskTarget {
  path: string;
}

export interface BugHunterTask {
  id: BugHunterTaskId;
  title: string;
  targets: BugHunterTaskTarget[];
  status: BugHunterTaskStatus;
  reason?: string;
  priority?: 'high' | 'medium' | 'low';
}

export interface BugHunterIssue {
  id: string;
  taskId: BugHunterTaskId;
  file: string;
  lineStart: number;
  lineEnd?: number;
  severity: 'low' | 'medium' | 'high' | 'critical';
  title: string;
  detail: string;
  fingerprint: string;
  createdAt: number;
}

export interface BugHunterFinding {
  // Runner-local id for handshake
  localFindingId: string;
  taskId: BugHunterTaskId;
  file: string; // worktree-relative or absolute; coordinator normalizes
  lineStart: number;
  lineEnd?: number;
  ruleId: string;
  categories: string[];
  severityHint: 'low' | 'medium' | 'high' | 'critical';
  title: string;
  summary: string;
  why: string;
  snippetHash: string; // normalized code slice hash for stability
  createdAt: number;
}

export interface FindingRegisteredAck {
  localFindingId: string;
  canonicalFindingId: string;
  fingerprint: string;
  triageAllowed: boolean;
  reason?: 'duplicate' | 'pending-semantic' | 'new';
}

export interface TaskProgressPayload {
  phase: TaskProgressPhase;
  file?: string;
  progress?: number; // 0..1
  note?: string;
}

export interface TaskLogLine {
  taskId: BugHunterTaskId;
  line: string;
  ts?: number;
}

export interface TaskStatusNote {
  taskId: BugHunterTaskId;
  text: string;
}

export type TaskArtifactKind = 'transcript' | 'result' | 'raw';
export interface TaskArtifact {
  taskId: BugHunterTaskId;
  kind: TaskArtifactKind;
  content: unknown; // string for transcript, object for result
  findingId?: string; // optional: when result relates to a specific finding
}

export type PoolMode = 'in-process' | 'forked';

export interface BugHunterCapabilities {
  mode: PoolMode;
  maxConcurrent: number;
  minParallel: number;
  forcedByConfig?: boolean;
}

// Mirror of Codex /review output schema
export interface ReviewLineRange {
  start: number;
  end: number;
}

export interface ReviewCodeLocation {
  absolute_file_path: string;
  line_range: ReviewLineRange;
}

export interface ReviewFinding {
  title: string;
  body: string;
  confidence_score: number;
  priority: number;
  code_location: ReviewCodeLocation;
}

export interface ReviewOutputEvent {
  findings: ReviewFinding[];
  overall_correctness: string;
  overall_explanation: string;
  overall_confidence_score: number;
}
