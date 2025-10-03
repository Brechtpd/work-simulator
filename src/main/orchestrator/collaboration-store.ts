import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  CollaborationAcknowledgementInput,
  CollaborationAcknowledgements,
  CollaborationEntry,
  CollaborationRefinementInput,
  CollaborationSnapshot,
  ConsensusSignal,
  DiffArtifact,
  RefinementLink,
  TaskRecord,
  WorkerRole
} from '@shared/orchestrator';

const ALL_COLLAB_ROLES: WorkerRole[] = [
  'analyst_a',
  'analyst_b',
  'consensus_builder',
  'implementer',
  'tester',
  'reviewer',
  'splitter'
];

interface TaskSnapshot {
  summary?: string;
  details?: string;
  latestEntryId?: string;
  status?: string;
}

interface CollaborationRunState {
  worktreeId: string;
  runId: string;
  runRoot: string;
  collaborationRoot: string;
  timeline: CollaborationEntry[];
  diffs: Record<string, DiffArtifact>;
  acknowledgements: CollaborationAcknowledgements;
  consensus: ConsensusSignal;
  lastUpdatedAt: string;
  taskSnapshots: Map<string, TaskSnapshot>;
}

interface PersistedState {
  timeline: CollaborationEntry[];
  diffs: Record<string, DiffArtifact>;
  acknowledgements: CollaborationAcknowledgements;
  consensus: ConsensusSignal;
  lastUpdatedAt: string;
}

const ensurePosix = (value: string): string => value.replace(/\\/g, '/');

const DEFAULT_CONSENSUS: ConsensusSignal = {
  status: 'pending',
  unresolved: [],
  updatedAt: new Date(0).toISOString()
};

export class CollaborationStore {
  private readonly runs = new Map<string, CollaborationRunState>();

  async bootstrapRun(params: { worktreeId: string; runId: string; runRoot: string }): Promise<CollaborationRunState> {
    const key = params.worktreeId;
    const collaborationRoot = path.join(params.runRoot, 'collaboration');
    const existing = this.runs.get(key);
    if (existing && existing.runId === params.runId) {
      existing.runRoot = params.runRoot;
      existing.collaborationRoot = collaborationRoot;
      return existing;
    }
    const loaded = await this.loadState(params.worktreeId, params.runId, params.runRoot, collaborationRoot);
    this.runs.set(key, loaded);
    return loaded;
  }

  getSnapshot(worktreeId: string): CollaborationSnapshot | null {
    const state = this.runs.get(worktreeId);
    if (!state) {
      return null;
    }
    return this.toSnapshot(state);
  }

  async syncRun(params: {
    worktreeId: string;
    runId: string;
    runRoot: string;
    tasks: TaskRecord[];
  }): Promise<CollaborationSnapshot | null> {
    const state = await this.bootstrapRun({
      worktreeId: params.worktreeId,
      runId: params.runId,
      runRoot: params.runRoot
    });
    let mutated = false;
    for (const task of params.tasks) {
      if (await this.recordTaskContribution(state, task)) {
        mutated = true;
      }
    }
    mutated = (await this.updateConsensus(state, params.tasks)) || mutated;
    if (mutated) {
      state.lastUpdatedAt = new Date().toISOString();
      await this.persist(state);
      return this.toSnapshot(state);
    }
    return null;
  }

  async createRefinement(
    worktreeId: string,
    input: CollaborationRefinementInput,
    tasks: TaskRecord[]
  ): Promise<{ entry: CollaborationEntry; snapshot: CollaborationSnapshot } | null> {
    const state = this.runs.get(worktreeId);
    if (!state) {
      return null;
    }
    const baseEntry = state.timeline.find((entry) => entry.id === input.baseEntryId);
    if (!baseEntry) {
      throw new Error(`Base collaboration entry ${input.baseEntryId} not found`);
    }
    const entryId = randomUUID();
    const createdAt = new Date().toISOString();
    const detailsPath = input.details ? await this.writeDetails(state, entryId, input.details) : undefined;
    const relationship: RefinementLink['relationship'] = input.relationship ?? 'refines';
    const diffId =
      detailsPath && input.details
        ? await this.computeDiff(state, baseEntry, detailsPath, input.summary, input.details)
        : undefined;

    const entry: CollaborationEntry = {
      id: entryId,
      runId: state.runId,
      taskId: baseEntry.taskId,
      taskTitle: baseEntry.taskTitle,
      author: input.author,
      role: input.role,
      createdAt,
      kind: this.resolveEntryKind(input.role, true),
      summary: input.summary,
      detailsPath,
      refinementOf: {
        sourceEntryId: baseEntry.id,
        relationship
      }
    };
    if (diffId) {
      entry.diffArtifactId = diffId;
    }
    state.timeline.push(entry);
    this.enqueueAcknowledgements(state, entry);
    state.taskSnapshots.set(baseEntry.taskId, {
      summary: input.summary,
      details: input.details,
      latestEntryId: entry.id,
      status: 'refinement'
    });
    state.lastUpdatedAt = createdAt;
    await this.updateConsensus(state, tasks);
    await this.persist(state);
    return { entry, snapshot: this.toSnapshot(state) };
  }

  async acknowledge(
    worktreeId: string,
    input: CollaborationAcknowledgementInput,
    tasks: TaskRecord[]
  ): Promise<{ acknowledgements: CollaborationAcknowledgements; snapshot: CollaborationSnapshot } | null> {
    const state = this.runs.get(worktreeId);
    if (!state) {
      return null;
    }
    const roleState = state.acknowledgements[input.role] ?? {
      pendingEntryIds: [],
      acknowledgedEntryIds: []
    };
    const now = new Date().toISOString();
    const pending = new Set(roleState.pendingEntryIds);
    const acknowledged = new Set(roleState.acknowledgedEntryIds);
    for (const entryId of input.entryIds) {
      pending.delete(entryId);
      acknowledged.add(entryId);
    }
    state.acknowledgements[input.role] = {
      pendingEntryIds: Array.from(pending),
      acknowledgedEntryIds: Array.from(acknowledged),
      lastAcknowledgedAt: now
    };
    state.lastUpdatedAt = now;
    await this.updateConsensus(state, tasks);
    await this.persist(state);
    return {
      acknowledgements: state.acknowledgements,
      snapshot: this.toSnapshot(state)
    };
  }

  private async loadState(
    worktreeId: string,
    runId: string,
    runRoot: string,
    collaborationRoot: string
  ): Promise<CollaborationRunState> {
    const statePath = path.join(collaborationRoot, 'state.json');
    let persisted: PersistedState | null = null;
    try {
      const content = await fs.readFile(statePath, 'utf8');
      persisted = JSON.parse(content) as PersistedState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[collaboration] failed to load state', {
          worktreeId,
          runId,
          message: (error as Error).message
        });
      }
    }

    const timeline = persisted?.timeline ?? [];
    const diffs = persisted?.diffs ?? {};
    const acknowledgements = persisted?.acknowledgements ?? {};
    const consensus = persisted?.consensus ?? { ...DEFAULT_CONSENSUS };
    const lastUpdatedAt = persisted?.lastUpdatedAt ?? new Date(0).toISOString();
    const taskSnapshots = new Map<string, TaskSnapshot>();
    for (const entry of timeline) {
      const existing = taskSnapshots.get(entry.taskId) ?? {};
      const details = entry.detailsPath
        ? await this.readDetailsFromRelativePath(runRoot, entry.detailsPath)
        : existing.details;
      taskSnapshots.set(entry.taskId, {
        summary: entry.summary,
        details,
        latestEntryId: entry.id,
        status: 'timeline'
      });
    }

    return {
      worktreeId,
      runId,
      runRoot,
      collaborationRoot,
      timeline,
      diffs,
      acknowledgements,
      consensus,
      lastUpdatedAt,
      taskSnapshots
    };
  }

  private async persist(state: CollaborationRunState): Promise<void> {
    const payload: PersistedState = {
      timeline: state.timeline,
      diffs: state.diffs,
      acknowledgements: state.acknowledgements,
      consensus: state.consensus,
      lastUpdatedAt: state.lastUpdatedAt
    };
    await fs.mkdir(state.collaborationRoot, { recursive: true });
    const filePath = path.join(state.collaborationRoot, 'state.json');
    await fs.writeFile(filePath, JSON.stringify(payload, null, 2), 'utf8');
  }

  private toSnapshot(state: CollaborationRunState): CollaborationSnapshot {
    return {
      timeline: state.timeline.slice(),
      diffs: { ...state.diffs },
      acknowledgements: { ...state.acknowledgements },
      consensus: { ...state.consensus },
      lastUpdatedAt: state.lastUpdatedAt
    };
  }

  private async recordTaskContribution(state: CollaborationRunState, task: TaskRecord): Promise<boolean> {
    const previous = state.taskSnapshots.get(task.id);
    const summary = task.workerOutcome?.summary ?? task.summary;
    const details = task.workerOutcome?.details;
    const status = task.workerOutcome?.status ?? task.status;
    if (!summary && !details) {
      return false;
    }
    const hasChanged =
      !previous ||
      previous.summary !== summary ||
      previous.details !== details ||
      previous.status !== status;
    if (!hasChanged) {
      return false;
    }
    const entryId = randomUUID();
    const createdAt = task.updatedAt ?? new Date().toISOString();
    const detailsPath = details ? await this.writeDetails(state, entryId, details) : undefined;
    const refinementOf = previous?.latestEntryId
      ? ({ sourceEntryId: previous.latestEntryId, relationship: 'refines' } satisfies RefinementLink)
      : undefined;
    const previousEntry = refinementOf
      ? state.timeline.find((item) => item.id === refinementOf.sourceEntryId)
      : undefined;
    const diffId =
      detailsPath && previousEntry?.detailsPath && previous?.details && details
        ? this.storeDiffArtifact(
            state,
            previousEntry.detailsPath,
            detailsPath,
            summary ?? task.title,
            previous.details,
            details
          )
        : undefined;
    const entry: CollaborationEntry = {
      id: entryId,
      runId: state.runId,
      taskId: task.id,
      taskTitle: task.title,
      author: task.lastClaimedBy ?? task.role,
      role: task.role,
      createdAt,
      kind: this.resolveEntryKind(task.role, Boolean(refinementOf)),
      summary: summary ?? task.title,
      detailsPath,
      refinementOf
    };
    if (diffId) {
      entry.diffArtifactId = diffId;
    }
    state.timeline.push(entry);
    state.timeline.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    this.enqueueAcknowledgements(state, entry);
    state.taskSnapshots.set(task.id, {
      summary,
      details,
      latestEntryId: entry.id,
      status
    });
    return true;
  }

  private resolveEntryKind(role: WorkerRole, isRefinement: boolean): CollaborationEntry['kind'] {
    if (role === 'analyst_a' || role === 'analyst_b') {
      return isRefinement ? 'analysis_refinement' : 'analysis_draft';
    }
    if (role === 'consensus_builder') {
      return 'consensus_update';
    }
    if (role === 'implementer') {
      return 'implementation_update';
    }
    if (role === 'tester') {
      return 'tester_feedback';
    }
    if (role === 'reviewer') {
      return 'review_feedback';
    }
    return 'system';
  }

  private enqueueAcknowledgements(state: CollaborationRunState, entry: CollaborationEntry): void {
    const audience = ALL_COLLAB_ROLES.filter((role) => role !== entry.role);
    for (const role of audience) {
      const roleState = state.acknowledgements[role] ?? {
        pendingEntryIds: [],
        acknowledgedEntryIds: []
      };
      if (!roleState.pendingEntryIds.includes(entry.id)) {
        roleState.pendingEntryIds.push(entry.id);
      }
      state.acknowledgements[role] = roleState;
    }
  }

  private async writeDetails(state: CollaborationRunState, entryId: string, details: string): Promise<string> {
    const filePath = path.join(state.collaborationRoot, 'entries', `${entryId}.md`);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, details, 'utf8');
    return ensurePosix(path.relative(state.runRoot, filePath));
  }

  private async computeDiff(
    state: CollaborationRunState,
    baseEntry: CollaborationEntry,
    newDetailsPath: string,
    summary: string,
    newDetails: string
  ): Promise<string | undefined> {
    if (!baseEntry.detailsPath) {
      return undefined;
    }
    try {
      const beforePath = path.join(state.runRoot, baseEntry.detailsPath);
      const before = await fs.readFile(beforePath, 'utf8');
      return this.storeDiffArtifact(
        state,
        baseEntry.detailsPath,
        newDetailsPath,
        summary,
        before,
        newDetails
      );
    } catch (error) {
      console.warn('[collaboration] failed to compute diff', {
        runId: state.runId,
        message: (error as Error).message
      });
      return undefined;
    }
  }

  private storeDiffArtifact(
    state: CollaborationRunState,
    beforePath: string,
    afterPath: string,
    summary: string,
    before: string,
    after: string
  ): string {
    const diffId = randomUUID();
    const diff: DiffArtifact = {
      id: diffId,
      createdAt: new Date().toISOString(),
      summary,
      diffText: this.createBasicDiff(before, after),
      beforePath,
      afterPath
    };
    state.diffs[diffId] = diff;
    return diffId;
  }

  private async readDetailsFromRelativePath(runRoot: string, relativePath: string): Promise<string | undefined> {
    const absolutePath = path.join(runRoot, relativePath);
    try {
      return await fs.readFile(absolutePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[collaboration] failed to read persisted details', {
          path: absolutePath,
          message: (error as Error).message
        });
      }
      return undefined;
    }
  }

  private createBasicDiff(before: string, after: string): string {
    if (before === after) {
      return '';
    }
    const beforeLines = before.split(/\r?\n/);
    const afterLines = after.split(/\r?\n/);
    const lines: string[] = ['--- previous', '+++ current'];
    for (const line of beforeLines) {
      lines.push(`-${line}`);
    }
    for (const line of afterLines) {
      lines.push(`+${line}`);
    }
    return lines.join('\n');
  }

  private async updateConsensus(state: CollaborationRunState, tasks: TaskRecord[]): Promise<boolean> {
    const consensusTask = tasks.find((task) => task.role === 'consensus_builder');
    const unresolved = new Set<string>();
    for (const [role, ackState] of Object.entries(state.acknowledgements)) {
      if (!ackState) {
        continue;
      }
      if (ackState.pendingEntryIds.length > 0) {
        unresolved.add(`${role}: ${ackState.pendingEntryIds.length} pending`);
      }
    }
    const now = new Date().toISOString();
    let status: ConsensusSignal['status'] = 'pending';
    if (consensusTask && (consensusTask.status === 'done' || consensusTask.status === 'approved')) {
      status = unresolved.size === 0 ? 'achieved' : 'in_discussion';
    } else if (unresolved.size === 0 && state.timeline.length > 0) {
      status = 'in_discussion';
    }
    const summary =
      status === 'achieved'
        ? 'Consensus achieved'
        : unresolved.size > 0
        ? 'Awaiting acknowledgements'
        : 'Collaboration in progress';
    const next: ConsensusSignal = {
      status,
      unresolved: Array.from(unresolved),
      updatedAt: now,
      summary
    };
    const changed =
      state.consensus.status !== next.status ||
      state.consensus.summary !== next.summary ||
      state.consensus.unresolved.join('|') !== next.unresolved.join('|');
    state.consensus = next;
    return changed;
  }
}
