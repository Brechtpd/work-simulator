import { describe, expect, it } from 'vitest';
import { deriveWorkerOutcomeFromMessage } from '../../../src/main/orchestrator/codex-executor';

describe('deriveWorkerOutcomeFromMessage', () => {
  it('parses a single structured outcome', () => {
    const payload = JSON.stringify({
      status: 'OK',
      summary: 'Work complete',
      details: 'Diff applied successfully.'
    });
    const outcome = deriveWorkerOutcomeFromMessage(payload);
    expect(outcome.status).toBe('ok');
    expect(outcome.summary).toBe('Work complete');
    expect(outcome.details).toBe('Diff applied successfully.');
  });

  it('prefers nested outcome data inside the summary field', () => {
    const nested = {
      status: 'OK',
      summary: 'Implementation ready',
      details: 'All checks passed.'
    };
    const payload = JSON.stringify({
      status: 'CHANGES_REQUESTED',
      summary: JSON.stringify(nested)
    });
    const outcome = deriveWorkerOutcomeFromMessage(payload);
    expect(outcome.status).toBe('ok');
    expect(outcome.summary).toBe('Implementation ready');
    expect(outcome.details).toBe('All checks passed.');
  });

  it('uses the last JSON object when multiple objects are present', () => {
    const first = JSON.stringify({ status: 'CHANGES_REQUESTED', summary: 'Interim result' });
    const second = JSON.stringify({ status: 'OK', summary: 'Final approval' });
    const payload = `${first}\n${second}`;
    const outcome = deriveWorkerOutcomeFromMessage(payload);
    expect(outcome.status).toBe('ok');
    expect(outcome.summary).toBe('Final approval');
  });
});
