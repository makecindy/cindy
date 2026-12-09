export interface MigrationRuntimeConfig {
  drizzleDir: string;
  isPackaged: boolean;
}

let config: MigrationRuntimeConfig | null = null;

export function configureMigrationRuntime(next: MigrationRuntimeConfig): void {
  config = next;
}

export function getMigrationRuntimeConfig(): MigrationRuntimeConfig {
  if (!config) {
    throw new Error(
      'migration runtime is not configured; call configureMigrationRuntime() during startup',
    );
  }
  return config;
}
