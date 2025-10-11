import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';

export type CodexExecOptions = {
  cwd: string;
  prompt: string;
  model?: string | null;
  profileEnvVar?: string | null; // e.g., 'CODEX_PROFILE_BUG_HUNTER'
  env?: NodeJS.ProcessEnv;
  onLog?: (chunk: string, source: 'stdout' | 'stderr') => void;
  onHeartbeat?: () => void;
  hardTimeoutMs?: number; // wall-clock
  idleTimeoutMs?: number; // no output
  signal?: AbortSignal;
  // Optional config overrides forwarded as `-c key=value` to codex CLI
  configOverrides?: Record<string, string | number | boolean | null | undefined>;
};

export type CodexExecResult = {
  message: string;
  stdout: string;
  stderr: string;
};

export const execCodex = async (opts: CodexExecOptions): Promise<CodexExecResult> => {
  const args = ['exec', '--json', '--full-auto', '-'];
  const model = opts.model || process.env.CODEX_MODEL || null;
  if (model) {
    args.splice(3, 0, '--model', model);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(opts.env ?? {}),
    CODEX_UNSAFE_ALLOW_NO_SANDBOX: process.env.CODEX_UNSAFE_ALLOW_NO_SANDBOX ?? '1'
  };
  const profileKey = opts.profileEnvVar || 'CODEX_PROFILE_BUG_HUNTER';
  const profile = env[profileKey];
  if (profile) {
    args.splice(3, 0, '--profile', String(profile));
  }
  // Append config overrides as `-c key=value` (handled before spawn)
  if (opts.configOverrides) {
    for (const [key, value] of Object.entries(opts.configOverrides)) {
      if (value === undefined) continue;
      const v = value === null ? 'null' : String(value);
      args.splice(3, 0, '-c', `${key}=${v}`);
    }
  }

  return new Promise<CodexExecResult>((resolve, reject) => {
    const child: ChildProcessWithoutNullStreams = spawn(env.CODEX_BIN ?? 'codex', args, {
      cwd: opts.cwd,
      env
    });

    let stdout = '';
    let stderr = '';
    let done = false;
    let lastBeat = Date.now();

    const cleanup = () => {
      done = true;
      clearTimeout(hardTimer);
      clearTimeout(idleTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!done) child.kill('SIGKILL');
        }, 1000);
      } catch {}
    };

    const resetIdle = () => {
      lastBeat = Date.now();
      if (opts.onHeartbeat) opts.onHeartbeat();
      if (idleTimer) {
        clearTimeout(idleTimer);
      }
      if (opts.idleTimeoutMs && opts.idleTimeoutMs > 0) {
        idleTimer = setTimeout(() => {
          if (done) return;
          cleanup();
          try { child.kill('SIGTERM'); } catch {}
          setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000);
          reject(new Error('triage idle timeout'));
        }, opts.idleTimeoutMs) as unknown as NodeJS.Timeout;
      }
    };

    let hardTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    if (opts.hardTimeoutMs && opts.hardTimeoutMs > 0) {
      hardTimer = setTimeout(() => {
        if (done) return;
        cleanup();
        try { child.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000);
        reject(new Error('triage timeout'));
      }, opts.hardTimeoutMs) as unknown as NodeJS.Timeout;
    }
    if (opts.idleTimeoutMs && opts.idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => {
        if (done) return;
        cleanup();
        try { child.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000);
        reject(new Error('triage idle timeout'));
      }, opts.idleTimeoutMs) as unknown as NodeJS.Timeout;
    }

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      opts.onLog?.(chunk, 'stdout');
      resetIdle();
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      opts.onLog?.(chunk, 'stderr');
      resetIdle();
    });

    child.on('error', (err) => {
      if (done) return;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (done) return;
      cleanup();
      if (opts.signal?.aborted) {
        reject(new Error('triage aborted'));
        return;
      }
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `codex exited ${code}`));
        return;
      }
      const parsed = parseCodexExecJson(stdout);
      const message = parsed.message?.trim() || stdout.trim();
      resolve({ message, stdout, stderr });
    });

    child.stdin.setDefaultEncoding('utf8');
    child.stdin.write(opts.prompt);
    child.stdin.end();
  });
};

// Copied from orchestrator parsing logic to keep runner self-contained.
export const parseCodexExecJson = (payload: string): { message?: string; error?: string } => {
  const lines = payload.split(/\r?\n/);
  let message: string | undefined;
  let error: string | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const data = JSON.parse(line) as { msg?: { type?: string; message?: unknown }; type?: string; item?: { type?: string; text?: string } };
      // Legacy shape: { msg: { type, message } }
      const legacyType = data.msg?.type;
      if (legacyType === 'agent_message' && typeof data.msg?.message === 'string') {
        message = String(data.msg.message).trim();
        continue;
      } else if (legacyType === 'error' && typeof data.msg?.message === 'string') {
        error = String(data.msg.message).trim();
        continue;
      }
      // Newer auto pipeline shape: { type: 'item.completed', item: { type, text } }
      const itemType = data.item?.type;
      if ((itemType === 'agent_message' || itemType === 'message') && typeof data.item?.text === 'string') {
        message = String(data.item.text).trim();
      }
    } catch {}
  }
  return { message, error };
};
