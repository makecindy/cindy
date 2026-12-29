import os from 'node:os';
import { describe, expect, it } from 'vitest';

import { decodeOutputBuffer, runShellCommand } from '../shellCommandExecutor';

const CAP_BYTES = 64 * 1024;
const CAP_SUFFIX = `\n... (truncated, ${CAP_BYTES}B cap)`;

function buildUtf8CutBuffer(keepTrailingBytes: 1 | 2): { raw: Buffer; expectedPrefix: string } {
  const unit = '中文测试';
  const unitBytes = Buffer.from(unit, 'utf8');
  const fullRepeats = Math.floor((CAP_BYTES - keepTrailingBytes) / unitBytes.length);
  const padLen = CAP_BYTES - keepTrailingBytes - fullRepeats * unitBytes.length;
  const prefixText = `${'a'.repeat(padLen)}${unit.repeat(fullRepeats)}`;
  const cutChar = Buffer.from('汉', 'utf8');
  const raw = Buffer.concat([Buffer.from(prefixText, 'utf8'), cutChar.subarray(0, keepTrailingBytes)]);
  return { raw, expectedPrefix: prefixText };
}

function buildGbkCutBuffer(): { raw: Buffer; expectedPrefix: string } {
  const gbkZhong = Buffer.from([0xd6, 0xd0]);
  const gbkWen = Buffer.from([0xce, 0xc4]);
  const pair = Buffer.concat([gbkZhong, gbkWen]);
  const repeats = Math.floor((CAP_BYTES - 1) / pair.length);
  const padLen = CAP_BYTES - 1 - repeats * pair.length;
  const raw = Buffer.concat([
    Buffer.alloc(padLen, 0x61),
    ...Array.from({ length: repeats }, () => pair),
    Buffer.from([0xd6]),
  ]);
  const expectedPrefix = `${'a'.repeat(padLen)}${'中文'.repeat(repeats)}`;
  return { raw, expectedPrefix };
}

describe('decodeOutputBuffer', () => {
  it.each([1, 2] as const)(
    'decodes truncated win32 UTF-8 cut after %i byte(s) of a 3-byte char without falling back to GB18030',
    (keepBytes) => {
      const { raw, expectedPrefix } = buildUtf8CutBuffer(keepBytes);
      expect(raw.length).toBe(CAP_BYTES);

      const decoded = decodeOutputBuffer(raw, true, 'win32');
      expect(decoded).toBe(expectedPrefix);
      expect(decoded).not.toContain('\uFFFD');
    },
  );

  it('decodes truncated win32 4-byte UTF-8 emoji without falling back to GB18030', () => {
    const prefix = '你好世界';
    const emoji = Buffer.from('🚀', 'utf8');
    for (const keep of [1, 2, 3]) {
      const raw = Buffer.concat([Buffer.from(prefix, 'utf8'), emoji.subarray(0, keep)]);
      expect(decodeOutputBuffer(raw, true, 'win32')).toBe(prefix);
    }
  });

  it('still falls back to GB18030 for mid-buffer non-UTF-8 bytes and drops truncated trailing lead byte', () => {
    const { raw, expectedPrefix } = buildGbkCutBuffer();
    expect(raw.length).toBe(CAP_BYTES);

    const decoded = decodeOutputBuffer(raw, true, 'win32');
    expect(decoded).toBe(expectedPrefix);
    expect(decoded).not.toContain('\uFFFD');
  });

  it('keeps non-truncated GB18030 fallback when trailing byte is not from truncation', () => {
    const gbkText = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
    expect(decodeOutputBuffer(gbkText, false, 'win32')).toBe('中文');
  });

  it('omits trailing replacement char on non-win32 platforms when UTF-8 is truncated mid-character', () => {
    const { raw, expectedPrefix } = buildUtf8CutBuffer(2);
    expect(decodeOutputBuffer(raw, true, 'linux')).toBe(expectedPrefix);
    expect(decodeOutputBuffer(raw, true, 'darwin')).toBe(expectedPrefix);
  });

  it('preserves leading UTF-8 BOM on non-win32 platforms for both non-truncated and truncated output', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const full = Buffer.concat([bom, Buffer.from('hello 中文', 'utf8')]);
    expect(decodeOutputBuffer(full, false, 'linux')).toBe('\uFEFFhello 中文');
    expect(decodeOutputBuffer(full, false, 'darwin')).toBe('\uFEFFhello 中文');

    const cut = Buffer.concat([bom, Buffer.from('hello ', 'utf8'), Buffer.from('汉', 'utf8').subarray(0, 2)]);
    expect(decodeOutputBuffer(cut, true, 'linux')).toBe('\uFEFFhello ');
    expect(decodeOutputBuffer(cut, true, 'darwin')).toBe('\uFEFFhello ');
  });
});

describe('runShellCommand multibyte truncation', () => {
  it('preserves UTF-8 stdout and stderr when 64KB cap cuts a multibyte Hanzi mid-sequence', async () => {
    const script = [
      "const unit = '中文测试';",
      "const unitBytes = Buffer.from(unit, 'utf8');",
      'const cap = 65536;',
      'const repeats = Math.floor((cap - 1) / unitBytes.length);',
      'const pad = cap - 1 - repeats * unitBytes.length;',
      "const payload = Buffer.from('a'.repeat(pad) + unit.repeat(repeats) + '汉尾', 'utf8');",
      'process.stdout.write(payload);',
      'process.stderr.write(payload);',
    ].join(' ');
    const cmdLine = `"${process.execPath}" -e "${script}"`;
    const result = await runShellCommand({ cmdLine, cwd: os.tmpdir() });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.endsWith(CAP_SUFFIX)).toBe(true);
    expect(result.stderr.endsWith(CAP_SUFFIX)).toBe(true);

    const stdoutBody = result.stdout.slice(0, -CAP_SUFFIX.length);
    const stderrBody = result.stderr.slice(0, -CAP_SUFFIX.length);
    expect(stdoutBody).toContain('中文测试');
    expect(stderrBody).toContain('中文测试');
    expect(stdoutBody).not.toContain('\uFFFD');
    expect(stderrBody).not.toContain('\uFFFD');
  });

  it.skipIf(process.platform !== 'win32')(
    'drops trailing half-character cleanly when CP936/GBK stdout and stderr are truncated at 64KB on Windows',
    async () => {
      const script = [
        'const pair = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);',
        'const cap = 65536;',
        'const repeats = Math.floor((cap - 1) / pair.length);',
        'const pad = cap - 1 - repeats * pair.length;',
        'const payload = Buffer.concat([Buffer.alloc(pad, 0x61), ...Array.from({ length: repeats }, () => pair), pair]);',
        'process.stdout.write(payload);',
        'process.stderr.write(payload);',
      ].join(' ');
      const cmdLine = `"${process.execPath}" -e "${script}"`;
      const result = await runShellCommand({ cmdLine, cwd: os.tmpdir() });

      expect(result.exitCode).toBe(0);
      expect(result.stdout.endsWith(CAP_SUFFIX)).toBe(true);
      expect(result.stderr.endsWith(CAP_SUFFIX)).toBe(true);

      const stdoutBody = result.stdout.slice(0, -CAP_SUFFIX.length);
      const stderrBody = result.stderr.slice(0, -CAP_SUFFIX.length);
      expect(stdoutBody.endsWith('中文')).toBe(true);
      expect(stderrBody.endsWith('中文')).toBe(true);
      expect(stdoutBody).not.toContain('\uFFFD');
      expect(stderrBody).not.toContain('\uFFFD');
    },
  );
});
