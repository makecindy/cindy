export function companionThreadRoute(deviceId: string, deviceName: string, botId: string,
  sessionId: string, rootSessionId: string, rootClientId: string) {
  return {
    pathname: '/sessions/[sessionId]' as const,
    params: { sessionId, deviceId, deviceName, resourceCollectionId: 'teammates', resourceKind: 'bot',
      resourceId: botId, resourceThreadRootSessionId: rootSessionId, resourceThreadRootClientId: rootClientId },
  };
}
