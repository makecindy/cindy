export function resourceCapability(scenario: string, platform?: string): { supported: boolean; reason: string };
export function nativeResourceBinary(root: string, engine: string, platform?: string, arch?: string): { binary: string; available: boolean; target: string };
