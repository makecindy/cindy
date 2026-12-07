/**
 * 供应商同步存在本机的那份文件:服务器上的值的缓存,加上还没发出去的修改(内容由
 * providerSyncCore.ts 决定,这里只管安全地读写)。每个账号、每个聊天服务各一份,放在账号自己的
 * 目录下。Desktop 与 Node Host 可能共用同一个目录,所以写入走跨进程锁,基于盘上最新内容改写。
 *
 * 缓存丢了可以从服务器再读,排着的修改只有这一份。所以文件在但读不了时(没权限、读出错、过大、
 * 内容不是 JSON 对象),既不删也不往上写:`load` 和 `update` 都抛错,直到它能读为止。
 *
 * 不依赖 Electron。
 */
import { createHash } from 'node:crypto';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import type { ProviderSyncStorage } from './providerSyncCore.js';

/** 正常远到不了(几十条记录、每条最多 64 KB);只是不让进程去读写一个大得离谱的文件。 */
const MAX_FILE_BYTES = 8 * 1024 * 1024;

interface StoredFile {
  v: number;
  rows: Record<string, unknown>;
  queue: unknown[];
}

const DEFAULTS: StoredFile = { v: 1, rows: {}, queue: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只保证形状;每一条内容由同步核心逐条校验。 */
function normalize(raw: unknown): StoredFile {
  const source = isRecord(raw) ? raw : {};
  return {
    v: typeof source.v === 'number' ? source.v : 1,
    rows: isRecord(source.rows) ? source.rows : {},
    queue: Array.isArray(source.queue) ? source.queue : [],
  };
}

/**
 * 某个聊天服务对应的文件名:不同服务(比如不同区域)的内容互不相干,各存各的。地址末尾的斜杠不算
 * 差别,这样桌面端和 Node Host 对同一个服务算出同一个名字。
 */
export function providerSyncFileName(chatEndpoint: string | null | undefined): string {
  const endpoint = chatEndpoint?.replace(/\/+$/, '');
  if (!endpoint) return 'none.json';
  return `${createHash('sha256').update(endpoint).digest('hex').slice(0, 16)}.json`;
}

export function createProviderSyncFileStorage(ports: {
  /** 与同步核心的 `account()` 是同一个值:当前账号 + 它连的服务,没登录为 null。 */
  account(): string | null;
  /** 当前账号、当前服务对应的文件路径。 */
  filePath(): string;
  /** 这个进程暂时不许写盘时抛错(Node Host 把资料让给桌面端期间)。 */
  assertWritable?: () => void;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}): ProviderSyncStorage {
  const file = createOverrideSettingsFile<StoredFile>({
    filePath: ports.filePath,
    defaults: DEFAULTS,
    normalize,
    log: ports.log,
    label: 'provider-sync',
    // 等锁期间换了账号:这次写入作废。
    scopeKey: () => ports.account() ?? '',
    maxBytes: MAX_FILE_BYTES,
    // 读不了的文件原样留着,也不往上写:里面可能有已经答应「排上了队」的修改。
    preserveUnreadableFile: true,
    // 里面有电脑和供应商的名字,不进日志。
    logLoadedValue: false,
    logReadErrorDetails: false,
    ...(ports.assertWritable ? { assertWritable: ports.assertWritable } : {}),
  });

  function assertAccount(account: string): void {
    if (ports.account() !== account) throw new Error('provider sync account changed');
  }

  return {
    async load(account) {
      assertAccount(account);
      // 现读一遍:只有文件不存在才算没有,读不了就抛错。
      return file.readStrict();
    },
    async update(account, change) {
      assertAccount(account);
      await file.updateAtomic((current) => {
        assertAccount(account);
        return normalize(change(current.value));
      });
    },
  };
}
