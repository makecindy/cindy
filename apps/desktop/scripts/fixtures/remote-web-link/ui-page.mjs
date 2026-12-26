const content = '[http://localhost:5173/](http://localhost:5173/)';

export default {
  name: 'remote-web-link',
  entry: './fixture.tsx',
  viewport: { width: 640, height: 260 },
  real: 'MarkdownRenderer link click, resolveTaskWebUrl, toast copy and production theme',
  notCovered: 'Device connection, port forwarding and the opened browser page',
  cases: {
    default: { about: 'Clicking a local link names the computer whose page is opening', data: { content, notice: 'opening' } },
    'not-responding': { about: 'The web service on the other computer stopped', data: { content, notice: 'unreachable', code: 'WEB_TUNNEL_UNREACHABLE' } },
    'update-needed': { about: 'The other computer runs an older Cindy, on a narrow window', data: { content, notice: 'unsupported', code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }, viewport: { width: 360, height: 260 } },
  },
  async check(page, ui) {
    await page.getByRole('link').first().click();
    const text = (await ui.t(`chat.remoteWebPage.${ui.data.notice}`)).replace('{{device}}', 'Example Workstation');
    await page.getByText(text, { exact: true }).waitFor();
    await ui.capture('notice');
  },
};
