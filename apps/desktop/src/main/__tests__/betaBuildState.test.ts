import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { noteBetaBuild, sameBetaBuild } from '../betaBuildState';

it('remembers a numeric beta build across opt-out and relaunch only until the binary changes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beta-build-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  expect(sameBetaBuild(root, '0.1.188')).toBe(false);
  expect(fs.readdirSync(root)).toHaveLength(0);
  noteBetaBuild(root, '0.1.188');
  noteBetaBuild(root, '0.1.188');
  expect(sameBetaBuild(root, '0.1.188')).toBe(true);
  expect(sameBetaBuild(root, '0.1.184')).toBe(false);
  noteBetaBuild(root, '0.1.190');
  expect(sameBetaBuild(root, '0.1.188')).toBe(false);
  expect(sameBetaBuild(root, '0.1.190')).toBe(true);
  expect(fs.readdirSync(root)).toHaveLength(1);
});
