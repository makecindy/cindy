const number = (n) => Number.isFinite(n) && n >= 0;
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const hash = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/i.test(s);
const item = (kind, boundary, data, pointers, samples = 1) => ({
  kind,
  boundary,
  samples,
  data,
  pointers,
});
const gap = (kind, reason, pointer = '') => ({ kind, reason, pointers: [pointer] });

export function extract(scene, raw) {
  const rows = [],
    gaps = [];
  if (
    [
      'dev-startup',
      'dev-lazy',
      'startup-prepared',
      'package-startup',
      'package-startup-prepared',
    ].includes(scene)
  ) {
    const m = raw.metrics ?? {};
    const terms = [
      'i18nReadyToMainEntryMs',
      'preAppReadyToAppLoadedMs',
      'processToComposerEditableDomMs',
    ];
    const pts = [
      'processToI18nReadyMs',
      'processToMainEntryModuleMs',
      'processToPreAppReadyMs',
      'processToAppModuleLoadedMs',
    ];
    const [a, b, total] = terms.map((k) => m[k]);
    const [start1, end1, start2, end2] = pts.map((k) => m[k]);
    if (
      raw.eligible !== true ||
      ![a, b, total, start1, end1, start2, end2].every(number) ||
      !(total > 0 && start1 <= end1 && end1 <= start2 && start2 <= end2 && end2 <= total) ||
      Math.abs(end1 - start1 - a) > 0.001 ||
      Math.abs(end2 - start2 - b) > 0.001
    ) {
      gaps.push(
        gap(
          'startup-stages',
          '缺少有效且同一时钟的两个非重叠区间或进程到可编辑 DOM 总时长。',
          raw.metrics ? '/metrics' : '',
        ),
      );
    } else {
      rows.push(
        item(
          'startup-stages',
          '同次启动的 i18n ready → main entry 与 pre-app ready → app loaded；分母为进程启动 → 可编辑 DOM。阶段含等待，未拆分独占 CPU、编译和 I/O。',
          {
            i18nToMainMs: a,
            preAppToLoadedMs: b,
            editableMs: total,
            i18nSharePct: (a / total) * 100,
            preAppSharePct: (b / total) * 100,
            combinedSharePct: ((a + b) / total) * 100,
          },
          [...terms, ...pts].map((k) => '/metrics/' + k),
        ),
      );
    }
  }
  if (['dev-history', 'package-history'].includes(scene)) {
    const seen = new Set(),
      attempts = Array.isArray(raw.attempts) ? raw.attempts : [];
    if (!attempts.some((a) => /^run[0-9]+$/.test(a?.name)))
      gaps.push(gap('history-page', '没有标为正式轮的原件。'));
    for (const [i, a] of attempts.entries()) {
      if (!/^run[0-9]+$/.test(a?.name)) continue;
      const p = '/attempts/' + i,
        attr = a.readerAttributes ?? {},
        scan = attr['db.history.scanned_rows'],
        returned = attr['db.history.page_items'];
      if (
        raw.status !== 'passed' ||
        a.status !== 'passed' ||
        !hash(a.rawSha256) ||
        seen.has(a.rawSha256) ||
        !count(scan) ||
        !count(returned) ||
        a.pageItems !== returned ||
        a.returned !== returned ||
        !a.traceId ||
        !a.readerSpanId
      ) {
        gaps.push(
          gap('history-page', '缺少同次有效 Reader 收据、唯一正式录制或一致的返回项分母。', p),
        );
        continue;
      }
      seen.add(a.rawSha256);
      const data = {
        recording: a.name,
        rawSha256: a.rawSha256,
        scannedRows: scan,
        returnedItems: returned,
        rowsPerItem: returned ? scan / returned : null,
      };
      const pointers = [
        'rawSha256',
        'name',
        'pageItems',
        'returned',
        'traceId',
        'readerSpanId',
        'readerAttributes/db.history.scanned_rows',
        'readerAttributes/db.history.page_items',
      ];
      for (const [key, path] of [
        ['readerMs', 'readerMs'],
        ['routeToFirstDomMs', 'routeToFirstDomMs'],
        ['mainIpcMs', 'mainIpcMs'],
        ['readWaitMs', 'readerAttributes/db.history.read_wait_ms'],
        ['scannedBytes', 'readerAttributes/db.history.scanned_bytes'],
      ]) {
        const v = path.startsWith('readerAttributes/') ? attr[path.split('/')[1]] : a[path];
        if (number(v)) {
          data[key] = v;
          pointers.push(path);
        }
      }
      rows.push(
        item(
          'history-page',
          '同次首段 Reader 计数。扫描行与返回项可能属于不同实体；比值不证明索引缺失。路由、IPC 和 Reader 区间存在包含关系。',
          data,
          pointers.map((k) => p + '/' + k),
        ),
      );
    }
  }
  if (/^(pi|claude|codex)-concurrency-(failure|normal)$/.test(scene)) {
    const sessions = raw.sessions,
      requests = raw.requests,
      den = raw.denominator,
      wire = raw.wireDenominator;
    if (
      !Array.isArray(sessions) ||
      !Array.isArray(requests) ||
      !den ||
      !wire ||
      !raw.passed ||
      !sessions.length ||
      !sessions.every(
        (s) => s?.sendAttempted === true && typeof s.id === 'string' && s.id.length > 0,
      ) ||
      new Set(sessions.map((s) => s.id)).size !== sessions.length ||
      sessions.length !== den.attempted ||
      !['completed', 'failed', 'timeout', 'cancelled'].every(
        (t) => sessions.filter((s) => s.terminal === t).length === den[t],
      ) ||
      sessions.some((s) => !['completed', 'failed', 'timeout', 'cancelled'].includes(s.terminal)) ||
      requests.some(
        (q) =>
          !q ||
          !sessions.some((s) => s.id === q.sessionId) ||
          !count(q.requestBytes) ||
          !Number.isInteger(q.status) ||
          q.status < 100 ||
          q.status > 599,
      ) ||
      requests.length !== wire.attempts ||
      requests.length !== wire.finished ||
      requests.some((q) => q.responseState !== 'finished') ||
      [200, 400].some(
        (n) =>
          wire['http' + n] != null &&
          wire['http' + n] !== requests.filter((q) => q.status === n).length,
      )
    ) {
      gaps.push(gap('session-http', '逻辑终态、HTTP 尝试数或归属未完整对账。'));
      return { rows, gaps };
    }
    for (const [i, s] of sessions.entries()) {
      const p = '/sessions/' + i,
        entries = requests.map((q, j) => ({ q, j })).filter(({ q }) => q.sessionId === s.id);
      const ord = entries.map(({ q }) => q.attempt).sort((a, b) => a - b);
      if (s.wireAttempts !== entries.length || ord.some((n, j) => n !== j + 1)) {
        gaps.push(gap('session-http', '会话尝试数或原生尝试序号不一致。', p));
        continue;
      }
      const statusCounts = {};
      let bytes = 0;
      const pointers = [
        p + '/id',
        p + '/terminal',
        p + '/wireAttempts',
        '/denominator',
        '/wireDenominator',
      ];
      for (const { q, j } of entries) {
        statusCounts[q.status] = (statusCounts[q.status] ?? 0) + 1;
        bytes += q.requestBytes;
        pointers.push(
          ...['attempt', 'status', 'requestBytes', 'sessionId'].map(
            (k) => '/requests/' + j + '/' + k,
          ),
        );
      }
      rows.push(
        item(
          'session-http',
          '隔离并发夹具内单次发送的会话终态，按同一原件中的 sessionId 关联 HTTP 尝试；请求字节为正文大小。故障注入不代表生产失败率或收费。',
          {
            sessionIndex: i,
            terminal: s.terminal,
            attemptedSessions: den.attempted,
            failedSessions: den.failed,
            httpAttempts: entries.length,
            statusCounts,
            requestBytes: bytes,
          },
          pointers,
        ),
      );
    }
  }
  return { rows, gaps };
}
