// @group ErrorHandling : Separate client-facing errors from internal failures
export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function safeReason(error, token) {
  let message = String(error?.message || 'Operation failed');
  if (token) message = message.replaceAll(token, '[redacted]');
  return message.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi, '[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:bearer|basic)\s+|(?:token|password|secret)\s*[=:]\s*)\S+/gi, '$1[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|npm_)[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 650);
}
