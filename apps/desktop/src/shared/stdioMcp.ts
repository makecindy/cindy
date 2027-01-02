export const STDIO_MCP_STARTUP_TIMEOUT_MS = 60_000;

export interface StdioMcpConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export function canonicalStdioEnvironment(env: Record<string, string>, platform: string = process.platform): Record<string, string> {
  if (platform !== 'win32') return { ...env };
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
}

export function isStdioMcpConfig(value: unknown): value is StdioMcpConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  const string = (v: unknown): v is string => typeof v === 'string' && !v.includes('\0');
  return Object.keys(c).every(key => ['command', 'args', 'env'].includes(key)) &&
    string(c.command) && c.command.trim().length > 0 &&
    Array.isArray(c.args) && c.args.every(string) &&
    !!c.env && typeof c.env === 'object' && !Array.isArray(c.env) &&
    Object.entries(c.env).every(([key, val]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && string(val));
}
