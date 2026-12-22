export type LazyPluginServiceHandle = {
  dispose?: () => void | Promise<void>;
  [key: string]: unknown;
};

export function startLazyPluginServiceModule(): LazyPluginServiceHandle {
  return {};
}
