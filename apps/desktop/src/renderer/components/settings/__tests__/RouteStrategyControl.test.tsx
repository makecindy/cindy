// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { i18n, SUPPORTED_LOCALES } from '@/i18n';
import type { RouteStrategy } from '../../../../shared/routeStrategy';
import { RouteStrategyControl } from '../RouteStrategyControl';

const automaticHint: Record<(typeof SUPPORTED_LOCALES)[number], string> = {
  'zh-CN': '优先使用剩余配额较多、离重置较近的订阅，也会考虑当前负载。部分分组也会选择配额未知的来源。',
  'zh-TW': '優先使用剩餘配額較多、離重設較近的訂閱，也會考慮目前負載。部分分組也會選擇配額未知的來源。',
  'zh-Hans-x-lzh': '先用限额余多而近重设之订阅，亦量当下负载。亦有分组兼择限额未明之源。',
  'zh-Hant-x-lzh': '先用限額餘多而近重設之訂閱，亦量當下負載。亦有分組兼擇限額未明之源。',
  en: 'Prefers subscriptions with more quota left and a reset coming up sooner, and also considers current load. Some groups may also pick sources whose quota is unknown.',
  de: 'Bevorzugt Abos mit mehr verbleibendem Kontingent und baldigem Zurücksetzen und berücksichtigt auch die aktuelle Auslastung. Manche Gruppen wählen auch Quellen mit unbekanntem Kontingent.',
  es: 'Da prioridad a las suscripciones con más cuota restante y un restablecimiento más próximo, y también tiene en cuenta la carga actual. Algunos grupos también pueden elegir fuentes con cuota desconocida.',
  fr: 'Privilégie les abonnements avec plus de quota restant et une réinitialisation plus proche, en tenant aussi compte de la charge actuelle. Certains groupes peuvent aussi choisir des sources dont le quota est inconnu.',
  id: 'Mengutamakan langganan dengan sisa kuota lebih banyak dan waktu reset lebih dekat, serta mempertimbangkan beban saat ini. Beberapa grup juga dapat memilih sumber yang kuotanya tidak diketahui.',
  ja: '残りクォータが多く、リセットが近いサブスクリプションを優先し、現在の負荷も考慮します。一部のグループでは、クォータが不明なソースも選ばれます。',
  ko: '남은 할당량이 많고 초기화가 가까운 구독을 우선 사용하며 현재 부하도 고려합니다. 일부 그룹에서는 할당량을 알 수 없는 소스도 선택합니다.',
  'pt-BR': 'Prioriza assinaturas com mais cota restante e redefinição mais próxima, considerando também a carga atual. Alguns grupos também podem escolher fontes com cota desconhecida.',
  'pt-PT': 'Dá prioridade às subscrições com mais quota restante e reposição mais próxima, tendo também em conta a carga atual. Alguns grupos também podem escolher fontes com quota desconhecida.',
};

const renderHint = async (locale: string, strategy: RouteStrategy, routedBy?: string) => {
  await i18n.changeLanguage(locale);
  render(<RouteStrategyControl strategy={strategy} onChange={vi.fn()} routedBy={routedBy} />);
};

describe('RouteStrategyControl hint', () => {
  beforeAll(async () => { await i18n.loadLanguages([...SUPPORTED_LOCALES]); });
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage('en');
  });

  it.each(SUPPORTED_LOCALES)('says automatic picks may include sources with unknown quota in %s', async locale => {
    await renderHint(locale, 'expiring');
    expect(screen.getByText(automaticHint[locale])).toBeTruthy();
  });

  it('keeps the automatic hint off other strategies and routed account groups', async () => {
    await renderHint('zh-CN', 'order');
    expect(screen.getByText('总先用排在最前面的；它用不了才换下一个，恢复后会换回来。')).toBeTruthy();
    expect(screen.queryByText(automaticHint['zh-CN'])).toBeNull();
    cleanup();
    await renderHint('zh-CN', 'expiring', 'OpenAI');
    expect(screen.queryByText(automaticHint['zh-CN'])).toBeNull();
  });
});
