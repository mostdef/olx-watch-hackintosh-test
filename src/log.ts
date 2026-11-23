// Structured, timestamped logging to stdout (launchd redirects it to data/server.log).
export function log(level: 'info' | 'warn' | 'error' | 'fatal', msg: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields });
  (level === 'error' || level === 'fatal' ? console.error : console.log)(line);
}
