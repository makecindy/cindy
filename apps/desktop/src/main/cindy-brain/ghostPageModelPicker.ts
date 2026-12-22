import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import type { WebContents } from 'electron';
import {
  isPluginDecisionModelPickerExtraOptions,
  isPluginDecisionModelPickerInitial,
  isPluginModelPickerClearOption,
  isPluginModelPickerRect,
  type PluginDecisionModelPickerPresentation,
  type PluginDecisionModelPickerResult,
  type PluginModelPickerPresentation,
  type PluginModelPickerResult,
} from '../../shared/pluginModelPicker.js';
import type { GhostModelPicker } from './ghostModelPicker.js';

export function installGhostPageModelPicker(deps: {
  guest: WebContents;
  host: WebContents;
  instanceId: string;
  isCurrent(): boolean;
  picker(): GhostModelPicker;
  issueReply(requestId: string, current: () => boolean): void;
  push(channel: string, payload: unknown): void;
}): void {
  const { guest, host } = deps;
  guest.ipc.handle(
    'ghost-page:pick-model',
    async (
      event,
      raw: unknown,
    ): Promise<PluginModelPickerResult | PluginDecisionModelPickerResult> => {
      const denied = (): PluginModelPickerResult => ({
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: 'Plugin page is no longer available',
      });
      if (
        guest.isDestroyed() ||
        host.isDestroyed() ||
        event.sender !== guest ||
        event.senderFrame !== guest.mainFrame ||
        !deps.isCurrent()
      )
        return denied();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return { ok: false, errorCode: 'INVALID_REQUEST', message: 'Invalid model picker options' };
      const options = raw as Record<string, unknown>;
      const isDecisions = options.kind === 'decisions';
      const allowedKeys = isDecisions
        ? ['kind', 'anchor', 'initial', 'allowRemote', 'clearOption', 'extraOptions']
        : ['anchor', 'initial', 'allowRemote', 'clearOption'];
      if (
        Object.keys(options).some((key) => !allowedKeys.includes(key)) ||
        !isPluginModelPickerRect(options.anchor)
      )
        return { ok: false, errorCode: 'INVALID_REQUEST', message: 'Invalid model picker anchor' };
      let clearOption: { label: string; selected: boolean } | undefined;
      if (options.clearOption !== undefined) {
        if (!isPluginModelPickerClearOption(options.clearOption))
          return { ok: false, errorCode: 'INVALID_REQUEST', message: 'Invalid model picker clear option' };
        clearOption = {
          label: options.clearOption.label.trim(),
          selected: options.clearOption.selected === true,
        };
      }
      if (isDecisions) {
        if (options.initial !== undefined && !isPluginDecisionModelPickerInitial(options.initial)) {
          return { ok: false, errorCode: 'INVALID_REQUEST', message: 'Invalid decision model picker initial' };
        }
        if (
          options.extraOptions !== undefined &&
          !isPluginDecisionModelPickerExtraOptions(options.extraOptions)
        ) {
          return { ok: false, errorCode: 'INVALID_REQUEST', message: 'Invalid decision model picker extra options' };
        }
      }
      const anchor = { ...options.anchor };
      const frame = guest.mainFrame;
      const controller = new AbortController();
      let presented = false;
      const current = () =>
        !controller.signal.aborted &&
        !guest.isDestroyed() &&
        !host.isDestroyed() &&
        guest.mainFrame === frame &&
        deps.isCurrent();
      const cancel = () => controller.abort();
      const pageCancel = (source: Electron.IpcMainEvent) => {
        if (source.sender === guest && source.senderFrame === frame) cancel();
      };
      guest.ipc.on('ghost-page:cancel-model-picker', pageCancel);
      const navigation = (
        _event: unknown,
        _url: string,
        sameDocument: boolean,
        mainFrame: boolean,
      ) => {
        if (mainFrame && !sameDocument) cancel();
      };
      const subscriptions: Array<() => void> = [];
      const makePageAnchor = () => ({
        guestId: guest.id,
        rect: anchor,
        zoomFactor: guest.getZoomFactor() / host.getZoomFactor(),
      });
      const present = (presentation: PluginModelPickerPresentation | PluginDecisionModelPickerPresentation) => {
        if (!current()) return false;
        deps.issueReply(presentation.requestId, current);
        deps.push('ghosts:model-picker:request', presentation);
        presented = true;
        return true;
      };
      try {
        for (const contents of [guest, host]) {
          subscriptions.push(subscribeWebContentsEvents(contents,
            ['destroyed', cancel, 'once'],
            ['render-process-gone', cancel, 'once'],
            ['did-start-navigation', navigation],
          ));
        }
        if (isDecisions) {
          const decorate = (
            presentation: PluginDecisionModelPickerPresentation,
          ): PluginDecisionModelPickerPresentation => ({
            ...presentation,
            pageAnchor: makePageAnchor(),
            ...(clearOption ? { clearOption } : {}),
          });
          return await deps.picker().requestDecision(
            deps.instanceId,
            {
              ...(options.initial !== undefined ? { initial: options.initial } : {}),
              allowRemote: options.allowRemote ?? true,
              ...(options.extraOptions !== undefined ? { extraOptions: options.extraOptions } : {}),
            },
            current,
            controller.signal,
            {
              id: host.id,
              supportsRemoteRoutes: true,
              supportsDecisionPicker: true,
              allowClear: Boolean(clearOption),
              isCurrent: current,
              send: () => false,
              sendDecision: (presentation) => current() && present(decorate(presentation)),
              updateDecision: (presentation) => {
                if (!current()) return;
                deps.push('ghosts:model-picker:request', decorate(presentation));
              },
              dismiss: (requestId) => {
                if (!host.isDestroyed()) deps.push('ghosts:model-picker:dismissed', { requestId });
              },
            },
          );
        }
        return await deps.picker().request(
          deps.instanceId,
          {
            ...(options.initial !== undefined ? { initial: options.initial } : {}),
            allowRemote: options.allowRemote ?? true,
          },
          current,
          controller.signal,
          {
            id: host.id,
            supportsRemoteRoutes: true,
            allowClear: Boolean(clearOption),
            isCurrent: current,
            send: (request) => {
              if (!current()) return false;
              const presentation: PluginModelPickerPresentation = {
                ...request,
                pageAnchor: makePageAnchor(),
                ...(clearOption ? { clearOption } : {}),
              };
              return present(presentation);
            },
            dismiss: (requestId) => {
              if (!host.isDestroyed()) deps.push('ghosts:model-picker:dismissed', { requestId });
            },
          },
        );
      } finally {
        guest.ipc.removeListener('ghost-page:cancel-model-picker', pageCancel);
        for (const dispose of subscriptions) dispose();
        if (presented && current()) guest.focus();
      }
    },
  );
}
