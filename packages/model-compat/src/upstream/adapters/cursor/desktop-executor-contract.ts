export interface DesktopExecutorConfig {
  computerUseCommand?: string;
  recordScreenCommand?: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}
