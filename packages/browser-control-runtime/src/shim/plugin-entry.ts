export type OpenClawPluginService = {
  start?(): void | Promise<void>;
  stop?(): void | Promise<void>;
  [key: string]: unknown;
};
