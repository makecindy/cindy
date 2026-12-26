import type { ProviderView } from '@cindy/model-providers';
import { mountPage, subscription, forbid } from '../../ui-page/harness';
import { createElement, useState } from 'react';
import { GhostCardModelSelect } from '../../../src/renderer/components/chat/GhostCardModelSelect';
import { ConfirmDialog } from '../../../src/renderer/components/ui/confirm-dialog';
import {
  PluginModelPickerDialog,
  PluginModelPickerPopover,
} from '../../../src/renderer/cindy-brain/PluginModelPickerViews';
import {
  beginProvidersRefresh,
  commitProvidersSnapshot,
} from '../../../src/renderer/lib/providersSnapshotStore';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';

const provider = {
  id: 'example',
  name: 'Example Provider',
  source: 'user',
  auth: { method: 'none' },
  connected: true,
  agents: ['codex'],
  routing: { codex: {} },
  models: {
    codex: [
      {
        id: 'demo',
        name: 'Demo Model',
        mode: 'chat',
        contextWindow: 128000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsFastMode: true,
      },
    ],
  },
} as unknown as ProviderView;
const owner = getDataOwnerGeneration();
const snapshot = {
  dataOwnerId: owner.dataOwnerId,
  ownerGeneration: owner.generation,
  providers: [provider],
  providerOrder: [provider.id],
};
commitProvidersSnapshot(beginProvidersRefresh(), snapshot);

function CardPicker({ inDialog }: { inDialog: boolean }) {
  const [open, setOpen] = useState(false);
  const content = (
    <div className="relative h-20">
      <button type="button" onClick={() => setOpen(true)}>
        Demo Model
      </button>
      {open && (
        <GhostCardModelSelect
          inDialog={inDialog}
          rect={{ top: 0, left: 0, width: 160, height: 28 }}
          initial={{
            agentKind: 'codex',
            providerId: 'example',
            model: 'demo',
            effort: 'medium',
            fastMode: false,
          }}
          onSelect={() => {}}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
  return inDialog ? (
    <ConfirmDialog
      open
      title="PR"
      maxWidth={420}
      content={content}
      onConfirm={() => {}}
      onCancel={() => {}}
      onOpenChange={() => {}}
    />
  ) : (
    <div className="p-6">{content}</div>
  );
}

void mountPage({
  host: (ctx) => ({
    modelGroups: {
      get: async () => ({
        routes: ctx.case.endsWith('route-effort') ? [{
          id: 'writing', name: 'Writing', strategy: 'order', effort: 'medium',
          candidates: [{ agentKind: 'codex', providerId: 'example', model: 'demo', effort: 'low' }],
        }] : [],
      }),
      resolve: async ({ context }: { context?: { taskEffort?: boolean; effort?: string } }) => ({
        outcome: 'routed', groupName: 'Writing', modelName: 'Demo Model', sourceName: 'Example Provider',
        route: { agentKind: 'codex', providerId: 'example', model: 'demo', effort: context?.taskEffort ? context.effort : 'low' },
        why: 'order', quota: null, trace: [],
      }),
      set: forbid('modelGroups.set'),
    },
    safeStorageRead: async () => null,
    deviceLink: {
      listDevices: async () => [],
      getState: async () => ({ remoteControlEnabled: false, linkStatus: 'stopped' }),
      onPresenceChanged: subscription('presence'),
      onStatusChanged: subscription('linkStatus'),
      onControlTargetChanged: subscription('controlTargets'),
      onRemotePush: subscription('remotePush'),
    },
    maker: {
      listProviders: async () => snapshot,
      requestProviderModelsAutoRefresh: async () => undefined,
      listAvailableAgents: async () => ['codex'],
      onProvidersChanged: subscription('providersChanged'),
      getModelContextLimit: async () => ({ limit: 128000, isCustomized: false }),
      getCapabilities: async () => ({
        hasFastMode: true,
        availableModels: [],
        effortLevels: ['low', 'medium', 'high'].map((id) => ({ id, displayName: id })),
        permissionModes: [],
      }),
      setModel: forbid('maker.setModel'),
      createSession: forbid('maker.createSession'),
    },
  }),
  render: (ctx) =>
    ctx.case.startsWith('card-') ? (
      <CardPicker inDialog={ctx.case === 'card-dialog-config'} />
    ) : ctx.case.startsWith('page-popover') ? (
      <>
        {createElement('webview', {
          ref: (element: HTMLElement | null) => {
            if (element) Object.assign(element, { getWebContentsId: () => 42 });
          },
          style: { position: 'fixed', inset: 0, display: 'block', width: '100%', height: '100%' },
        })}
        <PluginModelPickerPopover
          request={{
            supportsRouteTaskEffort: true,
            requestId: 'page-fixture',
            ghostId: 'example-plugin',
            ghostName: 'Example Plugin',
            expiresAt: Date.now() + 90_000,
            pageAnchor: {
              guestId: 42,
              rect: {
                x: 24,
                y: ctx.case === 'page-popover-bottom' ? 660 : 48,
                width: 160,
                height: 36,
              },
            },
            initial: {
              agentKind: 'codex',
              providerId: 'example',
              model: 'demo',
              effort: 'medium',
              fastMode: false,
            },
          }}
          onAnswer={async (route) => {
            if (!ctx.case.endsWith('route-effort')) return { handled: true, accepted: false };
            Object.assign(window, { pickedPluginRoute: route });
            return { handled: true, accepted: true };
          }}
        />
      </>
    ) : (
      <PluginModelPickerDialog
        request={{
          supportsRouteTaskEffort: true,
          requestId: 'fixture',
          ghostId: 'example-plugin',
          ghostName: 'Example Plugin',
          expiresAt: Date.now() + 90_000,
          initial: {
            ...(ctx.case === 'route-effort' ? { modelGroup: 'writing' } : {}),
            agentKind: 'codex',
            providerId: 'example',
            model: 'demo',
            effort: 'medium',
            fastMode: false,
          },
        }}
        onAnswer={async () => ({ handled: true, accepted: false })}
      />
    ),
});
