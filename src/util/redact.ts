/** What a redacted secret is replaced with. */
export const REDACTED = '[REDACTED]';

/**
 * Secret-shaped text: provider key formats, private key blocks, credentials in URLs and auth
 * headers, and `NAME=value` assignments whose name says it holds a secret. Each pattern's first
 * group, when it has one, is kept (the `NAME=` or `https://user:` part) so the output still reads.
 */
const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g, // OpenAI
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /(\b(?:authorization|proxy-authorization)\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s"']+/gi,
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(?=@)/gi, // https://user:password@host
  // NAME=value where the name ends in a secret word (DB_PASSWORD, apiKey, AWS_SECRET_ACCESS_KEY)
  /(\b[A-Za-z0-9_.-]*(?:secret|token|passwd|password|api_?key|access_?key|private_?key|credentials?)(?:_?key)?["']?\s*[:=]\s*["']?)(?=[^\s"']*[A-Za-z])[^\s"',;]{8,}/gi,
];

/** Environment variable names that hold secrets: their values are redacted wherever they appear. */
const SECRET_NAME =
  /secret|token|passwd|password|api_?key|access_?key|private_?key|credential|auth/i;

/** The values of the secret-named environment variables, longest first (8+ characters). */
function secretValues(env: Record<string, string | undefined>): string[] {
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && value && value.length >= 8)
    .map(([, value]) => value as string);
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/**
 * Replace anything that looks like a secret with `[REDACTED]`, before text is written to the
 * results folder: check output, transcripts, diffs, error messages. Two nets: the values of this
 * process's secret-named environment variables (agents and checks inherit them, so a test that
 * prints its environment would leak them), and the known secret formats above. It errs towards
 * redacting: a lost token in a log is cheap, a leaked one is not.
 */
export function redactSecrets(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!text) return text;
  let out = text;
  for (const value of secretValues(env)) out = out.split(value).join(REDACTED);
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, (match, kept?: unknown) =>
      typeof kept === 'string' && match.startsWith(kept) ? `${kept}${REDACTED}` : REDACTED,
    );
  }
  return out;
}
