export type WorkerRole =
  | 'analyst_a'
  | 'analyst_b'
  | 'consensus_builder'
  | 'implementer'
  | 'tester'
  | 'reviewer'
  | 'splitter';

export type AgentGraphNodeState = 'idle' | 'pending' | 'active' | 'done' | 'error';

export type TaskKind = 'analysis' | 'analysis_review' | 'consensus' | 'impl' | 'test' | 'review';

export type WorkerOutcomeStatus = 'ok' | 'changes_requested' | 'blocked';

export interface TaskPeerReviewMetadata {
  targetTaskId: string;
  targetRole: WorkerRole;
  reviewerRole: WorkerRole;
}

export interface WorkerOutcomeDocument {
  status: WorkerOutcomeStatus;
  summary: string;
  details?: string;
  documentPath?: string;
}

export type CollaborationEntryKind =
  | 'analysis_draft'
  | 'analysis_refinement'
  | 'consensus_update'
  | 'implementation_update'
  | 'tester_feedback'
  | 'review_feedback'
  | 'system';

export interface RefinementLink {
  sourceEntryId: string;
  relationship: 'refines' | 'supersedes' | 'annotates';
}

export interface DiffArtifact {
  id: string;
  createdAt: string;
  summary: string;
  diffText: string;
  beforePath?: string;
  afterPath?: string;
}

export interface CollaborationEntry {
  id: string;
  runId: string;
  taskId: string;
  taskTitle: string;
  author: string;
  role: WorkerRole;
  createdAt: string;
  kind: CollaborationEntryKind;
  summary: string;
  detailsPath?: string;
  diffArtifactId?: string;
  refinementOf?: RefinementLink;
  metadata?: Record<string, unknown>;
}

export interface AnalystAcknowledgementState {
  pendingEntryIds: string[];
  acknowledgedEntryIds: string[];
  lastAcknowledgedAt?: string;
}

export type CollaborationAcknowledgements = Partial<Record<WorkerRole, AnalystAcknowledgementState>>;

export type ConsensusState = 'pending' | 'in_discussion' | 'achieved';

export interface ConsensusSignal {
  status: ConsensusState;
  updatedAt: string;
  unresolved: string[];
  summary?: string;
}

export interface CollaborationSnapshot {
  timeline: CollaborationEntry[];
  diffs: Record<string, DiffArtifact>;
  acknowledgements: CollaborationAcknowledgements;
  consensus: ConsensusSignal;
  lastUpdatedAt: string;
}

export interface CollaborationRefinementInput {
  baseEntryId: string;
  author: string;
  role: WorkerRole;
  summary: string;
  details?: string;
  relationship?: RefinementLink['relationship'];
}

export interface CollaborationAcknowledgementInput {
  role: WorkerRole;
  entryIds: string[];
}

export interface OrchestratorTaskUpdateInput {
  taskId: string;
  prompt?: string;
  title?: string;
}

export type TaskStatus =
  | 'ready'
  | 'in_progress'
  | 'awaiting_review'
  | 'changes_requested'
  | 'approved'
  | 'blocked'
  | 'done'
  | 'error';

export interface TaskRecord {
  id: string;
  epicId: string;
  kind: TaskKind;
  role: WorkerRole;
  title: string;
  prompt: string;
  status: TaskStatus;
  cwd: string;
  dependsOn: string[];
  approvalsRequired: number;
  approvals: string[];
  artifacts: string[];
  conversationPath?: string;
  peerReview?: TaskPeerReviewMetadata;
  summary?: string;
  workerOutcome?: WorkerOutcomeDocument;
  assignee?: string;
  lastClaimedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export type WorkerState = 'idle' | 'claiming' | 'working' | 'waiting' | 'stopped' | 'error';

export interface WorkerStatus {
  id: string;
  role: WorkerRole;
  state: WorkerState;
  taskId?: string;
  description?: string;
  lastHeartbeatAt?: string;
  startedAt?: string;
  updatedAt: string;
  pid?: number;
  logTail?: string;
  model?: string;
  reasoningDepth?: string;
}

export type OrchestratorRunStatus =
  | 'idle'
  | 'bootstrapping'
  | 'running'
  | 'awaiting_follow_up'
  | 'completed'
  | 'error';

export type OrchestratorRunMode = 'implement_feature' | 'bug_hunt';

export interface OrchestratorRunSummary {
  worktreeId: string;
  runId: string;
  epicId: string | null;
  status: OrchestratorRunStatus;
  description: string;
  guidance?: string;
  mode: OrchestratorRunMode;
  bugHunterCount?: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  error?: string;
}

export interface OrchestratorSnapshot {
  run: OrchestratorRunSummary;
  tasks: TaskRecord[];
  workers: WorkerStatus[];
  lastEventAt?: string;
  metadata?: {
    implementerLockHeldBy: string | null;
    workerCounts: Partial<Record<WorkerRole, number>>;
    modelPriority: Partial<Record<WorkerRole, string[]>>;
    agentStates?: Partial<Record<WorkerRole, AgentGraphNodeState>>;
    mode?: OrchestratorRunMode;
    bugHunterCount?: number;
  };
  collaboration?: CollaborationSnapshot;
}

export interface OrchestratorBriefingInput {
  description: string;
  guidance?: string;
  autoStartWorkers?: boolean;
  mode?: OrchestratorRunMode;
  bugHunterCount?: number;
  initialWorkerCounts?: Partial<Record<WorkerRole, number>>;
}

export interface OrchestratorFollowUpInput {
  description: string;
  guidance?: string;
}

export interface OrchestratorCommentInput {
  taskId: string;
  author: string;
  message: string;
}

export interface ConversationEntry {
  id: string;
  taskId: string;
  author: string;
  message: string;
  createdAt: string;
}

export type OrchestratorEvent =
  | {
      kind: 'snapshot';
      worktreeId: string;
      snapshot: OrchestratorSnapshot | null;
    }
  | {
      kind: 'run-status';
      worktreeId: string;
      run: OrchestratorRunSummary;
    }
  | {
      kind: 'tasks-updated';
      worktreeId: string;
      tasks: TaskRecord[];
    }
  | {
      kind: 'tasks-removed';
      worktreeId: string;
      taskIds: string[];
    }
  | {
      kind: 'workers-updated';
      worktreeId: string;
      workers: WorkerStatus[];
    }
  | {
      kind: 'worker-log';
      worktreeId: string;
      workerId: string;
      role: WorkerRole;
      chunk: string;
      source: 'stdout' | 'stderr';
      timestamp: string;
    }
  | {
      kind: 'conversation-appended';
      worktreeId: string;
      entry: ConversationEntry;
    }
  | {
      kind: 'collaboration-updated';
      worktreeId: string;
      collaboration: CollaborationSnapshot;
    }
  | {
      kind: 'error';
      worktreeId: string;
      message: string;
      occurredAt: string;
    };
