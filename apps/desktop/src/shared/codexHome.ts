import path from 'node:path';

export function codexHomeDir(env: NodeJS.ProcessEnv, home: string): string {
  const configured = env.CODEX_HOME;
  if (configured && path.isAbsolute(configured)) return configured;
  return path.join(home, '.codex');
}
