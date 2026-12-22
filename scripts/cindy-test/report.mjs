import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function terraSummary(terra) {
  if (!terra || ![terra.sent, terra.accepted, terra.confirmed, terra.stale]
    .every(value => Number.isSafeInteger(value) && value >= 0)) return '';
  return `<section aria-label="Terra 补充截图">
<b>Terra 补充截图</b>
<p>补发 ${terra.sent} 张 · 传输确认 ${terra.accepted} 张 · 最新截图编号匹配 ${terra.confirmed} 次 · 丢弃过期回复 ${terra.stale} 次</p>
<small>传输确认仅表示已送达。只有模型回复中的编号和最新补发截图一致，才计为匹配。编号缺失或过期的回复会被丢弃。</small>
</section>`;
}

export async function writeReport(dir, result) {
  const { target, steps, frames, reason, durationMs, p95Ms, ok, reproduced, video, calls, observations, stopStage } = result;
  const showReview = calls?.decision > 0 || result.timing?.decision > 0;
  const timings = [
    ...(showReview ? [["决策等待", "decision"]] : []),
    ["执行模型等待", "execution"],
    ["操作派发", "click"],
  ];
  const data = JSON.stringify({ target, steps, frames, reason, durationMs, p95Ms, ok, reproduced, video, calls, observations, stopStage, realtime: result.realtime, framesObserved: result.framesObserved }).replaceAll('<', '\\u003c');
  await writeFile(join(dir, 'index.html'), `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CindyTest · 测试报告</title>
<style>
:root{color-scheme:light dark;--line:light-dark(#dfe4ec,#444c56);--dim:light-dark(#576679,#bbc6d8);--link:light-dark(#1854c2,#9dc0ff)}
body{max-width:880px;margin:32px auto;padding:0 5%;font:15px/1.6 system-ui,sans-serif;font-variant-numeric:tabular-nums}
h1{font-size:24px;margin:14px 0 0}p{margin:6px 0;overflow-wrap:anywhere}
header,footer{display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap}
header,a{color:var(--link)}small,dt{color:var(--dim)}
dl{display:flex;gap:26px;flex-wrap:wrap;border-block:1px solid var(--line);padding:12px 0}
dd{font-size:20px;font-weight:650;margin:0}
#stage{position:relative;margin:18px auto 8px;width:fit-content;overflow:hidden;border-radius:10px}
img{display:block;max-width:100%;max-height:52vh}
i{position:absolute;transform:translate(-50%,-50%);width:19px;height:19px;border:3px solid white;box-shadow:0 0 0 2px #e63553;background:#e6355390;border-radius:50%}
input{width:100%;margin:12px 0;accent-color:var(--link)}
button{font:inherit;background:transparent;color:inherit;padding:6px 12px;border:1px solid var(--line);border-radius:8px;cursor:pointer}
button:disabled{opacity:.5}details{margin-top:22px;border-top:1px solid var(--line);padding-top:12px}
summary{cursor:pointer}li{margin:6px 0}
</style></head>
<body>
<header><b>CindyTest · 测试报告</b><span id="target"></span></header>
<h1 id="outcome"></h1><p id="reason"></p><p id="replay"></p>
<p id="models"></p>
${terraSummary(result.realtime?.terra)}
<section id="evidence" hidden><b>执行模型的画面观察</b><ul id="observations"></ul></section>
<dl>
<div><dt>点击次数</dt><dd id="count"></dd></div>
${Number.isInteger(result.score)?'<div><dt>画面确认命中</dt><dd>'+Number(result.score)+'</dd></div>':''}
${result.timing?timings.map(([label,key])=>'<div><dt>'+label+'</dt><dd>'+Math.round(result.timing[key])+' ms</dd></div>').join(''):''}
<div><dt>总耗时</dt><dd id="duration"></dd></div>
<div><dt>点击间隔 P95</dt><dd id="p95"></dd></div>
</dl>
<small>首个间隔从测试开始算起，之后按相邻两次点击完成的时间计算。95% 的间隔不超过 P95。总耗时包含最后一次检查。</small>
<div id="viewer">
  <div id="stage"><img id="shot" alt="测试截图"><i id="mark" hidden></i></div>
  <p id="label"></p>
  <input type="range" id="slider" min="0" step="1" value="0" aria-label="操作时间线">
  <footer><div><button id="prev">上一步</button> <button id="play">逐步播放</button> <button id="next">下一步</button></div>
  <a id="video" href="video.mp4" hidden>打开视频 ↗</a></footer>
</div>
<p id="noFrames" hidden>本次没有保存画面。</p>
<details><summary>查看复现步骤</summary><p>在同一测试环境恢复到起始画面，按顺序点击截图中标记的位置，核对结束画面。坐标以截图左上角为原点。</p><ol id="history"></ol></details>
<script>
const r = ${data};
const $ = id => document.getElementById(id);
$('target').textContent = ({game:'动态靶场',bug:'卡住的靶场',web:'网页交互',site:'网页',window:'后台窗口',android:'Android 设备',vm:'独立虚拟机'})[r.target] || '';
$('outcome').textContent = r.ok ? '测试完成' : r.reason === '已停止' ? '已停止' : '测试未通过';
$('reason').textContent = r.reason || '';
const stopStage = ({plan:'规划', execution:'看图', review:'复核'})[r.stopStage];
if (r.calls) $('models').textContent = ${showReview ? "'决策调用 ' + r.calls.decision + ' 次 · ' + " : ""}'执行调用 ' + r.calls.execution + ' 次' + (stopStage ? ' · 停在' + stopStage + '阶段' : '');
if (r.realtime) $('models').textContent += ' · 采集 ' + r.framesObserved + ' 帧 · 提前推理 ' + r.realtime.parallelInferences + ' 次 · 与输入派发重叠 ' + r.realtime.deliveryOverlapMs + ' ms · 与回读确认重叠 ' + (r.realtime.overlapMs - r.realtime.deliveryOverlapMs) + ' ms';
for (const observation of r.observations || []) {
  const entry = document.createElement('li');
  entry.textContent = '第 ' + observation.call + ' 次看图 · ' + observation.text;
  $('observations').append(entry);
  $('evidence').hidden = false;
}
if (typeof r.reproduced === 'boolean') $('replay').textContent = r.reproduced ? '重试时再次出现相同问题。' : '重试时未确认相同问题。';
$('count').textContent = r.steps.length;
$('duration').textContent = (r.durationMs / 1000).toFixed(2) + ' 秒';
$('p95').textContent = r.steps.length ? r.p95Ms + ' 毫秒' : '—';
$('video').hidden = !r.video;
$('viewer').hidden = !r.frames;
$('noFrames').hidden = !!r.frames;
const slider = $('slider'), img = $('shot'), mark = $('mark');
const last = Math.max(0, r.frames - 1);
slider.max = last;
slider.disabled = $('play').disabled = !last;
let timer;
function describe(step) {
  const xy = '(' + step.x + ', ' + step.y + ')';
  const action = step.action === 'move' ? '左摇杆 ' + xy + ' · 持续 ' + step.heldMs + ' 毫秒' : step.action === 'key' ? '按键 ' + step.key + (step.watch ? ' · 画面触发' : '') : step.action === 'drag' ? '拖动 ' + xy + ' → (' + step.toX + ', ' + step.toY + ')' : step.action === 'scroll' ? '滚动 ' + xy + ' ' + step.deltaY : '点击 ' + xy;
  return step.at + ' 毫秒 · ' + action + ' · 间隔 ' + step.ms + ' 毫秒';
}
for (const step of r.steps) {
  const entry = document.createElement('li');
  entry.textContent = describe(step);
  $('history').append(entry);
}
function pause() {
  clearInterval(timer);
  timer = undefined;
  $('play').textContent = '逐步播放';
}
function show(index) {
  slider.value = index;
  $('prev').disabled = !index;
  $('next').disabled = index === last;
  if (index === last) pause();
  const step = r.steps[index];
  $('label').textContent = step ? '第 ' + (index + 1) + ' 步 · ' + describe(step) : '结束画面';
  mark.hidden = true;
  img.onload = () => {
    if (!step || step.action === 'key' || step.action === 'move') return;
    mark.style.left = (100 * step.x / img.naturalWidth) + '%';
    mark.style.top = (100 * step.y / img.naturalHeight) + '%';
    mark.hidden = false;
  };
  img.src = index + '.jpg';
}
slider.oninput = () => { pause(); show(+slider.value); };
$('prev').onclick = () => { pause(); show(+slider.value - 1); };
$('next').onclick = () => { pause(); show(+slider.value + 1); };
$('play').onclick = () => {
  if (timer) return pause();
  if (+slider.value === last) show(0);
  $('play').textContent = '暂停';
  timer = setInterval(() => show(+slider.value + 1), 650);
};
if (r.frames) show(r.ok ? 0 : last);
</script></body></html>`);
}
