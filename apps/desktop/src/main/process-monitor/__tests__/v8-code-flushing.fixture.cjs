const v8 = require('node:v8');
const vm = require('node:vm');

const [policyPath, arch] = process.argv.slice(2);
const FUNCTION_COUNT = 3000;
const CODE_SPACES = new Set(['code_space', 'code_large_object_space']);

const usedCodeBytes = () => v8.getHeapSpaceStatistics()
  .filter(space => CODE_SPACES.has(space.space_name))
  .reduce((total, space) => total + space.space_used_size, 0);

const enabled = require(policyPath).enableBaselineCodeFlushing(arch);
const functions = vm.runInThisContext(`[${Array.from({ length: FUNCTION_COUNT }, (_, i) =>
  `function(o){let a=${i};for(const k in o){a+=o[k]|0;if(a%7===3)a^=${i};}return{a,i:${i}}}`).join(',')}]`);

function runAll() {
  let correct = 0;
  for (let i = 0; i < FUNCTION_COUNT; i += 1) {
    let result;
    for (let round = 0; round < 60; round += 1) result = functions[i]({ p: 1, q: 2 });
    if (result.i === i) correct += 1;
  }
  return correct;
}

const baseline = usedCodeBytes();
const correctBeforeIdle = runAll();
const hotBytes = usedCodeBytes() - baseline;
v8.setFlagsFromString('--gc-global');
let garbage;
for (let i = 0; i < 400; i += 1) garbage = Array.from({ length: 50_000 }, (_, value) => ({ value }));
v8.setFlagsFromString('--no-gc-global');
const idleBytes = usedCodeBytes() - baseline;
const correctAfterIdle = runAll();

process.stdout.write(JSON.stringify({
  enabled, hotBytes, idleBytes, correctBeforeIdle, correctAfterIdle,
  functionCount: FUNCTION_COUNT, garbageLength: garbage.length,
}));
