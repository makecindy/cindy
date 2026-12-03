import { describe, expect, it } from 'vitest';

import {
  isAllowedOllamaDownloadUrl,
  parseGithubSha256Digest,
  pickOfficialDarwinAsset,
  pickOfficialSidecarAsset,
  supportsManagedOllamaInstall,
} from '../ollamaRelease.js';

const GOOD_SHA = `sha256:${'ab'.repeat(32)}`;
const GOOD_DARWIN_URL = 'https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-darwin.tgz';
const GOOD_WIN_AMD64_URL =
  'https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-windows-amd64.zip';
const GOOD_WIN_ARM64_URL =
  'https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-windows-arm64.zip';
const GOOD_LINUX_AMD64_URL =
  'https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64.tar.zst';
const GOOD_LINUX_ARM64_URL =
  'https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-arm64.tar.zst';

describe('ollamaRelease', () => {
  it('accepts official darwin, windows, and linux sidecar URLs', () => {
    expect(isAllowedOllamaDownloadUrl(GOOD_DARWIN_URL)).toBe(true);
    expect(isAllowedOllamaDownloadUrl(GOOD_WIN_AMD64_URL)).toBe(true);
    expect(isAllowedOllamaDownloadUrl(GOOD_WIN_ARM64_URL)).toBe(true);
    expect(isAllowedOllamaDownloadUrl(GOOD_LINUX_AMD64_URL)).toBe(true);
    expect(isAllowedOllamaDownloadUrl(GOOD_LINUX_ARM64_URL)).toBe(true);
    expect(isAllowedOllamaDownloadUrl('https://evil.example/ollama-darwin.tgz')).toBe(false);
    expect(
      isAllowedOllamaDownloadUrl(
        'https://github.com/ollama/ollama/releases/download/v0.32.14/OllamaSetup.exe',
      ),
    ).toBe(false);
    expect(
      isAllowedOllamaDownloadUrl(
        'https://github.com/ollama/ollama/releases/download/v0.32.14/ollama-windows-amd64-mlx.zip',
      ),
    ).toBe(false);
    expect(
      isAllowedOllamaDownloadUrl(
        'https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64-rocm.tar.zst',
      ),
    ).toBe(false);
  });

  it('picks the official darwin asset and checksum', () => {
    expect(
      pickOfficialDarwinAsset({
        tag_name: 'v0.32.14',
        assets: [
          {
            name: 'ollama-darwin.tgz',
            browser_download_url: GOOD_DARWIN_URL,
            digest: GOOD_SHA,
            size: 150_000_000,
          },
        ],
      }),
    ).toEqual({
      version: '0.32.14',
      url: GOOD_DARWIN_URL,
      sha256: 'ab'.repeat(32),
      sizeBytes: 150_000_000,
      assetName: 'ollama-darwin.tgz',
    });
  });

  it('picks the official windows zip for the host arch', () => {
    expect(
      pickOfficialSidecarAsset(
        {
          tag_name: 'v0.32.14',
          assets: [
            {
              name: 'ollama-windows-amd64.zip',
              browser_download_url: GOOD_WIN_AMD64_URL,
              digest: GOOD_SHA,
              size: 1_400_000_000,
            },
            {
              name: 'OllamaSetup.exe',
              browser_download_url:
                'https://github.com/ollama/ollama/releases/download/v0.32.14/OllamaSetup.exe',
              digest: GOOD_SHA,
              size: 1_500_000_000,
            },
          ],
        },
        'win32',
        'x64',
      ),
    ).toEqual({
      version: '0.32.14',
      url: GOOD_WIN_AMD64_URL,
      sha256: 'ab'.repeat(32),
      sizeBytes: 1_400_000_000,
      assetName: 'ollama-windows-amd64.zip',
    });
    expect(
      pickOfficialSidecarAsset(
        {
          tag_name: 'v0.32.14',
          assets: [
            {
              name: 'ollama-windows-arm64.zip',
              browser_download_url: GOOD_WIN_ARM64_URL,
              digest: GOOD_SHA,
              size: 200_000_000,
            },
          ],
        },
        'win32',
        'arm64',
      )?.assetName,
    ).toBe('ollama-windows-arm64.zip');
  });

  it('rejects a matching name with a bad host or digest', () => {
    expect(parseGithubSha256Digest('sha256:not-a-hash')).toBeNull();
    expect(
      pickOfficialDarwinAsset({
        tag_name: 'v0.32.14',
        assets: [
          {
            name: 'ollama-darwin.tgz',
            browser_download_url: 'https://evil.example/ollama-darwin.tgz',
            digest: GOOD_SHA,
            size: 1,
          },
        ],
      }),
    ).toBeNull();
  });

  // Regression (Linux parity): Ollama publishes official .tar.zst archives for
  // linux-amd64 and linux-arm64 with GitHub sha256 digests. Tier: unit (node).
  it.each([
    ['x64', 'ollama-linux-amd64.tar.zst', GOOD_LINUX_AMD64_URL, 1_650_000_000],
    ['arm64', 'ollama-linux-arm64.tar.zst', GOOD_LINUX_ARM64_URL, 1_710_000_000],
  ] as const)('picks the official linux %s .tar.zst asset and checksum', (arch, assetName, url, sizeBytes) => {
    expect(
      pickOfficialSidecarAsset(
        {
          tag_name: 'v0.40.19',
          assets: [
            { name: assetName, browser_download_url: url, digest: GOOD_SHA, size: sizeBytes },
            {
              name: 'ollama-linux-amd64-rocm.tar.zst',
              browser_download_url:
                'https://github.com/ollama/ollama/releases/download/v0.40.19/ollama-linux-amd64-rocm.tar.zst',
              digest: GOOD_SHA,
              size: 2_000_000_000,
            },
          ],
        },
        'linux',
        arch,
      ),
    ).toEqual({
      version: '0.40.19',
      url,
      sha256: 'ab'.repeat(32),
      sizeBytes,
      assetName,
    });
  });

  it('is offered on macOS, Windows, and 64-bit Linux, not 32-bit platforms', () => {
    expect(supportsManagedOllamaInstall('darwin')).toBe(true);
    expect(supportsManagedOllamaInstall('win32', 'x64')).toBe(true);
    expect(supportsManagedOllamaInstall('win32', 'arm64')).toBe(true);
    expect(supportsManagedOllamaInstall('win32', 'ia32')).toBe(false);
    expect(supportsManagedOllamaInstall('linux', 'x64')).toBe(true);
    expect(supportsManagedOllamaInstall('linux', 'arm64')).toBe(true);
    expect(supportsManagedOllamaInstall('linux', 'ia32')).toBe(false);
    expect(supportsManagedOllamaInstall('freebsd', 'x64')).toBe(false);
  });
});
