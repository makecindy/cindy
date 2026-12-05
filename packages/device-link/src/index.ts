/**
 * @cindy/device-link —— 跨设备远程控制(同账号设备互联)的协议层 + WS 客户端。
 *
 * 三部分:
 *  - protocol: envelope 协议 / 错误码 / payload 类型(desktop 双端共享;
 *    server 持有最小路由子集,见 apps/server/src/device-link/protocol.ts)
 *  - allowlist: 远程 IPC 隧道的 channel 白名单(默认拒绝制)
 *  - client: DeviceLinkClient(重连 / 心跳 / 请求配对状态机)
 */
export * from "./protocol.js";
export * from "./deviceNameMerge.js";
export * from "./allowlist.js";
export * from "./client.js";
export * from "./routedClient.js";
export * from "./directPath.js";
export * from "./directNegotiation.js";
export * from "./directRuntimeBridge.js";
export * from "./directRtcRuntime.js";
export { DIRECT_LINK_RUNTIME_SOURCE } from "./directRuntimeSource.js";
export * from "./transport.js";
export * from "./invokeTransfer.js";
export { INVOKE_DELTA_CHANNELS, InvokeDeltaBases, isInvokeDeltaChannel, type InvokeResultDelta, type InvokeResultPatch } from "./invokeDelta.js";
export { InvokeScheduler } from "./invokeScheduler.js";
export * from "./pushTransfer.js";
export * from "./pushTransferDictionary.js";
export * from "./topics.js";
export * from "./attachmentOssRef.js";
export * from "./contactsSyncProtocol.js";
export * from "./pluginSyncProtocol.js";
export * from "./discordSchedulerProtocol.js";
export * from "./remoteResources.js";
export * from "./remoteDesktop.js";
export * from "./remoteDesktopViewerSession.js";
export * from "./remoteDesktopViewerMedia.js";
export * from "./deviceIdentity.js";
export * from "./remoteCredentials.js";
export * from "./remoteDesktopIce.js";
export * from "./remoteDesktopIceConfig.js";
export * from "./remoteClipboard.js";
export * from "./remoteCursor.js";
export * from "./peerRecoveryScheduler.js";
export * from "./invokePolicy.js";
export * from "./listingReadCoalescer.js";
export * from "./filePeer.js";
export * from "./resumableFileTransfer.js";
export * from "./resumableFileTransferClient.js";
export * from "./peerTransferCooldown.js";
export * from "./peerInvoke.js";
export * from "./peerAttachment.js";
export * from "./fileAccess.js";
export * from "./fileTransferPolicy.js";
export * from "./filePeerRuntime.js";

export { FILE_PEER_RUNTIME_SOURCE } from "./filePeerRuntimeSource.js";
export * from "./sharedTask.js";
export * from "./sharedTaskApi.js";
export * from "./sharedTaskListPoller.js";
export * from "./remoteDisabledCooldown.js";
export * from "./sharedTaskInvitation.js";
export * from "./sharedTaskProbe.js";
export * from "./providerShareApi.js";
export * from "./providerShareInvitation.js";
export * from "./chatInvitation.js";
export * from "./providerShareCatalog.js";
export * from "./metadataContinuity.js";
export * from "./providerShareEnvelope.js";
export * from "./providerGroup.js";
export * from "./modelFavorites.js";
export * from "./orcaWorkerRoles.js";
export * from "./sessionListTransport.js";
export * from "./sessionDeletion.js";
export * from "./sessionMessageReuse.js";
export * from "./historyViewDelta.js";
export * from "./toolBodyStub.js";
export * from "./historyRelinkFolded.js";
export * from "./toolResultLiveLimit.js";

export * from "./clipboardSync.js";
export * from "./clipboardSyncFailure.js";
export * from "./clipboardTransfer.js";

export * from "./selfHostedRelay.js";
export * from "./selfHostedRelayAuth.js";
export * from "./relayAccountDirectory.js";

export * from "./pluginOauth.js";
export * from "./pluginSettings.js";
export * from "./pluginAuthorization.js";
export * from "./pluginSecretSubmission.js";
export * from "./pluginConnectionSubmission.js";
export * from "./pluginDeviceAuthorization.js";
export * from "./pluginOauthAuthentication.js";
export * from "./inputHandoff.js";
export * from "./phoneDiagnostics.js";
export * from "./inputDelivery.js";
export * from "./taskMigration.js";
export * from "./setupSnapshot.js";
export * from "./setupTransfer.js";
export * from "./remoteAgent.js";
export * from "./orcaRemoteWorker.js";
export { isCloudDeviceId } from "./cloudDeviceId.js";
export * from "./companionCloud.js";
export * from "./machineStatus.js";
export * from "./agentNetSwitch.js";
export * from "./sshAccess.js";
export * from "./peerAppUpdate.js";
export * from "./deviceRemoteSettings.js";
export * from "./wol.js";
export * from "./pluginPages.js";
export * from "./voiceCall.js";
export * from "./remoteTerminal.js";
export { remoteVoiceExitIntent } from "./voiceExitIntent.js";

export { StallDiagnostics, diagnosticChannel, diagnosticRef, diagnosticOperation, shortDeviceRef } from './stallDiagnostics.js';
