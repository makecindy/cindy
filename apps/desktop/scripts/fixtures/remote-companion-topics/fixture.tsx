import { useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { Route, Routes } from 'react-router-dom';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { AppFrame, mountPage, subscription } from '../../ui-page/harness';
import { AssistantMessage } from '../../../src/renderer/components/chat/AssistantMessage';
import { UserMessage } from '../../../src/renderer/components/chat/UserMessage';
import { ChatInput } from '../../../src/renderer/components/new-chat/ChatInput';
import { BotSessionContentHeader, type BotChatIdentity } from '../../../src/renderer/features/bots/BotSessionContentHeader';
import { useBotDmThreads } from '../../../src/renderer/features/bots/botDmThreadsContext';
import { RemoteBotSessionView } from '../../../src/renderer/features/bots/RemoteBotSessionView';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';

if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

interface Row { id: string; role: 'user' | 'assistant'; content: string }
const chat: Row[] = [
  { id: 'ask', role: 'user', content: '把发布清单整理一下，周五前要用。' },
  { id: 'plan', role: 'assistant', content: '清单已整理好：安装包、更新说明和回滚步骤各一项，负责人都写在后面。' },
  { id: 'notes', role: 'assistant', content: '更新说明的初稿也写完了，需要的话可以单独讨论措辞。' },
];
const topics = [
  { id: 'topic-notes', client: 'notes', title: '更新说明的初稿', updatedAt: '2026-12-22T08:00:00.000Z', status: 'active',
    rows: [{ id: 'r1', role: 'user', content: '第二段再短一点。' }, { id: 'r2', role: 'assistant', content: '已改短，只保留改了什么和怎么升级。' }] as Row[] },
];
const state = { online: true, snapshot: [] as unknown[] };
const listeners = new Set<() => void>();
const publish = () => {
  state.snapshot = [{ id: 'writer', deviceId: 'office', deviceName: 'Office PC', name: 'Aster', avatar: '🧪', avatarColor: 'gray',
    description: '', preview: '', sessionId: 'chat', online: state.online, activityAt: 0, lastReplyAt: 0 }];
  for (const listener of listeners) listener();
};
publish();
const noop = () => {};
const files: ComponentProps<typeof ChatInput>['attachmentState'] = {
  attachments: [], hasAttachments: false, addFiles: async () => {}, addClipboardImage: async () => {}, rejections: [], dismissRejection: noop,
  clearRejections: noop, addFolderPath: noop, pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noop,
  pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [], removeFile: noop, updateFile: noop, discardFiles: noop, clearFiles: noop,
  restoreFiles: value => [...value],
};

function Task({ sessionIdProp, readOnly, botIdentity, messageStreamHeader }: {
  sessionIdProp: string; readOnly?: boolean; botIdentity: BotChatIdentity; messageStreamHeader?: ReactNode;
}) {
  const threads = useBotDmThreads();
  const main = sessionIdProp === 'chat';
  const rows = main ? chat : topics.find(topic => topic.id === sessionIdProp)?.rows ?? [];
  return (
    <div data-task={sessionIdProp} className="flex h-full min-w-0 flex-col bg-[var(--surface)] text-[var(--text-primary)]">
      {main && <div className="h-12 shrink-0 border-b border-[var(--border-default)] px-2">
        <BotSessionContentHeader bot={botIdentity} toggleIndex={threads?.toggleIndex} />
      </div>}
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4">
        {messageStreamHeader}
        {rows.map(row => row.role === 'user'
          ? <UserMessage key={row.id} pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/fixture" content={row.content} images={[]} files={[]}
              sessionId={sessionIdProp} messageClientId={row.id} simplifiedBotConversation />
          : <AssistantMessage key={row.id} pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/fixture" content={row.content} isStreaming={false}
              currentSessionId={sessionIdProp} messageClientId={row.id} showActionBar simplifiedBotConversation />)}
      </div>
      <div className="shrink-0 px-4 pb-4" data-task-composer>
        <ChatInput sessionId={sessionIdProp} disabled={readOnly} settingsLocked={readOnly} initialWorkingDir="/fixture" runtimeAgentKind="codex"
          vendorKey="codex" deviceLinkDeviceId="office" initialModel="fixture-chat" initialProviderId="openai" attachmentState={files}
          hideRuntimeControls showFolderPicker={false} disableAutofocus onSend={async () => true} />
      </div>
    </div>
  );
}

async function invoke(_deviceId: string, channel: string, args: any[]): Promise<unknown> {
  if (channel === 'maker:remote-resources:get') return {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' }, display: { title: 'Aster' },
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'chat' } }],
  };
  const active = topics.filter(topic => topic.status === 'active');
  if (channel === 'local-db:bots:get') return { id: 'writer', dmThreadsSupported: true, canonicalSessionId: 'chat',
    sessions: active.map(topic => ({ id: topic.id, role: 'thread', status: 'active', threadRoot: { rootSessionId: 'chat', rootClientId: topic.client } })) };
  if (channel === 'local-db:bots:dm-thread:list') return active.map(topic => ({ sessionId: topic.id, rootSessionId: 'chat', rootClientId: topic.client,
    replyCount: topic.rows.length, lastReplyAt: topic.rows.length ? Date.parse(topic.updatedAt) : null,
    lastAssistantAt: topic.rows.length ? Date.parse(topic.updatedAt) : null, createdAt: 1 }));
  if (channel === 'local-db:bots:dm-thread:ensure') {
    const client = args[0].rootClientId as string;
    topics.push({ id: `topic-${client}`, client, title: '发布清单', updatedAt: '2026-12-23T08:00:00.000Z', status: 'active', rows: [] });
    return { ok: true, sessionId: `topic-${client}`, created: true };
  }
  const session = (id: string) => {
    const topic = topics.find(row => row.id === id);
    return { id, source: 'bot', status: 'active', title: topic?.title ?? 'Aster', updatedAt: topic?.updatedAt ?? '2026-12-23T08:00:00.000Z' };
  };
  if (channel === 'local-db:sessions:get') return session(args[0]);
  if (channel === 'local-db:sessions:get-many') return args[0].map(session);
  if (channel === 'local-db:messages:around-client-id') {
    const row = chat.find(message => message.id === args[1])!;
    return [{ id: row.id, clientId: row.id, sessionId: 'chat', role: row.role, content: row.content, createdAt: '2026-12-21T08:00:00.000Z' }];
  }
  throw new Error(`Unexpected ${channel}`);
}

Object.assign(window, {
  __RemoteTask: Task,
  __useRemoteBots: () => useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, () => state.snapshot),
  __setCompanionOnline: (online: boolean) => { state.online = online; publish(); },
});

void mountPage({
  route: '/bots/remote/office/writer',
  host: {
    maker: {
      onDesktopCommandTriggered: subscription('desktop-command'),
      onSessionCredentialSwitchApplied: subscription('credential-applied'),
      onSessionCredentialSwitchFailed: subscription('credential-failed'),
      onPiPackagesChanged: subscription('pi-packages'),
      listAgentSkills: async () => ({ success: true, skills: [] }),
      getSessionAgentSwitchIntent: async () => null,
    },
    voiceInput: {
      getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('darwin'), playInteractionSound: false } }),
      onDataChanged: subscription('voice-data'),
      onGlobalShortcutTrigger: subscription('voice-shortcut'),
    },
    ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts'), noteSessionFocused: noop },
    deviceLink: {
      invoke,
      getState: async () => ({ linkStatus: 'online' }),
      listDevices: async () => ({ devices: [] }),
      onStatusChanged: subscription('device-status'),
      onPresenceChanged: subscription('device-presence'),
      onControlTargetChanged: subscription('device-control'),
      onDeviceDirectoryInvalidated: subscription('device-directory'),
      onRemotePush: subscription('remote-push'),
      onPeerLinkReopened: subscription('peer-reopened'),
    },
  },
  render: () => (
    <AppFrame>
      <Routes>
        <Route path="/bots/remote/:deviceId/:botId" element={<RemoteBotSessionView />} />
      </Routes>
    </AppFrame>
  ),
});
