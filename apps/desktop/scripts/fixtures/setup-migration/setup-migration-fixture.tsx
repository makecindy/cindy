import { useEffect, useState } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { ctx, forbid, mountPage } from '../../ui-page/harness';
import { SetupMigrationSection } from '../../../src/renderer/components/settings/SetupMigrationSection';
import { UpdateNoticeDialog } from '../../../src/renderer/components/UpdateNoticeDialog';
import { HomeMigrationHint } from '../../../src/renderer/features/setup-migration/HomeMigrationHint';
import { SetupMigrationHost } from '../../../src/renderer/features/setup-migration/SetupMigrationHost';
import { SetupMigrationWalkthroughBar } from '../../../src/renderer/features/setup-migration/SetupMigrationWalkthroughBar';
import {
  openSetupMigration,
  showSetupMigrationOfferBanner,
  startSetupMigrationWalkthrough,
} from '../../../src/renderer/features/setup-migration/setupMigrationStore';

const data = ctx.data as Record<string, unknown>;
type ProgressListener = (progress: unknown) => void;
const progressListeners = new Set<ProgressListener>();

function incrementalReport(source: string, preview: boolean) {
  const existing = source === '/Work/Atlas';
  return {
    source,
    destination: source.replace('/Work/', '/Local/'),
    missing: existing ? 0 : 11,
    added: existing || preview ? 0 : 11,
    identical: existing ? 1 : 0,
    localOnly: 0,
    conflicts: [],
    skipped: [],
    sessions: 1,
    restored: 0,
    unchanged: existing ? 1 : 0,
    omitted: existing ? {} : { remote: 1 },
    workers: 0,
    memory: existing ? 0 : 1,
    worktrees: existing ? 0 : 1,
    complete: existing && !preview,
    ...(!preview && { verification: existing ? 'verified' : 'incomplete' }),
    ...(preview ? { token: source, transfer: { paths: [], resumedBytes: 0 } } : {}),
  };
}

function linkedProjectReport(source: string, preview: boolean) {
  return {
    ...incrementalReport(source, preview),
    ...(!preview && {
      verification: 'verified', totalEntries: 1, checkedEntries: 1, checkedSessions: 1,
      matchedWorkers: 0, matchedNotes: 0,
    }),
    transfer: preview
      ? { paths: ['direct'], resumedBytes: 0, manifestOnly: true }
      : { paths: ['relay'], resumedBytes: 0, payloadBytes: 0, avoidedBytes: 3145728 },
    sessionContext: { native: 0, replay: 1, remote: 1, messages: 234, mediaReferences: 3, models: ['Gemini'] },
    environment: { found: ['node'], sourceCli: true, targetCli: false, mcpFiles: 1, configFiles: 1 },
  };
}

function StartWalkthrough() {
  useEffect(() => {
    startSetupMigrationWalkthrough((data.walkthroughIds as string[] | undefined) ?? []);
  }, []);
  return <SetupMigrationWalkthroughBar />;
}

function OpenDialog() {
  useEffect(() => {
    openSetupMigration();
  }, []);
  return null;
}

function MigrationAfterUpdate() {
  const [notice, setNotice] = useState(true);
  useEffect(() => {
    showSetupMigrationOfferBanner({ kind: 'home-migration', ownerId: 'fixture', pending: false });
  }, []);
  return (
    <div className="flex min-h-screen items-center justify-center">
      <UpdateNoticeDialog
        open={notice}
        mode="auto"
        releaseNotes={[{ version: '1.2.0', date: '2026-12-28', contributors: [], sections: [], topics: [] }]}
        allVersions={null}
        loadVersion={async () => null}
        onDismiss={() => setNotice(false)}
      />
      <HomeMigrationHint ownerId="fixture" suspended={notice} />
      <SetupMigrationHost />
    </div>
  );
}

mountPage({
  host: () => ({
    platform: 'darwin',
    setupMigration: {
      sources: async () => data.sources,
      preview: async () => {
        if (data.previewError) {
          throw Object.assign(new Error(`[${data.previewError}] fixture`), { code: data.previewError });
        }
        return data.plan;
      },
      apply: async () => {
        if (data.waitForSource) {
          for (const listener of progressListeners) listener(data.waitForSource);
          return new Promise(() => {});
        }
        return data.applyResponse;
      },
      state: async () => data.state,
      dismiss: forbid('setupMigration.dismiss'),
      firstSignInOffer: async () => ({ open: false }),
      onProgress: (listener: ProgressListener) => {
        progressListeners.add(listener);
        return () => progressListeners.delete(listener);
      },
      host: { ready: () => {}, reply: () => {}, onRequest: () => () => {} },
    },
    maker: {
      ...(data.buddy ? {
        getCompanionCloudState: async () => ({
          enabled: true, selfDeviceId: 'receiver', demotedBotIds: [],
          actors: [{ externalId: 'bot_qa', id: 'qa', name: 'Ada', homeDeviceId: 'mbp',
            homeDevice: { name: 'MacBook Pro', online: true, isSelf: false } }],
        }),
        switchCompanionHome: forbid('maker.switchCompanionHome'),
      } : {}),
      plugins: { list: async () => data.tools ?? [], setEnabled: async () => ({ codexMcpRefreshed: true }) },
      createCustomMcpServer: async () => ({ ok: true }),
      createCustomProvider: async () => ({ ok: true }),
    },
    deviceLink: {
      getPeerLinks:async()=>({links:[],relayRttMs:25,agentNetRoutes:[{deviceId:'mbp',path:'direct',rttMs:4}]}),
      taskMigration: async (device: string | null, request: { action:string; token?:string; moveFiles?:boolean; choices?: Array<{source:string}> }) => {
        const report = (source: string) => ({source,destination:source.replace('/Work/', '/Local/'),missing:23,added:23,identical:301,
          localOnly:2,conflicts:['src/config.ts'],skipped:[],sessions:10,omitted:{feishu:1,companion:1},memory:5,workers:2,worktrees:1,
          restored:6,unchanged:2,...(data.move ? {canMove:true,worktrees:0,conflicts:[],omitted:{},restored:8,
            ...(request.action==='project-apply' && {
              sourceFiles:request.moveFiles?'trashed':'kept', verification:'verified', missing:0,
              totalEntries:324, checkedEntries:324, checkedSessions:10, matchedWorkers:2, matchedNotes:5,
            })} : {}),transfer:{paths:['relay','direct'],resumedBytes:4194304},complete:!!data.move && request.action==='project-apply',token:request.action==='project-batch'?source:undefined});
        const show = data.buddy ? linkedProjectReport : data.partial ? incrementalReport : report;
        const projects = device ? ['/Work/Atlas','/Work/Beacon'] : ['/Local/Atlas'];
        return {
          deviceId:device || 'receiver',supported:true,projectCopy:true, projectBatch:true,projectResume:true,
          ...(data.buddy ? {
            projectCompanions: true, projectCompanion: {
              botId: 'bot_qa', projects: ['/Work/Atlas'], unavailable: 0,
              connectionCount: 1, mcp: ['Calendar'], models: ['Gemini'], workspace: false,
            },
          } : {}),
          projects, projectPaths:projects.map(source=>({source,relative:[source.split('/').pop()]})),
          comparisons:request.choices?.map(({source})=>({source,report:show(source, true)})),
          projectReport:show(request.token ?? '/Work/Atlas', false),
        };
      },
      listDevices: async () => ({ devices: [{ deviceId: 'receiver', name: 'New Mac', isSelf: true }, ...((data.sources as object[]) ?? [])] }),
      setEnabled: async () => ({ remoteControlEnabled: true }),
      setKeepAwake: async () => ({ keepAwake: true }),
    },
  }),
  render: () =>
    data.surface === 'after-update' ? (
      <MigrationAfterUpdate />
    ) : data.surface === 'settings' ? (
      <div className="mx-auto max-w-[720px] p-6">
        <SetupMigrationSection />
        <SetupMigrationHost />
      </div>
    ) : data.surface === 'walkthrough' ? (
      <StartWalkthrough />
    ) : (
      <MemoryRouter>
        <OpenDialog />
        <SetupMigrationHost />
      </MemoryRouter>
    ),
});
