import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  ONNX_VERSION,
  DEFAULT_GLOBAL_MIRROR_BASE,
  DEFAULT_CN_MIRROR_BASE,
  PINNED_PODS,
  MARKER_START,
  MARKER_END,
  resolveMirrorBase,
  hasLocalVendorPods,
  trackedPodspecPath,
  loadPinnedPodspec,
  prepareMirroredPodspecs,
  patchPodfile,
} = require('../../plugins/with-onnxruntime-pod-mirror.js').__testing as {
  ONNX_VERSION: string;
  DEFAULT_GLOBAL_MIRROR_BASE: string;
  DEFAULT_CN_MIRROR_BASE: string;
  PINNED_PODS: ReadonlyArray<{
    name: string;
    archive: string;
    sha256: string;
  }>;
  MARKER_START: string;
  MARKER_END: string;
  resolveMirrorBase: (env?: Record<string, string | undefined>) => string;
  hasLocalVendorPods: (projectRoot: string) => boolean;
  trackedPodspecPath: (projectRoot: string, podName: string) => string;
  loadPinnedPodspec: (
    projectRoot: string,
    pod: { name: string; archive: string; sha256: string },
  ) => {
    name: string;
    version: string;
    source: { http: string; sha256: string };
  };
  prepareMirroredPodspecs: (
    projectRoot: string,
    platformProjectRoot: string,
    env?: Record<string, string | undefined>,
  ) => { mode: 'vendor-pods' | 'tracked' | 'generated'; mirrorBase?: string; outDir?: string };
  patchPodfile: (source: string, mode: 'vendor-pods' | 'tracked' | 'generated') => string;
};

const MOBILE_ROOT = path.resolve(__dirname, '..', '..');
const SAMPLE_PODFILE = [
  "target 'Cindy' do",
  '  use_expo_modules!',
  '  use_react_native!()',
  'end',
  '',
].join('\n');

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('with-onnxruntime-pod-mirror config plugin', () => {
  it('registers the plugin in app.json and keeps pinned podspecs aligned with CindySpeakerOnnx.podspec', () => {
    const appJson = JSON.parse(
      fs.readFileSync(path.join(MOBILE_ROOT, 'app.json'), 'utf8'),
    );
    expect(appJson.expo.plugins).toContain('./plugins/with-onnxruntime-pod-mirror');

    const speakerPodspec = fs.readFileSync(
      path.join(
        MOBILE_ROOT,
        'modules',
        'cindy-speaker-onnx',
        'ios',
        'CindySpeakerOnnx.podspec',
      ),
      'utf8',
    );
    expect(speakerPodspec).toContain(
      `s.dependency 'onnxruntime-objc', '${ONNX_VERSION}'`,
    );

    for (const pod of PINNED_PODS) {
      const spec = loadPinnedPodspec(MOBILE_ROOT, pod);
      expect(spec.name).toBe(pod.name);
      expect(spec.version).toBe(ONNX_VERSION);
      expect(spec.source.http).toBe(`${DEFAULT_GLOBAL_MIRROR_BASE}/${pod.archive}`);
      expect(spec.source.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(spec.source.sha256).toBe(pod.sha256);
    }
  });

  it('selects global mirror by default, CN mirror for cn region, and validates explicit overrides', () => {
    expect(resolveMirrorBase({})).toBe(DEFAULT_GLOBAL_MIRROR_BASE);
    expect(resolveMirrorBase({ EXPO_PUBLIC_CINDY_AUTH_REGION: 'global' })).toBe(
      DEFAULT_GLOBAL_MIRROR_BASE,
    );
    expect(resolveMirrorBase({ EXPO_PUBLIC_CINDY_AUTH_REGION: 'cn' })).toBe(
      DEFAULT_CN_MIRROR_BASE,
    );
    expect(
      resolveMirrorBase({
        EXPO_PUBLIC_CINDY_AUTH_REGION: 'cn',
        CINDY_ONNX_POD_MIRROR_BASE: 'https://mirror.example.com/onnx///',
      }),
    ).toBe('https://mirror.example.com/onnx');

    expect(() =>
      resolveMirrorBase({
        CINDY_ONNX_POD_MIRROR_BASE: 'http://insecure.example.com/onnx',
      }),
    ).toThrow(/credential-free HTTPS URL/);
    expect(() =>
      resolveMirrorBase({
        CINDY_ONNX_POD_MIRROR_BASE: 'https://user:pass@mirror.example.com/onnx',
      }),
    ).toThrow(/credential-free HTTPS URL/);
  });

  it('uses tracked podspecs without generating extra files for the default global mirror', () => {
    const iosDir = makeTempDir('cindy-onnx-ios-global-');
    const result = prepareMirroredPodspecs(MOBILE_ROOT, iosDir, {});
    expect(result).toEqual({
      mode: 'tracked',
      mirrorBase: DEFAULT_GLOBAL_MIRROR_BASE,
    });
    expect(fs.existsSync(path.join(iosDir, 'onnxruntime-podspecs'))).toBe(false);

    const patched = patchPodfile(SAMPLE_PODFILE, 'tracked');
    expect(patched).toContain(MARKER_START);
    expect(patched).toContain(MARKER_END);
    expect(patched).toContain(
      "pod 'onnxruntime-c', :podspec => '../modules/cindy-speaker-onnx/ios/podspecs/onnxruntime-c.podspec.json'",
    );
    expect(patched).toContain(
      "pod 'onnxruntime-objc', :podspec => '../modules/cindy-speaker-onnx/ios/podspecs/onnxruntime-objc.podspec.json'",
    );
    expect(patchPodfile(patched, 'tracked')).toBe(patched);
  });

  it('generates region-mirrored podspecs under ios/ while keeping pinned sha256 intact', () => {
    const iosDir = makeTempDir('cindy-onnx-ios-cn-');
    const result = prepareMirroredPodspecs(MOBILE_ROOT, iosDir, {
      EXPO_PUBLIC_CINDY_AUTH_REGION: 'cn',
    });
    expect(result.mode).toBe('generated');
    expect(result.mirrorBase).toBe(DEFAULT_CN_MIRROR_BASE);

    for (const pod of PINNED_PODS) {
      const generatedPath = path.join(
        iosDir,
        'onnxruntime-podspecs',
        `${pod.name}.podspec.json`,
      );
      const generated = JSON.parse(fs.readFileSync(generatedPath, 'utf8'));
      expect(generated.source).toEqual({
        http: `${DEFAULT_CN_MIRROR_BASE}/${pod.archive}`,
        sha256: pod.sha256,
      });
    }

    const patched = patchPodfile(SAMPLE_PODFILE, 'generated');
    expect(patched).toContain(
      "pod 'onnxruntime-c', :podspec => './onnxruntime-podspecs/onnxruntime-c.podspec.json'",
    );
    expect(patched).toContain(
      "pod 'onnxruntime-objc', :podspec => './onnxruntime-podspecs/onnxruntime-objc.podspec.json'",
    );
  });

  it('replaces managed Podfile block and cleans stale generated podspecs across incremental mode switches', () => {
    // 1) vendor-pods -> tracked (e.g. local vendor-pods removed before non-clean prebuild)
    const fromVendor = patchPodfile(SAMPLE_PODFILE, 'vendor-pods');
    expect(fromVendor).toContain("pod 'onnxruntime-c', :path => '../vendor-pods/onnxruntime-c'");

    const toTracked = patchPodfile(fromVendor, 'tracked');
    expect(toTracked).not.toContain('../vendor-pods/onnxruntime-c');
    expect(toTracked).not.toContain('../vendor-pods/onnxruntime-objc');
    expect(toTracked).toContain(
      "pod 'onnxruntime-c', :podspec => '../modules/cindy-speaker-onnx/ios/podspecs/onnxruntime-c.podspec.json'",
    );
    expect(toTracked.match(/pod 'onnxruntime-c'/g)).toHaveLength(1);
    expect(toTracked.match(/pod 'onnxruntime-objc'/g)).toHaveLength(1);

    // 2) tracked (Global) -> generated (CN) -> tracked (Global)
    const iosDir = makeTempDir('cindy-onnx-ios-switch-');
    expect(
      prepareMirroredPodspecs(MOBILE_ROOT, iosDir, { EXPO_PUBLIC_CINDY_AUTH_REGION: 'cn' }).mode,
    ).toBe('generated');
    expect(fs.existsSync(path.join(iosDir, 'onnxruntime-podspecs'))).toBe(true);

    const toGenerated = patchPodfile(toTracked, 'generated');
    expect(toGenerated).toContain(
      "pod 'onnxruntime-c', :podspec => './onnxruntime-podspecs/onnxruntime-c.podspec.json'",
    );
    expect(toGenerated).not.toContain('../modules/cindy-speaker-onnx/ios/podspecs');

    expect(prepareMirroredPodspecs(MOBILE_ROOT, iosDir, {}).mode).toBe('tracked');
    expect(fs.existsSync(path.join(iosDir, 'onnxruntime-podspecs'))).toBe(false);

    const backToTracked = patchPodfile(toGenerated, 'tracked');
    expect(backToTracked).toBe(toTracked);

    // 3) Legacy personal-build appended fallback block is replaced instead of duplicated
    const withLegacyPersonalFallback =
      SAMPLE_PODFILE +
      "\n# Local fallback for the pinned onnxruntime archive when its upstream URL is unavailable.\n" +
      "pod 'onnxruntime-c', :path => '../vendor-pods/onnxruntime-c'\n" +
      "pod 'onnxruntime-objc', :path => '../vendor-pods/onnxruntime-objc'\n";
    const migrated = patchPodfile(withLegacyPersonalFallback, 'tracked');
    expect(migrated).not.toContain('../vendor-pods/onnxruntime-c');
    expect(migrated).toContain(
      "pod 'onnxruntime-c', :podspec => '../modules/cindy-speaker-onnx/ios/podspecs/onnxruntime-c.podspec.json'",
    );
    expect(migrated.match(/pod 'onnxruntime-c'/g)).toHaveLength(1);
    expect(migrated.match(/pod 'onnxruntime-objc'/g)).toHaveLength(1);
  });

  it('prefers local vendor-pods when both podspecs are present', () => {
    const projectRoot = makeTempDir('cindy-onnx-vendor-');
    const iosDir = path.join(projectRoot, 'ios');
    fs.mkdirSync(iosDir, { recursive: true });
    for (const pod of PINNED_PODS) {
      const dir = path.join(projectRoot, 'vendor-pods', pod.name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${pod.name}.podspec`), 'Pod::Spec.new {}\n');
    }

    expect(hasLocalVendorPods(projectRoot)).toBe(true);
    expect(prepareMirroredPodspecs(projectRoot, iosDir, {})).toEqual({
      mode: 'vendor-pods',
    });

    const patched = patchPodfile(SAMPLE_PODFILE, 'vendor-pods');
    expect(patched).toContain("pod 'onnxruntime-c', :path => '../vendor-pods/onnxruntime-c'");
    expect(patched).toContain("pod 'onnxruntime-objc', :path => '../vendor-pods/onnxruntime-objc'");
  });

  it('fails closed when Podfile lacks use_expo_modules! or pinned podspec sha256 drifts', () => {
    expect(() => patchPodfile("target 'Cindy' do\nend\n", 'tracked')).toThrow(
      /missing use_expo_modules!/,
    );

    const fakeRoot = makeTempDir('cindy-onnx-drift-');
    const original = JSON.parse(
      fs.readFileSync(trackedPodspecPath(MOBILE_ROOT, 'onnxruntime-c'), 'utf8'),
    );
    original.source.sha256 = '0'.repeat(64);
    const fakePodspec = trackedPodspecPath(fakeRoot, 'onnxruntime-c');
    fs.mkdirSync(path.dirname(fakePodspec), { recursive: true });
    fs.writeFileSync(fakePodspec, JSON.stringify(original, null, 2));

    expect(() => loadPinnedPodspec(fakeRoot, PINNED_PODS[0])).toThrow(
      /sha256 mismatch/,
    );
  });
});
