import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const LOCALES_DIR = resolve(__dirname, '../../../i18n/locales');

const HOT_MOUNT_KEYS = [
  'settings.builtinTools.toggleHint',
  'settings.builtinTools.toast.enabled',
  'settings.builtinTools.toast.disabled',
  'settings.computerUse.browser.toggleHint',
  'settings.computerUse.browser.userDefaultToggleHint',
  'settings.computerUse.android.toggleHint',
  'settings.computerUse.directControl.toggleHint',
  'settings.mcp.dialog.desc',
  'settings.mcp.deleteConfirm.message',
] as const;

const STALE_PATTERNS: readonly RegExp[] = [
  /不受影响|不受影響|unaffected|not affected|does not affect|bleiben unverändert|davon nicht betroffen|no se verán afectadas|no afecta|pas affectées|n'affecte pas|tidak terpengaruh|影響しません|影響を及ぼしません|영향을 주지|não serão afetadas|não são afetadas|não afeta/i,
  /下次\s*Agent\s*会话生效|下次\s*Agent\s*會話生效|takes effect on next session|gilt ab der nächsten Sitzung|próxima sesión|prochaine session|sesi Agent berikutnya|次回セッションから反映|다음 세션부터 적용|próxima sessão/i,
  /新建或重启的\s*Agent\s*会话|新建或重新啟動的\s*Agent\s*會話|新建或重啟的\s*Agent\s*會話|新开或重启之?\s*Agent\s*会话|新開或重啟之?\s*Agent\s*會話|New or restarted agent sessions|Neue oder neu gestartete Agent-Sitzungen|sesiones de Agent nuevas o reiniciadas|sessions Agent nouvelles ou redémarrées|sesi Agent baru atau yang dimulai ulang|Sessões de Agent novas ou reiniciadas|sessões do Agent novas ou reiniciadas/i,
  /在下次启动或重启时|在下次啟動或重新啟動時|俟再启之时|俟再啟之時|next time they start or restart|nächsten Start oder Neustart|próxima vez que se inician o reinician|prochain démarrage ou redémarrage|mulai atau dimulai ulang berikutnya|次回の起動または再起動時|다음에 시작하거나 다시 시작할 때|próxima vez que iniciarem ou reiniciarem/i,
  /在该项目的\s*Agent\s*会话启动或重启时生效|在該專案的\s*Agent\s*會話啟動或重新啟動時生效|于本案\s*Agent\s*会话开启或重启时生效|於本案\s*Agent\s*會話開啟或重啟時生效|when its agent sessions start or restart|ab dem Start oder Neustart seiner Agent-Sitzungen|al iniciar o reiniciar sus sesiones de Agent|au démarrage ou au redémarrage de ses sessions Agent|Hanya berlaku untuk sesi Agent baru|開始または再起動したときに反映|시작하거나 다시 시작할 때 브라우저 설정이 적용|ao iniciar ou reiniciar suas sessões de Agent|ao iniciar ou reiniciar as suas sessões do Agent/i,
  /^New sessions will no longer load this MCP\.$/i,
  /new Agent sessions only|nur für neue Agent-Sitzungen|nuevas sesiones Agent únicamente|uniquement aux nouvelles sessions Agent|hanya untuk sesi Agent baru|新しく開始する Agent セッションでのみ|새로 시작하는 Agent 세션에만|apenas para novas sessões de Agent|apenas a novas sessões de Agent|仅对新建的 Agent 会话生效|僅對新建的 Agent 會話生效|仅于新开之 Agent 会话生效|僅於新開之 Agent 會話生效/i,
  /started afterward|danach gestartete Agent-Sitzungen|se inicien después|démarrées ensuite|dibuat setelahnya|以降に開始した Agent セッション|이후 시작하는 Agent 세션|iniciadas depois|iniciadas posteriormente|只对之后新建|只對之後新建|仅于此后新开|僅於此後新開/i,
];

const UNCONDITIONAL_NO_RESTART_PATTERNS: readonly RegExp[] = [
  /no restart needed|ohne Neustart|sin necesidad de reiniciar|sin reiniciar|sans redémarrage|tanpa perlu dimulai ulang|再起動は不要|다시 시작할 필요가 없|다시 시작 없이|sem precisar reiniciar|sem necessidade de reiniciar|sem reiniciar|无需重启|無需重新啟動|毋须重启|毋須重啟/i,
];

const SUPPORTED_ENGINE_QUALIFIER =
  /supported|unterstützte|compatibles|yang didukung|対応|지원|compatíveis|支持|支援/i;

function readKey(tree: Record<string, unknown>, dottedKey: string): string {
  const value = dottedKey.split('.').reduce<unknown>(
    (acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined),
    tree,
  );
  if (typeof value !== 'string') {
    throw new Error(`Expected string at ${dottedKey}`);
  }
  return value;
}

describe('Settings Tools and MCP hot-mount copy (#19096)', () => {
  const locales = readdirSync(LOCALES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const bundles = new Map<string, Record<string, unknown>>(
    locales.map((locale) => [
      locale,
      JSON.parse(readFileSync(resolve(LOCALES_DIR, locale, 'common.json'), 'utf8')) as Record<
        string,
        unknown
      >,
    ]),
  );

  it('removes stale restart-only and running-session-unaffected claims across all 13 desktop locales', () => {
    expect(locales).toHaveLength(13);

    for (const locale of locales) {
      const bundle = bundles.get(locale)!;
      for (const key of HOT_MOUNT_KEYS) {
        const text = readKey(bundle, key);
        expect(text.trim().length, `${locale}:${key} must be non-empty`).toBeGreaterThan(0);
        for (const pattern of STALE_PATTERNS) {
          expect(text, `${locale}:${key} still matches stale pattern ${pattern}`).not.toMatch(
            pattern,
          );
        }
        for (const pattern of UNCONDITIONAL_NO_RESTART_PATTERNS) {
          expect(text, `${locale}:${key} must not promise unconditional no-restart sync`).not.toMatch(
            pattern,
          );
        }
        expect(text, `${locale}:${key} must qualify live sync for supported sessions/engines`).toMatch(
          SUPPORTED_ENGINE_QUALIFIER,
        );
      }

      expect(readKey(bundle, 'settings.builtinTools.toast.enabled')).toContain('{{name}}');
      expect(readKey(bundle, 'settings.builtinTools.toast.disabled')).toContain('{{name}}');
      expect(readKey(bundle, 'settings.mcp.dialog.desc')).toMatch(/http\s*\/\s*sse/i);
      const browserHint = readKey(bundle, 'settings.computerUse.browser.userDefaultToggleHint');
      expect(browserHint).toContain('Codex');
      expect(browserHint).toContain('Pi');
    }
  });

  it('keeps zh-CN and en hot-mount copy aligned with runtime sync behavior and style rules', () => {
    const zh = bundles.get('zh-CN')!;
    const zhTw = bundles.get('zh-TW')!;
    const en = bundles.get('en')!;

    for (const key of HOT_MOUNT_KEYS) {
      expect(readKey(zh, key)).not.toContain('轮次');
      expect(readKey(zhTw, key)).not.toContain('輪次');
      const enText = readKey(en, key);
      expect(enText).not.toMatch(/['"]/);
      expect(enText).not.toMatch(/\b(please|successfully)\b/i);
    }

    expect(readKey(zh, 'settings.builtinTools.toggleHint')).toContain('运行中');
    expect(readKey(zh, 'settings.builtinTools.toast.enabled')).toContain('运行中');
    expect(readKey(zh, 'settings.builtinTools.toast.disabled')).toContain('运行中');
    expect(readKey(zh, 'settings.computerUse.browser.toggleHint')).toContain('运行中');
    expect(readKey(zh, 'settings.computerUse.browser.userDefaultToggleHint')).toContain('自动同步');
    expect(readKey(zh, 'settings.mcp.dialog.desc')).toContain('运行中');
    expect(readKey(zh, 'settings.mcp.deleteConfirm.message')).toContain('运行中');

    expect(readKey(en, 'settings.builtinTools.toggleHint')).toMatch(/supported running sessions/i);
    expect(readKey(en, 'settings.builtinTools.toast.enabled')).toMatch(/new and supported running agent sessions/i);
    expect(readKey(en, 'settings.builtinTools.toast.disabled')).toMatch(/new and supported running agent sessions/i);
    expect(readKey(en, 'settings.computerUse.browser.toggleHint')).toMatch(/supported running sessions/i);
    expect(readKey(en, 'settings.computerUse.browser.userDefaultToggleHint')).toMatch(/supported agents.*automatically sync/i);
    expect(readKey(zh, 'settings.computerUse.android.toggleHint')).toContain('运行中');
    expect(readKey(zh, 'settings.computerUse.directControl.toggleHint')).toContain('运行中');
    expect(readKey(en, 'settings.computerUse.android.toggleHint')).toMatch(/supported running sessions/i);
    expect(readKey(en, 'settings.computerUse.directControl.toggleHint')).toMatch(/supported running sessions/i);
    expect(readKey(en, 'settings.mcp.dialog.desc')).toMatch(/supported running sessions/i);
    expect(readKey(en, 'settings.mcp.deleteConfirm.message')).toMatch(/supported running sessions/i);
  });

  it('keeps the classical Chinese Android and direct-control hints in their matching scripts', () => {
    const zhHansLzh = bundles.get('zh-Hans-x-lzh')!;
    const zhHantLzh = bundles.get('zh-Hant-x-lzh')!;
    const keys = [
      'settings.computerUse.android.toggleHint',
      'settings.computerUse.directControl.toggleHint',
    ] as const;
    const traditionalOnly = /[於機諸開會話設熱閒輪動]/;

    for (const key of keys) {
      const hansText = readKey(zhHansLzh, key);
      expect(hansText, `${key} must use Simplified Chinese characters`).not.toMatch(traditionalOnly);
      expect(hansText).toContain('新开 Agent 会话');
      expect(hansText).toContain('支持热同步之方行会话');
      expect(readKey(zhHantLzh, key)).toContain('新開 Agent 會話');
      expect(readKey(zhHantLzh, key)).toContain('支援熱同步之方行會話');
    }
  });
});
