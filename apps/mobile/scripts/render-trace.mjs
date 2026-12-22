#!/usr/bin/env node
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
let WebSocket;
try {
  WebSocket = require('ws');
} catch {
  console.error('无法解析 ws 模块:请在仓库根执行(pnpm install 后),或先 pnpm add -D ws');
  process.exit(1);
}

const args = process.argv.slice(2);
const readArg = (name, fallback) => {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const seconds = Number(readArg('seconds', '120'));
const port = Number(readArg('port', '8081'));
const outDir = readArg('out', '/tmp/render-trace');
mkdirSync(outDir, { recursive: true });

const targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json());
if (!Array.isArray(targets) || targets.length === 0) {
  console.error(`Metro(:${port})没有可调试目标——App 是否已连上这个 Metro?`);
  process.exit(1);
}
const wsUrl = targets[0].webSocketDebuggerUrl.replace('localhost', '127.0.0.1');
console.log('target:', targets[0].title ?? wsUrl);

const ws = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${port}` } });
let nextId = 1;
const pending = new Map();
const traceEvents = [];
let stopping = false;

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, method });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  console.log('收卷中…');
  try {
    await send('Tracing.end');
  } catch (err) {
    console.error('Tracing.end 失败:', err.message);
    process.exit(1);
  }
}

ws.on('open', async () => {
  await new Promise((r) => setTimeout(r, 800));
  try {
    await send('Tracing.start');
  } catch (err) {
    console.error('Tracing.start 失败:', err.message);
    process.exit(1);
  }
  console.log(`录制中(${seconds}s,Ctrl+C 提前收卷)——现在去 App 里复现目标场景`);
  setTimeout(() => void stop(), seconds * 1000);
  process.on('SIGINT', () => void stop());
});

ws.on('message', (raw) => {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return;
  }
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
    else p.resolve(msg.result ?? {});
    return;
  }
  if (msg.method === 'Tracing.dataCollected' && Array.isArray(msg.params?.value)) {
    traceEvents.push(...msg.params.value);
    return;
  }
  if (msg.method === 'Tracing.tracingComplete') {
    const outFile = join(outDir, 'trace.json');
    writeFileSync(outFile, JSON.stringify({ traceEvents }));
    console.log(`已保存 ${traceEvents.length} 条事件 → ${outFile}`);
    console.log(`下一步:node apps/mobile/scripts/render-trace-analyze.mjs ${outFile}`);
    process.exit(0);
  }
});

ws.on('error', (err) => {
  console.error('ws error:', err.message);
});
ws.on('close', (code) => {
  if (!stopping) {
    console.error(`连接被断(code=${code})——Metro 或 App 是否重启了?重跑本脚本即可`);
    process.exit(1);
  }
});
