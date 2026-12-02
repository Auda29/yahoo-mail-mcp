class YahooMailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class ConfigError extends YahooMailError {}
export class PermissionError extends YahooMailError {}
export class MailConnectionError extends YahooMailError {}
export class MailNotFoundError extends YahooMailError {}
export class ValidationError extends YahooMailError {}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^\$\{\}()|[\]\\]/g, '\\$&');
}

export function sanitizeErrorMessage(err: unknown, secrets: string[] = []): string {
  const message = err instanceof Error
    ? err.message
    : typeof err === 'string' ? err : 'Unknown error';
  const patterns = new Set<string>();

  for (const secret of secrets) {
    if (!secret) continue;

    patterns.add(escapeRegex(secret));
    const compact = secret.replace(/[\s\p{White_Space}]/gu, '');
    if (compact) {
      // Yahoo shows app passwords in groups. The server may echo them with other spacing.
      patterns.add(Array.from(compact, escapeRegex).join('[\\s\\p{White_Space}]*'));
    }
  }

  return patterns.size
    ? message.replace(new RegExp([...patterns].sort((a, b) => b.length - a.length).join('|'), 'gu'), '[REDACTED]')
    : message;
}
