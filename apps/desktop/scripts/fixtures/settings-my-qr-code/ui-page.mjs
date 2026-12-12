import assert from 'node:assert/strict';

export default {
  name: 'settings-my-qr-code',
  entry: './fixture.tsx',
  viewport: { width: 1000, height: 680 },
  real: 'UserProfileCard in Settings > General with the My QR code action, opening the real MobileDownloadDialog and its login QR',
  notCovered:
    'Signed-in user, logout and the auth server are synthetic; the QR login flow itself is covered by the mobile-download-qr-login page and useQrLoginHandoff.test.ts',
  stubs: {
    'src/renderer/contexts/AuthContext':
      'export const useAuth=()=>({mode:"cloud",isAuthenticated:true,dataOwnerId:"fixture-owner",dataOwnerGeneration:1,exitLocalMode:async()=>{},user:{id:"user-fixture-7a2c",name:"Lizi",avatar:null,email:"lizi@example.com",membershipKind:"personal",membershipRole:"owner",orgName:null,orgSlug:null,orgLogoUrl:null}}); export const useOptionalAuthDeviceId=()=>null; export const useOptionalAuthUser=()=>null; export const useOptionalDataOwnerGeneration=()=>1;',
    'src/renderer/hooks/useLogout': 'export const useLogout=()=>({handleLogout:async()=>{}});',
  },
  cases: {
    default: { about: 'Signed in: a round My QR code icon sits left of the account actions; hovering shows its name' },
    open: { about: 'Clicking My QR code opens the remote-control dialog with the scan-to-sign-in code' },
  },
  async check(page, ui) {
    const button = page.getByRole('button', { name: await ui.t('settings.userProfile.myQrCode'), exact: true });
    await button.waitFor();
    assert.equal(await button.getAttribute('id'), 'settings-search-target-general-my-qr-code');
    if (ui.case !== 'open') {
      await ui.capture('card', { locator: button.locator('xpath=ancestor::div[contains(@class,"rounded-xl")][1]') });
      await button.hover();
      await page.getByRole('tooltip').waitFor();
      await ui.capture('hover');
      return;
    }
    await button.click();
    const card = page.getByTestId('mobile-download-qr-card');
    await card.locator('img').waitFor();
    await page.getByText(await ui.t('sidebar.mobileDownload.scanToLogin'), { exact: true }).waitFor();
    await ui.capture('dialog', { locator: page.getByRole('dialog') });
  },
};
