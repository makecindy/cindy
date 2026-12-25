import type { OpenClawConfig } from './config-contracts.js';

let current: OpenClawConfig = {};

export function setBrowserRuntimeConfig(config: OpenClawConfig): void {
  current = config ?? {};
}

export function getRuntimeConfig(): OpenClawConfig {
  return current;
}

export function getRuntimeConfigSnapshot(): OpenClawConfig {
  return current;
}

export function getRuntimeConfigSourceSnapshot(): OpenClawConfig | null {
  return null;
}
