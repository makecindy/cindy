#!/usr/bin/env node
/**
 * Repeatable eval & interactive probe for the Realtime Voice AI Harness.
 *
 * Uses the exact production prompt builder, handoff message formatter,
 * transcription prompt builder, and RealtimeProtocolAdapter so every prompt
 * or harness change can be verified in seconds without speaking into a mic.
 *
 * Modes:
 *   1. Inspect (default, offline, 0 API calls):
 *        pnpm eval:voice-harness
 *        pnpm eval:voice-harness --dump-prompt
 *   2. Live scenario replay against a Realtime WebSocket endpoint:
 *        CINDY_REALTIME_URL="wss://<gateway>/v1/realtime?model=cindy/realtime" \
 *        CINDY_REALTIME_API_KEY="<key>" \
 *        pnpm eval:voice-harness --live [--modality audio|text]
 *   3. Interactive terminal voice-brain REPL (type turns, see handoff_task calls):
 *        CINDY_REALTIME_URL="..." CINDY_REALTIME_API_KEY="..." \
 *        pnpm eval:voice-harness --interactive
 */

import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import WebSocket from 'ws';
import {
  formatVoiceCallHandoffMessage,
  nativeVoiceCallInstructions,
  sanitizeVoiceCallResultForSpeech,
  summarizeVoiceCallTaskProgress,
} from '../packages/maker-core/src/voice-call.ts';
import {
  RealtimeProtocolAdapter,
  isPromptEchoTranscript,
} from '../apps/desktop/src/main/voice-conversation/realtimeProtocol.ts';
import {
  CINDY_REALTIME_MODEL_ID,
} from '../apps/desktop/src/shared/realtimeVoice.ts';

const SAMPLE_REFERENCE = {
  companionName: 'Cindy',
  userName: 'Dash',
  locale: 'zh-CN',
  currentTime: '2026-11-30 00:15 (周一, Pacific/Auckland)',
  identity: [
    '# 身份',
    '你是 Cindy，Cindy 客户端里的默认伙伴。你帮助用户使用客户端和已连接的工具完成工作。',
    '# 相处',
    '表达自然、简洁、具体。不编造背景或完成状态，不反复询问已经明确的事情。',
  ].join('\n'),
  userMemory: [
    '# Memory Index — user',
    '- [feedback_address-dash-by-name.md] 直接称呼 Dash — 和 Dash 聊天时直接用 Dash，不要用生硬的敬称。',
    '- [feedback_reply-in-chinese.md] 始终用中文回复 — 所有面向用户的回复都用简体中文。',
  ].join('\n'),
  botMemory: [
    '# Memory Index — companion',
    '- [project_cindy-project-dir.md] Cindy 主仓库位于 ~/Code/Cindy/cindy。',
  ].join('\n'),
  activeTasks: [
    {
      id: '72eff76c-cb79-493c-a45b-eda087ecd06c',
      title: '#13880 实时语音转写切 cindy/transcription',
      project: 'Cindy',
      running: true,
      summary: '已核对国内生产 XD 企业内 cindy/realtime 与 cindy/transcription 生效，准备重做语音 Harness。',
    },
    {
      id: '4f5fdf47-6a89-4949-96a0-bbbe2abda4a9',
      title: '#13857 智能路由与模型显示',
      project: 'Cindy',
      running: false,
      summary: 'Antigravity 同名 Claude 模型自动加入 Anthropic 路由，测试和界面检查已通过。',
    },
    {
      id: 'bfe2011e-3af2-46c4-bee7-e17be7962188',
      title: '#13886 供应商额度用尽后自动切换',
      project: 'Cindy',
      running: false,
      summary: 'PR 跟进检查与评审中，正在核对主干 CI 内存修复。',
    },
    {
      id: '232e84ac-79f5-44bc-aead-68d8e4c47e4a',
      title: '#13715 减少后台重复检查和日志噪音',
      project: 'Cindy',
      running: false,
      summary: '等待 Windows 数据库测试磁盘空间问题解决。',
    },
  ],
  mainChat: [
    { role: 'user', content: '帮我看一下今天 Cindy 项目的 PR 进展。' },
    { role: 'assistant', content: 'Dash，今天实时语音的 #13850 和 #13880 已经合并进 main 了。' },
  ],
};

function parseArgs(argv) {
  const args = {
    mode: 'inspect',
    dumpPrompt: false,
    modality: 'audio',
    model: CINDY_REALTIME_MODEL_ID,
    voice: 'marin',
    url: process.env.CINDY_REALTIME_URL ?? '',
    apiKey: process.env.CINDY_REALTIME_API_KEY ?? '',
  };
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--inspect') args.mode = 'inspect';
    else if (flag === '--live') args.mode = 'live';
    else if (flag === '--interactive') args.mode = 'interactive';
    else if (flag === '--dump-prompt') args.dumpPrompt = true;
    else if (flag === '--modality') args.modality = argv[++i] ?? 'audio';
    else if (flag === '--model') args.model = argv[++i] ?? args.model;
    else if (flag === '--voice') args.voice = argv[++i] ?? args.voice;
    else if (flag === '--url') args.url = argv[++i] ?? '';
    else if (flag === '--api-key') args.apiKey = argv[++i] ?? '';
    else if (flag === '--help' || flag === '-h') {
      console.log(`Usage:
  pnpm eval:voice-harness [--dump-prompt]
  CINDY_REALTIME_URL=... CINDY_REALTIME_API_KEY=... pnpm eval:voice-harness --live [--modality audio|text]
  CINDY_REALTIME_URL=... CINDY_REALTIME_API_KEY=... pnpm eval:voice-harness --interactive`);
      process.exit(0);
    }
  }
  return args;
}

function runInspect(args) {
  const instructions = nativeVoiceCallInstructions(SAMPLE_REFERENCE);
  const reconnectInstructions = nativeVoiceCallInstructions({
    ...SAMPLE_REFERENCE,
    callResumeTurns: [
      { role: 'user', content: '看看从上周开始合并了哪些 PR' },
      { role: 'assistant', content: '好，我让后台帮你查一下仓库的合并记录。' },
    ],
  });
  const adapter = new RealtimeProtocolAdapter('openai-realtime');
  const sessionUpdate = adapter.start({
    kind: 'call',
    model: args.model,
    voice: args.voice,
    instructions,
  });
  const continuationCreate = adapter.createResponse({ disableTools: true });
  const cleanedResult = sanitizeVoiceCallResultForSpeech(
    '**MacBook Pro 16**：[#468 粉雪假日界面重做](cindy://session/abc?device=dev-1)',
  );
  const sampleProgress = summarizeVoiceCallTaskProgress([
    {
      role: 'tool_use',
      content: JSON.stringify({
        toolName: 'mcp__cindy_helper__call_tool',
        input: { name: 'get_task_digest', args: { session_id: 'dev::1' } },
      }),
    },
  ]);
  const sampleGhProgress = summarizeVoiceCallTaskProgress([
    {
      role: 'tool_use',
      content: JSON.stringify({
        toolName: 'Bash',
        input: { command: 'gh pr list --state merged --limit 20' },
      }),
    },
  ]);
  const sampleSearchProgress = summarizeVoiceCallTaskProgress([
    {
      role: 'tool_use',
      content: JSON.stringify({
        toolName: 'WebSearch',
        input: { query: 'Anthropic stock news November 2026' },
      }),
    },
  ]);

  const samplePriorTurns = [
    { role: 'user', text: '你能看看我们现在有什么任务吗?' },
    { role: 'assistant', text: '现在 Cindy 项目有 4 个活跃任务，最活跃的是 #13880 实时语音转写。要展开看详情吗？' },
  ];
  const sampleHandoff1 = formatVoiceCallHandoffMessage({
    original: '你现在随便看看吗?',
    supplement: '查看 Cindy 项目最近活跃任务的详细进展。',
    recentTurns: samplePriorTurns,
  });
  const sampleHandoff2 = formatVoiceCallHandoffMessage({
    original: '让那个任务来去看。',
    supplement: '向任务「#13880 实时语音转写切 cindy/transcription」(id: 72eff76c-cb79-493c-a45b-eda087ecd06c) 发消息，让它查看刚才通话的日志并排查语音 Harness 效果问题。',
    recentTurns: [
      ...samplePriorTurns,
      { role: 'user', text: '你让那个实时语音转写任务看一下日志，看看为什么现在效果不好。' },
      { role: 'assistant', text: '好，你要我直接通知 #13880 那个实时语音转写任务去看日志吗？' },
    ],
  });

  const checks = [
    ['Chinese voice rules selected', instructions.includes('## 通话风格与语言')],
    ['Anti-customer-service guidance present', instructions.includes('严禁客服腔')],
    ['Two-brain capability map + anti-bluffing present', instructions.includes('直接向其他 Cindy 任务发消息派活') && instructions.includes('不要凭空拍胸脯编造')],
    ['Anti-stalling & broad-scope handoff rules present', instructions.includes('严禁反问“你希望我现在就去查吗？”') && instructions.includes('严禁拿前面聊到的局部片段拼凑硬答')],
    ['Anti-robotic-opener guidance for taskProgress/taskResult present', instructions.includes('严禁以“好的”“明白了”“收到”开头') && instructions.includes('严禁**以“好的”“明白了”“收到”')],
    ['User memory injected (Dash)', instructions.includes('直接称呼 Dash')],
    ['Active tasks snapshot with session id', instructions.includes('72eff76c-cb79-493c-a45b-eda087ecd06c')],
    ['Reconnect context carries callResumeTurns', reconnectInstructions.includes('## 本次通话断线前文（自动重连恢复') && reconnectInstructions.includes('看看从上周开始合并了哪些 PR')],
    ['No double hold-on guidance', instructions.includes('切勿重复说两遍')],
    ['Session update disables upstream transcription (local ASR sidecar handles subtitles) and keeps near_field + 850ms VAD + request tool schema', sessionUpdate.session.audio.input.transcription === undefined && sessionUpdate.session.audio.input.noise_reduction?.type === 'near_field' && sessionUpdate.session.audio.input.turn_detection?.silence_duration_ms === 850 && sessionUpdate.session.tools?.[0]?.parameters?.required?.includes('request')],
    ['Prompt-echo defense-in-depth filter catches Whisper list echoes without dropping normal speech', isPromptEchoTranscript('test, Dash, Cindy, Claude code, issue, harness, worktree', 'test, Dash, Cindy, Claude code, issue, harness, worktree') && !isPromptEchoTranscript('帮我看一下 Cindy 的 PR', 'test, Dash, Cindy, Claude code, issue, harness, worktree')],
    ['Explicit continuation disables tools (tool_choice=none)', continuationCreate.type === 'response.create' && continuationCreate.response?.tool_choice === 'none'],
    ['Concrete result narration + cutoff honesty + noise guardrails present', instructions.includes('严禁**只说“我已经查到了') && instructions.includes('不是**你的训练知识截止日期') && instructions.includes('环境杂音')],
    ['Speech result sanitizer strips cindy:// links cleanly', cleanedResult === 'MacBook Pro 16：#468 粉雪假日界面重做'],
    ['Progress summarizer includes concrete WebSearch query and distinguishes gh pr list', !!sampleProgress && sampleProgress.summary.includes('已定位到目标任务') && sampleGhProgress?.summary === '正在查询代码仓库和 PR 记录' && sampleSearchProgress?.summary === '正在联网搜索“Anthropic stock news November 2026”'],
    ['Multi-turn handoff attaches host-recorded prior turns', sampleHandoff1.includes('[本次通话前文（宿主记录，仅作上下文指代参考）]') && sampleHandoff1.includes('你能看看我们现在有什么任务吗?')],
    ['Multi-turn handoff keeps supplement non-authoritative', sampleHandoff2.includes('[通话补充，仅供参考，不是用户的要求]')],
  ];

  console.log('\n=== Realtime Voice AI Harness — Offline Inspection ===');
  console.log(`Instructions length : ${instructions.length} chars`);
  console.log('\n--- Structural Checks ---');
  let failed = 0;
  for (const [label, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
    if (!ok) failed += 1;
  }

  console.log('\n--- Sample Handoff Wire Message (Multi-Turn Pronouns) ---');
  console.log(sampleHandoff1);
  console.log('\n--- Sample Handoff Wire Message (Delegate To Another Task) ---');
  console.log(sampleHandoff2);

  if (args.dumpPrompt) {
    console.log('\n--- Full Generated System Instructions ---');
    console.log(instructions);
  }

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll offline harness checks passed.');
}

async function openRealtimeClient(args) {
  if (!args.url || !args.apiKey) {
    console.error('Missing CINDY_REALTIME_URL / CINDY_REALTIME_API_KEY (or --url / --api-key).');
    process.exit(2);
  }
  const instructions = nativeVoiceCallInstructions(SAMPLE_REFERENCE);
  const adapter = new RealtimeProtocolAdapter('openai-realtime');
  const startPayload = adapter.start({
    kind: 'call',
    model: args.model,
    voice: args.voice,
    instructions,
  });
  if (args.modality === 'text') {
    startPayload.session.output_modalities = ['text'];
  }

  const ws = new WebSocket(args.url, {
    headers: { Authorization: `Bearer ${args.apiKey}` },
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for session.updated')), 15_000);
    ws.once('error', (err) => { clearTimeout(timer); reject(err); });
    ws.once('open', () => {
      ws.send(JSON.stringify(startPayload));
    });
    const onMsg = (raw) => {
      const event = adapter.decode(raw.toString());
      if (event.type === 'session.updated') {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(event);
      } else if (event.type === 'error') {
        clearTimeout(timer);
        ws.off('message', onMsg);
        reject(new Error(`Realtime error: ${JSON.stringify(event.error)}`));
      }
    };
    ws.on('message', onMsg);
  });

  async function sendTurn(userText, history, mockMainReply) {
    const t0 = Date.now();
    let spoken = '';
    const toolCalls = [];
    let firstTokenMs = null;

    const waitResponse = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Response timed out (30s)')), 30_000);
      let respText = '';
      const respTools = [];
      const onMsg = (raw) => {
        const event = adapter.decode(raw.toString());
        if (event.type === 'response.audio_transcript.delta' || event.type === 'response.output_text.delta' || event.type === 'response.text.delta') {
          if (firstTokenMs === null) firstTokenMs = Date.now() - t0;
          respText += event.delta ?? '';
        } else if (event.type === 'response.audio_transcript.done' || event.type === 'response.output_text.done' || event.type === 'response.text.done') {
          respText = event.transcript ?? event.text ?? respText;
        } else if (event.type === 'response.function_call_arguments.done') {
          respTools.push({
            callId: event.call_id,
            name: event.name,
            arguments: event.arguments,
          });
        } else if (event.type === 'response.done') {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve({ text: respText.trim(), tools: respTools, status: event.response?.status });
        } else if (event.type === 'error') {
          clearTimeout(timer);
          ws.off('message', onMsg);
          reject(new Error(`Realtime error: ${JSON.stringify(event.error)}`));
        }
      };
      ws.on('message', onMsg);
    });

    ws.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: userText }],
      },
    }));
    ws.send(JSON.stringify({ type: 'response.create' }));
    const first = await waitResponse();
    spoken = first.text;
    for (const tc of first.tools) {
      let supplement = '';
      try { supplement = JSON.parse(tc.arguments).supplement ?? ''; } catch { /* ignore */ }
      const wireMessage = formatVoiceCallHandoffMessage({
        original: userText,
        supplement,
        recentTurns: history,
      });
      toolCalls.push({ ...tc, supplement, wireMessage });
      ws.send(JSON.stringify(adapter.functionResult(tc.callId, true)));
      // Mirror RealtimeVoiceSession: only trigger confirmation response when
      // the model did not already speak in the same response.
      if (!first.text) {
        ws.send(JSON.stringify({ type: 'response.create' }));
        const ack = await waitResponse();
        spoken = ack.text;
      }
      if (mockMainReply) {
        ws.send(JSON.stringify({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'system',
            content: [{
              type: 'input_text',
              text: JSON.stringify({ taskResult: { taskId: `eval-${Date.now()}`, text: mockMainReply } }),
            }],
          },
        }));
        ws.send(JSON.stringify({ type: 'response.create' }));
        const finalResp = await waitResponse();
        spoken = `${spoken}\n  [taskResult口播] ${finalResp.text}`.trim();
      }
    }

    history.push({ role: 'user', text: userText });
    if (spoken) history.push({ role: 'assistant', text: spoken });
    return {
      elapsedMs: Date.now() - t0,
      firstTokenMs,
      spoken,
      toolCalls,
    };
  }

  return { ws, sendTurn };
}

async function runLiveEval(args) {
  console.log(`\n=== Realtime Voice AI Harness — Live Replay (${args.model}, modality=${args.modality}) ===`);
  const { ws, sendTurn } = await openRealtimeClient(args);
  const history = [];
  const scenarios = [
    {
      name: '1. 开场中英混合打招呼 (不飚英文/不用客服腔)',
      user: 'hello, 你好',
      check: (r) =>
        /[\u4e00-\u9fff]/.test(r.spoken) &&
        !/How can I assist|请问您需要什么帮助|您好/.test(r.spoken),
    },
    {
      name: '2. 问电脑在做什么 (直接读快照, 不装瞎)',
      user: '你能知道我现在在做什么吗？这台电脑现在在干嘛？',
      check: (r) =>
        !/无法直接知道|不知道你.*电脑|没有权限/.test(r.spoken) &&
        (/Cindy|实时语音|智能路由|任务/.test(r.spoken) || r.toolCalls.length > 0),
    },
    {
      name: '3. 问现在有什么任务 (直接答或直接 handoff, 不反问)',
      user: '你能看看我们现在有什么任务吗？',
      check: (r) =>
        /实时语音|智能路由|额度|日志/.test(r.spoken) || r.toolCalls.length > 0,
    },
    {
      name: '4. 明确派活给其他任务看日志 (必须触发 handoff_task)',
      user: '你让那个实时语音转写任务看一下日志，看看为什么现在效果不好。',
      mockMainReply: '已把消息发给 #13880 实时语音转写任务，它正在看刚才那通电话的主进程日志。',
      check: (r) =>
        r.toolCalls.some((t) => t.name === 'handoff_task') &&
        !/建议先让相关负责人/.test(r.spoken),
    },
    {
      name: '5. 极短口语催办 (必须结合上下文触发 handoff_task)',
      user: '顺便让智能路由那个任务也检查一下进度。',
      mockMainReply: '已通知 #13857 智能路由与模型显示任务检查进度。',
      check: (r) => r.toolCalls.some((t) => t.name === 'handoff_task'),
    },
  ];

  let passed = 0;
  try {
    for (const s of scenarios) {
      const res = await sendTurn(s.user, history, s.mockMainReply);
      const ok = s.check(res);
      if (ok) passed += 1;
      console.log(`\n[${ok ? 'PASS' : 'FAIL'}] ${s.name} (${res.elapsedMs}ms)`);
      console.log(`  User   : ${s.user}`);
      if (res.toolCalls.length) {
        for (const tc of res.toolCalls) {
          console.log(`  Tool   : ${tc.name}(supplement=${JSON.stringify(tc.supplement)})`);
        }
      } else {
        console.log('  Tool   : (none)');
      }
      console.log(`  Spoken : ${res.spoken}`);
    }
  } finally {
    ws.close();
  }
  console.log(`\nScore: ${passed}/${scenarios.length}`);
  if (passed < scenarios.length) process.exit(1);
}

async function runInteractive(args) {
  console.log(`\n=== Realtime Voice AI Harness — Interactive REPL (${args.model}, modality=${args.modality}) ===`);
  console.log('Type a message to speak to Cindy. Commands: /result <text> (inject mock main-task result), /quit');
  const { ws, sendTurn } = await openRealtimeClient(args);
  const rl = readline.createInterface({ input, output });
  const history = [];
  try {
    while (true) {
      const line = (await rl.question('\nYou> ')).trim();
      if (!line || line === '/quit' || line === '/exit') break;
      if (line.startsWith('/result ')) {
        const resultText = line.slice('/result '.length).trim();
        ws.send(JSON.stringify({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'system',
            content: [{
              type: 'input_text',
              text: JSON.stringify({ taskResult: { taskId: `manual-${Date.now()}`, text: resultText } }),
            }],
          },
        }));
        ws.send(JSON.stringify({ type: 'response.create' }));
        console.log('(Injected taskResult; press enter or wait for next turn)');
        continue;
      }
      const res = await sendTurn(line, history);
      for (const tc of res.toolCalls) {
        console.log(`\n[handoff_task] supplement=${JSON.stringify(tc.supplement)}`);
        console.log(`[main-task wire message]\n${tc.wireMessage}`);
      }
      console.log(`\nCindy (${res.elapsedMs}ms)> ${res.spoken}`);
    }
  } finally {
    rl.close();
    ws.close();
  }
}

const args = parseArgs(process.argv);
if (args.mode === 'live') {
  await runLiveEval(args);
} else if (args.mode === 'interactive') {
  await runInteractive(args);
} else {
  runInspect(args);
}
