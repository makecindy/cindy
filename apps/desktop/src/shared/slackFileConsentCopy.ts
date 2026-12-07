/** Only the host supplies the verified channel name. The destination IDs stay in the send request. */
export function slackFileConsentDescription(
  t: (key: string) => string,
  team: string,
  input: { filename?: string; channelId?: string; channelName?: string; threadTs?: string },
): string {
  if (!input.filename) return t('pluginDeviceAuthorization.slackAccess').replace('{{team}}', () => team);
  const target = input.channelId?.startsWith('D')
    ? t('pluginDeviceAuthorization.slackDm')
    : input.channelName ? '#' + input.channelName : t('pluginDeviceAuthorization.slackChannel');
  const template = t(input.threadTs ? 'pluginDeviceAuthorization.slackSendThread' : 'pluginDeviceAuthorization.slackSend');
  const values: Record<string, string> = { team, file: input.filename, target };
  return template.replace(/{{(team|file|target)}}/g, (_, key: string) => values[key]);
}
