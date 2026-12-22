export type SafeStorageIssueStage = 'io' | 'backend' | 'decrypt' | 'decrypt-mismatch';

export interface SafeStorageIssueExtra {
  stage?: SafeStorageIssueStage;
  probeOk?: boolean;
}

export function buildSafeStorageIssueMeta(
  key: string,
  err?: unknown,
  extra?: SafeStorageIssueExtra,
): { key: string; error?: string; stage?: SafeStorageIssueStage; probeOk?: boolean } {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return {
    key,
    ...(err instanceof Error ? { error: typeof code === 'string' ? code : err.name } : {}),
    ...(extra?.stage ? { stage: extra.stage } : {}),
    ...(typeof extra?.probeOk === 'boolean' ? { probeOk: extra.probeOk } : {}),
  };
}
