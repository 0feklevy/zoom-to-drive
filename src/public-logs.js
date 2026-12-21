/**
 * Public-repository logging guard.
 *
 * The repository is public so that GitHub Actions runs for free and is never
 * stopped by the account's spending budget. Public repositories expose their
 * run logs to anyone, so with PUBLIC_LOGS=true nothing that describes a
 * recording may reach stdout/stderr: no meeting topics, folder names, Drive
 * links or IDs, e-mail addresses or phone numbers.
 *
 * Import this module FIRST (ES imports are hoisted) so it wraps console
 * before any other module logs.
 *
 * - console.log / console.info / console.debug are dropped entirely: they
 *   carry the per-recording detail. That detail still reaches you privately
 *   through WhatsApp / e-mail.
 * - console.warn / console.error pass through redact(), so failures stay
 *   debuggable without leaking.
 * - publicLog() prints a line that is known to be safe (counts only).
 */

export const PUBLIC = process.env.PUBLIC_LOGS === 'true';

const PATTERNS = [
  [/https?:\/\/\S+/gi, '[link]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\+?\d[\d\s-]{7,}\d/g, '[number]'],
  [/\b[A-Za-z0-9_-]{20,}\b/g, '[id]'],
];

export function redact(value) {
  let text = typeof value === 'string' ? value : value instanceof Error ? (value.stack || value.message) : String(value);
  for (const [re, sub] of PATTERNS) text = text.replace(re, sub);
  // Anything outside printable ASCII (Hebrew topics and folder names) is
  // personal content, never part of an operational message.
  text = text.replace(/[^\x20-\x7E\n\t]+(?:[\s\-—:·]*[^\x20-\x7E\n\t]+)*/g, '[…]');
  return text;
}

const original = {
  log: console.log.bind(console),
  error: console.error.bind(console),
  warn: console.warn.bind(console),
};

export function publicLog(...args) {
  original.log(...args);
}

if (PUBLIC) {
  const silent = () => {};
  console.log = silent;
  console.info = silent;
  console.debug = silent;
  console.warn = (...args) => original.warn(...args.map(redact));
  console.error = (...args) => original.error(...args.map(redact));
  original.log('Public log mode: recording details are sent only to your private channels.');
}
