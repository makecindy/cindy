/**
 * Plugin quota window classification shared by the menu bar collector and the
 * provider-share quota reader, so both read the same weekly/session semantics.
 */

const WEEK_MINUTES = 7 * 24 * 60;
const SESSION_MAX_MINUTES = 6 * 60;

export function pluginWindowKind(label: string, windowMinutes?: number): 'session' | 'week' | 'scoped' {
  if (typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) && windowMinutes > 0) {
    if (windowMinutes >= WEEK_MINUTES) return 'week';
    if (windowMinutes <= SESSION_MAX_MINUTES) return 'session';
    return 'scoped';
  }
  if (/\b(?:week|weekly|7\s*d)\b/i.test(label)) return 'week';
  if (/\b(?:5\s*h|session)\b/i.test(label)) return 'session';
  return 'scoped';
}