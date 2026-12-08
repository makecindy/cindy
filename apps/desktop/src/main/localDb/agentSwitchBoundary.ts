export const POSITION_HINT_SWITCH_REASON = 'start-failed';

export const NOT_POSITION_HINT_SQL =
  `COALESCE(json_extract(CASE WHEN json_valid(content) THEN content END, '$.switchReason'), '') != '${POSITION_HINT_SWITCH_REASON}'`;

export function isPositionHintContent(content: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return (parsed as { switchReason?: unknown }).switchReason === POSITION_HINT_SWITCH_REASON;
}
