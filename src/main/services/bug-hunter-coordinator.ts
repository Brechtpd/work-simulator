import { Worker } from 'node:worker_threads';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type {
  BugHunterIssue,
  BugHunterTask,
  BugHunterTaskId,
  BugHunterTaskStatus,
  TaskProgressPayload,
  BugHunterFinding,
  FindingRegisteredAck
} from '../../shared/contracts/bug-hunter';
import { BugHunterAgentPool } from './bug-hunter-agent-pool';

export interface StartBugHuntOptions {
  instruction: string;
  cwd: string;
  maxAgents?: number;
  plannerModel?: string | null;
  plannerEffort?: 'low'|'medium'|'high'|'minimal' | null;
  reviewModel?: string | null;
  reviewEffort?: 'low'|'medium'|'high'|'minimal' | null;
  triageModel?: string | null;
  triageEffort?: 'low'|'medium'|'high'|'minimal' | null;
}

type CoordinatorEvent =
  | { type: 'task-created'; runId: string; task: BugHunterTask }
  | { type: 'task-updated'; runId: string; taskId: BugHunterTaskId; status: BugHunterTaskStatus }
  | { type: 'task-progress'; runId: string; taskId: BugHunterTaskId; payload: TaskProgressPayload }
  | { type: 'task-log'; runId: string; taskId: BugHunterTaskId; line: string }
  | { type: 'finding-created'; runId: string; finding: {
      id: string;
      taskId: string;
      file: string;
      lineStart: number;
      lineEnd?: number;
      ruleId: string;
      categories: string[];
      severityHint: 'low' | 'medium' | 'high' | 'critical';
      title: string;
      summary: string;
      why: string;
      createdAt: number;
    } }
  | { type: 'issue-found'; runId: string; issue: BugHunterIssue }
  | { type: 'scan-complete'; runId: string; taskCount: number }
  | { type: 'run-completed'; runId: string; summary: { tasks: number; completed: number; failed: number; canceled: number; issues: number } }
  | { type: 'run-stopped'; runId: string; reason: string; summary: { tasks: number; completed: number; failed: number; canceled: number; issues: number } }
  | { type: 'capabilities'; capabilities: import('../../shared/contracts/bug-hunter').BugHunterCapabilities }
  | { type: 'planner-json'; runId: string; stage: string; raw?: string; parsed?: any; error?: string }
  | { type: 'task-status-note'; runId: string; taskId: BugHunterTaskId; text: string }
  | { type: 'task-artifact'; runId: string; taskId: BugHunterTaskId; artifact: { kind: 'transcript'|'result'; content: unknown; findingId?: string } };

type RunnerHandle = { cancel: () => void; send?: (msg: any) => void };

interface RunState {
  id: string;
  cwd: string;
  instruction: string;
  tasks: Map<string, BugHunterTask>;
  issueFingerprints: Set<string>;
  findingFingerprints: Set<string>;
  findingAliases: Map<string, string>; // key: taskId/localFindingId -> canonicalFindingId
  fingerprintToCanonical: Map<string, string>;
  findings: Map<string, {
    id: string;
    taskId: string;
    file: string;
    lineStart: number;
    lineEnd?: number;
    ruleId: string;
    categories: string[];
    severityHint: 'low' | 'medium' | 'high' | 'critical';
    title: string;
    summary: string;
    why: string;
    createdAt: number;
  }>;
  findingOwners: Map<string, string>; // canonicalFindingId -> taskId
  semanticOps: Map<string, { runId: string; findingId: string; taskId: string; timer: NodeJS.Timeout }>;
  active: boolean;
  scanner: Worker | null;
  runners: Map<string, RunnerHandle>;
  emitter: EventEmitter;
  maxParallel?: number;
  // Per-phase model/effort
  plannerModel?: string | null;
  plannerEffort?: 'low'|'medium'|'high'|'minimal' | null;
  reviewModel?: string | null;
  reviewEffort?: 'low'|'medium'|'high'|'minimal' | null;
  triageModel?: string | null;
  triageEffort?: 'low'|'medium'|'high'|'minimal' | null;
}

export class BugHunterCoordinator {
  private readonly runs = new Map<string, RunState>();
  private readonly globalSuppressedByCwd = new Map<string, Set<string>>();

  constructor(private readonly pool: BugHunterAgentPool) {
    // Forward pool capabilities to renderer
    this.pool.on('capabilities', (capabilities) => {
      this.emit({ type: 'capabilities', capabilities });
    });
  }

  on(listener: (event: CoordinatorEvent) => void): () => void {
    const handler = (event: CoordinatorEvent) => listener(event);
    this.globalEmitter.on('event', handler);
    return () => this.globalEmitter.off('event', handler);
  }

  private readonly globalEmitter = new EventEmitter();

  getRun(runId: string): RunState | null {
    return this.runs.get(runId) ?? null;
  }

  getCapabilities() {
    return this.pool.getCapabilities();
  }

  async updateConcurrency(runId: string, maxParallel: number): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    run.maxParallel = Math.max(1, Math.floor(maxParallel));
    this.maybeScheduleNext(run);
  }

  async start(options: StartBugHuntOptions): Promise<string> {
    const runId = crypto.randomUUID();
    const emitter = new EventEmitter();
    const run: RunState = {
      id: runId,
      cwd: options.cwd,
      instruction: options.instruction,
      tasks: new Map(),
      issueFingerprints: new Set(),
      findingFingerprints: new Set(),
      findingAliases: new Map(),
      fingerprintToCanonical: new Map(),
      findings: new Map(),
      findingOwners: new Map(),
      semanticOps: new Map(),
      active: true,
      scanner: null,
      runners: new Map(),
      emitter,
      plannerModel: options.plannerModel ?? null,
      plannerEffort: options.plannerEffort ?? null,
      reviewModel: options.reviewModel ?? null,
      reviewEffort: options.reviewEffort ?? null,
      triageModel: options.triageModel ?? null,
      triageEffort: options.triageEffort ?? null
    };
    // Set maxParallel from options or default 5
    (run as any).maxParallel = Math.max(1, Math.floor(options.maxAgents ?? 5));
    this.runs.set(runId, run);

    // Start planner worker (Codex-driven)
    const plannerPath = path.join(__dirname, '..', 'workers', 'bug-hunter-planner.js');
    const worker = new Worker(plannerPath, {
      workerData: {
        runId,
        cwd: options.cwd,
        instruction: options.instruction,
        options: { maxTasks: 20, maxTargetsPerTask: 6, model: options.plannerModel ?? null, effort: options.plannerEffort ?? null }
      }
    });
    run.scanner = worker;

    worker.on('message', (msg: any) => {
      if (!run.active) return;
      if (msg?.type === 'log') {
        this.emit({ type: 'task-log', runId, taskId: 'planner', line: String(msg.line ?? '') });
        return;
      }
      if (msg?.type === 'planner-json') {
        const stage = String(msg.stage || 'unknown');
        const raw = typeof msg.raw === 'string' ? msg.raw : undefined;
        const parsed = msg.parsed;
        this.globalEmitter.emit('event', { type: 'planner-json', runId, stage, raw, parsed });
        return;
      }
      if (msg?.type === 'task') {
        const task: BugHunterTask = {
          id: msg.task.id,
          title: msg.task.title,
          targets: msg.task.targets,
          status: 'queued',
          reason: msg.task.reason,
          priority: msg.task.priority
        };
        run.tasks.set(task.id, task);
        this.emit({ type: 'task-created', runId, task });
        // Queue task; scheduler will launch respecting maxParallel
        this.maybeScheduleNext(run);
      } else if (msg?.type === 'done') {
        this.emit({ type: 'scan-complete', runId, taskCount: msg.count ?? run.tasks.size });
      }
    });
    worker.on('error', (err) => {
      if (!run.active) return;
      this.emit({ type: 'run-stopped', runId, reason: `scanner-error: ${(err as Error).message}`, summary: this.summarize(run) });
    });
    worker.on('exit', () => {
      // noop
    });

    return runId;
  }

  private launchRunner(run: RunState, task: BugHunterTask): void {
    const handle = (this.pool as any).runTask({
      cwd: run.cwd,
      instruction: run.instruction,
      taskId: task.id,
      targets: task.targets,
      modelReview: run.reviewModel ?? null,
      modelTriage: run.triageModel ?? null,
      effortReview: run.reviewEffort ?? null,
      effortTriage: run.triageEffort ?? null,
      onProgress: (payload: TaskProgressPayload) => this.emit({ type: 'task-progress', runId: run.id, taskId: task.id, payload }),
      onLog: (line: string) => this.emit({ type: 'task-log', runId: run.id, taskId: task.id, line }),
      onFindingCreated: (finding: BugHunterFinding) => this.registerFinding(run.id, finding),
      onFindingUpdated: (update: any) => {
        // Forward to renderer; attach runId for correlation
        this.emit({ type: 'task-log', runId: run.id, taskId: task.id, line: `[finding] ${JSON.stringify(update).slice(0, 400)}` });
        // For now, just forward an event if needed; could normalize structure later
        (this as any).globalEmitter.emit('event', { type: 'finding-updated', runId: run.id, update });
      },
      onIssue: (issue: any) => this.handleIssue(run, issue),
      onSemanticDupResult: (opId: string, duplicate: boolean, confidence: number, rationale?: string) =>
        this.onSemanticResult(run.id, opId, duplicate, confidence, rationale),
      onStatusNote: (text: string) => this.emit({ type: 'task-status-note', runId: run.id, taskId: task.id, text }),
      onArtifact: (artifact: any) => {
        // Forward artifact to renderer and emit a small debug log
        this.emit({ type: 'task-artifact', runId: run.id, taskId: task.id, artifact });
        try {
          const size = typeof artifact?.content === 'string' ? artifact.content.length : (artifact?.content ? JSON.stringify(artifact.content).length : 0);
          this.emit({ type: 'task-log', runId: run.id, taskId: task.id, line: `[artifact] kind=${artifact?.kind} size=${size}` });
        } catch {}
      },
      onDone: () => this.updateTaskStatus(run, task.id, 'completed'),
      onError: () => this.updateTaskStatus(run, task.id, 'failed')
    } as any);
    run.runners.set(task.id, handle);
    this.updateTaskStatus(run, task.id, 'running');
  }

  private maybeScheduleNext(run: RunState): void {
    const caps = this.pool.getCapabilities();
    // Default to the user-selected concurrency.
    let max = Math.max(1, run.maxParallel ?? 5);
    // If the pool is not forked (e.g., shared, single-process), clamp by pool capability.
    if (caps && caps.mode !== 'forked' && typeof caps.maxConcurrent === 'number') {
      max = Math.min(max, Math.max(1, caps.maxConcurrent));
    }
    // Count active
    const active = Array.from(run.tasks.values()).filter((t) => t.status === 'running').length;
    if (active >= max) return;
    const queued = Array.from(run.tasks.values()).filter((t) => t.status === 'queued');
    const slots = max - active;
    for (let i = 0; i < slots && i < queued.length; i += 1) {
      this.launchRunner(run, queued[i]!);
    }
  }

  private poolRunTask(params: {
    cwd: string;
    instruction: string;
    taskId: string;
    targets: Array<{ path: string }>;
    onProgress: (payload: TaskProgressPayload) => void;
    onLog: (line: string) => void;
    onFindingCreated: (finding: BugHunterFinding) => FindingRegisteredAck;
    onIssue: (issue: Omit<BugHunterIssue, 'id' | 'fingerprint' | 'createdAt'>) => void;
    onDone: () => void;
    onError: (message: string) => void;
  }): RunnerHandle {
    return this.pool.runTask(params);
  }

  private updateTaskStatus(run: RunState, taskId: string, status: BugHunterTaskStatus) {
    const task = run.tasks.get(taskId);
    if (!task) return;
    if (task.status === status) return;
    task.status = status;
    this.emit({ type: 'task-updated', runId: run.id, taskId, status });
    if (status === 'completed' || status === 'failed' || status === 'canceled') {
      // Check if all tasks terminal
      if (Array.from(run.tasks.values()).every((t) => t.status !== 'queued' && t.status !== 'running')) {
        this.emit({ type: 'run-completed', runId: run.id, summary: this.summarize(run) });
      }
      // Free slot and schedule next
      this.maybeScheduleNext(run);
    }
  }

  private handleIssue(
    run: RunState,
    partial: Omit<BugHunterIssue, 'id' | 'fingerprint' | 'createdAt'>
  ): void {
    const fingerprint = this.computeFingerprint(partial);
    if (run.issueFingerprints.has(fingerprint)) {
      return;
    }
    run.issueFingerprints.add(fingerprint);
    const issue: BugHunterIssue = {
      ...partial,
      id: crypto.randomUUID(),
      fingerprint,
      createdAt: Date.now()
    };
    this.emit({ type: 'issue-found', runId: run.id, issue });
  }

  private computeFingerprint(issue: { file: string; lineStart: number; lineEnd?: number; title: string; detail: string }): string {
    const normalized = `${issue.file}:${issue.lineStart}:${issue.lineEnd ?? issue.lineStart}:${issue.title}\n${issue.detail}`
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    const hash = crypto.createHash('sha256');
    hash.update(normalized);
    return hash.digest('hex').slice(0, 16);
  }

  private computeFindingFingerprint(run: RunState, input: BugHunterFinding): string {
    const rel = this.toRelative(run.cwd, input.file);
    const sig = `${rel}:${input.lineStart}:${input.lineEnd ?? input.lineStart}:${input.snippetHash}:${input.ruleId}:${
      input.categories[0] ?? ''
    }`;
    const hash = crypto.createHash('sha256');
    hash.update(sig);
    return hash.digest('hex').slice(0, 16);
  }

  private toRelative(cwd: string, file: string): string {
    const normalized = path.normalize(file);
    if (normalized.startsWith(cwd)) {
      return path.relative(cwd, normalized) || normalized;
    }
    return normalized;
  }

  private async buildSemanticContext(cwd: string, meta: { file: string; lineStart?: number; lineEnd?: number; ruleId?: string; categories?: string[]; severityHint?: string; why?: string; summary?: string }): Promise<any> {
    const rel = this.toRelative(cwd, meta.file);
    const abs = path.isAbsolute(meta.file) ? meta.file : path.join(cwd, rel);
    const lineStart = Math.max(1, Number(meta.lineStart || 1));
    let code = '';
    try {
      const content = await fs.readFile(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      const start = Math.max(0, lineStart - 31);
      const end = Math.min(lines.length, (meta.lineEnd ?? lineStart) + 30);
      code = lines.slice(start, end).join('\n');
    } catch {}
    return {
      file: rel,
      lineStart,
      lineEnd: meta.lineEnd ?? lineStart,
      ruleId: meta.ruleId,
      categories: meta.categories,
      severityHint: meta.severityHint,
      why: meta.why,
      summary: meta.summary,
      code
    };
  }

  registerFinding(runId: string, finding: BugHunterFinding): FindingRegisteredAck {
    const run = this.runs.get(runId);
    if (!run) {
      // Fallback: allow triage but unpredictable; prefer to suppress
      const canonical = crypto.randomUUID();
      return {
        localFindingId: finding.localFindingId,
        canonicalFindingId: canonical,
        fingerprint: canonical,
        triageAllowed: false,
        reason: 'duplicate'
      };
    }
    const fingerprint = this.computeFindingFingerprint(run, finding);
    const aliasKey = `${finding.taskId}/${finding.localFindingId}`;
    // If we previously suppressed this fingerprint in the same project, suppress immediately
    const suppressedSet = this.globalSuppressedByCwd.get(run.cwd);
    if (suppressedSet && suppressedSet.has(fingerprint)) {
      const canonical = crypto.randomUUID();
      run.findingAliases.set(aliasKey, canonical);
      (this as any).globalEmitter.emit('event', { type: 'finding-updated', runId, update: { id: canonical, status: 'suppressed' } });
      return {
        localFindingId: finding.localFindingId,
        canonicalFindingId: canonical,
        fingerprint,
        triageAllowed: false,
        reason: 'duplicate'
      };
    }
    let canonicalId = this.lookupCanonicalByFingerprint(run, fingerprint);
    if (!canonicalId) {
      canonicalId = crypto.randomUUID();
      // First time we see this fingerprint; map it to canonical, create Finding record and emit
      run.fingerprintToCanonical.set(fingerprint, canonicalId);
      const rel = this.toRelative(run.cwd, finding.file);
      const record = {
        id: canonicalId,
        taskId: finding.taskId,
        file: rel,
        lineStart: finding.lineStart,
        lineEnd: finding.lineEnd,
        ruleId: finding.ruleId,
        categories: [...finding.categories],
        severityHint: finding.severityHint,
        title: finding.title,
        summary: finding.summary,
        why: finding.why,
        createdAt: finding.createdAt
      };
      run.findings.set(canonicalId, record);
      run.findingOwners.set(canonicalId, finding.taskId);
      this.emit({ type: 'finding-created', runId, finding: record });
    }
    run.findingAliases.set(aliasKey, canonicalId);
    // Near-duplicate semantic lane
    const nearId = this.findNearDuplicate(run, finding);
    if (!this.lookupCanonicalByFingerprint(run, fingerprint) && nearId) {
      const handle = run.runners.get(finding.taskId) as RunnerHandle | undefined;
      if (handle && typeof (handle as any).send === 'function') {
        (handle as any).send({
          type: 'finding-registered',
          ack: {
            localFindingId: finding.localFindingId,
            canonicalFindingId: canonicalId,
            fingerprint,
            triageAllowed: false,
            reason: 'pending-semantic'
          }
        });
        // Kick off semantic compare
        const opId = crypto.randomUUID();
        const timer = setTimeout(() => {
          // fail open: allow triage
          try { (handle as any).send({ type: 'finding-allow-triage', findingId: canonicalId }); } catch {}
          run.semanticOps.delete(opId);
        }, 800);
        run.semanticOps.set(opId, { runId, findingId: canonicalId, taskId: finding.taskId, timer });
        const existing = run.findings.get(nearId)!;
        // Build code windows for both
        void (async () => {
          const newCtx = await this.buildSemanticContext(run.cwd, {
            file: finding.file,
            lineStart: finding.lineStart,
            lineEnd: finding.lineEnd,
            ruleId: finding.ruleId,
            categories: finding.categories,
            severityHint: finding.severityHint,
            why: finding.why,
            summary: finding.summary
          });
          const existingCtx = await this.buildSemanticContext(run.cwd, existing);
          try {
            (handle as any).send({ type: 'semantic-dup-check', opId, context: { new: newCtx, existing: existingCtx } });
          } catch {}
        })();
        // Inform UI of pending state (optional)
        (this as any).globalEmitter.emit('event', { type: 'finding-updated', runId, update: { id: canonicalId, status: 'pending-semantic' } });
      }
      return {
        localFindingId: finding.localFindingId,
        canonicalFindingId: canonicalId,
        fingerprint,
        triageAllowed: false,
        reason: 'pending-semantic'
      };
    }
    const triageAllowed = run.fingerprintToCanonical.get(fingerprint) === canonicalId && this.isFirstForFingerprint(run, fingerprint, canonicalId);
    return {
      localFindingId: finding.localFindingId,
      canonicalFindingId: canonicalId,
      fingerprint,
      triageAllowed,
      reason: triageAllowed ? 'new' : 'duplicate'
    };
  }

  private findNearDuplicate(run: RunState, finding: BugHunterFinding): string | null {
    const rel = this.toRelative(run.cwd, finding.file);
    for (const [id, rec] of run.findings.entries()) {
      if (rec.file !== rel) continue;
      const sameRule = rec.ruleId === finding.ruleId || (rec.categories?.[0] ?? '') === (finding.categories?.[0] ?? '');
      if (!sameRule) continue;
      const delta = Math.abs((rec.lineStart ?? 0) - (finding.lineStart ?? 0));
      if (delta <= 8) return id;
    }
    return null;
  }

  private onSemanticResult(runId: string, opId: string, duplicate: boolean, confidence: number, rationale?: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    const op = run.semanticOps.get(opId);
    if (!op) return;
    clearTimeout(op.timer);
    run.semanticOps.delete(opId);
    const handle = run.runners.get(op.taskId) as RunnerHandle | undefined;
    if (!handle || typeof (handle as any).send !== 'function') return;
    if (duplicate && confidence >= 0.75) {
      try { (handle as any).send({ type: 'finding-suppressed', findingId: op.findingId, rationale }); } catch {}
        (this as any).globalEmitter.emit('event', { type: 'finding-updated', runId, update: { id: op.findingId, status: 'suppressed', triage: { confirmed: false, confidence, rationale } } });
      // Remember suppressed fingerprint across runs
      const rec = run.findings.get(op.findingId);
      if (rec) {
        const fp = this.computeFindingFingerprint(run, {
          localFindingId: 'x',
          taskId: rec.taskId,
          file: path.isAbsolute(rec.file) ? rec.file : path.join(run.cwd, rec.file),
          lineStart: rec.lineStart,
          lineEnd: rec.lineEnd,
          ruleId: rec.ruleId,
          categories: rec.categories,
          severityHint: rec.severityHint,
          title: rec.title,
          summary: rec.summary,
          why: rec.why,
          snippetHash: '',
          createdAt: rec.createdAt
        } as any);
        let set = this.globalSuppressedByCwd.get(run.cwd);
        if (!set) {
          set = new Set();
          this.globalSuppressedByCwd.set(run.cwd, set);
        }
        set.add(fp);
      }
    } else {
      try { (handle as any).send({ type: 'finding-allow-triage', findingId: op.findingId }); } catch {}
      (this as any).globalEmitter.emit('event', { type: 'finding-updated', runId, update: { id: op.findingId, status: 'triaging' } });
    }
  }

  async retryFinding(runId: string, findingId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    const taskId = run.findingOwners.get(findingId);
    if (!taskId) return;
    const handle = run.runners.get(taskId);
    if (!handle || typeof (handle as any).send !== 'function') return;
    (handle as any).send({ type: 'retry-finding', findingId });
  }

  private lookupCanonicalByFingerprint(run: RunState, fingerprint: string): string | null {
    return run.fingerprintToCanonical.get(fingerprint) ?? null;
  }

  private isFirstForFingerprint(run: RunState, fp: string, canonical: string): boolean {
    // Already mapped fingerprint means not first
    return run.fingerprintToCanonical.get(fp) === canonical &&
      Array.from(run.findingAliases.values()).filter((id) => id === canonical).length === 1;
  }

  async stop(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    run.active = false;
    try {
      run.scanner?.postMessage({ type: 'cancel' });
      run.scanner?.terminate();
    } catch {}
    for (const handle of run.runners.values()) {
      try {
        handle.cancel();
      } catch {}
    }
    run.runners.clear();
    this.emit({ type: 'run-stopped', runId, reason: 'user', summary: this.summarize(run) });
  }

  private emit(event: CoordinatorEvent): void {
    this.globalEmitter.emit('event', event);
  }

  private summarize(run: RunState): { tasks: number; completed: number; failed: number; canceled: number; issues: number } {
    const values = Array.from(run.tasks.values());
    const tasks = values.length;
    const completed = values.filter((t) => t.status === 'completed').length;
    const failed = values.filter((t) => t.status === 'failed').length;
    const canceled = values.filter((t) => t.status === 'canceled').length;
    const issues = run.issueFingerprints.size;
    return { tasks, completed, failed, canceled, issues };
  }
}
