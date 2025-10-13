import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RendererApi } from '@shared/api';
import type { WorktreeDescriptor } from '@shared/ipc';

type Task = {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled';
  reason?: string;
  priority?: 'high'|'medium'|'low';
  latestNote?: string;
  transcript?: string;
  results?: any[]; // list of JSON results per task (e.g., per finding triage)
  raw?: { stdout?: string; stderr?: string } | null;
  expanded?: boolean;
  progressFile?: string;
  progressPct?: number;
  originalTitle?: string;
  targets?: Array<{ path: string }>;
};

type Issue = {
  id: string;
  taskId: string;
  file: string;
  lineStart: number;
  lineEnd?: number;
  severity: string;
  title: string;
  detail: string;
};

interface BugHunterPaneProps {
  api: RendererApi;
  worktree: WorktreeDescriptor;
  active: boolean;
  visible: boolean;
  paneId: string;
}

export const BugHunterPane: React.FC<BugHunterPaneProps> = ({ api, worktree, active, visible }) => {
  const [instruction, setInstruction] = useState<string>('Generate a list of investigation tasks (areas of interest) only; do not find or confirm bugs. Prefer specific file/dir targets. If relevant, use git diff to focus on recent changes.');
  const [runId, setRunId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Record<string, Task>>({});
  const [issues, setIssues] = useState<Issue[]>([]);
  const [findings, setFindings] = useState<Array<{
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
    status?: string;
    triage?: { confirmed?: boolean; confidence?: number; rationale?: string; severity?: string };
    latestNote?: string;
  }>>([]);
  const [severityFilter, setSeverityFilter] = useState<'all' | 'low' | 'medium' | 'high' | 'critical'>('all');
  const [query, setQuery] = useState<string>('');
  const [logs, setLogs] = useState<Record<string, string[]>>({});
  const [stopping, setStopping] = useState<boolean>(false);
  const [running, setRunning] = useState<boolean>(false);
  const [ready, setReady] = useState<boolean>(false);
  const [capabilities, setCapabilities] = useState<{ mode: string; maxConcurrent: number } | null>(null);
  const [lastSummary, setLastSummary] = useState<string | null>(null);
  const [statusLine, setStatusLine] = useState<string>('Idle');
  const [activity, setActivity] = useState<string[]>([]);
  const [maxParallel, setMaxParallel] = useState<number>(5);
  const [plannerLog, setPlannerLog] = useState<string>('');
  const [plannerStatus, setPlannerStatus] = useState<string | null>(null);
  const [lastPlannerActivity, setLastPlannerActivity] = useState<string | null>(null);
  type PlannerEvent = { ts: number; kind: string; text?: string; command?: string; status?: string; output?: string; id?: string; exitCode?: number };
  const [plannerEvents, setPlannerEvents] = useState<PlannerEvent[]>([]);
  const [plannerRawMode, setPlannerRawMode] = useState<boolean>(false);
  const [plannerJson, setPlannerJson] = useState<{ stage: string; raw?: string; parsed?: any } | null>(null);
  const [showPlanner, setShowPlanner] = useState<boolean>(false);
  const [findingExpanded, setFindingExpanded] = useState<Record<string, boolean>>({});
  const [findingArtifacts, setFindingArtifacts] = useState<Record<string, { transcript?: string; result?: any }>>({});
  const [findingNotes, setFindingNotes] = useState<Record<string, string[]>>({});
  const [issueExpanded, setIssueExpanded] = useState<Record<string, boolean>>({});
  const unsubRef = useRef<() => void>();
  // Model/effort selections
  const [plannerModel, setPlannerModel] = useState<string>('gpt-5');
  const [plannerEffort, setPlannerEffort] = useState<'low'|'medium'|'high'>('medium');
  const [reviewModel, setReviewModel] = useState<string>('gpt-5-codex');
  const [reviewEffort, setReviewEffort] = useState<'low'|'medium'|'high'>('medium');
  const [triageModel, setTriageModel] = useState<string>('gpt-5-codex');
  const [triageEffort, setTriageEffort] = useState<'low'|'medium'|'high'>('medium');

  // Load persisted preferences
  useEffect(() => {
    let mounted = true;
    void api.getState().then((state) => {
      if (!mounted) return;
      const p = state.preferences as any;
      setPlannerModel(p.bugHunterPlannerModel || 'gpt-5');
      setPlannerEffort((p.bugHunterPlannerEffort as any) || 'medium');
      setReviewModel(p.bugHunterReviewModel || 'gpt-5-codex');
      setReviewEffort((p.bugHunterReviewEffort as any) || 'medium');
      setTriageModel(p.bugHunterTriageModel || 'gpt-5-codex');
      setTriageEffort((p.bugHunterTriageEffort as any) || 'medium');
    });
    return () => { mounted = false; };
  }, [api]);

  const sortedTasks = useMemo(() => {
    const list = Object.values(tasks);
    const prioRank = (p?: 'high'|'medium'|'low') => (p === 'high' ? 3 : p === 'medium' ? 2 : p === 'low' ? 1 : 0);
    const statusRank = (s: Task['status']) => {
      switch (s) {
        case 'running': return 4;
        case 'queued': return 3;
        case 'completed': return 2;
        case 'failed': return 1;
        case 'canceled': return 0;
        default: return 0;
      }
    };
    return list.sort((a, b) => {
      const pd = prioRank(b.priority) - prioRank(a.priority);
      if (pd !== 0) return pd;
      const sd = statusRank(b.status) - statusRank(a.status);
      if (sd !== 0) return sd;
      return (a.originalTitle || a.title).localeCompare(b.originalTitle || b.title);
    });
  }, [tasks]);

  const pushLog = useCallback((taskId: string, line: string) => {
    setLogs((prev) => {
      const lines = prev[taskId] ?? [];
      const next = [...lines, line].slice(-2000);
      return { ...prev, [taskId]: next };
    });
  }, []);

  const handleStart = useCallback(async () => {
    if (running) return;
    setTasks({});
    setIssues([]);
    setFindings([]);
    setFindingArtifacts({});
    setFindingExpanded({});
    setFindingNotes({});
    setLogs({});
    setStopping(false);
    setRunning(true);
    setStatusLine('Starting bug hunt…');
    setPlannerStatus(null);
    setLastPlannerActivity(null);
    setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Run: starting`, ...prev].slice(0, 10));
    try {
      const { runId } = await api.startBugHunter(worktree.id, instruction, {
        maxAgents: maxParallel,
        plannerModel,
        plannerEffort,
        reviewModel,
        reviewEffort,
        triageModel,
        triageEffort
      });
      setRunId(runId);
      setStatusLine('Planning tasks with Codex…');
      setPlannerStatus('Planning tasks with Codex…');
      setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Planner: codex started`, ...prev].slice(0, 10));
    } catch (error) {
      console.error('[bughunter] start failed', error);
      setRunning(false);
      setStatusLine('Failed to start');
      setPlannerStatus(null);
      setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Error: ${(error as Error).message}`, ...prev].slice(0, 10));
    }
  }, [api, instruction, running, worktree.id, maxParallel, plannerModel, plannerEffort, reviewModel, reviewEffort, triageModel, triageEffort]);

  const handleStop = useCallback(async () => {
    if (!runId) return;
    setStopping(true);
    try {
      await api.stopBugHunter(runId);
    } catch (error) {
      console.warn('[bughunter] stop failed', error);
    } finally {
      setStopping(false);
      setRunning(false);
      setRunId(null);
    }
  }, [api, runId]);

  useEffect(() => {
    // Seed capabilities so Run isn't stuck disabled
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.getBugHunterCapabilities();
        if (cancelled) return;
        if (res?.capabilities) {
          setCapabilities({ mode: res.capabilities.mode, maxConcurrent: res.capabilities.maxConcurrent });
          setReady(true);
        } else {
          // Fallback: optimistically allow run after short delay to avoid greying out forever
          setTimeout(() => {
            if (!cancelled && !ready) {
              setReady(true);
              setCapabilities({ mode: 'unknown', maxConcurrent: 2 });
              setStatusLine('Agents may still be preparing…');
            }
          }, 1500);
        }
      } catch {
        setTimeout(() => {
          if (!cancelled && !ready) {
            setReady(true);
            setCapabilities({ mode: 'unknown', maxConcurrent: 2 });
            setStatusLine('Agents may still be preparing…');
          }
        }, 1500);
      }
    })();
    if (unsubRef.current) {
      unsubRef.current();
      unsubRef.current = undefined;
    }
    unsubRef.current = api.onBugHunterEvent((event: any) => {
      if (event?.runId && runId && event.runId !== runId) {
        return; // ignore events for other runs
      }
      switch (event?.type) {
        case 'capabilities':
          setCapabilities({ mode: event.capabilities?.mode, maxConcurrent: event.capabilities?.maxConcurrent });
          setReady(true);
          break;
        case 'task-created':
          setTasks((prev) => ({ ...prev, [event.task.id]: { ...event.task, results: [], originalTitle: event.task.title, targets: event.task.targets } }));
          setStatusLine(`Scanning… tasks: ${Object.keys(tasks).length + 1}`);
          setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Task created: ${event.task.title}`, ...prev].slice(0, 10));
          break;
        case 'task-log': {
          const raw = typeof event.line === 'string' ? event.line : '';
          // Only surface planner status lines in Activity (text between ** **). Keep full raw in Planner Output.
          if (raw.includes('[planner')) {
            const line = raw.replace(/^\s+|\s+$/g, '');
            setPlannerLog((prev) => (prev + line + '\n').slice(-200000));
            try {
              const matches = Array.from(line.matchAll(/\*\*([^*]+)\*\*/g));
              if (matches.length > 0) {
                const last = matches[matches.length - 1][1].trim();
                if (last) {
                  setPlannerStatus(last);
                  // Only append to Activity when the status changes; do not dump raw JSON
                  setLastPlannerActivity((prevLast) => {
                    if (prevLast !== last) {
                      setActivity((prev) => [`[${new Date().toLocaleTimeString()}] ${last}`, ...prev].slice(0, 10));
                    }
                    return last;
                  });
                }
              }
            } catch {}
            // Pretty events for Planner panel
            const idx = line.indexOf('{');
            if (idx !== -1) {
              try {
                const obj = JSON.parse(line.slice(idx));
                const now = Date.now();
                if (obj && typeof obj === 'object') {
                  if (obj.type === 'item.completed' || obj.type === 'item.started') {
                    const it = obj.item || {};
                    if (it.type === 'reasoning' && typeof it.text === 'string') {
                      setPlannerEvents((prev) => [{ ts: now, kind: 'note', text: String(it.text) }, ...prev].slice(0, 200));
                    } else if (it.type === 'command_execution') {
                      const out = typeof it.aggregated_output === 'string' ? it.aggregated_output : '';
                      const ev: PlannerEvent = {
                        ts: now,
                        kind: 'cmd',
                        command: String(it.command || ''),
                        status: String(it.status || ''),
                        output: out,
                        exitCode: typeof it.exit_code === 'number' ? it.exit_code : undefined
                      };
                      setPlannerEvents((prev) => [ev, ...prev].slice(0, 200));
                    }
                  } else if (obj.type === 'thread.started') {
                    setPlannerEvents((prev) => [{ ts: now, kind: 'thread', text: `Thread ${obj.thread_id || ''} started` }, ...prev].slice(0, 200));
                  } else if (obj.type === 'turn.started') {
                    setPlannerEvents((prev) => [{ ts: now, kind: 'turn', text: 'Turn started' }, ...prev].slice(0, 200));
                  }
                }
              } catch {}
            }
          } else {
            // Non-planner logs go into per-task log only; do not spam Activity
            pushLog(event.taskId, String(raw ?? ''));
          }
          break;
        }
        case 'finding-created':
          setFindings((prev) => {
            if (prev.some((f) => f.id === event.finding.id)) return prev;
            return [...prev, { ...event.finding, status: 'pending' }];
          });
          setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Finding: ${event.finding.title}`, ...prev].slice(0, 10));
          break;
        case 'task-status-note':
          setTasks((prev) => {
            const t = prev[event.taskId];
            if (!t) return prev;
            return { ...prev, [event.taskId]: { ...t, latestNote: String(event.text || '') } };
          });
          setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Note ${event.taskId}: ${String(event.text || '').slice(0, 120)}`, ...prev].slice(0, 10));
          break;
        case 'task-artifact':
          setTasks((prev) => {
            const t = prev[event.taskId];
            if (!t) return prev;
            if (event.artifact?.kind === 'transcript') {
              return { ...prev, [event.taskId]: { ...t, transcript: String(event.artifact.content || '') } };
            }
            if (event.artifact?.kind === 'result') {
              const results = Array.isArray(t.results) ? [...t.results, event.artifact.content] : [event.artifact.content];
              return { ...prev, [event.taskId]: { ...t, results } };
            }
            if (event.artifact?.kind === 'raw') {
              const payload = event.artifact?.content as { stdout?: string; stderr?: string } | undefined;
              const raw = {
                stdout: typeof payload?.stdout === 'string' ? payload?.stdout : undefined,
                stderr: typeof payload?.stderr === 'string' ? payload?.stderr : undefined
              };
              return { ...prev, [event.taskId]: { ...t, raw } };
            }
            return prev;
          });
          // Capture per-finding artifacts when provided
          if (event.artifact?.findingId) {
            setFindingArtifacts((prev) => {
              const cur = prev[event.artifact.findingId] || {};
              if (event.artifact.kind === 'transcript') {
                return { ...prev, [event.artifact.findingId]: { ...cur, transcript: String(event.artifact.content || '') } };
              }
              if (event.artifact.kind === 'result') {
                return { ...prev, [event.artifact.findingId]: { ...cur, result: event.artifact.content } };
              }
              return prev;
            });
          }
          setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Artifact ${event.taskId}: ${event.artifact?.kind}`, ...prev].slice(0, 10));
          break;
        case 'finding-updated': {
          const update = event.update as { id?: string; status?: string; triage?: any; note?: string };
          if (update?.id) {
            setFindings((prev) => prev.map((f) => {
              if (f.id !== update.id) return f;
              const nextStatus = update.status ?? f.status;
              // Hide latest status once triage is finished (confirmed/rejected/failed/suppressed)
              const terminal = nextStatus === 'confirmed' || nextStatus === 'rejected' || nextStatus === 'failed' || nextStatus === 'suppressed';
              return {
                ...f,
                status: nextStatus,
                triage: update.triage ?? f.triage,
                latestNote: terminal ? undefined : (update.note ?? f.latestNote)
              };
            }));
            // Accumulate note history for issues panel context
            if (typeof update.note === 'string' && update.note.trim()) {
              setFindingNotes((prev) => {
                const arr = prev[update.id!] ?? [];
                const next = [...arr, update.note!].slice(-50);
                return { ...prev, [update.id!]: next };
              });
            }
          }
          break;
        }
        case 'planner-json': {
          setPlannerJson({ stage: String(event.stage || 'unknown'), raw: event.raw, parsed: event.parsed });
          break;
        }
        case 'task-updated':
          setTasks((prev) => {
            const existing = prev[event.taskId];
            if (!existing) return prev;
            const terminal = event.status === 'completed' || event.status === 'failed' || event.status === 'canceled';
            return { ...prev, [event.taskId]: { ...existing, status: event.status, latestNote: terminal ? undefined : existing.latestNote } };
          });
          setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Task ${event.taskId} → ${event.status}`, ...prev].slice(0, 10));
          break;
        case 'task-progress':
          setTasks((prev) => {
            const existing = prev[event.taskId];
            if (!existing) return prev;
            const pct = typeof event.payload?.progress === 'number' ? Math.round(event.payload.progress * 100) : undefined;
            const file = typeof event.payload?.file === 'string' ? event.payload.file : existing.progressFile;
            return { ...prev, [event.taskId]: { ...existing, progressPct: pct, progressFile: file } };
          });
          if (event.payload?.file) {
            setStatusLine(`Analyzing ${event.payload.file}${typeof event.payload?.progress === 'number' ? ` (${Math.round(event.payload.progress * 100)}%)` : ''}`);
          }
          break;
        // (task-log handled above)
        case 'issue-found':
          setIssues((prev) => {
            if (prev.some((i) => i.id === event.issue.id)) return prev;
            return [...prev, event.issue];
          });
          setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Issue: ${event.issue.title}`, ...prev].slice(0, 10));
          break;
        case 'scan-complete':
          setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Scan complete: ${event.taskCount} tasks`, ...prev].slice(0, 10));
          setStatusLine(`Scan complete. Tasks: ${event.taskCount}`);
          setPlannerStatus(null);
          setLastPlannerActivity(null);
          break;
        case 'run-completed':
        case 'run-stopped': {
          setRunning(false);
          setStopping(false);
          setPlannerStatus(null);
          setLastPlannerActivity(null);
          if (event.summary) {
            const s = event.summary;
            setLastSummary(`Tasks: ${s.tasks}, completed: ${s.completed}, failed: ${s.failed}, canceled: ${s.canceled}, issues: ${s.issues}`);
          }
          setActivity((prev) => [`[${new Date().toLocaleTimeString()}] Run ${event.type === 'run-stopped' ? 'stopped' : 'completed'}`, ...prev].slice(0, 10));
          setStatusLine(event.type === 'run-stopped' ? 'Stopped' : 'Completed');
          break;
        }
        default:
          break;
      }
    });
    return () => {
      unsubRef.current?.();
      unsubRef.current = undefined;
      cancelled = true;
    };
  }, [api, pushLog, runId, ready]);

  const filteredIssues = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rank = (sev: string | undefined) => {
      switch ((sev || '').toLowerCase()) {
        case 'critical': return 4;
        case 'high': return 3;
        case 'medium': return 2;
        case 'low': return 1;
        default: return 0;
      }
    };
    const list = issues.filter((i) => {
      if (severityFilter !== 'all' && i.severity !== severityFilter) return false;
      if (!q) return true;
      return (
        i.file.toLowerCase().includes(q) ||
        i.title.toLowerCase().includes(q) ||
        i.detail.toLowerCase().includes(q)
      );
    });
    return list.sort((a, b) => {
      const d = rank(b.severity) - rank(a.severity);
      if (d !== 0) return d;
      // tie-breaker: most recent first (by insertion), else title
      const t = a.title.localeCompare(b.title);
      if (t !== 0) return t;
      return a.file.localeCompare(b.file);
    });
  }, [issues, query, severityFilter]);

  const filteredFindings = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rank = (sev: string | undefined) => {
      switch ((sev || '').toLowerCase()) {
        case 'critical': return 4;
        case 'high': return 3;
        case 'medium': return 2;
        case 'low': return 1;
        default: return 0;
      }
    };
    const list = findings.filter((f) => {
      if (severityFilter !== 'all' && f.severityHint !== severityFilter) return false;
      if (!q) return true;
      return (
        f.file.toLowerCase().includes(q) ||
        f.title.toLowerCase().includes(q) ||
        f.summary.toLowerCase().includes(q) ||
        f.why.toLowerCase().includes(q)
      );
    });
    return list.sort((a, b) => {
      const d = rank(b.severityHint) - rank(a.severityHint);
      if (d !== 0) return d;
      // tie-breaker: status weight to show confirmed above others
      const statusW = (s?: string) => s === 'confirmed' ? 3 : s === 'triaging' ? 2 : s === 'pending' || s === 'pending-semantic' ? 1 : 0;
      const sd = statusW(b.status) - statusW(a.status);
      if (sd !== 0) return sd;
      return a.title.localeCompare(b.title);
    });
  }, [findings, query, severityFilter]);

  const handleExport = useCallback(async () => {
    const file = await api.exportBugHunterIssues(worktree.id, issues, `bug-hunter-${Date.now()}.json`);
    if (file) {
      setLastSummary(`Exported to ${file}`);
    }
  }, [api, issues, worktree.id]);

  return (
    <div className="codex-pane">
      <div
        className="codex-toolbar"
        role="toolbar"
        aria-label="Bug Hunter controls"
        style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ fontSize: '0.9em', opacity: 0.8 }}>
            {ready ? (
              <span>
                Agents: {maxParallel} · Mode: {capabilities?.mode ?? 'unknown'} · Running: {Object.values(tasks).filter((t) => t.status === 'running').length} of {maxParallel}
              </span>
            ) : (
              <span>Preparing agents…</span>
            )}
          </div>
          {lastSummary ? (
            <div style={{ fontSize: '0.85em', opacity: 0.85 }}>{lastSummary}</div>
          ) : null}
        </div>
        <div style={{ fontSize: '0.9em', opacity: 0.9 }}>{plannerStatus ?? statusLine}</div>
        <textarea
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="Describe what to investigate…"
          rows={5}
          style={{ width: '100%', resize: 'vertical', padding: 8 }}
          disabled={stopping}
        />
        {/* Model/Effort selectors */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
          <div>
            <div style={{ fontSize: 12, opacity: 0.8, marginBottom: 4 }}>Planner</div>
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                value={plannerModel}
                onChange={(e) => {
                  setPlannerModel(e.target.value);
                  void api.setBugHunterPreferences({ bugHunterPlannerModel: e.target.value });
                }}
              >
                <option value="gpt-5">gpt-5</option>
                <option value="gpt-5-codex">gpt-5-codex</option>
              </select>
              <select
                value={plannerEffort}
                onChange={(e) => {
                  const v = e.target.value as 'low'|'medium'|'high';
                  setPlannerEffort(v);
                  void api.setBugHunterPreferences({ bugHunterPlannerEffort: v });
                }}
              >
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </select>
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, opacity: 0.8, marginBottom: 4 }}>Bug Hunter</div>
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                value={reviewModel}
                onChange={(e) => {
                  setReviewModel(e.target.value);
                  void api.setBugHunterPreferences({ bugHunterReviewModel: e.target.value });
                }}
              >
                <option value="gpt-5">gpt-5</option>
                <option value="gpt-5-codex">gpt-5-codex</option>
              </select>
              <select
                value={reviewEffort}
                onChange={(e) => {
                  const v = e.target.value as 'low'|'medium'|'high';
                  setReviewEffort(v);
                  void api.setBugHunterPreferences({ bugHunterReviewEffort: v });
                }}
              >
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </select>
            </div>
          </div>
          <div>
            <div style={{ fontSize: 12, opacity: 0.8, marginBottom: 4 }}>Triage</div>
            <div style={{ display: 'flex', gap: 6 }}>
              <select
                value={triageModel}
                onChange={(e) => {
                  setTriageModel(e.target.value);
                  void api.setBugHunterPreferences({ bugHunterTriageModel: e.target.value });
                }}
              >
                <option value="gpt-5">gpt-5</option>
                <option value="gpt-5-codex">gpt-5-codex</option>
              </select>
              <select
                value={triageEffort}
                onChange={(e) => {
                  const v = e.target.value as 'low'|'medium'|'high';
                  setTriageEffort(v);
                  void api.setBugHunterPreferences({ bugHunterTriageEffort: v });
                }}
              >
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
              </select>
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" onClick={() => void handleStart()} disabled={!ready || running || stopping}>
            Run
          </button>
          <button type="button" onClick={() => void handleStop()} disabled={!running || stopping}>
            STOP
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <label style={{ opacity: 0.9 }} title="Max concurrent Bug Hunter agents">
              Max agents
            </label>
            <input
              type="number"
              min={1}
              max={32}
              step={1}
              value={maxParallel}
              onChange={(e) => {
                const next = Math.max(1, Math.min(32, Math.floor(Number(e.target.value) || 1)));
                setMaxParallel(next);
                if (runId) {
                  void api.setBugHunterConcurrency(runId, next);
                }
              }}
              style={{ width: 64 }}
            />
          </div>
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
            <select value={severityFilter} onChange={(e) => setSeverityFilter(e.target.value as any)}>
              <option value="all">All severities</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
            <input
              type="search"
              placeholder="Filter issues…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ width: 220 }}
            />
            <button type="button" onClick={() => void handleExport()} disabled={issues.length === 0}>
              Export Issues
            </button>
            <button
              type="button"
              onClick={async () => {
                const file = await api.exportBugHunterIssues(worktree.id, findings, `bug-hunter-findings-${Date.now()}.json`);
                if (file) setLastSummary(`Exported findings to ${file}`);
              }}
              disabled={findings.length === 0}
            >
              Export Findings
            </button>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 8 }} title="Show/hide planner debug output">
              <input type="checkbox" checked={showPlanner} onChange={() => setShowPlanner((v) => !v)} /> Planner Output
            </label>
          </div>
        </div>
      </div>
      <div className="codex-content" style={{ display: visible ? 'block' : 'none' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr 1fr', gap: 12, alignItems: 'start' }}>
          <section style={{ minWidth: 0 }}>
            <h3 style={{ margin: 0 }}>Tasks</h3>
            <ul className="list list--compact" style={{ marginTop: 6 }}>
              {sortedTasks.map((t) => {
                const cleanTitle = (() => {
                  // Prefer originalTitle if available; else strip appended progress artifacts
                  const base = t.originalTitle || t.title;
                  return String(base)
                    // strip any (NN%) noise anywhere
                    .replace(/\s*\(\d{1,3}%\)/g, '')
                    // strip anything after an en-dash used to append path context
                    .replace(/\s+–\s.*$/, '')
                    .trim();
                })();
                const primaryPath = (() => {
                  const file = t.targets && t.targets.length > 0 ? t.targets[0]!.path : undefined;
                  return file ? String(file) : undefined;
                })();
                const extraCount = Math.max(0, (t.targets?.length || 0) - 1);
                const statusChip = (() => {
                  const map: Record<string, { icon: string; color: string; label: string }> = {
                    queued: { icon: '○', color: '#6b7280', label: 'Queued' },
                    running: { icon: '●', color: '#1e88e5', label: 'Running' },
                    completed: { icon: '✓', color: '#2e7d32', label: 'Completed' },
                    failed: { icon: '✕', color: '#c62828', label: 'Failed' },
                    canceled: { icon: '⦸', color: '#6d4c41', label: 'Canceled' }
                  };
                  const v = map[t.status] || map.queued;
                  return (
                    <span
                      title={v.label}
                      className={`status-icon status-icon--${t.status}`}
                      style={{ color: v.color, fontWeight: 700, marginRight: 6 }}
                    >
                      {v.icon}
                    </span>
                  );
                })();
                const priorityChip = t.priority ? (
                  <span style={{
                    marginLeft: 8,
                    padding: '1px 6px',
                    borderRadius: 12,
                    fontSize: '0.75em',
                    color: '#111',
                    background: t.priority === 'high' ? '#ffcccb' : t.priority === 'medium' ? '#ffe8b3' : '#e5e7eb'
                  }}>{t.priority}</span>
                ) : null;
                // Count issues produced by this task
                const issueCount = issues.filter((i) => i.taskId === t.id).length;
                const [showIssues, setShowIssues] = [
                  Boolean((t as any).showIssues),
                  (value: boolean) => setTasks((prev) => ({ ...prev, [t.id]: { ...t, showIssues: value } }))
                ];
                const hasPrimary = Boolean(primaryPath);
                return (
                  <li key={t.id} className="task-card" data-status={t.status}>
                    <div className="task-card__header">
                      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                        {statusChip}
                        <span className="task-card__title">{cleanTitle}</span>
                        {t.priority ? <span className={`badge badge--${t.priority}`}>{t.priority}</span> : null}
                      </div>
                      <div className="inline-actions">
                        <button type="button" className="link-button" onClick={() => setTasks((prev) => ({ ...prev, [t.id]: { ...t, expanded: !t.expanded } }))}>
                          {t.expanded ? 'Hide' : 'Details'}
                        </button>
                        {hasPrimary ? (
                          <button type="button" className="link-button" onClick={() => void api.openOrchestratorPath(worktree.id, primaryPath!)}>
                            Open
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => setShowIssues(!showIssues)}
                          disabled={issueCount === 0}
                        >
                          Issues: {issueCount}
                        </button>
                      </div>
                    </div>
                    <div className="task-card__meta">
                      {hasPrimary ? (
                        <span>
                          {primaryPath}{extraCount > 0 ? ` +${extraCount} more` : ''}
                        </span>
                      ) : <span>No explicit targets</span>}
                    </div>
                    {t.reason ? <div className="task-card__body">{t.reason}</div> : null}
                    {t.latestNote && t.status === 'running' ? (
                      <div className="task-latest" style={{ marginTop: 6 }}>
                        <span className="activity-pip" aria-hidden="true" />
                        <span className="activity-wave activity-wave--soft">{t.latestNote}</span>
                      </div>
                    ) : null}
                    {t.expanded ? (
                      <div style={{ marginTop: 8, border: '1px solid #ddd', borderRadius: 4 }}>
                        <div style={{ padding: 8, borderBottom: '1px solid #eee', fontWeight: 600 }}>Transcript</div>
                        <pre className="terminal" style={{ maxHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: 8 }}>{
                          t.transcript || (logs[t.id]?.length ? logs[t.id]!.join('\n') : 'No transcript yet')
                        }</pre>
                        <div style={{ padding: 8, borderBottom: '1px solid #eee', fontWeight: 600 }}>Result</div>
                        <pre className="terminal" style={{ maxHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: 8 }}>{
                          Array.isArray(t.results) && t.results.length > 0 ? JSON.stringify(t.results[t.results.length - 1], null, 2) : 'No result yet'
                        }</pre>
                        {t.raw ? (
                          <details style={{ marginTop: 8 }}>
                            <summary style={{ cursor: 'pointer' }}>Runner raw output</summary>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, padding: 8 }}>
                              <div>
                                <div style={{ fontWeight: 600, borderBottom: '1px solid #eee', paddingBottom: 4 }}>stdout</div>
                                <pre className="terminal" style={{ maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: 8 }}>{t.raw.stdout || '—'}</pre>
                              </div>
                              <div>
                                <div style={{ fontWeight: 600, borderBottom: '1px solid #eee', paddingBottom: 4 }}>stderr</div>
                                <pre className="terminal" style={{ maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: 8 }}>{t.raw.stderr || '—'}</pre>
                              </div>
                            </div>
                          </details>
                        ) : null}
                        {issueCount > 0 ? (
                          <>
                            <div style={{ padding: 8, borderBottom: '1px solid #eee', fontWeight: 600 }}>Issues</div>
                            {showIssues ? (
                              <ul className="list list--compact" style={{ margin: 0, padding: '6px 8px' }}>
                                {issues.filter((i) => i.taskId === t.id).map((i) => (
                                  <li key={i.id}>
                                    <span className={`badge badge--${i.severity}`}>{i.severity}</span>{' '}
                                    <strong>{i.title}</strong>{' '}
                                    <span style={{ opacity: 0.85 }}>{i.file}:{i.lineStart}</span>
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );})}
            </ul>
          </section>
          <section style={{ minWidth: 0 }}>
            <h3 style={{ margin: 0 }}>Findings</h3>
            <ul className="list list--compact" style={{ marginTop: 6 }}>
              {filteredFindings.map((f) => {
                const statusLabel = String(f.status || 'pending').replace(/-/g, ' ');
                const statusChip = (
                  <span className={`chip chip--${(f.status || 'pending').replace(/_/g, '-')}`}>
                    {statusLabel}
                  </span>
                );
                const art = findingArtifacts[f.id];
                const owningTask = tasks[f.taskId];
                const openFile = () => void api.openOrchestratorPath(worktree.id, f.file);
                return (
                  <li key={f.id} className="finding-card" data-status={(f.status || 'pending') as any}>
                    <div className="finding-card__header">
                      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                        <span className={`badge badge--${f.severityHint}`}>{f.severityHint}</span>
                        <span className="finding-card__title">{f.title}</span>
                      </div>
                      <div className="inline-actions">
                        <button type="button" className="link-button" onClick={() => setFindingExpanded((prev) => ({ ...prev, [f.id]: !prev[f.id] }))}>
                          {findingExpanded[f.id] ? 'Hide' : 'View'}
                        </button>
                        <button type="button" className="link-button" onClick={openFile}>Open</button>
                        {runId && (f.status === 'failed' || f.status === 'rejected') ? (
                          <button type="button" className="link-button" onClick={() => void api.retryBugHunterFinding(runId, f.id)}>Retry</button>
                        ) : null}
                      </div>
                    </div>
                    <div className="finding-card__meta">
                      <span>{f.file}:{f.lineStart}{f.lineEnd && f.lineEnd !== f.lineStart ? `–${f.lineEnd}` : ''}</span>
                      <span style={{ marginLeft: 8 }}>{statusChip}</span>
                    </div>
                    <div className="finding-card__body">
                      <div style={{ fontSize: '0.95em' }}>{f.summary}</div>
                      {f.why && f.why !== f.summary ? (
                        <div style={{ fontSize: '0.9em', opacity: 0.85, fontStyle: 'italic', marginTop: 2 }}>{f.why}</div>
                      ) : null}
                      {f.triage?.rationale ? <div style={{ marginTop: 4, opacity: 0.9 }}>{f.triage.rationale}</div> : null}
                      {f.latestNote && (f.status === 'pending' || f.status === 'pending-semantic' || f.status === 'triaging') ? (
                        <div className="task-latest" style={{ marginTop: 6 }}>
                          <span className="activity-pip" aria-hidden="true" />
                          <span className="activity-wave activity-wave--soft">{f.latestNote}</span>
                        </div>
                      ) : null}
                    </div>
                    {findingExpanded[f.id] ? (
                      <div style={{ marginTop: 6, border: '1px solid #ddd', borderRadius: 4 }}>
                        <div style={{ padding: 8, borderBottom: '1px solid #eee', fontWeight: 600 }}>Review Result</div>
                        <pre className="terminal" style={{ maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: 8 }}>
                          {art?.result ? JSON.stringify(art.result, null, 2) : (Array.isArray(owningTask?.results) && owningTask.results.length > 0 ? JSON.stringify(owningTask.results[owningTask.results.length - 1], null, 2) : 'No result available')}
                        </pre>
                        <div style={{ padding: 8, borderBottom: '1px solid #eee', fontWeight: 600 }}>Transcript</div>
                        <pre className="terminal" style={{ maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: 8 }}>
                          {art?.transcript || owningTask?.transcript || 'No transcript available'}
                        </pre>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
          <section style={{ minWidth: 0 }}>
            <h3 style={{ margin: 0 }}>Issues</h3>
            <ul className="list list--compact" style={{ marginTop: 6 }}>
              {filteredIssues.map((i) => {
                const owning = tasks[i.taskId];
                const ownerTitle = owning?.title ? owning.title : undefined;
                const loc = `${i.file}:${i.lineStart}${i.lineEnd && i.lineEnd !== i.lineStart ? `–${i.lineEnd}` : ''}`;
                const expanded = Boolean(issueExpanded[i.id]);
                // Link back to originating finding by task and location
                const owningFinding = findings.find((f) => f.taskId === i.taskId && f.file === i.file && f.lineStart === i.lineStart && (f.lineEnd ?? f.lineStart) === (i.lineEnd ?? i.lineStart));
                const notes = owningFinding ? (findingNotes[owningFinding.id] ?? []) : [];
                const art = owningFinding ? findingArtifacts[owningFinding.id] : undefined;
                return (
                  <li key={i.id} className="issue-card" data-severity={i.severity}>
                    <div className="issue-card__header">
                      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                        <span className={`badge badge--${i.severity}`}>{i.severity}</span>
                        <span className="issue-card__title">{i.title}</span>
                      </div>
                      <div className="inline-actions">
                        <button type="button" className="link-button" onClick={() => setIssueExpanded((prev) => ({ ...prev, [i.id]: !expanded }))}>
                          {expanded ? 'Hide' : 'Details'}
                        </button>
                        <button type="button" className="link-button" onClick={() => void api.openOrchestratorPath(worktree.id, i.file)}>
                          Open
                        </button>
                      </div>
                    </div>
                    <div className="issue-card__meta">
                      <span>{loc}</span>
                      {ownerTitle ? <span style={{ marginLeft: 8 }}>· From task: <em>{ownerTitle}</em></span> : null}
                    </div>
                    {expanded ? (
                      <div className="issue-card__body">
                        <div style={{ whiteSpace: 'pre-wrap' }}>{i.detail || 'No additional detail provided.'}</div>
                        {owningFinding && notes.length > 0 ? (
                          <div style={{ marginTop: 8 }}>
                            <div style={{ fontWeight: 600, marginBottom: 4 }}>Triage Notes</div>
                            <div className="task-latest">
                              <span className="activity-pip" aria-hidden="true" />
                              <span className="activity-wave activity-wave--soft">{notes[notes.length - 1]}</span>
                            </div>
                          </div>
                        ) : null}
                        {owningFinding ? (
                          <div style={{ marginTop: 10, border: '1px solid #eee', borderRadius: 4 }}>
                            <div style={{ padding: 8, borderBottom: '1px solid #eee', fontWeight: 600 }}>Triage Result</div>
                            <pre className="terminal" style={{ maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: 8 }}>
                              {art?.result ? JSON.stringify(art.result, null, 2) : 'No triage result captured'}
                            </pre>
                            <div style={{ padding: 8, borderBottom: '1px solid #eee', fontWeight: 600 }}>Triage Transcript</div>
                            <pre className="terminal" style={{ maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, padding: 8 }}>
                              {art?.transcript || 'No transcript available'}
                            </pre>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        </div>
        <section style={{ marginTop: 12 }}>
          <h3 style={{ margin: 0 }}>Activity</h3>
          {activity.length > 0 ? (
            <div className="activity">
              <div className="activity-latest">
                <span className="activity-pip" aria-hidden="true" />
                <span className="activity-wave">{activity[0]}</span>
              </div>
              {activity.length > 1 ? (
                <ul className="activity-list">
                  {activity.slice(1, 10).map((line, idx) => (
                    <li key={`old-${idx}`} className={`activity-item${idx > 2 ? ' activity-item--faded' : ''}`}>{line}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : (
            <ul className="list list--compact"><li>No recent activity</li></ul>
          )}
        </section>
        {plannerLog && showPlanner ? (
          <section style={{ marginTop: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0 }}>Planner Output</h3>
              <div>
                <label style={{ marginRight: 8 }}>
                  <input
                    type="checkbox"
                    checked={plannerRawMode}
                    onChange={() => setPlannerRawMode((v) => !v)}
                  />{' '}
                  Raw
                </label>
              </div>
            </div>
            {plannerRawMode ? (
              <pre className="terminal" style={{ maxHeight: 280, overflow: 'auto', whiteSpace: 'pre-wrap', marginTop: 8 }}>{plannerLog}</pre>
            ) : (
              <ul className="list list--compact" style={{ marginTop: 8 }}>
                {plannerEvents.map((ev, idx) => (
                  <li key={`${ev.ts}-${idx}`}>
                    {ev.kind === 'note' ? (
                      <span style={{ opacity: 0.9 }}>{ev.text}</span>
                    ) : ev.kind === 'cmd' ? (
                      <details>
                        <summary>
                          <code>{ev.command}</code>
                          {typeof ev.exitCode === 'number' ? (
                            <span style={{ marginLeft: 8, opacity: 0.8 }}>exit {ev.exitCode}</span>
                          ) : null}
                          {ev.status ? <span style={{ marginLeft: 8, opacity: 0.8 }}>{ev.status}</span> : null}
                        </summary>
                        {ev.output ? (
                          <pre className="terminal" style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap' }}>{ev.output}</pre>
                        ) : (
                          <div style={{ opacity: 0.8 }}>No output</div>
                        )}
                      </details>
                    ) : (
                      <span style={{ opacity: 0.85 }}>{ev.text}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
        {plannerJson && showPlanner ? (
          <section style={{ marginTop: 12 }}>
            <h3 style={{ margin: 0 }}>Planner JSON</h3>
            <div style={{ fontSize: '0.85em', opacity: 0.8, marginTop: 4 }}>Stage: {plannerJson.stage}</div>
            <pre className="terminal" style={{ maxHeight: 280, overflow: 'auto', whiteSpace: 'pre-wrap', marginTop: 8 }}>
              {plannerJson.parsed ? JSON.stringify(plannerJson.parsed, null, 2) : (plannerJson.raw || '')}
            </pre>
          </section>
        ) : null}
        
      </div>
    </div>
  );
};
