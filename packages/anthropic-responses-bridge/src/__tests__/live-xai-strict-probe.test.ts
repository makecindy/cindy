import { describe, expect, it } from 'vitest';

const LIVE = process.env.BRIDGE_LIVE_XAI === '1' && !!process.env.XAI_PROBE_TOKEN;
const MODEL = process.env.XAI_PROBE_MODEL ?? 'grok-4-fast-non-reasoning';

const CONFORMING_SCHEMA = {
  type: 'object',
  properties: {
    city: { type: 'string', description: 'city name' },
    unit: { type: 'string', enum: ['c', 'f'] },
  },
  required: ['city', 'unit'],
  additionalProperties: false,
} as const;

const NON_CONFORMING_SCHEMA = {
  type: 'object',
  properties: {
    city: { type: 'string', description: 'city name' },
    unit: { type: 'string', enum: ['c', 'f'] },
  },
  required: ['city'],
} as const;

interface ProbeResult {
  status: number;
  argumentKeys: string[] | null;
  missingRequired: string[] | null;
  bodySnippetOnError: string;
}

async function probe(strict: boolean, schema: unknown, requiredKeys: string[]): Promise<ProbeResult> {
  const res = await fetch('https://api.x.ai/v1/responses', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.XAI_PROBE_TOKEN}`,
    },
    body: JSON.stringify({
      model: MODEL,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'weather in Paris? use the tool.' }] }],
      tools: [{ type: 'function', name: 'get_weather', description: 'probe tool', strict, parameters: schema }],
      tool_choice: { type: 'function', name: 'get_weather' },
      store: false,
      stream: false,
      max_output_tokens: 256,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    return { status: res.status, argumentKeys: null, missingRequired: null, bodySnippetOnError: text.slice(0, 300) };
  }
  let argumentKeys: string[] | null = null;
  let missingRequired: string[] | null = null;
  try {
    const parsed = JSON.parse(text) as { output?: Array<Record<string, unknown>> };
    const call = (parsed.output ?? []).find((item) => item.type === 'function_call');
    if (call && typeof call.arguments === 'string') {
      const args = JSON.parse(call.arguments) as Record<string, unknown>;
      argumentKeys = Object.keys(args).sort();
      missingRequired = requiredKeys.filter((k) => !(k in args));
    }
  } catch {
  }
  return { status: res.status, argumentKeys, missingRequired, bodySnippetOnError: '' };
}

describe.skipIf(!LIVE)('live xAI strict semantics probe', () => {
  it('P1: strict:true + 不合规 schema —— 记录 xAI 是否 400(OpenAI 会拒,xAI 文档未定义)', async () => {
    const r = await probe(true, NON_CONFORMING_SCHEMA, ['city']);
    console.info('[probe P1] strict:true + non-conforming schema →', {
      status: r.status,
      verdict: r.status === 400 ? 'xAI-validates-strict-subset' : r.status === 200 ? 'xAI-tolerates' : 'other',
      error: r.bodySnippetOnError,
    });
    expect([200, 400, 422]).toContain(r.status);
  }, 60_000);

  it('P2: strict:true + 合规 schema + 强制调用 —— arguments 必须含全部必填字段', async () => {
    const r = await probe(true, CONFORMING_SCHEMA, ['city', 'unit']);
    console.info('[probe P2] strict:true + conforming schema →', {
      status: r.status,
      argumentKeys: r.argumentKeys,
      missingRequired: r.missingRequired,
    });
    expect(r.status).toBe(200);
    expect(r.missingRequired).toEqual([]);
  }, 60_000);

  it('P3: 显式 strict:false + 合规 schema —— 对照 P2,观察显式 false 是否改变约束行为', async () => {
    const r = await probe(false, CONFORMING_SCHEMA, ['city', 'unit']);
    console.info('[probe P3] strict:false + conforming schema →', {
      status: r.status,
      argumentKeys: r.argumentKeys,
      missingRequired: r.missingRequired,
    });
    expect(r.status).toBe(200);
  }, 60_000);
});
