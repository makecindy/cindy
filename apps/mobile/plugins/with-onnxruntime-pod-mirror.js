const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod, withPodfile } = require('@expo/config-plugins');

// 上游 download.onnxruntime.ai 自定义域名证书失效且历史归档均返回 404，
// CocoaPods trunk 又已转为只读。通过仓内固定版本的 .podspec.json 将
// onnxruntime-c / onnxruntime-objc 指向官方双区 OSS 镜像并强制校验 sha256，
// 同时兼容 scripts/personal-build/mobile.mjs 的 vendor-pods 纯离线回退。
const ONNX_VERSION = '1.30.0';
const DEFAULT_GLOBAL_MIRROR_BASE =
  'https://hotfix.cindy.app/cindy/onnxruntime-ios-pods/1.30.0';
const DEFAULT_CN_MIRROR_BASE =
  'https://hotfix.cindy.com.cn/cindy/onnxruntime-ios-pods/1.30.0';
const TRACKED_PODSPEC_REL_DIR = '../modules/cindy-speaker-onnx/ios/podspecs';
const GENERATED_PODSPEC_DIR = 'onnxruntime-podspecs';
const MARKER = 'cindy-onnxruntime-pod-mirror-v1';

const PINNED_PODS = Object.freeze([
  Object.freeze({
    name: 'onnxruntime-c',
    archive: `pod-archive-onnxruntime-c-${ONNX_VERSION}.zip`,
    sha256: '821df9f235cc13a3019672f1b74876188c7f222b60bef157484dfcf76f610969',
  }),
  Object.freeze({
    name: 'onnxruntime-objc',
    archive: `pod-archive-onnxruntime-objc-${ONNX_VERSION}.zip`,
    sha256: '3537165bf165cdbcc0c6744aa705b8f502098170d582de4e4b33399cab368426',
  }),
]);

function normalizeHttpsBaseUrl(raw, label) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid HTTPS URL: ${raw}`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error(`${label} must be a credential-free HTTPS URL: ${raw}`);
  }
  return trimmed;
}

function resolveMirrorBase(env = process.env) {
  const override = env.CINDY_ONNX_POD_MIRROR_BASE?.trim();
  if (override) {
    return normalizeHttpsBaseUrl(override, 'CINDY_ONNX_POD_MIRROR_BASE');
  }
  if (env.EXPO_PUBLIC_CINDY_AUTH_REGION?.trim() === 'cn') {
    return DEFAULT_CN_MIRROR_BASE;
  }
  return DEFAULT_GLOBAL_MIRROR_BASE;
}

function hasLocalVendorPods(projectRoot) {
  return PINNED_PODS.every((pod) =>
    fs.existsSync(
      path.join(projectRoot, 'vendor-pods', pod.name, `${pod.name}.podspec`),
    ),
  );
}

function trackedPodspecPath(projectRoot, podName) {
  return path.join(
    projectRoot,
    'modules',
    'cindy-speaker-onnx',
    'ios',
    'podspecs',
    `${podName}.podspec.json`,
  );
}

function loadPinnedPodspec(projectRoot, pod) {
  const filePath = trackedPodspecPath(projectRoot, pod.name);
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `with-onnxruntime-pod-mirror: missing pinned podspec ${filePath}`,
    );
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (parsed.name !== pod.name) {
    throw new Error(
      `with-onnxruntime-pod-mirror: podspec name mismatch in ${filePath} (expected ${pod.name}, got ${parsed.name})`,
    );
  }
  if (parsed.version !== ONNX_VERSION) {
    throw new Error(
      `with-onnxruntime-pod-mirror: podspec version mismatch in ${filePath} (expected ${ONNX_VERSION}, got ${parsed.version})`,
    );
  }
  if (parsed.source?.sha256 !== pod.sha256) {
    throw new Error(
      `with-onnxruntime-pod-mirror: podspec sha256 mismatch in ${filePath}`,
    );
  }
  return parsed;
}

function prepareMirroredPodspecs(projectRoot, platformProjectRoot, env = process.env) {
  if (hasLocalVendorPods(projectRoot)) {
    return { mode: 'vendor-pods' };
  }
  const mirrorBase = resolveMirrorBase(env);
  const loaded = PINNED_PODS.map((pod) => ({
    pod,
    spec: loadPinnedPodspec(projectRoot, pod),
  }));
  if (mirrorBase === DEFAULT_GLOBAL_MIRROR_BASE) {
    return { mode: 'tracked', mirrorBase };
  }
  const outDir = path.join(platformProjectRoot, GENERATED_PODSPEC_DIR);
  fs.mkdirSync(outDir, { recursive: true });
  for (const { pod, spec } of loaded) {
    const rewritten = {
      ...spec,
      source: {
        http: `${mirrorBase}/${pod.archive}`,
        sha256: pod.sha256,
      },
    };
    fs.writeFileSync(
      path.join(outDir, `${pod.name}.podspec.json`),
      `${JSON.stringify(rewritten, null, 2)}\n`,
      'utf8',
    );
  }
  return { mode: 'generated', mirrorBase, outDir };
}

function buildPodLines(mode) {
  if (mode === 'vendor-pods') {
    return PINNED_PODS.map(
      (pod) => `pod '${pod.name}', :path => '../vendor-pods/${pod.name}'`,
    );
  }
  const relDir =
    mode === 'generated' ? `./${GENERATED_PODSPEC_DIR}` : TRACKED_PODSPEC_REL_DIR;
  return PINNED_PODS.map(
    (pod) =>
      `pod '${pod.name}', :podspec => '${relDir}/${pod.name}.podspec.json'`,
  );
}

function patchPodfile(source, mode) {
  if (
    source.includes(`# ${MARKER}`) ||
    (source.includes('../vendor-pods/onnxruntime-c') &&
      source.includes('../vendor-pods/onnxruntime-objc'))
  ) {
    return source;
  }
  if (!source.includes('use_expo_modules!')) {
    throw new Error(
      'with-onnxruntime-pod-mirror: Podfile missing use_expo_modules! hook',
    );
  }
  const lines = buildPodLines(mode);
  const block = [`# ${MARKER}`, ...lines].map((line) => `  ${line}`).join('\n');
  return source.replace(/use_expo_modules!/, `use_expo_modules!\n${block}`);
}

function withOnnxruntimePodMirror(config) {
  config = withDangerousMod(config, [
    'ios',
    async (mod) => {
      prepareMirroredPodspecs(
        mod.modRequest.projectRoot,
        mod.modRequest.platformProjectRoot,
        process.env,
      );
      return mod;
    },
  ]);

  config = withPodfile(config, (podfileConfig) => {
    const mode = hasLocalVendorPods(podfileConfig.modRequest.projectRoot)
      ? 'vendor-pods'
      : resolveMirrorBase(process.env) === DEFAULT_GLOBAL_MIRROR_BASE
        ? 'tracked'
        : 'generated';
    podfileConfig.modResults.contents = patchPodfile(
      podfileConfig.modResults.contents,
      mode,
    );
    return podfileConfig;
  });

  return config;
}

module.exports = withOnnxruntimePodMirror;
module.exports.__testing = {
  ONNX_VERSION,
  DEFAULT_GLOBAL_MIRROR_BASE,
  DEFAULT_CN_MIRROR_BASE,
  PINNED_PODS,
  MARKER,
  normalizeHttpsBaseUrl,
  resolveMirrorBase,
  hasLocalVendorPods,
  trackedPodspecPath,
  loadPinnedPodspec,
  prepareMirroredPodspecs,
  buildPodLines,
  patchPodfile,
};
