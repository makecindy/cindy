import { dirname, join } from 'node:path';
import { extractMobileDevRegionArgs, MOBILE_DEV_REGIONS } from './mobile-dev-region.mjs';

export const MOBILE_XCODE_REGIONS = MOBILE_DEV_REGIONS;

export function parseMobileXcodeArgs(argv) {
  const { region, passthrough } = extractMobileDevRegionArgs(argv);
  const help = passthrough.some((arg) => arg === '--help' || arg === '-h');
  const unknown = passthrough.filter((arg) => arg !== '--help' && arg !== '-h');
  if (unknown.length) throw new Error(`未知参数: ${unknown[0]}`);
  return { help, region };
}

export function updateMobileXcodeEnvContent(content, values) {
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  let lines = content ? content.split(/\r?\n/) : [];

  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
    let replaced = false;
    lines = lines.filter((line) => {
      if (!pattern.test(line)) return true;
      if (replaced) return false;
      replaced = true;
      return true;
    }).map((line) => {
      if (!pattern.test(line)) return line;
      return `${key}=${value}`;
    });
    if (!replaced) lines.push(`${key}=${value}`);
  }

  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return `${lines.join(newline)}${newline}`;
}

export function selectMobileXcodeWorkspace(iosDir, entries) {
  const candidates = entries
    .filter((entry) => entry.endsWith('.xcworkspace') && entry !== 'Pods.xcworkspace')
    .sort();
  if (candidates.length === 0) {
    throw new Error(`prebuild 后未在 ${iosDir} 找到 app .xcworkspace`);
  }
  if (candidates.length > 1) {
    throw new Error(`在 ${iosDir} 找到多个 app workspace，无法确定要打开哪个: ${candidates.join(', ')}`);
  }
  return join(iosDir, candidates[0]);
}

export function mobileXcodeGeneratedDir(workspacePath) {
  return dirname(workspacePath);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
