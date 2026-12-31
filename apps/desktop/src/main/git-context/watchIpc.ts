import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { requireBoundedString, requireString } from '../utils/ipcValidate.js';
import type { GitContextService } from './GitContextService.js';

export function createGitWatchHandlers(service: GitContextService) {
  type Sender = IpcMainInvokeEvent['sender'];
  const registrations = new WeakMap<Sender, Map<string, Set<string>>>();
  function track(sender: Sender) {
    const existing = registrations.get(sender);
    if (existing) return existing;
    const directories = new Map<string, Set<string>>();
    const release = () => {
      for (const [directory, consumers] of directories) {
        for (const consumer of consumers) void service.unwatch(directory, consumer);
      }
      directories.clear();
    };
    const dispose = subscribeWebContentsEvents(sender,
      ['did-navigate', release],
      ['render-process-gone', release],
      ['destroyed', () => {
        dispose();
        registrations.delete(sender);
        release();
      }, 'once'],
    );
    registrations.set(sender, directories);
    return directories;
  }

  return {
    async watch(event: IpcMainInvokeEvent, workdir: unknown, consumer: unknown) {
      const dir = path.resolve(requireString(workdir, 'workdir'));
      const id = `${event.sender.id}:${requireBoundedString(consumer, 'watch consumer', 128)}`;
      const directories = track(event.sender);
      let consumers = directories.get(dir);
      if (!consumers) directories.set(dir, consumers = new Set());
      consumers.add(id);
      await service.watch(dir, id);
    },
    async unwatch(event: IpcMainInvokeEvent, workdir: unknown, consumer: unknown) {
      const dir = path.resolve(requireString(workdir, 'workdir'));
      const id = `${event.sender.id}:${requireBoundedString(consumer, 'watch consumer', 128)}`;
      const directories = registrations.get(event.sender);
      const consumers = directories?.get(dir);
      if (!consumers?.delete(id)) return;
      if (!consumers.size) directories?.delete(dir);
      await service.unwatch(dir, id);
    },
  };
}
