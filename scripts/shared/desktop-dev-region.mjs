import os from "node:os";
import path from "node:path";

export const DESKTOP_DEV_REGIONS = Object.freeze(["cn", "global", "dev"]);

export const DESKTOP_USER_DATA_DIR_NAME_BY_REGION = Object.freeze({
  cn: "Cindy",
  global: "CindyGlobal",
  dev: "CindyDev",
});

export function desktopUserDataDirNameForRegion(region = "global") {
  if (!DESKTOP_DEV_REGIONS.includes(region)) {
    throw new Error(
      `invalid desktop dev region: ${region}; expected cn, global or dev`,
    );
  }
  return DESKTOP_USER_DATA_DIR_NAME_BY_REGION[region];
}

export function desktopUserDataDirForRegion(
  region = "global",
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
) {
  const dirName = desktopUserDataDirNameForRegion(region);
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  switch (platform) {
    case "darwin":
      return pathImpl.join(homeDir, "Library", "Application Support", dirName);
    case "win32":
      return pathImpl.join(
        env.APPDATA || pathImpl.join(homeDir, "AppData", "Roaming"),
        dirName,
      );
    case "linux":
      return pathImpl.join(
        env.XDG_CONFIG_HOME || pathImpl.join(homeDir, ".config"),
        dirName,
      );
    default:
      throw new Error(`unsupported platform: ${platform}`);
  }
}

export function resolveDesktopDevRegion(argv, env = process.env) {
  let cliRegion;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    let value;
    if (arg === "--region") {
      value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--region requires a value: cn, global or dev");
      }
      index += 1;
    } else if (arg.startsWith("--region=")) {
      value = arg.slice("--region=".length);
      if (!value)
        throw new Error("--region requires a value: cn, global or dev");
    } else {
      continue;
    }

    if (cliRegion !== undefined) {
      throw new Error("--region may only be specified once");
    }
    cliRegion = value;
  }

  const region = (cliRegion ?? env.CINDY_AUTH_REGION?.trim()) || "global";
  if (!DESKTOP_DEV_REGIONS.includes(region)) {
    throw new Error(
      `invalid desktop dev region: ${region}; expected cn, global or dev`,
    );
  }
  return region;
}

export function stripDesktopDevRegionArgs(argv) {
  const result = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--region" || arg === "--endpoints-file") {
      index += 1;
      continue;
    }
    if (arg.startsWith("--region=") || arg.startsWith("--endpoints-file=")) continue;
    result.push(arg);
  }
  return result;
}

const ELECTRON_FORGE_COMMAND_RE = /^electron-forge(?:\.(?:cmd|exe|ps1|js|mjs|cjs))?$/i;

function isElectronForgeCommand(command) {
  if (typeof command !== "string" || !command) return false;
  return ELECTRON_FORGE_COMMAND_RE.test(path.basename(command.replace(/\\/g, "/")));
}

export function normalizeElectronForgeStartArgs(command, argv) {
  const args = stripDesktopDevRegionArgs(argv);
  if (!isElectronForgeCommand(command) || args[0] !== "start") {
    return args;
  }
  const stripped = args.filter((arg) => arg !== "--build-once");
  const separatorIndex = stripped.indexOf("--");
  if (separatorIndex === -1) return stripped;

  let afterDuplicates = separatorIndex + 1;
  while (stripped[afterDuplicates] === "--") {
    afterDuplicates += 1;
  }
  if (afterDuplicates === separatorIndex + 1) return stripped;
  return [
    ...stripped.slice(0, separatorIndex + 1),
    ...stripped.slice(afterDuplicates),
  ];
}

export function resolveDesktopDevStartupConfig({
  argv,
  env = process.env,
  mode = "remote",
}) {
  const region = resolveDesktopDevRegion(argv, env);
  const endpointsCdn =
    argv.includes("--endpoints-cdn") || env.XDT_ENDPOINTS_CDN === "1";
  let explicitFile;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg !== "--endpoints-file" && !arg.startsWith("--endpoints-file=")) continue;
    const value = arg === "--endpoints-file" ? argv[++index] : arg.slice("--endpoints-file=".length);
    if (!value?.trim() || value.startsWith("--")) throw new Error("--endpoints-file requires a file path");
    if (explicitFile !== undefined) throw new Error("--endpoints-file may only be specified once");
    explicitFile = value;
  }
  if (explicitFile && mode !== "remote") throw new Error("--endpoints-file only supports remote dev");
  if (explicitFile && endpointsCdn) throw new Error("--endpoints-file cannot be combined with CDN endpoints");
  const endpointManifestFile = explicitFile ?? (
    mode === "remote"
      ? endpointsCdn
        ? undefined
        : `config/${{ cn: "endpoint.json", global: "endpoint.global.json", dev: "endpoint.dev.json" }[region]}`
      : env.XDT_ENDPOINT_MANIFEST_FILE?.trim() || undefined);
  return { region, endpointsCdn, endpointManifestFile };
}

export function applyDesktopDevStartupConfig(options) {
  const config = resolveDesktopDevStartupConfig(options);
  const env = options.env ?? process.env;
  if (options.argv.includes("--build-once")) env.CINDY_DEV_BUILD_ONCE = "1";
  env.CINDY_AUTH_REGION = config.region;
  env.VITE_CINDY_AUTH_REGION = config.region;
  if (config.endpointsCdn) env.XDT_ENDPOINTS_CDN = "1";
  if (config.endpointManifestFile) {
    env.XDT_ENDPOINT_MANIFEST_FILE = config.endpointManifestFile;
  } else if (options.mode !== "local") {
    delete env.XDT_ENDPOINT_MANIFEST_FILE;
  }
  return config;
}
