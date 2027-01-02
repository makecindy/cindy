import { AppFrame, mountPage } from '../../ui-page/harness';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { PluginPublisherConfirmHost } from '../../../src/renderer/features/plugin/PluginPublisherConfirmHost';
import { PluginPublishDialog } from '../../../src/renderer/features/plugin/PluginPublishDialog';

declare global {
  interface Window {
    deliverPublishConfirm: (mode?: string) => void;
    publishAnswers: boolean[];
    publishedEmails?: string[];
  }
}

window.publishAnswers = [];

mountPage({
  route: '/cc-agent/new',
  host: () => ({
    pluginPublisher: {
      onConfirm: (callback: (request: unknown) => void) => {
        window.deliverPublishConfirm = mode => {
          const prefilled = mode === 'visibility' || mode === 'prefilled';
          const initial = prefilled
            ? { type: 'matchAny', emails: Array.from({ length: 5000 }, (_, i) => `member${i}@example.test`) }
            : { type: 'all' };
          const { dataOwnerId, generation } = getDataOwnerGeneration();
          callback({
            requestId: 'example',
            ownerStamp: { dataOwnerId, ownerGeneration: generation },
            facts: mode === 'visibility'
              ? { kind: 'visibility', orgSlug: 'example', orgName: 'Example', ghostId: 'meeting-notes' }
              : { orgSlug: 'example', orgName: 'Example', ghostId: 'meeting-notes', name: 'Meeting Notes', version: '1.0.0', sizeBytes: 2048 },
            audience: { kind: 'editable', isNew: !prefilled, current: { type: 'all' }, initial, members: [], unresolved: [] },
          });
        };
        return () => {};
      },
      resolveConfirm: async (_requestId: string, confirmed: boolean, audience?: { type: string; emails?: string[] }) => {
        window.publishedEmails = audience?.emails;
        window.publishAnswers.push(confirmed);
        return { handled: true };
      },
    },
    pluginAuthor: { departments: async () => [], searchColleagues: async () => [] },
    onAuthStateChange: () => () => {},
  }),
  render: (ctx) => (
    <>
      <AppFrame sidebar={<div className="p-4 text-13 text-[var(--text-secondary)]">Tasks</div>}>
        <div className="flex flex-1 items-center justify-center p-6">
          <textarea aria-label="Describe a task" className="h-24 w-full rounded-xl border border-[var(--border-default)] bg-transparent p-3 text-14" />
        </div>
      </AppFrame>
      <PluginPublisherConfirmHost />
      {ctx.case === 'team-publish' && (
        <PluginPublishDialog open ownerKey="example" initialInstanceId="meeting-notes" initialTarget="team"
          onOpenChange={() => {}} onClosed={() => {}} localPlugins={[]} installedPluginCount={1}
          reader={{ prepare: async () => { throw new Error('Unexpected public upload'); }, discard: async () => {} }}
          onSubmitUpdate={async () => false}
          team={{
            orgName: 'Example',
            plugins: [{
              id: 'meeting-notes', ghostId: 'meeting-notes', name: 'Meeting Notes', version: '1.1.0',
              description: '', enabled: true, canUse: true, approvalState: 'approved',
              builtin: false, tabPanel: false, hasMainView: false, mainViewTitle: null,
            }],
            onStart: async () => { window.publishAnswers.push(true); return true; },
          }}
        />
      )}
    </>
  ),
});
