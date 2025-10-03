import type {
  CollaborationAcknowledgementInput,
  CollaborationAcknowledgements,
  CollaborationEntry,
  CollaborationRefinementInput,
  CollaborationSnapshot,
  OrchestratorBriefingInput,
  OrchestratorCommentInput,
  OrchestratorEvent,
  OrchestratorFollowUpInput,
  OrchestratorRunSummary,
  OrchestratorSnapshot,
  OrchestratorTaskUpdateInput,
  WorkerRole
} from './orchestrator';
import type { WorkerSpawnConfig } from './orchestrator-config';

export interface WorkerContextPayload {
  worktreePath: string;
  runId: string;
  runRoot: string;
  tasksRoot: string;
  conversationRoot: string;
}

export type OrchestratorWorkerRequest =
  | {
      id: string;
      type: 'get-snapshot';
      worktreeId: string;
    }
  | {
      id: string;
      type: 'start-run';
      worktreeId: string;
      worktreePath: string;
      input: OrchestratorBriefingInput;
    }
  | {
      id: string;
      type: 'get-collaboration';
      worktreeId: string;
    }
  | {
      id: string;
      type: 'follow-up';
      worktreeId: string;
      input: OrchestratorFollowUpInput;
    }
  | {
      id: string;
      type: 'submit-refinement';
      worktreeId: string;
      input: CollaborationRefinementInput;
    }
  | {
      id: string;
      type: 'acknowledge-collaboration';
      worktreeId: string;
      input: CollaborationAcknowledgementInput;
    }
  | {
      id: string;
      type: 'approve-task';
      worktreeId: string;
      taskId: string;
      approver: string;
    }
  | {
      id: string;
      type: 'comment-task';
      worktreeId: string;
      input: OrchestratorCommentInput;
    }
  | {
      id: string;
      type: 'update-task';
      worktreeId: string;
      input: OrchestratorTaskUpdateInput;
    }
  | {
      id: string;
      type: 'worktree-removed';
      worktreeId: string;
    }
  | {
      id: string;
      type: 'start-workers';
      worktreeId: string;
      configs: WorkerSpawnConfig[];
      context: WorkerContextPayload;
    }
  | {
      id: string;
      type: 'stop-workers';
      worktreeId: string;
      roles: WorkerRole[];
    }
  | {
      id: string;
      type: 'stop-run';
      worktreeId: string;
    }
  | {
      id: string;
      type: 'dispose';
    };

export type OrchestratorWorkerResponse =
  | {
      id: string;
      ok: true;
      result?:
        | OrchestratorRunSummary
        | OrchestratorSnapshot
        | CollaborationSnapshot
        | CollaborationEntry
        | CollaborationAcknowledgements
        | null;
    }
  | {
      id: string;
      ok: false;
      error: string;
    };

export type OrchestratorWorkerEvent = {
  type: 'event';
  event: OrchestratorEvent;
};

export type OrchestratorWorkerMessage = OrchestratorWorkerRequest | OrchestratorWorkerResponse | OrchestratorWorkerEvent;
