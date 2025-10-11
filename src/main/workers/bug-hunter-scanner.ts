import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs/promises';
import path from 'node:path';

type WorkerInput = {
  runId: string;
  cwd: string;
  instruction: string;
  maxTasks: number;
  timeBudgetMs: number;
};

type TaskOut = {
  type: 'task';
  task: { id: string; title: string; targets: Array<{ path: string }> };
};

type DoneOut = { type: 'done'; count: number };

const input = workerData as WorkerInput;
let canceled = false;

parentPort?.on('message', (msg: any) => {
  if (msg?.type === 'cancel') {
    canceled = true;
  }
});

const now = () => Date.now();

async function scan(): Promise<void> {
  const start = now();
  const targets: string[] = [];
  const roots = ['src/main', 'src/renderer', 'src/shared'];
  for (const rel of roots) {
    const dir = path.join(input.cwd, rel);
    try {
      const stat = await fs.stat(dir).catch(() => null);
      if (stat?.isDirectory()) {
        await collect(dir, targets, input.maxTasks, input.timeBudgetMs, start);
      }
    } catch {}
  }

  let count = 0;
  for (const t of targets.slice(0, input.maxTasks)) {
    if (canceled) break;
    const title = `Investigate ${path.relative(input.cwd, t)}`;
    parentPort?.postMessage({ type: 'task', task: { id: `task_${count + 1}`, title, targets: [{ path: t }] } } as TaskOut);
    count += 1;
  }

  parentPort?.postMessage({ type: 'done', count } as DoneOut);
}

async function collect(dir: string, out: string[], limit: number, budgetMs: number, start: number): Promise<void> {
  if (canceled) return;
  if (out.length >= limit) return;
  if (now() - start > budgetMs) return;
  let entries: string[] = [];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry);
    if (now() - start > budgetMs) return;
    try {
      const stat = await fs.stat(full);
      if (stat.isDirectory()) {
        // Prefer directories with risky names
        if (/ipc|git|auth|token|shell|worktree/i.test(full)) {
          out.push(full);
          if (out.length >= limit) return;
        }
        await collect(full, out, limit, budgetMs, start);
      } else if (stat.isFile()) {
        if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry)) {
          // simple heuristic: high LOC or noteworthy keywords
          const sz = stat.size;
          if (sz > 16_000 || /main\.|preload|ipc|terminal|git|worktree/.test(full)) {
            out.push(full);
          }
          if (out.length >= limit) return;
        }
      }
    } catch {}
  }
}

void scan();

