import { describe, expect, it } from 'vitest';
import { deriveAgentGraphView } from '../../../src/renderer/orchestrator/store';
import type { TaskRecord, WorkerRole, WorkerStatus } from '../../../src/shared/orchestrator';

const makeTask = (overrides: Partial<TaskRecord>): TaskRecord => ({
  id: overrides.id ?? 'task-1',
  epicId: overrides.epicId ?? 'epic-1',
  kind: overrides.kind ?? 'analysis',
  role: overrides.role ?? 'analyst_a',
  title: overrides.title ?? 'Task title',
  prompt: overrides.prompt ?? 'Prompt',
  status: overrides.status ?? 'ready',
  cwd: overrides.cwd ?? '.',
  dependsOn: overrides.dependsOn ?? [],
  approvalsRequired: overrides.approvalsRequired ?? 0,
  approvals: overrides.approvals ?? [],
  artifacts: overrides.artifacts ?? [],
  workerOutcome: overrides.workerOutcome,
  summary: overrides.summary,
  conversationPath: overrides.conversationPath,
  peerReview: overrides.peerReview,
  createdAt: overrides.createdAt ?? new Date().toISOString(),
  updatedAt: overrides.updatedAt ?? new Date().toISOString()
});

const makeWorker = (overrides: Partial<WorkerStatus> = {}): WorkerStatus => ({
  id: 'worker-1',
  role: 'implementer' as WorkerRole,
  state: 'idle',
  updatedAt: new Date().toISOString(),
  ...overrides
});

describe('deriveAgentGraphView', () => {
  it('marks roles with ready tasks as pending', () => {
    const { nodes } = deriveAgentGraphView({
      tasks: [makeTask({ id: 'analysis', role: 'analyst_a', status: 'ready' })],
      workers: [],
      agentStates: undefined
    });
    const analystNodes = nodes.filter((node) => node.role === 'analyst_a');
    expect(analystNodes).not.toHaveLength(0);
    expect(analystNodes[0].state).toBe('pending');
  });

  it('respects provided agentStates metadata', () => {
    const { nodes } = deriveAgentGraphView({
      tasks: [],
      workers: [],
      agentStates: {
        implementer: 'active'
      }
    });
    const implementerNodes = nodes.filter((node) => node.role === 'implementer');
    expect(implementerNodes).not.toHaveLength(0);
    expect(implementerNodes[0].state).toBe('active');
  });

  it('highlights active edges when source node is active', () => {
    const workers: WorkerStatus[] = [
      makeWorker({ id: 'implementer-1', role: 'implementer', state: 'working' })
    ];
    const { edges } = deriveAgentGraphView({ tasks: [], workers, agentStates: undefined });
    const implementerEdges = edges.filter((edge) => edge.sourceRole === 'implementer');
    expect(implementerEdges).not.toHaveLength(0);
    for (const edge of implementerEdges) {
      expect(edge.status).toBe('active');
    }
  });

  it('surfaces worker outcome details in node summaries', () => {
    const outcome = {
      status: 'changes_requested' as const,
      summary: 'Needs more tests.',
      details: 'Add regression coverage for edge cases.',
      documentPath: 'artifacts/REVIEW-1.outcome.json'
    };
    const tasks = [
      makeTask({
        id: 'review-task',
        role: 'reviewer',
        kind: 'review',
        status: 'changes_requested',
        summary: outcome.summary,
        artifacts: [outcome.documentPath],
        workerOutcome: outcome
      })
    ];
    const { nodes } = deriveAgentGraphView({ tasks, workers: [], agentStates: undefined });
    const reviewerNodes = nodes.filter((node) => node.role === 'reviewer');
    expect(reviewerNodes).not.toHaveLength(0);
    const reviewerNode = reviewerNodes[0];
    expect(reviewerNode.status).toBe('Changes requested');
    expect(reviewerNode.statusDetail).toContain('Needs more tests');
    expect(reviewerNode.summary).toContain('Add regression coverage');
    expect(reviewerNode.artifactPath).toBe(outcome.documentPath);
  });

  it('does not inflate analyst slots when peer reviews exist', () => {
    const now = new Date().toISOString();
    const analysis = makeTask({
      id: 'analysis-1',
      role: 'analyst_a',
      kind: 'analysis',
      status: 'done',
      createdAt: now,
      updatedAt: now
    });
    const review = makeTask({
      id: 'analysis-review-1',
      role: 'analyst_a',
      kind: 'analysis_review',
      status: 'ready',
      peerReview: { targetTaskId: 'analysis-1', targetRole: 'analyst_a', reviewerRole: 'analyst_a' },
      createdAt: now,
      updatedAt: now
    });
    const { nodes } = deriveAgentGraphView({
      tasks: [analysis, review],
      workers: [],
      agentStates: undefined,
      workerCounts: { analyst_a: 1 }
    });
    const analystNodes = nodes.filter((node) => node.role === 'analyst_a');
    expect(analystNodes).toHaveLength(1);
    expect(analystNodes[0].status).toBe('Peer review queued');
    expect(analystNodes[0].statusDetail).toBeDefined();
  });

  it('highlights active peer reviews for analysts', () => {
    const now = new Date().toISOString();
    const analysis = makeTask({
      id: 'analysis-1',
      role: 'analyst_a',
      kind: 'analysis',
      status: 'done',
      createdAt: now,
      updatedAt: now
    });
    const review = makeTask({
      id: 'analysis-review-1',
      role: 'analyst_a',
      kind: 'analysis_review',
      status: 'in_progress',
      peerReview: { targetTaskId: 'analysis-1', targetRole: 'analyst_a', reviewerRole: 'analyst_a' },
      createdAt: now,
      updatedAt: now
    });
    const worker = makeWorker({
      id: 'analyst-1',
      role: 'analyst_a',
      state: 'working',
      taskId: 'analysis-review-1',
      description: 'Reviewing peer analysis'
    });
    const { nodes } = deriveAgentGraphView({
      tasks: [analysis, review],
      workers: [worker],
      agentStates: undefined,
      workerCounts: { analyst_a: 1 },
      workerLogs: { 'analyst-1': '' }
    });
    const analystNode = nodes.find((node) => node.role === 'analyst_a');
    expect(analystNode).toBeDefined();
    if (!analystNode) {
      return;
    }
    expect(analystNode.status).toContain('Reviewing');
    expect(analystNode.subtitle).toContain('Reviewing');
  });

  it('renders one node per configured worker slot', () => {
    const { nodes } = deriveAgentGraphView({
      tasks: [],
      workers: [],
      agentStates: undefined,
      workerCounts: { analyst_a: 3 }
    });
    const analystNodes = nodes.filter((node) => node.role === 'analyst_a');
    expect(analystNodes).toHaveLength(3);
    expect(analystNodes.map((node) => node.roleIndex)).toEqual([0, 1, 2]);
  });

  it('uses worker state for each slot', () => {
    const workers: WorkerStatus[] = [
      makeWorker({ id: 'implementer-1', role: 'implementer', state: 'working', description: 'Applying patch' }),
      makeWorker({ id: 'implementer-2', role: 'implementer', state: 'waiting' })
    ];
    const { nodes } = deriveAgentGraphView({
      tasks: [],
      workers,
      agentStates: undefined,
      workerCounts: { implementer: 2 }
    });
    const implementerNodes = nodes
      .filter((node) => node.role === 'implementer')
      .sort((a, b) => a.roleIndex - b.roleIndex);
    expect(implementerNodes).toHaveLength(2);
    expect(implementerNodes[0].state).toBe('active');
    expect(implementerNodes[0].label).toContain('implementer-1');
    expect(['pending', 'idle']).toContain(implementerNodes[1].state);
  });

  it('creates placeholder nodes for unassigned slots', () => {
    const { nodes } = deriveAgentGraphView({
      tasks: [],
      workers: [],
      agentStates: undefined,
      workerCounts: { tester: 2 }
    });
    const testerNodes = nodes
      .filter((node) => node.role === 'tester')
      .sort((a, b) => a.roleIndex - b.roleIndex);
    expect(testerNodes).toHaveLength(2);
    expect(testerNodes[0].detail).toBe('Unassigned worker slot');
    expect(testerNodes[0].label).toContain('#1');
  });
});
