import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderFileSelection } from '../../../../desktop/src/main/host-window-adapters/m7ProviderImportPicker.js';
import { getActiveCatalog } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { listCustomProvidersWithRowIdentity } from '../../../../desktop/src/main/maker-host/custom-provider-store.js';
import { createProviderImportCommands } from '../../../../desktop/src/main/provider-import/providerImportCommandsCore.js';
import { createProviderImportDraftsFromFile, equivalentLocalProvider, localProviderImportDraft, MAX_PROVIDER_IMPORT_FILE_BYTES } from '../../../../desktop/src/main/provider-import/providerImport.js';
import { localSourceContext, readLocalProviderSource, SOURCE_IDS } from '../../../../desktop/src/main/provider-import/local/sources.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostProviderConfig } from '../provider-config.js';
import { captureProviderDocument, type ProviderAuthority } from './providerDraftMemory.js';

type Document = ReturnType<typeof captureProviderDocument>;
type Configuration = Pick<ReturnType<typeof createHostProviderConfig>, 'list' | 'publicViewsReadOnly' | 'mutationSecrets'>;

function changed(): never { return throwIpcError('PRECONDITION_FAILED', 'Provider import changed; select or scan again'); }

async function readSelection(picked: ProviderFileSelection, doc: Document) {
  const verify = (stat: BigIntStats) => {
    if (!stat.isFile() || !stat.ino || String(stat.dev) !== picked.dev || String(stat.ino) !== picked.ino ||
        String(stat.ctimeNs) !== picked.ctime || String(stat.size) !== picked.size) changed();
    if (stat.size > BigInt(MAX_PROVIDER_IMPORT_FILE_BYTES)) throwIpcError('PROVIDER_IMPORT_FILE_TOO_LARGE', 'Provider file too large');
  };
  const checkName = () => {
    doc.admit();
    if (picked.document !== doc.document || realpathSync.native(picked.file) !== picked.file) changed();
    verify(lstatSync(picked.file, { bigint: true }));
  };
  checkName();
  const handle = await open(picked.file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    verify(await handle.stat({ bigint: true }));
    const bytes = Buffer.alloc(Number(picked.size));
    let offset = 0;
    while (offset < bytes.length) {
      doc.admit();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) changed();
      offset += bytesRead;
    }
    verify(await handle.stat({ bigint: true }));
    checkName();
    return bytes;
  } finally { await handle.close(); }
}

export function createProviderDiscoveryImport(ports: ProviderAuthority & {
  config: Configuration;
  pick(caller: HostIpcHandlerContext): Promise<ProviderFileSelection | null>;
}) {
  const commands = createProviderImportCommands();
  let closed = false;
  type Ticket = { identity: object; document: string; scope: Document['scope']; lease: Document['lease']; revision: string; expires: number };
  const tickets = new Map<string, Ticket>();
  function forget(id: string, ticket: Ticket) {
    commands.cancel(id, ticket.scope);
    tickets.delete(id);
  }
  function capture(caller: HostIpcHandlerContext) {
    const doc = captureProviderDocument(ports, caller, () => { if (closed) changed(); });
    for (const [id, ticket] of tickets) if (ticket.expires <= Date.now()) forget(id, ticket);
    return doc;
  }
  function own(doc: Document, id: string) {
    const ticket = tickets.get(id);
    if (!ticket || ticket.document !== doc.document || ticket.identity !== doc.identity || ticket.lease !== doc.lease ||
        ticket.scope.generation !== doc.scope.generation || ticket.scope.dataOwnerId !== doc.scope.dataOwnerId) changed();
    return ticket;
  }
  async function configSnapshot(doc: Document) {
    doc.admit();
    const before = await listCustomProvidersWithRowIdentity();
    doc.admit();
    const views = await ports.config.publicViewsReadOnly();
    doc.admit();
    const rows = await listCustomProvidersWithRowIdentity();
    doc.admit();
    if (JSON.stringify(before) !== JSON.stringify(rows)) changed();
    const presets = getActiveCatalog().presets ?? [];
    const revision = createHash('sha256').update(JSON.stringify([rows, views, presets])).digest('hex');
    return { revision, presets, views };
  }
  function remember(doc: Document, ids: string[], revision: string) {
    try {
      doc.admit();
      for (const id of ids) tickets.set(id, { identity: doc.identity, document: doc.document, scope: doc.scope, lease: doc.lease, revision, expires: Date.now() + 600000 });
    } catch (error) {
      for (const id of ids) commands.cancel(id, doc.scope);
      throw error;
    }
  }
  async function equivalent(doc: Document, id: string, check: () => void) {
    const draft = localProviderImportDraft(id, doc.scope);
    check();
    const providers = await ports.config.list({ migrate: false });
    check();
    for (const config of providers) {
      if (draft.kind !== 'custom' || !equivalentLocalProvider(draft, config, draft.keys)) continue;
      const keys: Partial<Record<'claude-code' | 'pi' | 'codex', string>> = {};
      let readable = true;
      for (const agent of ['claude-code', 'pi', 'codex'] as const) {
        if (!config.runtimes[agent]) continue;
        const key = ports.config.mutationSecrets.readKey(config.id, agent);
        if (key !== null && typeof key !== 'string') { readable = false; break; }
        if (typeof key === 'string') keys[agent] = key;
      }
      if (readable && equivalentLocalProvider(draft, config, keys)) return config.id;
    }
  }
  return {
    async scan(caller: HostIpcHandlerContext) {
      const doc = capture(caller);
      const { revision } = await configSnapshot(doc);
      const result = await commands.scan(doc.scope, localSourceContext(), SOURCE_IDS, readLocalProviderSource, id => equivalent(doc, id, doc.admit), doc.admit);
      remember(doc, result.items.map(item => item.importId), revision);
      doc.reply();
      return result;
    },
    async file(caller: HostIpcHandlerContext) {
      const doc = capture(caller);
      const picked = await ports.pick(caller);
      doc.reply();
      if (!picked) return null;
      if (picked.document !== doc.document) changed();
      const { revision } = await configSnapshot(doc);
      const bytes = await readSelection(picked, doc);
      doc.admit();
      const ids = createProviderImportDraftsFromFile(bytes, doc.scope);
      remember(doc, ids, revision);
      doc.reply();
      return ids.length === 1 ? ids[0] : ids;
    },
    async edit(caller: HostIpcHandlerContext, id: string, input: unknown) {
      const doc = capture(caller);
      const ticket = own(doc, id);
      if ((await configSnapshot(doc)).revision !== ticket.revision) changed();
      doc.admit();
      own(doc, id);
      const item = await commands.edit(id, input, doc.scope, candidate => equivalent(doc, candidate, doc.reply), doc.reply);
      doc.reply();
      return item;
    },
    async preview(caller: HostIpcHandlerContext, id: string, target?: unknown) {
      const doc = capture(caller);
      const ticket = own(doc, id);
      const { revision, views, presets } = await configSnapshot(doc);
      doc.admit();
      own(doc, id);
      if (ticket.revision !== revision) changed();
      const result = commands.preview(id, doc.scope, views, target, presets);
      doc.reply();
      return result;
    },
    cancel(caller: HostIpcHandlerContext, id: string) {
      const doc = capture(caller);
      forget(id, own(doc, id));
      doc.reply();
    },
    close() {
      closed = true;
      for (const [id, ticket] of tickets) forget(id, ticket);
    },
  };
}
