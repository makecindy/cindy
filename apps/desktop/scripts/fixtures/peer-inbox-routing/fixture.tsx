import { useEffect, useState } from 'react';

import {
  applyPeerInboxPreferencePatch,
  DEFAULT_PEER_INBOX_PREFERENCES,
  type PeerInboxAction,
  type PeerInboxSnapshot,
} from '@/../shared/peerInbox';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PeerInboxFeatureLayout } from '@/features/peer-inbox/PeerInboxFeatureLayout';
import { mountPage } from '../../ui-page/harness';

const LIN = '00000000-0000-4000-8000-000000000002';
const MEI = '00000000-0000-4000-8000-000000000003';

function createInitialSnapshot(): PeerInboxSnapshot {
  return {
    available: true,
    handlesHere: true,
    preferences: {
      ...DEFAULT_PEER_INBOX_PREFERENCES,
      arrival: 'ask',
      deviceName: 'Studio',
    },
    settings: {
      enabled: true,
      deviceId: 'device-studio',
      thisDevice: 'device-studio',
      revision: 3,
      seenAt: '2026-12-21T08:00:00.000Z',
      unseen: 1,
    },
    messages: [
      {
        id: 'msg-routed-remote',
        seq: '102',
        threadId: 'thread-mei',
        fromId: MEI,
        toId: 'me',
        replyToId: 'msg-out-office',
        text: 'Confirmed — the build passed on Office and the release notes are ready.',
        createdAt: '2026-12-21T08:12:00.000Z',
        recalled: false,
        state: 'new',
        routeDeviceId: 'device-office',
      },
      {
        id: 'msg-local-default',
        seq: '101',
        threadId: 'thread-lin',
        fromId: LIN,
        toId: 'me',
        replyToId: null,
        text: 'Could you review the onboarding copy before we cut the candidate build?',
        createdAt: '2026-12-21T07:55:00.000Z',
        recalled: false,
        state: 'new',
        routeDeviceId: null,
      },
    ],
    people: {
      [MEI]: { id: MEI, name: 'Mei', avatar: null },
      [LIN]: { id: LIN, name: 'Lin', avatar: null },
    },
    contacts: [
      {
        id: LIN,
        name: 'Lin',
        avatar: null,
        receiving: true,
        relation: 'accepted',
        createdAt: '2026-12-10T09:00:00.000Z',
      },
      {
        id: MEI,
        name: 'Mei',
        avatar: null,
        receiving: true,
        relation: 'accepted',
        createdAt: '2026-12-12T10:00:00.000Z',
      },
    ],
    sessions: {},
    processing: [],
    capped: [],
  };
}

let snapshotState = createInitialSnapshot();
const listeners = new Set<() => void>();

function emitChanged() {
  listeners.forEach(listener => listener());
}

function resetState() {
  snapshotState = createInitialSnapshot();
  emitChanged();
}

function PeerInboxFixture({ scenario }: { scenario: string }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setDataOwnerGeneration('me', 1);
    resetState();
    setReady(true);
  }, [scenario]);
  if (!ready) return null;
  return (
    <div className="h-screen w-screen bg-background" data-ui-page-subject>
      <PeerInboxFeatureLayout />
    </div>
  );
}

void mountPage({
  route: '/messages',
  cases: ['default', 'settings'],
  host: {
    getPeerInboxSnapshot: async () => snapshotState,
    onPeerInboxChanged: (callback: () => void) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
    getPeerInboxThread: async ({ threadId }: { threadId: string }) => ({
      ok: true,
      data: {
        messages: snapshotState.messages.filter(item => item.threadId === threadId),
        people: snapshotState.people,
      },
    }),
    runPeerInboxAction: async (action: PeerInboxAction) => {
      if (action.kind === 'preferences') {
        snapshotState = {
          ...snapshotState,
          preferences: applyPeerInboxPreferencePatch(snapshotState.preferences, action.patch),
        };
        emitChanged();
        return { ok: true, data: snapshotState.preferences };
      }
      if (action.kind === 'handle') {
        snapshotState = {
          ...snapshotState,
          messages: snapshotState.messages.map(item => (
            item.id === action.messageId
              ? {
                  ...item,
                  requestedAt: '2026-12-21T08:13:00.000Z',
                  ...(action.here ? { routeDeviceId: 'device-studio' } : {}),
                }
              : item
          )),
        };
        emitChanged();
        return { ok: true, data: {} };
      }
      return { ok: true, data: {} };
    },
  },
  render: ctx => <PeerInboxFixture scenario={ctx.case} />,
});
