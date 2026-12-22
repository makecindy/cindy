import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import type { BrowserWindow, Rectangle, WebContents, WebFrameMain } from 'electron';
import {
  NATIVE_PLUGIN_MODEL_PICKER_AVOIDANCE,
  NATIVE_PLUGIN_MODEL_PICKER_CONTROL,
  type PluginModelPickerAvoidance,
  type PluginModelPickerPageAnchor,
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

export interface NativePluginModelPickerSurface {
  window: BrowserWindow;
  hostFrame: WebFrameMain;
  generation: number;
  signal: AbortSignal;
  getBounds(): Rectangle;
  isVisible(): boolean;
  subscribeHidden(listener: () => void): () => void;
  beginAvoidance(): ((restoreFocus: boolean) => void) | undefined;
}

export function installGhostPageModelPicker(deps: {
  guest: WebContents;
  host: WebContents;
  instanceId: string;
  native?: NativePluginModelPickerSurface;
  isCurrent(): boolean;
  picker(): GhostModelPicker;
  issueReply(requestId: string, current: () => boolean): void;
  push(channel: string, payload: unknown): void;
}): void {
  const { guest, host, native } = deps;
  guest.ipc.handle(
    'ghost-page:pick-model',
    async (
      event,
      input: unknown,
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
        !deps.isCurrent() ||
        (native && (host.mainFrame !== native.hostFrame || !native.isVisible()))
      )
        return denied();
      const invocation = native && input && typeof input === 'object' && !Array.isArray(input)
        ? input as Record<string, unknown> : undefined;
      const callId = typeof invocation?.callId === 'string' && /^\d{1,10}(?:-\d{1,10}){3}$/.test(invocation.callId)
        ? invocation.callId : undefined;
      const raw = native ? invocation?.options : input;
      if ((native && (!callId || Object.keys(invocation ?? {}).length !== 2)) || !raw || typeof raw !== 'object' || Array.isArray(raw))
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
      let pageAnchor: PluginModelPickerPageAnchor | undefined;
      let pending: PluginModelPickerPresentation | PluginDecisionModelPickerPresentation | undefined;
      let receipt: PluginModelPickerAvoidance | undefined;
      let expectedHidden = false;
      let restoreFocus = true;
      let releaseAvoidance: ((restoreFocus: boolean) => void) | undefined;
      const current = () =>
        !controller.signal.aborted &&
        !guest.isDestroyed() &&
        !host.isDestroyed() &&
        guest.mainFrame === frame &&
        deps.isCurrent() &&
        (!native || (host.mainFrame === native.hostFrame && !frame.detached &&
          !native.hostFrame.detached && native.isVisible()));
      const cancel = () => controller.abort();
      const cancelWithoutFocus = () => {
        restoreFocus = false;
        cancel();
      };
      const fromPage = (source: Electron.IpcMainEvent) =>
        source.sender === guest && source.senderFrame === frame;
      const pageCancel = (source: Electron.IpcMainEvent) => {
        if (fromPage(source)) cancel();
      };
      const navigation = (
        _event: unknown,
        _url: string,
        sameDocument: boolean,
        mainFrame: boolean,
      ) => {
        if (mainFrame && (native || !sameDocument)) cancelWithoutFocus();
      };
      const subscriptions: Array<() => void> = [];
      const makePageAnchor = () => ({
        guestId: guest.id,
        rect: anchor,
        zoomFactor: guest.getZoomFactor() / host.getZoomFactor(),
      });
      const show = (presentation: PluginModelPickerPresentation | PluginDecisionModelPickerPresentation) => {
        deps.issueReply(presentation.requestId, current);
        deps.push('ghosts:model-picker:request', presentation);
        presented = true;
      };
      const present = (presentation: PluginModelPickerPresentation | PluginDecisionModelPickerPresentation) => {
        if (!current()) return false;
        if (!native) show(presentation);
        else {
          if (!callId) return false;
          pending = presentation;
          receipt = {
            callId, requestId: presentation.requestId,
            generation: native.generation, reason: 'picker-avoidance',
          };
          frame.send(NATIVE_PLUGIN_MODEL_PICKER_AVOIDANCE, receipt);
        }
        return true;
      };
      const control = (source: Electron.IpcMainEvent, id: unknown, action: unknown, value: unknown) => {
        if (!native || !fromPage(source) || id !== callId || controller.signal.aborted) return;
        const candidate = value as Partial<PluginModelPickerAvoidance> | undefined;
        const matches = receipt && candidate?.requestId === receipt.requestId &&
          candidate.callId === receipt.callId && candidate.generation === receipt.generation &&
          candidate.reason === receipt.reason;
        if (action === 'hidden') {
          if (expectedHidden && matches && current()) expectedHidden = false;
          else cancel();
        } else if (action === 'cancel') cancel();
        else if (action === 'armed' && pending && matches) {
          if (!current()) { cancel(); return; }
          const selection = pending;
          pending = undefined;
          try {
            const bounds = native.getBounds();
            const hostZoom = host.getZoomFactor();
            const guestZoom = guest.getZoomFactor();
            if (!Number.isFinite(hostZoom) || hostZoom <= 0 || !Number.isFinite(guestZoom) || guestZoom <= 0 ||
                !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y) ||
                !(bounds.width > 0) || !(bounds.height > 0) ||
                !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) {
              cancel();
              return;
            }
            pageAnchor = {
              guestId: guest.id, rect: anchor, zoomFactor: guestZoom / hostZoom,
              nativeSlot: { generation: native.generation, bounds: {
                x: bounds.x / hostZoom, y: bounds.y / hostZoom,
                width: bounds.width / hostZoom, height: bounds.height / hostZoom,
              } },
            };
            expectedHidden = true;
            releaseAvoidance = native.beginAvoidance();
            if (!releaseAvoidance || !current()) { cancel(); return; }
            show({ ...selection, pageAnchor });
          } catch {
            cancel();
          }
        }
      };
      const release = () => {
        expectedHidden = false;
        pending = undefined;
        receipt = undefined;
        const restore = releaseAvoidance;
        releaseAvoidance = undefined;
        restore?.(restoreFocus);
      };
      const dismiss = (requestId: string) => {
        try {
          if (!host.isDestroyed()) deps.push('ghosts:model-picker:dismissed', { requestId });
        } finally {
          if (native) release();
        }
      };
      try {
        if (native) {
          subscriptions.push(native.subscribeHidden(cancelWithoutFocus));
          guest.ipc.on(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, control);
          subscriptions.push(() => guest.ipc.removeListener(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, control));
          native.signal.addEventListener('abort', cancel, { once: true });
          subscriptions.push(() => native.signal.removeEventListener('abort', cancel));
          const window = native.window;
          window.on('minimize', cancelWithoutFocus).on('hide', cancelWithoutFocus)
            .on('closed', cancelWithoutFocus).on('blur', cancelWithoutFocus).on('resize', cancel);
          subscriptions.push(() => {
            window.removeListener('minimize', cancelWithoutFocus).removeListener('hide', cancelWithoutFocus)
              .removeListener('closed', cancelWithoutFocus).removeListener('blur', cancelWithoutFocus).removeListener('resize', cancel);
          });
        } else {
          guest.ipc.on('ghost-page:cancel-model-picker', pageCancel);
          subscriptions.push(() => guest.ipc.removeListener('ghost-page:cancel-model-picker', pageCancel));
        }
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
                const update = decorate(presentation);
                if (!native || presented) deps.push('ghosts:model-picker:request', { ...update, pageAnchor: pageAnchor ?? update.pageAnchor });
                else if (pending) pending = update;
              },
              dismiss,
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
            dismiss,
          },
        );
      } finally {
        for (const dispose of subscriptions) dispose();
        if (native) release();
        else if (presented && current()) guest.focus();
      }
    },
  );
}
