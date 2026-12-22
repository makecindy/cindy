export function serializeEnvBlock(env: Record<string, string>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (/[\r\n]/.test(v)) {
      throw new Error(`env var ${k} contains a newline; cannot ferry via stdin`);
    }
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) {
      throw new Error(`env var name ${k} is not POSIX-valid`);
    }
    lines.push(`${k}=${v}`);
  }
  return lines.join('\n');
}
