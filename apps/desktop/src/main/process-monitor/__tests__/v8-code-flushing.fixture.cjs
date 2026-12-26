const v8 = require('node:v8');
const vm = require('node:vm');

const [policyPath, arch] = process.argv.slice(2);
const FUNCTION_COUNT = 1000;
const CODE_SPACES = new Set(['code_space', 'code_large_object_space']);

const usedCodeBytes = () => v8.getHeapSpaceStatistics()
  .filter(space => CODE_SPACES.has(space.space_name))
  .reduce((total, space) => total + space.space_used_size, 0);

const enabled = require(policyPath).enableBaselineCodeFlushing({ hasSwitch: () => false, getSwitchValue: () => '' }, arch);
const functions = vm.runInThisContext(`[${Array.from({ length: FUNCTION_COUNT }, (_, i) =>
  `function(o){let a=${i};for(const k in o){a+=o[k]|0;if(a%7===3)a^=${i};}return{a,i:${i}}}`).join(',')}]`);

function expectedValue(i) {
  let value = i + 1;
  if (value % 7 === 3) value ^= i;
  value += 2;
  return value % 7 === 3 ? value ^ i : value;
}

function runAll() {
  let correct = 0;
  for (let i = 0; i < FUNCTION_COUNT; i += 1) {
    let result;
    for (let round = 0; round < 60; round += 1) result = functions[i]({ p: 1, q: 2 });
    if (result.i === i && result.a === expectedValue(i)) correct += 1;
  }
  return correct;
}

const baseline = usedCodeBytes();
const correctBeforeIdle = runAll();
const hotBytes = usedCodeBytes() - baseline;
v8.setFlagsFromString('--gc-global');
let garbage;
let majorGcCount = 0;
for (let batch = 0; batch < 100 && majorGcCount < 16; batch += 1) {
  const gcProfiler = new v8.GCProfiler();
  gcProfiler.start();
  for (let i = 0; i < 40; i += 1) garbage = Array.from({ length: 2_000 }, (_, value) => ({ value }));
  majorGcCount += gcProfiler.stop().statistics.filter(({ gcType }) => gcType === 'MarkSweepCompact').length;
}
v8.setFlagsFromString('--no-gc-global');
const idleBytes = usedCodeBytes() - baseline;
const correctAfterIdle = runAll();

process.stdout.write(JSON.stringify({
  enabled, hotBytes, idleBytes, correctBeforeIdle, correctAfterIdle,
  functionCount: FUNCTION_COUNT, majorGcCount, garbageLength: garbage.length,
}));
