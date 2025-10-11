/*
 * Bug Hunter Runner (forked process entrypoint)
 * - Receives a bootstrap payload (credentials/config) via IPC and ACKs receipt.
 * - Initializes lightweight state, then signals `ready`.
 * - Accepts `start-task` messages, emits progress/log/issues, and `done`.
 * - Supports `cancel` and `shutdown`.
 */
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execCodex } from './codex-exec';

type BootstrapPayload = {
  baseUrl?: string;
  token?: string;
  model?: string;
  reviewModel?: string;
  triageModel?: string;
  reviewEffort?: 'low'|'medium'|'high'|'minimal';
  triageEffort?: 'low'|'medium'|'high'|'minimal';
  limits?: {
    maxTokens?: number;
  };
};

type StartTaskMsg = {
  type: 'start-task';
  taskId: string;
  instruction: string;
  targets: { path: string }[];
  timeoutMs?: number;
};

type BootstrapMsg = {
  type: 'bootstrap';
  payload: BootstrapPayload;
};

type CancelMsg = {
  type: 'cancel';
  taskId?: string;
};

type ShutdownMsg = {
  type: 'shutdown';
};

type Inbound = StartTaskMsg | BootstrapMsg | CancelMsg | ShutdownMsg;

const state = {
  bootstrapped: false,
  payload: null as BootstrapPayload | null,
  currentTask: null as null | { id: string; cancelled: boolean },
  findings: new Map<string, {
    acked: boolean;
    allowed: boolean;
    suppressed: boolean;
    triaged?: boolean;
    pendingSemantic?: boolean;
    canonicalId?: string;
    ackTimer?: NodeJS.Timeout;
    pendingTimer?: NodeJS.Timeout;
    promote: () => void;
    taskId?: string;
    file?: string;
    lineStart?: number;
    ruleId?: string;
    title?: string;
    summary?: string;
    why?: string;
    severityHint?: 'low'|'medium'|'high'|'critical';
  }>(),
  localCounter: 0
};

const safeSend = (msg: unknown) => {
  if (process.send) {
    try {
      process.send(msg);
    } catch (_) {
      // ignore
    }
  }
};

const zeroize = () => {
  state.payload = null;
};

const handleBootstrap = async (payload: BootstrapPayload) => {
  state.payload = payload;
  state.bootstrapped = true;
  safeSend({ type: 'bootstrap:received' });
  // Simulate client init; in real impl we'd construct the Codex client here.
  await delay(50);
  safeSend({ type: 'ready' });
};

const runTask = async (input: StartTaskMsg) => {
  if (!state.bootstrapped) {
    safeSend({ type: 'error', error: 'Not bootstrapped' });
    return;
  }
  state.currentTask = { id: input.taskId, cancelled: false };
  const startedAt = Date.now();
  // Task-level timeout is optional; default disabled per product guidance.
  // Configure via BH_TASK_TIMEOUT_MS or input.timeoutMs (if provided explicitly).
  const configuredTimeout = ((): number => {
    const envVal = Number(process.env.BH_TASK_TIMEOUT_MS || '0');
    if (Number.isFinite(envVal) && envVal > 0) return envVal;
    if (Number.isFinite(input.timeoutMs ?? NaN) && (input.timeoutMs as number) > 0) return input.timeoutMs as number;
    return 0; // disabled
  })();
  safeSend({ type: 'progress', taskId: input.taskId, payload: { phase: 'analyzing', progress: 0 } });
  safeSend({ type: 'log', taskId: input.taskId, line: `Analyzing ${input.targets.length} target(s)…` });

  // Resolve files to analyze (expand directories)
  const files = await resolveTargetFiles(input.targets.map((t) => t.path), 200);
  const total = files.length || 1;
  let analyzed = 0;
  const allowHeuristics = process.env.BH_ENABLE_HEURISTIC_FINDINGS === '1';
  for (const file of files) {
    if (!state.currentTask || state.currentTask.cancelled) {
      safeSend({ type: 'canceled', taskId: input.taskId });
      state.currentTask = null;
      return;
    }
    try {
      const source = await fs.readFile(file, 'utf8');
      if (allowHeuristics) {
        analyzeSource(input.taskId, file, source);
      }
    } catch (error) {
      safeSend({ type: 'log', taskId: input.taskId, line: `Failed to read ${file}: ${(error as Error).message}` });
    }
    analyzed += 1;
    safeSend({
      type: 'progress',
      taskId: input.taskId,
      payload: { phase: 'analyzing', file, progress: Math.min(0.99, analyzed / total) }
    });
  }

  // Always run a Codex investigation pass to generate candidate findings for this task
  try {
    safeSend({ type: 'task-status-note', taskId: input.taskId, text: 'Starting Codex investigation…' });
    await runInvestigationCodex(input.taskId, input.instruction, files);
    safeSend({ type: 'task-status-note', taskId: input.taskId, text: 'Investigation complete' });
  } catch (error) {
    const msg = String((error as Error).message || 'unknown');
    safeSend({ type: 'log', taskId: input.taskId, line: `[runner] investigation failed: ${msg}` });
    safeSend({ type: 'task-status-note', taskId: input.taskId, text: `Investigation failed: ${msg}` });
  }

  const elapsed = Date.now() - startedAt;
  if (configuredTimeout > 0 && elapsed > configuredTimeout) {
    // Prefer graceful completion rather than failing the task; STOP continues to cancel explicitly.
    safeSend({ type: 'done', taskId: input.taskId });
  } else {
    safeSend({ type: 'done', taskId: input.taskId });
  }
  state.currentTask = null;
  scheduleIdleCheck();
};

async function resolveTargetFiles(targets: string[], cap: number): Promise<string[]> {
  const out: string[] = [];
  for (const t of targets) {
    if (out.length >= cap) break;
    try {
      const stat = await fs.stat(t);
      if (stat.isDirectory()) {
        await collectFiles(t, out, cap);
      } else if (stat.isFile() && isCodeFile(t)) {
        out.push(t);
      }
    } catch {
      // ignore
    }
  }
  return out;
}

async function collectFiles(dir: string, out: string[], cap: number): Promise<void> {
  if (out.length >= cap) return;
  const entries = await fs.readdir(dir).catch(() => []);
  for (const name of entries) {
    if (out.length >= cap) return;
    const full = path.join(dir, name);
    try {
      const stat = await fs.stat(full);
      if (stat.isDirectory()) {
        if (/node_modules|dist|build|\.git/.test(name)) continue;
        await collectFiles(full, out, cap);
      } else if (stat.isFile() && isCodeFile(full)) {
        out.push(full);
      }
    } catch {
      // ignore
    }
  }
}

function isCodeFile(p: string): boolean {
  return /\.(ts|tsx|js|mjs|cjs)$/.test(p);
}

function analyzeSource(taskId: string, file: string, source: string) {
  const lines = source.split(/\r?\n/);
  const propose = (
    severityHint: 'low' | 'medium' | 'high' | 'critical',
    line: number,
    ruleId: string,
    title: string,
    summary: string,
    why: string
  ) => {
    const localFindingId = `f${++state.localCounter}`;
    const snippetHash = hashSnippet((lines[line - 1] ?? '').slice(0, 400));
    state.findings.set(localFindingId, {
      acked: false,
      allowed: false,
      suppressed: false,
      taskId,
      file,
      lineStart: line,
      ruleId,
      title,
      summary,
      why,
      severityHint,
      promote: () => {
        // Without Codex triage for now, promote directly to issue
        safeSend({
          type: 'issue',
          taskId,
          issue: { file, lineStart: line, lineEnd: line, severity: severityHint, title, detail: summary }
        });
      }
    });
    const finding = {
      localFindingId,
      taskId,
      file,
      lineStart: line,
      lineEnd: line,
      ruleId,
      categories: [ruleId],
      severityHint,
      title,
      summary,
      why,
      snippetHash,
      createdAt: Date.now()
    };
    safeSend({ type: 'finding-created', finding });
    startAckTimer(localFindingId);
  };

  const patterns: Array<{ re: RegExp; title: string; severity: 'low' | 'medium' | 'high' | 'critical'; note?: string }> = [
    { re: /child_process\.(exec|execSync|spawn|spawnSync)\s*\(/, title: 'Shell command execution', severity: 'high' },
    { re: /shell\.openExternal\s*\(/, title: 'shell.openExternal call', severity: 'medium' },
    { re: /eval\s*\(/, title: 'Use of eval()', severity: 'high' },
    { re: /ipcMain\.(on|handle)\s*\(/, title: 'ipcMain handler', severity: 'medium' },
    { re: /ipcRenderer\.(send|invoke)\s*\(/, title: 'ipcRenderer call', severity: 'low' },
    { re: /contextIsolation\s*:\s*false/, title: 'contextIsolation disabled', severity: 'critical' },
    { re: /nodeIntegration\s*:\s*true/, title: 'nodeIntegration enabled', severity: 'high' },
    { re: /eslint-disable/, title: 'eslint-disable present', severity: 'low' },
    { re: /\/\/\s*(TODO|FIXME)/, title: 'TODO/FIXME comment', severity: 'low' },
    { re: /catch\s*\(.*\)\s*\{\s*\}/, title: 'Empty catch block', severity: 'medium' },
    { re: /:\s*any\b/, title: 'Type any used', severity: 'low' }
  ];

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    for (const p of patterns) {
      if (p.re.test(lineText)) {
        const snippet = lineText.trim().slice(0, 300);
        propose(p.severity, i + 1, p.title.toLowerCase().replace(/\s+/g, '_'), p.title, snippet, p.title);
      }
    }
  }
}

function hashSnippet(text: string): string {
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

process.on('message', async (msg: any) => {
  try {
    switch (msg.type) {
      case 'bootstrap':
        await handleBootstrap(msg.payload);
        break;
      case 'finding-registered': {
        const ack = msg.ack as { localFindingId: string; canonicalFindingId: string; triageAllowed: boolean };
        const f = state.findings.get(ack.localFindingId);
        if (!f) break;
        f.acked = true;
        f.canonicalId = ack.canonicalFindingId;
        clearAckTimer(ack.localFindingId);
        if (ack.triageAllowed) {
          f.allowed = true;
          safeSend({ type: 'finding-updated', update: { id: f.canonicalId, status: 'triaging' } });
          // Build context and start Codex triage
          const ctx = await buildContextForFinding(f);
          try {
            await runTriage(f, ctx);
          } catch (error) {
            safeSend({ type: 'finding-updated', update: { id: f.canonicalId, status: 'failed', triage: { confirmed: false, confidence: 0, rationale: String((error as Error).message || 'triage failed') } } });
          }
        } else {
          // Pending semantic dedupe; do not mark suppressed yet.
          f.pendingSemantic = true;
        }
        state.findings.set(ack.localFindingId, f);
        scheduleIdleCheck();
        break;
      }
      case 'start-task':
        await runTask(msg);
        break;
      case 'retry-finding': {
        const id = msg.findingId as string;
        const record = Array.from(state.findings.values()).find((f) => f.canonicalId === id);
        if (record) {
          safeSend({ type: 'finding-updated', update: { id, status: 'triaging' } });
          const ctx = await buildContextForFinding(record);
          await runTriage(record, ctx).catch((error) => {
            safeSend({ type: 'finding-updated', update: { id, status: 'failed', triage: { confirmed: false, confidence: 0, rationale: String((error as Error).message || 'triage failed') } } });
          });
        }
        break;
      }
      case 'finding-allow-triage': {
        const id = msg.findingId as string;
        const record = Array.from(state.findings.values()).find((f) => f.canonicalId === id);
        if (record) {
          record.pendingSemantic = false;
          safeSend({ type: 'finding-updated', update: { id, status: 'triaging' } });
          const ctx = await buildContextForFinding(record);
          await runTriage(record, ctx).catch((error) => {
            safeSend({ type: 'finding-updated', update: { id, status: 'failed', triage: { confirmed: false, confidence: 0, rationale: String((error as Error).message || 'triage failed') } } });
          });
          scheduleIdleCheck();
        }
        break;
      }
      case 'finding-suppressed': {
        const id = msg.findingId as string;
        const record = Array.from(state.findings.values()).find((f) => f.canonicalId === id);
        if (record) {
          record.suppressed = true;
          record.pendingSemantic = false;
          record.triaged = true;
          safeSend({ type: 'finding-updated', update: { id, status: 'suppressed' } });
        }
        scheduleIdleCheck();
        break;
      }
      case 'semantic-dup-check': {
        const opId = String(msg.opId || '');
        const ctx = msg.context || {};
        try {
          const res = await execCodex({
            cwd: process.cwd(),
            prompt: buildSemanticPrompt(ctx),
            model: state.payload?.model || process.env.CODEX_MODEL || null,
            hardTimeoutMs: Number(process.env.BH_SEMANTIC_HARD_TIMEOUT_MS || 1000),
            idleTimeoutMs: Number(process.env.BH_SEMANTIC_IDLE_TIMEOUT_MS || 500),
            onLog: (chunk, src) => safeSend({ type: 'task-log', taskId: state.currentTask?.id || '', line: `[semantic ${src}] ${chunk}` })
          });
          let verdict: any = null;
          try { verdict = JSON.parse(res.message); } catch {}
          const duplicate = Boolean(verdict?.duplicate);
          const confidence = typeof verdict?.confidence === 'number' ? verdict.confidence : 0;
          const rationale = typeof verdict?.rationale === 'string' ? verdict.rationale : undefined;
          safeSend({ type: 'semantic-dup-result', opId, duplicate, confidence, rationale });
        } catch (error) {
          safeSend({ type: 'semantic-dup-result', opId, duplicate: false, confidence: 0, rationale: String((error as Error).message || 'semantic check failed') });
        }
        break;
      }
      case 'cancel':
        if (state.currentTask && (!msg.taskId || msg.taskId === state.currentTask.id)) {
          state.currentTask.cancelled = true;
        }
        break;
      case 'shutdown':
        zeroize();
        process.exit(0);
        break;
      default:
        safeSend({ type: 'error', error: `Unknown message: ${(msg as any)?.type}` });
    }
  } catch (error) {
    safeSend({ type: 'error', error: (error as Error).message });
  }
});

process.on('SIGTERM', () => {
  zeroize();
  process.exit(0);
});

process.on('SIGINT', () => {
  zeroize();
  process.exit(0);
});
const startAckTimer = (localId: string) => {
  const timer = setTimeout(() => {
    const f = state.findings.get(localId);
    if (!f || f.acked) return;
    // No ACK received within timeout; suppress to avoid token usage
    f.suppressed = true;
    state.findings.set(localId, f);
    safeSend({ type: 'log', taskId: state.currentTask?.id, line: `Finding ${localId} suppressed due to missing ACK` });
  }, 1500);
  const entry = state.findings.get(localId);
  if (entry) {
    entry.ackTimer = timer as unknown as NodeJS.Timeout;
  }
};

const clearAckTimer = (localId: string) => {
  const f = state.findings.get(localId);
  if (f?.ackTimer) {
    clearTimeout(f.ackTimer);
    f.ackTimer = undefined;
  }
};

async function buildContextForFinding(f: any): Promise<{ file: string; lineStart: number; lineEnd: number; code: string; ruleId: string; categories: string[]; severityHint: string; why: string; summary: string }> {
  const file = f.file as string;
  const lineStart = Number(f.lineStart) || 1;
  let code = '';
  try {
    const content = await fs.readFile(file, 'utf8');
    const lines = content.split(/\r?\n/);
    const start = Math.max(0, lineStart - 31);
    const end = Math.min(lines.length, lineStart + 30);
    code = lines.slice(start, end).join('\n');
  } catch {}
  return {
    file,
    lineStart,
    lineEnd: lineStart,
    code,
    ruleId: String(f.ruleId || ''),
    categories: Array.isArray(f.categories) ? f.categories : (f.ruleId ? [String(f.ruleId)] : []),
    severityHint: String(f.severityHint || 'medium'),
    why: String(f.why || ''),
    summary: String(f.summary || '')
  };
}

async function runTriage(f: any, ctx: any): Promise<void> {
  const prompt = buildTriagePrompt({ ...ctx, summary: f.summary, why: f.why, severityHint: f.severityHint, ruleId: f.ruleId, categories: ctx.categories });
  const hardTimeoutMs = Number(process.env.BH_TRIAGE_HARD_TIMEOUT_MS || 900000);
  const idleTimeoutMs = Number(process.env.BH_TRIAGE_IDLE_TIMEOUT_MS || 180000);
  // Use the owning taskId recorded with the finding; fall back to the current task id
  const taskId = (f && typeof f.taskId === 'string' && f.taskId) || state.currentTask?.id || '';
  let transcript = '';
  const triageModel = state.payload?.triageModel || state.payload?.model || process.env.CODEX_MODEL || null;
  const profile = process.env.CODEX_PROFILE_BUG_HUNTER || process.env.CODEX_PROFILE || undefined;
  safeSend({ type: 'log', taskId, line: `[investigator] model=${triageModel ?? '(default)'} profile=${profile ? 'set' : 'unset'}` });
  let res;
  try {
    res = await execCodex({
      cwd: process.cwd(),
      prompt,
      model: triageModel,
      hardTimeoutMs,
      idleTimeoutMs,
      configOverrides: state.payload?.triageEffort ? { model_reasoning_effort: state.payload.triageEffort } : undefined,
      onLog: (chunk, src) => {
        const text = String(chunk || '');
        transcript += text;
        safeSend({ type: 'task-log', taskId, line: `[codex ${src}] ${text}` });
        // Extract latest ** ... ** status notes and emit to coordinator
        try {
          const matches = Array.from(text.matchAll(/\*\*([^*]+)\*\*/g));
          if (matches.length > 0) {
            const last = matches[matches.length - 1][1].trim();
            if (last) {
              safeSend({ type: 'task-status-note', taskId, text: last });
              if (f.canonicalId) {
                safeSend({ type: 'finding-status-note', findingId: f.canonicalId, text: last });
              }
            }
          }
        } catch {}
      },
      onHeartbeat: () => safeSend({ type: 'task-progress', taskId, payload: { phase: 'analyzing' } })
    });
    // Emit raw stdout/stderr for triage runs as well
    try { safeSend({ type: 'task-artifact', taskId, kind: 'raw', content: { stdout: res.stdout, stderr: res.stderr }, findingId: f.canonicalId }); } catch {}
  } catch (err) {
    const msg = String((err as Error)?.message || '');
    if (/Unsupported model/i.test(msg)) {
      safeSend({ type: 'log', taskId, line: '[triage] retrying without --model flag' });
      res = await execCodex({
        cwd: process.cwd(),
        prompt,
        model: null,
        hardTimeoutMs,
        idleTimeoutMs,
        configOverrides: state.payload?.triageEffort ? { model_reasoning_effort: state.payload.triageEffort } : undefined,
        onLog: (chunk, src) => {
          const text = String(chunk || '');
          transcript += text;
          safeSend({ type: 'task-log', taskId, line: `[codex ${src}] ${text}` });
        },
        onHeartbeat: () => safeSend({ type: 'task-progress', taskId, payload: { phase: 'analyzing' } })
      });
      try { safeSend({ type: 'task-artifact', taskId, kind: 'raw', content: { stdout: res.stdout, stderr: res.stderr }, findingId: f.canonicalId }); } catch {}
    } else {
      throw err;
    }
  }
  let triage: any = null;
  try {
    triage = JSON.parse(res.message);
  } catch (error) {
    // Last chance: try to find any JSON object in stdout that looks like triage schema
    triage = tryParseTriageFromTranscript(transcript);
    if (!triage) {
      // Emit transcript artifact for debugging and attach a fallback result so UI can show context
      safeSend({ type: 'task-artifact', taskId, kind: 'transcript', content: transcript, findingId: f.canonicalId });
      const fallback = {
        confirmed: false,
        severity: String(f.severityHint || 'medium'),
        confidence: 0,
        categories: Array.isArray(ctx.categories) ? ctx.categories : [],
        description: String(f.title || 'Unparsed triage result'),
        recommendation: 'See transcript for details',
        rationale: 'Triage parse failed'
      };
      safeSend({ type: 'task-artifact', taskId, kind: 'result', content: fallback, findingId: f.canonicalId });
      throw new Error('invalid triage output');
    }
  }
  // Emit artifacts: result JSON and transcript (capped length)
  safeSend({ type: 'task-artifact', taskId, kind: 'result', content: triage, findingId: f.canonicalId });
  const capped = transcript.length > 1_000_000 ? transcript.slice(-1_000_000) : transcript;
  safeSend({ type: 'task-artifact', taskId, kind: 'transcript', content: capped, findingId: f.canonicalId });

  // Validate schema to prevent drift
  if (!validateTriageResult(triage)) {
    throw new Error('invalid triage schema');
  }
  if (triage && triage.confirmed === true) {
    const sev = typeof triage.severity === 'string' ? triage.severity : (f.severityHint || 'medium');
    safeSend({ type: 'finding-updated', update: { id: f.canonicalId, status: 'confirmed', triage: { confirmed: true, confidence: triage.confidence ?? 0.8, severity: sev, rationale: triage.rationale } } });
    safeSend({ type: 'issue', taskId, issue: { file: ctx.file, lineStart: ctx.lineStart, lineEnd: ctx.lineEnd, severity: sev, title: triage.description || (f.title || 'Confirmed issue'), detail: triage.recommendation || (f.summary || 'See details') } });
  } else {
    safeSend({ type: 'finding-updated', update: { id: f.canonicalId, status: 'rejected', triage: { confirmed: false, confidence: triage?.confidence ?? 0, rationale: triage?.rationale || 'Not confirmed' } } });
  }
  // Mark triage completion for idle detection
  try {
    for (const [key, val] of state.findings.entries()) {
      if (val.canonicalId === f.canonicalId) {
        val.triaged = true;
        state.findings.set(key, val);
        break;
      }
    }
  } catch {}
  scheduleIdleCheck();
}

async function runInvestigationCodex(taskId: string, userInstruction: string, files: string[]): Promise<void> {
  // Build review-style prompt and instruct JSON-only ReviewOutputEvent
  const prompt = buildReviewPrompt(userInstruction, files.map((p) => path.relative(process.cwd(), p) || p));
  const hardTimeoutMs = Number(process.env.BH_INVEST_HARD_TIMEOUT_MS || 15 * 60_000);
  const idleTimeoutMs = Number(process.env.BH_INVEST_IDLE_TIMEOUT_MS || 3 * 60_000);
  let transcript = '';
  const model = state.payload?.reviewModel || state.payload?.model || process.env.CODEX_MODEL || null;
  const profile = process.env.CODEX_PROFILE_BUG_HUNTER || process.env.CODEX_PROFILE || undefined;
  safeSend({ type: 'log', taskId, line: `[review] model=${model ?? '(default)'} profile=${profile ? 'set' : 'unset'}` });
  let res;
  try {
    res = await execCodex({
      cwd: process.cwd(),
      prompt,
      model,
      hardTimeoutMs,
      idleTimeoutMs,
      configOverrides: state.payload?.reviewEffort ? { model_reasoning_effort: state.payload.reviewEffort } : undefined,
      onLog: (chunk, src) => {
        const text = String(chunk || '');
        transcript += text;
        safeSend({ type: 'task-log', taskId, line: `[review ${src}] ${text}` });
        try {
          const matches = Array.from(text.matchAll(/\*\*([^*]+)\*\*/g));
          if (matches.length > 0) {
            const last = matches[matches.length - 1][1].trim();
            if (last) safeSend({ type: 'task-status-note', taskId, text: last });
          }
        } catch {}
      },
      onHeartbeat: () => safeSend({ type: 'task-progress', taskId, payload: { phase: 'analyzing' } })
    });
    // Emit raw stdout/stderr for debugging
    try { safeSend({ type: 'task-artifact', taskId, kind: 'raw', content: { stdout: res.stdout, stderr: res.stderr } }); } catch {}
  } catch (err) {
    const msg = String((err as Error)?.message || '');
    if (/Unsupported model/i.test(msg)) {
      safeSend({ type: 'log', taskId, line: '[review] retrying without --model flag' });
      res = await execCodex({
        cwd: process.cwd(),
        prompt,
        model: null,
        hardTimeoutMs,
        idleTimeoutMs,
        configOverrides: state.payload?.reviewEffort ? { model_reasoning_effort: state.payload.reviewEffort } : undefined,
        onLog: (chunk, src) => {
          const text = String(chunk || '');
          transcript += text;
          safeSend({ type: 'task-log', taskId, line: `[review ${src}] ${text}` });
        },
        onHeartbeat: () => safeSend({ type: 'task-progress', taskId, payload: { phase: 'analyzing' } })
      });
      try { safeSend({ type: 'task-artifact', taskId, kind: 'raw', content: { stdout: res.stdout, stderr: res.stderr } }); } catch {}
    } else {
      throw err;
    }
  }

  // Parse ReviewOutputEvent JSON
  let parsed: any = null;
  // 1) Primary: parse the CLI's final agent_message text
  try {
    parsed = JSON.parse(res.message);
  } catch {}
  // 2) Message salvage: if the model wrapped JSON with prose/fences, extract the last balanced JSON object from the message text
  if (!validateReviewOutput(parsed)) {
    const msgObjs = extractAllJsonObjects(String(res.message || ''));
    for (let i = msgObjs.length - 1; i >= 0; i--) {
      try {
        const cand = JSON.parse(msgObjs[i]!);
        if (validateReviewOutput(cand)) {
          parsed = cand;
          break;
        }
      } catch {}
    }
  }
  // 3) Transcript salvage: scan CLI JSON lines for agent_message.message and parse it
  if (!validateReviewOutput(parsed)) {
    const parsedFromTranscript = tryParseReviewFromTranscript(transcript || '');
    if (parsedFromTranscript && validateReviewOutput(parsedFromTranscript)) {
      parsed = parsedFromTranscript;
    }
  }
  // 4) Fallback: scan transcript for any object that looks like a ReviewOutputEvent
  if (!validateReviewOutput(parsed)) {
    const objs = extractAllJsonObjects(transcript || '');
    for (let i = objs.length - 1; i >= 0 && !validateReviewOutput(parsed); i--) {
      try {
        const cand = JSON.parse(objs[i]!);
        if (validateReviewOutput(cand)) {
          parsed = cand;
          break;
        }
      } catch {}
    }
  }
  if (!validateReviewOutput(parsed)) {
    // Try to salvage findings from any JSON object found in the transcript
    const salvaged = tryExtractFindingsFromTranscript(transcript);
    if (salvaged.length > 0) {
      const minimalResult = {
        findings: salvaged,
        overall_correctness: 'salvaged',
        overall_explanation: 'Parsed from transcript despite invalid primary output',
        overall_confidence_score: 0.5
      };
      safeSend({ type: 'task-artifact', taskId, kind: 'result', content: minimalResult });
      for (const rf of salvaged) {
        if (!state.currentTask || state.currentTask.cancelled) break;
        const converted = await coerceFindingFromReview(taskId, rf);
        if (!converted) continue;
        // Cache so triage can proceed later
        state.findings.set(converted.localFindingId, {
          acked: false,
          allowed: false,
          suppressed: false,
          taskId,
          file: converted.file,
          lineStart: converted.lineStart,
          ruleId: converted.ruleId,
          title: converted.title,
          summary: converted.summary,
          why: converted.why,
          severityHint: converted.severityHint,
          promote: () => {}
        });
        safeSend({ type: 'finding-created', finding: converted });
        startAckTimer(converted.localFindingId);
      }
      safeSend({ type: 'task-status-note', taskId, text: `Review output invalid; salvaged ${salvaged.length} finding(s)` });
    } else {
      // Emit transcript to help debugging and return
      const capped = transcript.length > 1_000_000 ? transcript.slice(-1_000_000) : transcript;
      safeSend({ type: 'task-artifact', taskId, kind: 'transcript', content: capped });
      safeSend({ type: 'task-status-note', taskId, text: 'Review output invalid; see transcript' });
    }
    return;
  }

  // Emit result artifact
  safeSend({ type: 'task-artifact', taskId, kind: 'result', content: parsed });
  safeSend({ type: 'log', taskId, line: `[runner] artifact emitted: result keys=${Object.keys(parsed || {}).length}` });

  // Map findings → BugHunterFinding (repo-relative paths)
  const list: any[] = Array.isArray(parsed.findings) ? parsed.findings : [];
  for (const rf of list) {
    if (!state.currentTask || state.currentTask.cancelled) break;
    const converted = await coerceFindingFromReview(taskId, rf);
    if (!converted) continue;
    // Persist a local record so ACK/triage can proceed even after task completion
    state.findings.set(converted.localFindingId, {
      acked: false,
      allowed: false,
      suppressed: false,
      taskId,
      file: converted.file,
      lineStart: converted.lineStart,
      ruleId: converted.ruleId,
      title: converted.title,
      summary: converted.summary,
      why: converted.why,
      severityHint: converted.severityHint,
      promote: () => {}
    });
    safeSend({ type: 'finding-created', finding: converted });
    safeSend({ type: 'log', taskId, line: `[runner] finding emitted: ${converted.title} @ ${converted.file}:${converted.lineStart}` });
    startAckTimer(converted.localFindingId);
  }
  const capped = transcript.length > 1_000_000 ? transcript.slice(-1_000_000) : transcript;
  safeSend({ type: 'task-artifact', taskId, kind: 'transcript', content: capped });
  safeSend({ type: 'log', taskId, line: `[runner] artifact emitted: transcript length=${capped.length}` });
}

function tryExtractFindingsFromTranscript(transcript: string): any[] {
  const objects = extractAllJsonObjects(transcript || '');
  // Search from the end for the most recent structured payload
  for (let i = objects.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(objects[i]!);
      // Case 1: direct full object with findings
      if (obj && typeof obj === 'object' && Array.isArray(obj.findings) && obj.findings.length > 0) {
        return obj.findings as any[];
      }
      // Case 2: the object itself is a single finding (rare)
      if (obj && typeof obj === 'object' && obj.code_location && obj.title) {
        return [obj];
      }
    } catch {
      // ignore parse errors
    }
  }
  return [];
}

function tryParseReviewFromTranscript(transcript: string): any | null {
  // Walk the codex --json stream; look at both legacy {msg:{type,message}} and
  // new {type:'item.completed', item:{ type, text }} shapes, and parse inner JSON.
  const objects = extractAllJsonObjects(transcript || '');
  for (let i = objects.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(objects[i]!);
      // Legacy pipeline shape
      const msg = (obj && obj.msg && typeof obj.msg.message === 'string') ? obj.msg.message : null;
      if (typeof msg === 'string' && msg.trim()) {
        const inner = stripFences(msg.trim());
        try { const parsed = JSON.parse(inner); if (parsed && typeof parsed === 'object') return parsed; } catch {}
      }
      // Newer auto pipeline shape
      const item = (obj && obj.item) ? obj.item as any : null;
      const type = item?.type;
      const text = typeof item?.text === 'string' ? item.text : undefined;
      if (text && (type === 'agent_message' || type === 'message')) {
        const inner = stripFences(text.trim());
        try { const parsed = JSON.parse(inner); if (parsed && typeof parsed === 'object') return parsed; } catch {}
      }
    } catch {}
  }
  return null;
}

function buildReviewPrompt(userInstruction: string, relFiles: string[]): string {
  const schema = '{\n  "findings": [ {\n    "title": "string",\n    "body": "string",\n    "confidence_score": number,\n    "priority": number,\n    "code_location": { "absolute_file_path": "string", "line_range": { "start": number, "end": number } }\n  } ],\n  "overall_correctness": "string",\n  "overall_explanation": "string",\n  "overall_confidence_score": number\n}';
  const header = [
    'You are Bug Hunter Reviewer. Perform a code review focused on concrete issues in the target files.',
    'Final message MUST be exactly one JSON object that matches this schema (no prose, no code fences):',
    schema,
    '- Findings must include absolute_file_path and a precise line_range.'
  ].join('\n');
  const targets = JSON.stringify(relFiles, null, 2);
  return [
    header,
    '',
    'Targets (repo-relative):',
    targets,
    '',
    'User instruction:',
    userInstruction
  ].join('\n');
}

function validateReviewOutput(obj: any): obj is { findings: any[]; overall_correctness: string; overall_explanation: string; overall_confidence_score: number } {
  if (!obj || typeof obj !== 'object') return false;
  if (!Array.isArray(obj.findings)) return false;
  if (typeof obj.overall_explanation !== 'string') return false;
  if (typeof obj.overall_correctness !== 'string') return false;
  if (typeof obj.overall_confidence_score !== 'number') return false;
  return true;
}

async function coerceFindingFromReview(taskId: string, rf: any): Promise<any | null> {
  try {
    const title = String(rf.title || '').trim();
    const body = String(rf.body || '').trim();
    const priority = Number(rf.priority ?? 0);
    const conf = Number(rf.confidence_score ?? 0);
    const loc = rf.code_location || {};
    const absPathRaw = String(loc.absolute_file_path || '').trim();
    if (!title || !absPathRaw || !loc.line_range) return null;
    const abs = path.isAbsolute(absPathRaw) ? absPathRaw : path.join(process.cwd(), absPathRaw);
    // Normalize to repo-relative as requested
    let rel = path.relative(process.cwd(), abs) || abs;
    rel = rel.split('\\').join('/');
    const start = Number(loc.line_range.start || 1);
    const end = Number(loc.line_range.end || start);
    let snippetHash = '';
    try {
      const content = await fs.readFile(abs, 'utf8');
      const line = (content.split(/\r?\n/)[start - 1] || '').slice(0, 400);
      snippetHash = hashSnippet(line);
    } catch {}
    const localFindingId = `f${++state.localCounter}`;
    // Severity heuristic from priority/confidence
    const severity: 'low'|'medium'|'high'|'critical' = priority >= 9 || conf >= 0.95 ? 'critical' : priority >= 7 || conf >= 0.85 ? 'high' : priority >= 4 || conf >= 0.6 ? 'medium' : 'low';
    return {
      localFindingId,
      taskId,
      file: rel,
      lineStart: start,
      lineEnd: end,
      ruleId: title.toLowerCase().replace(/\s+/g, '_'),
      categories: ['review'],
      severityHint: severity,
      title,
      summary: body || title,
      why: body || title,
      snippetHash,
      createdAt: Date.now()
    };
  } catch {
    return null;
  }
}

function buildTriagePrompt(context: any): string {
  const header = [
    'You are Bug Hunter Triage. Validate the provided finding strictly based on the given code and metadata.',
    'In your final message, output ONLY a single JSON object with these exact keys:',
    '{ "confirmed": boolean, "severity": "critical"|"high"|"medium"|"low", "confidence": number, "categories": string[], "description": string, "recommendation": string, "rationale": string, "relatedLines": number[] }',
    'Do not include code fences or any additional text in the final message.'
  ].join('\n');
  const meta = JSON.stringify({
    file: context?.file,
    lineStart: context?.lineStart,
    lineEnd: context?.lineEnd,
    ruleId: context?.ruleId,
    categories: context?.categories,
    severityHint: context?.severityHint,
    why: context?.why,
    summary: context?.summary
  }, null, 2);
  const code = typeof context?.code === 'string' ? context.code : '';
  return `${header}\n\nMeta:\n${meta}\n\nCode:\n\n${code}`;
}

function tryParseTriageFromTranscript(transcript: string): any | null {
  const objs = extractAllJsonObjects(transcript || '');
  for (let i = objs.length - 1; i >= 0; i--) {
    const s = objs[i]!;
    try {
      const o = JSON.parse(s);
      if (validateTriageResult(o)) return o;
      const item = (o && (o as any).item) ? (o as any).item : null;
      const type = item?.type;
      const text = typeof item?.text === 'string' ? item.text : undefined;
      if (text && (type === 'agent_message' || type === 'message')) {
        const inner = stripFences(text.trim());
        try {
          const cand = JSON.parse(inner);
          if (validateTriageResult(cand)) return cand;
        } catch {}
      }
    } catch {}
  }
  return null;
}

function extractAllJsonObjects(payload: string): string[] {
  const source = stripFences(String(payload || '').trim());
  let depth = 0; let start = -1; let inStr = false; let esc = false; const out: string[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') { inStr = false; continue; }
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth++; continue; }
    if (ch === '}') { if (depth > 0) { depth--; if (depth === 0 && start !== -1) { out.push(source.slice(start, i + 1)); start = -1; } } }
  }
  return out;
}

function stripFences(s: string): string {
  const m = s.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  return m ? m[1].trim() : s;
}

function scheduleIdleCheck(): void {
  setTimeout(() => {
    try {
      if (state.currentTask) return;
      for (const f of state.findings.values()) {
        // If any finding is awaiting ACK, semantic decision, or triage, not idle
        if (!f.acked) return;
        if (f.pendingSemantic) return;
        if (f.allowed && !f.triaged) return;
      }
      // All findings settled; exit
      process.exit(0);
    } catch {
      // ignore
    }
  }, 50);
}

function validateTriageResult(obj: any): obj is { confirmed: boolean; severity: string; confidence: number; categories?: string[]; description: string; recommendation: string; rationale: string; relatedLines?: number[] } {
  if (!obj || typeof obj !== 'object') return false;
  const has = (k: string, t: string) => typeof (obj as any)[k] === t;
  if (!has('confirmed', 'boolean')) return false;
  if (!has('severity', 'string')) return false;
  if (!has('confidence', 'number')) return false;
  if (!has('description', 'string')) return false;
  if (!has('recommendation', 'string')) return false;
  if (!has('rationale', 'string')) return false;
  if ('categories' in obj && !Array.isArray(obj.categories)) return false;
  if ('relatedLines' in obj && !Array.isArray(obj.relatedLines)) return false;
  return true;
}

function buildSemanticPrompt(ctx: any): string {
  const header = [
    'You are Bug Hunter Deduper. Compare two findings and answer if they are the SAME underlying defect.',
    'Respond ONLY with a single JSON object: { "duplicate": boolean, "confidence": number, "rationale": string }',
    'No code fences or extra text.'
  ].join('\n');
  const meta = JSON.stringify({ new: ctx?.new, existing: ctx?.existing }, null, 2);
  return `${header}\n\nFindings:\n${meta}`;
}
