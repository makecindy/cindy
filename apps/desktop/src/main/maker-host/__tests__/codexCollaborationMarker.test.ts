import { describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import { createCodexCollaborationMarkerTransform, prepareCodexPlaintextCollaborationRequest } from '../codex-collaboration-marker.js';

// #9183: the production SSE boundary must mark plaintext before native Codex
// classifies it. Existing null-array/exec tests do not cover this field. Unit
// tier: in-memory streams only; native forwarding is covered by integration.
const response = { contentType: 'text/event-stream; charset=utf-8', contentEncoding: '' };
const item = { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', arguments: '{"message":"正文"}' };
const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
async function pump(wire: string, split = wire.length, plaintext = true): Promise<string> {
  const transform = createCodexCollaborationMarkerTransform({ ...response, plaintext }) ?? new PassThrough();
  const chunks: Buffer[] = [];
  const output = (async () => { for await (const chunk of transform) chunks.push(Buffer.from(chunk)); })();
  const bytes = Buffer.from(wire);
  transform.write(bytes.subarray(0, split));
  transform.end(bytes.subarray(split));
  await output;
  return Buffer.concat(chunks).toString();
}

describe('Codex collaboration plaintext marker (#9183)', () => {
  it('negotiates plaintext only in collaboration schemas, preserving history and literal encrypted properties', () => {
    const tool = { type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: {
      message: { type: 'string', encrypted: true }, encrypted: { type: 'string' },
    } } };
    const namespace = { type: 'namespace', name: 'collaboration', tools: [tool, { ...tool, name: 'other' }] };
    const body = { tools: [namespace, { ...namespace, name: 'unrelated' }], input: [
      { ...item, encrypted_function_args: ['message'] },
      { type: 'additional_tools', tools: [namespace] },
    ] };
    const prepared = prepareCodexPlaintextCollaborationRequest(body) as typeof body;
    expect(prepared.tools[0]!.tools[0]!.parameters.properties).toEqual({ message: { type: 'string' }, encrypted: { type: 'string' } });
    expect(prepared.tools[0]!.tools[1]).toBe(body.tools[0]!.tools[1]);
    expect(prepared.tools[1]).toBe(body.tools[1]);
    expect(prepared.input[0]).toBe(body.input[0]);
    expect(prepared.input[1]).toEqual({ type: 'additional_tools', tools: [prepared.tools[0]] });
    expect(tool.parameters.properties.message.encrypted).toBe(true);
    expect(prepareCodexPlaintextCollaborationRequest(prepared)).toBe(prepared);
  });

  // #11584 regression: a native Responses call can omit the field while carrying
  // ciphertext. Only the host's translation boundary proves plaintext; payload
  // text (including a token-looking but literal task) cannot establish provenance.
  it('preserves missing markers on unclassified Responses, across all delivery snapshots', async () => {
    const events = ['spawn_agent', 'send_message', 'followup_task'].flatMap(name => {
      const call = { ...item, name, arguments: '{"message":"synthetic opaque encrypted payload"}' };
      return [
        { type: 'response.output_item.added', item: call },
        { type: 'response.output_item.done', item: call },
        { type: 'response.completed', response: { output: [call] } },
      ];
    });
    const wire = events.map(frame).join('');
    expect(await pump(wire, wire.length, false)).toBe(wire);
  });

  it.each(['collaboration', 'multi_agent_v1', 'multi_agent_v2'])('repairs three tools and terminal snapshots for %s', async namespace => {
    for (const name of ['spawn_agent', 'send_message', 'followup_task']) {
      const call = { ...item, namespace, name };
      const marked = { ...call, encrypted_function_args: [] };
      const events = [
        { type: 'response.output_item.added', item: call },
        { type: 'response.output_item.done', item: call },
        { type: 'response.completed', response: { output: [call] } },
      ];
      expect(await pump(events.map(frame).join(''))).toBe([
        { ...events[0], item: marked }, { ...events[1], item: marked },
        { ...events[2], response: { output: [marked] } },
      ].map(frame).join(''));
    }
  });

  it('preserves explicit encrypted/empty/null/invalid markers and unrelated calls byte for byte', async () => {
    const items = [
      ...[[], ['message'], null, 'unknown'].map(encrypted_function_args => ({ ...item, encrypted_function_args })),
      { ...item, namespace: 'other' }, { ...item, namespace: undefined },
      { ...item, name: 'close_agent' }, { ...item, type: 'custom_tool_call' },
    ];
    const wire = items.map(item => frame({ type: 'response.output_item.done', item })).join('')
      + ': heartbeat\n\ndata: broken json\n\ndata: [DONE]\n\n';
    expect(await pump(wire)).toBe(wire);
  });

  it('preserves metadata, CRLF, multiline data, split UTF-8 and an unterminated final event', async () => {
    const wire = `: keep\r\nid: id1\r\nevent: response.output_item.done\r\ndata: {"type":"response.output_item.done",\r\ndata: "item":${JSON.stringify(item)}}\r\n\r\n`;
    const expected = `: keep\r\nid: id1\r\nevent: response.output_item.done\r\ndata: ${JSON.stringify({ type: 'response.output_item.done', item: { ...item, encrypted_function_args: [] } })}\r\ndata:\r\n\r\n`;
    expect(await pump(wire, Buffer.from(wire).indexOf(Buffer.from('正文')) + 1)).toBe(expected);
    expect(await pump(frame({ type: 'response.output_item.done', item }).trimEnd())).toBe(frame({ type: 'response.output_item.done', item: { ...item, encrypted_function_args: [] } }).trimEnd());
  });

  it('leaves compressed and non-SSE responses untouched', () => {
    expect(createCodexCollaborationMarkerTransform({ ...response, plaintext: true, contentEncoding: 'gzip' })).toBeNull();
    expect(createCodexCollaborationMarkerTransform({ ...response, plaintext: true, contentType: 'application/json' })).toBeNull();
    expect(createCodexCollaborationMarkerTransform(response)).toBeNull();
  });
});
