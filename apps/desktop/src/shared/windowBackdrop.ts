export const WINDOWS_BACKDROP_MATERIALS = ['acrylic', 'mica', 'tabbed', 'none'] as const;

export type WindowsBackdropMaterial = (typeof WINDOWS_BACKDROP_MATERIALS)[number];

// BEGIN GENERATED DS-8: window-backing
export const CINDY_ACRYLIC_WINDOW_BACKING = {
  light: 'rgba(238, 238, 233, 0.85)',
  dark: 'rgba(5, 5, 5, 0.85)',
} as const;
// END GENERATED DS-8: window-backing

export const WINDOW_BACKDROP_MATERIAL_CHANGED_CHANNEL =
  'window-backdrop-material:changed';
export const SOFTWARE_COMPOSITING_CHANGED = 'software-compositing:changed';

const WINDOW_BACKDROP_MATERIAL_ARGUMENT = '--cindy-window-backdrop-material=';
const ATTACHED_THEME_MODE_ARGUMENT = '--cindy-attached-theme-mode=';
const GPU_FALLBACK_ARGUMENT = '--cindy-gpu-fallback=1';

export function isWindowsBackdropMaterial(value: string): value is WindowsBackdropMaterial {
  return WINDOWS_BACKDROP_MATERIALS.some((material) => material === value);
}

export function createWindowBackdropMaterialArgument(material: WindowsBackdropMaterial): string {
  return `${WINDOW_BACKDROP_MATERIAL_ARGUMENT}${material}`;
}

export function createAttachedThemeModeArgument(mode: 'light' | 'dark'): string {
  return `${ATTACHED_THEME_MODE_ARGUMENT}${mode}`;
}

export function readAttachedThemeModeFromArgv(argv: readonly string[]): 'light' | 'dark' | undefined {
  const value = argv.findLast(arg => arg.startsWith(ATTACHED_THEME_MODE_ARGUMENT))?.slice(ATTACHED_THEME_MODE_ARGUMENT.length);
  return value === 'dark' || value === 'light' ? value : undefined;
}

export function createGpuFallbackArgument(): string {
  return GPU_FALLBACK_ARGUMENT;
}

export function readGpuFallbackFromArgv(argv: readonly string[]): boolean {
  return argv.includes(GPU_FALLBACK_ARGUMENT);
}

export function readWindowBackdropMaterialFromArgv(
  argv: readonly string[],
): WindowsBackdropMaterial {
  for (let index = argv.length - 1; index >= 0; index -= 1) {
    const argument = argv[index];
    if (!argument?.startsWith(WINDOW_BACKDROP_MATERIAL_ARGUMENT)) continue;
    const raw = argument.slice(WINDOW_BACKDROP_MATERIAL_ARGUMENT.length);
    return isWindowsBackdropMaterial(raw) ? raw : 'none';
  }
  return 'none';
}
