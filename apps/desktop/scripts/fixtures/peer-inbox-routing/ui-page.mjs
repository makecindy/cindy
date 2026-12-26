const devices = [
  { deviceId: 'device-studio', name: 'Studio', isSelf: true, online: true },
  { deviceId: 'device-office', name: 'Office', isSelf: false, online: false },
];

export default {
  name: 'peer-inbox-routing',
  entry: './fixture.tsx',
  viewport: { width: 960, height: 640 },
  real: 'PeerInboxFeatureLayout, PeerInboxSettingsPanel, per-message origin-device routing and remote takeover fallback CTA',
  notCovered: 'Server network calls, live claim locking and real agent execution.',
  stubs: {
    'src/renderer/features/cc-agent/useRegisterCCAgentSidebar': 'export const useRegisterCCAgentSidebar = () => undefined;',
    'src/renderer/components/layout/ContentHeader': 'export const useIsContentHeaderHidden = () => false; export const ContentHeaderSlot = () => null;',
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: `const list = ${JSON.stringify(devices)};
        export const useDeviceLinkDeviceList = () => list;`,
    },
  },
  cases: {
    default: { about: 'Message detail keeps the clean inbox layout and shows a local takeover CTA only when a message belongs to another computer' },
    settings: { about: 'Settings popover stays clean with the updated origin-device reply hint' },
  },
  async check(page, ui) {
    await page.getByText('Mei').first().waitFor();
    if (ui.case === 'default') {
      const handleHere = page.getByRole('button', { name: await ui.t('peerInbox.detail.handleHere') });
      await handleHere.waitFor();
      await ui.capture('routed-remote-takeover');
      const target = { device: 'Office' };
      const remote = page.getByRole('button', { name: await ui.t('peerInbox.detail.handleOn', target), exact: true });
      await remote.click();
      await page.getByText(await ui.t('peerInbox.status.requestedOn', target), { exact: true }).first().waitFor();
      await handleHere.waitFor();
      if (await remote.isEnabled()) throw new Error('Remote handling was already requested');
      await ui.capture('requested-remote-takeover');
      await handleHere.click();
      await handleHere.waitFor({ state: 'hidden' });
      const local = { name: await ui.t('peerInbox.detail.handle'), exact: true };
      await page.getByRole('button', { ...local, disabled: true }).waitFor();
      await page.getByText('Lin').first().click();
      await page.getByRole('button', { ...local, disabled: false }).waitFor();
      if (await handleHere.isVisible()) throw new Error('Expected local handling only');
      await ui.capture('local-default');
      return;
    }
    if (ui.case === 'settings') {
      await page.getByRole('button', { name: await ui.t('peerInbox.settings.title') }).click();
      await page.getByText(await ui.t('peerInbox.settings.hint')).waitFor();
      await ui.capture('settings-popover');
    }
  },
};
