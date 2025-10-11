import { fork, ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { resolveBugHunterRunnerPath } from './resolve-runner-path';
import type { BugHunterCapabilities, PoolMode, BugHunterIssue, TaskProgressPayload } from '../../shared/contracts/bug-hunter';
import { getBugHunterBootstrapPayload } from './codex-bootstrap';

type RunnerChild = {
  proc: ChildProcess;
  ready: boolean;
};

interface InitOptions {
  probeTimeoutMs?: number;
  minParallel?: number;
  forceForkedMode?: boolean;
}

const DEFAULT_MIN_PARALLEL = 2;
const DEFAULT_PROBE_TIMEOUT = 2000;

export class BugHunterAgentPool extends EventEmitter {
  private ready: boolean = false;
  private capabilities: BugHunterCapabilities | null = null;
  private runners: RunnerChild[] = [];
  private initializing: Promise<void> | null = null;

  init(options: InitOptions = {}): Promise<void> {
    super.constructor;
    if (this.initializing) return this.initializing;
    const { probeTimeoutMs = DEFAULT_PROBE_TIMEOUT, minParallel = DEFAULT_MIN_PARALLEL, forceForkedMode } = options;
    this.initializing = this.probe({ probeTimeoutMs, minParallel, forceForkedMode })
      .then(() => {
        this.ready = true;
        if (this.capabilities) {
          this.emit('capabilities', this.capabilities);
        }
      })
      .catch((error) => {
        // Surface error but keep pool in a disabled state
        // eslint-disable-next-line no-console
        console.error('[bug-hunter] pool init failed', error);
        this.ready = false;
        this.capabilities = null;
      });
    return this.initializing;
  }

  isReady(): boolean {
    return this.ready;
  }

  getCapabilities(): BugHunterCapabilities | null {
    return this.capabilities;
  }

  async dispose(): Promise<void> {
    for (const r of this.runners) {
      try {
        r.proc.kill('SIGTERM');
      } catch {}
    }
    this.runners = [];
  }

  private async probe(opts: { probeTimeoutMs: number; minParallel: number; forceForkedMode?: boolean }): Promise<void> {
    // For now, we assume forked mode as the safe default; in-process mode can be added after verifying Codex concurrency.
    const mode: PoolMode = 'forked';
    const runnerPath = resolveBugHunterRunnerPath();

    // Smoke test: concurrently start `minParallel` runners and wait for ready ACKs.
    const target = Math.max(1, opts.minParallel);
    const promises: Promise<void>[] = [];

    for (let i = 0; i < target; i += 1) {
      promises.push(
        new Promise<void>((resolve, reject) => {
          const child = fork(runnerPath, {
            stdio: ['ignore', 'pipe', 'pipe', 'ipc']
          });
          const runner: RunnerChild = { proc: child, ready: false };
          this.runners.push(runner);

          const timeout = setTimeout(() => {
            cleanup();
            try {
              child.kill('SIGTERM');
            } catch {}
            reject(new Error('Runner probe timeout'));
          }, opts.probeTimeoutMs);

          const onMessage = (msg: any) => {
            if (msg?.type === 'bootstrap:received') {
              // ignore
              return;
            }
            if (msg?.type === 'ready') {
              runner.ready = true;
              cleanup();
              try {
                child.send({ type: 'shutdown' });
              } catch {}
              resolve();
            }
          };

          const cleanup = () => {
            clearTimeout(timeout);
            child.off('message', onMessage);
            child.stdout?.removeAllListeners();
            child.stderr?.removeAllListeners();
          };

          child.on('message', onMessage);
          child.on('error', (err) => {
            cleanup();
            reject(err);
          });
          child.on('exit', (code) => {
            if (!runner.ready) {
              cleanup();
              reject(new Error(`Runner exited before ready (code ${code})`));
            }
          });

          // Send minimal bootstrap so runner can reach ready
          child.send({ type: 'bootstrap', payload: { baseUrl: 'http://local', token: 'stub', model: 'stub' } });
        })
      );
    }

    await Promise.all(promises);

    this.capabilities = {
      mode,
      maxConcurrent: target,
      minParallel: opts.minParallel,
      forcedByConfig: Boolean(opts.forceForkedMode)
    };
    // Emit immediately if listeners are already attached
    this.emit('capabilities', this.capabilities);
  }

  runTask(params: {
    cwd: string;
    instruction: string;
    taskId: string;
    targets: Array<{ path: string }>;
    modelReview?: string | null;
    modelTriage?: string | null;
    effortReview?: 'low'|'medium'|'high'|'minimal' | null;
    effortTriage?: 'low'|'medium'|'high'|'minimal' | null;
    onProgress: (payload: TaskProgressPayload) => void;
    onLog: (line: string) => void;
    onFindingCreated: (finding: import('../../shared/contracts/bug-hunter').BugHunterFinding) => import('../../shared/contracts/bug-hunter').FindingRegisteredAck;
    onIssue: (issue: Omit<BugHunterIssue, 'id' | 'fingerprint' | 'createdAt'>) => void;
    onFindingUpdated?: (update: any) => void;
    onSemanticDupResult?: (opId: string, duplicate: boolean, confidence: number, rationale?: string) => void;
    onStatusNote?: (text: string) => void;
    onArtifact?: (artifact: { kind: 'transcript'|'result'; content: unknown; findingId?: string }) => void;
    onDone: () => void;
    onError: (message: string) => void;
  }): { cancel: () => void; send: (msg: any) => void } {
    // Currently always fork per task for isolation/concurrency.
    const runnerPath = resolveBugHunterRunnerPath();
    const child = fork(runnerPath, {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      cwd: params.cwd
    });

    let ready = false;
    let canceled = false;

    const kill = (signal: NodeJS.Signals = 'SIGTERM') => {
      try {
        child.kill(signal);
      } catch {}
    };

    const bootstrapTimeout = setTimeout(() => {
      if (!ready) {
        cleanup();
        params.onError('bootstrap-timeout');
        kill('SIGKILL');
      }
    }, 1500);
    const readyTimeout = setTimeout(() => {
      if (!ready) {
        cleanup();
        params.onError('ready-timeout');
        kill('SIGKILL');
      }
    }, 5000);

    const cleanup = () => {
      clearTimeout(bootstrapTimeout);
      clearTimeout(readyTimeout);
      child.off('message', onMessage);
      child.stdout?.removeAllListeners();
      child.stderr?.removeAllListeners();
      child.removeAllListeners();
    };

    const onMessage = (msg: any) => {
      switch (msg?.type) {
        case 'bootstrap:received':
          // no-op
          break;
        case 'ready':
          ready = true;
          // Once ready, start the task
          try {
            child.send({
              type: 'start-task',
              taskId: params.taskId,
              instruction: params.instruction,
              targets: params.targets,
              timeoutMs: 60_000
            });
          } catch (error) {
            params.onError((error as Error).message);
          }
          break;
        case 'finding-created': {
          try {
            const ack = params.onFindingCreated(msg.finding);
            child.send({ type: 'finding-registered', ack });
          } catch (error) {
            params.onLog(`[bug-hunter] finding register error: ${(error as Error).message}`);
          }
          break;
        }
        case 'progress':
          params.onProgress(msg.payload);
          break;
        case 'log':
          params.onLog(msg.line);
          break;
        case 'task-status-note':
          try { params.onStatusNote?.(String(msg.text || '')); } catch {}
          break;
        case 'finding-status-note': {
          const id = String(msg.findingId || '');
          const text = String(msg.text || '');
          if (id && text) {
            try { params.onFindingUpdated?.({ id, note: text }); } catch {}
          }
          break;
        }
        case 'task-artifact':
          try {
            params.onArtifact?.({ kind: msg.kind, content: msg.content, findingId: msg.findingId });
          } catch {}
          try {
            const sz = typeof msg.content === 'string' ? msg.content.length : (msg.content ? JSON.stringify(msg.content).length : 0);
            params.onLog?.(`[bug-hunter] artifact received: task=${params.taskId} kind=${msg.kind} size=${sz}`);
          } catch {}
          break;
        case 'finding-updated':
          params.onFindingUpdated?.(msg.update);
          break;
        case 'semantic-dup-result':
          try {
            params.onSemanticDupResult?.(
              String(msg.opId ?? ''),
              Boolean(msg.duplicate),
              typeof msg.confidence === 'number' ? msg.confidence : 0,
              typeof msg.rationale === 'string' ? msg.rationale : undefined
            );
          } catch {}
          break;
        case 'issue':
          params.onIssue({ taskId: msg.taskId, ...msg.issue });
          try { params.onLog?.(`[bug-hunter] issue received: task=${params.taskId} title=${String(msg.issue?.title || '')}`); } catch {}
          break;
        case 'done':
          // Investigation phase complete. Keep runner alive to handle semantic-dedupe and triage.
          // We intentionally do NOT kill here; the child will exit on its own when idle.
          try { params.onDone(); } catch {}
          break;
        case 'canceled':
          cleanup();
          params.onError('canceled');
          kill('SIGTERM');
          break;
        case 'error':
          cleanup();
          params.onError(msg.error ?? 'runner-error');
          kill('SIGTERM');
          break;
        default:
          break;
      }
    };

    child.on('message', onMessage);
    child.on('error', (err) => {
      cleanup();
      params.onError((err as Error).message);
    });
    child.on('exit', (code) => {
      cleanup();
      if (!canceled && code !== 0 && !ready) {
        params.onError(`runner-exited:${code}`);
      }
    });

    // Pipe stdout/stderr as logs
    child.stdout?.on('data', (buf) => params.onLog(String(buf)));
    child.stderr?.on('data', (buf) => params.onLog(String(buf)));

    // Send bootstrap payload (with optional model/effort overrides)
    try {
      const payload = getBugHunterBootstrapPayload({
        reviewModel: params.modelReview || undefined,
        triageModel: params.modelTriage || undefined,
        reviewEffort: (params.effortReview ?? undefined) as any,
        triageEffort: (params.effortTriage ?? undefined) as any,
      });
      child.send({ type: 'bootstrap', payload });
    } catch (error) {
      params.onError((error as Error).message);
    }

    return {
      cancel: () => {
        canceled = true;
        try {
          child.send({ type: 'cancel', taskId: params.taskId });
        } catch {}
        setTimeout(() => kill('SIGKILL'), 1000);
      },
      send: (msg: any) => {
        try { child.send(msg); } catch {}
      }
    };
  }
}
