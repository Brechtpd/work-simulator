import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useAgentGraph,
  useOrchestratorStatus,
  useOrchestratorStore,
  useOrchestratorWorktree,
  useOrchestratorWorkerLogs,
  type AgentGraphNodeView
} from '../orchestrator/store';
import type {
  CollaborationAcknowledgements,
  CollaborationEntry,
  CollaborationSnapshot,
  ConversationEntry,
  OrchestratorBriefingInput,
  OrchestratorFollowUpInput,
  OrchestratorRunMode,
  TaskRecord,
  WorkerRole,
  WorkerStatus
} from '@shared/orchestrator';
import { AVAILABLE_MODELS, DEFAULT_COUNTS, DEFAULT_PRIORITY, type WorkerSpawnConfig } from '@shared/orchestrator-config';
import { AgentFlowGraph } from './AgentFlowGraph';
import { CollaborationTimeline } from './CollaborationTimeline';
import { ConsensusStatusPanel } from './ConsensusStatusPanel';

const EMPTY_TASKS: TaskRecord[] = [];
const EMPTY_WORKERS: WorkerStatus[] = [];
const MAX_WORKERS = 4;
const GRAPH_ISOLATION_MODE = false;

interface WorkerTypeDefinition {
  id: string;
  label: string;
  roles: WorkerRole[];
  maxWorkers: number;
}

const WORKER_TYPES: WorkerTypeDefinition[] = [
  { id: 'analyst', label: 'Analyst', roles: ['analyst_a', 'analyst_b'], maxWorkers: 4 },
  { id: 'consensus', label: 'Consensus Builder', roles: ['consensus_builder'], maxWorkers: 2 },
  { id: 'splitter', label: 'Splitter', roles: ['splitter'], maxWorkers: 2 },
  { id: 'implementer', label: 'Implementer', roles: ['implementer'], maxWorkers: 2 },
  { id: 'tester', label: 'Tester', roles: ['tester'], maxWorkers: 2 },
  { id: 'reviewer', label: 'Reviewer', roles: ['reviewer'], maxWorkers: 4 }
];

const COLLAB_ROLES: WorkerRole[] = ['analyst_a', 'analyst_b', 'consensus_builder', 'implementer', 'tester', 'reviewer'];

const ROLE_TO_TYPE = new Map<WorkerRole, WorkerTypeDefinition>();
for (const definition of WORKER_TYPES) {
  for (const role of definition.roles) {
    ROLE_TO_TYPE.set(role, definition);
  }
}

const BUG_HUNTER_MIN = 1;
const BUG_HUNTER_MAX = WORKER_TYPES.find((type) => type.id === 'analyst')?.maxWorkers ?? 4;
const BUG_HUNTER_DEFAULT = Math.min(3, BUG_HUNTER_MAX);
const DEFAULT_ANALYST_COUNT = (DEFAULT_COUNTS.analyst_a ?? 0) + (DEFAULT_COUNTS.analyst_b ?? 0) || 2;

const formatRelativeTime = (iso?: string | null): string => {
  if (!iso) {
    return 'never';
  }
  const timestamp = new Date(iso).getTime();
  if (Number.isNaN(timestamp)) {
    return iso;
  }
  const diff = Date.now() - timestamp;
  if (diff < 5_000) {
    return 'just now';
  }
  if (diff < 60_000) {
    return `${Math.round(diff / 1_000)}s ago`;
  }
  if (diff < 3_600_000) {
    return `${Math.round(diff / 60_000)}m ago`;
  }
  if (diff < 86_400_000) {
    return `${Math.round(diff / 3_600_000)}h ago`;
  }
  return new Date(timestamp).toLocaleString();
};

const formatFileLabel = (relativePath: string): string => {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) {
    return relativePath;
  }
  return segments[segments.length - 1];
};

const formatModeLabel = (mode: OrchestratorRunMode): string =>
  mode === 'bug_hunt' ? 'Bug hunt' : 'Implement feature';

const clampBugHunterCount = (value: number): number => {
  const fallback = BUG_HUNTER_DEFAULT;
  if (!Number.isFinite(value)) {
    return fallback;
  }
  const normalized = Math.floor(value);
  if (Number.isNaN(normalized)) {
    return fallback;
  }
  return Math.min(BUG_HUNTER_MAX, Math.max(BUG_HUNTER_MIN, normalized));
};

const formatWorkerLabel = (worker: WorkerStatus): string => {
  const roleLabel = ROLE_TO_TYPE.get(worker.role)?.label ?? worker.role;
  const base = `${roleLabel} · ${worker.id}`;
  const model = (worker.model ?? 'default').trim() || 'default';
  const reasoningRaw = worker.reasoningDepth ?? 'low';
  const reasoning = reasoningRaw
    .replace(/_/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
  const details: string[] = [model];
  if (reasoning) {
    details.push(`${reasoning} reasoning`);
  }
  return `${base} (${details.join(' · ')})`;
};

interface OrchestratorPaneProps {
  worktreeId: string;
  active: boolean;
  visible: boolean;
  paneId: string;
  onBootstrapped(): void;
  onUnbootstrapped(): void;
}

export const OrchestratorPane: React.FC<OrchestratorPaneProps> = ({
  worktreeId,
  active,
  visible,
  paneId,
  onBootstrapped,
  onUnbootstrapped
}) => {
  const status = useOrchestratorStatus(visible ? worktreeId : undefined);
  const orchestratorState = useOrchestratorWorktree(worktreeId);
  const {
    startRun,
    submitFollowUp,
    approveTask,
    commentOnTask,
    updateTask: updateTaskApi,
    startWorkers: startWorkersApi,
    configureWorkers: configureWorkersApi,
    stopRun: stopRunApi,
    openPath: openPathApi,
    readFile: readFileApi,
    refreshCollaboration,
    submitRefinement,
    acknowledgeCollaboration
  } = useOrchestratorStore();
  const run = orchestratorState?.run ?? null;
  const tasks = orchestratorState?.tasks ?? EMPTY_TASKS;
  const workers = orchestratorState?.workers ?? EMPTY_WORKERS;
  const conversations = orchestratorState?.conversations ?? [];
  const metadata = orchestratorState?.metadata;
  const collaboration = orchestratorState?.collaboration ?? null;

  type WorkerTypeSettings = { count: number; modelPriority: string[] };

  const normalizePriority = useCallback((input: string[] | undefined) => {
    const priority = [...(input?.filter(Boolean) ?? [])];
    if (priority.length === 0) {
      priority.push(AVAILABLE_MODELS[0]);
    }
    while (priority.length < MAX_WORKERS) {
      priority.push(priority[priority.length - 1] ?? AVAILABLE_MODELS[0]);
    }
    return priority.slice(0, MAX_WORKERS);
  }, []);

  const initialSettings = useMemo(() => {
    const map: Record<string, WorkerTypeSettings> = {};
    for (const definition of WORKER_TYPES) {
      const totalCount = definition.roles.reduce(
        (acc, role) => acc + (metadata?.workerCounts?.[role] ?? DEFAULT_COUNTS[role] ?? 0),
        0
      );
      const sourceRole = definition.roles[0];
      const basePriority = metadata?.modelPriority?.[sourceRole] ?? DEFAULT_PRIORITY[sourceRole] ?? AVAILABLE_MODELS;
      map[definition.id] = {
        count: Math.min(definition.maxWorkers, Math.max(0, totalCount)),
        modelPriority: normalizePriority(basePriority)
      };
    }
    return map;
  }, [metadata, normalizePriority]);

  const [workerTypeSettings, setWorkerTypeSettings] = useState<Record<string, WorkerTypeSettings>>(initialSettings);
  const [mode, setMode] = useState<OrchestratorRunMode>('implement_feature');
  const [bugHunterCount, setBugHunterCount] = useState<number>(BUG_HUNTER_DEFAULT);

  useEffect(() => {
    setWorkerTypeSettings(initialSettings);
  }, [initialSettings]);

  useEffect(() => {
    if (run) {
      return;
    }
    const analystDefinition = WORKER_TYPES.find((type) => type.id === 'analyst');
    if (!analystDefinition) {
      return;
    }
    const targetCount =
      mode === 'bug_hunt'
        ? clampBugHunterCount(bugHunterCount)
        : Math.min(analystDefinition.maxWorkers, Math.max(0, DEFAULT_ANALYST_COUNT));
    setWorkerTypeSettings((previous) => {
      const current = previous[analystDefinition.id] ?? {
        count: targetCount,
        modelPriority: normalizePriority(DEFAULT_PRIORITY[analystDefinition.roles[0]])
      };
      if (current.count === targetCount && previous[analystDefinition.id]) {
        return previous;
      }
      return {
        ...previous,
        [analystDefinition.id]: {
          ...current,
          count: targetCount
        }
      };
    });
  }, [bugHunterCount, mode, normalizePriority, run]);

  useEffect(() => {
    if (run?.mode === 'bug_hunt' && typeof run.bugHunterCount === 'number') {
      setBugHunterCount(clampBugHunterCount(run.bugHunterCount));
    }
  }, [run]);

  useEffect(() => {
    if (!run && mode !== 'bug_hunt') {
      setBugHunterCount(BUG_HUNTER_DEFAULT);
    }
  }, [mode, run]);
  const workerLogs = useOrchestratorWorkerLogs(worktreeId);
  const activity = orchestratorState?.activity ?? [];
  const agentGraph = useAgentGraph(worktreeId);
  const taskMap = useMemo(() => {
    const map = new Map<string, TaskRecord>();
    for (const task of tasks) {
      map.set(task.id, task);
    }
    return map;
  }, [tasks]);
  const analystTasks = useMemo(
    () =>
      tasks.filter((task) => task.kind === 'analysis' && (task.role === 'analyst_a' || task.role === 'analyst_b')),
    [tasks]
  );
  const peerReviewPending = useMemo(
    () =>
      tasks.some(
        (task) => task.kind === 'analysis_review' && task.status !== 'done' && task.status !== 'approved'
      ),
    [tasks]
  );
  const [description, setDescription] = useState('');
  const [autoStartWorkers, setAutoStartWorkers] = useState(true);
  const [followUpMessage, setFollowUpMessage] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  const [entryDetails, setEntryDetails] = useState('');
  const [entryDiff, setEntryDiff] = useState<string | null>(null);
  const [entryLoading, setEntryLoading] = useState(false);
  const [refinementAuthor, setRefinementAuthor] = useState('You');
  const [refinementRole, setRefinementRole] = useState<WorkerRole>('analyst_a');
  const [refinementSummary, setRefinementSummary] = useState('');
  const [refinementDetails, setRefinementDetails] = useState('');
  const [refinementPending, setRefinementPending] = useState(false);
  const [refinementError, setRefinementError] = useState<string | null>(null);
  const [ackBusyRole, setAckBusyRole] = useState<WorkerRole | null>(null);

  useEffect(() => {
    if (!collaboration || collaboration.timeline.length === 0) {
      if (selectedEntryId !== null) {
        setSelectedEntryId(null);
        setEntryDetails('');
        setEntryDiff(null);
      }
      return;
    }
    const currentExists = selectedEntryId
      ? collaboration.timeline.some((entry) => entry.id === selectedEntryId)
      : false;
    if (currentExists) {
      return;
    }
    const latest = [...collaboration.timeline].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    setSelectedEntryId(latest.id);
  }, [collaboration, selectedEntryId]);

  useEffect(() => {
    if (!collaboration || !selectedEntryId) {
      setEntryLoading(false);
      setEntryDetails('');
      setEntryDiff(null);
      return;
    }
    const entry = collaboration.timeline.find((item) => item.id === selectedEntryId);
    if (!entry) {
      setEntryLoading(false);
      setEntryDetails('');
      setEntryDiff(null);
      return;
    }
    const diffText = entry.diffArtifactId ? collaboration.diffs[entry.diffArtifactId]?.diffText ?? null : null;
    setEntryDiff(diffText);
    if (!entry.detailsPath) {
      setEntryDetails('');
      setEntryLoading(false);
      return;
    }
    let canceled = false;
    setEntryLoading(true);
    readFileApi(worktreeId, entry.detailsPath)
      .then((text) => {
        if (!canceled) {
          setEntryDetails(text ?? '');
        }
      })
      .catch((error) => {
        if (!canceled) {
          const message = error instanceof Error ? error.message : String(error);
          setEntryDetails(`Failed to load details: ${message}`);
        }
      })
      .finally(() => {
        if (!canceled) {
          setEntryLoading(false);
        }
      });
    return () => {
      canceled = true;
    };
  }, [collaboration, readFileApi, selectedEntryId, worktreeId]);
  const [logViewer, setLogViewer] = useState<{
    title: string;
    path: string;
    content: string;
  } | null>(null);
  const [logViewerLoading, setLogViewerLoading] = useState(false);
  const [logViewerError, setLogViewerError] = useState<string | null>(null);
  const [analystRebriefTask, setAnalystRebriefTask] = useState<TaskRecord | null>(null);
  const [analystRebriefPrompt, setAnalystRebriefPrompt] = useState('');
  const [analystRebriefSummary, setAnalystRebriefSummary] = useState<string | undefined>(undefined);
  const [analystRebriefDetails, setAnalystRebriefDetails] = useState<string | undefined>(undefined);
  const [analystRebriefOpen, setAnalystRebriefOpen] = useState(false);
  const [analystRebriefPending, setAnalystRebriefPending] = useState(false);
  const [analystRebriefError, setAnalystRebriefError] = useState<string | null>(null);
  const analystDismissedReasonsRef = useRef<Map<string, string>>(new Map());

  const openRelativePath = useCallback(
    async (relativePath: string) => {
      if (!relativePath || !openPathApi) {
        return;
      }
      try {
        const result = await openPathApi(worktreeId, relativePath);
        if (typeof result === 'string' && result.trim().length > 0) {
          setError(result.trim());
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [openPathApi, setError, worktreeId]
  );

  const handleOpenLog = useCallback(
    async (node: AgentGraphNodeView) => {
      if (!node.conversationPath) {
        setInfo('No log available for this worker yet.');
        return;
      }
      setLogViewer({ title: `${node.label} · Log`, path: node.conversationPath, content: '' });
      setLogViewerLoading(true);
      setLogViewerError(null);
      try {
        const contents = await readFileApi(worktreeId, node.conversationPath);
        setLogViewer({ title: `${node.label} · Log`, path: node.conversationPath, content: contents });
      } catch (cause) {
        setLogViewerError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setLogViewerLoading(false);
      }
    },
    [readFileApi, setInfo, worktreeId]
  );

  const handleCloseLog = useCallback(() => {
    setLogViewer(null);
    setLogViewerLoading(false);
    setLogViewerError(null);
  }, []);

  const handleAnalystModalClose = useCallback(() => {
    if (analystRebriefTask) {
      const reasonKey = `${analystRebriefTask.workerOutcome?.status ?? ''}|${analystRebriefTask.workerOutcome?.summary ?? ''}|${analystRebriefTask.workerOutcome?.details ?? ''}`;
      analystDismissedReasonsRef.current.set(analystRebriefTask.id, reasonKey);
    }
    setAnalystRebriefOpen(false);
    setAnalystRebriefTask(null);
    setAnalystRebriefError(null);
  }, [analystRebriefTask]);

  const handleAnalystModalSubmit = useCallback(async () => {
    if (!analystRebriefTask) {
      return;
    }
    if (!updateTaskApi) {
      setAnalystRebriefOpen(false);
      setAnalystRebriefTask(null);
      return;
    }
    setAnalystRebriefPending(true);
    setAnalystRebriefError(null);
    try {
      await updateTaskApi(worktreeId, {
        taskId: analystRebriefTask.id,
        prompt: analystRebriefPrompt
      });
      const reasonKey = `${analystRebriefTask.workerOutcome?.status ?? ''}|${analystRebriefTask.workerOutcome?.summary ?? ''}|${analystRebriefTask.workerOutcome?.details ?? ''}`;
      analystDismissedReasonsRef.current.set(analystRebriefTask.id, reasonKey);
      setAnalystRebriefOpen(false);
      setAnalystRebriefTask(null);
    } catch (error) {
      setAnalystRebriefError(error instanceof Error ? error.message : String(error));
    } finally {
      setAnalystRebriefPending(false);
    }
  }, [analystRebriefTask, analystRebriefPrompt, updateTaskApi, worktreeId]);

  const bootstrappedRef = useRef(false);

  useEffect(() => {
    if (status.ready) {
      if (!bootstrappedRef.current) {
        bootstrappedRef.current = true;
        onBootstrapped();
      }
    } else if (bootstrappedRef.current) {
      bootstrappedRef.current = false;
      onUnbootstrapped();
    }
  }, [onBootstrapped, onUnbootstrapped, status.ready]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setError(null);
    setInfo(null);
  }, [visible, run?.runId]);

  useEffect(() => {
    if (peerReviewPending || analystTasks.length === 0) {
      if (analystRebriefOpen) {
        setAnalystRebriefOpen(false);
      }
      setAnalystRebriefTask(null);
      return;
    }

    const needingInfo = analystTasks
      .filter((task) => task.workerOutcome?.status === 'changes_requested')
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const consensusReached = needingInfo.length > 0 && needingInfo.length === analystTasks.length;
    if (!consensusReached) {
      if (analystRebriefOpen) {
        setAnalystRebriefOpen(false);
      }
      setAnalystRebriefTask(null);
      return;
    }

    const activeIds = new Set(needingInfo.map((task) => task.id));
    for (const key of Array.from(analystDismissedReasonsRef.current.keys())) {
      if (!activeIds.has(key)) {
        analystDismissedReasonsRef.current.delete(key);
      }
    }

    const candidate = needingInfo[0];
    const reasonKey = `${candidate.workerOutcome?.status ?? ''}|${candidate.workerOutcome?.summary ?? ''}|${candidate.workerOutcome?.details ?? ''}`;
    const dismissedKey = analystDismissedReasonsRef.current.get(candidate.id);
    if (dismissedKey === reasonKey) {
      return;
    }
    if (
      analystRebriefOpen &&
      analystRebriefTask &&
      analystRebriefTask.id === candidate.id &&
      analystRebriefTask.updatedAt === candidate.updatedAt
    ) {
      return;
    }

    setAnalystRebriefTask(candidate);
    setAnalystRebriefPrompt(candidate.prompt ?? '');
    setAnalystRebriefSummary(candidate.workerOutcome?.summary);
    setAnalystRebriefDetails(candidate.workerOutcome?.details);
    setAnalystRebriefError(null);
    setAnalystRebriefPending(false);
    setAnalystRebriefOpen(true);
  }, [analystTasks, analystRebriefOpen, analystRebriefTask, peerReviewPending]);

  const analystRebriefPromptDirty = analystRebriefTask ? analystRebriefPrompt !== analystRebriefTask.prompt : false;
  const analystRebriefSaveDisabled =
    analystRebriefPending ||
    !analystRebriefTask ||
    analystRebriefPrompt.trim().length === 0 ||
    !analystRebriefPromptDirty;

  const groupedTasks = useMemo(() => {
    const byStatus = new Map<string, TaskRecord[]>();
    for (const task of tasks) {
      const bucket = byStatus.get(task.status) ?? [];
      bucket.push(task);
      byStatus.set(task.status, bucket);
    }
    return Array.from(byStatus.entries()).map(([statusLabel, entries]) => ({
      statusLabel,
      entries: entries.sort((a, b) => a.title.localeCompare(b.title))
    }));
  }, [tasks]);

  const sortedWorkers = useMemo(() => {
    return [...workers].sort((a, b) => a.role.localeCompare(b.role));
  }, [workers]);

  const activeWorkers = useMemo(() => {
    return sortedWorkers.filter((worker) => worker.state === 'working');
  }, [sortedWorkers]);

  const workerGroups = useMemo(() => {
    const groups = new Map<string, WorkerStatus[]>();
    for (const worker of activeWorkers) {
      const typeId = ROLE_TO_TYPE.get(worker.role)?.id ?? worker.role;
      const bucket = groups.get(typeId) ?? [];
      bucket.push(worker);
      groups.set(typeId, bucket);
    }
    return Array.from(groups.entries());
  }, [activeWorkers]);

  const selectedEntry = useMemo(() => {
    if (!collaboration || !selectedEntryId) {
      return null;
    }
    return collaboration.timeline.find((entry) => entry.id === selectedEntryId) ?? null;
  }, [collaboration, selectedEntryId]);

  const pendingRoles = useMemo(() => {
    if (!collaboration) {
      return [] as Array<{ role: WorkerRole; count: number }>;
    }
    const result: Array<{ role: WorkerRole; count: number }> = [];
    for (const [role, ack] of Object.entries(collaboration.acknowledgements) as Array<[
      WorkerRole,
      CollaborationAcknowledgements[WorkerRole]
    ]>) {
      if (ack && ack.pendingEntryIds.length > 0) {
        result.push({ role, count: ack.pendingEntryIds.length });
      }
    }
    return result;
  }, [collaboration]);

  const handleCountChange = useCallback((typeId: string, rawValue: number, maxWorkers: number) => {
    const normalized = Number.isFinite(rawValue)
      ? Math.min(maxWorkers, Math.max(0, Math.round(rawValue)))
      : 0;
    setWorkerTypeSettings((previous) => {
      const definition = WORKER_TYPES.find((type) => type.id === typeId);
      const current = previous[typeId] ?? {
        count: 0,
        modelPriority: normalizePriority(
          definition ? DEFAULT_PRIORITY[definition.roles[0]] : undefined
        )
      };
      if (current.count === normalized) {
        return previous;
      }
      return {
        ...previous,
        [typeId]: {
          ...current,
          count: normalized
        }
      };
    });
    if (typeId === 'analyst' && mode === 'bug_hunt') {
      setBugHunterCount(clampBugHunterCount(normalized));
    }
  }, [mode, normalizePriority]);

  const handleRefreshCollaboration = useCallback(() => {
    void refreshCollaboration(worktreeId);
  }, [refreshCollaboration, worktreeId]);

  const handleAcknowledgeRole = useCallback(
    async (role: WorkerRole) => {
      if (!collaboration) {
        return;
      }
      const ack = collaboration.acknowledgements[role];
      if (!ack || ack.pendingEntryIds.length === 0) {
        return;
      }
      setAckBusyRole(role);
      setInfo(null);
      setError(null);
      try {
        await acknowledgeCollaboration(worktreeId, { role, entryIds: ack.pendingEntryIds });
        setInfo(`${ROLE_TO_TYPE.get(role)?.label ?? role} cleared ${ack.pendingEntryIds.length} pending update(s).`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setError(`Failed to acknowledge entries: ${message}`);
      } finally {
        setAckBusyRole(null);
      }
    },
    [acknowledgeCollaboration, collaboration, worktreeId]
  );

  const handleSubmitRefinement = useCallback(
    async () => {
      if (!selectedEntry) {
        setRefinementError('Select a timeline entry to refine.');
        return;
      }
      if (!refinementSummary.trim() && !refinementDetails.trim()) {
        setRefinementError('Provide at least a summary or details for the refinement.');
        return;
      }
      setRefinementPending(true);
      setRefinementError(null);
      try {
        const entry = await submitRefinement(worktreeId, {
          baseEntryId: selectedEntry.id,
          author: refinementAuthor.trim() || 'analyst',
          role: refinementRole,
          summary: refinementSummary.trim() || 'Refinement',
          details: refinementDetails.trim() || undefined
        });
        if (entry && entry.id) {
          setSelectedEntryId(entry.id);
        }
        setRefinementSummary('');
        setRefinementDetails('');
        setInfo('Refinement submitted.');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setRefinementError(message);
      } finally {
        setRefinementPending(false);
      }
    },
    [refinementAuthor, refinementDetails, refinementRole, refinementSummary, selectedEntry, submitRefinement, worktreeId]
  );

  const handleModelPriorityChange = useCallback((typeId: string, index: number, model: string) => {
    setWorkerTypeSettings((previous) => {
      const definition = WORKER_TYPES.find((type) => type.id === typeId);
      const current = previous[typeId] ?? {
        count: 0,
        modelPriority: normalizePriority(
          definition ? DEFAULT_PRIORITY[definition.roles[0]] : undefined
        )
      };
      const nextPriority = current.modelPriority.slice(0, MAX_WORKERS);
      if (nextPriority[index] === model) {
        return previous;
      }
      while (nextPriority.length < MAX_WORKERS) {
        nextPriority.push(AVAILABLE_MODELS[Math.min(nextPriority.length, AVAILABLE_MODELS.length - 1)]);
      }
      nextPriority[index] = model;
      return {
        ...previous,
        [typeId]: {
          ...current,
          modelPriority: nextPriority
        }
      };
    });
  }, [normalizePriority]);

const buildConfigPayload = useCallback((): WorkerSpawnConfig[] => {
    const configs: WorkerSpawnConfig[] = [];
    for (const definition of WORKER_TYPES) {
      const settings = workerTypeSettings[definition.id] ?? {
        count: Math.min(definition.maxWorkers, 0),
        modelPriority: normalizePriority(DEFAULT_PRIORITY[definition.roles[0]])
      };
      const normalizedPriority = normalizePriority(settings.modelPriority);
      const allocations = definition.roles.map(() => 0);
      let remaining = Math.min(definition.maxWorkers, Math.max(0, settings.count));
      let index = 0;
      while (remaining > 0 && definition.roles.length > 0) {
        if (allocations[index] < MAX_WORKERS) {
          allocations[index] += 1;
          remaining -= 1;
        }
        index = (index + 1) % definition.roles.length;
      }
      definition.roles.forEach((role, roleIndex) => {
        configs.push({
          role,
          count: allocations[roleIndex],
          modelPriority: normalizedPriority
        });
      });
    }
    return configs;
}, [normalizePriority, workerTypeSettings]);

  const totalConfiguredAnalysts = useMemo(() => {
    const analystSettings = workerTypeSettings.analyst;
    return clampBugHunterCount(analystSettings?.count ?? DEFAULT_ANALYST_COUNT);
  }, [workerTypeSettings]);

  useEffect(() => {
    if (!run && mode === 'bug_hunt') {
      setBugHunterCount(totalConfiguredAnalysts);
    }
  }, [mode, run, totalConfiguredAnalysts]);

  const handleStart = useCallback(async () => {
    if (!description.trim()) {
      setError('Describe the task before starting a run.');
      return;
    }
    const normalizedBugHunters = clampBugHunterCount(bugHunterCount);
    const configs = buildConfigPayload();
    const initialWorkerCounts = configs.reduce((acc, config) => {
      acc[config.role] = config.count;
      return acc;
    }, {} as Partial<Record<WorkerRole, number>>);
    const payload: OrchestratorBriefingInput = {
      description: description.trim(),
      autoStartWorkers: false,
      mode,
      bugHunterCount: mode === 'bug_hunt' ? normalizedBugHunters : undefined,
      initialWorkerCounts
    };
    setPending(true);
    setError(null);
    setInfo(null);
    try {
      await startRun(worktreeId, payload);
      await configureWorkersApi(worktreeId, configs);
      if (autoStartWorkers) {
        await startWorkersApi(worktreeId, configs);
        setInfo('Run seeded and workers launching.');
      } else {
        setInfo('Run seeded. Launch workers below when ready.');
      }
      setDescription('');
      setMode('implement_feature');
      setBugHunterCount(BUG_HUNTER_DEFAULT);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }, [autoStartWorkers, bugHunterCount, buildConfigPayload, configureWorkersApi, description, mode, startRun, startWorkersApi, worktreeId]);

  const handleFollowUp = useCallback(async () => {
    if (!followUpMessage.trim()) {
      setError('Provide follow-up guidance before submitting.');
      return;
    }
    const payload: OrchestratorFollowUpInput = {
      description: followUpMessage.trim(),
      guidance: undefined
    };
    setPending(true);
    setError(null);
    setInfo(null);
    try {
      await submitFollowUp(worktreeId, payload);
      setInfo('Follow-up sent to task implementer.');
      setFollowUpMessage('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }, [followUpMessage, submitFollowUp, worktreeId]);

  const handleApproveTask = useCallback(
    async (taskId: string) => {
      const approver = window.prompt('Approve task as (role name)', 'reviewer');
      if (!approver) {
        return;
      }
      setPending(true);
      setError(null);
      setInfo(null);
      try {
        await approveTask(worktreeId, taskId, approver.trim());
        setInfo(`Approved task ${taskId} as ${approver.trim()}`);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setPending(false);
      }
    },
    [approveTask, worktreeId]
  );

  const handleCommentTask = useCallback(
    async (taskId: string) => {
      const author = window.prompt('Comment author', 'reviewer');
      if (!author) {
        return;
      }
      const message = window.prompt('Comment body');
      if (!message || !message.trim()) {
        return;
      }
      setPending(true);
      setError(null);
      setInfo(null);
      try {
        await commentOnTask(worktreeId, {
          taskId,
          author: author.trim(),
          message: message.trim()
        });
        setInfo(`Comment sent to task ${taskId}`);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setPending(false);
      }
    },
    [commentOnTask, worktreeId]
  );

  const handleStopRun = useCallback(async () => {
    setPending(true);
    setError(null);
    try {
      await stopRunApi(worktreeId);
      setInfo('Task implementer run stopped.');
      setFollowUpMessage('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }, [stopRunApi, worktreeId]);

  const renderTasks = () => {
    if (groupedTasks.length === 0) {
      return <p className="orchestrator-pane__empty">No tasks detected yet.</p>;
    }
    return groupedTasks.map((group) => (
      <section key={group.statusLabel} className="orchestrator-pane__section">
        <h3>{group.statusLabel.replace(/_/g, ' ')}</h3>
        <ul className="orchestrator-pane__list">
          {group.entries.map((task) => {
            const waitingOn = (task.dependsOn ?? []).filter((dependencyId) => {
              const dependency = taskMap.get(dependencyId);
              if (!dependency) {
                return true;
              }
              return dependency.status !== 'done' && dependency.status !== 'approved';
            });
            const reviewTarget = task.peerReview ? taskMap.get(task.peerReview.targetTaskId) : undefined;
            const artifactPaths = (task.artifacts ?? []).filter((artifact) => Boolean(artifact));
            const quickOpenTargets: Array<{ key: string; label: string; path: string }> = [];
            for (const artifact of artifactPaths) {
              const label = formatFileLabel(artifact);
              quickOpenTargets.push({
                key: `artifact-${task.id}-${artifact}`,
                label,
                path: artifact
              });
            }
            if (task.conversationPath) {
              quickOpenTargets.push({
                key: `conversation-${task.id}`,
                label: 'Conversation log',
                path: task.conversationPath
              });
            }
            return (
              <li key={task.id}>
                <div className="orchestrator-pane__task" data-status={task.status}>
                  <div>
                    <strong>{task.title}</strong>
                    <span className="orchestrator-pane__meta">[{task.role}]</span>
                  </div>
                  {task.peerReview ? (
                    <div className="orchestrator-pane__meta orchestrator-pane__meta--muted">
                      Reviewing {reviewTarget ? reviewTarget.title : task.peerReview.targetTaskId}
                    </div>
                  ) : null}
                  <div className="orchestrator-pane__meta orchestrator-pane__meta--muted">
                    {task.prompt ? task.prompt.slice(0, 160) : 'No prompt available'}
                  </div>
                  {quickOpenTargets.length > 0 ? (
                    <div className="orchestrator-pane__artifact-row">
                      {quickOpenTargets.map((target) => (
                        <button
                          key={target.key}
                          type="button"
                          className="orchestrator-pane__artifact-button"
                          onClick={() => void openRelativePath(target.path)}
                          title={target.path}
                        >
                          {target.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {waitingOn.length > 0 ? (
                    <div className="orchestrator-pane__meta orchestrator-pane__meta--warning">
                      Waiting on {waitingOn.map((id) => taskMap.get(id)?.title ?? id).join(', ')}
                    </div>
                  ) : null}
                  {task.approvalsRequired > 0 ? (
                    <div className="orchestrator-pane__meta">
                      Approvals {task.approvals.length}/{task.approvalsRequired}
                      {task.approvals.length > 0 ? ` (${task.approvals.join(', ')})` : ''}
                    </div>
                  ) : null}
                  <div className="orchestrator-pane__actions-row">
                    {task.approvalsRequired > task.approvals.length ? (
                      <button
                        type="button"
                        className="orchestrator-pane__approve"
                        onClick={() => handleApproveTask(task.id)}
                        disabled={pending}
                      >
                        Approve…
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="orchestrator-pane__comment"
                      onClick={() => handleCommentTask(task.id)}
                      disabled={pending}
                    >
                      Comment…
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    ));
  };

  const renderConversations = () => {
    if (conversations.length === 0) {
      return null;
    }
    const latest = conversations
      .slice()
      .sort((a, b) => (a.createdAt > b.createdAt ? -1 : 1))
      .slice(0, 8);
    return (
      <section className="orchestrator-pane__section">
        <h3>Recent Comments</h3>
        <ul className="orchestrator-pane__list orchestrator-pane__list--conversations">
          {latest.map((entry: ConversationEntry) => {
            const conversationTask = taskMap.get(entry.taskId);
            const conversationPath = conversationTask?.conversationPath;
            return (
              <li key={entry.id}>
                <div className="orchestrator-pane__conversation">
                  <div className="orchestrator-pane__conversation-header">
                    <div>
                      <strong>{entry.author}</strong>
                      <span className="orchestrator-pane__meta">on task {entry.taskId}</span>
                    </div>
                    {conversationPath ? (
                      <button
                        type="button"
                        className="orchestrator-pane__artifact-button orchestrator-pane__artifact-button--small"
                        onClick={() => void openRelativePath(conversationPath)}
                        title={conversationPath}
                      >
                        Open log
                      </button>
                    ) : null}
                  </div>
                  <div className="orchestrator-pane__meta">{new Date(entry.createdAt).toLocaleString()}</div>
                  <p>{entry.message}</p>
                </div>
              </li>
            );
          })}
        </ul>
      </section>
    );
  };

  const renderWorkers = () => {
    if (activeWorkers.length === 0) {
      return null;
    }
    return (
      <section className="orchestrator-pane__card orchestrator-pane__card--activity">
        <h3>Active agents</h3>
        <div className="orchestrator-pane__worker-activity">
          {workerGroups.map(([typeId, group]) => {
            const definition = WORKER_TYPES.find((type) => type.id === typeId);
            const label = definition?.label ?? typeId;
            return (
              <div key={typeId} className="orchestrator-pane__worker-group">
                <header className="orchestrator-pane__worker-group-header">
                  <div>
                    <strong>{label}</strong>
                    <span className="orchestrator-pane__meta">{group.length} active</span>
                  </div>
                  <span className="orchestrator-pane__meta">
                    Roles: {definition ? definition.roles.join(', ') : group.map((worker) => worker.role).join(', ')}
                  </span>
                </header>
                <ul className="orchestrator-pane__worker-list">
                  {group.map((worker) => {
                    const log = workerLogs[worker.id] ?? worker.logTail ?? '';
                    const workerLabel = formatWorkerLabel(worker);
                    const task = worker.taskId ? taskMap.get(worker.taskId) : undefined;
                    const taskTitle = worker.taskId
                      ? task?.title ?? `Task ${worker.taskId}`
                      : 'No task assigned';
                    const taskSummary = task?.prompt ? task.prompt.slice(0, 160) : null;
                    const workerArtifacts = (task?.artifacts ?? []).filter(Boolean);
                    const conversationPath = task?.conversationPath;
                    return (
                      <li key={worker.id}>
                        <div className="orchestrator-pane__worker" data-state={worker.state}>
                          <div className="orchestrator-pane__worker-header">
                            <strong>{workerLabel}</strong>
                            <span className="orchestrator-pane__chip">{worker.state.replace(/_/g, ' ')}</span>
                          </div>
                          <div className="orchestrator-pane__meta">Last heartbeat {formatRelativeTime(worker.lastHeartbeatAt)}</div>
                          <div className="orchestrator-pane__meta">
                            Working on: {taskTitle}
                            {worker.pid ? ` · PID ${worker.pid}` : ''}
                          </div>
                          {taskSummary ? (
                            <div className="orchestrator-pane__meta orchestrator-pane__meta--muted">{taskSummary}</div>
                          ) : null}
                          {worker.description ? (
                            <div className="orchestrator-pane__meta orchestrator-pane__meta--emphasis">{worker.description}</div>
                          ) : null}
                          {workerArtifacts.length > 0 || conversationPath ? (
                            <div className="orchestrator-pane__artifact-row">
                              {workerArtifacts.map((artifact) => (
                                <button
                                  key={`${worker.id}-${artifact}`}
                                  type="button"
                                  className="orchestrator-pane__artifact-button orchestrator-pane__artifact-button--small"
                                  onClick={() => void openRelativePath(artifact)}
                                  title={artifact}
                                >
                                  {formatFileLabel(artifact)}
                                </button>
                              ))}
                              {conversationPath ? (
                                <button
                                  type="button"
                                  className="orchestrator-pane__artifact-button orchestrator-pane__artifact-button--small"
                                  onClick={() => void openRelativePath(conversationPath)}
                                  title={conversationPath}
                                >
                                  Conversation
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                          {log ? <pre className="orchestrator-pane__log">{log}</pre> : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      </section>
    );
  };

  const renderActivityLog = () => {
    const recent = activity.slice(-25).reverse();
    return (
      <section className="orchestrator-pane__card orchestrator-pane__card--activity">
        <h3>Activity</h3>
        {recent.length === 0 ? (
          <p className="orchestrator-pane__empty">No activity yet.</p>
        ) : (
          <ul className="orchestrator-pane__activity-list">
            {recent.map((entry) => (
              <li key={entry.id}>
                <div className="orchestrator-pane__activity-row">
                  <span className="orchestrator-pane__activity-timestamp">{formatRelativeTime(entry.occurredAt)}</span>
                  <span className="orchestrator-pane__activity-kind">[{entry.kind}]</span>
                  <span className="orchestrator-pane__activity-message">{entry.message}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    );
  };

  return (
    <div className="orchestrator-pane" data-active={active} data-visible={visible}>
      <div className="orchestrator-pane__layout">
        <header className="orchestrator-pane__header">
          <h2>Task Implementer</h2>
          {status.error ? <p className="orchestrator-pane__error">{status.error}</p> : null}
          {error ? <p className="orchestrator-pane__error">{error}</p> : null}
          {info ? <p className="orchestrator-pane__info">{info}</p> : null}
        </header>

        {!status.ready ? (
          <div className="orchestrator-pane__empty">Loading implementer state…</div>
        ) : run ? (
          <div className="orchestrator-pane__content">
            {GRAPH_ISOLATION_MODE ? null : (
              <section className="orchestrator-pane__card orchestrator-pane__card--summary">
                <div className="orchestrator-pane__section-header">
                  <h3>Current run</h3>
                  <button
                    type="button"
                    className="orchestrator-pane__ghost-button"
                    onClick={handleStopRun}
                    disabled={pending}
                  >
                    Stop run
                  </button>
                </div>
                <dl className="orchestrator-pane__summary">
                  <div>
                    <dt>Run ID</dt>
                    <dd>{run.runId}</dd>
                  </div>
                  <div>
                    <dt>Status</dt>
                    <dd>{run.status}</dd>
                  </div>
                  <div>
                    <dt>Mode</dt>
                    <dd>{formatModeLabel(run.mode)}</dd>
                  </div>
                  {run.mode === 'bug_hunt' && run.bugHunterCount ? (
                    <div>
                      <dt>Bug hunters</dt>
                      <dd>{run.bugHunterCount}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>Last activity</dt>
                    <dd>{formatRelativeTime(status.lastEventAt)}</dd>
                  </div>
                  <div>
                    <dt>Active workers</dt>
                    <dd>{activeWorkers.length}</dd>
                  </div>
                  <div>
                    <dt>Implementer lock</dt>
                    <dd>{metadata?.implementerLockHeldBy ? `held by ${metadata.implementerLockHeldBy}` : 'idle'}</dd>
                  </div>
                  <div>
                    <dt>Description</dt>
                    <dd>{run.description}</dd>
                  </div>
                  {run.guidance ? (
                    <div>
                      <dt>Guidance</dt>
                      <dd>{run.guidance}</dd>
                    </div>
                  ) : null}
                </dl>
              </section>
            )}

            {agentGraph.nodes.length > 0 ? (
              <section className="orchestrator-pane__card orchestrator-pane__card--graph">
                <div className="orchestrator-pane__section-header">
                  <h3>Workflow</h3>
                  <div className="agent-flow__legend">
                    <span className="agent-flow__legend-item agent-flow__legend-item--active">Active</span>
                    <span className="agent-flow__legend-item agent-flow__legend-item--pending">Pending</span>
                    <span className="agent-flow__legend-item agent-flow__legend-item--done">Done</span>
                    <span className="agent-flow__legend-item agent-flow__legend-item--error">Needs attention</span>
                  </div>
                  {GRAPH_ISOLATION_MODE ? (
                    <button
                      type="button"
                      className="orchestrator-pane__ghost-button"
                      onClick={handleStopRun}
                      disabled={pending}
                    >
                      Stop run
                    </button>
                  ) : null}
                </div>
                <AgentFlowGraph
                  nodes={agentGraph.nodes}
                  edges={agentGraph.edges}
                  onOpenArtifact={(path) => void openRelativePath(path)}
                  onOpenLog={(node) => void handleOpenLog(node)}
                  visible={visible}
                />
              </section>
            ) : null}

            {GRAPH_ISOLATION_MODE ? null : (
              <>
                {collaboration ? (
                  <section className="orchestrator-pane__card orchestrator-pane__card--collaboration">
                    <div className="orchestrator-pane__section-header">
                      <h3>Collaboration</h3>
                      <div className="orchestrator-pane__actions">
                        <button
                          type="button"
                          className="orchestrator-pane__ghost-button"
                          onClick={handleRefreshCollaboration}
                          disabled={pending}
                        >
                          Refresh
                        </button>
                      </div>
                    </div>
                    <ConsensusStatusPanel signal={collaboration.consensus} />
                    {pendingRoles.length > 0 ? (
                      <div className="collaboration-acks">
                        <h4>Pending acknowledgements</h4>
                        <ul>
                          {pendingRoles.map(({ role, count }) => (
                            <li key={role}>
                              <span>{ROLE_TO_TYPE.get(role)?.label ?? role}: {count}</span>
                              <button
                                type="button"
                                onClick={() => void handleAcknowledgeRole(role)}
                                disabled={ackBusyRole === role || pending}
                              >
                                {ackBusyRole === role ? 'Updating…' : 'Acknowledge all'}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : (
                      <p className="collaboration-acks__clear">Everyone is up to date.</p>
                    )}
                    <div className="collaboration-grid">
                      <div className="collaboration-grid__timeline">
                        <CollaborationTimeline
                          entries={collaboration.timeline}
                          acknowledgements={collaboration.acknowledgements}
                          selectedEntryId={selectedEntryId}
                          onSelect={(entry) => {
                            setSelectedEntryId(entry.id);
                          }}
                        />
                      </div>
                      <div className="collaboration-grid__details">
                        {selectedEntry ? (
                          <>
                            <h4 className="collaboration-details__title">{selectedEntry.summary}</h4>
                            <dl className="collaboration-details__meta">
                              <div>
                                <dt>Author</dt>
                                <dd>{selectedEntry.author}</dd>
                              </div>
                              <div>
                                <dt>Role</dt>
                                <dd>{ROLE_TO_TYPE.get(selectedEntry.role)?.label ?? selectedEntry.role}</dd>
                              </div>
                              <div>
                                <dt>Created</dt>
                                <dd>{formatRelativeTime(selectedEntry.createdAt)}</dd>
                              </div>
                              {selectedEntry.refinementOf ? (
                                <div>
                                  <dt>Refines</dt>
                                  <dd>{selectedEntry.refinementOf.sourceEntryId}</dd>
                                </div>
                              ) : null}
                            </dl>
                            <section className="collaboration-details__body">
                              <h5>Details</h5>
                              {entryLoading ? (
                                <p>Loading entry…</p>
                              ) : entryDetails ? (
                                <pre className="collaboration-details__content">{entryDetails}</pre>
                              ) : (
                                <p>No additional details provided.</p>
                              )}
                            </section>
                            {entryDiff ? (
                              <section className="collaboration-details__diff">
                                <h5>Diff</h5>
                                <pre className="collaboration-details__diff-content">{entryDiff}</pre>
                              </section>
                            ) : null}
                          </>
                        ) : (
                          <p className="collaboration-timeline__empty">Select a timeline entry to inspect details.</p>
                        )}
                        <section className="collaboration-refinement">
                          <h4>Refine selected entry</h4>
                          <label>
                            Author
                            <input
                              type="text"
                              value={refinementAuthor}
                              onChange={(event) => setRefinementAuthor(event.target.value)}
                              placeholder="Who is submitting this refinement?"
                            />
                          </label>
                          <label>
                            Role
                            <select
                              value={refinementRole}
                              onChange={(event) => setRefinementRole(event.target.value as WorkerRole)}
                            >
                              {COLLAB_ROLES.map((role) => (
                                <option key={role} value={role}>
                                  {ROLE_TO_TYPE.get(role)?.label ?? role}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            Summary
                            <input
                              type="text"
                              value={refinementSummary}
                              onChange={(event) => setRefinementSummary(event.target.value)}
                              placeholder="One-line summary"
                            />
                          </label>
                          <label>
                            Details
                            <textarea
                              rows={4}
                              value={refinementDetails}
                              onChange={(event) => setRefinementDetails(event.target.value)}
                              placeholder="Outline the refinement or annotation"
                            />
                          </label>
                          {refinementError ? (
                            <p className="orchestrator-pane__error orchestrator-pane__error--inline">{refinementError}</p>
                          ) : null}
                          <div className="orchestrator-pane__actions">
                            <button
                              type="button"
                              onClick={() => void handleSubmitRefinement()}
                              disabled={refinementPending || !selectedEntry}
                            >
                              {refinementPending ? 'Submitting…' : 'Submit refinement'}
                            </button>
                          </div>
                        </section>
                      </div>
                    </div>
                  </section>
                ) : null}
                {renderWorkers()}
                {renderTasks()}
                {renderConversations()}
                {renderActivityLog()}

                <section className="orchestrator-pane__section">
                  <h3>Follow-up</h3>
                  <textarea
                    rows={3}
                    placeholder="Share follow-up instructions or clarifications"
                    value={followUpMessage}
                    onChange={(event) => setFollowUpMessage(event.target.value)}
                    disabled={pending}
                  />
                  <div className="orchestrator-pane__actions">
                    <button type="button" onClick={handleFollowUp} disabled={pending || !followUpMessage.trim()}>
                      Send follow-up
                    </button>
                  </div>
                </section>
              </>
            )}
          </div>
        ) : (
          <div className="orchestrator-pane__content">
            <section className="orchestrator-pane__card orchestrator-pane__card--form">
              <h3>Kick off a new orchestrator run</h3>
              <label className="orchestrator-pane__label" htmlFor={`orchestrator-mode-${paneId}`}>
                Mode
              </label>
              <select
                id={`orchestrator-mode-${paneId}`}
                value={mode}
                onChange={(event) => {
                  const nextMode = event.target.value as OrchestratorRunMode;
                  setMode(nextMode);
                  if (nextMode === 'bug_hunt') {
                    setBugHunterCount(totalConfiguredAnalysts);
                  } else {
                    setBugHunterCount(BUG_HUNTER_DEFAULT);
                  }
                }}
                disabled={pending}
              >
                <option value="implement_feature">Implement feature</option>
                <option value="bug_hunt">Bug hunt</option>
              </select>
              {mode === 'bug_hunt' ? (
                <div className="orchestrator-pane__meta">
                  <label className="orchestrator-pane__label" htmlFor={`orchestrator-bughunters-${paneId}`}>
                    Bug hunters
                  </label>
                  <input
                    id={`orchestrator-bughunters-${paneId}`}
                    type="number"
                    min={BUG_HUNTER_MIN}
                    max={BUG_HUNTER_MAX}
                    value={bugHunterCount}
                    onChange={(event) => setBugHunterCount(clampBugHunterCount(Number.parseInt(event.target.value, 10)))}
                    disabled={pending}
                  />
                  <p className="orchestrator-pane__meta orchestrator-pane__meta--muted">
                    Assigns dedicated bug hunters to triage, explain, and fix the issue. ({BUG_HUNTER_MIN}–{BUG_HUNTER_MAX})
                  </p>
                </div>
              ) : null}
              <label className="orchestrator-pane__label" htmlFor={`orchestrator-brief-${paneId}`}>
                Task briefing
              </label>
              <textarea
                id={`orchestrator-brief-${paneId}`}
                rows={10}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Describe the task, desired deliverables, and any key constraints"
                className="orchestrator-pane__textarea"
                disabled={pending}
              />
              <div className="orchestrator-pane__worker-config">
                <h4>Worker configuration</h4>
                <div className="orchestrator-pane__worker-grid">
                  {WORKER_TYPES.map((type) => {
                    const settings = workerTypeSettings[type.id] ?? {
                      count: 0,
                      modelPriority: normalizePriority(DEFAULT_PRIORITY[type.roles[0]])
                    };
                    return (
                      <div key={type.id} className="orchestrator-pane__worker-config-card">
                        <header className="orchestrator-pane__worker-config-header">
                          <div>
                            <strong>{type.label}</strong>
                            <span className="orchestrator-pane__meta">roles: {type.roles.join(', ')}</span>
                          </div>
                    <label className="orchestrator-pane__count-input">
                      <span>Workers</span>
                      <select
                        value={settings.count}
                        onChange={(event) => handleCountChange(type.id, Number.parseInt(event.target.value, 10), type.maxWorkers)}
                        disabled={pending}
                      >
                        {Array.from({ length: type.maxWorkers + 1 }, (_, value) => (
                          <option key={`${type.id}-count-${value}`} value={value}>
                            {value}
                          </option>
                        ))}
                      </select>
                    </label>
                        </header>
                        <div className="orchestrator-pane__priority-grid">
                          {Array.from({ length: MAX_WORKERS }, (_, index) => {
                            const fallbackPriority = normalizePriority(DEFAULT_PRIORITY[type.roles[0]]);
                            const value =
                              settings.modelPriority[index] ??
                              fallbackPriority[index] ??
                              AVAILABLE_MODELS[Math.min(index, AVAILABLE_MODELS.length - 1)];
                            return (
                              <label key={`${type.id}-model-${index}`} className="orchestrator-pane__priority-select">
                                <span>Priority {index + 1}</span>
                        <select
                          value={value}
                          onChange={(event) => handleModelPriorityChange(type.id, index, event.target.value)}
                          disabled={pending}
                        >
                                  {AVAILABLE_MODELS.map((model) => (
                                    <option key={`${type.id}-model-option-${index}-${model}`} value={model}>
                                      {model}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
              <div className="orchestrator-pane__form-footer">
                <label className="orchestrator-pane__checkbox">
                  <input
                    type="checkbox"
                    checked={autoStartWorkers}
                    onChange={(event) => setAutoStartWorkers(event.target.checked)}
                    disabled={pending}
                  />
                  Auto-start workers once tasks are seeded
                </label>
                <button type="button" onClick={handleStart} disabled={pending || !description.trim()}>
                  Start orchestrator run
                </button>
              </div>
            </section>
          </div>
        )}
      </div>
      {analystRebriefOpen && analystRebriefTask ? (
        <div className="modal-backdrop">
          <div className="modal orchestrator-pane__rebrief-modal">
            <header className="orchestrator-pane__rebrief-header">
              <div>
                <h3>Analyst needs more information</h3>
                <p className="orchestrator-pane__meta orchestrator-pane__meta--muted">{analystRebriefTask.title}</p>
              </div>
              <button type="button" className="orchestrator-pane__ghost-button" onClick={handleAnalystModalClose} disabled={analystRebriefPending}>
                Close
              </button>
            </header>
            <div className="orchestrator-pane__rebrief-body">
              <section className="orchestrator-pane__rebrief-reason">
                <h4>Why they asked for changes</h4>
                {analystRebriefSummary ? (
                  <p className="orchestrator-pane__rebrief-summary">{analystRebriefSummary}</p>
                ) : null}
                {analystRebriefDetails ? (
                  <pre className="orchestrator-pane__rebrief-details">{analystRebriefDetails}</pre>
                ) : (
                  <p className="orchestrator-pane__meta orchestrator-pane__meta--muted">No additional details provided.</p>
                )}
              </section>
              <label className="orchestrator-pane__label" htmlFor="analyst-rebrief-prompt">
                Update the analyst briefing
              </label>
              <textarea
                id="analyst-rebrief-prompt"
                className="orchestrator-pane__textarea orchestrator-pane__textarea--rebrief"
                rows={12}
                value={analystRebriefPrompt}
                onChange={(event) => setAnalystRebriefPrompt(event.target.value)}
                disabled={analystRebriefPending}
              />
              {analystRebriefError ? (
                <p className="orchestrator-pane__error">{analystRebriefError}</p>
              ) : null}
            </div>
            <footer className="orchestrator-pane__rebrief-footer">
              <button type="button" className="orchestrator-pane__ghost-button" onClick={handleAnalystModalClose} disabled={analystRebriefPending}>
                Cancel
              </button>
              <button
                type="button"
                className="orchestrator-pane__primary-button"
                onClick={handleAnalystModalSubmit}
                disabled={analystRebriefSaveDisabled}
              >
                {analystRebriefPending ? 'Saving…' : 'Save briefing'}
              </button>
            </footer>
          </div>
        </div>
      ) : null}
      {logViewer ? (
        <div className="modal-backdrop">
          <div className="modal orchestrator-pane__log-modal">
            <header className="orchestrator-pane__log-modal-header">
              <div>
                <h3>{logViewer.title}</h3>
                <p className="orchestrator-pane__meta orchestrator-pane__meta--muted">{logViewer.path}</p>
              </div>
              <button type="button" className="orchestrator-pane__ghost-button" onClick={handleCloseLog}>
                Close
              </button>
            </header>
            <div className="orchestrator-pane__log-modal-body">
              {logViewerLoading ? (
                <p className="orchestrator-pane__meta">Loading log…</p>
              ) : logViewerError ? (
                <p className="orchestrator-pane__error">{logViewerError}</p>
              ) : logViewer.content.trim().length === 0 ? (
                <p className="orchestrator-pane__meta">No log content available yet.</p>
              ) : (
                <pre className="orchestrator-pane__log-modal-content">{logViewer.content}</pre>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
};
