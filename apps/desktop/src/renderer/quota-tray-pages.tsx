import { useRef, useState, type KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, ArrowUpRight, Info } from 'lucide-react';
import { sumUsageAmount, type MenubarView, type MenubarUsageScopeData } from '../shared/menubarQuota';
import { CINDY_MARK_PATH, CINDY_MARK_TRANSFORM } from '@cindy/model-providers/branding';

export function text(view: MenubarView, key: string, values: Record<string, string | number> = {}): string {
  const n = values.n;
  const plural = typeof n === 'number' ? new Intl.PluralRules(view.locale).select(n) : '';
  const template = view.strings[key + '_' + plural] ?? view.strings[key] ?? view.strings[key + '_other'] ?? '';
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name] ?? ''));
}

export function money(view: MenubarView, value: number, symbol = view.moneySymbol): string {
  return new Intl.NumberFormat(view.locale, {
    style: 'currency',
    currency: symbol === '¥' ? 'CNY' : 'USD',
  }).format(value);
}

export function relative(view: MenubarView, time: number | null, now: number, updated = false): string {
  if (!time) return '';
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  if (!minutes) return text(view, updated ? 'updatedJustNow' : 'activityNow');
  const key = minutes < 60 ? 'Minutes' : minutes < 1440 ? 'Hours' : 'Days';
  const n = Math.floor(minutes / (minutes < 60 ? 1 : minutes < 1440 ? 60 : 1440));
  return text(view, (updated ? 'updated' : 'activity') + key, { n });
}

export function Logo({ svg }: { svg: string }) {
  const document = svg === 'cindy:mark'
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path transform="${CINDY_MARK_TRANSFORM}" d="${CINDY_MARK_PATH}"/></svg>`
    : svg;
  // Image documents cannot execute scripts or navigate the app, unlike inline SVG markup.
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(document);
  return <span className="logo" aria-hidden="true" style={{ maskImage: `url("${url}")` }}/>;
}

export function Chart({ daily, onSelect }: {
  daily: MenubarUsageScopeData['daily']; onSelect?: (index: number | null) => void;
}) {
  const totals = daily.map(day => day.money.reduce((a, b) => a + b, 0));
  const max = Math.max(1, ...totals);
  const points = (series: number[]) => series.map((value, i) =>
    `${i * 100 / Math.max(1, series.length - 1)},${29 - 27 * value / max}`);
  return <svg className="chart" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true"
    onMouseLeave={() => onSelect?.(null)} onMouseMove={event => {
      const bounds = event.currentTarget.getBoundingClientRect();
      onSelect?.(Math.min(daily.length - 1, Math.max(0, Math.round((event.clientX - bounds.left) / bounds.width * (daily.length - 1)))));
    }}>
    {['claude', 'codex', 'pi'].map((name, index) => {
      const lower = daily.map(day => day.money.slice(0, index).reduce((a, b) => a + b, 0));
      const upper = daily.map((day, i) => lower[i] + day.money[index]);
      return <polygon key={name} className={name} points={[...points(upper), ...points(lower).reverse()].join(' ')}/>;
    })}
    <polyline points={points(totals).join(' ')} fill="none" stroke="currentColor" strokeWidth=".6"/>
  </svg>;
}

export function Manage({ view }: { view: MenubarView }) {
  const s = view.strings;
  const bridge = window.quotaTray;
  // The last visible source cannot be hidden, as in the Swift panel: its switch shakes instead.
  const [shaking, setShaking] = useState<{ id: string; at: number } | null>(null);
  const toggle = (id: string, visible: boolean) => !visible && view.manage.filter(row => !row.hidden).length <= 1
    ? setShaking({ id, at: Date.now() }) : bridge.updateSettings({
    hidden: visible ? view.settings.hidden.filter(item => item !== id) : [...view.settings.hidden, id],
    shown: visible ? [...view.settings.shown, id] : view.settings.shown.filter(item => item !== id),
  });
  const move = (id: string, delta: number) => {
    const order = view.manage.map(row => row.id);
    const index = order.indexOf(id);
    [order[index], order[index + delta]] = [order[index + delta], order[index]];
    bridge.updateSettings({ order: [...order, ...view.settings.order.filter(item => !order.includes(item))] });
  };
  return <div className="manage">
    <div className="section-caption"><b>{s.sources}</b><small>{text(view, 'sourcesShown', {
      a: view.manage.filter(row => !row.hidden).length, b: view.manage.length,
    })}</small></div>
    <section className="tile">{view.manage.map((row, index) =>
      <div className="manage-source" key={row.id}>
        <Logo svg={row.logoSvg}/><label><strong>{row.title}</strong><small>{row.subtitle}</small>
          <input type="checkbox" checked={!row.hidden} aria-label={text(view, 'showSource', { name: row.title })}
            key={shaking?.id === row.id ? shaking.at : undefined} data-shake={shaking?.id === row.id}
            onChange={event => toggle(row.id, event.target.checked)}/></label>
        <div className="reorder">
          <button disabled={!index} aria-label={s.moveUp} onClick={() => move(row.id, -1)}><ArrowUp size={14}/></button>
          <button disabled={index === view.manage.length - 1} aria-label={s.moveDown} onClick={() => move(row.id, 1)}><ArrowDown size={14}/></button>
        </div>
      </div>)}</section>
    <h2>{s.other}</h2>
    <section className="tile">
      {(['lowAlert', 'privacy'] as const).map(key => <label className="setting" key={key}>{s[key]}
        <input type="checkbox" role="switch" checked={view.settings[key]}
          onChange={event => bridge.updateSettings({ [key]: event.target.checked })}/></label>)}
      <label className="setting scope">{s.usageCurrency}
        <select value={view.settings.currency ?? 'auto'} onChange={event => bridge.updateSettings({ currency: event.target.value as 'auto' | 'USD' | 'CNY' })}>
          <option value="auto">{s.automaticCurrency}</option><option value="USD">USD</option><option value="CNY">CNY</option>
        </select></label>
      <label className="setting scope">{s.usageScope}
        <select value={view.settings.scope} onChange={event => bridge.updateSettings({ scope: event.target.value as 'all' | 'local' })}>
          <option value="local">{s.scopeLocal}</option><option value="all">{s.scopeAll}</option>
        </select></label>
    </section>
    <button className="manage-foot" onClick={bridge.openProviderSettings}>{s.manageFoot}<ArrowUpRight size={14}/></button>
  </div>;
}

/**
 * The rings draw once the page has all but arrived. Started together with the slide, as the
 * Swift panel starts them, most of the arc is drawn while the page is still off to the side.
 */
const RING_START_MS = 250;

export function Detail({ view, id }: { view: MenubarView; id: string }) {
  const detail = view.details[id];
  const [selectedBySource, setSelectedBySource] = useState<Record<string, string>>({});
  const [expandedFacts, setExpandedFacts] = useState<Record<string, boolean>>({});
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  if (!detail) return null;
  const groups = detail.groups && detail.groups.length >= 2 ? detail.groups : null;
  const requestedId = selectedBySource[detail.id] ?? detail.defaultGroupId;
  const activeGroup = groups ? (groups.find(group => group.id === requestedId) ?? groups[0]) : null;
  const active = activeGroup ?? detail;
  const ringPadding = Math.min(54, 18 + active.rings.length * 10);
  const selectGroup = (groupId: string) => setSelectedBySource(prev => ({ ...prev, [detail.id]: groupId }));
  const onSegmentKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (!groups) return;
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % groups.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + groups.length) % groups.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = groups.length - 1;
    if (next === null) return;
    event.preventDefault();
    selectGroup(groups[next]!.id);
    tabRefs.current[next]?.focus();
  };
  return <div className="detail">
    <Logo svg={detail.logoSvg}/><h1>{detail.title}</h1><p className="secondary">{detail.plan}</p>
    {groups && activeGroup && <div className="detail-segments" role="tablist">{groups.map((group, index) => {
      const selected = group.id === activeGroup.id;
      const pctColor = group.level === 'error' ? 'var(--error)' : group.level === 'warn' ? 'var(--warn)' : undefined;
      return <button key={group.id} ref={node => { tabRefs.current[index] = node; }} type="button" role="tab"
        aria-selected={selected} tabIndex={selected ? 0 : -1}
        onClick={() => selectGroup(group.id)} onKeyDown={event => onSegmentKeyDown(index, event)}>
        <span className="detail-segment-label">{group.label}</span>
        <span className="detail-segment-value" style={pctColor ? { color: pctColor } : undefined}>{group.value}</span>
      </button>;
    })}</div>}
    <div className="rings">
      <svg key={activeGroup?.id ?? 'default'} viewBox="0 0 200 200" aria-hidden="true">{active.rings.map((ring, i) =>
        <g key={i}><circle cx="100" cy="100" r={90 - i * 12} className="ring-track"/>
          <circle cx="100" cy="100" r={90 - i * 12} pathLength="1" strokeDasharray={`${ring.fraction} 1`}
            transform="rotate(-90 100 100)" style={{ stroke: `var(--${ring.color})`, animationDelay: (RING_START_MS + i * 60) + 'ms' }}/></g>)}</svg>
      <div style={{ padding: `${ringPadding}px` }}><b className="metric" style={{ color: active.bigColor ? `var(--${active.bigColor})` : undefined }}>{active.bigValue}<small>{active.bigUnit}</small></b><small>{active.bigCaption}</small></div>
    </div>
    <div className="legend">{active.legend.map((item, i) => <small key={i}><i style={{ background: `var(--${item.color})` }}/>{item.label}</small>)}</div>
    <h2>{active.sayPrimary}</h2><p className="secondary">{active.saySecondary}</p>
    <div className="facts">{active.facts.map((fact, i) => {
      const factKey = `${activeGroup?.id ?? 'default'}:${i}:${fact.label}`;
      const isExpanded = Boolean(expandedFacts[factKey]);
      if (fact.detail) {
        return <button key={i} type="button" className="tile fact-card" aria-expanded={isExpanded}
          onClick={() => setExpandedFacts(prev => ({ ...prev, [factKey]: !prev[factKey] }))}>
          <span className="fact-header"><small>{fact.label}</small><Info size={11} aria-hidden="true"/></span>
          <strong>{fact.value}</strong><small>{fact.sub}</small>
          {isExpanded && <span className="fact-detail">{fact.detail}</span>}
        </button>;
      }
      return <div className="tile" key={i}>
        <small>{fact.label}</small><strong>{fact.value}</strong><small>{fact.sub}</small>
      </div>;
    })}</div>
    {detail.footnote && <p className="detail-footnote"><small>{detail.footnote}</small></p>}
    {detail.action.kind !== 'none' && <button className="primary" onClick={() => window.quotaTray.detailAction(id)}>{detail.actionLabel}</button>}
  </div>;
}

export function Usage({ view, onOpenDetail }: { view: MenubarView; onOpenDetail?: (sourceId: string) => void }) {
  const [range, setRange] = useState<7 | 30 | 90>(30);
  const [selected, setSelected] = useState<number | null>(null);
  const [list, setList] = useState<'models' | 'tasks' | 'plans'>('models');
  const plans = view.usage.plans ?? [];
  const effectiveList = list === 'plans' && plans.length === 0 ? 'models' : list;
  const maxPlanFull = Math.max(0.01, ...plans.filter(plan => plan.ready).map(plan => plan.fullValue));
  const scope = view.usage.scopes[view.settings.scope];
  const daily = scope.daily.slice(-range);
  const dates = view.usage.days.slice(-range);
  const shown = selected === null ? daily : daily.slice(selected, selected + 1);
  const symbol = scope.currency ? (scope.currency === 'CNY' ? '¥' : '$') : view.moneySymbol;
  const total = sumUsageAmount(shown, 'subscriptionEstimate');
  const formatAmount = (value: number | undefined) => value === undefined ? '—' : money(view, value, symbol);
  const amount = formatAmount(total);
  const harnessAmounts = (['claude-code', 'codex', 'pi'] as const).map((harness, index) => ({
    harness, value: shown.reduce((sum, day) => sum + day.money[index], 0),
  }));
  const harnessTotal = harnessAmounts.reduce((sum, row) => sum + row.value, 0);
  const recorded = formatAmount(sumUsageAmount(shown, 'recordedSpend'));
  return <div className="usage-page">
    <nav className="range">{([7, 30, 90] as const).map(n => <button key={n} aria-pressed={range === n}
      onClick={() => { setRange(n); setSelected(null); }}>{view.strings['range' + n]}</button>)}</nav>
    <b className="usage-total metric">{amount}</b>
    <p className="secondary">{selected === null ? text(view, 'wideCaptionMoney', { n: range }) : [dates[selected], view.strings.subscriptionEstimateLabel].join(' · ')}</p>
    <small>{view.strings[view.settings.scope === 'all' ? 'scopeAll' : 'scopeLocal']} · {view.strings.dailyAverage} {formatAmount(total === undefined ? undefined : total / shown.length)}</small>
    <p className="secondary"><small>{text(view, 'recordedSpend', { amount: recorded })} · {
      new Intl.NumberFormat(view.locale, { notation: 'compact' }).format(shown.reduce((sum, day) => sum + day.tokens.reduce((a, b) => a + b, 0), 0))
    } {view.strings.tokenUnit}</small></p>
    <h2 className="section-caption"><small>{text(view, 'harnessAmountTotal', { amount: formatAmount(harnessTotal) })}</small></h2>
    <Chart daily={daily} onSelect={setSelected}/>
    <div className="section-caption"><small>{dates[0]}</small><small>{view.strings.today}</small></div>
    <div className="tile">{harnessAmounts.map(({ harness, value }) => <div className="setting" key={harness}>
      <span>{view.strings['harness.' + harness]}</span><b>{money(view, value, symbol)}</b>
    </div>)}</div>
    <nav className="tabs">
      <button aria-pressed={effectiveList === 'models'} onClick={() => setList('models')}>{text(view, 'listModels', { n: range })}</button>
      <button aria-pressed={effectiveList === 'tasks'} onClick={() => setList('tasks')}>{view.strings.listTasks}</button>
      {plans.length > 0 && <button aria-pressed={effectiveList === 'plans'} onClick={() => setList('plans')}>{view.strings.listPlans}</button>}
    </nav>
    {effectiveList === 'tasks' && !view.tasks.length && <p className="empty">{view.strings.noTasksToday}</p>}
    {effectiveList === 'tasks' ? [...view.tasks].sort((a, b) => b.value - a.value).map(task =>
      <button key={task.sessionId} className="task-row" onClick={() => window.quotaTray.openSession(task.sessionId)}>
        <span className="task-icon"><Logo svg={task.logoSvg}/></span>
        <span className="task-content"><span className="task-title"><strong>{task.title}</strong><small>{money(view, task.value, view.taskMoneySymbol)}</small></span>
          <span className="task-preview">{[task.running ? view.strings.running : task.idleStatus, task.meta].filter(Boolean).join(' · ')}</span></span>
      </button>) : effectiveList === 'plans' ? <div className="plan-list">{plans.map(plan => {
        const totalPct = plan.ready && plan.fullValue > 0 ? Math.min(100, Math.max(6, (plan.fullValue / maxPlanFull) * 100)) : 0;
        const remainPct = totalPct * Math.min(1, Math.max(0, plan.remainingFraction));
        return <button key={plan.id} type="button" className="plan-row"
          onClick={() => { if (view.details[plan.sourceId]) onOpenDetail?.(plan.sourceId); }}>
          <span className="plan-head">
            <Logo svg={plan.logoSvg}/>
            <strong className="plan-name" title={plan.name}>{plan.name}</strong>
            {plan.subtitle && <small className="plan-sub" title={plan.subtitle}>{plan.subtitle}</small>}
            <b className="plan-value" data-ready={plan.ready}>{plan.valueLabel}</b>
          </span>
          {plan.ready && plan.fullValue > 0 && <span className="plan-bar" aria-hidden="true">
            <span className="plan-bar-full" style={{ width: `${totalPct}%`, background: `var(--${plan.color})` }}/>
            {remainPct > 0.5 && <span className="plan-bar-rem" style={{ width: `${remainPct}%`, background: `var(--${plan.color})` }}/>}
          </span>}
          <small className="plan-meta">{plan.meta}</small>
        </button>;
      })}</div> : scope.models[String(range) as '7' | '30' | '90'].slice(0, 5).map((model, i) => <div className="setting" key={i}>
      <span>{model.name}</span><b>{model.money > 0 ? money(view, model.money) : '—'}</b>
    </div>)}
    <p className="secondary">{effectiveList === 'plans' ? (view.strings.plansNote ?? scope.note) : scope.note}</p>
  </div>;
}
