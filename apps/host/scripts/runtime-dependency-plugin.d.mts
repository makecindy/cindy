import type { OnResolveArgs, OnResolveResult, Plugin } from 'esbuild';

export function runtimeDependencyPlugin(
  resolvePackage: (args: OnResolveArgs) => OnResolveResult | null | undefined | Promise<OnResolveResult | null | undefined>,
  paths?: { isAbsolute(value: string): boolean },
): Plugin;
