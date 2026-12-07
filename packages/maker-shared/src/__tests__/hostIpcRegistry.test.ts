/*
 * 测试价值
 * - 生产入口与可观察结果：HOST_IPC_ENTRIES / hostIpcFingerprint / checkHostIpcArgs / checkHostIpcValue；
 *   窗口与 Host 通过指纹判断同一通道的参数与返回形状是否一致，Host 用同一校验器拒绝非法参数。
 * - Bug／规则依据：docs/host/headless-runtime-plan.md 第 1a 批「已登记通道是跨版本合同」；
 *   窗口与 Host 版本可以长期并存，悄悄改签名会让旧窗口拿到它不认识的形状。
 * - 现有覆盖缺口：新模块，没有相邻测试。
 * - 最小失败输入：改动已登记条目的 params/result/contractVersion 而不换通道名；空白会话 id；
 *   新条目追加在末尾而不是按名排序（多个 PR 同时登记会落在同一行冲突）；可选字段缺失或取值越界。
 * - tier：unit（纯数据与纯函数）。
 */
import { describe, expect, it } from 'vitest';

import {
  HOST_IPC_ENTRIES,
  HOST_IPC_FAMILIES,
  checkHostIpcArgs,
  checkHostIpcValue,
  findHostIpcEntry,
  hostIpcFingerprint,
  type HostIpcEntry,
} from '../hostIpcRegistry';

/**
 * Locked contracts. A failure here means a registered channel's arguments,
 * result shape or meaning changed: older windows and Hosts keep talking to each
 * other for as long as a task runs, so register a new channel name instead of
 * editing this table. Keys stay sorted (checked below).
 */
const LOCKED_FINGERPRINTS: Record<string, string> = {
  'binding:list-attached': '250dd675cb37438c',
  'binding:resolve-session': 'f590945c3a4ed832',
  'buddy-workspace:get': '2d656cd76d9e5263',
  'builtin-api-key-has': '41e8bf32d9992e99',
  'builtin-api-key-remove': '223cf9082558a0b3',
  'builtin-api-key-store': '8557de7372c6ba68',
  'cindy-media:storage-reconcile': '73d6143d7930d9ed',
  'cindy-media:storage-stats': '7c95d9f5491e37bc',
  'create-project-from-task:prepare': 'cac2af7b7d92f9dc',
  'database-size-warning:get-settings': 'd8cd1e0bdb6fb8f4',
  'database-size-warning:get-status': 'e0c6c82236a92e97',
  'database-size-warning:measure': 'c9bd9ed1d781ef24',
  'database-size-warning:reset-settings': '3788a2987f6c1e1b',
  'database-size-warning:set-settings': '243ee38faa168f76',
  'device-link:cloud-computer-entry': 'f3e8139ca00d2841',
  'device-link:cloud-computer-list': 'be604065cd19ee93',
  'device-link:cloud-computer-power': 'd5d8355bd2498ef2',
  'device-link:cloud-computer-reconnect': 'f84d762562fdcf2d',
  'dialogue-workspace:get': 'ddf62b6cb56a1dd3',
  'ghosts:activate-browser': 'f8be79cd6846c1c3',
  'ghosts:card:report-height': 'b66329a720923625',
  'ghosts:clear-unread': '5fcd99158eddcf86',
  'ghosts:control-points:candidates': '42f301988bcd279f',
  'ghosts:control-points:get': 'cf63b2348a8527fb',
  'ghosts:errand-prefs:set': 'd31908fa9598b255',
  'ghosts:event-sources': 'ea1e6eef1df4e9bd',
  'ghosts:file-opener:get': 'd4ba502eb99e4828',
  'ghosts:file-opener:set': 'cc41f8408e6f9692',
  'ghosts:mark-used': '9df5cc15776fae48',
  'ghosts:models:list': '11da63386aff74db',
  'ghosts:readme': 'b7b4f5d705569c2c',
  'ghosts:reload': 'fa63b046f174a013',
  'ghosts:session-focused': '89e6237be35236bd',
  'ghosts:setup-status': 'a274cdb645d141e2',
  'ghosts:ui-prompts': '252a06943c4b29dd',
  'ghosts:workdir-prefs': 'b9a68e9663448506',
  'ghosts:workdir-prefs:set': '42af434bb75b89b0',
  'git-context:find-linked-worktree': 'eb2fe855a52a63ae',
  'git-context:get': '7201582040c55a24',
  'git-context:get-for-session': '6defe11d04770846',
  'git-context:github-app:access': '0fff1035ebd60819',
  'git-context:github-app:connect': '38a5fb200b94326c',
  'git-context:github-app:disconnect': 'f709e01fdb48d27d',
  'git-context:github-app:install': '9b0f8603d46db6a9',
  'git-context:github-app:status': 'd006d3377506baed',
  'git-context:github-item:resolve': 'c7244436fd68d657',
  'git-context:github-read': '5ce30187b08560dd',
  'git-context:github-setup:cancel': '546e2392e2c03d5f',
  'git-context:github-setup:connection': '5aabc51e2b41ccaf',
  'git-context:github-setup:start': '7ddbd431f970c886',
  'git-context:github-setup:status': '40866d9cdfa1ce03',
  'git-context:github-star:add': '843bfa68cc9a4c6c',
  'git-context:github-star:check': '10f2212162627cd3',
  'git-context:mr-status': 'e34a00f1c40e2c7f',
  'git-context:pr-refs:list': 'b6454c820dc514e6',
  'git-context:pr-refs:list-all': '852e88dca5f3bba3',
  'git-context:pr-status': 'd5861f9cc379bfea',
  'local-db:bots:list': '0d40ebd8fe324100',
  'local-db:bots:model-chain-settings-get': '94e8033fa6152d2f',
  'local-db:bots:model-chain-settings-reset': '756e6e6432337950',
  'local-db:bots:model-chain-settings-set': 'a29019f7370c553e',
  'local-db:bots:read-state:get': '08320264acce472f',
  'local-db:bots:read-state:update': 'ac5f0de5275860d1',
  'local-db:bots:workbench:follow-scopes': '107f6b1a0d3f06f4',
  'maker:agent-resource-settings:get': '011f76a065a9992e',
  'maker:agent-resource-settings:reset': 'e57f23c4f3761241',
  'maker:agent-resource-settings:set': 'ea0799a30c25603d',
  'maker:agent:binary-version': 'd8fdbafc936056a4',
  'maker:agent:pi-kernel-install': '2a9d93e507f2bd74',
  'maker:agent:pi-kernel-state': '401a0d06c6af5cc2',
  'maker:api-key:present': 'ef683af9a825bba6',
  'maker:auto-title': '5d5c53c639441fda',
  'maker:auxiliary-model-health:dismiss': '3beb99b79e3b890c',
  'maker:auxiliary-model-health:get': '11302ed6d2ed09e7',
  'maker:auxiliary-model-route-health:get': '29bdc5677019572a',
  'maker:auxiliary-model-settings:get': '2eadff66503f449a',
  'maker:auxiliary-model-settings:set': '9312c6a3726b5a74',
  'maker:auxiliary-model-settings:test': 'f8d5fd9517cea20c',
  'maker:bot-group:list': 'fb06394f1460885c',
  'maker:bot-group:outbox': 'b29aa8f80e165e63',
  'maker:bot-group:outbox-command': '6c073cd32c990c67',
  'maker:bot-group:send': '1f54a2ec492d6b5e',
  'maker:browser:open-for-login': '2cca4820ab36d7ff',
  'maker:browser:status': '555d8e12d62fe1a1',
  'maker:claude-oauth:status': 'd6823d1b194546cd',
  'maker:claude-session-route:get': '5ecd714df283636f',
  'maker:codex-compaction:get': '9cda9ed92449f337',
  'maker:codex-compaction:set': 'c2a4617a5d991d86',
  'maker:compaction:get-pct': 'c7eea16dc291e64a',
  'maker:compaction:get-state': '929b4ff642e1719d',
  'maker:compaction:reset-pct': 'b8c59c548d8942ca',
  'maker:compaction:set-pct': '5585fff9b5b34012',
  'maker:get-context-window-bounds': 'be91ae223a3e7c65',
  'maker:git-safety:get': '2448cdd9b94fe15e',
  'maker:git-safety:reset': 'f5e26a3943a014d5',
  'maker:git-safety:set': '693f1a219c7ba11b',
  'maker:goal:get-status': '23027d0fc3db1397',
  'maker:goal:set': '59174df3fdd20fc5',
  'maker:im-default-settings:get': '192f0ba31601c6c6',
  'maker:im-default-settings:reset': '36b41552f0bc2779',
  'maker:im-default-settings:set': '2f99cf797f957f96',
  'maker:maker-memory:set-enabled': 'dd97e435c7aa94e9',
  'maker:mcp:custom:create': '7d4c104828e9dc66',
  'maker:mcp:custom:delete': '0a0492751c72f76e',
  'maker:mcp:custom:list': '657b94f91870a21c',
  'maker:mcp:custom:refresh': '7f31829b2d0b5f7b',
  'maker:mcp:custom:update': '3ed8617b86c6c043',
  'maker:mcp:duplicates:choose': 'b98525e6b15e8015',
  'maker:mcp:duplicates:list': '455e596978b9d85d',
  'maker:memory:get': 'a08fcf814f1585d5',
  'maker:memory:get-settings': 'ae850d64cd60c59c',
  'maker:memory:get-settings-state': '7a7496c3146a9397',
  'maker:memory:preserve-legacy-maker-disabled': '1d9aeba7cdd13191',
  'maker:memory:reset-settings': '1b88532ba5d8805f',
  'maker:memory:set': 'ea33661912e0ddec',
  'maker:model-compaction:set': '3c4e3e30f9b5e184',
  'maker:model-context-limit:get': 'f9a43507a388e86c',
  'maker:model-context-limit:reset': '6026794afc913e9f',
  'maker:model-context-limit:set': '3dcf3af413195da2',
  'maker:model-disable:set': 'b9ce791fc561c8ca',
  'maker:model-favorites:apply': '8b79440c5a6dcd77',
  'maker:model-favorites:get': 'ae9025e4cff562c8',
  'maker:model-image-input:get': '495808362153ce17',
  'maker:model-image-input:set': '5cae63db9a41d656',
  'maker:model-price-override:get': '37b413335a785a77',
  'maker:model-price-override:reset': 'e27de4e448e31f8a',
  'maker:model-price-override:set': '57ce2ad44b58c431',
  'maker:model-visibility:sync': 'd065a3dbbdfc90c4',
  'maker:pi-compaction:get-pct': 'd4ffbe75be6def92',
  'maker:pi-compaction:get-state': '557409bb81bc8cd5',
  'maker:pi-compaction:reset-pct': '1363be37356a62f2',
  'maker:pi-compaction:set-pct': '3e763e7a05d2e44a',
  'maker:pi-packages:list': 'e388d7652390c93e',
  'maker:pi-packages:mutate': 'fb8c93909be2cf8b',
  'maker:plugin-setup:submit-inline': '93541e6133cbae70',
  'maker:plugins:clear-enabled': '324702e240f6c8ca',
  'maker:plugins:clear-project-enabled': '1da0f5d1bf32dd7f',
  'maker:plugins:get-state': '28a9ed6b1d64b17b',
  'maker:plugins:list': '4cd3458987ae4628',
  'maker:plugins:set-enabled': 'fc41308af6c6f873',
  'maker:plugins:set-project-enabled': '059392ca166fc708',
  'maker:provider:custom:create': 'e1646b891533e9e1',
  'maker:provider:custom:delete': '1d23f7546249e80e',
  'maker:provider:custom:disconnect': '60f117a20ddb0d33',
  'maker:provider:custom:update': 'ce71339105b83a6c',
  'maker:provider:local-cli-scan': 'f1f7460eff7805b9',
  'maker:provider:order:set': 'aab1c56a189321ad',
  'maker:provider:presentation:set': '862ca7cebc98e276',
  'maker:provider:presets': '0cff20d1947fba8a',
  'maker:provider:remote-access:set': '70a3381cfa421adc',
  'maker:provider:run-location:set': '52420ad15034556f',
  'maker:remote-ssh:connect': 'a4450a4ba138d3e4',
  'maker:remote-ssh:disconnect': '13b6980eaef9a2d8',
  'maker:remote-ssh:install-agent': '6639b4c0840f81ff',
  'maker:remote-ssh:list-codex-models': '9eb252ac436accfd',
  'maker:remote-ssh:prepare-codex-daemon': '04c6b2bc8e9fae60',
  'maker:schedule:create': '9bf501c03524f210',
  'maker:schedule:create:v2': '085f2245eac16a6e',
  'maker:schedule:delete': '24b20d52f7849809',
  'maker:schedule:delete-run': 'cb3562fcf3d63489',
  'maker:schedule:get': '3d0eb3f60b0459ff',
  'maker:schedule:get-inflight-count': '1da2f1576b62440f',
  'maker:schedule:get-runtime-state': '89a69e4e87330873',
  'maker:schedule:get-unread-count': 'f32165eee50f3ad2',
  'maker:schedule:get:v2': '5eb0a975abd5f21b',
  'maker:schedule:group-delivery': 'c7cdd022e41c0864',
  'maker:schedule:group-delivery-targets': 'f973d2c1516da19b',
  'maker:schedule:list': 'df31691899fcddf3',
  'maker:schedule:list-runs': '07e8e689432b99f5',
  'maker:schedule:list-runs:v2': '2f3b9691d8f68b90',
  'maker:schedule:list-sidebar-index-runs': '12cb0a130ed97c20',
  'maker:schedule:list:v2': 'ebf21203dcfb85ef',
  'maker:schedule:mark-all-runs-read': '5343e92a4e960c7d',
  'maker:schedule:mark-run-read': 'cb55d676cf3946d6',
  'maker:schedule:mark-schedule-runs-read': 'b48272f13521e99a',
  'maker:schedule:pause': 'fb4e7be8a951f77e',
  'maker:schedule:resume': '94f3761b05fc1c8f',
  'maker:schedule:run-now': '8dfa62bb5f4f5add',
  'maker:schedule:update': '01b9504739654441',
  'maker:schedule:update:v2': '0176707f85dfd9d9',
  'maker:session-background-activity': '271ba90bc46486f6',
  'maker:session-background-activity:list': '7f25b8d92705de17',
  'maker:session-background-tasks:list': '57eb48ca440d1aa0',
  'maker:session-background-work:list': 'e7589629eec3386b',
  'maker:session-runtime-fallback:get': '5d6d963faf33b1aa',
  'maker:session-runtime-fallback:reset': 'fb53e85fe7df2f3b',
  'maker:session-runtime-fallback:set': 'd3b1fccf233795fa',
  'maker:session:commit-provisional': '19226eb0ddd8eefe',
  'maker:session:prewarm': '4d0bbf416c048ec8',
  'maker:session:turn-active': 'e557a7145a3ac9d4',
  'maker:set-context-window-budget': 'cd012c3c7c83316e',
  'maker:side-chat:list:v1': '6190d57f7d39b3a1',
  'maker:silent-encrypted-retry:get': '5f92ec46a6a2d3e5',
  'maker:silent-encrypted-retry:reset': 'a12ca518bd949bb6',
  'maker:silent-encrypted-retry:set': 'c42a726aaca7a6cb',
  'maker:subagent-model-settings:get': 'd5a7a556909eb5c7',
  'maker:subagent-model-settings:reset': 'ca1fcc8c4d70535b',
  'maker:subagent-model-settings:set': 'dd19495c4ef34a13',
  'maker:subscription-accounts': '7958ead89bca6f31',
  'maker:subscription-pool:quota': '0b286ad9b101d0c6',
  'maker:usage:account': 'c0ca3acf0faf705d',
  'maker:usage:claude-subscription': '8817d098961dfe77',
  'maker:usage:codex-rate-limit-reset': '4839da201ee3e621',
  'maker:usage:codex-rate-limits': 'e6cf19f557a35789',
  'maker:usage:codex-reset-auto-use': '9be281a4d0cc6e24',
  'maker:usage:device-rows': 'bc57636e480976bb',
  'maker:usage:history': '5d8e0479428bdbed',
  'maker:usage:subscription-capacity': '238f88262720be64',
  'maker:usage:today': 'e23a90332558ed8c',
  'maker:usage:xai-subscription': '1a15a9912fc4159c',
  'plugin-author:add-maintainer': '2e8e45658fafd562',
  'plugin-author:cancel-review': 'fd70fe4d0a11c454',
  'plugin-author:department-members': '7ecb3e2492edeac8',
  'plugin-author:departments': '2db8c891c0b34cd9',
  'plugin-author:list-plugins': 'e674df0635b3253d',
  'plugin-author:lookup-colleagues': '6a5110bd55988ba4',
  'plugin-author:maintainers': '9825abcd7d7ba526',
  'plugin-author:plugin': 'dac57233ded21bdb',
  'plugin-author:releases': 'b5d50720fb8f0fd5',
  'plugin-author:remove-maintainer': '79611685eb5f65a6',
  'plugin-author:search-colleagues': '58953e96ba8aa9c6',
  'plugin-author:update-plugin': '7cb7254ae4289f13',
  'plugin-market:author-usage': '3f86b60f29787b93',
  'plugin-market:git-preflight': 'c4c81c4f8dc6106e',
  'profile:get-state': 'fd41b87b871e1277',
  'projects-root:get': '5f883946962d2788',
  'skillhub:cancel-install': '65f66f1507878b01',
  'skillhub:cancel-publish': 'cb66850c46ba510c',
  'skillhub:compare-published': '3cfe0733cb3dc4f3',
  'skillhub:delete-published': '1096386bf74dda51',
  'skillhub:get-folder-hash': '249470689289b225',
  'skillhub:get-my-depts': 'a323bdd45ebc0efe',
  'skillhub:get-published-files': '9b4d76ce6cfdf599',
  'skillhub:get-published-visibility': 'a7bf8b48c65a2335',
  'skillhub:get-scan-status': 'e7e09ab29463a1dc',
  'skillhub:get-snapshot-diff': 'dc7ab3eea85e28ae',
  'skillhub:get-usage-diagnosis-context': 'e35d9cbd861d2b20',
  'skillhub:get-usage-summary': '54e54d36a3b4d037',
  'skillhub:has-snapshot': '0f894eb27ccd3620',
  'skillhub:import-local': '6823f4b174a8a23d',
  'skillhub:info': '7139ecd3847c903a',
  'skillhub:install': '21eb37dc25a0a5f6',
  'skillhub:list-categories': 'c8f9fdee5fd3649a',
  'skillhub:list-children': 'ea808ab26eb3e3fa',
  'skillhub:list-market': '88c8882b3c191ac5',
  'skillhub:list-published-versions': '10e66a1b5d83548b',
  'skillhub:list-user-teams': '2d7e36a4e5fddb35',
  'skillhub:pick-destination': '54461f3d315154d4',
  'skillhub:pick-local': 'ff28300a85a37cf3',
  'skillhub:publish': '40b9fb29447f9f49',
  'skillhub:read-published-file': 'c94886f23059d0de',
  'skillhub:read-raw': 'd2f898d2e34c0d1c',
  'skillhub:read-sibling-file': '6e7ded08e392f115',
  'skillhub:read-skill': 'da44cdd802cc3f90',
  'skillhub:reconcile-mine-registry': '6982686a350efe30',
  'skillhub:registry:get-by-name': '26b41e819ef94abd',
  'skillhub:rename-local': '00208f8b47e7aa93',
  'skillhub:retry-uninstall-cleanup': '6203b54b223dd493',
  'skillhub:scan': 'e74b6000008e6246',
  'skillhub:set-enabled': '2982343a2e465637',
  'skillhub:set-published-visibility': '2b0ac890b295c574',
  'skillhub:start-scan-poll': 'a24bf106d2297975',
  'skillhub:stop-scan-poll': 'cc643f16c4402d10',
  'skillhub:sync': '9fbdd9c4f261c773',
  'skillhub:uninstall': 'a269b4732f1633df',
  'skillhub:unpublish-published': 'c58044171e437bc8',
  'skillhub:update-published': 'd2ae7acc511d4285',
  'skillhub:validate-frontmatter': '235ac056b3d8e509',
  'skillhub:write-file': 'bfb3922aae6bfb9e',
  'task-export-directory:get': 'c5e49ef3ec2e7292',
  'worktree:branch-sync-status': '79d9ae541aff9460',
  'worktree:cleanup-candidates': 'bc4f06b973701cd1',
  'worktree:detect-cwd': '6ff1f227a7c47ac5',
  'worktree:get-for-session': '8077e4ba7b0c00fc',
  'worktree:list-all': '8efaeb1566d27657',
  'worktree:list-branches': 'f41e381617158713',
  'worktree:provisioning:list': '597de952ca8913bd',
  'worktree:removal-preview': '2c95f09037da777c',
  'worktree:restore-status': 'e38a96ac12e9e491',
  'worktree:storage-overview': 'f0e75df7575604b9',
  'worktree:suggest-name': '83b05349920f86ac',
  'worktree:workspace-clutter-summary': '0a95abdb424716a9',
};

const sorted = (values: readonly string[]) => [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

describe('host IPC registry', () => {
  it('keeps every registered contract fingerprint (change the channel name to change a signature)', () => {
    const actual = Object.fromEntries(HOST_IPC_ENTRIES.map((entry) => [entry.channel, hostIpcFingerprint(entry)]));
    for (const [channel, fingerprint] of Object.entries(LOCKED_FINGERPRINTS)) {
      expect(actual[channel], `${channel}: registered signature changed; use a new channel name or keep it compatible`)
        .toBe(fingerprint);
    }
    // New entries must be locked here too, so the next edit to them is caught.
    expect(Object.keys(actual).sort()).toEqual(Object.keys(LOCKED_FINGERPRINTS).sort());
    // Local audience only on the generic route; read and write entries both have defined replay rules.
    expect(HOST_IPC_ENTRIES.every((entry) => (entry.access === 'read' || entry.access === 'write') && entry.audience.join() === 'local')).toBe(true);
  });

  it('bounds the run-now wait below the transport limit and marks its answer as post-accept', () => {
    const runNow = findHostIpcEntry('maker:schedule:run-now')!;
    // Desktop waits for the run's terminal state, but the wait stays finite and
    // below Node fetch's five-minute response-header limit (reviewer-2 round 9 P1).
    expect(runNow.timeoutMs).toBe(270_000);
    expect(runNow.timeoutMs!).toBeLessThan(300_000);
    expect(runNow.awaitsAcceptedWork).toBe(true);
    // Waiting policy is not part of the wire contract.
    expect(hostIpcFingerprint(runNow)).toBe(LOCKED_FINGERPRINTS['maker:schedule:run-now']);
  });

  it('keeps every registration point sorted and every channel registered once', () => {
    // Sorted lists put parallel additions in different places instead of all at the end.
    expect(Object.keys(HOST_IPC_FAMILIES)).toEqual(sorted(Object.keys(HOST_IPC_FAMILIES)));
    for (const [family, entries] of Object.entries(HOST_IPC_FAMILIES)) {
      const channels = entries.map((entry) => entry.channel);
      expect(channels, family).toEqual(sorted(channels));
    }
    expect(Object.keys(LOCKED_FINGERPRINTS)).toEqual(sorted(Object.keys(LOCKED_FINGERPRINTS)));
    const channels = HOST_IPC_ENTRIES.map((entry) => entry.channel);
    expect(channels).toEqual(sorted(channels));
    expect(new Set(channels).size).toBe(channels.length);
  });

  it('fingerprints the contract (shape and meaning), not key order or local policy', () => {
    const base = findHostIpcEntry('maker:side-chat:list:v1')!;
    const reordered = { ...base, result: base.result, params: base.params, channel: base.channel } as HostIpcEntry;
    const policy = { ...base, timeoutMs: 1, sender: base.sender } as HostIpcEntry;
    expect(hostIpcFingerprint(reordered)).toBe(hostIpcFingerprint(base));
    expect(hostIpcFingerprint(policy)).toBe(hostIpcFingerprint(base));
    for (const changed of [
      { ...base, contractVersion: 2 },
      { ...base, params: [{ type: 'string' }] },
      { ...base, result: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } } },
    ] as HostIpcEntry[]) {
      expect(hostIpcFingerprint(changed)).not.toBe(hostIpcFingerprint(base));
    }
  });

  it('checks arguments like the embedded handler and result shapes strictly', () => {
    const entry = findHostIpcEntry('maker:side-chat:list:v1')!;
    // Same acceptance as requireString(): blank ids are rejected, not looked up.
    expect.soft(checkHostIpcArgs(entry, ['parent-1'])).toBeNull();
    for (const args of [[], ['a', 'b'], [''], ['   '], [42], 'parent-1']) {
      expect.soft(checkHostIpcArgs(entry, args), JSON.stringify(args)).toMatch(/argument|args/);
    }
    expect(checkHostIpcValue(entry.result, [{ id: 'child-1' }])).toBeNull();
    // An extra field is a shape change the fingerprint does not know about.
    expect(checkHostIpcValue(entry.result, [{ id: 'child-1', title: 'x' }])).toBe('value[0].title is not part of the contract');
    expect(checkHostIpcValue(entry.result, [{}])).toBe('value[0].id must be a string');
  });

  it('names an unexpected result key but never an unexpected argument key, which is caller data', () => {
    const entry = findHostIpcEntry('plugin-author:department-members')!;
    const identity = 'synthetic-person@example.invalid';
    expect(checkHostIpcArgs(entry, [{ departmentId: 'd1', page: 1 }])).toBeNull();
    expect(checkHostIpcArgs(entry, [{ departmentId: 'd1', page: 1, [identity]: true }]))
      .toBe('argument 1 has a field that is not part of the contract');
    // Known keys are contract names and stay in the position of a nested problem.
    expect(checkHostIpcArgs(entry, [{ departmentId: 'd1', page: '1' }])).toBe('argument 1.page must be a finite number');
    expect(checkHostIpcValue({ type: 'object', properties: {} }, { [identity]: 1 }, 'result'))
      .toBe(`result.${identity} is not part of the contract`);
  });

  it('validates the SSH Codex provider and its nested model projection', () => {
    const { result } = findHostIpcEntry('maker:remote-ssh:list-codex-models')!;
    const model = {
      id: 'fixture-model', name: 'Fixture', group: 'gpt', sortOrder: 0, contextWindow: 272_000,
      efforts: [], defaultEffort: null, status: 'active', defaultEnabled: true,
      supportsUltrafastMode: false, discoveredMetadata: { defaultEffort: 'minimal' },
    };
    const provider = {
      id: 'openai', name: 'Codex', source: 'builtin', connected: true, agents: ['codex'],
      auth: { method: 'oauth', native: 'codex' },
      routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'oauth-passthrough' } },
      models: { codex: [model] },
    };
    expect(checkHostIpcValue(result, [provider])).toBeNull();
    expect(checkHostIpcValue(result, [{ id: 'openai' }])).toBe('value[0].name must be a string');
    expect(checkHostIpcValue(result, [{ ...provider, models: { codex: [{}] } }]))
      .toBe('value[0].models.codex[0].id must be a string');
    expect(checkHostIpcValue(result, [{ ...provider, models: { codex: [{ ...model, effort: 'low' }] } }]))
      .toBe('value[0].models.codex[0].effort is not part of the contract');
    expect(checkHostIpcValue(result, [{ ...provider, models: { codex: [{ ...model, defaultEffort: 'minimal' }] } }]))
      .toBe('value[0].models.codex[0].defaultEffort is not an allowed value');
  });

  it('checks the plugin author result fields without requiring optional server fields', () => {
    const member = { membershipId: 'm1', displayName: null, email: null };
    const colleague = { ...member, active: true };
    const maintainer = { ...member, id: 'a1', authorizationRole: 'maintainer' };
    const plugin = { id: 'p1', ghostId: 'fixture.ghost', myRole: 'creator', status: 'active', name: 'Fixture' };
    const detail = { ...plugin, visibilityAudience: { type: 'all' }, lastRejection: null };
    const results = {
      'add-maintainer': maintainer,
      'department-members': { members: [colleague], total: 1 },
      departments: [{ id: 'd1', name: 'Design', parentId: null, sortOrder: 0 }],
      'list-plugins': { plugins: [plugin], nextCursor: null },
      'lookup-colleagues': [colleague],
      maintainers: [maintainer],
      plugin: detail,
      releases: { releases: [{ id: 'r1', version: '1.0.0' }], nextCursor: null },
      'search-colleagues': [colleague],
      'update-plugin': detail,
    };
    for (const [channel, payload] of Object.entries(results)) {
      const { result } = findHostIpcEntry(`plugin-author:${channel}`)!;
      expect(checkHostIpcValue(result, payload)).toBeNull();
      const drifted = Array.isArray(payload) ? [{ ...payload[0], unknownField: true }] : { ...payload, unknownField: true };
      expect(checkHostIpcValue(result, drifted)).toContain('unknownField is not part of the contract');
    }
  });

  it('requires the author usage fields and keeps hidden counts distinct from exact counts', () => {
    const { result } = findHostIpcEntry('plugin-market:author-usage')!;
    const exact = { state: 'exact', value: '10' };
    const hidden = { state: 'below_minimum' };
    const kinds = ['tool', 'execution', 'main-view', 'panel', 'task-view', 'card-action', 'control-point', 'engine-turn'];
    const dailyAverage = {
      total: { state: 'suppressed' },
      byKind: Object.fromEntries(kinds.map(kind => [kind, { state: 'unavailable' }])),
    };
    const day = { date: '2026-01-01', total: hidden, byKind: Object.fromEntries(kinds.map(kind => [kind, exact])) };
    const usage = { schemaVersion: 1, timeZone: 'UTC', asOf: '2026-01-02T00:00:00.000Z', days: [day], dailyAverage };

    expect(checkHostIpcValue(result, null)).toBeNull();
    expect(checkHostIpcValue(result, usage)).toBeNull();
    expect(checkHostIpcValue(result, { ...usage, days: undefined })).toBe('value.days must be an array');
    expect(checkHostIpcValue(result, { ...usage, days: [{ ...day, byKind: {} }] })).toMatch(/value\.days\[0\]\.byKind\.tool/);
    expect(checkHostIpcValue(result, { ...usage, days: [{ ...day, total: { ...hidden, value: '2' } }] }))
      .toMatch(/value\.days\[0\]\.total/);
    expect(checkHostIpcValue(result, { ...usage, dailyAverage: { ...dailyAverage, total: hidden } }))
      .toMatch(/value\.dailyAverage\.total/);
  });

  it('accepts absent optional fields and refuses values outside a closed set', () => {
    const entry = findHostIpcEntry('maker:session-background-tasks:list')!;
    // Same acceptance as the embedded `typeof` check: any string, including empty.
    expect(checkHostIpcArgs(entry, [''])).toBeNull();
    expect(checkHostIpcArgs(entry, [undefined])).toMatch(/argument 1/);
    expect(checkHostIpcValue(entry.result, { tasks: [], pendingContinuations: 0 })).toBeNull();
    expect(checkHostIpcValue(entry.result, { tasks: [{ taskId: 't1' }], pendingContinuations: 1 })).toBeNull();
    expect(checkHostIpcValue(entry.result, {
      tasks: [{ taskId: 't1', taskType: 'local_bash', backgroundCommandKind: 'service', toolUseId: 'u1', title: 'dev',
        provider: 'pi', outputFile: '/tmp/out' }],
      pendingContinuations: 0,
    })).toBeNull();
    expect(checkHostIpcValue(entry.result, { tasks: [{ taskId: 't1', provider: 'codex' }], pendingContinuations: 0 }))
      .toBe('value.tasks[0].provider is not an allowed value');
    expect(checkHostIpcValue(entry.result, { tasks: [] })).toBe('value.pendingContinuations must be a finite number');
    expect(checkHostIpcValue(entry.result, { tasks: [], pendingContinuations: 0.5 }))
      .toBe('value.pendingContinuations must be an integer');
  });

  it('validates void results, nullable values, and write entries without perturbing existing fingerprints', () => {
    const writeEntry: HostIpcEntry = {
      channel: 'test:write:v1',
      contractVersion: 1,
      audience: ['local'],
      access: 'write',
      sender: 'trusted-app-renderer',
      params: [{ type: 'string', nonBlank: true, nullable: true }],
      result: { type: 'void' },
    };
    expect(checkHostIpcArgs(writeEntry, [null])).toBeNull();
    expect(checkHostIpcArgs(writeEntry, ['ok'])).toBeNull();
    expect(checkHostIpcArgs(writeEntry, ['   '])).toBe('argument 1 must not be blank');
    expect(checkHostIpcArgs(writeEntry, [42])).toBe('argument 1 must be a string');
    expect(checkHostIpcValue(writeEntry.result, undefined)).toBeNull();
    expect(checkHostIpcValue(writeEntry.result, null)).toBe('value must be undefined');
    expect(checkHostIpcValue(writeEntry.result, {})).toBe('value must be undefined');
    // Nullable changes the contract shape, so it must change the fingerprint.
    const nonNullable: HostIpcEntry = { ...writeEntry, params: [{ type: 'string', nonBlank: true }] };
    expect(hostIpcFingerprint(nonNullable)).not.toBe(hostIpcFingerprint(writeEntry));

    // Optional + nullable object property accepts absent, undefined, null, or valid string.
    const optionalNullableObj = {
      type: 'object' as const,
      properties: { note: { type: 'string' as const, optional: true, nullable: true } },
    };
    expect(checkHostIpcValue(optionalNullableObj, {})).toBeNull();
    expect(checkHostIpcValue(optionalNullableObj, { note: undefined })).toBeNull();
    expect(checkHostIpcValue(optionalNullableObj, { note: null })).toBeNull();
    expect(checkHostIpcValue(optionalNullableObj, { note: 'ok' })).toBeNull();
    expect(checkHostIpcValue(optionalNullableObj, { note: 1 })).toBe('value.note must be a string');

    // Nullable array items allow null elements while rejecting undefined or wrong types.
    const nullableItems = { type: 'array' as const, items: { type: 'string' as const, nullable: true } };
    expect(checkHostIpcValue(nullableItems, ['a', null])).toBeNull();
    expect(checkHostIpcValue(nullableItems, [undefined])).toBe('value[0] must be a string');
    expect(checkHostIpcValue(nullableItems, [1])).toBe('value[0] must be a string');
  });

  it('supports optional trailing positional arguments and forbids required params after optional ones', () => {
    for (const entry of HOST_IPC_ENTRIES) {
      let sawOptional = false;
      for (const param of entry.params) {
        if (param.optional) sawOptional = true;
        else expect(sawOptional, `${entry.channel}: required param after optional param`).toBe(false);
      }
    }
    const bounds = findHostIpcEntry('maker:get-context-window-bounds')!;
    expect(checkHostIpcArgs(bounds, ['sess-1'])).toBeNull();
    expect(checkHostIpcArgs(bounds, ['sess-1', undefined])).toBeNull();
    expect(checkHostIpcArgs(bounds, ['sess-1', null])).toBeNull();
    expect(checkHostIpcArgs(bounds, ['sess-1', { agent: 'codex', model: 'gpt-5', providerId: null }])).toBeNull();
    expect(checkHostIpcArgs(bounds, [])).toMatch(/expected 1\.\.2 argument/);
    expect(checkHostIpcArgs(bounds, ['sess-1', null, 'extra'])).toMatch(/expected 1\.\.2 argument/);
    expect(checkHostIpcArgs(bounds, ['sess-1', 42])).toBe('argument 2 must be an object');
  });

  it('validates record (keyless errors), oneOf unions, and boolean literals', () => {
    const mapSchema = {
      type: 'record' as const,
      values: { type: 'boolean' as const },
      maxEntries: 2,
      maxKeyLength: 16,
    };
    expect(checkHostIpcValue(mapSchema, { 'a:b:c': true, 'd:e:f': false })).toBeNull();
    expect(checkHostIpcValue(mapSchema, [])).toBe('value must be an object');
    expect(checkHostIpcValue(mapSchema, { a: true, b: true, c: true })).toBe('value has too many entries');
    // Key names are user data and must never appear in error strings.
    const badValueErr = checkHostIpcValue(mapSchema, { 'secret-key': 'nope' });
    expect(badValueErr).toBe('value[*] must be a boolean');
    expect(badValueErr).not.toContain('secret-key');
    const badKeyErr = checkHostIpcValue(mapSchema, { 'secret-key-longer-than-16': true });
    expect(badKeyErr).toBe('value[*] key is too long');
    expect(badKeyErr).not.toContain('secret-key');

    const unionSchema = {
      type: 'oneOf' as const,
      nullable: true,
      variants: [
        { type: 'boolean' as const, literal: true },
        { type: 'string' as const, enum: ['ultrafast'] },
      ],
    };
    expect(checkHostIpcValue(unionSchema, null)).toBeNull();
    expect(checkHostIpcValue(unionSchema, true)).toBeNull();
    expect(checkHostIpcValue(unionSchema, 'ultrafast')).toBeNull();
    expect(checkHostIpcValue(unionSchema, false)).toBe('value did not match any allowed shape');
    expect(checkHostIpcValue(unionSchema, 'other')).toBe('value did not match any allowed shape');

    const opaque = { type: 'json' as const };
    expect(checkHostIpcValue(opaque, { nested: { any: ['json', 1, null, true] } })).toBeNull();
    expect(checkHostIpcValue(opaque, null)).toBeNull();
    // A shared, non-cyclic reference is JSON; only ancestors count as a cycle.
    const shared = { value: 1 };
    expect(checkHostIpcValue(opaque, { first: shared, second: shared })).toBeNull();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const invalid of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, Symbol('s'), 10n,
      new Date(), new Map(), cyclic]) {
      expect(checkHostIpcValue(opaque, invalid)).toBe('value must be JSON data');
    }
    // Depth is bounded so an adversarial nesting cannot exhaust the stack.
    const nest = (levels: number) => {
      let value: unknown = 'leaf';
      for (let i = 0; i < levels; i += 1) value = { value };
      return value;
    };
    expect(checkHostIpcValue(opaque, nest(120))).toBeNull();
    expect(checkHostIpcValue(opaque, nest(130))).toBe('value must be JSON data');

    const syncEntry = findHostIpcEntry('maker:model-visibility:sync')!;
    expect(checkHostIpcArgs(syncEntry, ['owner-1', 1, { 'codex:openai:gpt-5': true }])).toBeNull();
    expect(checkHostIpcArgs(syncEntry, ['owner-1', 1, { 'codex:openai:gpt-5': true }, { fallback: false, followCatalogKeys: [] }])).toBeNull();
    expect(checkHostIpcArgs(syncEntry, ['owner-1', 1, { 'codex:openai:gpt-5': 'bad' }])).toBe('argument 3[*] must be a boolean');
  });
});
