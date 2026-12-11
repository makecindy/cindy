export const HOST_DELEGATION_ENV = 'CINDY_HOST_API';

export type DesktopRuntimeKind = 'client' | 'embedded';

export function desktopRuntimeKind(env: NodeJS.ProcessEnv): DesktopRuntimeKind {
  return env[HOST_DELEGATION_ENV]?.trim() ? 'client' : 'embedded';
}
