import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Resolve the absolute path to the forkable Bug Hunter runner bundle.
 * - Honors BUG_HUNTER_RUNNER_PATH override for tests/dev.
 * - Packaged: <process.resourcesPath>/agents/bug-hunter-runner.cjs
 * - Dev: <app.getAppPath()>/dist/agents/bug-hunter-runner.cjs or repo root fallback.
 */
export const resolveBugHunterRunnerPath = (): string => {
  const override = process.env.BUG_HUNTER_RUNNER_PATH;
  if (override && fs.existsSync(override)) {
    return override;
  }

  const candidatePackaged = path.join(process.resourcesPath, 'agents', 'bug-hunter-runner.cjs');
  if (app.isPackaged && fs.existsSync(candidatePackaged)) {
    return candidatePackaged;
  }

  const devCandidate = path.join(app.getAppPath(), 'dist', 'agents', 'bug-hunter-runner.cjs');
  if (fs.existsSync(devCandidate)) {
    return devCandidate;
  }

  // Fallback: compute repo root from current file (works in CJS builds)
  // __dirname: dist/main/services in builds, src/main/services in dev
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const fallback = path.join(repoRoot, 'dist', 'agents', 'bug-hunter-runner.cjs');
  if (fs.existsSync(fallback)) {
    return fallback;
  }

  const tried = [override, candidatePackaged, devCandidate, fallback].filter(Boolean);
  throw new Error(
    `Bug Hunter runner not found. Looked at: ${tried.join(
      ', '
    )}. Build it with: npm run build:agents`
  );
};
