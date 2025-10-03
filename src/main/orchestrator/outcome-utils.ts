import type { WorkerOutcomeDocument } from '@shared/orchestrator';
import { deriveWorkerOutcomeFromMessage } from './codex-executor';

const STATUS_TOKEN_PATTERN = /"status"|status\s*:/i;

export const parseStructuredWorkerOutcome = (payload: string): WorkerOutcomeDocument | null => {
  const trimmed = payload.trim();
  if (!trimmed) {
    return null;
  }
  const looksStructured = trimmed.startsWith('{') || trimmed.startsWith('```') || STATUS_TOKEN_PATTERN.test(trimmed);
  if (!looksStructured) {
    return null;
  }

  const derived = deriveWorkerOutcomeFromMessage(trimmed);
  const summary = (derived.summary ?? '').trim();
  const details = (derived.details ?? '').trim();

  if (derived.status === 'changes_requested' && (!summary || summary === trimmed) && !details) {
    return null;
  }

  const outcome: WorkerOutcomeDocument = {
    status: derived.status,
    summary: summary || trimmed
  };
  if (details) {
    outcome.details = details;
  }
  return outcome;
};
