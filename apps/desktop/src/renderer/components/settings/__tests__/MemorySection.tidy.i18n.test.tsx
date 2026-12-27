// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { MemorySection } from '../MemorySection';

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => false }),
}));

type Catalog = { settings: { memory: { tidy: { runNow: string; description: string } } } };
const catalogs = import.meta.glob<Catalog>('../../../i18n/locales/*/common.json', { eager: true, import: 'default' });

it.each([
  ['zh-CN', /云端.*供应商.*即使.*也可能消耗配额/, /涉及 2 位伙伴/],
  ['zh-TW', /雲端.*供應商.*即使.*也可能消耗配額/, /涉及 2 位夥伴/],
  ['zh-Hans-x-lzh', /云端.*虽无所改.*耗限额/, /所涉 2 伴/],
  ['zh-Hant-x-lzh', /雲端.*雖無所改.*耗限額/, /所涉 2 伴/],
  ['en', /cloud.*may use quota even if/i, /^Tidying finished \(2 in scope\)$/],
  ['de', /Cloud.*ohne Änderungen.*Kontingent/, /2 einbezogen/],
  ['es', /nube.*sin cambios.*cuota/, /2 incluidos/],
  ['fr', /cloud.*sans modification.*quota/, /2 pris en compte/],
  ['id', /cloud.*tidak ada perubahan.*kuota/, /mencakup 2 rekan/],
  ['ja', /クラウド.*プロバイダー.*変更がなくても.*クォータ/, /対象の仲間 2 人/],
  ['ko', /클라우드.*제공자.*변경 사항이 없어도.*할당량/, /대상 동반자 2명/],
  ['pt-BR', /nuvem.*sem alterações.*cota/, /2 incluídos/],
  ['pt-PT', /nuvem.*sem alterações.*quota/, /2 incluídos/],
] as const)('shows possible model usage before tidying and reports scope instead of edits in %s', async (lng, usage, scope) => {
  vi.clearAllMocks();
  const catalog = catalogs[`../../../i18n/locales/${lng}/common.json`]!;
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({ lng, resources: { [lng]: { translation: catalog } } });
  setDataOwnerGeneration('memory-tidy-test', 1);
  const memoryTidyRun = vi.fn(async () => ({
    outcome: 'updated', summary: 'Merged duplicate preferences for Alpha only.', touchedBots: ['Alpha', 'Beta'],
  }));
  Object.assign(window, { electronAPI: { maker: {
    memoryGet: async () => ({ enabled: true }),
    memoryGetSettings: async () => ({ maker: true, claudeCode: true, codex: true }),
    memoryGetSettingsState: async () => ({ isCustomized: false }),
    memoryTidyRun,
  } } });
  render(<I18nextProvider i18n={i18n}><MemorySection openEntries={vi.fn()} /></I18nextProvider>);
  const tidy = catalog.settings.memory.tidy;
  const run = await screen.findByRole('button', { name: tidy.runNow });
  expect(memoryTidyRun).not.toHaveBeenCalled();
  expect.soft(screen.getByText(tidy.description).textContent).toMatch(usage);
  fireEvent.click(run);
  await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
  expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(scope));
});
