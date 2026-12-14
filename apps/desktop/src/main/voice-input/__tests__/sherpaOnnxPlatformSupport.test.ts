import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tempDir = '';

vi.mock('electron', () => ({
  app: { getPath: () => tempDir, once: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(plain, 'utf-8'),
    decryptString: (cipher: Buffer) => cipher.toString('utf-8'),
  },
  utilityProcess: { fork: vi.fn() },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(tempDir, 'owners', 'owner-1', ...parts),
  activeOwnerScopeKey: () => 'owner-1:1',
  getActiveAppSession: () => ({ dataOwnerId: 'owner-1' }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpoint: () => 'https://cdn.example.com',
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => {},
  isTrustedAppRendererWindow: () => true,
}));
vi.mock('../../utils/ipcValidate.js', () => ({
  throwIpcError: (code: string, message: string) => {
    throw new Error(`[${code}] ${message}`);
  },
}));

const { getLocalAsrService, isLocalAsrPlatformSupported } = await import('../local-asr/index.js');
const { getSpeakerFilterService, isSpeakerFilterPlatformSupported } = await import('../speaker/index.js');

const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;
const EXPECTED_WIN_ARM64_BINARIES = [
  'onnxruntime.dll',
  'onnxruntime_providers_shared.dll',
  'sherpa-onnx-c-api.dll',
  'sherpa-onnx-cxx-api.dll',
  'sherpa-onnx.node',
];

const desktopRequire = createRequire(path.resolve(__dirname, '../../../../package.json'));
const isWin32Arm64Host = process.platform === 'win32' && process.arch === 'arm64';

function readPeMachine(filePath: string): number {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    expect(bytesRead).toBeGreaterThanOrEqual(0x40);
    expect(header.toString('ascii', 0, 2)).toBe('MZ');
    const peOffset = header.readUInt32LE(0x3c);
    expect(peOffset + 6).toBeLessThanOrEqual(bytesRead);
    expect(header.toString('ascii', peOffset, peOffset + 4)).toBe('PE\0\0');
    return header.readUInt16LE(peOffset + 4);
  } finally {
    fs.closeSync(fd);
  }
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-sherpa-platform-'));
});

afterEach(() => {
  getLocalAsrService().shutdown();
  getSpeakerFilterService().shutdown();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('sherpa-onnx platform support', () => {
  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['win32', 'x64'],
    ['win32', 'arm64'],
    ['linux', 'x64'],
    ['linux', 'arm64'],
  ])('enables local ASR and speaker filter on %s-%s', (platform, arch) => {
    expect(isLocalAsrPlatformSupported(platform, arch)).toBe(true);
    expect(isSpeakerFilterPlatformSupported(platform, arch)).toBe(true);
  });

  it.each([
    ['win32', 'ia32'],
    ['linux', 'ia32'],
    ['freebsd', 'x64'],
  ])('disables local ASR and speaker filter on unsupported %s-%s', (platform, arch) => {
    expect(isLocalAsrPlatformSupported(platform, arch)).toBe(false);
    expect(isSpeakerFilterPlatformSupported(platform, arch)).toBe(false);
  });

  it('exposes matching support status on LocalAsrService and SpeakerFilterService', () => {
    const expected = isLocalAsrPlatformSupported(process.platform, process.arch);
    expect(getLocalAsrService().supported).toBe(expected);
    expect(getLocalAsrService().getStatus().supported).toBe(expected);
    expect(getSpeakerFilterService().supported).toBe(expected);
    expect(getSpeakerFilterService().getStatus().supported).toBe(expected);
  });
});

describe('sherpa-onnx native runtime package', () => {
  it('declares sherpa-onnx-win-arm64 in apps/desktop optionalDependencies matching sherpa-onnx-node version', () => {
    const desktopPkg = desktopRequire('./package.json') as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const nodePkg = desktopRequire('sherpa-onnx-node/package.json') as { version: string };

    expect(desktopPkg.dependencies?.['sherpa-onnx-node']).toBe(nodePkg.version);
    expect(desktopPkg.optionalDependencies?.['sherpa-onnx-win-arm64']).toBe(nodePkg.version);
  });

  it.runIf(isWin32Arm64Host)(
    'resolves sherpa-onnx-win-arm64 from apps/desktop with matching version and ARM64 PE binaries',
    () => {
      const nodePkg = desktopRequire('sherpa-onnx-node/package.json') as { version: string };
      const arm64PkgPath = desktopRequire.resolve('sherpa-onnx-win-arm64/package.json');
      const arm64Pkg = desktopRequire('sherpa-onnx-win-arm64/package.json') as {
        version: string;
        os?: string[];
        cpu?: string[];
      };

      expect(arm64Pkg.version).toBe(nodePkg.version);
      expect(arm64Pkg.os).toEqual(['win32']);
      expect(arm64Pkg.cpu).toEqual(['arm64']);

      const pkgDir = path.dirname(arm64PkgPath);
      const binaries = fs
        .readdirSync(pkgDir)
        .filter((name) => /\.(node|dll|exe)$/i.test(name))
        .sort();
      expect(binaries).toEqual(EXPECTED_WIN_ARM64_BINARIES);
      for (const binary of binaries) {
        expect(readPeMachine(path.join(pkgDir, binary))).toBe(IMAGE_FILE_MACHINE_ARM64);
      }
    },
  );

  it.runIf(isLocalAsrPlatformSupported(process.platform, process.arch))(
    'loads sherpa-onnx-node native addon on the current supported host',
    () => {
      const nodePkg = desktopRequire('sherpa-onnx-node/package.json') as { version: string };
      const sherpa = desktopRequire('sherpa-onnx-node') as {
        version: string;
        OfflineRecognizer: unknown;
        Vad: unknown;
        SpeakerEmbeddingExtractor: unknown;
        CircularBuffer: new (capacity: number) => {
          push(samples: Float32Array): void;
          size(): number;
          reset(): void;
        };
      };

      expect(sherpa.version).toBe(nodePkg.version);
      expect(typeof sherpa.OfflineRecognizer).toBe('function');
      expect(typeof sherpa.Vad).toBe('function');
      expect(typeof sherpa.SpeakerEmbeddingExtractor).toBe('function');

      const buffer = new sherpa.CircularBuffer(64);
      buffer.push(Float32Array.of(0.25, -0.25));
      expect(buffer.size()).toBe(2);
      buffer.reset();
      expect(buffer.size()).toBe(0);
    },
  );
});
