import type { VitePlugin } from '@electron-forge/plugin-vite';
import type { ForgeListrTask } from '@electron-forge/shared-types';

export function serializeCiVitePackaging(plugin: VitePlugin, enabled: boolean): VitePlugin {
  if (!enabled) return plugin;
  const getHooks = plugin.getHooks.bind(plugin);
  plugin.getHooks = () => {
    const hooks = getHooks();
    if (!Array.isArray(hooks.prePackage) || hooks.prePackage.length !== 1) {
      throw new Error('Unexpected Forge Vite prePackage hook');
    }
    const hook = hooks.prePackage[0];
    hooks.prePackage = [Object.assign(function (this: ForgeListrTask<null>, ...args: Parameters<typeof hook>) {
      const task = this;
      return Reflect.apply(hook, {
        newListr: (tasks: unknown, options: object) => Reflect.apply(task.newListr, task, [tasks, { ...options, concurrent: false }]),
      }, args);
    }, hook)];
    return hooks;
  };
  return plugin;
}
