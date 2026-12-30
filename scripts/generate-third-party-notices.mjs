#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import parseSpdxExpression from "spdx-expression-parse";
import yaml from "js-yaml";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DESKTOP_DIR = path.join(REPO_ROOT, "apps", "desktop");
const REMOTE_DAEMON_DIR = path.join(REPO_ROOT, "apps", "remote-daemon");
const MOBILE_DIR = path.join(REPO_ROOT, "apps", "mobile");
const PACKAGES_DIR = path.join(REPO_ROOT, "packages");
const NOTICES_DIR = path.join(REPO_ROOT, "docs", "legal", "notices");
const SBOM_DIR = path.join(NOTICES_DIR, "sbom");
export const WINDOWS_CARGO_TARGETS = [
  "x86_64-pc-windows-msvc",
  "aarch64-pc-windows-msvc",
];
export const MACOS_CARGO_TARGETS = [
  "x86_64-apple-darwin",
  "aarch64-apple-darwin",
];
export const LINUX_CARGO_TARGETS = [
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
];
export const IOS_CARGO_TARGETS = ["aarch64-apple-ios"];
export const ANDROID_CARGO_TARGETS = [
  "aarch64-linux-android",
  "armv7-linux-androideabi",
  "i686-linux-android",
  "x86_64-linux-android",
];
export const WINDOWS_ANDROID_PLATFORM_TOOLS_TARGETS = [
  "win32-x64",
  "win32-arm64",
];
const DEFAULT_WINDOWS_ANDROID_PLATFORM_TOOLS_TARGET = "win32-x64";

const REMOTE_DAEMON_NATIVE_MEDIA_MANIFEST = path.join(
  REMOTE_DAEMON_DIR,
  "native-media",
  "Cargo.toml",
);
const REMOTE_DAEMON_NATIVE_WINDOWS_MANIFEST = path.join(
  REMOTE_DAEMON_DIR,
  "native-windows",
  "Cargo.toml",
);
const AGENT_NET_NODE_MANIFEST = path.join(
  PACKAGES_DIR,
  "agent-net-native",
  "node",
  "Cargo.toml",
);
const AGENT_NET_NATIVE_MANIFEST = path.join(
  PACKAGES_DIR,
  "agent-net-native",
  "Cargo.toml",
);
const WINDOWS_SNAPSHOT_MANIFEST = path.join(
  DESKTOP_DIR,
  "native",
  "region-screenshot",
  "windows-snapshot",
  "Cargo.toml",
);

export const ARTIFACT_CARGO_CONFIGS = {
  "desktop-win": {
    targets: WINDOWS_CARGO_TARGETS,
    manifests: [
      path.join(DESKTOP_DIR, "native", "windows-taskbar", "Cargo.toml"),
      path.join(
        DESKTOP_DIR,
        "native",
        "xbox-gamepad",
        "windows-gamepad-helper",
        "Cargo.toml",
      ),
      path.join(
        DESKTOP_DIR,
        "native",
        "worklouder",
        "windows-micro-helper",
        "Cargo.toml",
      ),
      path.join(
        DESKTOP_DIR,
        "native",
        "remote-desktop",
        "windows-input",
        "Cargo.toml",
      ),
      path.join(
        DESKTOP_DIR,
        "native",
        "remote-desktop",
        "windows-host",
        "Cargo.toml",
      ),
      path.join(DESKTOP_DIR, "cindy-updater", "src-tauri", "Cargo.toml"),
      path.join(
        DESKTOP_DIR,
        "native",
        "voice-input",
        "windows-function-key-listener",
        "Cargo.toml",
      ),
      WINDOWS_SNAPSHOT_MANIFEST,
      REMOTE_DAEMON_NATIVE_MEDIA_MANIFEST,
      REMOTE_DAEMON_NATIVE_WINDOWS_MANIFEST,
      AGENT_NET_NODE_MANIFEST,
    ],
  },
  "desktop-macos": {
    targets: MACOS_CARGO_TARGETS,
    manifests: [REMOTE_DAEMON_NATIVE_MEDIA_MANIFEST, AGENT_NET_NODE_MANIFEST],
  },
  "desktop-linux": {
    targets: LINUX_CARGO_TARGETS,
    manifests: [REMOTE_DAEMON_NATIVE_MEDIA_MANIFEST, AGENT_NET_NODE_MANIFEST],
  },
  "mobile-ios": {
    targets: IOS_CARGO_TARGETS,
    manifests: [AGENT_NET_NATIVE_MANIFEST],
  },
  "mobile-android": {
    targets: ANDROID_CARGO_TARGETS,
    manifests: [AGENT_NET_NATIVE_MANIFEST],
  },
};

export const CARGO_MANIFESTS = [
  ...new Set(
    Object.values(ARTIFACT_CARGO_CONFIGS).flatMap((config) => config.manifests),
  ),
];

const REQUIRED_SHIPPED_CARGO_MANIFESTS = {
  "desktop-win": [
    "apps/desktop/native/windows-taskbar/Cargo.toml",
    "apps/desktop/native/xbox-gamepad/windows-gamepad-helper/Cargo.toml",
    "apps/desktop/native/worklouder/windows-micro-helper/Cargo.toml",
    "apps/desktop/native/remote-desktop/windows-input/Cargo.toml",
    "apps/desktop/native/remote-desktop/windows-host/Cargo.toml",
    "apps/desktop/cindy-updater/src-tauri/Cargo.toml",
    "apps/desktop/native/voice-input/windows-function-key-listener/Cargo.toml",
    "apps/desktop/native/region-screenshot/windows-snapshot/Cargo.toml",
    "apps/remote-daemon/native-media/Cargo.toml",
    "apps/remote-daemon/native-windows/Cargo.toml",
    "packages/agent-net-native/node/Cargo.toml",
  ],
  "desktop-macos": [
    "apps/remote-daemon/native-media/Cargo.toml",
    "packages/agent-net-native/node/Cargo.toml",
  ],
  "desktop-linux": [
    "apps/remote-daemon/native-media/Cargo.toml",
    "packages/agent-net-native/node/Cargo.toml",
  ],
  "mobile-ios": ["packages/agent-net-native/Cargo.toml"],
  "mobile-android": ["packages/agent-net-native/Cargo.toml"],
};

function normalizeWorkspacePattern(pattern) {
  return String(pattern)
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

export function discoverWorkspaceDirs(repoRoot = REPO_ROOT) {
  const workspaceConfig = yaml.load(
    fs.readFileSync(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8"),
  );
  const patterns = workspaceConfig?.packages;
  if (!Array.isArray(patterns) || patterns.length === 0) {
    throw new Error("pnpm-workspace.yaml must declare a non-empty packages list");
  }
  const included = new Set();
  const excluded = new Set();
  for (const rawPattern of patterns) {
    const pattern = normalizeWorkspacePattern(rawPattern);
    if (!pattern) continue;
    if (/^![^!*?{}\[\]]+$/.test(pattern)) {
      excluded.add(pattern.slice(1));
      continue;
    }
    if (pattern.startsWith("!")) {
      throw new Error(`Unsupported workspace exclusion pattern: ${rawPattern}`);
    }
    if (pattern.endsWith("/*") && !pattern.slice(0, -2).includes("*")) {
      const base = pattern.slice(0, -2);
      const absBase = path.join(repoRoot, ...base.split("/"));
      if (!fs.existsSync(absBase)) continue;
      for (const entry of fs.readdirSync(absBase, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const rel = `${base}/${entry.name}`;
        if (fs.existsSync(path.join(repoRoot, ...rel.split("/"), "package.json"))) {
          included.add(rel);
        }
      }
      continue;
    }
    if (!/[*?{}\[\]]/.test(pattern)) {
      if (
        fs.existsSync(path.join(repoRoot, ...pattern.split("/"), "package.json"))
      ) {
        included.add(pattern);
      }
      continue;
    }
    throw new Error(`Unsupported workspace pattern: ${rawPattern}`);
  }
  return [...included]
    .filter((rel) => !excluded.has(rel))
    .sort()
    .map((rel) => path.join(repoRoot, ...rel.split("/")));
}

const PACKAGE_POLICIES = {
  khroma: { license: "MIT", url: "https://github.com/fabiospampinato/khroma" },
  buffers: {
    license: "MIT",
    url: "https://github.com/substack/node-buffers",
    verifiedVersion: "0.1.1",
  },
  chainsaw: {
    license: "MIT",
    url: "https://github.com/substack/node-chainsaw",
    verifiedVersion: "0.1.0",
  },
  traverse: {
    license: "MIT",
    url: "https://github.com/substack/js-traverse",
    verifiedVersion: "0.3.9",
  },
  jszip: { license: "MIT" },
  "node-forge": { license: "BSD-3-Clause" },
  "pause-stream": { license: "MIT" },
  "@anthropic-ai/claude-agent-sdk": {
    category: "proprietary",
    license: "LicenseRef-Anthropic-Commercial-Terms",
  },
  ...Object.fromEntries(
    [
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-arm64-musl",
      "linux-x64",
      "linux-x64-musl",
      "win32-arm64",
      "win32-x64",
    ].map((platform) => [
      `@anthropic-ai/claude-agent-sdk-${platform}`,
      {
        category: "proprietary",
        license: "LicenseRef-Anthropic-Commercial-Terms",
      },
    ]),
  ),
};

const FORBIDDEN_PACKAGE_POLICIES = {
  "@codesandbox/nodebox": {
    license: "LicenseRef-Sustainable-Use-1.0",
    reason: "仅允许内部业务使用或非商业用途,不允许 Cindy 商业版本对外分发。",
  },
};

const LICENSE_FILE_PATTERNS = /^(licen[cs]e|copying|unlicense)(\.|-|$)/i;
const NOTICE_FILE_PATTERNS = /^notice(\.|$)/i;

function normalizeNoticeText(text) {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

function normalizePathForCompare(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(candidate, root) {
  const normalizedCandidate = normalizePathForCompare(candidate);
  const normalizedRoot = normalizePathForCompare(root);
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`)
  );
}

function rootForPackage(root, pkgDir) {
  if (!root || isSameOrInside(pkgDir, root) || !fs.existsSync(root)) return root;
  const realRoot = fs.realpathSync.native(root);
  if (isSameOrInside(pkgDir, realRoot)) return realRoot;

  let dir = path.resolve(pkgDir);
  const normalizedRoot = normalizePathForCompare(realRoot);
  for (;;) {
    if (normalizePathForCompare(fs.realpathSync.native(dir)) === normalizedRoot) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return root;
    dir = parent;
  }
}

function resolvePkgDir(name, fromDir, stopDir = REPO_ROOT) {
  const start = path.resolve(fromDir);
  const normalizedStop = stopDir ? normalizePathForCompare(stopDir) : null;
  const enforceStop = normalizedStop !== null && isSameOrInside(start, stopDir);
  let dir = start;
  for (;;) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"));
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return fs.realpathSync(candidate);
    }
    if (enforceStop && normalizePathForCompare(dir) === normalizedStop) {
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function discoverProjectPackageDirs() {
  const result = new Map();
  const queue = [
    REPO_ROOT,
    path.join(REPO_ROOT, "apps"),
    path.join(REPO_ROOT, "packages"),
  ];
  const visited = new Set();

  while (queue.length) {
    const dir = queue.shift();
    if (visited.has(dir) || !fs.existsSync(dir)) continue;
    visited.add(dir);

    const packageJsonPath = path.join(dir, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      const pkg = readJson(packageJsonPath);
      if (pkg.name && !result.has(pkg.name)) result.set(pkg.name, dir);
    }

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        entry.name === "node_modules" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      queue.push(path.join(dir, entry.name));
    }
  }
  return result;
}

const PROJECT_PACKAGE_DIRS = discoverProjectPackageDirs();

function findLicenseFiles(pkgDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(pkgDir);
  } catch {
    return { licenseText: null, noticeText: null };
  }
  const licenseFiles = entries
    .filter((e) => LICENSE_FILE_PATTERNS.test(e))
    .sort();
  const noticeFiles = entries
    .filter((e) => NOTICE_FILE_PATTERNS.test(e))
    .sort();
  const read = (files) =>
    files.length
      ? files
          .map((f) => {
            try {
              const full = path.join(pkgDir, f);
              if (!fs.statSync(full).isFile()) return null;
              return normalizeNoticeText(fs.readFileSync(full, "utf8"));
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .join("\n\n")
      : null;
  return {
    licenseText: read(licenseFiles) || null,
    noticeText: read(noticeFiles) || null,
  };
}

function licenseFieldToString(license, pkgJson) {
  if (typeof license === "string") return license;
  if (Array.isArray(license)) {
    return license
      .map((l) => (typeof l === "string" ? l : l?.type))
      .filter(Boolean)
      .join(" OR ");
  }
  if (license && typeof license === "object" && license.type)
    return license.type;
  if (Array.isArray(pkgJson.licenses)) {
    return pkgJson.licenses.map((l) => l.type || l).join(" OR ");
  }
  return null;
}

function normalizeLicenseExpression(license) {
  if (!license) return "UNKNOWN";
  const normalized = license
    .replace(/\bApache2\b/g, "Apache-2.0")
    .replace(/\bMIT\s*\/\s*Apache-2\.0\b/g, "MIT OR Apache-2.0")
    .replace(/\bApache-2\.0\s*\/\s*MIT\b/g, "Apache-2.0 OR MIT")
    .replace(/\bUnlicense\s*\/\s*MIT\b/g, "Unlicense OR MIT")
    .replace(/\bBSD-3-Clause\s*\/\s*MIT\b/g, "BSD-3-Clause OR MIT")
    .trim();
  return normalized === "BSD" ? "LicenseRef-BSD-Variant" : normalized;
}

function repoUrl(pkgJson) {
  const r = pkgJson.repository;
  let url = typeof r === "string" ? r : r?.url || pkgJson.homepage || null;
  if (!url) return null;
  url = url
    .replace(/^git\+/, "")
    .replace(/\.git$/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/^ssh:\/\/git@/, "https://")
    .replace(/^git@([^:]+):/, "https://$1/")
    .replace(/^github:/, "https://github.com/");
  if (/^[\w-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
  return url;
}

function matchesPackageConstraint(values, actual) {
  if (!Array.isArray(values) || values.length === 0 || !actual) return true;
  const denied = values
    .filter((value) => value.startsWith("!"))
    .map((value) => value.slice(1));
  if (denied.includes(actual)) return false;
  const allowed = values.filter((value) => !value.startsWith("!"));
  return allowed.length === 0 || allowed.includes(actual);
}

function matchesTarget(pkgJson, target) {
  return (
    matchesPackageConstraint(pkgJson.os, target.os) &&
    matchesPackageConstraint(pkgJson.cpu, target.cpu) &&
    matchesPackageConstraint(pkgJson.libc, target.libc)
  );
}

function formatTarget(target) {
  return target.libc
    ? `${target.os}/${target.cpu}/${target.libc}`
    : `${target.os}/${target.cpu}`;
}

function resolveLockedPackageKey(depName, rawVersion) {
  const clean = String(rawVersion).split("(")[0].replace(/^npm:/, "");
  return clean.indexOf("@", 1) > 0 ? clean : `${depName}@${clean}`;
}

export function buildLockfileIndex(lockfile) {
  const packages = lockfile?.packages || {};
  const importers = lockfile?.importers || {};
  const snapshotsByPkgVersion = new Map();
  for (const [snapshotKey, snapshot] of Object.entries(
    lockfile?.snapshots || {},
  )) {
    const baseKey = snapshotKey.split("(")[0];
    let list = snapshotsByPkgVersion.get(baseKey);
    if (!list) {
      list = [];
      snapshotsByPkgVersion.set(baseKey, list);
    }
    list.push(snapshot);
  }
  return { packages, importers, snapshotsByPkgVersion };
}

let cachedDefaultLockfileIndex;
function getDefaultLockfileIndex() {
  if (!cachedDefaultLockfileIndex) {
    cachedDefaultLockfileIndex = buildLockfileIndex(
      yaml.load(fs.readFileSync(path.join(REPO_ROOT, "pnpm-lock.yaml"), "utf8")),
    );
  }
  return cachedDefaultLockfileIndex;
}

function isSupportedTarget(target, supportedArchitectures) {
  if (!supportedArchitectures) return false;
  if (!supportedArchitectures.os.includes(target.os)) return false;
  if (!supportedArchitectures.cpu.includes(target.cpu)) return false;
  if (
    target.os === "linux" &&
    !supportedArchitectures.libc.includes(target.libc)
  ) {
    return false;
  }
  return true;
}

function assertOptionalDependencyAllowedMissing({
  depName,
  pkgDir,
  pkgJson,
  target,
  repoRoot,
  lockfileIndex,
  supportedArchitectures,
}) {
  if (!lockfileIndex || !isSupportedTarget(target, supportedArchitectures)) {
    return;
  }
  const lockedVersions = new Set();
  const relDir = path
    .relative(repoRoot, pkgDir)
    .split(path.sep)
    .join("/");
  const importerKey = relDir === "" ? "." : relDir;
  const importer = lockfileIndex.importers[importerKey];
  if (importer) {
    const optionalEntry = importer.optionalDependencies?.[depName];
    const optionalVersion =
      typeof optionalEntry === "string"
        ? optionalEntry
        : optionalEntry?.version;
    if (optionalVersion) lockedVersions.add(optionalVersion);
  } else if (pkgJson.name && pkgJson.version) {
    const snapshots =
      lockfileIndex.snapshotsByPkgVersion.get(
        `${pkgJson.name}@${pkgJson.version}`,
      ) || [];
    for (const snapshot of snapshots) {
      const lockedVersion = snapshot?.optionalDependencies?.[depName];
      if (lockedVersion) lockedVersions.add(lockedVersion);
    }
  }
  for (const rawVersion of lockedVersions) {
    const pkgKey = resolveLockedPackageKey(depName, rawVersion);
    const meta = lockfileIndex.packages[pkgKey];
    if (meta && matchesTarget(meta, target)) {
      throw new Error(
        `locked optional production dependency for ${formatTarget(target)} is not installed: ${pkgKey} (from ${pkgJson.name})`,
      );
    }
  }
}

export function collectClosure(entryDirs, target, options) {
  const requiredAxes =
    target?.os === "linux" ? ["os", "cpu", "libc"] : ["os", "cpu"];
  for (const axis of requiredAxes) {
    if (typeof target?.[axis] !== "string" || target[axis].length === 0) {
      throw new Error(
        `collectClosure() requires an explicit target.${axis}: license notices would otherwise depend on the generating machine`,
      );
    }
  }
  const repoRoot = options?.repoRoot ?? REPO_ROOT;
  const stopDir = options?.stopDir ?? repoRoot;
  const lockfileIndex =
    options?.lockfileIndex !== undefined
      ? options.lockfileIndex
      : getDefaultLockfileIndex();
  const supportedArchitectures =
    options?.supportedArchitectures ?? SUPPORTED_ARCHITECTURES;
  const projectPackageDirs =
    options?.projectPackageDirs ??
    (repoRoot === REPO_ROOT ? PROJECT_PACKAGE_DIRS : new Map());
  const collected = new Map();
  const visitedDirs = new Set();
  const missing = new Set();
  const excluded = new Map();
  const queue = [...entryDirs];

  while (queue.length) {
    const pkgDir = queue.shift();
    if (visitedDirs.has(pkgDir)) continue;
    visitedDirs.add(pkgDir);
    const searchRoot = rootForPackage(stopDir, pkgDir);

    const pkgJson = readJson(path.join(pkgDir, "package.json"));
    const deps = new Map();
    for (const depName of Object.keys(pkgJson.dependencies || {})) {
      deps.set(depName, { optional: false });
    }
    for (const depName of Object.keys(pkgJson.optionalDependencies || {})) {
      deps.set(depName, { optional: true });
    }

    for (const [depName, depMeta] of deps) {
      const depDir = resolvePkgDir(depName, pkgDir, searchRoot);
      if (!depDir) {
        const label = `${depName} (from ${pkgJson.name})`;
        if (depMeta.optional) {
          assertOptionalDependencyAllowedMissing({
            depName,
            pkgDir,
            pkgJson,
            target,
            repoRoot: rootForPackage(repoRoot, pkgDir),
            lockfileIndex,
            supportedArchitectures,
          });
          missing.add(label);
        } else {
          throw new Error(
            `required production dependency is not installed: ${label}`,
          );
        }
        continue;
      }
      const depJson = readJson(path.join(depDir, "package.json"));
      if (!matchesTarget(depJson, target)) continue;
      const internalSourceDir = projectPackageDirs.get(depJson.name);
      const isWorkspacePkg =
        Boolean(internalSourceDir) ||
        !depDir.split(path.sep).includes("node_modules");

      if (isWorkspacePkg) {
        const sourceDir = internalSourceDir || depDir;
        if (!visitedDirs.has(sourceDir)) queue.push(sourceDir);
        continue;
      }

      const key = `${depJson.name}@${depJson.version}`;
      if (collected.has(key)) continue;

      const forbiddenPolicy = FORBIDDEN_PACKAGE_POLICIES[depJson.name];
      if (forbiddenPolicy) {
        throw new Error(
          `forbidden production dependency: ${key} (${forbiddenPolicy.license}) — ${forbiddenPolicy.reason}`,
        );
      }

      const rawPolicy = PACKAGE_POLICIES[depJson.name];
      const policy =
        rawPolicy?.verifiedVersion && rawPolicy.verifiedVersion !== depJson.version
          ? undefined
          : rawPolicy;
      if (policy?.category) {
        excluded.set(key, {
          ecosystem: "npm",
          name: depJson.name,
          version: depJson.version,
          license: policy.license,
          category: policy.category,
          url: repoUrl(depJson) || null,
          note: policy.note || null,
          licenseText: findLicenseFiles(depDir).licenseText,
        });
        collected.set(key, null);
        if (!visitedDirs.has(depDir)) queue.push(depDir);
        continue;
      }

      const override = policy;
      const { licenseText, noticeText } = findLicenseFiles(depDir);
      collected.set(key, {
        ecosystem: "npm",
        name: depJson.name,
        version: depJson.version,
        license: normalizeLicenseExpression(
          override?.license || licenseFieldToString(depJson.license, depJson),
        ),
        url: repoUrl(depJson) || override?.url || null,
        licenseText,
        noticeText,
      });
      if (!visitedDirs.has(depDir)) queue.push(depDir);
    }
  }

  const packages = [...collected.values()].filter(Boolean);
  packages.sort(
    (a, b) =>
      a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
  return {
    packages,
    missing: [...missing].sort(),
    excluded: [...excluded.values()].sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
    ),
  };
}

function mergeClosures(...closures) {
  const packages = new Map();
  const excluded = new Map();
  const missing = new Set();
  for (const closure of closures) {
    for (const component of closure.packages) {
      packages.set(
        `${component.ecosystem}:${component.name}@${component.version}`,
        component,
      );
    }
    for (const component of closure.excluded || []) {
      excluded.set(
        `${component.ecosystem}:${component.name}@${component.version}`,
        component,
      );
    }
    for (const item of closure.missing || []) missing.add(item);
  }
  const sort = (a, b) =>
    a.ecosystem.localeCompare(b.ecosystem) ||
    a.name.localeCompare(b.name) ||
    a.version.localeCompare(b.version);
  return {
    packages: [...packages.values()].sort(sort),
    excluded: [...excluded.values()].sort(sort),
    missing: [...missing].sort(),
  };
}

function readSupportedArchitectures(repoRoot = REPO_ROOT) {
  const declared = yaml.load(
    fs.readFileSync(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8"),
  )?.supportedArchitectures;
  for (const axis of ["os", "cpu", "libc"]) {
    const values = declared?.[axis];
    if (!Array.isArray(values) || values.length === 0) {
      throw new Error(
        `supportedArchitectures.${axis} must list explicit values in pnpm-workspace.yaml`,
      );
    }
    if (values.includes("current")) {
      throw new Error(
        `supportedArchitectures.${axis} must not use "current": license notices would depend on the generating machine`,
      );
    }
  }
  return declared;
}

const SUPPORTED_ARCHITECTURES = readSupportedArchitectures();

function readSupportedTargets() {
  const targets = [];
  for (const os of SUPPORTED_ARCHITECTURES.os) {
    for (const cpu of SUPPORTED_ARCHITECTURES.cpu) {
      for (const libc of SUPPORTED_ARCHITECTURES.libc) {
        targets.push({ os, cpu, libc });
      }
    }
  }
  return targets;
}

const SUPPORTED_TARGETS = readSupportedTargets();

function collectClosureForSupportedTargets(entryDirs) {
  return mergeClosures(
    ...SUPPORTED_TARGETS.map((target) => collectClosure(entryDirs, target)),
  );
}

function cargoExecutable() {
  const candidate = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, ".cargo", "bin", "cargo.exe")
    : null;
  return candidate && fs.existsSync(candidate) ? candidate : "cargo";
}

function isInternalFirstPartyCargoPackage(pkg, repoRoot = REPO_ROOT) {
  if (pkg.source !== null) return false;
  if (!Array.isArray(pkg.publish) || pkg.publish.length > 0) return false;
  const pkgDir = path.dirname(pkg.manifest_path);
  const effectiveRoot = rootForPackage(repoRoot, pkgDir);
  if (!isSameOrInside(pkgDir, effectiveRoot)) return false;
  const relParts = path.relative(effectiveRoot, pkgDir).split(/[\\/]/);
  return !relParts.includes("vendor");
}

export function collectCargoClosure(manifest, target, options) {
  if (typeof target !== "string" || target.length === 0) {
    throw new Error(
      "collectCargoClosure() requires an explicit target: license notices would otherwise depend on the generating machine",
    );
  }
  const [command, ...prefixArgs] = options?.cargoCommand || [cargoExecutable()];
  const raw = execFileSync(
    command,
    [
      ...prefixArgs,
      "metadata",
      "--locked",
      "--format-version",
      "1",
      "--filter-platform",
      target,
      "--manifest-path",
      manifest,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  ).replace(/^\uFEFF/, "");
  const metadata = JSON.parse(raw);
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const packageById = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const rootId = metadata.resolve.root;
  const includedIds = new Set();
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift();
    if (includedIds.has(id)) continue;
    includedIds.add(id);
    const node = nodes.get(id);
    for (const dep of node?.deps || []) {
      const kinds = dep.dep_kinds || [];
      if (kinds.some((kind) => kind.kind === null)) queue.push(dep.pkg);
    }
  }

  const packages = [];
  for (const id of includedIds) {
    if (id === rootId) continue;
    const pkg = packageById.get(id);
    if (!pkg || isInternalFirstPartyCargoPackage(pkg, options?.repoRoot)) continue;
    const pkgDir = path.dirname(pkg.manifest_path);
    const texts = findLicenseFiles(pkgDir);
    let licenseText = texts.licenseText;
    if (!licenseText && pkg.license_file) {
      const licensePath = path.resolve(pkgDir, pkg.license_file);
      if (fs.existsSync(licensePath)) {
        licenseText = normalizeNoticeText(fs.readFileSync(licensePath, "utf8"));
      }
    }
    packages.push({
      ecosystem: "cargo",
      name: pkg.name,
      version: pkg.version,
      license: normalizeLicenseExpression(pkg.license),
      url:
        pkg.repository ||
        pkg.homepage ||
        `https://crates.io/crates/${pkg.name}`,
      licenseText,
      noticeText: texts.noticeText,
    });
  }
  packages.sort(
    (a, b) =>
      a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
  return { packages, excluded: [], missing: [] };
}

export function collectArtifactCargoClosure(artifactName, options) {
  const configs = options?.configs ?? ARTIFACT_CARGO_CONFIGS;
  const config = configs[artifactName];
  if (!config) {
    throw new Error(`Unknown Cargo artifact config: ${artifactName}`);
  }
  return mergeClosures(
    ...config.manifests.flatMap((manifest) =>
      config.targets.map((target) =>
        collectCargoClosure(manifest, target, options),
      ),
    ),
  );
}

const MIT_TEXT = (copyright) => `${copyright}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.`;

function readToolVersion(tool) {
  try {
    return readJson(path.join(REPO_ROOT, "tools", tool, "latest.json")).version;
  } catch {
    return "bundled";
  }
}

export function resolveAndroidPlatformToolsDir(
  target = DEFAULT_WINDOWS_ANDROID_PLATFORM_TOOLS_TARGET,
  repoRoot = REPO_ROOT,
) {
  const requested = path.join(
    repoRoot,
    "apps",
    "android-platform-tools-bin",
    target,
  );
  if (fs.existsSync(path.join(requested, "NOTICE.txt"))) {
    return path.posix.join("apps", "android-platform-tools-bin", target);
  }
  return path.posix.join(
    "apps",
    "android-platform-tools-bin",
    DEFAULT_WINDOWS_ANDROID_PLATFORM_TOOLS_TARGET,
  );
}

export function readAndroidPlatformToolsVersion(
  relativeDir = resolveAndroidPlatformToolsDir(),
  repoRoot = REPO_ROOT,
) {
  try {
    const properties = fs.readFileSync(
      path.join(repoRoot, relativeDir, "source.properties"),
      "utf8",
    );
    return /^Pkg\.Revision=(.+)$/m.exec(properties)?.[1]?.trim() || "bundled";
  } catch {
    return "bundled";
  }
}

const WINDOWS_UPDATER_RUNTIME_MANIFEST_PATHS = [
  "apps/desktop/resources/cindy-updater-runtime/manifest.json",
  "apps/desktop/native/cindy-updater-runtime/arm64/cindy-updater-runtime/manifest.json",
];

export function readWindowsUpdaterRuntimeManifest(repoRoot = REPO_ROOT) {
  const manifests = [];
  for (const relativePath of WINDOWS_UPDATER_RUNTIME_MANIFEST_PATHS) {
    const manifestPath = path.join(repoRoot, ...relativePath.split("/"));
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = readJson(manifestPath);
      manifests.push({
        relativePath,
        version: manifest.version || "bundled",
        architecture: manifest.architecture || "x64",
      });
    } catch {
      return {
        version: "bundled",
        architecture: "x64",
        architectures: ["x64"],
        manifestPaths: [WINDOWS_UPDATER_RUNTIME_MANIFEST_PATHS[0]],
        manifests: [],
      };
    }
  }
  if (manifests.length === 0) {
    return {
      version: "bundled",
      architecture: "x64",
      architectures: ["x64"],
      manifestPaths: [WINDOWS_UPDATER_RUNTIME_MANIFEST_PATHS[0]],
      manifests: [],
    };
  }
  const versions = [...new Set(manifests.map((entry) => entry.version))];
  const architectures = [
    ...new Set(manifests.map((entry) => entry.architecture)),
  ];
  return {
    version: versions.join(" / "),
    architecture: architectures.join("/"),
    architectures,
    manifestPaths: manifests.map((entry) => entry.relativePath),
    manifests,
  };
}

export function formatWindowsUpdaterRuntimeNote(runtime) {
  const archLabel =
    runtime.architectures.length > 1
      ? `${runtime.architectures.join(" and ")} updaters`
      : `${runtime.architecture} updater`;
  const manifestList =
    runtime.manifests.length > 0
      ? runtime.manifests
          .map((entry) => `${entry.relativePath} (${entry.architecture})`)
          .join(" and ")
      : runtime.manifestPaths.join(" and ");
  return `Bundled only with the Windows ${archLabel}; not covered by Cindy's Apache-2.0 license. Exact Microsoft source, hashes, sizes and signer identities are recorded in ${manifestList}.`;
}

function bundledComponent(component) {
  return { ecosystem: "bundled", ...component };
}

function buildProviderBrandingEntries() {
  const entries = [
    bundledComponent({
      name: "Lobe Icons SVG paths (vendored)",
      version: "5.14.0",
      license: "MIT",
      url: "https://github.com/lobehub/lobe-icons/tree/v5.14.0",
      licenseText: MIT_TEXT("MIT License\n\nCopyright (c) 2023 LobeHub"),
    }),
    bundledComponent({
      name: "LiteLLM mascot SVG path (adapted)",
      version: "adapted",
      license: "MIT",
      url: "https://github.com/BerriAI/litellm-docs/blob/main/static/img/logo.svg",
      licenseText: MIT_TEXT("MIT License\n\nCopyright (c) 2026 Berri AI"),
    }),
    bundledComponent({
      name: "Magpie SVG mark (adapted)",
      version: "adapted",
      license: "MIT",
      url: "https://github.com/yetone/magpie/blob/main/site/public/img/magpie-small.svg",
      licenseText: MIT_TEXT("MIT License\n\nCopyright (c) 2026 yetone"),
    }),
  ];
  return entries.sort(
    (a, b) =>
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      (a.url < b.url ? -1 : a.url > b.url ? 1 : 0),
  );
}

function readBundledLicense(relativePath) {
  return normalizeNoticeText(
    fs.readFileSync(path.join(REPO_ROOT, relativePath), "utf8"),
  );
}

function buildSpeakerModelEntries(apacheText) {
  return [
    bundledComponent({
      name: "Silero VAD (runtime-downloaded model)",
      version: "sha256:9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
      license: "MIT",
      url: "https://github.com/snakers4/silero-vad",
      licenseText: MIT_TEXT("Copyright (c) 2020-present Silero Team"),
    }),
    bundledComponent({
      name: "3D-Speaker CAM++ zh-en advanced (runtime-downloaded model)",
      version: "sha256:aa3cfc16963a10586a9393f5035d6d6b57e98d358b347f80c2a30bf4f00ceba2",
      license: "Apache-2.0",
      url: "https://modelscope.cn/models/iic/speech_campplus_sv_zh_en_16k-common_advanced",
      licenseText: apacheText,
    }),
  ];
}

function onnxRuntimeEntry(version) {
  return bundledComponent({
    name: "ONNX Runtime (native inference library)",
    version,
    license: "MIT",
    url: "https://github.com/microsoft/onnxruntime",
    licenseText: MIT_TEXT("Copyright (c) Microsoft Corporation"),
  });
}

function drawioViewerNotice() {
  const drawioDir = path.join(DESKTOP_DIR, "src", "renderer", "vendor", "drawio");
  const drawioLicense = normalizeNoticeText(
    fs.readFileSync(path.join(drawioDir, "LICENSE"), "utf8"),
  );
  const drawioVersion =
    /VERSION:"([\d.]+)"/.exec(
      fs.readFileSync(path.join(drawioDir, "viewer-static.min.js"), "utf8"),
    )?.[1] || "vendored";
  return bundledComponent({
    name: "drawio viewer (vendored)",
    version: drawioVersion,
    license: "Apache-2.0",
    url: "https://github.com/jgraph/drawio",
    licenseText:
      drawioLicense +
      "\n\nOnly the viewer JavaScript (viewer-static.min.js) is redistributed. " +
      "Upstream icon sets / stencils / templates carry an additional no-Atlassian-use " +
      "restriction; none of those assets are redistributed by this product.",
  });
}

function buildDesktopCommonEntries(apacheText, sharpPackageNames) {
  const entries = [
    ...buildSpeakerModelEntries(apacheText),
    onnxRuntimeEntry("bundled with sherpa-onnx-node 1.13.8"),
    bundledComponent({
      name: "JetBrains Mono fonts",
      version: "bundled",
      license: "OFL-1.1",
      url: "https://github.com/JetBrains/JetBrainsMono",
      licenseText: readBundledLicense(
        "apps/desktop/resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/host-ui/assets/JetBrainsMono-OFL.txt",
      ),
    }),
    bundledComponent({
      name: "Microsoft Fluent Emoji Animated (reaction artwork)",
      version: "daa0365c09795789ed2bc6e8b228c97736cb6669",
      license: "MIT",
      url: "https://github.com/microsoft/fluentui-emoji-animated",
      licenseText: readBundledLicense("apps/desktop/src/renderer/assets/chat-reactions/LICENSE"),
    }),
    bundledComponent({
      name: "Cindy agent-net WebAssembly core",
      version: `sha256:${JSON.parse(readBundledLicense("packages/agent-net-core/prebuilt/manifest.json")).binaryDigest}`,
      license: "Apache-2.0",
      url: "https://github.com/makecindy/cindy/tree/main/packages/agent-net-core",
      licenseText: readBundledLicense("LICENSE"),
    }),
  ];

  entries.push(
    bundledComponent({
      name: "ripgrep (bundled binary)",
      version: readToolVersion("ripgrep"),
      license: "MIT OR Unlicense",
      url: "https://github.com/BurntSushi/ripgrep",
      licenseText: MIT_TEXT(
        "The MIT License (MIT)\n\nCopyright (c) 2015 Andrew Gallant",
      ),
    }),
  );

  entries.push(
    bundledComponent({
      name: "OpenAI Codex CLI (runtime-downloaded binary)",
      version: readToolVersion("codex"),
      license: "Apache-2.0",
      url: "https://github.com/openai/codex",
      licenseText:
        (apacheText ||
          "Apache License 2.0 — full text: https://www.apache.org/licenses/LICENSE-2.0") +
        "\n\nCopyright (c) OpenAI",
    }),
  );

  entries.push(
    bundledComponent({
      name: "OpenAI Codex skill-creator (adapted)",
      version: "977193486dfe7a88c4dab24abeafe9b754f5b13f",
      license: "Apache-2.0",
      url: "https://github.com/openai/codex/tree/977193486dfe7a88c4dab24abeafe9b754f5b13f/codex-rs/skills/src/assets/samples/skill-creator",
      licenseText: readBundledLicense(
        "apps/desktop/resources/system-skills/cindy-skill-creator/license.txt",
      ),
    }),
  );

  entries.push(
    bundledComponent({
      name: "PyYAML (vendored pure-Python runtime)",
      version: "6.0.3",
      license: "MIT",
      url: "https://github.com/yaml/pyyaml/tree/6.0.3",
      licenseText: readBundledLicense(
        "apps/desktop/resources/system-skills/cindy-skill-creator/scripts/_vendor/PyYAML-LICENSE.txt",
      ),
    }),
  );

  entries.push(
    bundledComponent({
      name: "pi coding agent (runtime-downloaded binary)",
      version: readToolVersion("pi"),
      license: "MIT",
      url: "https://github.com/earendil-works/pi",
      licenseText: MIT_TEXT("MIT License\n\nCopyright (c) 2025 Mario Zechner"),
    }),
  );

  entries.push(
    bundledComponent({
      name: "oh-my-pi Windows Git PATH helpers (adapted)",
      version: "326d24bd40d9858e24e1036ae739c27c72eeb543",
      license: "MIT",
      url: "https://github.com/can1357/oh-my-pi/tree/326d24bd40d9858e24e1036ae739c27c72eeb543",
      licenseText: MIT_TEXT(
        "MIT License\n\nCopyright (c) 2025 Mario Zechner\nCopyright (c) 2025-2026 Can Bölük",
      ),
    }),
  );

  let electronVersion = "bundled";
  let electronLicense = null;
  const electronDir = resolvePkgDir("electron", DESKTOP_DIR);
  if (electronDir) {
    electronVersion = readJson(path.join(electronDir, "package.json")).version;
    electronLicense = findLicenseFiles(electronDir).licenseText;
  }
  entries.push(
    bundledComponent({
      name: "Electron (bundled runtime)",
      version: electronVersion,
      license: "MIT",
      url: "https://github.com/electron/electron",
      licenseText:
        (electronLicense ||
          MIT_TEXT(
            "Copyright (c) Electron contributors\nCopyright (c) 2013-2020 GitHub Inc.",
          )) +
        "\n\nElectron 自身捆绑了 Chromium、Node.js、V8 等组件,其完整许可证集合\n" +
        "(LICENSES.chromium.html)由 Electron 打包流程自动包含在应用安装目录中。",
    }),
  );

  try {
    const tapdbLicense = normalizeNoticeText(
      fs.readFileSync(
        path.join(DESKTOP_DIR, "src", "renderer", "vendor", "tapdb", "LICENSE"),
        "utf8",
      ),
    );
    entries.push(
      bundledComponent({
        name: "TapDB SDK (vendored)",
        version: "vendored",
        license: "Apache-2.0",
        url: "https://www.taptap.cn/developer",
        licenseText: tapdbLicense,
      }),
    );
  } catch {
  }

  entries.push(drawioViewerNotice());

  entries.push(
    bundledComponent({
      name: "sqlite-vec (bundled native extension)",
      version: fs
        .readFileSync(
          path.join(DESKTOP_DIR, "native", "sqlite-vec", "VERSION"),
          "utf8",
        )
        .trim(),
      license: "MIT",
      url: "https://github.com/asg017/sqlite-vec/tree/v0.1.9",
      licenseText: readBundledLicense("apps/desktop/native/sqlite-vec/LICENSE"),
    }),
  );

  for (const sharpPackageName of [sharpPackageNames].flat()) {
    const sharpDir = resolvePkgDir(sharpPackageName, DESKTOP_DIR);
    if (!sharpDir)
      throw new Error(
        `sharp platform package is not installed: ${sharpPackageName}`,
      );
    const sharpJson = readJson(path.join(sharpDir, "package.json"));
    const versions = readJson(path.join(sharpDir, "versions.json"));
    const licensingReadme = normalizeNoticeText(
      fs.readFileSync(path.join(sharpDir, "README.md"), "utf8"),
    );
    entries.push(
      bundledComponent({
        name: `${sharpPackageName} embedded native libraries`,
        version: sharpJson.version,
        license: "LicenseRef-Sharp-Third-Party-Licenses",
        url: `https://github.com/lovell/sharp-libvips/tree/v${sharpPackageName.includes("libvips") ? sharpJson.version : "1.2.4"}`,
        licenseText:
          `${licensingReadme}\n\nExact bundled library versions:\n${JSON.stringify(versions, null, 2)}\n\n` +
          "Corresponding build recipes and pinned upstream source locations are available at the exact sharp-libvips tag above. " +
          `The bundled libvips version is ${versions.vips}.`,
      }),
    );
  }

  entries.push(
    bundledComponent({
      name: "SQLite (compiled into better-sqlite3)",
      version: "see better-sqlite3 package version above",
      license: "LicenseRef-Public-Domain",
      url: "https://sqlite.org",
      licenseText:
        "SQLite is in the public domain. See https://sqlite.org/copyright.html",
    }),
  );

  entries.push(
    bundledComponent({
      name: "openclaw fs-safe sources (vendored)",
      version: "vendored",
      license: "MIT",
      url: "https://github.com/openclaw/openclaw",
      licenseText: readBundledLicense(
        "packages/browser-control-runtime/src/_generated/vendor/fs-safe/LICENSE",
      ),
    }),
  );

  const opencli = readJson(path.join(REPO_ROOT, "packages/opencli-vendor/UPSTREAM.json"));
  entries.push(
    bundledComponent({
      name: "OpenCLI browser recipes (adapted)",
      version: opencli.revision,
      license: "Apache-2.0",
      url: `${opencli.repository}/tree/${opencli.revision}`,
      licenseText: readBundledLicense("packages/opencli-vendor/LICENSE"),
    }),
  );
  const opencodex = readJson(path.join(REPO_ROOT, "packages/model-compat/UPSTREAM.json"));
  entries.push(
    bundledComponent({
      name: "OpenCodex compatibility sources (vendored)",
      version: opencodex.commit,
      license: "MIT",
      url: `${opencodex.repository}/tree/${opencodex.commit}`,
      licenseText: readBundledLicense("packages/model-compat/LICENSE.opencodex"),
    }),
  );

  entries.push(
    bundledComponent({
      name: "Tencent openclaw-weixin protocol sources (adapted)",
      version: "2.4.6",
      license: "MIT",
      url: "https://github.com/Tencent/openclaw-weixin/tree/v2.4.6",
      licenseText: readBundledLicense(
        "packages/wechat-ilink/LICENSE.tencent-openclaw-weixin",
      ),
    }),
  );

  entries.push(...buildProviderBrandingEntries());

  return entries;
}

function remoteCredentialSwiftEntry() {
  return bundledComponent({
    name: "JOSESwift",
    version: "3.0.0",
    license: "Apache-2.0",
    url: "https://github.com/airsidemobile/JOSESwift/tree/3.0.0",
    licenseText: readBundledLicense("packages/remote-credentials-native/LICENSE.JOSESwift"),
  });
}

function buildMacEntries() {
  return [
    remoteCredentialSwiftEntry(),
    bundledComponent({
      name: "Code Island NotchPanelShape & mascot parameters (adapted)",
      version: "adapted",
      license: "MIT",
      url: "https://github.com/wxtsky/CodeIsland",
      licenseText: MIT_TEXT("MIT License\n\nCopyright (c) 2026 wxtsky"),
    }),
    bundledComponent({
      name: "Barlow Condensed fonts",
      version: "bundled",
      license: "OFL-1.1",
      url: "https://github.com/jpt/barlow",
      licenseText: readBundledLicense(
        "apps/desktop/native/menubar/BarlowCondensed-OFL.txt",
      ),
    }),
  ];
}

export function buildWindowsEntries(repoRoot = REPO_ROOT) {
  const dirs = [
    ...new Set(
      WINDOWS_ANDROID_PLATFORM_TOOLS_TARGETS.map((target) =>
        resolveAndroidPlatformToolsDir(target, repoRoot),
      ),
    ),
  ];
  return dirs.map((relativeDir) => {
    const name =
      dirs.length === 1
        ? "Android SDK Platform-Tools (bundled binaries)"
        : `Android SDK Platform-Tools (${path.posix.basename(relativeDir)} bundled binaries)`;
    return bundledComponent({
      name,
      version: readAndroidPlatformToolsVersion(relativeDir, repoRoot),
      license: "LicenseRef-Android-Platform-Tools-Notice",
      url: "https://developer.android.com/tools/releases/platform-tools",
      licenseText: normalizeNoticeText(
        fs.readFileSync(path.join(repoRoot, relativeDir, "NOTICE.txt"), "utf8"),
      ),
    });
  });
}

function buildHarmonyArtifact(apacheText) {
  const inventory = readJson(path.join(REPO_ROOT, "docs/legal/vendor/harmony-asset-licenses.json"));
  const source = fs.readFileSync(path.join(MOBILE_DIR, "src/session/richContentAssets.generated.ts"), "utf8").replace(/\r\n/g, "\n");
  if (createHash("sha256").update(source).digest("hex") !== inventory.assetSha256) {
    throw new Error("Mobile rich-content assets changed. Refresh and review the Harmony asset license inventory.");
  }
  const packages = inventory.packages.map((entry) => {
    const policy = PACKAGE_POLICIES[entry.name];
    if (FORBIDDEN_PACKAGE_POLICIES[entry.name] || policy?.category) {
      throw new Error(`Review distribution terms for bundled ${entry.name}@${entry.version}`);
    }
    const override = policy && (!policy.verifiedVersion || entry.version === policy.verifiedVersion);
    return {
      ...entry, ecosystem: "npm",
      license: normalizeLicenseExpression((override && policy.license) || entry.license),
      licenseText: normalizeNoticeText(entry.licenseText),
    };
  });
  const katex = packages.find((entry) => entry.name === "katex" &&
    source.includes(`MOBILE_KATEX_VERSION = "${entry.version}"`));
  if (!katex) throw new Error("Missing KaTeX runtime version in the Harmony distribution");
  const ofl = readBundledLicense("apps/mobile/assets/fonts/JetBrainsMono-OFL.txt");
  const licenseStart = ofl.indexOf("SIL OPEN FONT LICENSE Version 1.1");
  if (licenseStart < 0) throw new Error("Missing SIL Open Font License 1.1 text");
  return {
    closure: { packages, excluded: [], missing: [] },
    manual: [
      ...buildProviderBrandingEntries(),
      drawioViewerNotice(),
      ...buildSpeakerModelEntries(apacheText),
      onnxRuntimeEntry("1.23.2"),
      bundledComponent({
        name: "@ohos/onnxruntime", version: "1.0.0", license: "MIT",
        url: "https://gitcode.com/OpenHarmony-ApplicationTPC/ohos_onnxruntime",
        licenseText: MIT_TEXT("Copyright (c) Microsoft Corporation"),
      }),
      bundledComponent({
        name: "@ohos/aki", version: "1.2.26", license: "Apache-2.0",
        url: "https://gitcode.com/openharmony-sig/aki",
        licenseText: "Copyright (c) 2022-2023 Huawei Device Co. LTD\n\n" + apacheText,
      }),
      ...inventory.icons.map((icon) => bundledComponent({
        ...icon, name: `${icon.name} SVG paths`, licenseText: normalizeNoticeText(icon.licenseText),
      })),
      bundledComponent({
        name: "KaTeX WOFF2 fonts", version: katex.version, license: "OFL-1.1",
        url: katex.url, licenseText: inventory.fontNotices + "\n\n" + ofl.slice(licenseStart),
      }),
    ],
    productName: "Cindy native phone application — HarmonyOS",
    description: ["原生鸿蒙 HAP 的共享协议、离线公式与图表、字体、图标、端侧推理库及按需下载的说话人模型的许可声明。"],
    notes: [
      "KaTeX、Mermaid、兼容层及 SVG 路径按实际随包素材披露。系统 Kit 由设备提供，DevEco 与 esbuild 用于构建。",
      "提供商标识用于标明对应服务；图形著作权许可与商标使用条件分别适用。",
    ],
  };
}

function buildMobileEntries(apacheText, platform) {
  const entries = [
    ...buildSpeakerModelEntries(apacheText),
    onnxRuntimeEntry("1.30.0"),
    ...buildProviderBrandingEntries(),
    bundledComponent({
      name: "JetBrains Mono fonts",
      version: "bundled",
      license: "OFL-1.1",
      url: "https://github.com/JetBrains/JetBrainsMono",
      licenseText: readBundledLicense(
        "apps/mobile/assets/fonts/JetBrainsMono-OFL.txt",
      ),
    }),
  ];
  if (platform === "ios") {
    entries.push(
      remoteCredentialSwiftEntry(),
      bundledComponent({
        name: "TapTapSDK/Core",
        version: "4.10.5",
        license: "MIT",
        url: "https://github.com/taptap/tapsdk-frameworks/tree/4.10.5",
        licenseText: MIT_TEXT("Copyright (c) TapTap"),
      }),
    );
  } else {
    entries.push(
      bundledComponent({
        name: "com.nimbusds:nimbus-jose-jwt",
        version: "10.9.1",
        license: "Apache-2.0",
        url: "https://bitbucket.org/connect2id/nimbus-jose-jwt",
        licenseText: apacheText,
      }),
      bundledComponent({
        name: "androidx.biometric:biometric",
        version: "1.1.0",
        license: "Apache-2.0",
        url: "https://developer.android.com/jetpack/androidx/releases/biometric",
        licenseText: apacheText,
      }),
      bundledComponent({
        name: "com.taptap.sdk:tap-core and declared TapTap modules",
        version: "4.10.5",
        license: "Apache-2.0",
        url: "https://github.com/taptap/TapSDK-Android",
        licenseText: apacheText,
      }),
    );
  }
  return entries;
}

function buildOutput({
  packages,
  manualEntries,
  productName,
  description,
  coverageNotes = [],
}) {
  const lines = [];
  const push = (s = "") => lines.push(s);

  push("=".repeat(78));
  push("THIRD-PARTY SOFTWARE NOTICES AND INFORMATION");
  push(productName);
  push("=".repeat(78));
  push();
  for (const line of description) push(line);
  push();
  push("本文件由 scripts/generate-third-party-notices.mjs 自动生成,请勿手改;");
  push("依赖变更后运行 `pnpm licenses:generate` 重新生成。");
  push();
  push("我们感谢所有开源作者与维护者。");
  push("We are grateful to all open source authors and maintainers.");
  push();
  if (coverageNotes.length) {
    push("-".repeat(78));
    push("SCOPE NOTES:");
    for (const note of coverageNotes) push(`  - ${note}`);
    push();
  }
  push(
    "受限或专有第三方组件不列入开源包数量,另见配套的 THIRD-PARTY-RESTRICTED.txt。",
  );
  push(
    "Restricted or proprietary components are disclosed in the companion file.",
  );
  push();

  push("=".repeat(78));
  push("SECTION 1: Non-npm components");
  push("=".repeat(78));
  for (const e of manualEntries) {
    const versionSuffix = `(${e.version})`;
    const heading = e.name.endsWith(versionSuffix)
      ? e.name
      : `${e.name} ${e.version}`;
    push();
    push("-".repeat(78));
    push(heading);
    push(`License: ${e.license}`);
    if (e.url) push(`Source: ${e.url}`);
    push("-".repeat(78));
    push(e.licenseText);
  }
  push();

  let section = 2;
  for (const ecosystem of ["npm", "cargo"]) {
    const selected = packages.filter(
      (component) => component.ecosystem === ecosystem,
    );
    if (!selected.length) continue;
    push("=".repeat(78));
    push(
      `SECTION ${section}: ${ecosystem} packages (${selected.length} packages)`,
    );
    push("=".repeat(78));
    push();
    for (const p of selected) {
      push(
        `- ${p.name}@${p.version} — ${p.license}${p.url ? ` — ${p.url}` : ""}`,
      );
    }
    push();
    section += 1;
  }

  push("=".repeat(78));
  push(`SECTION ${section}: Package license texts`);
  push("=".repeat(78));
  push();
  push("下面每段许可证文本前列出适用的包。无独立 LICENSE 文件的包以其");
  push("包元数据声明的 SPDX 标识为准(见前述 package sections)。");
  push();

  const textGroups = new Map();
  const noTextPkgs = [];
  for (const p of packages) {
    if (p.licenseText) {
      const arr = textGroups.get(p.licenseText) || [];
      arr.push(`${p.ecosystem}:${p.name}@${p.version}`);
      textGroups.set(p.licenseText, arr);
    } else {
      noTextPkgs.push(`${p.ecosystem}:${p.name}@${p.version} (${p.license})`);
    }
    if (p.noticeText) {
      const key = `NOTICE for ${p.ecosystem}:${p.name}@${p.version}:\n\n${p.noticeText}`;
      if (!textGroups.has(key))
        textGroups.set(key, [`${p.ecosystem}:${p.name}@${p.version} (NOTICE)`]);
    }
  }

  let idx = 0;
  for (const [text, pkgs] of textGroups) {
    idx += 1;
    push("-".repeat(78));
    push(`[${idx}] Applies to: ${pkgs.join(", ")}`);
    push("-".repeat(78));
    push(text);
    push();
  }

  if (noTextPkgs.length) {
    push("-".repeat(78));
    push(
      "Packages without a standalone license file (license per package.json):",
    );
    push("-".repeat(78));
    for (const p of noTextPkgs) push(`- ${p}`);
    push();
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function componentKey(component) {
  return `${component.ecosystem}:${component.name}@${component.version}`;
}

function mergeComponents(...groups) {
  const result = new Map();
  for (const group of groups) {
    for (const component of group)
      result.set(componentKey(component), component);
  }
  return [...result.values()].sort(
    (a, b) =>
      a.ecosystem.localeCompare(b.ecosystem) ||
      a.name.localeCompare(b.name) ||
      a.version.localeCompare(b.version),
  );
}

function buildRestrictedOutput(
  components,
  productName = "Cindy project distributions",
) {
  const lines = [
    "=".repeat(78),
    "RESTRICTED AND PROPRIETARY THIRD-PARTY COMPONENTS",
    productName,
    "=".repeat(78),
    "",
    "本文件单列不是开放源代码许可的第三方组件;它们不计入开源包数量。",
    "This file separately discloses components not distributed under open-source licenses.",
    "",
  ];
  if (components.length === 0) {
    lines.push(
      "No restricted or proprietary components are declared for this artifact.",
      "",
    );
  }
  for (const component of components) {
    lines.push("-".repeat(78));
    lines.push(`${component.name}@${component.version}`);
    lines.push(`Category: ${component.category}`);
    lines.push(`License: ${component.license}`);
    if (component.url) lines.push(`Source: ${component.url}`);
    if (component.note) lines.push(`Compliance note: ${component.note}`);
    if (component.licenseText) {
      lines.push("-".repeat(78));
      lines.push(component.licenseText);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function purlFor(component) {
  if (component.ecosystem === "cargo") {
    return `pkg:cargo/${encodeURIComponent(component.name)}@${encodeURIComponent(component.version)}`;
  }
  if (component.ecosystem === "npm") {
    const name = component.name.startsWith("@")
      ? component.name.replaceAll("@", "%40")
      : encodeURIComponent(component.name);
    return `pkg:npm/${name}@${encodeURIComponent(component.version)}`;
  }
  return null;
}

function stableCreationTime() {
  try {
    const value = execFileSync(
      "git",
      [
        "log",
        "-1",
        "--format=%cI",
        "--",
        "pnpm-lock.yaml",
        ...CARGO_MANIFESTS.map((manifest) =>
          path.relative(REPO_ROOT, manifest),
        ),
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    ).trim();
    if (value) return new Date(value).toISOString().replace(".000Z", "Z");
  } catch {
  }
  return "1970-01-01T00:00:00Z";
}

function buildSpdxDocument(artifact, components) {
  const sorted = mergeComponents(components);
  const digest = createHash("sha256")
    .update(sorted.map(componentKey).join("\n"))
    .digest("hex");
  const packages = sorted.map((component) => {
    const id = `SPDXRef-Package-${createHash("sha256").update(componentKey(component)).digest("hex").slice(0, 16)}`;
    const purl = purlFor(component);
    return {
      name: component.name,
      SPDXID: id,
      versionInfo: component.version,
      downloadLocation: /^https?:\/\//.test(component.url || "")
        ? component.url
        : "NOASSERTION",
      filesAnalyzed: false,
      licenseConcluded: component.license,
      licenseDeclared: component.license,
      copyrightText: "NOASSERTION",
      ...(purl
        ? {
            externalRefs: [
              {
                referenceCategory: "PACKAGE-MANAGER",
                referenceType: "purl",
                referenceLocator: purl,
              },
            ],
          }
        : {}),
    };
  });
  const licenseRefs = new Map();
  for (const component of sorted) {
    for (const match of component.license.matchAll(
      /LicenseRef-[A-Za-z0-9.-]+/g,
    )) {
      if (!licenseRefs.has(match[0])) licenseRefs.set(match[0], new Map());
      licenseRefs
        .get(match[0])
        .set(
          componentKey(component),
          component.licenseText || "No standalone license text available.",
        );
    }
  }
  return {
    spdxVersion: "SPDX-2.3",
    dataLicense: "CC0-1.0",
    SPDXID: "SPDXRef-DOCUMENT",
    name: `cindy-${artifact}`,
    documentNamespace: `https://cindy.app/spdx/${artifact}/${digest}`,
    creationInfo: {
      created: stableCreationTime(),
      creators: ["Tool: scripts/generate-third-party-notices.mjs"],
    },
    packages,
    relationships: packages.map((pkg) => ({
      spdxElementId: "SPDXRef-DOCUMENT",
      relationshipType: "DESCRIBES",
      relatedSpdxElement: pkg.SPDXID,
    })),
    ...(licenseRefs.size
      ? {
          hasExtractedLicensingInfos: [...licenseRefs].map(
            ([licenseId, textsByComponent]) => ({
              licenseId,
              extractedText:
                textsByComponent.size === 1
                  ? [...textsByComponent.values()][0]
                  : [...textsByComponent]
                      .map(([key, text]) => `### ${key}\n\n${text}`)
                      .join(`\n\n${"-".repeat(72)}\n\n`),
            }),
          ),
        }
      : {}),
  };
}

function auditArtifact(label, closure, manualEntries) {
  const components = [...closure.packages, ...manualEntries];
  const invalid = components.filter((component) =>
    /^(UNKNOWN|UNLICENSED|SEE LICENSE|NOASSERTION)$/i.test(component.license),
  );
  const strongCopyleft = components.filter(
    (component) =>
      /(?:^|[^L])GPL|AGPL|SSPL/i.test(component.license) &&
      !/LicenseRef-/.test(component.license),
  );
  const malformed = components.filter((component) => {
    try {
      parseSpdxExpression(component.license);
      return false;
    } catch {
      return true;
    }
  });
  if (invalid.length || strongCopyleft.length || malformed.length) {
    const lines = [`license audit failed for ${label}`];
    for (const component of invalid)
      lines.push(
        `  invalid: ${componentKey(component)} (${component.license})`,
      );
    for (const component of strongCopyleft)
      lines.push(
        `  strong copyleft: ${componentKey(component)} (${component.license})`,
      );
    for (const component of malformed)
      lines.push(
        `  malformed SPDX: ${componentKey(component)} (${component.license})`,
      );
    throw new Error(lines.join("\n"));
  }
  console.log(
    `${label}: ${closure.packages.length} package dependencies + ${manualEntries.length} non-npm components`,
  );
}

function assertNativeDeclarations() {
  const iosWechat = fs.readFileSync(
    path.join(
      MOBILE_DIR,
      "modules",
      "xdt-wechat-login",
      "ios",
      "XdtWechatLogin.podspec",
    ),
    "utf8",
  );
  const androidWechat = fs.readFileSync(
    path.join(
      MOBILE_DIR,
      "modules",
      "xdt-wechat-login",
      "android",
      "build.gradle",
    ),
    "utf8",
  );
  const iosTap = fs.readFileSync(
    path.join(MOBILE_DIR, "modules", "xdt-tapdb", "ios", "XdtTapdb.podspec"),
    "utf8",
  );
  const androidTap = fs.readFileSync(
    path.join(MOBILE_DIR, "modules", "xdt-tapdb", "android", "build.gradle"),
    "utf8",
  );
  if (!/WechatOpenSDK', '2\.0\.5'/.test(iosWechat))
    throw new Error("WechatOpenSDK iOS version changed; update notice policy");
  if (!/com\.tencent\.mm\.opensdk:wechat-sdk-android:6\.8\.38/.test(androidWechat))
    throw new Error("WeChat OpenSDK Android version changed; update notice policy");
  if (!/TapTapSDK\/Core', '4\.10\.5'/.test(iosTap))
    throw new Error("TapTapSDK iOS version changed; update notice policy");
  if (!/com\.taptap\.sdk:tap-core:4\.10\.5/.test(androidTap))
    throw new Error("TapTapSDK Android version changed; update notice policy");
}

function assertProjectPodspecLicenses() {
  const podspecs = [
    "xdt-wechat-login/ios/XdtWechatLogin.podspec",
    "xdt-tapdb/ios/XdtTapdb.podspec",
    "xdt-mobile-realtime-audio/ios/XdtMobileRealtimeAudio.podspec",
    "xdt-ios-app-distribution/ios/XdtIosAppDistribution.podspec",
  ];
  for (const relativePath of podspecs) {
    const file = path.join(MOBILE_DIR, "modules", relativePath);
    const text = fs.readFileSync(file, "utf8");
    if (!/s\.license\s*=\s*\{[^}]*:type\s*=>\s*['\"]Apache-2\.0['\"]/s.test(text)) {
      throw new Error(`project podspec must declare Apache-2.0: ${relativePath}`);
    }
    if (/UNLICENSED/i.test(text)) {
      throw new Error(`project podspec must not declare UNLICENSED: ${relativePath}`);
    }
    if (!/https:\/\/github\.com\/makecindy\/cindy\.git/.test(text)) {
      throw new Error(`project podspec must point to the public source repository: ${relativePath}`);
    }
  }
}

function assertTrackedBinariesRegistered() {
  const binaryExtensions = new Set([
    ".exe",
    ".dll",
    ".dylib",
    ".so",
    ".aar",
    ".jar",
    ".wasm",
    ".ttf",
    ".otf",
    ".woff",
    ".woff2",
  ]);
  const registeredPrefixes = [
    "apps/android-platform-tools-bin/",
    "apps/desktop/native/sqlite-vec/",
    "apps/mobile/assets/fonts/JetBrainsMono-",
    "apps/desktop/native/menubar/BarlowCondensed-",
  ];
  const registeredFiles = new Set([
    "apps/desktop/resources/cindy-updater-runtime/vcruntime140.dll",
    "apps/desktop/resources/cindy-updater-runtime/vcruntime140_1.dll",
    "apps/desktop/native/cindy-updater-runtime/arm64/cindy-updater-runtime/vcruntime140.dll",
    "apps/desktop/native/cindy-updater-runtime/arm64/cindy-updater-runtime/vcruntime140_1.dll",
    "apps/desktop/resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/host-ui/assets/JetBrainsMono-Regular.ttf",
    "packages/agent-net-core/prebuilt/core.wasm",
  ]);
  const files = execFileSync("git", ["ls-files", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const unregistered = files.filter(
    (file) =>
      binaryExtensions.has(path.extname(file).toLowerCase()) &&
      !registeredFiles.has(file) &&
      !registeredPrefixes.some((prefix) => file.startsWith(prefix)),
  );
  if (unregistered.length) {
    throw new Error(
      `tracked binary assets need license registration:\n${unregistered.join("\n")}`,
    );
  }
}

export function assertShippedCargoManifestsRegistered(
  configs = ARTIFACT_CARGO_CONFIGS,
  repoRoot = REPO_ROOT,
) {
  const missing = [];
  for (const [artifact, requiredManifests] of Object.entries(
    REQUIRED_SHIPPED_CARGO_MANIFESTS,
  )) {
    const config = configs[artifact];
    if (
      !config ||
      !Array.isArray(config.targets) ||
      config.targets.length === 0
    ) {
      missing.push(`${artifact}: missing target triples`);
      continue;
    }
    const registered = new Set(
      (config.manifests || []).map((manifest) =>
        path.relative(repoRoot, manifest).split(path.sep).join("/"),
      ),
    );
    for (const relManifest of requiredManifests) {
      if (!registered.has(relManifest)) {
        missing.push(`${artifact}: ${relManifest}`);
      }
      if (!fs.existsSync(path.join(repoRoot, ...relManifest.split("/")))) {
        missing.push(`${artifact}: ${relManifest} (file not found)`);
      }
    }
  }
  if (missing.length) {
    throw new Error(
      `shipped Cargo manifests must be registered for license generation:\n${missing.join("\n")}`,
    );
  }
}

function generateThirdPartyNotices() {
  assertNativeDeclarations();
  assertProjectPodspecLicenses();
  assertTrackedBinariesRegistered();
  assertShippedCargoManifestsRegistered();
  for (const manifest of CARGO_MANIFESTS) {
    if (!fs.existsSync(path.join(path.dirname(manifest), "Cargo.lock"))) {
      throw new Error(
        `${path.relative(REPO_ROOT, manifest)} requires Cargo.lock for deterministic license generation`,
      );
    }
  }

  const projectNpm = collectClosureForSupportedTargets([
    REPO_ROOT,
    ...discoverWorkspaceDirs(),
  ]);
  const desktopWinNpm = mergeClosures(
    collectClosure([DESKTOP_DIR], { os: "win32", cpu: "x64" }),
    collectClosure([DESKTOP_DIR], { os: "win32", cpu: "arm64" }),
  );
  const desktopMacNpm = mergeClosures(
    collectClosure([DESKTOP_DIR], { os: "darwin", cpu: "x64" }),
    collectClosure([DESKTOP_DIR], { os: "darwin", cpu: "arm64" }),
  );
  const desktopLinuxNpm = mergeClosures(
    collectClosure([DESKTOP_DIR], { os: "linux", cpu: "x64", libc: "glibc" }),
    collectClosure([DESKTOP_DIR], { os: "linux", cpu: "arm64", libc: "glibc" }),
  );
  const mobileIosNpm = collectClosure([MOBILE_DIR], { os: "ios", cpu: "arm64" });
  const mobileAndroidNpm = collectClosure([MOBILE_DIR], {
    os: "android",
    cpu: "arm64",
  });
  const desktopWinCargo = collectArtifactCargoClosure("desktop-win");
  const desktopMacCargo = collectArtifactCargoClosure("desktop-macos");
  const desktopLinuxCargo = collectArtifactCargoClosure("desktop-linux");
  const mobileIosCargo = collectArtifactCargoClosure("mobile-ios");
  const mobileAndroidCargo = collectArtifactCargoClosure("mobile-android");

  const apacheText =
    projectNpm.packages.find(
      (component) =>
        component.license === "Apache-2.0" &&
        component.licenseText?.includes("Version 2.0, January 2004"),
    )?.licenseText ||
    "Apache License 2.0: https://www.apache.org/licenses/LICENSE-2.0";

  const artifactDefinitions = {
    "mobile-harmony": buildHarmonyArtifact(apacheText),
    "desktop-win": {
      closure: mergeClosures(desktopWinNpm, desktopWinCargo),
      manual: [
        ...buildDesktopCommonEntries(apacheText, [
          "@img/sharp-win32-x64",
          "@img/sharp-win32-arm64",
        ]),
        ...buildWindowsEntries(),
      ],
      productName: "Cindy desktop application — Windows x64/arm64",
      description: ["Windows x64 与 arm64 桌面安装包的第三方开源组件声明。"],
      notes: [
        "合并 x64 与 arm64 原生可选包及对应 Windows Cargo 目标闭包;包含 Rust/Tauri updater、Windows 原生辅助程序、远程桌面媒体与启动器、Agent-Net 原生模块的运行时 crate 闭包和随包 Android Platform-Tools(win32-arm64 复用 win32-x64 官方包)。",
      ],
    },
    "desktop-macos": {
      closure: mergeClosures(desktopMacNpm, desktopMacCargo),
      manual: [
        ...buildDesktopCommonEntries(apacheText, [
          "@img/sharp-libvips-darwin-x64",
          "@img/sharp-libvips-darwin-arm64",
        ]),
        ...buildMacEntries(),
      ],
      productName: "Cindy desktop application — macOS x64/arm64",
      description: [
        "macOS Intel 与 Apple Silicon 桌面安装包的第三方开源组件声明。",
      ],
      notes: [
        "合并 x64 与 arm64 原生可选包及对应 macOS Cargo 目标闭包(远程桌面媒体服务与 Agent-Net 原生模块);不包含运行时按需下载的 Android Platform-Tools。",
      ],
    },
    "desktop-linux": {
      closure: mergeClosures(desktopLinuxNpm, desktopLinuxCargo),
      manual: buildDesktopCommonEntries(apacheText, [
        "@img/sharp-libvips-linux-x64",
        "@img/sharp-libvips-linux-arm64",
      ]),
      productName: "Cindy desktop application — Linux x64/arm64 glibc",
      description: ["Linux x64 与 arm64 glibc 桌面安装包的第三方开源组件声明。"],
      notes: [
        "合并 x64 与 arm64 原生可选包及对应 Linux glibc Cargo 目标闭包(远程桌面媒体服务与 Agent-Net 原生模块);不包含运行时按需下载的 Android Platform-Tools。",
      ],
    },
    "mobile-ios": {
      closure: mergeClosures(mobileIosNpm, mobileIosCargo),
      manual: buildMobileEntries(apacheText, "ios"),
      productName: "Cindy mobile application — iOS",
      description: ["iOS JS 生产依赖、随包 Rust 原生组件闭包及仓库显式声明的原生 SDK/字体组件。"],
      notes: [
        "包含随包静态链接的 Agent-Net Rust 原生组件(aarch64-apple-ios)Cargo 依赖闭包。",
        "Expo managed 工程的完整 Pod 闭包在构建时生成;本文件不声称替代具体构建产物的 Podfile.lock 审计。",
        "不含只在开发机构建期使用、不随 app 分发的平台可选原生包(其 JS 包自身仍已声明)。",
      ],
    },
    "mobile-android": {
      closure: mergeClosures(mobileAndroidNpm, mobileAndroidCargo),
      manual: buildMobileEntries(apacheText, "android"),
      productName: "Cindy mobile application — Android",
      description: ["Android JS 生产依赖、随包 Rust 原生组件闭包及仓库显式声明的原生 SDK/字体组件。"],
      notes: [
        "包含随包链接的 Agent-Net Rust 原生组件(arm64-v8a/armeabi-v7a/x86/x86_64)Cargo 依赖闭包。",
        "Expo managed 工程的完整 Gradle 闭包在构建时生成;本文件不声称替代具体 APK/AAB 的依赖报告。",
        "不含只在开发机构建期使用、不随 app 分发的平台可选原生包(其 JS 包自身仍已声明)。",
      ],
    },
  };

  for (const [name, artifact] of Object.entries(artifactDefinitions)) {
    auditArtifact(name, artifact.closure, artifact.manual);
  }

  const projectClosure = mergeClosures(
    projectNpm,
    ...Object.values(artifactDefinitions).map((artifact) => artifact.closure),
  );
  const projectManual = mergeComponents(
    ...Object.values(artifactDefinitions).map((artifact) => artifact.manual),
  );
  auditArtifact("project-aggregate", projectClosure, projectManual);

  const windowsUpdaterRuntime = readWindowsUpdaterRuntimeManifest();
  const restrictedManualEntries = [
    {
      ecosystem: "bundled",
      name: "Microsoft Visual C++ Runtime (Windows updater app-local DLLs)",
      version: windowsUpdaterRuntime.version,
      license: "LicenseRef-Microsoft-Visual-Studio-Distributable-Code",
      category: "proprietary",
      url: "https://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution",
      note: formatWindowsUpdaterRuntimeNote(windowsUpdaterRuntime),
      artifacts: ["desktop-win"],
    },
    {
      ecosystem: "bundled",
      name: "Claude Code CLI",
      version: readToolVersion("claude"),
      license: "LicenseRef-Anthropic-Commercial-Terms",
      category: "proprietary",
      url: "https://www.anthropic.com/legal/commercial-terms",
      artifacts: ["desktop-win", "desktop-macos", "desktop-linux"],
    },
    {
      ecosystem: "bundled",
      name: "SenseVoice-Small int8 by FunAudioLLM (runtime-downloaded model)",
      version: "sha256:c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51",
      license: "LicenseRef-FunASR-Model-License-1.1",
      category: "restricted-review-required",
      url: "https://github.com/FunAudioLLM/SenseVoice",
      note: "离线语音识别模型，不随安装包分发，用户开启后从 Cindy CDN 下载。FunASR 模型许可 v1.1 要求保留模型名并注明来源（设置页与帮助文档已注明）；其第 3 条「仅供参考和学习」是否限制商用尚待许可方确认（https://github.com/QwenAudio/SenseVoice/issues/334）。",
      licenseText: readBundledLicense("apps/desktop/src/main/voice-input/local-asr/FUNASR-MODEL-LICENSE.txt"),
      artifacts: ["desktop-win", "desktop-macos", "desktop-linux"],
    },
    {
      ecosystem: "bundled",
      name: "WeChat OpenSDK for iOS",
      version: "2.0.5",
      license: "NOASSERTION",
      category: "restricted-review-required",
      url: "https://developers.weixin.qq.com/doc/oplatform/Mobile_App/Access_Guide/iOS.html",
      note: "上游 CocoaPod 声明为 Copyright 且未提供标准开源许可证；按 docs/legal/wechat-open-sdk-compliance.md 完成条款、隐私披露和用户同意复核。官方合规指南：https://developers.weixin.qq.com/doc/oplatform/Mobile_App/agreement/sdk.html",
      artifacts: ["mobile-ios"],
    },
    {
      ecosystem: "bundled",
      name: "WeChat OpenSDK for Android",
      version: "6.8.38",
      license: "NOASSERTION",
      category: "restricted-review-required",
      url: "https://developers.weixin.qq.com/doc/oplatform/Mobile_App/Access_Guide/Android.html",
      note: "上游 Maven SDK 未提供标准开源许可证；按 docs/legal/wechat-open-sdk-compliance.md 完成条款、隐私披露和用户同意复核。官方合规指南：https://developers.weixin.qq.com/doc/oplatform/Mobile_App/agreement/sdk.html",
      artifacts: ["mobile-android"],
    },
  ];

  function restrictedForArtifact(name, artifact) {
    return mergeComponents(
      artifact.closure.excluded,
      restrictedManualEntries.filter((component) =>
        component.artifacts.includes(name),
      ),
    );
  }

  const restrictedByArtifact = Object.fromEntries(
    Object.entries(artifactDefinitions).map(([name, artifact]) => [
      name,
      restrictedForArtifact(name, artifact),
    ]),
  );
  const restricted = mergeComponents(
    projectClosure.excluded,
    ...Object.values(restrictedByArtifact),
  );

  fs.mkdirSync(SBOM_DIR, { recursive: true });
  const outputs = [];
  for (const [name, artifact] of Object.entries(artifactDefinitions)) {
    outputs.push([
      path.join(NOTICES_DIR, `${name}.txt`),
      buildOutput({
        packages: artifact.closure.packages,
        manualEntries: artifact.manual,
        productName: artifact.productName,
        description: artifact.description,
        coverageNotes: artifact.notes,
      }),
    ]);
    const sbomComponents = mergeComponents(
      artifact.closure.packages,
      artifact.manual,
    );
    outputs.push([
      path.join(SBOM_DIR, `${name}.spdx.json`),
      `${JSON.stringify(buildSpdxDocument(name, sbomComponents), null, 2)}\n`,
    ]);
    outputs.push([
      path.join(NOTICES_DIR, `${name}-restricted.txt`),
      buildRestrictedOutput(restrictedByArtifact[name], artifact.productName),
    ]);
  }

  const desktopCombined = mergeClosures(
    artifactDefinitions["desktop-win"].closure,
    artifactDefinitions["desktop-macos"].closure,
    artifactDefinitions["desktop-linux"].closure,
  );
  const desktopManual = mergeComponents(
    artifactDefinitions["desktop-win"].manual,
    artifactDefinitions["desktop-macos"].manual,
    artifactDefinitions["desktop-linux"].manual,
  );
  const desktopRestricted = mergeComponents(
    restrictedByArtifact["desktop-win"],
    restrictedByArtifact["desktop-macos"],
    restrictedByArtifact["desktop-linux"],
  );
  outputs.push(
    [
      path.join(NOTICES_DIR, "THIRD-PARTY-NOTICES.txt"),
      buildOutput({
        packages: projectClosure.packages,
        manualEntries: projectManual,
        productName: "Cindy project aggregate",
        description: ["全工程各已定义分发产物的第三方开源组件聚合声明。"],
        coverageNotes: [
          "各产物精确范围见 docs/legal/notices/*.txt;受限组件见独立清单。",
        ],
      }),
    ],
    [
      path.join(DESKTOP_DIR, "resources", "THIRD-PARTY-NOTICES.txt"),
      buildOutput({
        packages: desktopCombined.packages,
        manualEntries: desktopManual,
        productName: "Cindy desktop application — all supported platforms",
        description: ["Windows、macOS 与 Linux 桌面产物的保守合并声明。"],
        coverageNotes: [
          "发布包可按 docs/legal/notices/desktop-<platform>.txt 使用平台精确版本。",
        ],
      }),
    ],
    [
      path.join(NOTICES_DIR, "THIRD-PARTY-RESTRICTED.txt"),
      buildRestrictedOutput(restricted),
    ],
    [
      path.join(DESKTOP_DIR, "resources", "THIRD-PARTY-RESTRICTED.txt"),
      buildRestrictedOutput(
        desktopRestricted,
        "Cindy desktop application — all supported platforms",
      ),
    ],
  );

  for (const [target, output] of outputs) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, output, "utf8");
    console.log(
      `written: ${path.relative(REPO_ROOT, target)} (${(output.length / 1024).toFixed(0)} KB)`,
    );
  }

  console.log(`restricted/proprietary components: ${restricted.length}`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entry = fs.realpathSync(path.resolve(process.argv[1]));
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? entry.toLowerCase() === self.toLowerCase()
      : entry === self;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  generateThirdPartyNotices();
}
