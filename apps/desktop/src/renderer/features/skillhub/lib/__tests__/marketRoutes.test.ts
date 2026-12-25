import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { i18n } from '@/i18n';
import { marketActionErrorKey, marketActionErrorMessage } from '../marketErrors';

const here = dirname(fileURLToPath(import.meta.url));
const skillhubDir = resolve(here, '../..');
const routerSource = readFileSync(resolve(skillhubDir, '../../router.tsx'), 'utf8');
const localDetailSource = readFileSync(resolve(skillhubDir, 'SkillhubDetailView.tsx'), 'utf8');

describe('market route scope', () => {
  it('uses one detail route and redirects old detail URLs', () => {
    expect(routerSource).toContain('Component: SkillhubDetailRoute');
    expect(routerSource).toContain('<LegacySkillDetailRedirect market />');
    expect(routerSource).toContain('<LegacySkillDetailRedirect />');
    expect(routerSource).not.toContain('SkillhubMarketManageView');
  });

  it('keeps cloud market management out of the local skill detail page', () => {
    expect(localDetailSource).not.toContain('市场管理');
    expect(localDetailSource).not.toContain('skillhub:update-published');
    expect(localDetailSource).not.toContain('updatePublished');
    expect(localDetailSource).not.toContain('deletePublished');
    expect(localDetailSource).not.toContain('marketManagePath');
  });

  it('reads rejected management feedback through the native-version hook', () => {
    const feedbackSource = readFileSync(resolve(skillhubDir, 'hooks/useRejectionFeedback.ts'), 'utf8');
    expect(localDetailSource).toContain('useRejectionFeedback({');
    expect(localDetailSource).toContain('void rejectionFeedback.open()');
    const scanRequest = feedbackSource.match(/getScanStatus\(\{([\s\S]*?)\}\)/)?.[1];
    expect(scanRequest).toContain('slug: scope.name');
    expect(scanRequest).toContain('version: scope.version');
    expect(scanRequest).not.toContain('catalogScope');
  });

  it('keeps Clone wording for acquisition actions', () => {
    const marketCardSource = readFileSync(resolve(skillhubDir, 'components/MarketCard.tsx'), 'utf8');
    expect(marketCardSource).toContain('Clone');
    expect(marketCardSource).not.toContain('安装到本机');
  });

  it('keeps team transfer disabled while the product plan is being revised', () => {
    const acceptanceSource = readFileSync(resolve(here, 'marketManagementAcceptanceCases.md'), 'utf8');

    expect(acceptanceSource).not.toContain('移到团队库');
    expect(acceptanceSource).not.toContain('转到团队库');
  });

  it('opens the shared detail route with read-only market content', () => {
    const listSource = readFileSync(resolve(skillhubDir, 'SkillhubMarketListView.tsx'), 'utf8');
    const previewSource = readFileSync(resolve(skillhubDir, 'SkillhubMarketDetailView.tsx'), 'utf8');

    expect(listSource).toContain('navigate(buildMarketSkillRoute(skill, returnTo))');
    expect(previewSource).toContain('<SkillDetailPage>');
    expect(localDetailSource).toContain('<SkillDetailPage>');
    expect(previewSource).toContain('getPublishedFiles');
    expect(previewSource).toContain('readPublishedFile');
    expect(previewSource).toContain('allowPrivilegedLinks={false}');
    expect(previewSource).toContain('ManageMenu');
    expect(listSource).toContain('onManageAction={management.handleManageAction}');
    expect(previewSource).not.toContain('previewMarket');
  });

  it('gates cloud management to the My Published entry point', () => {
    const listSource = readFileSync(resolve(skillhubDir, 'SkillhubMarketListView.tsx'), 'utf8');
    const viewModelSource = readFileSync(resolve(skillhubDir, 'lib/marketDetailViewModel.ts'), 'utf8');

    expect(listSource).toContain('marketCardPrimaryAction');
    expect(viewModelSource).toContain("input.listVisibility === 'mine'");
  });

  it('shows the full visible catalog by default without an Available filter', () => {
    const listSource = readFileSync(resolve(skillhubDir, 'SkillhubMarketListView.tsx'), 'utf8');
    const hookSource = readFileSync(resolve(skillhubDir, 'hooks/useMarketList.ts'), 'utf8');

    expect(listSource).not.toContain('skillhub.market.chipAvailable');
    expect(listSource).not.toContain("setVisibility('available')");
    expect(hookSource).toContain("initialVisibility: Visibility = 'all'");
  });

  it('uses a compact More entry for the full market and aligns import with plugin actions', () => {
    const homeSource = readFileSync(resolve(skillhubDir, 'SkillhubHomeView.tsx'), 'utf8');

    expect(homeSource).not.toContain('skillhub.home.browseTitle');
    expect(homeSource).not.toContain('skillhub.home.browseDesc');
    expect(homeSource).not.toContain("title={t('skillhub.home.catalog')}");
    expect(homeSource).toContain("t('skillhub.home.catalogMore')");
    expect(homeSource).toContain('headerActions={(');
    expect(homeSource).toContain('<CatalogTargetControls computer={deviceControl} />');
    expect(homeSource).toContain('plugin-management-action-trigger');
    expect(homeSource).toContain('<HomeMarketCard');
    const homeCardSource = readFileSync(resolve(skillhubDir, 'components/HomeMarketCard.tsx'), 'utf8');
    expect(homeCardSource).toContain('<SkillIcon url={s.icon} />');
    expect(homeSource).not.toContain('<SkillSectionHeading');
    expect(homeSource).not.toContain("label={t('skillhub.home.globalScope')}");
  });

  it('paginates both home cloud catalogs in batches of 24', () => {
    const homeSource = readFileSync(resolve(skillhubDir, 'SkillhubHomeView.tsx'), 'utf8');
    const hookSource = readFileSync(resolve(skillhubDir, 'hooks/useMarketList.ts'), 'utf8');

    expect(hookSource).toContain('export const MARKET_PAGE_SIZE = 24');
    expect(homeSource).toContain('length: MARKET_PAGE_SIZE');
    expect(homeSource).not.toContain('.slice(0, HOME_CATALOG');
    expect(homeSource).toContain('marketHasMore');
    expect(homeSource).toContain('loadMoreMarket()');
    expect(homeSource).toContain("t('skillhub.home.loadMore')");
  });
});

describe('market management copy and errors', () => {
  it('documents ownership, listing, and delete impact in second-confirm copy', () => {
    const zhLocale = readFileSync(
      resolve(skillhubDir, '../../i18n/locales/zh-CN/common.json'),
      'utf8',
    );

    expect(zhLocale).toContain('下架后变为私有');
    expect(zhLocale).toContain('已安装的用户不受影响');
    expect(zhLocale).toContain('也不会删除你本机的 Skill 文件');
  });

  it('keeps ownership fixed by membership in the manage-visibility dialog', () => {
    const editorSource = readFileSync(resolve(skillhubDir, 'components/VisibilityEditorDialog.tsx'), 'utf8');

    expect(editorSource).toContain('skillhub.visibilityEditor.tierLabel');
    expect(editorSource).not.toContain('PublisherPicker');
    expect(editorSource).not.toContain('fields.teamSlug');
    expect(editorSource).toContain('identityPolicy.ownerType');
    expect(editorSource).toContain('previousCatalogScope,');
  });

  it('does not expose an extra published status pill in the market preview panel', () => {
    const previewSource = readFileSync(resolve(skillhubDir, 'SkillhubMarketDetailView.tsx'), 'utf8');

    expect(previewSource).not.toContain('已发布');
  });

  it('exposes shared visibility with visibleSlugs through desktop IPC', () => {
    const preloadSource = readFileSync(resolve(skillhubDir, '../../../preload/preload.ts'), 'utf8');
    const viteEnvSource = readFileSync(resolve(skillhubDir, '../../vite-env.d.ts'), 'utf8');

    expect(preloadSource).toContain("visibility: 'private' | 'shared' | 'public';");
    expect(preloadSource).toContain('getPublishedVisibility');
    expect(preloadSource).toContain('teamSlug?: string');
    expect(viteEnvSource).toContain("visibility: 'private' | 'shared' | 'public';");
    expect(viteEnvSource).toContain('getPublishedVisibility');
    expect(viteEnvSource).toContain('teamSlug?: string');
  });

  it('lets the market manage dropdown close before opening dialogs', () => {
    const cardSource = readFileSync(resolve(skillhubDir, 'components/MarketCard.tsx'), 'utf8');

    expect(cardSource).not.toContain('event.preventDefault();');
  });

  it('keeps shared detail controls out of the window drag region', () => {
    const listSource = readFileSync(resolve(skillhubDir, 'SkillhubMarketListView.tsx'), 'utf8');
    const layoutSource = readFileSync(resolve(skillhubDir, 'components/SkillDetailLayout.tsx'), 'utf8');

    expect(layoutSource).toContain('style={WINDOW_NO_DRAG_STYLE}');
    expect(layoutSource).toContain('style={WINDOW_DRAG_STYLE}');
    expect(listSource).toContain('...WINDOW_DRAG_STYLE');
  });

  it('updates the Hub copy, locale, and Platform tag slugs from the market info editor', () => {
    const editorSource = readFileSync(resolve(skillhubDir, 'components/MarketInfoEditDialog.tsx'), 'utf8');
    const fieldsStart = editorSource.indexOf('fields: {');
    const fieldsEnd = editorSource.indexOf('},', fieldsStart);
    const fieldsSource = editorSource.slice(fieldsStart, fieldsEnd);

    expect(fieldsSource).toContain('summary: description');
    expect(fieldsSource).toMatch(/\n\s+description,/);
    expect(fieldsSource).toContain('contentLocale:');
    expect(fieldsSource).toContain('tags: categorySlugs');
    expect(fieldsSource).not.toContain('authorTagSlugs:');
  });

  it('keeps the confirm provider in the main App tree so AuthProvider has a stable context during HMR', () => {
    const indexSource = readFileSync(resolve(skillhubDir, '../../main-entry.tsx'), 'utf8');
    const appSource = readFileSync(resolve(skillhubDir, '../../App.tsx'), 'utf8');

    expect(indexSource).toContain('<App />');
    expect(appSource).toContain('ConfirmDialogProvider');
    expect(appSource.indexOf('<ConfirmDialogProvider>')).toBeLessThan(appSource.indexOf('<AuthProvider>'));
  });

  it.each(['SKILL_NOT_FOUND', 'NOT_FOUND'])('recognizes a missing Skill by code %s', (code) => {
    expect(marketActionErrorKey('资源不存在', code)).toBe('skillhub.marketErrors.notFound');
  });

  it('hides raw missing Hub management endpoint errors from users', () => {
    expect(marketActionErrorKey(
      'skill hub PATCH /api/s2s/v1/skills/lark-calendar returned 404',
      'HUB_404',
    )).toBe('skillhub.marketErrors.managementApiUnavailable');
    expect(marketActionErrorMessage(
      'skill hub PATCH /api/s2s/v1/skills/lark-calendar returned 404',
      'HUB_404',
      i18n.t,
    )).toBe('Hub management API is not ready. Try again later.');
  });

  it('explains client-mode refusals in localized copy', () => {
    expect(marketActionErrorKey(
      'Client mode does not support deleting published Skills yet',
      'UNSUPPORTED_CAPABILITY',
    )).toBe('skillhub.marketErrors.unsupportedCapability');
    expect(marketActionErrorMessage(
      'Client mode does not support deleting published Skills yet',
      'UNSUPPORTED_CAPABILITY',
      i18n.t,
    )).toBe('This action is not available while connected to this computer.');
  });

  it('explains an unconfirmed Host result in localized copy', () => {
    expect(marketActionErrorKey(
      'The deletion result is unknown; refresh the market before retrying',
      'REMOTE_RESULT_UNKNOWN',
    )).toBe('skillhub.marketErrors.resultUnknown');
    expect(marketActionErrorKey(
      'The Host took the request; its answer never arrived',
      'RESULT_UNKNOWN',
    )).toBe('skillhub.marketErrors.resultUnknown');
    expect(marketActionErrorMessage(
      'The deletion result is unknown; refresh the market before retrying',
      'REMOTE_RESULT_UNKNOWN',
      i18n.t,
    )).toBe('The result is unconfirmed. Refresh to check again before retrying.');
  });

  it('does not hide real authorization failures behind missing endpoint copy', () => {
    expect(marketActionErrorKey(
      'skill hub POST /api/s2s/v1/skills/lark-calendar/set-visibility returned 403: forbidden',
      'HUB_403',
    )).toBe('skillhub.marketErrors.forbidden');
    expect(marketActionErrorMessage(
      'skill hub POST /api/s2s/v1/skills/lark-calendar/set-visibility returned 403: forbidden',
      'HUB_403',
      i18n.t,
    )).toBe('No permission to operate on this Skill');
  });
});
