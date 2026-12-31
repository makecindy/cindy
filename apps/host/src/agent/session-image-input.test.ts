import test from 'node:test';
import assert from 'node:assert/strict';
import type { Session } from '@cindy/maker-core';
import type { Catalog as ProviderCatalog } from '@cindy/model-providers';
import { createHostMakerLifecycleHooks } from './runtime.js';
import { createInputQueue } from './input-queue.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { clearSessionProvider, getSessionProvider, hasSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { assertPreSendLocalCodexImageInput, type LocalCodexImageInputSessionRow } from '../../../desktop/src/main/maker-host/sessionImageInputCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createModelImageInputUnsupportedError, isModelImageInputUnsupportedError } from '../../../desktop/src/shared/inputError.js';

function makeCatalog(): ProviderCatalog {
  return {
    version: '1',
    providers: [
      {
        id: 'xd',
        name: 'Cindy',
        source: 'builtin',
        agents: ['claude-code', 'codex', 'pi'],
        auth: { method: 'apiKey' },
        routing: {},
        models: {
          'claude-code': [
            {
              id: 'deepseek/deepseek-v4-pro',
              name: 'DeepSeek V4 Pro',
              contextWindow: 1_048_576,
              efforts: [],
              defaultEffort: null,
              status: 'active',
              supportsImageInput: false,
            },
            {
              id: 'claude-sonnet-4-6',
              name: 'Claude Sonnet 4.6',
              contextWindow: 200_000,
              efforts: [],
              defaultEffort: null,
              status: 'active',
              supportsImageInput: true,
            },
          ],
          codex: [
            {
              id: 'deepseek/deepseek-v4-pro',
              name: 'DeepSeek V4 Pro',
              contextWindow: 1_048_576,
              efforts: [],
              defaultEffort: null,
              status: 'active',
              supportsImageInput: false,
            },
          ],
        },
      },
    ],
  };
}

test('createHostMakerLifecycleHooks blocks image input on non-vision CC and Codex models', (t) => {
  const sessionId = 'host-image-guard-test';
  setSessionProvider(sessionId, 'xd');
  t.after(() => clearSessionProvider(sessionId));

  const hooks = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0],
    {
      readSessionForRun: undefined,
      modelContext: {
        getSelectableCatalog: () => makeCatalog(),
        resolveContextProviderId: () => 'xd',
      },
    },
  );

  const imageMessage = {
    type: 'user' as const,
    content: [
      { type: 'text' as const, text: 'describe this' },
      { type: 'image' as const, path: '/tmp/sample.png' },
    ],
  };

  for (const agentKind of ['claude-code', 'codex'] as const) {
    const fakeSession = {
      id: sessionId,
      agentKind,
      model: 'deepseek/deepseek-v4-pro',
      agentDeviceId: null,
    } as unknown as Session;
    assert.throws(
      () => hooks.assertUserInputSupported?.(fakeSession, imageMessage),
      /\[MODEL_IMAGE_INPUT_UNSUPPORTED\]/,
    );
  }

  const visionSession = {
    id: sessionId,
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-6',
    agentDeviceId: null,
  } as unknown as Session;
  assert.doesNotThrow(() => hooks.assertUserInputSupported?.(visionSession, imageMessage));
});

test('Host input queue rejects text-only Codex images before attachment preparation and enqueue across local, web, and mobile clients', async (t) => {
  const sid = 'host-codex-presend-test';
  let catalog = makeCatalog();
  let row: LocalCodexImageInputSessionRow = {
    source: 'desktop',
    status: 'active',
    agentKind: 'codex',
    model: 'deepseek/deepseek-v4-pro',
    providerId: 'xd',
  };
  let pendingSwitch = false;
  let modelGroupBound = false;
  let preparedAttachments = 0;

  const maker = createFakeMaker();
  const queue = createInputQueue({
    getMaker: () => maker,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id: string) => ({
      id,
      ...row,
      workingDir: '/tmp',
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
    persistMessage: async () => {},
    readAuthorizationHistory: async () => [],
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish() {} },
    prepareAttachments: async () => {
      preparedAttachments += 1;
      return { files: [], cleanup: async () => {} };
    },
    assertPreSendCodexImageInput: (sessionId: string, requestedRoute: unknown) =>
      assertPreSendLocalCodexImageInput(sessionId, requestedRoute, {
        readSessionRow: async () => row,
        isSharedTaskActive: () => false,
        getRuntimeControlSnapshot: () => ({ pending: false, generation: 1 }),
        hasPendingAgentSwitch: () => pendingSwitch,
        getLiveSession: (id) => maker.getSession(id),
        hasSessionProvider,
        getSessionProvider,
        getCatalog: () => catalog,
        hasActiveModelGroupBinding: async () => modelGroupBound,
        onRejected: () => throwIpcError('PRECONDITION_FAILED', createModelImageInputUnsupportedError().message),
      }),
  });
  t.after(async () => {
    clearSessionProvider(sid);
    await queue.dispose();
  });

  const makeImageItem = (clientId: string, ext = '.png', model = 'deepseek/deepseek-v4-pro') => ({
    clientId,
    text: 'check image',
    files: [{ id: 'img-1', name: `shot${ext}`, category: 'image', ext, mimeType: ext === '.gif' ? 'image/gif' : 'image/png', size: 3, base64: 'AAAA' }],
    createOpts: { agentKind: 'codex', providerId: 'xd', model },
  });
  const assertUnsupported = (error: unknown) =>
    error instanceof Error
    && (error as { code?: unknown }).code === 'PRECONDITION_FAILED'
    && isModelImageInputUnsupportedError(error);

  await assert.rejects(() => queue.enqueue(sid, makeImageItem('web-or-desktop'), undefined, { sendAtMs: 1 }), assertUnsupported);
  await assert.rejects(
    () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'phone-1', controllerPlatform: 'ios', channel: 'maker:input:enqueue' },
      () => queue.enqueue(sid, makeImageItem('mobile-enqueue'), undefined, { sendAtMs: 2 }),
    ),
    assertUnsupported,
  );
  await assert.rejects(
    () => queue.steer(sid, makeImageItem('fresh-steer')),
    assertUnsupported,
  );
  await assert.rejects(
    () => queue.send(sid, { type: 'user', content: [{ type: 'image', path: '/tmp/a.png' }] }, { agentKind: 'codex', providerId: 'xd', model: 'deepseek/deepseek-v4-pro' }),
    assertUnsupported,
  );
  assert.equal(preparedAttachments, 0);
  assert.deepEqual((await queue.getProjection(sid)).pendingQueue, []);

  await queue.enqueue(sid, makeImageItem('gif-allowed', '.gif'), undefined, { sendAtMs: 3 });
  await queue.enqueue(sid, { clientId: 'text-allowed', text: 'plain text', createOpts: { agentKind: 'codex', providerId: 'xd', model: 'deepseek/deepseek-v4-pro' } }, undefined, { sendAtMs: 4 });
  await queue.enqueue(sid, makeImageItem('route-change', '.png', 'gpt-5'), undefined, { sendAtMs: 5 });

  pendingSwitch = true;
  await queue.enqueue(sid, makeImageItem('pending-switch'), undefined, { sendAtMs: 6 });
  pendingSwitch = false;

  modelGroupBound = true;
  await queue.enqueue(sid, makeImageItem('model-group-bound'), undefined, { sendAtMs: 7 });
  modelGroupBound = false;

  catalog = {
    ...makeCatalog(),
    providers: makeCatalog().providers.map((provider) => ({
      ...provider,
      models: {
        ...provider.models,
        codex: [{ ...provider.models.codex![0]!, supportsImageInput: true }],
      },
    })),
  };
  await queue.enqueue(sid, makeImageItem('queued-before-text-only'), undefined, { sendAtMs: 8 });
  catalog = makeCatalog();

  const knownReplay = await queue.enqueue(sid, makeImageItem('queued-before-text-only'), undefined, { sendAtMs: 9 });
  assert.ok(knownReplay);
});
