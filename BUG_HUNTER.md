# Bug Hunter – Architecture, Controls, and Developer Guide

This document explains how the Bug Hunter feature works, how it is wired into the app, which options are available (and where they persist), and what to touch when you want to extend it. It collects everything you need to continue development confidently.

## Overview

Bug Hunter orchestrates several Codex-driven “agents” to plan investigations, analyze code, de‑duplicate similar findings, and triage them into confirmed Issues.

- Planner (Codex): Generates a list of investigation tasks from user instructions.
- Runner (per task, forked process):
  - Investigation pass (review) → candidate Findings
  - Near‑duplicate lane (fast semantic compare) → suppress or allow
  - Triage pass (confirmation) → promote to Issue or reject
- Coordinator (main process): Schedules tasks, de‑duplicates, forwards artifacts and events to the renderer.
- Renderer UI: Three columns (Tasks, Findings, Issues) with live “latest status” notes, artifacts, and controls.

Concurrency is capped by the user’s “Max agents” setting. In forked mode the scheduler uses this cap directly.

## User Flow (happy path)

1) User enters a brief in the Bug Hunter pane and sets Max agents + models/effort.
2) Planner Codex runs and emits tasks (queued ➜ running ➜ completed).
3) For each task, a forked Runner performs review and emits Findings.
4) Coordinator registers Findings, checks near‑duplicates, then either suppresses or allows triage.
5) Runner triages allowed Findings; confirmed ones become Issues; rejected ones stay as Findings with rationale.
6) UI shows latest status for tasks and findings, transcripts, results, and a growing Issues list.

## Major Components and Key Files

- Coordinator (main)
  - Scheduling, dedupe, event forwarding
  - File: `src/main/services/bug-hunter-coordinator.ts`

- Agent Pool (main)
  - Forks runner processes, handles IPC, exposes capabilities
  - File: `src/main/services/bug-hunter-agent-pool.ts`

- Runner (forked process)
  - Investigation (review) → candidate findings
  - Semantic near‑duplicate check
  - Triage (confirmation) + artifacts (result/transcript/raw)
  - File: `src/main/agents/bug-hunter-runner.ts`

- Exec wrapper for Codex CLI
  - Spawns `codex exec --json`, parses stream JSONL
  - Supports config overrides (e.g., `-c model_reasoning_effort=...`)
  - File: `src/main/agents/codex-exec.ts`

- Planner Worker (Codex)
  - Builds prompt and extracts a `tasks` array from Codex output/stream
  - File: `src/main/workers/bug-hunter-planner.ts`

- Renderer UI (React)
  - Bug Hunter pane, selectors, live status notes, cards for Tasks/Findings/Issues
  - File: `src/renderer/components/BugHunterPane.tsx`
  - Styles: `src/renderer/styles.css`

- IPC wiring (main/renderer)
  - Handler registration & channels
  - Files:
    - `src/main/ipc/registerIpcHandlers.ts`
    - `src/main/preload.ts`
    - `src/shared/ipc.ts`, `src/shared/api.ts`

## Event & Artifact Contract (high level)

From Runner → Pool → Coordinator → Renderer:

- `task-progress` { phase, file?, progress? }
- `task-log` line
- `task-status-note` { taskId, text } – Latest human-readable status for the task
- `task-artifact` { kind: 'result'|'transcript'|'raw', content, findingId? }
- `finding-created` finding
- `finding-updated` update
  - Can carry `{ id, status }` transitions: `pending` → `pending-semantic` → `triaging` → `confirmed`/`rejected`/`failed`/`suppressed`
  - May include `triage` summary or a `note` for latest finding status (see “Latest status for triage”).
- `issue` (Runner) → `issue-found` (Coordinator)

Additionally:
- `finding-status-note` (Runner) – forwarded by the pool as a `finding-updated` with `{ note: text }` so the UI can show “latest note” on Findings.

## Models & Reasoning (Global Persistent Settings)

Bug Hunter exposes three per‑phase selectors with global persistence:

- Planner: Model (`gpt-5`, `gpt-5-codex`), Effort (`low`, `medium`, `high`)
- Bug Hunter (Review): Model (`gpt-5`, `gpt-5-codex`), Effort (`low`, `medium`, `high`)
- Triage: Model (`gpt-5`, `gpt-5-codex`), Effort (`low`, `medium`, `high`)

Persistence:

- Preferences are stored in `state.json` via `ProjectStore` (main)
  - Keys:
    - `bugHunterPlannerModel`, `bugHunterPlannerEffort`
    - `bugHunterReviewModel`, `bugHunterReviewEffort`
    - `bugHunterTriageModel`, `bugHunterTriageEffort`
  - Defaults: planner=`gpt-5/medium`, review=`gpt-5-codex/medium`, triage=`gpt-5-codex/medium`.
  - Files:
    - `src/main/services/ProjectStore.ts` (defaults, normalization, setters)
    - `src/main/services/WorktreeService.ts` → `setBugHunterPreferences`
    - IPC channel: `preferences:set-bughunter` (`src/main/ipc/registerIpcHandlers.ts`)

Application:

- Planner worker: passes `model` and `-c model_reasoning_effort=<low|medium|high>`
- Runner (review/triage): selects per‑phase model from bootstrap payload, applies same config override
- Exec wrapper: `src/main/agents/codex-exec.ts` accepts `configOverrides` and injects `-c key=value` before spawn.

## Concurrency & Scheduling

- Mode: currently forked per task (isolated Node child processes). Agent pool probes readiness quickly.
- User control: “Max agents” in the Bug Hunter pane.
  - Scheduler uses the user cap directly in forked mode (not the probe preview value).
  - Header shows `Agents: <Max agents> · Mode: forked · Running: X of <Max agents>`.
- Probe preview: Startup probe was small (2). We raised it to 8 to avoid confusing previews.

Scheduler details:

- `bug-hunter-coordinator.ts` computes `max = run.maxParallel` (user cap). In non‑forked modes it clamps to `pool.maxConcurrent`.
- Counts active = tasks in `running`. Launches new tasks up to available slots.

## Dedupe, Fingerprints, and Near‑Duplicate Lane

- Coordinator computes a finding fingerprint from: relative file path, line, `snippetHash`, `ruleId`, first category.
- Exact duplicates within the run ⇒ suppress immediately (and emit `finding-updated: suppressed`).
- Near‑duplicate heuristic: same file and rule/category within ±8 lines ⇒ run a short Codex semantic compare (~≤1s).
  - If `duplicate && confidence ≥ 0.75` ⇒ suppress + rationale.
  - Else ⇒ allow triage and set status `triaging`.
- Global suppression cache (by `cwd`) remembers suppressed fingerprints across runs (TODO: persist the exact fingerprint produced at suppression time; see TODO list).

## Triage & Confirmation

- Runner triage prompt requires a strict JSON with keys:
  ```json
  { "confirmed": boolean, "severity": "critical"|"high"|"medium"|"low",
    "confidence": number, "categories": string[],
    "description": string, "recommendation": string, "rationale": string,
    "relatedLines": number[] }
  ```
- On confirmed: true ⇒ finding updated to `confirmed` and an Issue is emitted.
- On false/invalid/timeout ⇒ finding updated to `rejected` or `failed` with rationale.
- Artifacts always include result JSON and transcript; runner also emits raw stdout/stderr for debugging.
- Latest status (“**…**” between asterisks) is parsed during triage and forwarded as a `finding-updated { note }` so the UI shows live progress under each finding.

## Review (Investigation) Output & Salvage

- The review (investigation) Codex output is expected to be a single JSON object with `findings` and `overall_*` keys.
- If parsing fails, we attempt:
  1) Parse last balanced JSON in the final agent_message
  2) Parse last balanced JSON from transcript JSONL (`agent_message` or `item.text`)
  3) Fallback: salvage an array of `findings` from transcript (emit minimal result + findings)

## UI – What You See

- Tasks: Card with status glyph, title, optional priority, primary target path, latest note, Details (transcript/result/raw), and inline Issues list.
- Findings: Card with severity pill, title, file:line, status chip, summary/why, latest note (live during triage), Details (review result + transcript).
- Issues: Cards with severity pill, title, file:line, “From task: …”, Details (full message), and Open.
- Controls: Global model/effort for Planner/Review/Triage, Max agents, instruction textbox, Run/STOP.

## IPC & Renderer API (relevant channels)

- From renderer to main:
  - `bughunter:start` – starts a run with `{ instruction, options: { maxAgents, plannerModel, ... } }`
  - `bughunter:stop`, `bughunter:status`, `bughunter:set-concurrency`, `bughunter:retry-finding`
  - `preferences:set-bughunter` – persist global Bug Hunter preferences

- From main to renderer (events):
  - `task-created`, `task-updated`, `task-progress`, `task-log`, `task-status-note`
  - `finding-created`, `finding-updated` (may include `{ note }`),
  - `task-artifact` (result/transcript/raw)
  - `issue-found`, `scan-complete`, `run-completed`, `run-stopped`, `capabilities`, `planner-json`

## Environment Knobs

- Planner
  - `BH_PLANNER_HARD_TIMEOUT_MS` (default 900000)
  - `BH_PLANNER_IDLE_TIMEOUT_MS` (default 120000)

- Investigation (review)
  - `BH_INVEST_HARD_TIMEOUT_MS` (default 900000)
  - `BH_INVEST_IDLE_TIMEOUT_MS` (default 180000)

- Near‑duplicate semantic compare
  - `BH_SEMANTIC_HARD_TIMEOUT_MS` (default 1000)
  - `BH_SEMANTIC_IDLE_TIMEOUT_MS` (default 500)

- Triage
  - `BH_TRIAGE_HARD_TIMEOUT_MS` (default 900000)
  - `BH_TRIAGE_IDLE_TIMEOUT_MS` (default 180000)

- Codex
  - `CODEX_TOKEN`, `CODEX_BASE_URL`, `CODEX_MODEL` (overridden by per‑phase selections)
  - `CODEX_PROFILE_BUG_HUNTER` (if set, passed as `--profile`)
  - `CODEX_BIN` (CLI path; default `codex`)
  - `CODEX_UNSAFE_ALLOW_NO_SANDBOX` (default `1`)

## Build & Run

- Runner is an esbuild’d CJS bundle. After changing runner or `codex-exec.ts`:
  - `npm run build:agents`
  - `npm run dev`
- Lint before PR: `npm run lint`

## Troubleshooting

- “Review output invalid; see transcript”
  - Check task Details → “Runner raw output” block; the parser is resilient, but if it fails, review the transcript to tune prompts.

- “Only 2 agents running” with higher Max agents
  - Scheduler respects your user cap in forked mode.
  - Startup probe preview (previously 2) no longer clamps scheduling; header now shows your Max agents.

- Triage status not visible
  - Runner now forwards `finding-status-note` → UI renders latest note under each finding.

## TODO / Future Work

- Persist the exact dedupe fingerprint at suppression time and use it for future fast suppression (currently TODO).
- Cancel any pending semantic timers on STOP to eliminate timer leaks (pending TODO in coordinator).
- Optional planner fallback: if Codex planner fails, offer a fallback scan worker with a banner message.
- Normalize/shape `finding-updated` update payload (status + triage + note) into a typed contract.
- Add a small “schedule trace” event during scheduling (e.g., `max=Y active=A queued=Q slots=S`) to ease debugging.
- Optional: Surface “minimal” reasoning effort in the UI for faster planner runs.

## Extending Bug Hunter

Here’s where to touch for common changes:

- Add a new per‑phase option (e.g., verbosity):
  1) Extend preferences in `ProjectStore`, preload into UI, and persist via `setBugHunterPreferences`.
  2) Thread option through `bughunter:start` payload (ipc handler → coordinator → pool → runner bootstrap).
  3) In `codex-exec.ts`, map option to `--profile`/`-c key=value` as appropriate.

- Tweak dedupe thresholds or window sizes:
  - Edit `findNearDuplicate()` and the semantic threshold/rationale in `bug-hunter-coordinator.ts`/runner.

- Change UI layout or cards:
  - `src/renderer/components/BugHunterPane.tsx` and `src/renderer/styles.css`.

- Wire a new artifact type:
  - Runner: send `task-artifact` with `kind` and `content` (+ optional `findingId`).
  - Pool: forward via `onArtifact`.
  - Coordinator: emits `task-artifact` to renderer.
  - Renderer: render it in details panel.

## Quick References

- Start a run (renderer → main): `bughunter:start` with `{ instruction, options: { maxAgents, plannerModel, plannerEffort, reviewModel, reviewEffort, triageModel, triageEffort } }`.
- Update Max agents at runtime: `bughunter:set-concurrency`.
- Retry a failed/rejected finding: `bughunter:retry-finding`.
- Persist preferences: `preferences:set-bughunter` with any subset of the 6 global keys.

---

If you need deeper Codex integration details, see `/home/brecht/AI/codex/codex`:

- Reasoning effort and model family handling: `codex-rs/common/src/model_presets.rs`, `codex-rs/core/src/client.rs`, and `docs/config.md` (keys `model_reasoning_effort`, `model_verbosity`).
- The non‑interactive CLI we spawn is `codex-exec` (bundled in `codex-rs/exec`), which accepts `-c key=value` overrides, `--model`, and `--profile`.

