let launchClaudeConfigDir: string | undefined;

export function stripAnthropicEnvPreservingImportDirectory(
  strip: (env: NodeJS.ProcessEnv) => string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  launchClaudeConfigDir = env.CLAUDE_CONFIG_DIR;
  return strip(env);
}

export function localImportClaudeConfigDirectory(): string | undefined {
  return launchClaudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR;
}
