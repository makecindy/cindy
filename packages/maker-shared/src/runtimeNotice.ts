export const CODEX_HELPER_UNAVAILABLE_NOTICE = 'codex-helper-unavailable';

export type RuntimeNotice = typeof CODEX_HELPER_UNAVAILABLE_NOTICE;

export function runtimeNoticeForEvent(event: {
  type?: unknown;
  source?: unknown;
  standaloneText?: unknown;
  data?: unknown;
}): RuntimeNotice | null {
  if (event.type !== 'text' || event.source !== 'codex' || event.standaloneText !== true) return null;
  const code = (event.data as { code?: unknown } | null | undefined)?.code;
  return code === 'CINDY_EXPECTED_HELPER_UNAVAILABLE' ? CODEX_HELPER_UNAVAILABLE_NOTICE : null;
}

export function isRuntimeNoticeMeta(meta: unknown): boolean {
  return (meta as { runtimeNotice?: unknown } | null | undefined)?.runtimeNotice === CODEX_HELPER_UNAVAILABLE_NOTICE;
}

export function notRuntimeNoticeSql(alias: string): string {
  return `(${alias}.role != 'assistant' OR ${alias}.agent_meta IS NULL OR CASE WHEN json_valid(${alias}.agent_meta) THEN json_extract(${alias}.agent_meta, '$.runtimeNotice') END IS NOT '${CODEX_HELPER_UNAVAILABLE_NOTICE}')`;
}
