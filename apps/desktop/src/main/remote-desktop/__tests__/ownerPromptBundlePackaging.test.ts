import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OWNER_PROMPT_BUNDLE,
  OWNER_PROMPT_EXECUTABLE,
  stageMacOwnerPromptBundle,
} from '../../../../forge-owner-prompt';

const tempRoots: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('macOS owner prompt bundle packaging', () => {
  it('stages the built bundle directly under Contents of every packaged app', () => {
    const root = tempDir('owner-prompt-stage-');
    const sourceRoot = path.join(root, 'desktop');
    const source = path.join(
      sourceRoot,
      OWNER_PROMPT_BUNDLE,
      'Contents',
      'MacOS',
      OWNER_PROMPT_EXECUTABLE,
    );
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'helper-bytes');
    const buildPath = path.join(root, 'out');
    fs.mkdirSync(path.join(buildPath, 'Cindy.app', 'Contents'), { recursive: true });
    fs.mkdirSync(path.join(buildPath, 'CindyDev.app', 'Contents'), { recursive: true });
    fs.mkdirSync(path.join(buildPath, 'Cindy.app', 'Contents', OWNER_PROMPT_BUNDLE, 'stale'), {
      recursive: true,
    });

    const staged = stageMacOwnerPromptBundle({
      buildPath,
      sourceRoot,
      platform: 'darwin',
      hostPlatform: 'darwin',
    });

    expect(staged).toHaveLength(2);
    for (const app of ['Cindy.app', 'CindyDev.app']) {
      const executable = path.join(
        buildPath,
        app,
        'Contents',
        OWNER_PROMPT_BUNDLE,
        'Contents',
        'MacOS',
        OWNER_PROMPT_EXECUTABLE,
      );
      expect(fs.readFileSync(executable, 'utf8')).toBe('helper-bytes');
    }
    expect(
      fs.existsSync(path.join(buildPath, 'Cindy.app', 'Contents', OWNER_PROMPT_BUNDLE, 'stale')),
    ).toBe(false);
  });

  it('stages the bundle for MAS builds as well', () => {
    const root = tempDir('owner-prompt-mas-');
    const sourceRoot = path.join(root, 'desktop');
    const source = path.join(
      sourceRoot,
      OWNER_PROMPT_BUNDLE,
      'Contents',
      'MacOS',
      OWNER_PROMPT_EXECUTABLE,
    );
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, 'helper-bytes');
    const buildPath = path.join(root, 'out');
    fs.mkdirSync(path.join(buildPath, 'Cindy.app', 'Contents'), { recursive: true });

    const staged = stageMacOwnerPromptBundle({
      buildPath,
      sourceRoot,
      platform: 'mas',
      hostPlatform: 'darwin',
    });

    expect(staged).toHaveLength(1);
    expect(fs.existsSync(staged[0]!)).toBe(true);
  });

  it('fails the package when prePackage did not build the bundle', () => {
    const root = tempDir('owner-prompt-missing-');
    const buildPath = path.join(root, 'out');
    fs.mkdirSync(path.join(buildPath, 'Cindy.app', 'Contents'), { recursive: true });

    expect(() =>
      stageMacOwnerPromptBundle({
        buildPath,
        sourceRoot: path.join(root, 'desktop'),
        platform: 'darwin',
        hostPlatform: 'darwin',
      }),
    ).toThrow(/CindyOwnerPrompt\.app/);
  });

  it('stages nothing for other targets or a non-macOS host', () => {
    const root = tempDir('owner-prompt-skip-');
    const buildPath = path.join(root, 'out');
    fs.mkdirSync(path.join(buildPath, 'Cindy.app', 'Contents'), { recursive: true });

    expect(
      stageMacOwnerPromptBundle({
        buildPath,
        sourceRoot: path.join(root, 'desktop'),
        platform: 'win32',
        hostPlatform: 'darwin',
      }),
    ).toEqual([]);
    expect(
      stageMacOwnerPromptBundle({
        buildPath,
        sourceRoot: path.join(root, 'desktop'),
        platform: 'darwin',
        hostPlatform: 'linux',
      }),
    ).toEqual([]);
    expect(fs.existsSync(path.join(buildPath, 'Cindy.app', 'Contents', OWNER_PROMPT_BUNDLE))).toBe(
      false,
    );
  });
});
