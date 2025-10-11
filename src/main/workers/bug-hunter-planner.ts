import { parentPort, workerData } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { execCodex } from '../agents/codex-exec';

type PlannerInput = {
  runId: string;
  cwd: string;
  instruction: string;
  options?: {
    maxTasks?: number;
    maxTargetsPerTask?: number;
    model?: string | null;
    profileEnvVar?: string | null;
    hardTimeoutMs?: number;
    idleTimeoutMs?: number;
    effort?: 'low' | 'medium' | 'high' | 'minimal' | null;
  };
};

type PlannerTask = {
  id: string;
  title: string;
  reason?: string;
  priority?: 'high' | 'medium' | 'low';
  targets: Array<{ path: string }>;
};

let aborted = false;
const input = workerData as PlannerInput;
const controller = new AbortController();

parentPort?.on('message', (msg: any) => {
  if (msg?.type === 'cancel') {
    aborted = true;
    controller.abort();
  }
});

const log = (line: string) => parentPort?.postMessage({ type: 'log', line });

const buildPrompt = (instruction: string, limits: { maxTasks: number; maxTargetsPerTask: number }) => {
  const schema = `{
  "tasks": [
    {
      "id": "string",
      "title": "string",
      "reason": "string",
      "priority": "high|medium|low",
      "targets": [{ "path": "string" }]
    }
  ]
}`;
  const wantsDiff = /\b(diff|compare|branch|pull\s*request|PR)\b/i.test(instruction);
  const diffGuidance = wantsDiff
    ? [
        '- When the instruction requests a diff, first identify changed files (e.g., git fetch; git diff --name-only <ref>...HEAD) and center tasks on those paths.',
        '- Reasons should reference the diff context (e.g., “recent changes in …”).'
      ]
    : [];
  return [
    'You are Bug Hunter Planner.',
    'Your ONLY job is to propose investigation tasks (areas of interest). Do NOT find, prove, or claim bugs. Do NOT include remediation or exploit details.',
    'Rules:',
    `- Final message MUST be exactly one JSON object matching this schema (no code fences, no prose):\n${schema}`,
    `- Cap totals: tasks <= ${limits.maxTasks}, targets per task <= ${limits.maxTargetsPerTask}.`,
    '- Prefer specific file or directory targets; avoid vague entries.',
    '- Titles must be short action phrases: “Audit …”, “Review …”, or “Investigate …”.',
    '- Reasons explain why to review (context, invariants, risks). They MUST NOT claim a bug exists.',
    '- Priorities reflect risk/impact, not certainty of a bug.',
    '- You may run lightweight repo commands (git, ls, rg, cat) to choose targets, but DO NOT include command output in the final JSON.',
    ...diffGuidance,
    '',
    'User Instruction:',
    instruction
  ].join('\n');
};

const coerceTasks = (raw: any, limits: { maxTasks: number; maxTargetsPerTask: number }): PlannerTask[] => {
  const list: PlannerTask[] = [];
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.tasks)) return list;
  for (const item of raw.tasks) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || '').trim();
    if (!title) continue;
    const id = String(item.id || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
    // Coerce various target shapes: ["path"], [{path}], files/paths arrays, or single string
    const collectTargets = (obj: any): Array<{ path: string }> => {
      const acc: Array<{ path: string }> = [];
      const add = (val: any) => {
        if (!val) return;
        if (typeof val === 'string') {
          const p = String(val).trim();
          if (p) acc.push({ path: p });
        } else if (typeof val === 'object' && typeof val.path === 'string') {
          const p = String(val.path).trim();
          if (p) acc.push({ path: p });
        }
      };
      if (Array.isArray(obj)) {
        for (const v of obj) add(v);
      } else {
        add(obj);
      }
      return acc;
    };
    let targets: Array<{ path: string }> = [];
    if (item.targets) targets = collectTargets(item.targets);
    if (targets.length === 0 && item.files) targets = collectTargets(item.files);
    if (targets.length === 0 && item.paths) targets = collectTargets(item.paths);
    if (targets.length === 0 && item.target) targets = collectTargets(item.target);
    if (targets.length === 0 && typeof item.file === 'string') targets = collectTargets(item.file);
    const prio = String(item.priority || '').toLowerCase();
    const priority = prio === 'high' || prio === 'medium' || prio === 'low' ? prio : undefined;
    list.push({ id, title, reason: String(item.reason || ''), priority: priority as any, targets: targets.slice(0, limits.maxTargetsPerTask) });
    if (list.length >= limits.maxTasks) break;
  }
  return list;
};

async function plan() {
  const limits = {
    maxTasks: Math.max(1, Math.min(50, input.options?.maxTasks ?? 12)),
    maxTargetsPerTask: Math.max(1, Math.min(20, input.options?.maxTargetsPerTask ?? 6))
  };
  const hard = Number(process.env.BH_PLANNER_HARD_TIMEOUT_MS || input.options?.hardTimeoutMs || 900000);
  const idle = Number(process.env.BH_PLANNER_IDLE_TIMEOUT_MS || input.options?.idleTimeoutMs || 120000);
  const model = input.options?.model || process.env.CODEX_MODEL || null;
  
  const prompt = buildPrompt(input.instruction, limits);
  log('Starting Codex planner…');
  const res = await execCodex({
    cwd: input.cwd,
    prompt,
    model,
    hardTimeoutMs: hard,
    idleTimeoutMs: idle,
    configOverrides: input.options?.effort ? { model_reasoning_effort: input.options!.effort } : undefined,
    signal: controller.signal,
    onLog: (chunk, source) => log(`[planner ${source}] ${chunk}`)
  });
  // Expose the raw final message for debugging in the UI
  parentPort?.postMessage({ type: 'planner-json', stage: 'initial-raw', raw: res.message });
  // Parse planner output; prefer a JSON object that actually contains a tasks array
  let parsed: any = null;
  // 1) Try direct message (may already be a JSON string)
  parsed = parseTasksObject(res.message);
  // 2) If not found, scan stdout stream for an object or string containing a tasks object
  if (!parsed) {
    parsed = extractTasksFromStdout(res.stdout);
    if (parsed) { try { parentPort?.postMessage({ type: 'planner-json', stage: 'stream-parsed', parsed }); } catch {} }
  }
  if (!parsed || typeof parsed !== 'object') {
    log('Planner produced invalid JSON; no tasks emitted.');
    // Attempt a one-time repair pass with a stricter reminder
    const repaired = await tryRepair(input, limits, controller.signal);
    if (!repaired) {
      parentPort?.postMessage({ type: 'done', count: 0 });
      return;
    }
    // Try to coerce repaired output similarly
    parsed = parseTasksObject(JSON.stringify(repaired)) || repaired;
  }
  try {
    parentPort?.postMessage({ type: 'planner-json', stage: 'parsed', parsed });
  } catch {}
  let tasks = coerceTasks(parsed, limits);
  tasks = sanitizeTasks(tasks, input.cwd, limits);
  if (tasks.length === 0) {
    // Attempt a one-time repair pass with stricter reminder if nothing valid remains
    const repaired = await tryRepair(input, limits, controller.signal);
    if (repaired) {
      try { parentPort?.postMessage({ type: 'planner-json', stage: 'repair-parsed', parsed: repaired }); } catch {}
      tasks = sanitizeTasks(coerceTasks(repaired, limits), input.cwd, limits);
    }
  }
  try { parentPort?.postMessage({ type: 'planner-json', stage: 'tasks', parsed: { tasks } }); } catch {}
  for (const task of tasks) {
    parentPort?.postMessage({ type: 'task', task: { id: task.id, title: task.title, targets: task.targets, reason: task.reason, priority: task.priority } });
    await delay(0);
  }
  parentPort?.postMessage({ type: 'done', count: tasks.length });
}

function extractJsonObject(payload: string): string | null {
  const source = stripFences(String(payload || '').trim());
  let depth = 0; let start = -1; let inStr = false; let esc = false;
  const results: string[] = [];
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
    if (ch === '}') { if (depth > 0) { depth--; if (depth === 0 && start !== -1) { results.push(source.slice(start, i + 1)); start = -1; } } }
  }
  return results.length ? results[results.length - 1] : null;
}

function stripFences(s: string): string {
  const m = s.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  return m ? m[1].trim() : s;
}

function parseTasksObject(payload: string | undefined | null): any | null {
  if (!payload) return null;
  const raw = String(payload).trim();
  // Try raw JSON parse
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && Array.isArray((obj as any).tasks)) return obj;
  } catch {}
  // Try to extract last JSON object and parse
  const objStr = extractJsonObject(raw);
  if (objStr) {
    try {
      const obj = JSON.parse(objStr);
      if (obj && typeof obj === 'object' && Array.isArray((obj as any).tasks)) return obj;
    } catch {}
  }
  return null;
}

function extractTasksFromStdout(stdout: string): any | null {
  const text = String(stdout || '').trim();
  if (!text) return null;
  // Scan for any JSON object in the stream that contains a tasks array, preferring the last one.
  const objs = extractAllJsonObjects(text);
  let candidate: any | null = null;
  for (const s of objs) {
    try {
      const obj = JSON.parse(s);
      // Direct object with tasks
      if (obj && typeof obj === 'object' && Array.isArray((obj as any).tasks)) {
        candidate = obj;
        continue;
      }
      // Common shapes: {type: 'item.completed', item: {type:'message'|'reasoning', text:'{...}'}}
      const textVal = (obj && obj.item && typeof obj.item.text === 'string') ? String(obj.item.text) :
        (typeof (obj && (obj as any).message) === 'string' ? String((obj as any).message) : undefined);
      if (textVal) {
        const inner = parseTasksObject(textVal);
        if (inner) {
          candidate = inner;
        }
      }
    } catch {}
  }
  // As a last attempt, search the entire stdout for any JSON-looking substring with tasks
  if (!candidate) {
    const guess = extractJsonObjectWithTasks(text);
    if (guess) {
      try { candidate = JSON.parse(guess); } catch { /* ignore */ }
    }
  }
  return candidate;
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

function extractJsonObjectWithTasks(payload: string): string | null {
  const objs = extractAllJsonObjects(payload);
  for (let i = objs.length - 1; i >= 0; i--) {
    const s = objs[i]!;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && Array.isArray((obj as any).tasks)) return s;
      const textVal = (obj && obj.item && typeof obj.item.text === 'string') ? String(obj.item.text) : undefined;
      if (textVal) {
        const inner = extractJsonObject(textVal);
        if (inner) {
          try { const o = JSON.parse(inner); if (o && typeof o === 'object' && Array.isArray((o as any).tasks)) return inner; } catch {}
        }
      }
    } catch {}
  }
  return null;
}

function sanitizeTasks(list: PlannerTask[], cwd: string, limits: { maxTasks: number; maxTargetsPerTask: number }): PlannerTask[] {
  const forbid = /(\bbug\b|vulnerab|exploit|cwe-?\d+|poc|proof\s*of\s*concept|fix|patch|remediat)/i;
  const normalizeTitle = (t: string) => {
    const s = String(t || '').trim();
    if (/^(audit|review|investigate)\b/i.test(s)) return s;
    return `Audit ${s.replace(/^\p{P}+|\p{P}+$/gu, '')}`;
  };
  const inferPriority = (reason?: string, title?: string): 'high' | 'medium' | 'low' => {
    const text = `${title || ''} ${reason || ''}`.toLowerCase();
    if (/(panic|unsafe|critical|security|invariant|race|deadlock)/.test(text)) return 'high';
    if (/(regression|refactor|cross-?chain|serialization|hash|rollback|reorg)/.test(text)) return 'medium';
    return 'low';
  };
  const normPath = (p: string) => {
    let v = String(p || '').trim();
    v = v.replace(/^['"`]|['"`]$/g, '');
    if (!v) return v;
    // Strip line anchors like file.rs:123 (but keep Windows drive letters like C:\)
    if (/^[A-Za-z]:[\\/]/.test(v) === false && /:.+/.test(v)) {
      v = v.split(':')[0] || v;
    }
    if (path.isAbsolute(v)) {
      const rel = path.relative(cwd, v) || v;
      return rel.split('\\').join('/');
    }
    return v.split('\\').join('/').replace(/^\.\//, '');
  };
  const out: PlannerTask[] = [];
  for (const t of list) {
    const title = normalizeTitle(t.title);
    if (forbid.test(title) || forbid.test(String(t.reason || ''))) {
      continue;
    }
    const targets = (t.targets || [])
      .map((x) => (x && typeof x.path === 'string' ? { path: normPath(x.path) } : null))
      .filter((x): x is { path: string } => !!x && !!x.path)
      .slice(0, limits.maxTargetsPerTask);
    if (targets.length === 0) continue;
    const prio = t.priority === 'high' || t.priority === 'medium' || t.priority === 'low' ? t.priority : inferPriority(t.reason, title);
    out.push({ id: t.id, title, reason: String(t.reason || ''), priority: prio as any, targets });
    if (out.length >= limits.maxTasks) break;
  }
  return out;
}

async function tryRepair(input: PlannerInput, limits: { maxTasks: number; maxTargetsPerTask: number }, signal: AbortSignal): Promise<any | null> {
  const schemaHint = `Return ONLY one JSON object: { "tasks": [{ "id": "string", "title": "string", "reason": "string", "priority": "high|medium|low", "targets": [{ "path": "string" }] }] }.`;
  const repairPrompt = [
    'Reminder: You must ONLY create investigation tasks, not find/claim bugs. Titles must be Audit/Review/Investigate. No prose, no code fences.',
    schemaHint,
    `Provide at least ${Math.min(5, limits.maxTasks)} focused tasks.`,
    '',
    'User Instruction:',
    input.instruction
  ].join('\n');
  log('Repairing planner output…');
  try {
    const res = await execCodex({
      cwd: input.cwd,
      prompt: repairPrompt,
      model: input.options?.model || process.env.CODEX_MODEL || null,
      hardTimeoutMs: Number(process.env.BH_PLANNER_HARD_TIMEOUT_MS || input.options?.hardTimeoutMs || 900000),
      idleTimeoutMs: Number(process.env.BH_PLANNER_IDLE_TIMEOUT_MS || input.options?.idleTimeoutMs || 120000),
      signal,
      onLog: (chunk, source) => log(`[planner ${source}] ${chunk}`)
    });
    let parsed: any = null;
    try { parsed = JSON.parse(res.message); } catch {
      const obj = extractJsonObject(res.message);
      if (obj) { try { parsed = JSON.parse(obj); } catch {} }
    }
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch (e) {
    log(`Repair failed: ${(e as Error).message}`);
    return null;
  }
}

plan().catch((error) => {
  log(`Planner error: ${(error as Error).message}`);
  parentPort?.postMessage({ type: 'done', count: 0, error: (error as Error).message });
});
