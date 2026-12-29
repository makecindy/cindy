// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import de from '../../../i18n/locales/de/common.json';
import en from '../../../i18n/locales/en/common.json';
import es from '../../../i18n/locales/es/common.json';
import fr from '../../../i18n/locales/fr/common.json';
import id from '../../../i18n/locales/id/common.json';
import ja from '../../../i18n/locales/ja/common.json';
import ko from '../../../i18n/locales/ko/common.json';
import ptBR from '../../../i18n/locales/pt-BR/common.json';
import ptPT from '../../../i18n/locales/pt-PT/common.json';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import zhHansLzh from '../../../i18n/locales/zh-Hans-x-lzh/common.json';
import zhHantLzh from '../../../i18n/locales/zh-Hant-x-lzh/common.json';
import zhTW from '../../../i18n/locales/zh-TW/common.json';
import { computeContextBreakdown } from '../../../../main/maker-ipc/contextBreakdownCore';
import { ContextBreakdownSection } from '../ContextBreakdownSection';

const active = vi.hoisted(() => ({ panel: {} as Record<string, string> }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => active.panel[key.split('.').pop()!] ?? key }),
}));
vi.mock('@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent', () => ({
  requestChatTaskFocus: vi.fn(),
}));

const pagedResult = JSON.stringify({
  ok: true,
  rows: [['1'], ['2']],
  returnedRows: 2,
  totalRows: 3,
  truncated: true,
  nextStartRow: 3,
});

describe('ContextBreakdownSection partial tool result copy', () => {
  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it.each([
    ['de', de, 'Teilinhalt', 'Von einigen Tool-Ergebnissen liegt nur ein Teil vor. Die zugehörige Nutzung ist geschätzt.'],
    ['en', en, 'Partial', 'Some tool results are incomplete. The related usage is estimated.'],
    ['es', es, 'Parcial', 'Algunos resultados de herramientas están incompletos. El uso correspondiente es estimado.'],
    ['fr', fr, 'Partiel', 'Certains résultats d’outils sont incomplets. L’utilisation correspondante est estimée.'],
    ['id', id, 'Sebagian', 'Beberapa hasil alat tidak lengkap. Penggunaan terkait merupakan estimasi.'],
    ['ja', ja, '一部の内容', '一部のツール結果は不完全です。該当する使用量は推定値です。'],
    ['ko', ko, '일부 내용', '일부 도구 결과가 불완전합니다. 관련 사용량은 추정치입니다.'],
    ['pt-BR', ptBR, 'Parcial', 'Alguns resultados de ferramentas estão incompletos. O uso correspondente é estimado.'],
    ['pt-PT', ptPT, 'Parcial', 'Alguns resultados de ferramentas estão incompletos. O uso correspondente é estimado.'],
    ['zh-CN', zhCN, '部分内容', '部分工具结果不完整，相关用量为估算值。'],
    ['zh-Hans-x-lzh', zhHansLzh, '部分內容', '部分器械之果未全，相關用量為估算之數。'],
    ['zh-Hant-x-lzh', zhHantLzh, '部分內容', '部分器械之果未全，相關用量為估算之數。'],
    ['zh-TW', zhTW, '部分內容', '部分工具結果不完整，相關用量為估算值。'],
  ])('describes a paged tool result neutrally in %s', async (_name, locale, badge, note) => {
    active.panel = locale.ccAgent.contextRingPanel;
    const result = computeContextBreakdown({
      sessionId: 'session-paged',
      reportedContextTokens: 1_000,
      reportedContextWindow: 100_000,
      messages: [{ clientId: 'client-paged', role: 'tool_result', content: pagedResult }],
      now: 1,
    });
    window.electronAPI = {
      maker: { getContextBreakdown: vi.fn().mockResolvedValue(result) },
    } as unknown as typeof window.electronAPI;

    render(
      <ContextBreakdownSection
        sessionId="session-paged"
        contextTokens={1_000}
        contextWindow={100_000}
        inspectTrigger={1}
      />,
    );
    await act(async () => {});

    expect(screen.getByText(badge)).toBeDefined();
    expect(screen.getByText(note)).toBeDefined();
    expect(screen.getByText(active.panel.breakdownEstimated)).toBeDefined();
    expect(screen.getByText(active.panel.breakdownNote)).toBeDefined();
  });
});
