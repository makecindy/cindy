import { acquireLocalWorkBudget } from './local-work-budget.mjs';
import {
  isVitestCiEnvironment,
  parseVitestMaxWorkersEnv,
  resolveLocalVitestWorkerBudget,
} from './vitest-local-workers.mjs';

function limitWorkers(config, workers) {
  config.maxWorkers = Math.min(config.maxWorkers ?? workers, workers);
  if (config.minWorkers != null) config.minWorkers = Math.min(config.minWorkers, config.maxWorkers);
  for (const pool of ['forks', 'threads', 'vmForks', 'vmThreads']) {
    const options = config.poolOptions?.[pool];
    if (!options) continue;
    const kind = pool.toLowerCase().endsWith('forks') ? 'Forks' : 'Threads';
    const max = 'max' + kind;
    const min = 'min' + kind;
    if (options[max] != null) options[max] = Math.min(options[max], config.maxWorkers);
    if (options[min] != null) options[min] = Math.min(options[min], options[max] ?? config.maxWorkers);
  }
}

export function vitestWorkBudget({ env = process.env, acquire = acquireLocalWorkBudget } = {}) {
  const registered = Symbol.for('cindy.vitest-work-budget');
  return {
    name: 'cindy-vitest-work-budget',
    configureVitest({ vitest }) {
      const config = vitest.config;
      if (config.reporters.some(reporter => reporter?.[registered]) || isVitestCiEnvironment(env)
        || parseVitestMaxWorkersEnv(env.CINDY_VITEST_MAX_WORKERS).mode === 'unlimited') return;
      const controller = new AbortController();
      let lease;
      let watchRuns = 0;
      const release = async () => {
        const current = lease;
        lease = undefined;
        const granted = await current?.catch(error => {
          if (controller.signal.aborted && error.name === 'AbortError') return;
          throw error;
        });
        await granted?.release();
      };
      vitest.onClose(async () => {
        controller.abort();
        await release();
      });
      config.reporters.push({
        [registered]: true,
        async onTestRunStart(specs) {
          if (config.watch) watchRuns++;
          if (!specs.length || lease) return lease;
          const pool = config.poolOptions?.[config.pool ?? 'forks'];
          const poolCap = pool?.singleThread || pool?.singleFork ? 1 : pool?.maxThreads ?? pool?.maxForks;
          const requested = Math.min(specs.length, config.maxWorkers ?? Infinity, poolCap ?? Infinity,
            config.watch ? 1 : resolveLocalVitestWorkerBudget({ env }) ?? Infinity);
          lease = acquire({
            label: 'vitest', requested, env, signal: controller.signal,
            onWait: () => console.error('[vitest] 正在等待本机其他测试或编译释放并发额度…'),
          });
          limitWorkers(config, (await lease).workers);
        },
        onTestRunEnd() {
          if (config.watch && --watchRuns > 0) return;
          return release();
        },
      });
    },
  };
}

export default { plugins: [vitestWorkBudget()] };
