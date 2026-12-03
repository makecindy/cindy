// Drawer reads share outstanding requests, including a quick close and reopen. The
// reporting computer supplies one complete snapshot; adding several would double-count.
const reuseMs = 30_000;
const positive = value => Number.isFinite(value) && value > 0 ? value : 0;
const sum = values => values.reduce((n, value) => n + positive(value), 0);
const unsupported = error => [error?.code, error?.message].some(value => String(value).includes('CHANNEL_NOT_ALLOWED'));

function compactTokens(value, locale) {
  const unit = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']].find(([size]) => value >= size);
  return unit ? (value / unit[0]).toLocaleString(locale, { maximumFractionDigits: 1 }) + unit[1] : value.toLocaleString(locale);
}

function history(usage, days) {
  const models = usage.models?.length && usage.daily.every(day =>
    day?.modelTokens?.length === usage.models.length + 1 && day?.models?.length === usage.models.length + 1);
  const data = models ? days.map(day => day.modelTokens.map(positive)) :
    days.map(day => {
      const tokens = day?.tokens || [];
      return [positive(tokens[1]), positive(tokens[0]), positive(tokens[2]), sum(tokens.slice(3))];
    });
  const palette = ['teal', 'pink', 'purple', 'indigo', 'orange'];
  const colors = models ? [...usage.models.map((_, i) => palette[i % palette.length]), 'gray'] : ['blue', 'coral', 'yellow', 'gray'];
  let series = colors.map((color, i) => ({ color, indices: [i], count: sum(data.map(day => day[i])) })).filter(bucket => bucket.count);
  if (series.length > 4) {
    const ranked = series.filter(bucket => bucket.color !== 'gray').sort((a, b) => b.count - a.count).slice(0, 3);
    const rest = series.filter(bucket => !ranked.includes(bucket));
    series = [...series.filter(bucket => ranked.includes(bucket)), { color: 'gray', indices: rest.flatMap(bucket => bucket.indices), count: sum(rest.map(bucket => bucket.count)) }];
  }
  const totals = days.map(day => sum(day?.tokens || []));
  const peak = Math.max(1, ...totals);
  return {
    colors: series.map(bucket => bucket.color),
    bars: data.map((values, index) => ({
      fraction: totals[index] / peak,
      segments: series.map(bucket => sum(bucket.indices.map(i => values[i]))),
    })),
  };
}

function summary(snapshot, host, name, locale) {
  const { usage, strings } = snapshot;
  const sources = (snapshot.sources || []).filter(source => source?.kind === 'subscription');
  const days = usage.daily.slice(-30);
  const lastDay = usage.days.at(-1);
  const now = new Date();
  const localDay = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  const updated = snapshot.updatedAtMs ?? snapshot.generatedAtMs;
  const age = updated > 0 ? Math.floor((now.getTime() - updated) / 3_600_000) : 0;
  const old = age >= 24 ? strings?.updatedDays : strings?.updatedHours;
  return {
    kind: 'snapshot', host, name, local: usage.scope === 'local', day: lastDay && lastDay !== localDay ? lastDay : '',
    tokens: days.length ? compactTokens(sum(days.at(-1)?.tokens || []), locale) : '',
    extra: Math.max(0, sources.length - 4),
    stale: age >= 1 ? old?.replace('{{n}}', String(age >= 24 ? Math.floor(age / 24) : age)) || new Date(updated).toLocaleDateString(locale) : '',
    plans: sources.slice(0, 4).map(source => ({
      id: source.id, name: source.name || source.monogram || '', value: source.value == null ? source.label || '—' : source.value + (source.unit || ''),
      fill: Math.min(1, positive(source.fill)), level: source.level || 'normal', when: source.when || '', stale: !!source.stale,
    })),
    ...history(usage, days),
  };
}

export class HomeDrawerReads {
  constructor(management) {
    this.management = management;
    this.cache = new Map();
  }
  scope() {
    const app = this.management.app;
    if (this.client !== app.client || this.epoch !== app.authEpoch || this.owner !== app.session?.id || this.locale !== app.locale) {
      this.client = app.client; this.epoch = app.authEpoch; this.owner = app.session?.id; this.locale = app.locale;
      this.cache.clear(); this.last = undefined;
      clearTimeout(this.badgeTimer); this.badgeTimer = undefined;
    }
    const entitled = app.state.devices.filter(device => !app.directoryRead?.has(device.id));
    const ids = new Set(entitled.map(host => host.id));
    for (const id of this.cache.keys()) if (!ids.has(id)) this.cache.delete(id);
    if (this.last && !ids.has(this.last.host)) this.last = undefined;
    if (!app.directoryReady || !this.owner || !this.client || app.state.networkUnavailable) return [];
    return entitled.filter(device => app.available(device.id) && app.homePresence?.get(device.id) !== false);
  }
  binding() {
    const hosts = this.scope();
    const app = this.management.app;
    return JSON.stringify([this.epoch, this.owner, this.locale, hosts.map(host => [host.id, host.title]),
      app.state.devices.filter(host => !app.directoryRead?.has(host.id)).map(host => host.id)]);
  }
  invalidatePlugins(host) {
    const slot = this.cache.get(host);
    if (!slot?.plugins) return;
    delete slot.plugins;
    if (this.badgeTimer) return;
    const app = this.management.app, epoch = app.authEpoch, client = app.client;
    this.badgeTimer = setTimeout(() => {
      this.badgeTimer = undefined;
      if (app.authEpoch === epoch && app.client === client) app.show({ drawerBadgeRevision: (app.state.drawerBadgeRevision || 0) + 1 });
    }, 200);
  }
  read(kind, host) {
    let slot = this.cache.get(host);
    if (!slot) this.cache.set(host, slot = {});
    const saved = slot[kind];
    if (saved && saved.until > Date.now()) return saved.promise;
    const view = this.management.open(kind, host);
    const entry = { until: Infinity };
    const request = kind === 'plugins' ? view.hasUnreadPlugins() : view.usageSnapshot();
    entry.promise = request.then(result => {
      entry.until = Date.now() + reuseMs;
      return result;
    }).catch(error => {
      if (unsupported(error)) entry.until = Date.now() + reuseMs;
      else if (slot[kind] === entry) delete slot[kind];
      throw error;
    }).finally(() => view.close());
    slot[kind] = entry;
    return entry.promise;
  }
  async usage(visible) {
    const hosts = this.scope();
    const app = this.management.app, owner = this.owner, epoch = this.epoch, client = this.client;
    const current = () => visible() && app.session?.id === owner && app.authEpoch === epoch && app.client === client;
    const rank = host => host.id === this.last?.host ? 0 : host.platform === 'darwin' ? 1 : 2;
    let tooOld = 0;
    for (const host of hosts.sort((a, b) => rank(a) - rank(b))) {
      if (!current()) break;
      try {
        const snapshot = await this.read('usage', host.id);
        if (snapshot && current() && this.scope().some(candidate => candidate.id === host.id)) {
          this.last = { host: host.id, name: host.title, snapshot };
          return summary(snapshot, host.id, host.title, this.locale);
        }
      } catch (error) { if (unsupported(error)) tooOld++; }
    }
    this.scope();
    if (current() && this.last) return summary(this.last.snapshot, this.last.host, this.last.name, this.locale);
    return { kind: hosts.length && tooOld === hosts.length ? 'update' : 'waiting' };
  }
  async unread(visible) {
    const hosts = this.scope();
    const app = this.management.app, owner = this.owner, epoch = this.epoch, client = this.client;
    const current = () => visible() && app.session?.id === owner && app.authEpoch === epoch && app.client === client;
    // Reading the plugin collection neither opens a panel nor acknowledges its badge.
    for (let i = 0; i < hosts.length && current(); i += 3) {
      const group = hosts.slice(i, i + 3);
      const entries = group.map(host => this.read('plugins', host.id));
      const flags = await Promise.all(entries.map(entry => entry.catch(() => false)));
      const allowed = new Set(this.scope().map(host => host.id));
      if (current() && flags.some((flag, j) => flag && allowed.has(group[j].id) && this.cache.get(group[j].id)?.plugins?.promise === entries[j])) return true;
    }
    return false;
  }
}
