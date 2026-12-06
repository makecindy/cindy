/**
 * Host IPC bindings for the `plugin-author` registry family:
 * - `plugin-author:add-maintainer`
 * - `plugin-author:cancel-review`
 * - `plugin-author:department-members`
 * - `plugin-author:departments`
 * - `plugin-author:list-plugins`
 * - `plugin-author:lookup-colleagues`
 * - `plugin-author:maintainers`
 * - `plugin-author:plugin`
 * - `plugin-author:releases`
 * - `plugin-author:remove-maintainer`
 * - `plugin-author:search-colleagues`
 * - `plugin-author:update-plugin`
 *
 * The Desktop and the Host share the zero-Electron handlers in
 * `plugin-author/handlersCore.ts`; only the API client wiring differs. Each call
 * gets its own (stateless) client whose every physical request carries the
 * admission captured when the call entered: the owner, the profile hold
 * generation and the call's abort signal. The last check runs in the same
 * synchronous step as the transport dispatch, so a hold or an account switch
 * that lands while a token, a proxy route or a preceding read is awaited stops
 * the write before it leaves. A write already dispatched is never replayed.
 */

import { PluginProtocolError } from '@cindy/plugin-protocol';
import { z } from 'zod';

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { PluginAuthorApi, type AuthorFetch } from '../../../desktop/src/main/plugin-author/api.js';
import {
  createPluginAuthorManagementHandlers,
  createPluginAuthorPickerHandlers,
  mapPluginAuthorError,
} from '../../../desktop/src/main/plugin-author/handlersCore.js';
import { RequestNotSentError } from '../../../desktop/src/main/serverApiClient.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcHandlerContext } from './index.js';

export interface PluginAuthorIpcDeps {
  pluginAuthor: {
    fetch: AuthorFetch;
    pluginBaseUrl(): string;
    authBaseUrl(): string;
    clientVersion(): string;
    /** Stable org identity of the signed-in member; null outside an organization. */
    ownerKey(): string | null;
    isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
    isOwnerBoundaryPending(): boolean;
  };
  /** Profile-writability guard (the hold for a desktop handover). */
  assertWritable(): void;
  /** Hold generation; a write admitted before a whole hold cycle must not go out after it. */
  profileHoldGeneration(): number;
}

type Handlers = ReturnType<typeof createPluginAuthorManagementHandlers>
  & ReturnType<typeof createPluginAuthorPickerHandlers>;

export function pluginAuthorIpcBindings(
  { pluginAuthor: deps, assertWritable, profileHoldGeneration }: PluginAuthorIpcDeps,
): Record<string, HostIpcBinding> {
  const assertCurrent = (ctx: HostIpcHandlerContext) => {
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };

  /** Handlers whose requests are admitted for this call only. Runs synchronously at entry. */
  const handlersFor = (ctx: HostIpcHandlerContext): Handlers => {
    const holdGeneration = profileHoldGeneration();
    const admitRead = () => {
      ctx.signal.throwIfAborted();
      assertCurrent(ctx);
    };
    const admitWrite = () => {
      admitRead();
      if (profileHoldGeneration() !== holdGeneration) {
        throwIpcError('PRECONDITION_FAILED', 'Profile was handed over while this request waited');
      }
      assertWritable();
    };
    const fetch: AuthorFetch = (apiPath, options) => deps.fetch(apiPath, {
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, ctx.signal]) : ctx.signal,
      // Reads stay allowed during a hold (a write's preceding detail read included);
      // anything else changes the server and needs the write admission.
      beforeDispatch: (options.method ?? 'GET').toUpperCase() === 'GET' ? admitRead : admitWrite,
    });
    const api = new PluginAuthorApi({
      fetch,
      pluginBaseUrl: deps.pluginBaseUrl,
      authBaseUrl: deps.authBaseUrl,
      clientVersion: deps.clientVersion,
      ownerKey: () => (deps.isOwnerBoundaryPending() ? null : deps.ownerKey()),
    });
    return {
      ...createPluginAuthorManagementHandlers(() => api),
      ...createPluginAuthorPickerHandlers(() => api),
    };
  };

  const handler = (action: (handlers: Handlers, raw: unknown) => unknown): HostIpcBinding => async ([raw], ctx) => {
    // The route checked the ingress owner; a response that arrives after the
    // account moved on is dropped here before the route maps it to
    // owner_scope_changed.
    assertCurrent(ctx);
    try {
      const result = await action(handlersFor(ctx), raw);
      assertCurrent(ctx);
      return result;
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof PluginProtocolError) {
        throwIpcError('INVALID_PARAMS', 'Invalid plugin author request');
      }
      if (error instanceof RequestNotSentError) {
        // Not sent: report the admission that refused it. An aborted caller is answered
        // by the route; the other non-IPC refusal is the server API's own account check.
        if (isIpcError(error.cause) || ctx.signal.aborted) throw error.cause;
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      mapPluginAuthorError(error);
    }
  };

  return {
    'plugin-author:add-maintainer': handler((h, raw) => h.addMaintainer(raw)),
    'plugin-author:cancel-review': handler((h, raw) => h.cancelReview(raw)),
    'plugin-author:department-members': handler((h, raw) => h.departmentMembers(raw)),
    'plugin-author:departments': handler(h => h.departments()),
    'plugin-author:list-plugins': handler((h, raw) => h.listPlugins(raw)),
    'plugin-author:lookup-colleagues': handler((h, raw) => h.lookupColleagues(raw)),
    'plugin-author:maintainers': handler((h, raw) => h.maintainers(raw)),
    'plugin-author:plugin': handler((h, raw) => h.plugin(raw)),
    'plugin-author:releases': handler((h, raw) => h.releases(raw)),
    'plugin-author:remove-maintainer': handler((h, raw) => h.removeMaintainer(raw)),
    'plugin-author:search-colleagues': handler((h, raw) => h.searchColleagues(raw)),
    'plugin-author:update-plugin': handler((h, raw) => h.updatePlugin(raw)),
  };
}
