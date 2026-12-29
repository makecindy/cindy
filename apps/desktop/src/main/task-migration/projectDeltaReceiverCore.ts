import type { MigrationFile, ProjectCopyRequest, TaskMigrationView } from '@cindy/device-link';
import { projectFiles, type ProjectPullPorts, type ProjectInbox } from './projectBatchCore.js';
import { projectDeltaMask, receiveProjectDelta } from './projectDeltaCore.js';
import type { createProjectPullReceiver } from './projectPullReceiverCore.js';
import { reconcileProject, type ProjectDemand, type ProjectReceiver, type readProjectOffer } from './projectTransferCore.js';

type Bundle = Awaited<ReturnType<typeof readProjectOffer>>;
export interface DeferredProject {
  token: string;
  file: MigrationFile;
}

export async function receiveChangedProject(input: {
  sourceDevice: string;
  directory: string;
  target: string;
  pins: Map<string, string>;
  transfer: DeferredProject;
  bundle: Bundle;
  receiver: ProjectReceiver;
  keep: boolean;
  inbox: ProjectInbox;
  pull: ProjectPullPorts;
  receive: ReturnType<typeof createProjectPullReceiver>;
  current(): boolean;
  request(request: ProjectCopyRequest, path?: (path: 'direct' | 'relay') => void): Promise<TaskMigrationView>;
}) {
  const { receiver, transfer, bundle, target } = input;
  const { token, file } = transfer;
  const deltas: NonNullable<ProjectReceiver['deltas']> = new Map();
  const downloaded = new Set<MigrationFile>();
  const pulled = await input.receive({
    owner: receiver.db, device: input.sourceDevice, token, file, source: bundle.trees[0].source,
    cached: bundle, directory: input.directory, inbox: input.inbox, pull: input.pull,
    check: receiver.check, current: input.current, take: receiver.receive,
    read: async (ticket, offset, path) =>
      (await input.request({ action: 'project-read', token, ticket, offset }, path)).projectBlock,
    async select(copy) {
      if (input.keep) {
        const demand: ProjectDemand = { full: downloaded, partial: new Map() };
        const plan = await reconcileProject(copy, target, { ...receiver, demand }, undefined, input.pins);
        if (plan.repositoryConflict) throw new Error('MIGRATION_WORKSPACE_CHANGED');
        for (const [index, tree] of copy.trees.entries()) {
          const missing = demand.partial.get(tree.archive);
          if (!missing) continue;
          receiver.check();
          const mask = projectDeltaMask(tree.snapshot, missing);
          const reply = await input.request({ action: 'project-delta', token, tree: index, mask });
          receiver.check();
          const delta = receiveProjectDelta(tree.snapshot, mask, reply.projectDeltaArchive);
          deltas.set(tree.archive, delta);
          downloaded.add(delta.file);
        }
      } else {
        for (const part of projectFiles(copy)) if (part) downloaded.add(part);
      }
      return [...downloaded];
    },
  });
  const local: ProjectReceiver = {
    ...receiver, deltas,
    receive(part, destination) {
      if (!downloaded.has(part)) throw new Error('MIGRATION_WORKSPACE_CHANGED');
      return receiver.receive(part, destination);
    },
  };
  return { ...pulled, downloaded, receiver: local };
}
