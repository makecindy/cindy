const escape = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const labels = { observed: '已取数', partial: '局部证据', missing: '缺测' };
export function experiencePage(batches) {
  const latest = new Map(),
    attempts = new Map();
  for (const batch of batches) {
    for (const row of batch.planned) latest.set(row.id + '|' + row.engine, row);
    for (const a of batch.attempts) attempts.set(batch.runId + '/' + a.attemptId, a);
  }
  const all = [...attempts.values()],
    rows = [...latest.values()];
  const renderValue = (row) => {
    if(row.fieldStatusSummary){
      const {withData,total,trigger}=row.fieldStatusSummary;
      return trigger+'；本条件有原件的字段 '+withData+' / '+total;
    }
    const x = row.values ?? row.partial;
    if (!x) return row.gap ?? '无有效原件';
    if (Number.isFinite(x.firstDomMs))
      return (
        '首段 ' +
        x.firstDomMs.toFixed(1) +
        ' ms，产品终态 ' +
        x.submitToTerminalMs.toFixed(1) +
        ' ms' +
        (Number.isFinite(x.stopToTerminalMs)
          ? '，点停至终态 ' + x.stopToTerminalMs.toFixed(1) + ' ms'
          : '')
      );
    if (typeof x.overlapMs === 'number') return '两会话重叠 ' + x.overlapMs.toFixed(1) + ' ms';
    return row.scope ?? '见原件';
  };
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Cindy 实包账户体验</title><style>body{max-width:90em;margin:2em auto;padding:0 1em;font:16px/1.55 system-ui}td,th{border-bottom:1px solid #ccc;padding:.5em;text-align:left;vertical-align:top}table{border-collapse:collapse}</style><h1>Cindy 实包账户体验</h1><p>' +
    '跨所选批次实测意图 ' +
    all.length +
    '，有提交回执 ' +
    all.filter((a) => a.submitted).length +
    '，通过账户链验收 ' +
    all.filter((a) => a.accepted).length +
    '。同一回合可覆盖多行；设立会话的 UI 动作另计 ' +
    batches.reduce((s, b) => s + (b.setup?.length ?? 0), 0) +
    ' 次。下表按场景和引擎显示最近一次定向运行。</p>' +
    '<p><a href="account-fields.html">逐字段取数、行为、单位与原件</a> · <a href="account-experience.json">逐回合记录</a></p>' +
    '<table><thead><tr><th>用户场景</th><th>引擎</th><th>结果</th><th>观测边界</th><th>批次及原因</th></tr></thead><tbody>' +
    rows
      .map(
        (r) =>
          '<tr><th>' +
          escape(r.id) +
          (r.requested === false ? '（同轮附带）' : '') +
          '</th><td>' +
          escape(r.engine) +
          '</td><td>' +
          escape(labels[r.observed]) +
          '</td><td>' +
          escape(renderValue(r)) +
          '</td><td>' +
          escape(r.runId) +
          '<br>' +
          escape(r.reason?.split('\n')[0] ?? '') +
          '</td></tr>',
      )
      .join('') +
    '</tbody></table></html>'
  );
}
