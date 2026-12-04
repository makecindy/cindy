import assert from 'node:assert/strict';

const fixture = 'mcp__cde_fixture__fixture';

function ordered(spans) {
  return [...spans].sort((a, b) => {
    const delta = BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano);
    return Number(delta);
  });
}

// Tool IDs are anonymized in the export. The fixture runs two serial turns,
// so match native uses by order within their own SDK turn and callback parent.
export function verifyClaudeToolOutcomes(samples, spans) {
  const turns = ordered(spans.filter(s => s.name === 'task.turn'));
  assert.deepEqual(samples.map(s => s.scenario), ['success', 'failure']);
  assert.equal(turns.length, 2);
  assert(BigInt(turns[0].endTimeUnixNano) <= BigInt(turns[1].startTimeUnixNano));
  assert.notEqual(turns[0].traceId, turns[1].traceId);
  const tools = spans.filter(s => s.name === 'agent.tool.observed');
  const callbacks = spans.filter(s => s.name === 'agent.tool.callback_outcome');
  let total = 0;
  for (const [i, sample] of samples.entries()) {
    const turn = turns[i];
    const {callId, scenario} = sample;
    const expected = [];
    const codes = [];
    if (sample.discoveryIssued) {
      expected.push(['ToolSearch', callId + '-discover', {query: 'select:' + fixture}]);
      codes.push(1);
    }
    expected.push([fixture, callId, {callId, scenario}]);
    codes.push(scenario === 'failure' ? 2 : 1);
    assert.equal(sample.advertisedToolName, fixture);
    assert.equal(sample.nativeToolUseId, callId);
    const uses = sample.events.filter(e => e.type === 'tool_use');
    assert(uses.every(e => e.generation === i + 1));
    assert.deepEqual(uses.map(({data}) => [data.toolName, data.toolUseId, data.input]), expected);
    const results = sample.events.filter(e => e.type === 'tool_result_full' && e.data.toolUseId === callId);
    assert.equal(results.length, 1);
    assert.equal(results[0].generation, i + 1);
    assert.equal(results[0].data.isError ?? null, sample.normalizedResultIsError);
    if (sample.normalizedResultIsError !== null) {
      assert.equal(sample.normalizedResultIsError, scenario === 'failure');
      assert.equal(sample.normalizedErrorMatchesFixture, true);
    }

    const sdk = spans.filter(s => s.traceId === turn.traceId && s.parentSpanId === turn.spanId && s.name === 'agent.sdk_turn.claude-code');
    assert.equal(sdk.length, 1);
    const children = ordered(tools.filter(s => s.traceId === turn.traceId && s.parentSpanId === sdk[0].spanId));
    assert.deepEqual(children.map(s => s.status.code), codes);
    for (const [j, tool] of children.entries()) {
      if (j) assert(BigInt(children[j-1].endTimeUnixNano) <= BigInt(tool.startTimeUnixNano));
      const rows = callbacks.filter(s => s.traceId === tool.traceId && s.parentSpanId === tool.spanId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].status.code, codes[j]);
      assert.equal(rows[0].startTimeUnixNano, tool.endTimeUnixNano);
      assert.equal(rows[0].endTimeUnixNano, tool.endTimeUnixNano);
    }
    total += children.length;
  }
  assert.equal(tools.length, total);
  assert.equal(callbacks.length, total);
}
