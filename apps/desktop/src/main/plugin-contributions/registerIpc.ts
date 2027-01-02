import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { onWebContentsEvent } from '../webContentsEventHubCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createContributionDocuments, type ContributionRequestScope } from './contributionPrepareCore.js';
import { z } from 'zod';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { delistRequest } from '../../shared/pluginContributionContract.js';
import * as host from './host.js';
import { reviewUpdates, markReviewRead } from './reviewUpdates.js';

const documentFor = createContributionDocuments<WebContents>((sender, invalidate) => {
  onWebContentsEvent(sender, 'did-start-navigation', (details, _url, sameDocument, mainFrame) => {
    if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? sameDocument)) invalidate();
  });
  onWebContentsEvent(sender, 'render-process-gone', invalidate);
  onWebContentsEvent(sender, 'did-navigate', invalidate);
});

function captureContributionRequest(event: IpcMainInvokeEvent) {
  const { sender, senderFrame } = event;
  return documentFor(sender, activeOwnerScopeKey, () => {
    assertTrustedAppRendererEvent(event);
    return !!senderFrame && !sender.isDestroyed() && senderFrame === sender.mainFrame;
  }, isAppSessionBoundaryPending);
}

let registered = false;
const id = z.string().min(1).max(256);
export function registerPluginContributionsIpc(): void {
  if (registered) return;
  registered = true;
  const handle = <S extends z.ZodTypeAny>(
    name: string,
    schema: S,
    action: (input: z.infer<S>, scope?: ContributionRequestScope) => unknown,
  ) => {
    ipcMain.handle(`plugin-contributions:${name}`, async (event, raw: unknown) => {
      assertTrustedAppRendererEvent(event);
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid contribution request');
      try {
        const scope = captureContributionRequest(event);
        const result = await action(parsed.data, scope);
        scope.assertCurrent();
        return result;
      } catch (error) {
        host.mapContributionError(error);
      }
    });
  };
  handle(
    'prepare',
    z
      .object({
        instanceId: id,
        expected: z
          .object({ directory: z.string().min(1).max(4096), approvalToken: id })
          .strict()
          .optional(),
      })
      .strict(),
    ({ instanceId, expected }, scope) => host.prepareContribution(instanceId, 'manual', expected, scope),
  );
  handle('submit', id, (preparedId, scope) => host.submitContribution(preparedId, undefined, scope));
  handle('status', id, host.contributionTransferStatus);
  handle('cancel', id, host.cancelContribution);
  handle(
    'cancel-review',
    z
      .object({
        pluginId: id,
        release: z
          .object({
            releaseId: id,
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            revision: z.string().datetime(),
          })
          .strict(),
      })
      .strict(),
    ({ pluginId, release }, scope) => host.cancelPluginReview(pluginId, release, undefined, scope),
  );
  handle('delist', delistRequest, (input, scope) => host.delistPlugin(input, undefined, scope));
  handle('set-anonymity', z.object({ pluginId: id, anonymous: z.boolean() }).strict(),
    ({ pluginId, anonymous }, scope) => host.setPluginAnonymity(pluginId, anonymous, scope));
  handle('discard', id, host.discardContribution);
  handle('review-updates', z.undefined(), (_, scope) => reviewUpdates(scope));
  handle('mark-review-read', z.object({ pluginId: id, key: z.string().min(1).max(1024) }).strict(),
    ({ pluginId, key }, scope) => markReviewRead(pluginId, key, scope));
  handle(
    'list',
    z
      .object({
        query: z.string().max(200),
        filter: z.enum(['all', 'pending', 'needs_action', 'published']),
        cursor: z.string().max(4096).optional(),
      })
      .strict(),
    host.listMyPlugins,
  );
  handle(
    'submission',
    z.object({ pluginId: id, submissionId: id }).strict(),
    ({ pluginId, submissionId }, scope) => host.myPluginSubmission(pluginId, submissionId, scope),
  );
  handle(
    'releases',
    z.object({ pluginId: id, cursor: z.string().max(4096).optional() }).strict(),
    ({ pluginId, cursor }, scope) => host.myPluginReleases(pluginId, cursor, scope),
  );
  handle(
    'detail',
    z.object({ pluginId: id, cursor: z.string().max(4096).optional() }).strict(),
    ({ pluginId, cursor }, scope) => host.myPluginDetail(pluginId, cursor, scope),
  );
}
