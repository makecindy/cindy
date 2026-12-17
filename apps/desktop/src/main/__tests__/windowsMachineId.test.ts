import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { readWindowsMachineId, WindowsMachineIdUnavailable } from '../windowsMachineId.js';

it('keeps the legacy hash for the same value in the Windows registry', () => {
  const read = vi.fn(() => ' 12345678-90AB-CDEF-1234-567890ABCDEF\r\n');
  expect(readWindowsMachineId('registry-helper.exe', read))
    .toBe(createHash('sha256').update('12345678-90ab-cdef-1234-567890abcdef').digest('hex'));
  expect(read).toHaveBeenCalledExactlyOnceWith('registry-helper.exe');
});

it('returns an actionable error without including native output', () => {
  expect(() => readWindowsMachineId('registry-helper.exe', () => {
    throw new Error('private output');
  })).toThrow(WindowsMachineIdUnavailable);
  expect(() => readWindowsMachineId('registry-helper.exe', () => ''))
    .toThrow(WindowsMachineIdUnavailable);
});

it('preserves the legacy digest of a registry value with braces', () => {
  const value = '{12345678-90ab-cdef-1234-567890abcdef}';
  expect(readWindowsMachineId('registry-helper.exe', () => value))
    .toBe(createHash('sha256').update(value).digest('hex'));
});
