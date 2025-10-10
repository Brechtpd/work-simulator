import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TaskStore } from '../../../src/main/orchestrator/task-store';

const RUN_ID = 'RUN-PIPELINE';

const readJson = async (filePath: string): Promise<Record<string, unknown>> => {
  const raw = await readFile(filePath, 'utf8');
  return JSON.parse(raw) as Record<string, unknown>;
};

const writeJson = async (filePath: string, payload: Record<string, unknown>): Promise<void> => {
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}
`, 'utf8');
};

describe('TaskStore workflow expansion', () => {
  let tempDir: string;
  let tasksRoot: string;
  let conversationRoot: string;
  let store: TaskStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'task-store-expansion-'));
    tasksRoot = path.join(tempDir, 'codex-runs', RUN_ID, 'tasks');
    conversationRoot = path.join(tempDir, 'codex-runs', RUN_ID, 'conversations');
    store = new TaskStore();
    await store.ensureAnalysisSeeds({
      worktreePath: tempDir,
      tasksRoot,
      conversationRoot,
      runId: RUN_ID,
      description: 'Initial feasibility analysis',
      guidance: 'Keep drafts focused'
    });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const reloadEntries = async () =>
    await store.readTaskEntries({
      worktreePath: tempDir,
      tasksRoot,
      conversationRoot
    });

  const reloadRecords = async () => (await reloadEntries()).map((entry) => entry.record);

  const setStatus = async (id: string, status: string): Promise<void> => {
    const entries = await reloadEntries();
    const entry = entries.find((item) => item.record.id === id);
    if (!entry) {
      throw new Error(`Task ${id} not found`);
    }
    const payload = await readJson(entry.filePath);
    payload.status = status;
    payload.updated_at = new Date().toISOString();
    await writeJson(entry.filePath, payload);
  };

  const runExpansion = async () =>
    await store.ensureWorkflowExpansion({
      worktreePath: tempDir,
      tasksRoot,
      conversationRoot,
      runId: RUN_ID,
      tasks: await reloadRecords(),
      mode: 'implement_feature',
      description: 'Initial feasibility analysis'
    });

  const completeReviewTasks = async (): Promise<void> => {
    const reviewEntries = (await reloadEntries()).filter((entry) => entry.record.kind === 'analysis_review');
    for (const entry of reviewEntries) {
      await setStatus(entry.record.id, 'done');
    }
  };

  it('creates peer reviews even when analysts request changes', async () => {
    const entries = await reloadEntries();
    const analysts = entries.filter((entry) => entry.record.kind === 'analysis');
    for (const entry of analysts) {
      await setStatus(entry.record.id, 'changes_requested');
    }

    await runExpansion();
    const after = await reloadEntries();
    const reviewTasks = after.filter((entry) => entry.record.kind === 'analysis_review');
    expect(reviewTasks.length).toBeGreaterThan(0);
    for (const review of reviewTasks) {
      expect(review.record.status).toBe('ready');
    }
  });

  it('creates consensus after peer reviews approve', async () => {
    const analysisEntries = (await reloadEntries()).filter((entry) => entry.record.kind === 'analysis');
    for (const entry of analysisEntries) {
      await setStatus(entry.record.id, 'done');
    }

    await runExpansion();
    const afterReviews = await reloadEntries();
    const reviewTasks = afterReviews.filter((entry) => entry.record.kind === 'analysis_review');
    expect(reviewTasks.length).toBeGreaterThan(0);
    expect(afterReviews.some((entry) => entry.record.kind === 'consensus')).toBe(false);

    await completeReviewTasks();
    await runExpansion();

    const entriesWithConsensus = await reloadEntries();
    expect(entriesWithConsensus.some((entry) => entry.record.kind === 'consensus')).toBe(true);
  });

  it('creates splitter after consensus completion', async () => {
    const analysts = (await reloadEntries()).filter((entry) => entry.record.kind === 'analysis');
    for (const analyst of analysts) {
      await setStatus(analyst.record.id, 'done');
    }

    await runExpansion();
    await completeReviewTasks();
    await runExpansion();

    const entries = await reloadEntries();
    const consensus = entries.find((entry) => entry.record.kind === 'consensus');
    expect(consensus).toBeDefined();
    if (!consensus) {
      return;
    }

    await setStatus(consensus.record.id, 'done');
    await runExpansion();

    const withSplitter = await reloadEntries();
    expect(withSplitter.some((entry) => entry.record.role === 'splitter')).toBe(true);
  });

  it('updates task prompt', async () => {
    const entries = await reloadEntries();
    const target = entries[0];
    const updated = await store.updateTask({
      worktreePath: tempDir,
      tasksRoot,
      conversationRoot,
      taskId: target.record.id,
      patch: { prompt: 'Updated prompt body' }
    });
    expect(updated).not.toBeNull();
    if (!updated) return;
    expect(updated.prompt).toBe('Updated prompt body');
    const payload = await readJson(target.filePath);
    expect(payload.prompt).toBe('Updated prompt body');
  });

  it('creates implementer tester reviewer after splitter completion', async () => {
    const analyses = (await reloadEntries()).filter((entry) => entry.record.kind === 'analysis');
    for (const entry of analyses) {
      await setStatus(entry.record.id, 'done');
    }

    await runExpansion();
    await completeReviewTasks();
    await runExpansion();

    const withConsensus = await reloadEntries();
    const consensus = withConsensus.find((entry) => entry.record.kind === 'consensus');
    expect(consensus).toBeDefined();
    if (!consensus) return;

    await setStatus(consensus.record.id, 'done');
    await runExpansion();

    const withSplitter = await reloadEntries();
    const splitter = withSplitter.find((entry) => entry.record.role === 'splitter');
    expect(splitter).toBeDefined();
    if (!splitter) return;

    await setStatus(splitter.record.id, 'done');
    await runExpansion();

    const finalEntries = await reloadEntries();
    const roles = finalEntries.map((entry) => entry.record.role);
    expect(roles).toContain('implementer');
    expect(roles).toContain('tester');
    expect(roles).toContain('reviewer');
  });
});
