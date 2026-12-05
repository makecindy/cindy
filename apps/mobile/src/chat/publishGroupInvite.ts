/** The public page must refer to the same share service and room invitation. */
export async function publishGroupInvite(
  groupId: string,
  token: string,
  actorId: string,
  region: 'cn' | 'global',
  request: (path: string, body: Record<string, unknown>) => Promise<{ base: string; value: Record<string, unknown> }>,
): Promise<string> {
  const { base, value } = await request('/api/shares', {
    kind: 'chat-invite',
    reference: groupId,
    token,
    actorId,
    region: region,
    lang: region === 'cn' ? 'zh-CN' : 'en',
    includeAttribution: true,
  });
  if (
    !value ||
    value.schemaVersion !== 1 ||
    value.kind !== 'chat-invite' ||
    value.includeAttribution !== true ||
    typeof value.shareId !== 'string' ||
    !/^[A-Za-z0-9_-]{32}$/.test(value.shareId) ||
    value.url !== `${base}/chat-invite/${value.shareId}`
  )
    throw new Error('CHAT_RESPONSE_INVALID');
  return value.url as string;
}
