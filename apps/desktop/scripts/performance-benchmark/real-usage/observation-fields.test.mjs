import test from 'node:test';
import assert from 'node:assert/strict';
import { fieldRow, observationReport } from './observation-fields.mjs';
import { readChain } from './experience-task.mjs';
import { digest, joinLookup } from './lookup-probe.mjs';

function row(id, documents, engine = 'pi', spans = []) {
  const docs = new Map(
    Object.entries(documents).map(([name, data]) => [
      name,
      { data, ref: { name, file: name, sha256: 'abc' } },
    ]),
  );
  return fieldRow({
    id,
    engine,
    docs,
    owner: 'scene',
    runId: 'run',
    root: process.cwd(),
    ledger: [],
    units: new Map(),
    linkedSpans: spans.map(({file,...row})=>({...row, d:docs.get(file)})),
    attempts: [{ scene: 'scene', runId: 'run', sid: 'session', attemptId: 'turn' }],
  });
}
test('native request hook duration and serialized byte size preserve their own boundaries and units', () => {
  const span = {name:'agent.request.prepare_receipt',attributes:[
    {key:'agent.request.preparation_ms',value:{doubleValue:13}},
    {key:'agent.request.payload_bytes',value:{intValue:1200}},
  ]};
  const r = row('sdk-preparation',{'t1-task-otel.json':{span}},'pi',
    [{file:'t1-task-otel.json',p:'/span',span,attemptId:'turn'}]);
  const f = key => r.fields.find(v=>v.key===key);
  assert.deepEqual([f('Pi 请求钩子准备耗时').unit,f('Pi 请求钩子准备耗时').samples[0].value],['ms',13]);
  assert.deepEqual([f('Pi 请求投影字节数').unit,f('Pi 请求投影字节数').samples[0].value],['B',1200]);
  assert.equal(f('C2.prepare').n,0);
  assert.equal(f('C4.payload').n,0);
});
test('stop and failed outcome provide real intervals; cancelled-only field stays inapplicable', () => {
  const r = row(
    'terminal-claude-code-cancel',
    {
      'login.json': { authenticated: true },
      'cancel-a.json': {
        attemptId: 'turn',
        sid: 'session',
        intended: 'cancel',
        stopAt: 11,
        result: { engine: 'claude-code', click: 1, terminalAt: 15, signals: ['failed'] },
      },
    },
    'claude-code',
  );
  const field = (k) => r.fields.find((f) => f.key === k);
  assert.equal(field('点停至实际终态').samples[0].value, 4);
  assert.equal(field('点停至 cancelled').status, '不适用');
  assert.equal(field('提交至可见首段').n, 0);
  assert.deepEqual(r.behavior[0].actual, ['failed']);
  const report = observationReport([
    { runId: 'run', fieldRows: [r, r], attempts: [{ attemptId: 'turn' }], setup: [] },
  ]);
  const item = report.scenes
    .find((s) => s.number === 68)
    .fields.find((f) => f.key === '点停至实际终态');
  assert.equal(item.n, 1);
  assert.equal(item.samples.length, 1);
});
test('noop has a receipt while real compression fields and summary transfer remain untriggered', () => {
  const docs = { 'experience.json': { facts: { trigger: 'manual-noop' } } };
  const c = row('native-compaction', docs);
  assert.equal(c.fields.find((f) => f.key === '压缩操作结果').n, 1);
  assert.equal(c.fields.find((f) => f.key === 'E1.compact').status, '未触发');
  assert(row('sdk-summary-http', docs).fields.every((f) => f.status === '未触发'));
});
test('a built-in file read does not establish a stdio path', () => {
  const r = row(
    'claude-native-stdio',
    { 'experience.json': { facts: { toolCalls: [{ call: { name: 'Read' } }] } } },
    'claude-code',
  );
  assert(r.fields.every((f) => f.n === 0 && f.status === '未触发'));
});
test('concurrency resources require their own group and pair clocks and reject reused PIDs', () => {
  const rowFor = (data) => {
    return row('pi-concurrency-normal', {
      'experience.json': {
        facts: {
          concurrent: {
            group: 'group',
            pair: [
              { sid: 's1', attemptId: 'a1' },
              { sid: 's2', attemptId: 'a2' },
            ],
          },
        },
      },
      'pair-timeline.json': {
        group: 'group',
        rows: {
          s1: { click: 1, terminal: 100, outcomes: ['success'] },
          s2: { click: 20, terminal: 90, outcomes: ['success'] },
        },
      },
      'pair-resources.json': data,
    });
  };
  const process = { id: 10, started: 'birth', role: 'renderer', cpu: 1, rss: 1048576 };
  const data = {
    receipt: 'group',
    group: 'group',
    first: { before: 0, after: 20, driverCpuSeconds: 1, heap: 100, rows: [process] },
    last: {
      before: 1000,
      after: 1020,
      driverCpuSeconds: 1.05,
      heap: 200,
      rows: [{ ...process, cpu: 1.5, rss: 2097152 }],
    },
  };
  const valid = rowFor(data);
  assert.equal(valid.fields.find((f) => f.key === 'H2.renderer').samples[0].value, 50);
  assert.equal(valid.fields.find((f) => f.key === 'H3.renderer').samples[0].value, 2);
  assert.equal(valid.fields.find((f) => f.key === 'I2.failed').samples[0].value, 0);
  assert.equal(
    rowFor({ ...data, group: 'other' }).fields.find((f) => f.key === 'H2.renderer').n,
    0,
  );
  const replaced = {
    ...data,
    last: { ...data.last, rows: [{ ...process, started: 'different', cpu: 100 }] },
  };
  assert.equal(rowFor(replaced).fields.find((f) => f.key === 'H2.renderer').n, 0);
});
test('only a matching native compaction event supplies the interval', () => {
  const docs = {
    'experience.json': {
      facts: { compaction: { native: { entry: 'native', tokensBefore: 100 } } },
      attempts: [{ sid: 'session' }],
    },
    'compact-boundary.json': {
      sid: 'session',
      engine: 'pi',
      nativeEntry: 'native',
      events: [{ trigger: 'manual', preTokens: 100, durationMs: 25 }],
    },
  };
  assert.equal(
    row('native-compaction', docs).fields.find((f) => f.key === 'E1.compact').samples[0].value,
    25,
  );
  docs['compact-boundary.json'].nativeEntry = 'another';
  assert.equal(row('native-compaction', docs).fields.find((f) => f.key === 'E1.compact').n, 0);
});
test('Codex requires the completed dedicated MCP item with exact ticket and result', () => {
  const input = {
    type: 'response_item',
    payload: { role: 'user', content: [{ type: 'input_text', text: 'ticketx' }] },
  };
  const item = {
    type: 'McpToolCall',
    id: 'id',
    server: 'cindy_batch_lookup',
    tool: 'lookup_batch',
    status: 'completed',
    arguments: { ticket: 'ticketx' },
    result: { content: [{ type: 'text', text: 'VALIDATION=value' }] },
  };
  const read = (override) =>
    readChain(
      [
        input,
        { type: 'event_msg', payload: { type: 'item_completed', item: { ...item, ...override } } },
      ].map(JSON.stringify),
      'codex',
      'ticketx',
      'value',
    );
  assert.equal(read({}).length, 1);
  for (const bad of [{ server: 'other' }, { arguments: { ticket: 'y' } }, { status: 'failed' }])
    assert.equal(read(bad).length, 0);
});
test('service execution, wire interval and previous lookup in the same process are independent', () => {
  const base = { instance: 'p', pid: 7, id: 3, method: 'tools/call' };
  const events = [
    { ...base, phase: 'received', at: 4 },
    {
      ...base,
      phase: 'lookup',
      at: 5,
      started: 4.5,
      finished: 4.8,
      ticket: 'ticket',
      codeHash: digest('x'),
    },
    { ...base, phase: 'sent', at: 6 },
  ];
  const first = joinLookup(events, 'ticket', 'x');
  assert.equal(first.condition, 'first-lookup-in-process');
  assert.equal(first.serviceMs, 2);
  assert(first.lookupComputeMs < 1);
  assert.equal(first.resultReadyMs, null);
  assert.equal(joinLookup([...events,{...base,phase:'result-ready',at:5.5}],'ticket','x').resultReadyMs,1.5);
  assert.equal(
    joinLookup([{ ...base, id: 2, at: 3, phase: 'lookup' }, ...events], 'ticket', 'x').condition,
    'reused-process',
  );
  assert.throws(() => joinLookup(events, 'ticket', 'y'), /ambiguous/);
});
test('first lookup alone does not prove cold connection and report counts remain separate from behavior', () => {
  const r = row('pi-mcp-chain', { 'lookup-service.json': { events: [{ phase: 'lookup' }] } });
  const cold = r.fields.find((f) => f.key === 'D2.coldCall');
  assert.equal(cold.status, '未触发');
  assert.match(cold.reason, /冷态/);
  const report = observationReport([{ runId: 'run', fieldRows: [r], attempts: [], setup: [] }]);
  const scene = report.scenes.find((s) => s.number === 40);
  assert.equal(scene.fieldCounts.listed, scene.fields.length);
  assert.equal(
    scene.fieldCounts.listed,
    Object.entries(scene.fieldCounts)
      .filter(([k]) => k !== 'listed')
      .reduce((sum, [, v]) => sum + v, 0),
  );
});
test('SDK preparation gaps name the missing boundary instead of inventing timings from usage', () => {
  const r = row('sdk-preparation', {
    'login.json': { authenticated: true },
    'turn.json': { attemptId: 'turn', sid: 'session', result: { engine: 'pi', click: 1 } },
  });
  assert.match(r.fields.find((f) => f.key === 'C3.estimate').reason, /usage token 数不是估算耗时/);
  assert.equal(r.fields.find((f) => f.key === 'C3.estimate').n, 0);
});
import { concurrentRequestSpans } from './concurrent-observations.mjs';
test('MCP lifetime receipt pairs host RPC despite different process clock calibration', () => {
  const span = (name, id, peer) => ({
    name,
    spanId: name,
    traceId: 'trace',
    startTimeUnixNano: '1000',
    endTimeUnixNano: '2000',
    attributes: [
      { key: 'mcp.rpc_id', value: { doubleValue: id } },
      { key: 'mcp.pid', value: { doubleValue: 7 } },
      { key: 'mcp.response_observed', value: { doubleValue: 1 } },
      { key: 'mcp.test_peer_instance', value: { doubleValue: peer } },
    ],
  });
  const make = (peer, id = 'mcp-cold-list') =>
    row(id, {
      'experience.json': {
        facts: {
          mcpLookups: [
            {
              attemptId: 'turn',
              service: {
                pid: 7,
                peer: 42,
                instance: 'instance',
                rpcId: 3,
                listRpcId: 1,
                initializeRpcId: 0,
                condition: 'first-lookup-in-process',
              },
              process: {
                observed: true,
                pid: 7,
                peer: 42,
                createdTimeUnixNano: '0',
                createdUtc: 'fixture-UTC',
              },
              native: { call: { id: 'call' } },
              host: [],
              uiAnswer: {},
            },
          ],
        },
      },
      'lookup-service.json': {
        events: [
          { phase: 'runtime-ready', instance: 'instance', pid: 7, epoch: 99999999 },
          ...[
            [0, 'initialize'],
            [1, 'tools/list'],
            [3, 'tools/call'],
          ].map(([id, method]) => ({ id, method, phase: 'received', instance: 'instance', at: 1 })),
        ],
      },
      'trace.json': {
        otel: {
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    span('agent.mcp.stdio.initialize', 0, peer),
                    span('agent.mcp.stdio.list', 1, peer),
                    span('agent.mcp.stdio.start_to_first_list', 1, peer),
                  ],
                },
              ],
            },
          ],
        },
      },
    });
  assert.equal(make(42).fields.find((f) => f.key === 'A3.initializeList').n, 1);
  assert.equal(make(43).fields.find((f) => f.key === 'A3.initializeList').n, 0);
  const birth = make(42, 'stdio-formal-list').fields.find(
    (f) => f.key === '宿主创建进程至 list 完成',
  );
  assert.equal(birth.samples[0].value, 0.002);
  assert.match(birth.samples[0].externalInputs[0].pointer, /process\/createdTimeUnixNano$/);
});
test('concurrent request data stays in the proven group and rejects missing native or incomplete recordings', () => {
  const group = 'group',
    pair = [
      { sid: 's1', attemptId: 'a1' },
      { sid: 's2', attemptId: 'a2' },
    ];
  const facts = { concurrent: { group, pair, traceSha256: 'receipt-hash' } };
  const docs = new Map();
  const put = (n, data) => docs.set(n, { data, ref: { name: n, file: n, sha256: 'abc' } });
  put('receipt.json', {
    receipt: group,
    reportId: 'report',
    sha256: 'receipt-hash',
    partial: false,
    dropped: 0,
    incomplete: 0,
    droppedSpans: 0,
  });
  pair.forEach((p, i) => {
    put('pair-ui-' + i + '.json', { ...p, group, engine: 'codex', clientId: 'message' + i });
    put('pair-native-' + i + '.json', {
      ...p,
      group,
      native: { engine: 'codex', line: 2, sha256: 'a'.repeat(64) },
    });
  });
  const spans = pair.flatMap((p, i) => [
    {
      traceId: 'trace' + i,
      spanId: 'task' + i,
      name: 'task.turn',
      attributes: [{ key: 'task.terminal_event_observed', value: { doubleValue: 1 } }],
    },
    {
      traceId: 'trace' + i,
      spanId: 'request' + i,
      parentSpanId: 'task' + i,
      name: 'gen_ai.upstream.responses_request',
      attributes: [{ key: 'gen_ai.upstream.task_link_known', value: { doubleValue: 1 } }],
    },
  ]);
  put('pair-otel.json', {
    reportId: 'report',
    partial: false,
    droppedEvents: 0,
    coverage: { otel: { status: 'complete' } },
    otel: { resourceSpans: [{ scopeSpans: [{ spans }] }] },
  });
  const rows = concurrentRequestSpans({ docs, facts, engine: 'codex' });
  assert.equal(rows.length, 2);
  assert(rows.every((r) => r.attemptId.startsWith('concurrent-group:group/request:')));
  docs.get('pair-otel.json').data.partial = true;
  assert.equal(concurrentRequestSpans({ docs, facts, engine: 'codex' }).length, 0);
  docs.get('pair-otel.json').data.partial = false;
  docs.delete('pair-native-1.json');
  assert.equal(concurrentRequestSpans({ docs, facts, engine: 'codex' }).length, 0);
});
test('persistence encoding sums only actual encode spans and distinguishes string passthrough', () => {
  const make = (calls) => {
    const spans = [
      {
        name: 'agent.persistence.json_encode_plan',
        startTimeUnixNano: '0',
        endTimeUnixNano: '0',
        attributes: [{ key: 'agent.persistence.encode_calls', value: { doubleValue: calls } }],
      },
      ...(calls
        ? [
            {
              name: 'agent.persistence.json_encode',
              startTimeUnixNano: '1000000',
              endTimeUnixNano: '3000000',
            },
            {
              name: 'agent.persistence.json_encode',
              startTimeUnixNano: '5000000',
              endTimeUnixNano: '8000000',
            },
          ]
        : []),
    ];
    const d = { ref: { name: 'trace.json', file: 'trace.json', sha256: 'abc' }, data: { spans } };
    return fieldRow({
      id: 'sqlite-write',
      engine: 'pi',
      owner: 'scene',
      runId: 'run',
      root: process.cwd(),
      docs: new Map(),
      ledger: [],
      units: new Map(),
      attempts: [],
      linkedSpans: spans.map((span, i) => ({ span, d, p: '/spans/' + i, attemptId: 'turn' })),
    });
  };
  const encoded = make(2).fields.find((f) => f.key === 'F1.encode');
  assert.equal(encoded.samples[0].value, 5);
  assert.equal(encoded.n, 1);
  const passthrough = make(0).fields.find((f) => f.key === 'F1.encode');
  assert.equal(passthrough.status, '不适用');
  assert.equal(passthrough.n, 0);
});
