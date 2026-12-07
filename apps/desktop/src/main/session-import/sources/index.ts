/** 来源适配器注册表：顺序即界面「全部来源」菜单与空状态里的顺序。 */

import type { ImportSourceId, SourceAdapter } from '../types.js';
import { ampAdapter } from './amp.js';
import { antigravityAdapter } from './antigravity.js';
import { claudeAdapter } from './claude.js';
import { clineAdapter, kilocodeAdapter, roocodeAdapter } from './clineFamily.js';
import { codexAdapter } from './codex.js';
import { copilotAdapter } from './copilot.js';
import { cursorAdapter } from './cursor.js';
import { deepseekAdapter } from './deepseek.js';
import { factoryAdapter } from './factory.js';
import { geminiAdapter } from './gemini.js';
import { gooseAdapter } from './goose.js';
import { kimiAdapter } from './kimi.js';
import { opencodeAdapter } from './opencode.js';
import { orcaAdapter } from './orca.js';
import { paseoAdapter } from './paseo.js';
import { piAdapter } from './pi.js';
import { qwenAdapter } from './qwen.js';
import { t3Adapter } from './t3.js';
import { workbuddyAdapter } from './workbuddy.js';

export const SOURCE_ADAPTERS: SourceAdapter[] = [
  claudeAdapter,
  codexAdapter,
  piAdapter,
  antigravityAdapter,
  opencodeAdapter,
  geminiAdapter,
  cursorAdapter,
  copilotAdapter,
  clineAdapter,
  roocodeAdapter,
  kilocodeAdapter,
  gooseAdapter,
  ampAdapter,
  qwenAdapter,
  kimiAdapter,
  factoryAdapter,
  workbuddyAdapter,
  deepseekAdapter,
  t3Adapter,
  orcaAdapter,
  paseoAdapter,
];

export function adapterFor(id: ImportSourceId): SourceAdapter | undefined {
  return SOURCE_ADAPTERS.find((a) => a.id === id);
}
