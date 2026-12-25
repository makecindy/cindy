const TEAMMATE_PROJECT_PATH = /[\\/]owners[\\/][^\\/]+[\\/]bots[\\/]([^\\/]+)[\\/]workspace[\\/]*$/;

export function teammateFolderOfProjectPath(projectPath: string | null | undefined): string | null {
  if (!projectPath) return null;
  return TEAMMATE_PROJECT_PATH.exec(projectPath)?.[1] ?? null;
}

export function isTeammateProjectPath(projectPath: string | null | undefined): boolean {
  return teammateFolderOfProjectPath(projectPath) !== null;
}

export function teammateFolderName(botId: string): string {
  return botId.trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '');
}
