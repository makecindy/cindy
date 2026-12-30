import { isDraftAppend, validDraftAppendText, type GhostHostUi } from '@cindy/plugin-protocol';
import { projectMessageDisplay } from './messageAction.js';
import { PLUGIN_UI_INTEREST_LIMIT, pluginUiInterestKey, type PluginUiInterest, type PluginUiTarget, type PluginUiControlState, type PluginUiStateChange } from '../../shared/pluginUi.js';

interface Interest extends PluginUiInterest { authority: object }
interface Group { remote: PluginUiInterest[]; owner: string; epoch: string; interests: Map<string, Interest> }
interface Snapshot { owner: string; authority: object; change: PluginUiStateChange }

export class NativePluginUiState {
  private groups = new Map<string, Group>();
  private routes = new Map<string, Set<string>>();
  private byInstance = new Map<string, Map<string, Set<string>>>();
  private latest = new Map<string, Snapshot>();
  private demands = new Map<string, PluginUiInterest[]>();
  private pending = new Map<string, { group: Group; changes: Map<string, PluginUiStateChange> }>();
  private scheduled = false;
  private revision = 0;
  private remoteSequence = 0;
  private remoteSubscriptions = new Map<string, { authority: object; id: string }>();
  constructor(private readonly deps: {
    owner(): string;
    remoteAvailable?(deviceId: string): boolean;
    authority(interest: PluginUiInterest): object | undefined;
    staticDraftAppend?(entry: PluginUiInterest): boolean;
    messageHost?(instance: string, itemTemplateId?: string): GhostHostUi | undefined;
    send(caller: string, epoch: string, updates: PluginUiStateChange[]): void;
    demand(instance: string, consumers: PluginUiInterest[]): void;
    initialRevision?: number;
  }) { this.revision = deps.initialRevision ?? 0; }

  private authority(entry: PluginUiInterest) {
    if (entry.deviceId && !this.deps.remoteAvailable?.(entry.deviceId)) return undefined;
    return this.deps.authority(entry);
  }

  refreshRemote(): void {
    for (const [caller, group] of [...this.groups]) {
      if (!group.remote.length || group.owner !== this.deps.owner()) continue;
      if (!group.remote.some(entry => this.authority(entry) !== group.interests.get(pluginUiInterestKey(entry))?.authority)) continue;
      const local = [...group.interests.values()].filter(entry => !entry.deviceId);
      const updates = this.subscribe(caller, group.epoch, [...local, ...group.remote]);
      const current = this.groups.get(caller);
      for (const [key, entry] of group.interests) {
        if (entry.deviceId && !current?.interests.has(key))
          updates.push({ key, revision: ++this.revision, state: { visible: false } });
      }
      if (updates.length) {
        try { this.deps.send(caller, group.epoch, updates); } catch { this.release(caller); }
      }
    }
  }

  consumers(instance: string): PluginUiInterest[] | undefined {
    const entries = this.demands.get(instance);
    if (!entries) return undefined;
    const current = entries.filter(entry => {
      const key = pluginUiInterestKey(entry);
      return [...this.routes.get(key) ?? []].some(caller => {
        const group = this.groups.get(caller), binding = group?.interests.get(key);
        return group?.owner === this.deps.owner() && binding && this.authority(binding) === binding.authority;
      });
    });
    return current.length ? current : undefined;
  }

  snapshot(caller: string, interest: PluginUiInterest): PluginUiControlState | undefined {
    const group = this.groups.get(caller), key = pluginUiInterestKey(interest);
    const entry = group?.interests.get(key), snapshot = this.latest.get(key);
    return group?.owner === this.deps.owner() && entry && this.authority(entry) === entry.authority &&
      snapshot?.owner === group.owner && snapshot.authority === entry.authority ? snapshot.change.state : undefined;
  }

  draftSnapshot(caller: string, interest: PluginUiInterest, authority: object) {
    const group = this.groups.get(caller), key = pluginUiInterestKey(interest);
    const entry = group?.interests.get(key);
    if (!group || group.owner !== this.deps.owner() || !entry || entry.authority !== authority ||
        this.authority(entry) !== authority) return;
    const latest = this.latest.get(key);
    if (!latest) return null;
    return latest.owner === group.owner && latest.authority === authority ? latest.change : undefined;
  }

  subscribe(caller: string, epoch: string, entries: PluginUiInterest[]): PluginUiStateChange[] {
    const changed = new Set<string>();
    const retained = new Map(this.latest);
    this.remove(caller, changed);
    const group: Group = { remote: entries.filter(entry => entry.deviceId), owner: this.deps.owner(), epoch, interests: new Map() };
    this.groups.set(caller, group);
    for (const entry of entries) {
      const authority = this.authority(entry);
      if (!authority) continue;
      const key = pluginUiInterestKey(entry);
      if (group.interests.has(key)) continue;
      if (entry.deviceId && this.remoteSubscriptions.get(key)?.authority !== authority)
        this.remoteSubscriptions.set(key, { authority, id: String(++this.remoteSequence) });
      group.interests.set(key, { ...entry, authority });
      const snapshot = retained.get(key);
      if (snapshot?.owner === group.owner && snapshot.authority === authority) this.latest.set(key, snapshot);
      else if (snapshot) this.latest.delete(key);
      let routes = this.routes.get(key);
      if (!routes) { routes = new Set(); this.routes.set(key, routes); }
      routes.add(caller);
      let positions = this.byInstance.get(entry.instanceId);
      if (!positions) { positions = new Map(); this.byInstance.set(entry.instanceId, positions); }
      let keys = positions.get(entry.id);
      if (!keys) { keys = new Set(); positions.set(entry.id, keys); }
      keys.add(key); changed.add(entry.instanceId);
    }
    this.updateDemand(changed);
    return [...group.interests].flatMap(([key, entry]) => {
      const snapshot = this.latest.get(key);
      if (snapshot?.owner === group.owner && snapshot.authority === entry.authority) return [snapshot.change];
      if (this.deps.staticDraftAppend?.(entry)) return [{ key, revision: 0, state: {} }];
      return entry.deviceId ? [{ key, revision: ++this.revision, state: {} }] : [];
    });
  }

  release(caller: string): void {
    const changed = new Set<string>(); this.remove(caller, changed); this.updateDemand(changed);
  }

  private remove(caller: string, changed: Set<string>) {
    const group = this.groups.get(caller);
    this.groups.delete(caller); this.pending.delete(caller);
    for (const [key, entry] of group?.interests ?? []) {
      const routes = this.routes.get(key); routes?.delete(caller);
      if (!routes?.size) {
        this.routes.delete(key); this.latest.delete(key);
        const positions = this.byInstance.get(entry.instanceId);
        const keys = positions?.get(entry.id); keys?.delete(key);
        if (!keys?.size) positions?.delete(entry.id);
        if (!positions?.size) this.byInstance.delete(entry.instanceId);
      }
      changed.add(entry.instanceId);
    }
  }

  private updateDemand(instances: Set<string>) {
    for (const key of this.remoteSubscriptions.keys()) if (!this.routes.has(key)) this.remoteSubscriptions.delete(key);
    for (const instance of instances) {
      const entries = new Map<string, PluginUiInterest>();
      for (const keys of this.byInstance.get(instance)?.values() ?? []) for (const key of keys) {
        const caller = this.routes.get(key)?.values().next().value;
        const entry = caller && this.groups.get(caller)?.interests.get(key);
        if (entry) entries.set(key, { instanceId: instance, id: entry.id, sessionId: entry.sessionId ?? null,
          ...(entry.deviceId ? { deviceId: entry.deviceId, subscriptionId: this.remoteSubscriptions.get(key)?.id } : {}),
          ...(entry.clientId ? { clientId: entry.clientId } : {}) });
      }
      const next = [...entries].sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) => entry);
      if (JSON.stringify(next) === JSON.stringify(this.demands.get(instance) ?? [])) continue;
      if (next.length) this.demands.set(instance, next); else this.demands.delete(instance);
      this.deps.demand(instance, next);
    }
  }

  publish(instance: string, id: string, target: PluginUiTarget | undefined, build: () => PluginUiControlState): boolean {
    return this.prepare(instance, id, target, build, { length: 0 })();
  }

  publishBatch(instance: string, updates: readonly { id: string; target?: PluginUiTarget; state: PluginUiControlState }[]) {
    const budget = { length: 0 };
    return updates.map(input => this.prepare(instance, input.id, input.target, () => input.state, budget)).map(commit => commit());
  }

  private prepare(instance: string, id: string, target: PluginUiTarget | undefined, build: () => PluginUiControlState, budget: { length: number }) {
    const keys = this.byInstance.get(instance)?.get(id);
    if (!keys?.size) return () => false;
    const selected = target ? [pluginUiInterestKey({ instanceId: instance, id, ...target })] : keys;
    const deliveries: Array<{ caller: string; group: Group; key: string }> = [];
    for (const key of selected) for (const caller of this.routes.get(key) ?? []) {
      const group = this.groups.get(caller), entry = group?.interests.get(key);
      if (entry?.deviceId && (!target || target.subscriptionId !== this.remoteSubscriptions.get(key)?.id)) continue;
      if (group && entry && group.owner === this.deps.owner() && this.authority(entry) === entry.authority)
        deliveries.push({ caller, group, key });
    }
    if (!deliveries.length) return () => false;
    const raw = build();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        raw.title !== undefined && (typeof raw.title !== 'string' || raw.title.length > 200) ||
        raw.value !== undefined && (typeof raw.value !== 'string' || raw.value.length > 256) ||
        raw.disabled !== undefined && typeof raw.disabled !== 'boolean' || raw.visible !== undefined && typeof raw.visible !== 'boolean')
      throw new Error('MCP_APP_INVALID_CONTROL_STATE');
    const ids = new Set<string>();
    if (raw.items !== undefined && (!Array.isArray(raw.items) || raw.items.length > PLUGIN_UI_INTEREST_LIMIT))
      throw new Error('MCP_APP_INVALID_CONTROL_STATE');
    const template = raw.items && this.deps.messageHost?.(instance, id)?.contributions?.find(entry => entry.id === id);
    const append = template?.dynamicItems && isDraftAppend(template);
    const items = raw.items?.map(item => {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id || item.id.length > 256 || ids.has(item.id) ||
          typeof item.title !== 'string' || !item.title.trim() || item.title.length > 200 ||
          item.icon !== undefined && (typeof item.icon !== 'string' || item.icon.length > 64) ||
          item.disabled !== undefined && typeof item.disabled !== 'boolean' || item.visible !== undefined && typeof item.visible !== 'boolean')
        throw new Error('MCP_APP_INVALID_CONTROL_STATE');
      if (append && (!validDraftAppendText(item.appendText) || (budget.length += item.appendText.length) > 65536))
        throw new Error('MCP_APP_INVALID_CONTROL_STATE');
      ids.add(item.id);
      return { id: item.id, title: item.title, ...(append ? { appendText: item.appendText } : {}), ...(item.icon !== undefined ? { icon: item.icon } : {}),
        ...(item.disabled !== undefined ? { disabled: item.disabled } : {}), ...(item.visible !== undefined ? { visible: item.visible } : {}) };
    });
    const state = { ...(raw.title !== undefined ? { title: raw.title } : {}), ...(raw.value !== undefined ? { value: raw.value } : {}),
      ...(raw.disabled !== undefined ? { disabled: raw.disabled } : {}), ...(raw.visible !== undefined ? { visible: raw.visible } : {}),
      ...(items !== undefined ? { items } : {}),
      ...(raw.message !== undefined ? { message: projectMessageDisplay(this.deps.messageHost?.(instance), id, target, raw.message) } : {}) };
    return () => {
      const revision = ++this.revision;
      for (const { caller, group, key } of deliveries) {
        const change = { key, revision, state };
        this.latest.set(key, { owner: group.owner, authority: group.interests.get(key)!.authority, change });
        let pending = this.pending.get(caller);
        if (!pending) { pending = { group, changes: new Map() }; this.pending.set(caller, pending); }
        pending.changes.set(key, change);
      }
      if (!this.scheduled) { this.scheduled = true; queueMicrotask(() => this.flush()); }
      return true;
    };
  }

  private flush() {
    this.scheduled = false;
    const pending = this.pending; this.pending = new Map();
    for (const [caller, { group, changes }] of pending) {
      if (this.groups.get(caller) !== group || group.owner !== this.deps.owner()) continue;
      const current = [...changes.values()].filter(change => {
        const entry = group.interests.get(change.key);
        return entry && this.authority(entry) === entry.authority;
      });
      if (!current.length) continue;
      try { this.deps.send(caller, group.epoch, current); } catch { this.release(caller); }
    }
  }
}
