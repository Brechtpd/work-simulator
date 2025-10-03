import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CollaborationStore } from '../../../src/main/orchestrator/collaboration-store';
import type { TaskRecord, WorkerOutcomeDocument } from '../../../src/shared/orchestrator';

const createTask = (options: {
  id?: string;
  role?: TaskRecord['role'];
  summary: string;
  details?: string;
  updatedAt?: string;
}): TaskRecord => {
  const now = options.updatedAt ?? new Date().toISOString();
  const outcome: WorkerOutcomeDocument = {
    status: 'ok',
    summary: options.summary
  };
  if (options.details) {
    outcome.details = options.details;
  }
  return {
    id: options.id ?? 'ANALYSIS-1',
    epicId: 'run',
    kind: 'analysis',
    role: options.role ?? 'analyst_a',
    title: 'Analyst entry',
    prompt: '',
    status: 'done',
    cwd: '.',
    dependsOn: [],
    approvalsRequired: 0,
    approvals: [],
    artifacts: [],
    summary: options.summary,
    workerOutcome: outcome,
    createdAt: now,
    updatedAt: now
  };
};

describe('CollaborationStore', () => {
  let tempDir: string;
  let runRoot: string;
  let store: CollaborationStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'collaboration-store-'));
    runRoot = path.join(tempDir, 'codex-runs', 'run-1234');
    await mkdir(runRoot, { recursive: true });
    store = new CollaborationStore();
    await store.bootstrapRun({ worktreeId: 'wt', runId: 'run-1234', runRoot });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('captures task outcomes into the timeline and tracks acknowledgements', async () => {
    const initialTask = createTask({ summary: 'Initial requirements', details: 'Draft v1' });
    let snapshot = await store.syncRun({
      worktreeId: 'wt',
      runId: 'run-1234',
      runRoot,
      tasks: [initialTask]
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.timeline).toHaveLength(1);
    const firstEntry = snapshot?.timeline[0];
    expect(firstEntry?.summary).toBe('Initial requirements');
    expect(firstEntry?.detailsPath).toBeDefined();

    // All other roles should have pending acknowledgements for the new entry
    const ackForAnalystB = snapshot?.acknowledgements.analyst_b;
    expect(ackForAnalystB?.pendingEntryIds).toContain(firstEntry?.id);

    // Second iteration should be recorded as refinement with diff
    const updatedTask = createTask({
      summary: 'Refined requirements',
      details: 'Draft v2 with clarifications',
      updatedAt: new Date(Date.now() + 1000).toISOString()
    });
    snapshot = await store.syncRun({
      worktreeId: 'wt',
      runId: 'run-1234',
      runRoot,
      tasks: [updatedTask]
    });
    expect(snapshot?.timeline).toHaveLength(2);
    const latestEntry = snapshot?.timeline.at(-1);
    expect(latestEntry?.refinementOf?.sourceEntryId).toBe(firstEntry?.id);
    expect(latestEntry?.diffArtifactId).toBeDefined();
    expect(Object.keys(snapshot?.diffs ?? {})).toHaveLength(1);

    // Mark acknowledgements for analyst_b and ensure they clear
    const pending = snapshot?.acknowledgements.analyst_b?.pendingEntryIds ?? [];
    expect(pending.length).toBeGreaterThan(0);
    const acknowledgementResult = await store.acknowledge('wt', { role: 'analyst_b', entryIds: pending }, [updatedTask]);
    expect(acknowledgementResult?.acknowledgements.analyst_b?.pendingEntryIds).toHaveLength(0);
  });

  it('allows manual refinements to be appended', async () => {
    const baseTask = createTask({ summary: 'Baseline notes', details: 'Original' });
    await store.syncRun({
      worktreeId: 'wt',
      runId: 'run-1234',
      runRoot,
      tasks: [baseTask]
    });

    const baseEntryId = store.getSnapshot('wt')?.timeline[0].id;
    expect(baseEntryId).toBeDefined();

    const manual = await store.createRefinement(
      'wt',
      {
        baseEntryId: baseEntryId!,
        author: 'Analyst B',
        role: 'analyst_b',
        summary: 'Adds QA considerations',
        details: 'Include accessibility checklist'
      },
      [baseTask]
    );

    expect(manual?.entry.refinementOf?.sourceEntryId).toBeDefined();
    expect(store.getSnapshot('wt')?.timeline).toHaveLength(2);
  });
});
