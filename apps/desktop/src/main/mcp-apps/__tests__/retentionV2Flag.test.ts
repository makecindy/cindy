import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

const flagModule = new URL('../retentionV2Flag.ts', import.meta.url).href;

it.each([
  { value: undefined, expected: true },
  { value: '1', expected: true },
  { value: '0', expected: false },
  { value: 'false', expected: false },
  { value: 'off', expected: false },
  { value: 'true', expected: false },
  { value: '', expected: false },
])('keeps the startup value for $value until a new process', ({ value, expected }) => {
  const env = { ...process.env };
  if (value === undefined) delete env.CINDY_ENABLE_MCP_APP_RETENTION_V2;
  else env.CINDY_ENABLE_MCP_APP_RETENTION_V2 = value;
  const output = execFileSync(process.execPath, ['--input-type=module', '--eval', `
    const flag = await import(${JSON.stringify(flagModule)});
    const startup = flag.mcpAppRetentionV2Enabled;
    process.env.CINDY_ENABLE_MCP_APP_RETENTION_V2 = startup ? '0' : '1';
    const later = (await import(${JSON.stringify(flagModule)})).mcpAppRetentionV2Enabled;
    process.stdout.write(JSON.stringify([startup, later]));
  `], { encoding: 'utf8', env });
  expect(JSON.parse(output)).toEqual([expected, expected]);
});
