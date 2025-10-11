Bug Hunter – Developer Guide

This document captures how the Bug Hunter feature works today, how to drive it in development, environment knobs, event contracts, and what’s left to finish. It’s meant to be the handoff “source of truth” so anyone can continue the work quickly.

Overview

- Goal: Let a coordinator take a user instruction, plan areas of interest, and run multiple “bug hunter” agents in parallel to produce concrete findings and confirmed issues. The user can follow progress live, stop the run at any time, and export results.
- Architecture (high‑level):
  - Planner (Codex‑driven) proposes focused tasks from the user’s instruction.
  - Coordinator turns planner tasks into scheduled work and streams events to the renderer.
  - Agent Pool launches isolated runner processes (forked Node children) for concurrency and cancellation safety.
  - Runner executes per‑task analysis via Codex review, maps review findings to our schema, de‑duplicates, triages, and reports artifacts (transcripts, results).
  - Renderer presents Tasks → Findings → Issues, task/finding artifacts, and activity logs.

Key Files

- Main process
  - src/main/services/bug-hunter-coordinator.ts – Orchestrates a run, schedules tasks, handles findings → issues, handles STOP.
  - src/main/services/bug-hunter-agent-pool.ts – Forks per‑task runners, bridges child IPC → coordinator.
  - src/main/services/resolve-runner-path.ts – Locates the bundled runner at runtime.
  - src/main/services/codex-bootstrap.ts – Supplies baseUrl/token/model from env to forked runners.
  - src/main/workers/bug-hunter-planner.ts – Codex‑first planner worker that emits task objects.
  - src/main/agents/bug-hunter-runner.ts – The child process implementation (investigation/review + triage).
  - src/main/preload.ts, src/main/ipc/registerIpcHandlers.ts – IPC plumbing to renderer.

- Renderer (UI)
  - src/renderer/components/BugHunterPane.tsx – Full panel UI (toolbar, Tasks, Findings, Issues, activity, planner debug).

- Shared contracts
  - src/shared/contracts/bug-hunter.ts – Types used across processes (tasks, findings, issues, artifacts).

Runtime Flow

1) User clicks Run in the Bug Hunter pane (optionally sets Max agents). A runId is created and a planner worker is started.
2) Planner worker runs a Codex “planning” turn:
   - Emits task JSON ({ id, title, reason, priority?, targets[] }) one by one via worker messages.
   - The coordinator forwards each task with type:'task-created' and status queued.
   - Planner debug logs are streamed; the renderer extracts “**…**” status notes; planner output is hidden by default (toggle available).
3) Scheduler launches runners up to Max agents and pool capacity.
   - Runners are forked with cwd set to the worktree so repo‑relative paths resolve.
   - Each runner processes its task in three phases:
     a) Investigation/Review: Codex runs a /review‑style prompt and returns a ReviewOutputEvent JSON object (see Schema below). The runner maps that to BugHunterFinding entries and emits finding-created for each.
     b) Dedup/Semantic: The coordinator de‑duplicates fast and may ask the runner to perform quick semantic similarity checks before allowing triage (“pending‑semantic” → suppressed/triaging).
     c) Triage: For each allowed finding, the runner runs a strict triage prompt that must return a single JSON object. The finding is marked confirmed or rejected, and confirmed items are promoted by the coordinator to Issues (issue-found).
4) STOP terminates the planner worker and cancels all forked runners quickly.

Events & IPC (renderer receives via onBugHunterEvent)

- 'capabilities' – pool mode and max concurrency.
- 'task-created' – planner‑seeded task (id, title, reason?, priority?, targets).
- 'task-updated' – status transitions (queued → running → completed/failed/canceled).
- 'task-progress' – progress payloads (phase, file?, progress 0..1).
- 'task-log' – plain text lines (includes “[planner …] …”, “[review …] …”, “[codex …] …”).
- 'task-status-note' – short status extracted from “**…**”.
- 'task-artifact' – per‑task or per‑finding artifacts:
  - kind: 'result' | 'transcript'
  - content: string|object
  - findingId?: string (when artifact relates to a finding)
- 'finding-created' – a canonical finding record with file/line/title/summary.
- 'finding-updated' – status changes plus triage metadata (confirmed, confidence, severity, rationale).
- 'issue-found' – confirmed issues with id/fingerprint.
- 'scan-complete' – planner finished (task count).
- 'run-completed' | 'run-stopped' – terminal event with summary (tasks, completed, failed, canceled, issues).

UI Behavior

- Toolbar: Run, STOP, Max agents, severity filter/search, Export Issues/Findings, and “Planner Output” toggle (off by default).
- Tasks column (left):
  - Clean title, optional priority chip, small target path line (+N more), “Latest: …” status line, small progress line if applicable.
  - Colored icon for state: ○ queued, ● running, ✓ completed, ✕ failed, ⦸ canceled.
  - “Details” shows Transcript, Result (pretty JSON), Issues (per‑task list + count), and Logs (all constrained to prevent layout growth).
- Findings column (middle):
  - Severity chip, title, summary, italic “why” (if different), small path line, status chip+rationale.
  - “View” expands Review Result + Transcript (per‑finding artifacts if available; falls back to the task’s artifacts).
  - “Open” navigates to the source file; “Retry” restarts triage for failed/rejected items.
- Issues column (right):
  - Confirmed issues (deduped) with severity + title + path.
- Activity: Compact recent events and planner status notes.
- Planner debug: Hidden by default; toggle shows Raw vs. parsed event view.

Codex Integration

- Planner
  - Prompt enforces “final message must be a single JSON object matching the task schema”.
  - The worker streams stdout/stderr to logs; the UI extracts status notes between **…**.
  - Parsing: direct JSON → fallback to extracting the last JSON object in the stream.
  - Sanitizer: normalizes titles (Audit/Review/Investigate), enforces at least one target, repo‑relative paths, drops bug claims/remediation text, infers priority when missing.
  - Repair pass: If invalid/empty output, a one‑shot stricter reminder reruns Codex.

- Investigation/Review (runner)
  - Replaces heuristic scan with a /review‑style prompt that instructs a single JSON object of ReviewOutputEvent (see Schema below).
  - It parses the final response (scan transcript as fallback), emits task-artifact(kind:'result'), and maps ReviewFinding[] to BugHunterFinding (normalizing absolute_file_path → repo‑relative).
  - Heuristic findings (regex patterns) are disabled by default; set BH_ENABLE_HEURISTIC_FINDINGS=1 to re‑enable for development.

- Triage (runner)
  - Strict prompt; expects a single JSON object containing: confirmed:boolean, severity:string, confidence:number, categories:string[], description:string, recommendation:string, rationale:string, relatedLines?:number[]
  - If parsing fails: emits per‑finding transcript and a fallback result object (so the UI shows context), then reports a clean error (“invalid triage output”).

- Model fallback
  - If Codex replies “Unsupported model” (HTTP 400), the runner retries without --model so profile/CLI defaults apply.
  - Logs indicate the model/profile used for review/triage: “[review] model=… profile=set|unset”, “[triage] …”.

Parallelism & Scheduling

- Max agents is set in the pane; the coordinator schedules up to min(pool.maxConcurrent, maxAgents).
- Pool uses forked runners for isolation; coordinator passes cwd for repo‑relative resolution.
- STOP cancels planner + all runners and clears run state.

Schema Details

- Planner task (input to coordinator):
  - id: string
  - title: string (Audit/Review/Investigate …)
  - reason: string (why to review)
  - priority?: 'high'|'medium'|'low'
  - targets: Array<{ path: string }>

- ReviewOutputEvent (Codex /review output – mirrored in shared contracts):
  - findings: ReviewFinding[]
  - overall_correctness: string
  - overall_explanation: string
  - overall_confidence_score: number
  - ReviewFinding: { title, body, confidence_score, priority, code_location: { absolute_file_path, line_range: { start, end } } }

- BugHunterFinding (internal canonical form):
  - id (canonical), taskId, file (repo‑relative), lineStart/lineEnd, ruleId, categories, severityHint, title, summary, why, createdAt, status, triage?
  - Mapping rules:
    - title ← ReviewFinding.title
    - summary ← ReviewFinding.body
    - why ← ReviewFinding.body (may diverge later if we split)
    - file ← normalized repo‑relative path from absolute_file_path
    - lineStart/lineEnd ← line_range
    - severityHint ← heuristic from priority/confidence_score
    - categories ← ["review"]

Environment Knobs

- Codex
  - CODEX_PROFILE_BUG_HUNTER – Preferred profile (if set) for review/triage; takes precedence over CODEX_PROFILE.
  - CODEX_MODEL – Explicit model; on 400 Unsupported Model, runner retries without specifying a model flag.
  - CODEX_BASE_URL, CODEX_TOKEN – If you’re pointing at a custom server.
  - CODEX_BIN – If the CLI binary isn’t on PATH.

- Planner
  - BH_PLANNER_HARD_TIMEOUT_MS (default 900000), BH_PLANNER_IDLE_TIMEOUT_MS (default 120000)

- Investigation/Review
  - BH_INVEST_HARD_TIMEOUT_MS (default 900000 / 15m)
  - BH_INVEST_IDLE_TIMEOUT_MS (default 180000 / 3m)

- Triage
  - BH_TRIAGE_HARD_TIMEOUT_MS (default 900000 / 15m)
  - BH_TRIAGE_IDLE_TIMEOUT_MS (default 180000 / 3m)

- Runner behavior
  - BH_ENABLE_HEURISTIC_FINDINGS=1 – Re‑enable legacy pattern matches (disabled by default).
  - BH_TASK_TIMEOUT_MS – Optional “soft cap” per task; default 0 (disabled). We do not fail tasks automatically due to duration; STOP is the escape hatch.

UI Toggles

- Planner Output – hidden by default; turn on to see planner logs and parsed events.
- Each finding has “View” to open its Review Result + Transcript; “Open” jumps to the file; “Retry” restarts triage for failed/rejected.
- Each task has “Details” (Transcript, Result, Issues, Logs) and an “Issues: N” toggle to expand the per‑task issues created.

Build & Packaging Notes

- Runner bundle: dist/agents/bug-hunter-runner.cjs must be present. Dev commands:
  - npm run dev – Runs build:agents + main + renderer watchers in parallel.
  - npm run build – Builds agents + main + renderer for distribution.
- Electron packaging: package.json config copies dist/agents and unpacks it in ASAR so child_process.fork can load it in production.

Troubleshooting

- “Unsupported model” 400 errors in logs:
  - Set a supported CODEX_MODEL or a profile (CODEX_PROFILE_BUG_HUNTER) before launching. The runner will retry without --model if necessary.

- “No result yet” in task details:
  - We now always emit a fallback result + transcript when triage parse fails. If you still see “No result yet”, check Activity for “Artifact … result/transcript” lines and verify that artifacts arrive (runner → pool → coordinator → UI).

- Tasks “completed (0%)” with no work (older bug):
  - Fixed by forking runners in the worktree cwd so repo‑relative targets resolve.

- Planner noise in Activity:
  - Activity only shows planner **status** notes now; full planner stream is in the Planner Output section (toggle to show).

Known Gaps & TODOs

- Dedupe fingerprint persistence – The across‑runs suppression cache should store exact fingerprints (including snippetHash) instead of recomputing with partial data. Coordinator has TODOs around onSemanticResult.
- Stop cleanup – Ensure we clear any pending semantic ops timers when a run is stopped.
- Planner fallback – If the planner returns zero tasks and a fallback flag is enabled, we could run the old scanner. Currently not enabled.
- Result/triage schema drift – Validators are strict; if we want to accept softer forms (e.g., JSON wrapped in prose), we can extend the triage parser as we did for review.
- Tests – Add planner, review/triage, scheduler, and UI unit/integration tests (mocks for Codex CLI streams). See Test Ideas below.
- Styling polish – Findings/Issues chips and task row accents are minimal; we can add subtle backgrounds to make state more scannable.

Test Ideas

- Planner worker
  - Produces valid tasks from a mocked Codex output (both direct JSON and fenced JSON).
  - Times out correctly and surfaces repair path.

- Runner review
  - Converts a ReviewOutputEvent to findings; normalizes absolute paths.
  - Emits artifacts and “latest” notes; retries on Unsupported model.

- Runner triage
  - Accepts a valid triage JSON; produces confirmed/rejected states.
  - On parse failure: emits per‑finding transcript + fallback result; renderer shows them in View.

- Coordinator
  - Concurrency limit obeyed; STOP cancels; issue promotion dedupes by fingerprint.

Extending the System

- Change the review prompt (src/main/agents/bug-hunter-runner.ts → buildReviewPrompt) to tailor what the reviewer emphasizes. Keep the schema strict.
- Add more semantic‑dedupe logic in coordinator (computeFindingFingerprint + findNearDuplicate + semantic check loop).
- Enrich findings with a snippet – coordinator can fetch a short code window on finding-created to display under summary.
- Add a per‑run settings drawer (timeouts, thresholds, enabling heuristics) if we want runtime control instead of env vars.

Security / Safety Notes

- All filesystem/exec happens inside forked child runners with a bounded prompt. Runners inherit the app’s environment (token, model). Keep tokens in .env.local and pass via env only; never commit them.
- We do not auto‑approve Codex commands in renderer; this relies on Codex CLI’s own sandbox/approval config.
- Heuristics are disabled by default to avoid noisy or misleading findings.

How to Run

1) Set your Codex environment (profile or model), then run:
   - CODEX_PROFILE_BUG_HUNTER=myprofile npm run dev
   - or CODEX_MODEL=my-model npm run dev

2) Open the Bug Hunter pane, enter an instruction (e.g., “Review Electron IPC surfaces for risky patterns”), set Max agents, click Run.

3) Watch Tasks for progress, expand Details to see Transcript/Result and the Issues count produced by that task. In Findings, click View to inspect the per‑finding Review Result + Transcript.

4) STOP cancels everything immediately.

