import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DeviceInfo } from '@cindy/device-link';

const execFileAsync = promisify(execFile);

const GENERIC_OEM_VALUES = new Set([
  'default string',
  'none',
  'not applicable',
  'not specified',
  'n/a',
  'o.e.m.',
  'oem',
  'standard',
  'system manufacturer',
  'system product name',
  'system version',
  'to be filled by o.e.m.',
  'unknown',
]);

// SMBIOS Type 3 chassis types (DMTF DSP0134)
const LAPTOP_CHASSIS_TYPES = new Set([8, 9, 10, 14, 31, 32]);
const TABLET_CHASSIS_TYPES = new Set([30]);
const MINI_PC_CHASSIS_TYPES = new Set([35, 36]);
const AIO_CHASSIS_TYPES = new Set([13]);
const SERVER_CHASSIS_TYPES = new Set([17, 23, 25, 28, 29]);
const DESKTOP_CHASSIS_TYPES = new Set([3, 4, 5, 6, 7, 15, 16]);

let cachedModelLabel: string | null = null;
let modelLabelPromise: Promise<string | null> | null = null;

function normalizeDeviceInfoText(value: string | undefined | null): string | null {
  const cleaned = value?.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 128);
}

function cleanHardwareToken(value: string | undefined | null): string | null {
  const normalized = normalizeDeviceInfoText(value);
  if (!normalized) return null;
  if (GENERIC_OEM_VALUES.has(normalized.toLowerCase())) return null;
  return normalized;
}

export function parseMacProductNameFromIoreg(stdout: string): string | null {
  // Apple Silicon: `"product-name" = <"Mac Studio (M5 Ultra)">`
  const quoted = /"product-name"\s*=\s*<"([^"]+)">/i.exec(stdout)?.[1];
  if (quoted) return cleanHardwareToken(quoted);
  // 兼容极少数纯字符串或十六进制 ASCII 输出
  const plain = /"product-name"\s*=\s*"([^"]+)"/i.exec(stdout)?.[1];
  if (plain) return cleanHardwareToken(plain);
  return null;
}

export function formatMacModelIdentifier(modelId: string): string | null {
  const cleaned = normalizeDeviceInfoText(modelId);
  if (!cleaned) return null;
  if (/^MacBookPro/i.test(cleaned)) return 'MacBook Pro';
  if (/^MacBookAir/i.test(cleaned)) return 'MacBook Air';
  if (/^MacBook/i.test(cleaned)) return 'MacBook';
  if (/^MacStudio/i.test(cleaned)) return 'Mac Studio';
  if (/^Macmini/i.test(cleaned)) return 'Mac mini';
  if (/^iMacPro/i.test(cleaned)) return 'iMac Pro';
  if (/^iMac/i.test(cleaned)) return 'iMac';
  if (/^MacPro/i.test(cleaned)) return 'Mac Pro';
  return null;
}

export function parseMacModelNameFromProfiler(stdout: string): string | null {
  const matched = /^\s*Model Name:\s*(.+)$/m.exec(stdout)?.[1];
  return cleanHardwareToken(matched);
}

function chassisLabelFromCode(codes: readonly number[]): string | null {
  for (const code of codes) {
    if (TABLET_CHASSIS_TYPES.has(code)) return 'Tablet';
    if (LAPTOP_CHASSIS_TYPES.has(code)) return 'Laptop';
    if (MINI_PC_CHASSIS_TYPES.has(code)) return 'Mini PC';
    if (AIO_CHASSIS_TYPES.has(code)) return 'All-in-One';
    if (SERVER_CHASSIS_TYPES.has(code)) return 'Server';
    if (DESKTOP_CHASSIS_TYPES.has(code)) return 'Desktop';
  }
  return null;
}

function modelAlreadyImpliesFormFactor(label: string): boolean {
  return /\b(laptop|notebook|thinkpad|surface|book|xps|zenbook|vivobook|spectre|envy|elitebook|probook|latitude|inspiron|gram|matebook|magicbook|yoga|ideapad|legion|rog ally|ally|steam deck|claw|ayaneo|gpd|mini pc|nuc|beelink|minisforum|all-in-one|aio|tablet|tower|workstation|server|poweredge|proliant|vmware|virtualbox|virtual|kvm|qemu|hyper-v|parallels|ec2|cloud)\b/i.test(
    label,
  );
}

export function formatWindowsModelLabel(input: {
  manufacturer?: string | null;
  model?: string | null;
  chassisTypes?: readonly number[];
}): string | null {
  const manufacturer = cleanHardwareToken(input.manufacturer)?.replace(
    /\s+(inc\.?|corp\.?|corporation|co\.,?\s*ltd\.?|ltd\.?|llc)$/i,
    '',
  ).trim() || null;
  const model = cleanHardwareToken(input.model);
  const chassis = chassisLabelFromCode(input.chassisTypes ?? []);

  let primary: string | null = null;
  if (model && manufacturer) {
    const modelLower = model.toLowerCase();
    const vendorWord = manufacturer.split(/\s+/)[0]?.toLowerCase() ?? '';
    primary = vendorWord && modelLower.includes(vendorWord) ? model : `${manufacturer} ${model}`.trim();
  } else {
    primary = model || manufacturer;
  }

  if (primary) {
    if (chassis && !modelAlreadyImpliesFormFactor(primary)) {
      return normalizeDeviceInfoText(`${primary} · ${chassis}`);
    }
    return normalizeDeviceInfoText(primary);
  }
  return chassis ? normalizeDeviceInfoText(`Windows ${chassis}`) : null;
}

function parseOsRelease(content: string | null | undefined): {
  id: string | null;
  idLike: string | null;
  prettyName: string | null;
} {
  if (!content) return { id: null, idLike: null, prettyName: null };
  const readKey = (key: string): string | null => {
    const m = new RegExp(`^${key}=(.+)$`, 'm').exec(content);
    if (!m) return null;
    return normalizeDeviceInfoText(m[1].trim().replace(/^["']|["']$/g, ''));
  };
  return {
    id: readKey('ID')?.toLowerCase() ?? null,
    idLike: readKey('ID_LIKE')?.toLowerCase() ?? null,
    prettyName: readKey('PRETTY_NAME') || readKey('NAME'),
  };
}

function detectLinuxCloudOrVmVendor(vendor: string | null, product: string | null): string | null {
  const combined = `${vendor ?? ''} ${product ?? ''}`;
  if (/tencent/i.test(combined)) return 'Tencent Cloud';
  if (/alibaba|aliyun/i.test(combined)) return 'Alibaba Cloud';
  if (/amazon|ec2/i.test(combined)) return 'AWS EC2';
  if (/google/i.test(combined)) return 'Google Cloud';
  if (/microsoft corporation/i.test(vendor ?? '') && /virtual/i.test(product ?? '')) return 'Azure VM';
  if (/digitalocean/i.test(combined)) return 'DigitalOcean';
  if (/hetzner/i.test(combined)) return 'Hetzner';
  if (/orbstack/i.test(combined)) return 'OrbStack';
  if (/parallels/i.test(combined)) return 'Parallels VM';
  if (/vmware/i.test(combined)) return 'VMware';
  if (/virtualbox|innotek/i.test(combined)) return 'VirtualBox';
  if (/\b(qemu|kvm|bochs)\b/i.test(combined)) return 'KVM';
  return null;
}

export function formatLinuxModelLabel(input: {
  osRelease?: string | null;
  deviceTreeModel?: string | null;
  productName?: string | null;
  sysVendor?: string | null;
  chassisType?: number | null;
  procVersion?: string | null;
  isContainer?: boolean;
  isSynology?: boolean;
  isQnap?: boolean;
}): string | null {
  const { id, prettyName } = parseOsRelease(input.osRelease);
  const dtModel = cleanHardwareToken(input.deviceTreeModel);
  const product = cleanHardwareToken(input.productName);
  const vendor = cleanHardwareToken(input.sysVendor);
  const distro = prettyName ? prettyName.replace(/\s+\([^)]+\)$/, '').trim() : null;
  const parts: string[] = [];

  // 1. 高辨识度专属硬件 / 系统优先
  if (dtModel && /raspberry\s*pi/i.test(dtModel)) {
    parts.push(dtModel.replace(/\s+Rev\s+[\d.]+$/i, '').trim());
  } else if (
    input.isSynology ||
    id === 'synology' ||
    /synology|diskstation|rackstation/i.test(`${distro ?? ''} ${product ?? ''} ${vendor ?? ''}`)
  ) {
    parts.push('Synology NAS');
  } else if (input.isQnap || /qnap/i.test(`${distro ?? ''} ${product ?? ''} ${vendor ?? ''}`)) {
    parts.push('QNAP NAS');
  } else if (/\b(truenas|unraid|fnos|trim|openmediavault)\b/i.test(`${id ?? ''} ${distro ?? ''}`)) {
    parts.push(distro ? `${distro} NAS` : 'NAS');
  } else if (
    id === 'steamos' ||
    (/valve/i.test(vendor ?? '') && /\b(jupiter|galileo|steam\s*deck)\b/i.test(product ?? ''))
  ) {
    parts.push('Steam Deck');
  } else if (dtModel) {
    parts.push(dtModel);
  }

  // 2. 发行版名（如 Ubuntu 24.04 / Arch Linux / Debian 12 / Fedora / NixOS / Alpine）
  if (distro && !parts.some((p) => p.toLowerCase().includes(distro.toLowerCase()))) {
    parts.push(distro);
  }

  // 3. 环境 / 形态补充（容器、WSL、云/虚拟化或物理形态）
  if (input.isContainer) {
    parts.push('Docker');
  } else if (/microsoft|wsl/i.test(input.procVersion ?? '')) {
    parts.push('WSL');
  } else {
    const cloudOrVm = detectLinuxCloudOrVmVendor(vendor, product);
    if (cloudOrVm) {
      parts.push(cloudOrVm);
    } else if (parts.length <= 1) {
      const chassis =
        input.chassisType != null && Number.isFinite(input.chassisType)
          ? chassisLabelFromCode([input.chassisType])
          : null;
      if (product && !parts.some((p) => p.toLowerCase().includes(product.toLowerCase()))) {
        parts.push(product);
      } else if (chassis) {
        parts.push(chassis);
      }
    }
  }

  return parts.length > 0 ? normalizeDeviceInfoText(parts.join(' · ')) : null;
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function detectMacModelLabel(): Promise<string | null> {
  const probe = {
    timeout: 1_500,
    maxBuffer: 256 * 1024,
    killSignal: 'SIGKILL' as const,
    env: { ...process.env, LC_ALL: 'C' },
  };
  try {
    // `-w 0` 禁用管道模式下的 80 列截断，避免缩进较深的 product-name 被截断成 `...$`
    const { stdout } = await execFileAsync(
      '/usr/sbin/ioreg',
      ['-r', '-n', 'product', '-d', '1', '-w', '0'],
      probe,
    );
    const productName = parseMacProductNameFromIoreg(stdout);
    if (productName) return productName;
  } catch {
    // Fall through to sysctl / system_profiler.
  }

  let hwModel: string | null = null;
  try {
    const { stdout } = await execFileAsync('/usr/sbin/sysctl', ['-n', 'hw.model'], probe);
    hwModel = normalizeDeviceInfoText(stdout);
    const formatted = hwModel ? formatMacModelIdentifier(hwModel) : null;
    if (formatted) return formatted;
  } catch {
    // Fall through to system_profiler.
  }

  try {
    const { stdout } = await execFileAsync('/usr/sbin/system_profiler', ['SPHardwareDataType'], {
      ...probe,
      timeout: 2_500,
    });
    const profilerName = parseMacModelNameFromProfiler(stdout);
    if (profilerName) return profilerName;
  } catch {
    // Fall back to raw hw.model if available.
  }

  return hwModel;
}

async function detectWindowsModelLabel(): Promise<string | null> {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershellExe = path.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const regExe = path.join(systemRoot, 'System32', 'reg.exe');
  const script =
    "$cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue; " +
    "$en = Get-CimInstance Win32_SystemEnclosure -ErrorAction SilentlyContinue | Select-Object -First 1; " +
    "[PSCustomObject]@{ Manufacturer = $cs.Manufacturer; Model = $cs.Model; ChassisTypes = @($en.ChassisTypes) } | ConvertTo-Json -Compress";
  try {
    const { stdout } = await execFileAsync(
      powershellExe,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 2_000, maxBuffer: 64 * 1024, killSignal: 'SIGKILL', windowsHide: true },
    );
    const parsed = JSON.parse(stdout.trim()) as {
      Manufacturer?: string;
      Model?: string;
      ChassisTypes?: number | number[];
    };
    const chassisTypes = Array.isArray(parsed.ChassisTypes)
      ? parsed.ChassisTypes.filter((n): n is number => typeof n === 'number')
      : typeof parsed.ChassisTypes === 'number'
        ? [parsed.ChassisTypes]
        : [];
    const label = formatWindowsModelLabel({
      manufacturer: parsed.Manufacturer,
      model: parsed.Model,
      chassisTypes,
    });
    if (label) return label;
  } catch {
    // Fall back to registry BIOS keys.
  }

  try {
    const { stdout } = await execFileAsync(
      regExe,
      ['query', 'HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS'],
      { timeout: 1_500, maxBuffer: 64 * 1024, killSignal: 'SIGKILL', windowsHide: true },
    );
    const manufacturer = /SystemManufacturer\s+REG_SZ\s+(.+)/i.exec(stdout)?.[1];
    const model = /SystemProductName\s+REG_SZ\s+(.+)/i.exec(stdout)?.[1];
    return formatWindowsModelLabel({ manufacturer, model });
  } catch {
    return null;
  }
}

async function detectLinuxModelLabel(): Promise<string | null> {
  const [
    osRelease,
    deviceTreeModel,
    productName,
    sysVendor,
    chassisRaw,
    procVersion,
    dockerEnv,
    cgroup,
    synoInfo,
    qnapConf,
  ] = await Promise.all([
    readTextIfExists('/etc/os-release'),
    readTextIfExists('/proc/device-tree/model'),
    readTextIfExists('/sys/class/dmi/id/product_name'),
    readTextIfExists('/sys/class/dmi/id/sys_vendor'),
    readTextIfExists('/sys/class/dmi/id/chassis_type'),
    readTextIfExists('/proc/version'),
    fileExists('/.dockerenv'),
    readTextIfExists('/proc/1/cgroup'),
    fileExists('/etc/synoinfo.conf'),
    fileExists('/etc/config/uLinux.conf'),
  ]);
  const chassisType = chassisRaw ? Number.parseInt(chassisRaw.trim(), 10) : null;
  const isContainer =
    dockerEnv ||
    Boolean(cgroup && /(docker|containerd|kubepods|podman|lxc)/i.test(cgroup));
  return formatLinuxModelLabel({
    osRelease,
    deviceTreeModel,
    productName,
    sysVendor,
    chassisType: Number.isFinite(chassisType) ? chassisType : null,
    procVersion,
    isContainer,
    isSynology: synoInfo,
    isQnap: qnapConf,
  });
}

export async function detectDeviceModelLabel(): Promise<string | null> {
  try {
    if (process.platform === 'darwin') return await detectMacModelLabel();
    if (process.platform === 'win32') return await detectWindowsModelLabel();
    if (process.platform === 'linux') return await detectLinuxModelLabel();
    return null;
  } catch {
    return null;
  }
}

export function warmDeviceModelLabel(): Promise<string | null> {
  if (!modelLabelPromise) {
    modelLabelPromise = detectDeviceModelLabel()
      .then((label) => {
        cachedModelLabel = label;
        return label;
      })
      .catch(() => null);
  }
  return modelLabelPromise;
}

export function __resetCachedDeviceModelLabelForTests(): void {
  cachedModelLabel = null;
  modelLabelPromise = null;
}

export function buildDeviceInfo(
  systemVersion: string,
  options?: { modelLabel?: string | null },
): DeviceInfo {
  const info: DeviceInfo = {};
  const cpuLabel = normalizeDeviceInfoText(os.cpus()[0]?.model);
  if (cpuLabel) info.cpuLabel = cpuLabel;

  const memoryGb = Math.round(os.totalmem() / 1024 ** 3);
  if (Number.isFinite(memoryGb) && memoryGb > 0) info.memoryGb = memoryGb;

  const osVersion = normalizeDeviceInfoText(systemVersion);
  if (osVersion) info.osVersion = osVersion;

  const modelLabel = normalizeDeviceInfoText(
    options && 'modelLabel' in options ? options.modelLabel : cachedModelLabel,
  );
  if (modelLabel) info.modelLabel = modelLabel;

  return info;
}
