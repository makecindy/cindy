import { isDeepStrictEqual } from 'node:util';
import { resolveCollectionPolicy } from '../../../../packages/maker-shared/src/performance/generated/config.mjs';
import { validateCollectionRetention } from './real-usage/workload-config.mjs';

const ordinary = {maxBytes: 4194304, slots: 8};
const registered = new Map([
  ['tool-result-restore', {maxBytes: 4194304, slots: 16}],
  ['codex-native-stdio', {maxBytes: 4194304, slots: 16}],
  ['package-history', {maxBytes: 8388608, slots: 12}],
]);

export function resolveLaunchPolicy({collectionConfig, collectionEnabled} = {}, environment = process.env) {
  const legacy = collectionEnabled === false ? '0' : environment.CINDY_PERFORMANCE_COLLECTION ?? '1';
  return resolveCollectionPolicy({defaultEnabled: true, host: collectionConfig,
    environment: {...environment, CINDY_PERFORMANCE_COLLECTION: legacy}});
}

export function policySwitches({enabled, capabilities, modules}) {
  return {enabled, capabilities, modules};
}

function namedOverride(options, inherited, key, sceneId) {
  const direct = options[key]?.[sceneId], outer = inherited[key]?.[sceneId];
  if (direct !== undefined && outer !== undefined && !isDeepStrictEqual(direct, outer))
    throw Error('Conflicting ' + key + ' declarations for ' + sceneId);
  return direct ?? outer;
}

export function physicalCollectionConfig(sceneId, options, inherited = {}) {
  const baseline = resolveLaunchPolicy();
  if (baseline.invalidOverrides) throw Error('Invalid physical scene collection environment');
  for (const source of [options, inherited]) {
    if (source.collectionRetention !== undefined &&
        !isDeepStrictEqual(validateCollectionRetention(source.collectionRetention), ordinary))
      throw Error('Use collectionRetentionByScene to override registered physical scene retention');
    if (!isDeepStrictEqual(resolveLaunchPolicy(source), baseline))
      throw Error('Use collectionConfigByScene to override registered physical scene collection policy');
  }
  const standard = registered.get(sceneId) ?? ordinary;
  const retention = validateCollectionRetention(namedOverride(options,inherited,'collectionRetentionByScene',sceneId) ?? standard,sceneId);
  const host = namedOverride(options,inherited,'collectionConfigByScene',sceneId);
  const collectionPolicy = resolveLaunchPolicy({collectionConfig:host});
  if (collectionPolicy.invalidOverrides) throw Error('Invalid physical scene collection policy for ' + sceneId);
  const environmentPolicy = process.env.CINDY_PERFORMANCE_COLLECTION !== undefined || !!process.env.CINDY_PERFORMANCE_CONFIG;
  return {retention, retentionSource:isDeepStrictEqual(retention,standard)?'registered-scene':'explicit-scene',
    collectionPolicy, policySource:host!==undefined?'explicit-scene':environmentPolicy?'environment':'registered-scene'};
}
