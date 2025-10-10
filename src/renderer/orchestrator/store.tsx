import React, { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef } from 'react';
import type { RendererApi } from '@shared/api';
import type { AgentGraphNodeState } from '@shared/orchestrator';
import { AGENT_GRAPH_EDGES, AGENT_GRAPH_ROLES } from '@shared/orchestrator-graph';
import type {
  CollaborationAcknowledgementInput,
  CollaborationAcknowledgements,
  CollaborationEntry,
  CollaborationRefinementInput,
  CollaborationSnapshot,
  DiffArtifact,
  ConversationEntry,
  OrchestratorBriefingInput,
  OrchestratorCommentInput,
  OrchestratorEvent,
  OrchestratorFollowUpInput,
  OrchestratorRunSummary,
  OrchestratorSnapshot,
  TaskRecord,
  WorkerOutcomeStatus,
  WorkerRole,
  WorkerStatus
} from '@shared/orchestrator';
import { DEFAULT_COUNTS, type WorkerSpawnConfig } from '@shared/orchestrator-config';

interface OrchestratorWorktreeState {
  run: OrchestratorRunSummary | null;
  tasks: TaskRecord[];
  workers: WorkerStatus[];
  conversations: ConversationEntry[];
  workerLogs: Record<string, string>;
  activity: Array<{
    id: string;
    occurredAt: string;
    kind: string;
    message: string;
  }>;
  ready: boolean;
  lastEventAt?: string;
  error?: string;
  metadata?: {
    implementerLockHeldBy: string | null;
    workerCounts?: Partial<Record<WorkerRole, number>>;
    modelPriority?: Partial<Record<WorkerRole, string[]>>;
    agentStates?: Partial<Record<WorkerRole, AgentGraphNodeState>>;
  };
  collaboration: CollaborationSnapshot | null;
}

interface PersistedRun {
  run: OrchestratorRunSummary;
  updatedAt: string;
}

interface OrchestratorState {
  worktrees: Record<string, OrchestratorWorktreeState>;
  persistedRuns: Record<string, PersistedRun>;
}

type HydrateAction = {
  type: 'hydrate';
  worktreeId: string;
  snapshot: OrchestratorSnapshot | null;
  error?: string;
};

type EventAction = {
  type: 'event';
  event: OrchestratorEvent;
};

type PruneAction = {
  type: 'prune';
  activeWorktreeIds: Set<string>;
};

type SetRunAction = {
  type: 'set-run';
  worktreeId: string;
  run: OrchestratorRunSummary;
};

type Action = HydrateAction | EventAction | PruneAction | SetRunAction;

const localStorageKey = 'orchestrator/runs';

const DEFAULT_WORKTREE_STATE: OrchestratorWorktreeState = {
  run: null,
  tasks: [],
  workers: [],
  conversations: [],
  workerLogs: {},
  activity: [],
  ready: false,
  collaboration: null
};

const EMPTY_TASKS: TaskRecord[] = [];
const EMPTY_WORKERS: WorkerStatus[] = [];
const EMPTY_WORKER_LOGS: Record<string, string> = {};

const createFallbackRun = (worktreeId: string): OrchestratorRunSummary => {
  const now = new Date().toISOString();
  return {
    worktreeId,
    runId: `run-${Math.random().toString(36).slice(2, 8)}`,
    epicId: null,
    status: 'running',
    description: 'Orchestrator run (stub)',
    createdAt: now,
    updatedAt: now
  };
};

const cloneMetadata = (
  metadata?: OrchestratorWorktreeState['metadata']
): OrchestratorWorktreeState['metadata'] | undefined => {
  if (!metadata) {
    return undefined;
  }
  const next: OrchestratorWorktreeState['metadata'] = {
    implementerLockHeldBy: metadata.implementerLockHeldBy ?? null
  };
  if (metadata.workerCounts) {
    next.workerCounts = { ...metadata.workerCounts };
  }
  if (metadata.modelPriority) {
    const priority: Partial<Record<WorkerRole, string[]>> = {};
    for (const [role, models] of Object.entries(metadata.modelPriority) as Array<[WorkerRole, string[]]>) {
      priority[role] = models.slice();
    }
    next.modelPriority = priority;
  }
  if (metadata.agentStates) {
    next.agentStates = { ...metadata.agentStates };
  }
  if (metadata.mode) {
    next.mode = metadata.mode;
  }
  if (metadata.bugHunterCount !== undefined) {
    next.bugHunterCount = metadata.bugHunterCount;
  }
  return next;
};

const ensureMetadata = (
  metadata?: OrchestratorWorktreeState['metadata']
): OrchestratorWorktreeState['metadata'] => {
  const next = cloneMetadata(metadata) ?? { implementerLockHeldBy: null };
  if (!next.workerCounts) {
    next.workerCounts = {};
  }
  if (!next.modelPriority) {
    next.modelPriority = {};
  }
  return next;
};

const cloneCollaboration = (value?: CollaborationSnapshot | null): CollaborationSnapshot | null => {
  if (!value) {
    return null;
  }
  const timeline = value.timeline.map((entry) => ({ ...entry }));
  const diffs: Record<string, DiffArtifact> = {};
  for (const [key, diff] of Object.entries(value.diffs)) {
    diffs[key] = { ...diff };
  }
  const acknowledgements: CollaborationAcknowledgements = {};
  for (const [role, ack] of Object.entries(value.acknowledgements)) {
    if (!ack) {
      continue;
    }
    acknowledgements[role as WorkerRole] = {
      pendingEntryIds: ack.pendingEntryIds.slice(),
      acknowledgedEntryIds: ack.acknowledgedEntryIds.slice(),
      lastAcknowledgedAt: ack.lastAcknowledgedAt
    };
  }
  return {
    timeline,
    diffs,
    acknowledgements,
    consensus: { ...value.consensus },
    lastUpdatedAt: value.lastUpdatedAt
  };
};

const pushActivity = (
  existing: Array<{ id: string; occurredAt: string; kind: string; message: string }>,
  entry: { kind: string; message: string }
) => {
  const now = new Date().toISOString();
  const next = [...existing, { id: `${now}-${Math.random().toString(36).slice(2, 8)}`, occurredAt: now, ...entry }];
  return next.slice(-200);
};

const formatReasoningDepthLabel = (value: string | undefined): string => {
  const normalized = (value ?? 'low').replace(/_/g, ' ').trim();
  if (!normalized) {
    return 'Low';
  }
  return normalized
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
};

const formatModelReasoningLabel = (model: string | undefined, reasoning: string | undefined): string => {
  const normalizedModel = (model ?? 'default').trim() || 'default';
  const reasoningLabel = formatReasoningDepthLabel(reasoning);
  return `${normalizedModel} · ${reasoningLabel} reasoning`;
};

const describeWorker = (worker: WorkerStatus): string => {
  const detail = formatModelReasoningLabel(worker.model, worker.reasoningDepth);
  return `${worker.id} (${detail})`;
};

const cloneState = (value: OrchestratorWorktreeState): OrchestratorWorktreeState => ({
  ...value,
  tasks: value.tasks.slice(),
  workers: value.workers.slice(),
  conversations: value.conversations.slice(),
  workerLogs: { ...value.workerLogs },
  activity: value.activity.slice(),
  metadata: cloneMetadata(value.metadata),
  collaboration: cloneCollaboration(value.collaboration)
});

const ensureState = (
  collection: Record<string, OrchestratorWorktreeState>,
  worktreeId: string
): OrchestratorWorktreeState => {
  const existing = collection[worktreeId];
  if (existing) {
    return existing;
  }
  return { ...DEFAULT_WORKTREE_STATE, tasks: [], workers: [], conversations: [] };
};

const loadPersistedRuns = (): Record<string, PersistedRun> => {
  if (typeof window === 'undefined') {
    return {};
  }
  try {
    const raw = window.localStorage.getItem(localStorageKey);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return {};
    }
    const result: Record<string, PersistedRun> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') {
        continue;
      }
      const run = (value as { run?: unknown }).run;
      const updatedAt = (value as { updatedAt?: unknown }).updatedAt;
      if (run && typeof updatedAt === 'string') {
        result[key] = { run: run as OrchestratorRunSummary, updatedAt };
      }
    }
    return result;
  } catch (error) {
    console.warn('[orchestrator] failed to load persisted runs', error);
    return {};
  }
};

const reducer = (state: OrchestratorState, action: Action): OrchestratorState => {
  switch (action.type) {
    case 'hydrate': {
      const nextWorktrees = { ...state.worktrees };
      const base = cloneState(ensureState(nextWorktrees, action.worktreeId));
      base.ready = true;
      base.error = action.error;
      if (action.snapshot) {
        base.run = action.snapshot.run;
        base.tasks = action.snapshot.tasks.slice();
        base.workers = action.snapshot.workers.slice();
        base.lastEventAt = action.snapshot.lastEventAt;
        base.error = undefined;
        base.metadata = ensureMetadata(action.snapshot.metadata);
        base.collaboration = cloneCollaboration(action.snapshot.collaboration ?? null);
        base.activity = pushActivity(base.activity, {
          kind: 'snapshot',
          message: `Snapshot received (${action.snapshot.run.status})`
        });
      }
      if (!action.snapshot) {
        base.run = null;
        base.tasks = [];
        base.workers = [];
        base.workerLogs = {};
        base.activity = pushActivity(base.activity, {
          kind: 'snapshot',
          message: 'Run cleared'
        });
        base.lastEventAt = undefined;
        base.metadata = ensureMetadata();
        base.collaboration = null;
      }
      nextWorktrees[action.worktreeId] = base;
      let nextPersisted = state.persistedRuns;
      if (action.snapshot) {
        nextPersisted = { ...state.persistedRuns, [action.worktreeId]: { run: action.snapshot.run, updatedAt: action.snapshot.run.updatedAt } };
      } else if (state.persistedRuns[action.worktreeId]) {
        const updated = { ...state.persistedRuns };
        delete updated[action.worktreeId];
        nextPersisted = updated;
      }
      return {
        worktrees: nextWorktrees,
        persistedRuns: nextPersisted
      };
    }
    case 'event': {
      const { event } = action;
      const worktreeId = event.worktreeId;
      const current = cloneState(ensureState(state.worktrees, worktreeId));
      let mutated = false;
      switch (event.kind) {
        case 'snapshot': {
          current.ready = true;
          if (event.snapshot) {
            current.run = event.snapshot.run;
            current.tasks = event.snapshot.tasks.slice();
            current.workers = event.snapshot.workers.slice();
            current.lastEventAt = event.snapshot.lastEventAt;
            current.error = undefined;
            current.metadata = ensureMetadata(event.snapshot.metadata);
            current.collaboration = cloneCollaboration(event.snapshot.collaboration ?? null);
            current.activity = pushActivity(current.activity, {
              kind: 'snapshot',
              message: `Snapshot updated (${event.snapshot.run.status})`
            });
          } else {
            current.run = null;
            current.tasks = [];
            current.workers = [];
            current.workerLogs = {};
            current.lastEventAt = new Date().toISOString();
            current.metadata = ensureMetadata();
            current.collaboration = null;
            current.activity = pushActivity(current.activity, {
              kind: 'stop',
              message: 'Run stopped'
            });
          }
          mutated = true;
          break;
        }
        case 'collaboration-updated': {
          current.collaboration = cloneCollaboration(event.collaboration);
          current.lastEventAt = new Date().toISOString();
          current.activity = pushActivity(current.activity, {
            kind: 'collaboration',
            message: `Collaboration updated (${event.collaboration.timeline.length} entries)`
          });
          mutated = true;
          break;
        }
        case 'run-status': {
          current.ready = true;
          current.run = event.run;
          current.lastEventAt = event.run.updatedAt;
          current.error = undefined;
          current.activity = pushActivity(current.activity, {
            kind: 'run-status',
            message: `Run status → ${event.run.status}`
          });
          mutated = true;
          break;
        }
        case 'tasks-updated': {
          current.tasks = event.tasks.slice();
          current.lastEventAt = new Date().toISOString();
          current.activity = pushActivity(current.activity, {
            kind: 'tasks',
            message: `Tasks updated (${event.tasks.length})`
          });
          mutated = true;
          break;
        }
        case 'tasks-removed': {
          if (current.tasks.length > 0) {
            const set = new Set(event.taskIds);
            const filtered = current.tasks.filter((task) => !set.has(task.id));
            if (filtered.length !== current.tasks.length) {
              current.tasks = filtered;
              current.lastEventAt = new Date().toISOString();
              current.activity = pushActivity(current.activity, {
                kind: 'tasks',
                message: `Removed ${event.taskIds.length} task(s)`
              });
              mutated = true;
            }
          }
          break;
        }
        case 'workers-updated': {
          const map = new Map(current.workers.map((worker) => [worker.id, worker]));
          const messages: string[] = [];
          for (const worker of event.workers) {
            map.set(worker.id, worker);
            if (worker.logTail) {
              current.workerLogs[worker.id] = worker.logTail;
            }
            const taskMessage = worker.taskId ? ` (${worker.taskId})` : '';
            messages.push(`${describeWorker(worker)} → ${worker.state}${taskMessage}`);
          }
          current.workers = Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
          current.lastEventAt = new Date().toISOString();
          const implementerUpdate = event.workers.find((worker) => worker.role === 'implementer');
          if (!current.metadata) {
            current.metadata = { implementerLockHeldBy: null };
          }
          if (implementerUpdate) {
            current.metadata.implementerLockHeldBy =
              implementerUpdate.state === 'working' ? implementerUpdate.id : null;
          }
          if (messages.length > 0) {
            current.activity = pushActivity(current.activity, {
              kind: 'workers',
              message: messages.join(', ')
            });
          }
          mutated = true;
          break;
        }
        case 'worker-log': {
          const existingLog = current.workerLogs[event.workerId] ?? '';
          const appended = (existingLog + event.chunk).slice(-4000);
          current.workerLogs = { ...current.workerLogs, [event.workerId]: appended };
          current.lastEventAt = event.timestamp;
          current.activity = pushActivity(current.activity, {
            kind: 'worker-log',
            message: `${event.workerId}: ${event.chunk.trim().slice(0, 120)}`
          });
          mutated = true;
          break;
        }
        case 'conversation-appended': {
          current.conversations = [...current.conversations, event.entry].slice(-200);
          current.lastEventAt = event.entry.createdAt;
          current.activity = pushActivity(current.activity, {
            kind: 'conversation',
            message: `${event.entry.author} on ${event.entry.taskId}`
          });
          mutated = true;
          break;
        }
        case 'error': {
          current.error = event.message;
          current.lastEventAt = event.occurredAt;
          current.activity = pushActivity(current.activity, {
            kind: 'error',
            message: event.message
          });
          mutated = true;
          break;
        }
        default:
          break;
      }
      if (!mutated) {
        return state;
      }
      const nextWorktrees = { ...state.worktrees, [worktreeId]: current };
      let nextPersisted = state.persistedRuns;
      if (current.run) {
        nextPersisted = { ...state.persistedRuns, [worktreeId]: { run: current.run, updatedAt: current.run.updatedAt } };
      } else if (state.persistedRuns[worktreeId]) {
        const updated = { ...state.persistedRuns };
        delete updated[worktreeId];
        nextPersisted = updated;
      }
      return {
        worktrees: nextWorktrees,
        persistedRuns: nextPersisted
      };
    }
    case 'set-run': {
      const current = cloneState(ensureState(state.worktrees, action.worktreeId));
      current.run = action.run;
      current.ready = true;
      current.error = undefined;
      current.lastEventAt = action.run.updatedAt;
      current.workerLogs = { ...current.workerLogs };
      const nextWorktrees = { ...state.worktrees, [action.worktreeId]: current };
      const nextPersisted = { ...state.persistedRuns, [action.worktreeId]: { run: action.run, updatedAt: action.run.updatedAt } };
      return {
        worktrees: nextWorktrees,
        persistedRuns: nextPersisted
      };
    }
    case 'prune': {
      const nextWorktrees: Record<string, OrchestratorWorktreeState> = {};
      const nextPersisted: Record<string, PersistedRun> = {};
      for (const [key, value] of Object.entries(state.worktrees)) {
        if (action.activeWorktreeIds.has(key)) {
          nextWorktrees[key] = value;
        }
      }
      for (const [key, value] of Object.entries(state.persistedRuns)) {
        if (action.activeWorktreeIds.has(key)) {
          nextPersisted[key] = value;
        }
      }
      if (Object.keys(nextWorktrees).length === Object.keys(state.worktrees).length) {
        return state;
      }
      return {
        worktrees: nextWorktrees,
        persistedRuns: nextPersisted
      };
    }
    default:
      return state;
  }
};

interface OrchestratorContextValue {
  state: OrchestratorState;
  ensureWorktree: (worktreeId: string) => void;
  startRun: (worktreeId: string, input: OrchestratorBriefingInput) => Promise<OrchestratorRunSummary>;
  submitFollowUp: (worktreeId: string, input: OrchestratorFollowUpInput) => Promise<OrchestratorRunSummary>;
  approveTask: (worktreeId: string, taskId: string, approver: string) => Promise<void>;
  commentOnTask: (worktreeId: string, input: OrchestratorCommentInput) => Promise<void>;
  updateTask: (worktreeId: string, input: OrchestratorTaskUpdateInput) => Promise<void>;
  startWorkers: (worktreeId: string, configs?: WorkerSpawnConfig[]) => Promise<void>;
  stopWorkers: (worktreeId: string, roles?: WorkerRole[]) => Promise<void>;
  configureWorkers: (worktreeId: string, configs: WorkerSpawnConfig[]) => Promise<void>;
  stopRun: (worktreeId: string) => Promise<void>;
  openPath: (worktreeId: string, relativePath: string) => Promise<void>;
  readFile: (worktreeId: string, relativePath: string) => Promise<string>;
  refreshCollaboration: (worktreeId: string) => Promise<CollaborationSnapshot | null>;
  submitRefinement: (
    worktreeId: string,
    input: CollaborationRefinementInput
  ) => Promise<CollaborationEntry | null>;
  acknowledgeCollaboration: (
    worktreeId: string,
    input: CollaborationAcknowledgementInput
  ) => Promise<CollaborationAcknowledgements | null>;
}

const OrchestratorContext = createContext<OrchestratorContextValue | null>(null);

const createInitialState = (): OrchestratorState => {
  const persisted = loadPersistedRuns();
  const worktrees: Record<string, OrchestratorWorktreeState> = {};
  for (const [worktreeId, record] of Object.entries(persisted)) {
    worktrees[worktreeId] = {
      ...DEFAULT_WORKTREE_STATE,
      run: record.run,
      ready: false,
      lastEventAt: record.updatedAt
    };
  }
  return {
    worktrees,
    persistedRuns: persisted
  };
};

interface OrchestratorProviderProps {
  api: RendererApi;
  activeWorktreeIds: string[];
  children: React.ReactNode;
}

export const OrchestratorProvider: React.FC<OrchestratorProviderProps> = ({ api, activeWorktreeIds, children }) => {
  const [state, dispatch] = useReducer(reducer, undefined, createInitialState);
  const inflightRef = useRef(new Set<string>());
  const worktreesRef = useRef(state.worktrees);

  useEffect(() => {
    worktreesRef.current = state.worktrees;
  }, [state.worktrees]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    try {
      const serialized = JSON.stringify(state.persistedRuns);
      window.localStorage.setItem(localStorageKey, serialized);
    } catch (error) {
      console.warn('[orchestrator] failed to persist runs', error);
    }
  }, [state.persistedRuns]);

  useEffect(() => {
    const unsubscribe = api.onOrchestratorEvent
      ? api.onOrchestratorEvent((event) => {
          dispatch({ type: 'event', event });
        })
      : () => {};
    return () => {
      unsubscribe();
    };
  }, [api]);

  useEffect(() => {
    dispatch({ type: 'prune', activeWorktreeIds: new Set(activeWorktreeIds) });
  }, [activeWorktreeIds]);

  const ensureWorktree = useCallback(
    (worktreeId: string) => {
      if (!worktreeId) {
        return;
      }
      if (inflightRef.current.has(worktreeId)) {
        return;
      }
      const existing = worktreesRef.current[worktreeId];
      if (existing?.ready) {
        return;
      }
      inflightRef.current.add(worktreeId);
      if (!api.getOrchestratorSnapshot) {
        dispatch({ type: 'hydrate', worktreeId, snapshot: null });
        inflightRef.current.delete(worktreeId);
        return;
      }
      void api
        .getOrchestratorSnapshot(worktreeId)
        .then((snapshot) => {
          dispatch({ type: 'hydrate', worktreeId, snapshot: snapshot ?? null });
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          dispatch({ type: 'hydrate', worktreeId, snapshot: null, error: message });
        })
        .finally(() => {
          inflightRef.current.delete(worktreeId);
        });
    },
    [api]
  );

  const startRun = useCallback(
    async (worktreeId: string, input: OrchestratorBriefingInput) => {
      if (!api.startOrchestratorRun) {
        const run = createFallbackRun(worktreeId);
        dispatch({ type: 'set-run', worktreeId, run });
        return run;
      }
      const run = await api.startOrchestratorRun(worktreeId, input);
      dispatch({ type: 'set-run', worktreeId, run });
      return run;
    },
    [api]
  );

  const submitFollowUp = useCallback(
    async (worktreeId: string, input: OrchestratorFollowUpInput) => {
      if (!api.submitOrchestratorFollowUp) {
        const run = createFallbackRun(worktreeId);
        dispatch({ type: 'set-run', worktreeId, run });
        return run;
      }
      const run = await api.submitOrchestratorFollowUp(worktreeId, input);
      dispatch({ type: 'set-run', worktreeId, run });
      return run;
    },
    [api]
  );

  const approveTask = useCallback(
    async (worktreeId: string, taskId: string, approver: string) => {
      if (!api.approveOrchestratorTask) {
        return;
      }
      await api.approveOrchestratorTask(worktreeId, taskId, approver);
    },
    [api]
  );

  const commentOnTask = useCallback(
    async (worktreeId: string, input: OrchestratorCommentInput) => {
      if (!api.commentOnOrchestratorTask) {
        return;
      }
      await api.commentOnOrchestratorTask(worktreeId, input);
    },
    [api]
  );

  const updateTask = useCallback(
    async (worktreeId: string, input: OrchestratorTaskUpdateInput) => {
      if (!api.updateOrchestratorTask) {
        return;
      }
      await api.updateOrchestratorTask(worktreeId, input);
    },
    [api]
  );

  const startWorkers = useCallback(
    async (worktreeId: string, configs?: WorkerSpawnConfig[]) => {
      if (!api.startOrchestratorWorkers) {
        return;
      }
      await api.startOrchestratorWorkers(worktreeId, configs);
    },
    [api]
  );

  const stopWorkers = useCallback(
    async (worktreeId: string, roles?: WorkerRole[]) => {
      if (!api.stopOrchestratorWorkers) {
        return;
      }
      await api.stopOrchestratorWorkers(worktreeId, roles);
    },
    [api]
  );

  const configureWorkers = useCallback(
    async (worktreeId: string, configs: WorkerSpawnConfig[]) => {
      if (!api.configureOrchestratorWorkers) {
        return;
      }
      await api.configureOrchestratorWorkers(worktreeId, configs);
    },
    [api]
  );

  const stopRun = useCallback(
    async (worktreeId: string) => {
      if (!api.stopOrchestratorRun) {
        dispatch({ type: 'hydrate', worktreeId, snapshot: null });
        return;
      }
      await api.stopOrchestratorRun(worktreeId);
      dispatch({ type: 'hydrate', worktreeId, snapshot: null });
    },
    [api]
  );

  const openPath = useCallback(
    async (worktreeId: string, relativePath: string) => {
      if (!api.openOrchestratorPath) {
        return;
      }
      await api.openOrchestratorPath(worktreeId, relativePath);
    },
    [api]
  );

  const readFile = useCallback(
    async (worktreeId: string, relativePath: string) => {
      if (!api.readOrchestratorFile) {
        return '';
      }
      return await api.readOrchestratorFile(worktreeId, relativePath);
    },
    [api]
  );

  const refreshCollaboration = useCallback(
    async (worktreeId: string) => {
      if (!api.getOrchestratorCollaboration) {
        return null;
      }
      const snapshot = await api.getOrchestratorCollaboration(worktreeId);
      if (snapshot) {
        dispatch({
          type: 'event',
          event: { kind: 'collaboration-updated', worktreeId, collaboration: snapshot }
        });
      }
      return snapshot;
    },
    [api]
  );

  const submitRefinement = useCallback(
    async (worktreeId: string, input: CollaborationRefinementInput) => {
      if (!api.submitOrchestratorRefinement) {
        return null;
      }
      const entry = await api.submitOrchestratorRefinement(worktreeId, input);
      await refreshCollaboration(worktreeId);
      return entry;
    },
    [api, refreshCollaboration]
  );

  const acknowledgeCollaboration = useCallback(
    async (worktreeId: string, input: CollaborationAcknowledgementInput) => {
      if (!api.acknowledgeOrchestratorEntries) {
        return null;
      }
      const acknowledgements = await api.acknowledgeOrchestratorEntries(worktreeId, input);
      await refreshCollaboration(worktreeId);
      return acknowledgements;
    },
    [api, refreshCollaboration]
  );

  const value = useMemo<OrchestratorContextValue>(
    () => ({
      state,
      ensureWorktree,
      startRun,
      submitFollowUp,
      approveTask,
      commentOnTask,
      updateTask,
      startWorkers,
      stopWorkers,
      configureWorkers,
      stopRun,
      openPath,
      readFile,
      refreshCollaboration,
      submitRefinement,
      acknowledgeCollaboration
    }),
    [
      approveTask,
      commentOnTask,
      configureWorkers,
      ensureWorktree,
      startRun,
      startWorkers,
      state,
      stopRun,
      stopWorkers,
      submitFollowUp,
      updateTask,
      openPath,
      readFile
    ]
  );

  return <OrchestratorContext.Provider value={value}>{children}</OrchestratorContext.Provider>;
};

export const useOrchestratorStore = (): OrchestratorContextValue => {
  const context = useContext(OrchestratorContext);
  if (!context) {
    throw new Error('useOrchestratorStore must be used within an OrchestratorProvider');
  }
  return context;
};

export const useOrchestratorWorktree = (
  worktreeId: string | null | undefined
): OrchestratorWorktreeState | undefined => {
  const { state, ensureWorktree } = useOrchestratorStore();
  const effectiveId = worktreeId ?? '';

  useEffect(() => {
    if (!effectiveId) {
      return;
    }
    ensureWorktree(effectiveId);
  }, [effectiveId, ensureWorktree]);

  if (!effectiveId) {
    return undefined;
  }

  return state.worktrees[effectiveId];
};

export const useOrchestratorTasks = (worktreeId: string | null | undefined): TaskRecord[] => {
  const state = useOrchestratorWorktree(worktreeId);
  return state?.tasks ?? [];
};

export const useOrchestratorWorkers = (worktreeId: string | null | undefined): WorkerStatus[] => {
  const state = useOrchestratorWorktree(worktreeId);
  return state?.workers ?? [];
};

const isPeerReviewTask = (task: TaskRecord): boolean => task.kind === 'analysis_review';

const sanitizeWorkerCount = (value: number | undefined, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const normalized = Math.floor(value);
  if (!Number.isFinite(normalized)) {
    return fallback;
  }
  return Math.max(0, normalized);
};

const ROLE_LABELS: Record<WorkerRole, string> = {
  analyst_a: 'Analyst A',
  analyst_b: 'Analyst B',
  consensus_builder: 'Consensus',
  splitter: 'Splitter',
  implementer: 'Implementer',
  tester: 'Tester',
  reviewer: 'Reviewer'
};

export interface AgentGraphNodeView {
  id: string;
  workerId: string;
  role: WorkerRole;
  roleIndex: number;
  label: string;
  state: AgentGraphNodeState;
  status?: string;
  statusDetail?: string;
  subtitle?: string;
  detail?: string;
  summary?: string;
  artifactPath?: string;
  conversationPath?: string;
}

export interface AgentGraphEdgeView {
  id: string;
  source: string;
  target: string;
  sourceRole: WorkerRole;
  targetRole: WorkerRole;
  status: 'inactive' | 'pending' | 'active' | 'done' | 'error';
}

interface AgentGraphInput {
  tasks: TaskRecord[];
  workers: WorkerStatus[];
  agentStates?: Partial<Record<WorkerRole, AgentGraphNodeState>>;
  workerLogs?: Record<string, string>;
}

// Extract the latest "reasoning section" headline emitted by an agent
// from a worker's log buffer. These arrive as a JSON line with
//   {"id":"...","msg":{"type":"agent_reasoning_section_break"}}
// followed by a markdown headline like: "🧠 **Searching for appearance components**"
const extractReasoningHeadline = (log: string | undefined): string | undefined => {
  if (!log) return undefined;
  try {
    const markerRe = /"type"\s*:\s*"agent_reasoning_section_break"/g;
    let match: RegExpExecArray | null = null;
    let lastIndex = -1;
    while ((match = markerRe.exec(log))) {
      lastIndex = match.index;
    }
    if (lastIndex === -1) return undefined;
    const after = log.slice(lastIndex);
    const firstNl = after.indexOf('\n');
    if (firstNl === -1) return undefined;
    // Take the next non-empty line after the marker
    const remainder = after.slice(firstNl + 1);
    const lines = remainder.split(/\r?\n/);
    let headline = lines.find((l) => l.trim().length > 0);
    if (!headline) return undefined;
    // Strip ANSI escapes using dynamic RegExp to appease linter
    const ESC = '\u001b';
    headline = headline.replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');
    // Remove common leading emoji/symbols and bullets without broad unicode classes
    const leading = headline.trimStart();
    const symbols = ['🧠', '🔎', '✅', '⚠️', '▶️', '•', '-', '→', '∙'];
    for (const sym of symbols) {
      if (leading.startsWith(sym)) {
        headline = leading.slice(sym.length).trimStart();
        break;
      }
    }
    // Remove markdown emphasis/bold/backticks and brackets
    headline = headline.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/[`*_]/g, '');
    return headline.trim() || undefined;
  } catch {
    return undefined;
  }
};

export const deriveAgentGraphView = ({ tasks, workers, agentStates, workerLogs, workerCounts }: AgentGraphInput): {
  nodes: AgentGraphNodeView[];
  edges: AgentGraphEdgeView[];
} => {
  const normalizedConfiguredCounts = new Map<WorkerRole, number>();
  for (const role of AGENT_GRAPH_ROLES) {
    const fallback = DEFAULT_COUNTS[role] ?? 0;
    const normalized = sanitizeWorkerCount(workerCounts?.[role], fallback);
    normalizedConfiguredCounts.set(role, normalized);
  }

  const tasksByRole = new Map<WorkerRole, TaskRecord[]>();
  const tasksById = new Map<string, TaskRecord>();
  for (const task of tasks) {
    if (!tasksByRole.has(task.role)) {
      tasksByRole.set(task.role, []);
    }
    tasksByRole.get(task.role)!.push(task);
    tasksById.set(task.id, task);
  }
  tasksByRole.forEach((entries) => entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));

  const workersByRole = new Map<WorkerRole, WorkerStatus[]>();
  for (const worker of workers) {
    if (!workersByRole.has(worker.role)) {
      workersByRole.set(worker.role, []);
    }
    workersByRole.get(worker.role)!.push(worker);
  }
  workersByRole.forEach((entries) => entries.sort((a, b) => a.id.localeCompare(b.id)));

  const getRoleTasks = (role: WorkerRole): TaskRecord[] => tasksByRole.get(role) ?? [];
  const getRoleWorkers = (role: WorkerRole): WorkerStatus[] => workersByRole.get(role) ?? [];

  const fallbackStateForRole = (role: WorkerRole): AgentGraphNodeState => {
    const roleTasks = getRoleTasks(role);
    const roleWorkers = getRoleWorkers(role);
    const statuses = roleTasks.map((task) => task.status);
    const hasBlocked = statuses.some((status) => status === 'blocked' || status === 'error');
    const hasChangesRequested = statuses.some((status) => status === 'changes_requested');
    const hasAwaitingReview = statuses.some((status) => status === 'awaiting_review');
    const hasReady = statuses.some((status) => status === 'ready');
    const hasInProgress = statuses.some((status) => status === 'in_progress');
    const allDone = roleTasks.length > 0 && statuses.every((status) => status === 'done' || status === 'approved');
    const workerBusy = roleWorkers.some((worker) => worker.state === 'working');
    const workerClaiming = roleWorkers.some((worker) => worker.state === 'claiming');
    const workerHasTask = roleWorkers.some((worker) => Boolean(worker.taskId));

    if (hasBlocked || hasChangesRequested) {
      return 'error';
    }
    if (workerBusy || workerClaiming || hasInProgress || workerHasTask) {
      return 'active';
    }
    if (hasReady || hasAwaitingReview) {
      return 'pending';
    }
    if (roleTasks.length > 0) {
      return allDone ? 'done' : 'pending';
    }
    return 'idle';
  };

  const activeRoles = AGENT_GRAPH_ROLES.filter((role) => {
    const configured = normalizedConfiguredCounts.get(role) ?? 0;
    if (configured > 0) {
      return true;
    }
    if (getRoleTasks(role).length > 0) {
      return true;
    }
    return getRoleWorkers(role).length > 0;
  });

  const truncate = (value: string | undefined, limit = 160): string | undefined => {
    if (!value) {
      return undefined;
    }
    if (value.length <= limit) {
      return value;
    }
    return `${value.slice(0, limit).trim()}…`;
  };

  const summarize = (value: string | undefined, limit = 45): string | undefined => {
    if (!value) {
      return undefined;
    }
    const plain = value
      .replace(/\r?\n+/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`]/g, '')
      .replace(/^\s*[-•]\s*/, '')
      .trim();
    if (!plain) {
      return undefined;
    }
    const words = plain.split(/\s+/).filter(Boolean);
    const maxWords = 12;
    const snippet = words.slice(0, maxWords).join(' ');
    const result = snippet.trim();
    return result.length > limit ? `${result.slice(0, limit - 1).trim()}…` : result;
  };

  const formatOutcomeStatus = (status: WorkerOutcomeStatus | undefined): string | undefined => {
    if (!status) {
      return undefined;
    }
    switch (status) {
      case 'ok':
        return 'OK';
      case 'blocked':
        return 'Blocked';
      case 'changes_requested':
      default:
        return 'Changes requested';
    }
  };

  const deriveSlotState = (worker: WorkerStatus | undefined, fallback: AgentGraphNodeState): AgentGraphNodeState => {
    if (!worker) {
      return fallback;
    }
    if (fallback === 'error' || worker.state === 'error') {
      return 'error';
    }
    switch (worker.state) {
      case 'working':
      case 'claiming':
        return 'active';
      case 'waiting':
        return 'pending';
      case 'stopped':
        return 'idle';
      default:
        return fallback;
    }
  };

  const toEdgeStatus = (state: AgentGraphNodeState): AgentGraphEdgeView['status'] => {
    switch (state) {
      case 'active':
        return 'active';
      case 'done':
        return 'done';
      case 'error':
        return 'error';
      case 'pending':
        return 'pending';
      default:
        return 'inactive';
    }
  };

  const nodes: AgentGraphNodeView[] = [];
  const nodesByRole = new Map<WorkerRole, AgentGraphNodeView[]>();

  for (const role of activeRoles) {
    const roleTasks = getRoleTasks(role);
    const roleWorkers = getRoleWorkers(role);
    const peerReviewTasks = roleTasks.filter(isPeerReviewTask);
    const primaryTasks = roleTasks.filter((task) => !isPeerReviewTask(task));
    const pendingPeerReviews = peerReviewTasks.filter((task) => task.status === 'ready');
    const overrideState = agentStates?.[role];
    const fallbackState = overrideState ?? fallbackStateForRole(role);
    const configuredCount = normalizedConfiguredCounts.get(role) ?? 0;
    const activeWorkerCount = roleWorkers.filter((worker) => worker.state !== 'stopped').length;
    const primaryTaskCount = primaryTasks.length > 0 ? primaryTasks.length : roleTasks.length;
    const taskSlots = primaryTaskCount;
    const baseCount = Math.max(configuredCount, roleWorkers.length, activeWorkerCount, taskSlots);
    const nodeCount = Math.max(baseCount, fallbackState !== 'idle' ? 1 : 0);
    const latestOutcomeTask = roleTasks.reduce<TaskRecord | null>((latest, candidate) => {
      if (!candidate.workerOutcome) {
        return latest;
      }
      if (!latest) {
        return candidate;
      }
      return latest.updatedAt >= candidate.updatedAt ? latest : candidate;
    }, null);
    const fallbackOutcome = latestOutcomeTask?.workerOutcome;
    const completedSummaries = roleTasks
      .filter((task) => task.summary && (task.status === 'done' || task.status === 'approved'))
      .map((task) => task.summary as string);
    const summaryFallback = summarize(completedSummaries[0]);

    for (let index = 0; index < Math.max(nodeCount, 1); index += 1) {
      const worker = roleWorkers[index];
      const assignedTask = worker?.taskId ? tasksById.get(worker.taskId) : undefined;
      let fallbackTask: TaskRecord | undefined;
      if (assignedTask) {
        fallbackTask = assignedTask;
      } else if (primaryTasks[index]) {
        fallbackTask = primaryTasks[index];
      } else if (primaryTasks.length > 0) {
        fallbackTask = primaryTasks[primaryTasks.length - 1];
      } else if (peerReviewTasks[index]) {
        fallbackTask = peerReviewTasks[index];
      } else if (peerReviewTasks.length > 0) {
        fallbackTask = peerReviewTasks[peerReviewTasks.length - 1];
      }
      const activeTask = assignedTask ?? fallbackTask ?? peerReviewTasks[0] ?? roleTasks[0];
      const nodeOutcome = assignedTask?.workerOutcome ?? activeTask?.workerOutcome ?? fallbackOutcome;
      const nodeState = overrideState ?? deriveSlotState(worker, fallbackState);
      const workerId = worker?.id ?? `${role}-${index + 1}`;

      let status: string | undefined;
      let statusDetail: string | undefined;

      const headline = worker ? extractReasoningHeadline(workerLogs?.[worker.id]) : undefined;
      const outcomeStatus = nodeOutcome ? formatOutcomeStatus(nodeOutcome.status) : undefined;
      const outcomeSummary = nodeOutcome?.summary ? summarize(nodeOutcome.summary, 160) : undefined;
      const outcomeDetails = nodeOutcome?.details ? truncate(nodeOutcome.details, 160) : undefined;
      const reviewTarget = (
        activeTask && isPeerReviewTask(activeTask) && activeTask.peerReview
          ? tasksById.get(activeTask.peerReview.targetTaskId)
          : undefined
      );
      const reviewLabel = reviewTarget?.title ?? activeTask?.peerReview?.targetTaskId;

      if (nodeState === 'active') {
        if (activeTask && isPeerReviewTask(activeTask) && reviewLabel) {
          status = truncate(`Reviewing ${reviewLabel}`, 80);
        } else {
          status = truncate(
            worker?.description ?? (activeTask ? `Working on ${activeTask.title}` : 'Working task'),
            80
          );
        }
        if (headline) {
          statusDetail = truncate(headline, 160);
        }
      } else if (nodeState === 'pending') {
        if (pendingPeerReviews.length > 0) {
          const pendingTask = pendingPeerReviews[0];
          const queuedTarget = pendingTask.peerReview
            ? tasksById.get(pendingTask.peerReview.targetTaskId)
            : undefined;
          const queuedLabel = queuedTarget?.title ?? pendingTask.peerReview?.targetTaskId;
          if (queuedLabel) {
            status = 'Peer review queued';
            statusDetail = truncate(queuedLabel, 160);
          } else {
            status = 'Peer review queued';
          }
        } else {
          status = truncate(
            activeTask ? `Awaiting ${activeTask.title}` : 'Awaiting upstream',
            80
          );
        }
      } else if (nodeState === 'error') {
        if (activeTask && isPeerReviewTask(activeTask) && nodeOutcome?.status === 'changes_requested') {
          status = 'Peer review changes requested';
        } else {
          status = 'Needs attention';
        }
      } else if (nodeState === 'done') {
        status = 'Completed';
      } else {
        status = worker ? 'Idle' : 'Unassigned';
      }

      if (nodeState !== 'active' && nodeOutcome) {
        status = outcomeStatus ?? status;
        if (outcomeSummary) {
          statusDetail = outcomeSummary;
        }
      }

      if (!statusDetail && headline) {
        statusDetail = truncate(headline, 160);
      }

      if (!statusDetail && reviewLabel) {
        statusDetail = truncate(`Review target: ${reviewLabel}`, 160);
      }

      const subtitle = truncate(
        activeTask
          ? isPeerReviewTask(activeTask) && reviewLabel
            ? `Reviewing ${reviewLabel}`
            : activeTask.title
          : roleTasks.length > 0
            ? `${roleTasks.length} task(s)`
            : undefined,
        80
      );
      const summary = outcomeDetails ?? summaryFallback;
      const artifactPath = nodeOutcome?.documentPath ?? activeTask?.artifacts?.[0];
      const conversationPath = assignedTask?.conversationPath ?? activeTask?.conversationPath;
      const detail = !worker && nodeState === 'idle' ? 'Unassigned worker slot' : undefined;
      const labelDetail = formatModelReasoningLabel(worker?.model, worker?.reasoningDepth);
      const displayName = worker?.id ?? `${ROLE_LABELS[role] ?? role} #${index + 1}`;
      const label = `${displayName} (${labelDetail})`;

      const node: AgentGraphNodeView = {
        id: `${role}-${index + 1}`,
        workerId,
        role,
        roleIndex: index,
        label,
        state: nodeState,
        subtitle,
        status,
        statusDetail,
        summary,
        artifactPath,
        conversationPath,
        detail
      };

      nodes.push(node);
      if (!nodesByRole.has(role)) {
        nodesByRole.set(role, []);
      }
      nodesByRole.get(role)!.push(node);
    }
  }

  const edges: AgentGraphEdgeView[] = [];
  for (const edge of AGENT_GRAPH_EDGES) {
    const sourceNodes = nodesByRole.get(edge.source);
    const targetNodes = nodesByRole.get(edge.target);
    if (!sourceNodes || sourceNodes.length === 0 || !targetNodes || targetNodes.length === 0) {
      continue;
    }
    for (const sourceNode of sourceNodes) {
      const status = toEdgeStatus(sourceNode.state);
      for (const targetNode of targetNodes) {
        edges.push({
          id: `${sourceNode.id}__${targetNode.id}`,
          source: sourceNode.id,
          target: targetNode.id,
          sourceRole: edge.source,
          targetRole: edge.target,
          status
        });
      }
    }
  }

  return { nodes, edges };
};

export const useAgentGraph = (
  worktreeId: string | null | undefined
): { nodes: AgentGraphNodeView[]; edges: AgentGraphEdgeView[] } => {
  const worktree = useOrchestratorWorktree(worktreeId);

  const tasks = worktree?.tasks ?? EMPTY_TASKS;
  const workers = worktree?.workers ?? EMPTY_WORKERS;
  const agentStates = worktree?.metadata?.agentStates;
  const workerLogs = worktree?.workerLogs ?? EMPTY_WORKER_LOGS;
  const workerCounts = worktree?.metadata?.workerCounts;

  return useMemo(
    () => deriveAgentGraphView({ tasks, workers, agentStates, workerLogs, workerCounts }),
    [tasks, workers, agentStates, workerLogs, workerCounts]
  );
};

export const useOrchestratorRun = (worktreeId: string | null | undefined): OrchestratorRunSummary | null => {
  const state = useOrchestratorWorktree(worktreeId);
  return state?.run ?? null;
};

export const useOrchestratorStatus = (worktreeId: string | null | undefined): {
  ready: boolean;
  error?: string;
  lastEventAt?: string;
} => {
  const state = useOrchestratorWorktree(worktreeId);
  return {
    ready: state?.ready ?? false,
    error: state?.error,
    lastEventAt: state?.lastEventAt
  };
};

export const useOrchestratorWorkerLogs = (
  worktreeId: string | null | undefined
): Record<string, string> => {
  const state = useOrchestratorWorktree(worktreeId);
  return state?.workerLogs ?? {};
};
