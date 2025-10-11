export type BootstrapPayload = {
  baseUrl?: string;
  token?: string;
  model?: string;
  limits?: {
    maxTokens?: number;
  };
};

// Minimal bootstrap provider for forked Bug Hunter runners.
// Reads from process.env only; never persists to disk.
export const getBugHunterBootstrapPayload = (): BootstrapPayload => {
  const baseUrl = process.env.CODEX_BASE_URL || process.env.CODEX_API_BASE_URL || undefined;
  const token = process.env.CODEX_TOKEN || process.env.CODEX_API_TOKEN || 'stub';
  // Do not supply a hard-coded model. If the user doesn't set CODEX_MODEL, let the CLI/profile decide.
  const model = process.env.CODEX_MODEL || undefined;
  return { baseUrl, token, model };
};
