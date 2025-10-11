import {
  AppState,
  ThemePreference,
  WorktreeDescriptor,
  CodexSessionDescriptor,
  CodexOutputPayload,
  CodexStatusPayload,
  GitStatusSummary,
  GitDiffRequest,
  GitDiffResponse,
  WorktreeTerminalDescriptor,
  TerminalOutputPayload,
  TerminalExitPayload,
  TerminalResizeRequest,
  TerminalSnapshot,
  TerminalDelta
} from './ipc';
import type {
  OrchestratorBriefingInput,
  OrchestratorCommentInput,
  OrchestratorEvent,
  OrchestratorFollowUpInput,
  OrchestratorRunSummary,
  OrchestratorSnapshot,
  WorkerRole,
  OrchestratorTaskUpdateInput,
  CollaborationSnapshot,
  CollaborationRefinementInput,
  CollaborationAcknowledgementInput,
  CollaborationEntry,
  CollaborationAcknowledgements
} from './orchestrator';
import type { WorkerSpawnConfig } from './orchestrator-config';

export interface RendererApi {
  getState(): Promise<AppState>;
  addProject(): Promise<AppState>;
  removeProject(projectId: string): Promise<AppState>;
  createWorktree(projectId: string, featureName: string): Promise<WorktreeDescriptor>;
  mergeWorktree(worktreeId: string): Promise<AppState>;
  pullWorktree(worktreeId: string): Promise<AppState>;
  removeWorktree(worktreeId: string, deleteFolder?: boolean): Promise<AppState>;
  openWorktreeInVSCode(worktreeId: string): Promise<void>;
  openWorktreeInGitGui(worktreeId: string): Promise<void>;
  openWorktreeInFileManager(worktreeId: string): Promise<void>;
  startCodex(worktreeId: string): Promise<CodexSessionDescriptor>;
  stopCodex(worktreeId: string): Promise<CodexSessionDescriptor[]>;
  sendCodexInput(worktreeId: string, input: string): Promise<void>;
  onStateUpdate(callback: (state: AppState) => void): () => void;
  onCodexOutput(callback: (payload: CodexOutputPayload) => void): () => void;
  onCodexStatus(callback: (payload: CodexStatusPayload) => void): () => void;
  getGitStatus(worktreeId: string): Promise<GitStatusSummary>;
  getGitDiff(request: GitDiffRequest): Promise<GitDiffResponse>;
  getCodexLog(worktreeId: string): Promise<string>;
  summarizeCodexOutput(worktreeId: string, text: string): Promise<string>;
  refreshCodexSessionId(worktreeId: string, sessionId?: string | null): Promise<string | null>;
  listCodexSessions(worktreeId: string): Promise<Array<{ id: string; mtimeMs: number; preview: string }>>;
  startWorktreeTerminal(
    worktreeId: string,
    options?: { paneId?: string; startupCommand?: string }
  ): Promise<WorktreeTerminalDescriptor>;
  stopWorktreeTerminal(worktreeId: string, options?: { sessionId?: string; paneId?: string }): Promise<void>;
  sendTerminalInput(
    worktreeId: string,
    data: string,
    options?: { sessionId?: string; paneId?: string }
  ): Promise<void>;
  resizeTerminal(request: TerminalResizeRequest): Promise<void>;
  getTerminalSnapshot(worktreeId: string, options?: { paneId?: string }): Promise<TerminalSnapshot>;
  getTerminalDelta(worktreeId: string, afterEventId: number, options?: { paneId?: string }): Promise<TerminalDelta>;
  onTerminalOutput(callback: (payload: TerminalOutputPayload) => void): () => void;
  onTerminalExit(callback: (payload: TerminalExitPayload) => void): () => void;
  setThemePreference(theme: ThemePreference): Promise<AppState>;
  setBugHunterPreferences(prefs: Partial<{
    bugHunterPlannerModel: string;
    bugHunterPlannerEffort: 'low'|'medium'|'high';
    bugHunterReviewModel: string;
    bugHunterReviewEffort: 'low'|'medium'|'high';
    bugHunterTriageModel: string;
    bugHunterTriageEffort: 'low'|'medium'|'high';
  }>): Promise<AppState>;
  getOrchestratorSnapshot(worktreeId: string): Promise<OrchestratorSnapshot | null>;
  startOrchestratorRun(worktreeId: string, input: OrchestratorBriefingInput): Promise<OrchestratorRunSummary>;
  submitOrchestratorFollowUp(worktreeId: string, input: OrchestratorFollowUpInput): Promise<OrchestratorRunSummary>;
  approveOrchestratorTask(worktreeId: string, taskId: string, approver: string): Promise<void>;
  commentOnOrchestratorTask(worktreeId: string, input: OrchestratorCommentInput): Promise<void>;
  updateOrchestratorTask(worktreeId: string, input: OrchestratorTaskUpdateInput): Promise<void>;
  startOrchestratorWorkers(worktreeId: string, configs?: WorkerSpawnConfig[] | WorkerRole[]): Promise<void>;
  stopOrchestratorWorkers(worktreeId: string, roles?: WorkerRole[]): Promise<void>;
  configureOrchestratorWorkers(worktreeId: string, configs: WorkerSpawnConfig[]): Promise<void>;
  stopOrchestratorRun(worktreeId: string): Promise<void>;
  openOrchestratorPath(worktreeId: string, relativePath: string): Promise<string | null | void>;
  readOrchestratorFile(worktreeId: string, relativePath: string): Promise<string>;
  onOrchestratorEvent(callback: (event: OrchestratorEvent) => void): () => void;
  getOrchestratorCollaboration(worktreeId: string): Promise<CollaborationSnapshot | null>;
  submitOrchestratorRefinement(
    worktreeId: string,
    input: CollaborationRefinementInput
  ): Promise<CollaborationEntry>;
  acknowledgeOrchestratorEntries(
    worktreeId: string,
    input: CollaborationAcknowledgementInput
  ): Promise<CollaborationAcknowledgements>;
  // Bug Hunter
  startBugHunter(
    worktreeId: string,
    instruction: string,
    options?: {
      maxAgents?: number;
      plannerModel?: string | null;
      plannerEffort?: 'low'|'medium'|'high'|'minimal' | null;
      reviewModel?: string | null;
      reviewEffort?: 'low'|'medium'|'high'|'minimal' | null;
      triageModel?: string | null;
      triageEffort?: 'low'|'medium'|'high'|'minimal' | null;
    }
  ): Promise<{ runId: string }>;
  stopBugHunter(runId: string): Promise<void>;
  getBugHunterStatus(runId: string): Promise<{ run: { id: string; tasks: any[] } | null }>;
  onBugHunterEvent(callback: (event: any) => void): () => void;
  exportBugHunterIssues(worktreeId: string, issues: any[], defaultFileName?: string): Promise<string | null>;
  getBugHunterCapabilities(): Promise<{ capabilities: any | null }>;
  setBugHunterConcurrency(runId: string, maxParallel: number): Promise<void>;
  retryBugHunterFinding(runId: string, findingId: string): Promise<void>;
}
