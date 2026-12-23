import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { assembleHostFamilies } from './manifest.js';
import { pluginAuthorFamily, type HostPluginAuthorAssemblyPorts } from './plugin-author.js';

const id = 'transfer-1';
const status = (uploadId: string) => ({ progress: { transferId: id, uploadId, stage: 'uploading' } });
const ownerIngress = { isOwnerCurrent: () => true, isOwnerBoundaryPending: () => false };

function statusBinding(sources: object, channel = 'plugin-publisher:status') {
  const ctx = testAssemblyContext({ ownerIngress, ...sources });
  return assembleHostFamilies([pluginAuthorFamily], ctx)['plugin-author'][channel];
}

function request() {
  const platformReads: string[][] = [];
  const context = {
    owner: { dataOwnerId: 'A', ownerGeneration: 1 },
    signal: new AbortController().signal,
    platformClient: {
      async readPluginTransfer(method: string, transferId: string) {
        platformReads.push([method, transferId]);
        return { result: status('from-platform'), isAvailable: () => true };
      },
    },
  } as unknown as HostIpcHandlerContext;
  return { context, platformReads };
}

function executor(reads: string[][]): HostPluginAuthorAssemblyPorts['transfers'] {
  return {
    owns: method => method === 'plugin.publisherStatus',
    async readTransfer(method, transferId) {
      reads.push([method, transferId]);
      return { result: status('from-executor'), isAvailable: () => true };
    },
  };
}

for (const [name, sources] of [
  ['the whole plugin author port', {}],
  ['the transfer executor', { pluginAuthor: {} }],
] as const) {
  test(`status reads use the platform client without ${name}`, async () => {
    const read = statusBinding(sources);
    const { context, platformReads } = request();
    assert.deepEqual(await read([id], context), status('from-platform'));
    assert.deepEqual(platformReads, [['plugin.publisherStatus', id]]);
  });
}

test('status reads use the provided transfer executor instead of the platform client', async () => {
  const reads: string[][] = [];
  const read = statusBinding({ pluginAuthor: { transfers: executor(reads) } });
  const { context, platformReads } = request();
  assert.deepEqual(await read([id], context), status('from-executor'));
  assert.deepEqual(reads, [['plugin.publisherStatus', id]]);
  assert.deepEqual(platformReads, []);
});

test('status reads pick up a transfer executor attached after assembly', async () => {
  const reads: string[][] = [];
  const pluginAuthor: Partial<HostPluginAuthorAssemblyPorts> = {};
  const read = statusBinding({ pluginAuthor });
  pluginAuthor.transfers = executor(reads);
  const { context, platformReads } = request();
  assert.deepEqual(await read([id], context), status('from-executor'));
  assert.deepEqual(reads, [['plugin.publisherStatus', id]]);
  assert.deepEqual(platformReads, []);
});

test('contribution status keeps the platform client while the attached executor only owns publisher transfers', async () => {
  const reads: string[][] = [];
  const platformReads: string[][] = [];
  const contribution = { localId: id, stage: 'prepared', errorCode: null, operation: null,
    prepared: { preparedId: id, instanceId: 'instance', pluginId: null, ghostId: 'g', name: 'n',
      description: '', version: '1.0.0', sha256: 'a'.repeat(64), sizeBytes: 1, expiresAt: 'now' } };
  const read = statusBinding({ pluginAuthor: { transfers: executor(reads) } }, 'plugin-contributions:status');
  const context = {
    owner: { dataOwnerId: 'A', ownerGeneration: 1 },
    signal: new AbortController().signal,
    platformClient: {
      async readPluginTransfer(method: string, transferId: string) {
        platformReads.push([method, transferId]);
        return { result: contribution, isAvailable: () => true };
      },
    },
  } as unknown as HostIpcHandlerContext;
  assert.deepEqual(await read([id], context), contribution);
  assert.deepEqual(reads, []);
  assert.deepEqual(platformReads, [['plugin.contributionStatus', id]]);
});
