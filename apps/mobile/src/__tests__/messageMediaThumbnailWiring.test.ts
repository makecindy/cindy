import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const readTextLf = (...args: Parameters<typeof readFileSync>): string =>
  String(readFileSync(...args)).replace(/\r\n/g, '\n');

describe('mobile message media thumbnail wiring', () => {
  const rendererSource = readTextLf(resolve(process.cwd(), 'src/session/MessageRenderer.tsx'), 'utf8');
  const screenSource = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
  const cachedQueueSource = readTextLf(resolve(process.cwd(), 'src/session/cachedRemoteMediaQueue.ts'), 'utf8');
  const groupMediaSource = readTextLf(resolve(process.cwd(), 'src/session/useBotGroupRemoteMedia.ts'), 'utf8');

  it('seeds restored outbox identities before visible rows and authoritative queue captures', () => {
    const pendingItems = screenSource.slice(
      screenSource.indexOf('const projectedSendItems = useMemo('),
      screenSource.indexOf('const messageListItems = useMemo('),
    );
    const seed = pendingItems.indexOf('rememberOutboxImagePreviews(');
    expect(seed).toBeGreaterThan(-1);
    expect(pendingItems).toContain('for (const item of outboxItems)');
    expect(seed).toBeLessThan(pendingItems.indexOf('rememberSentAttachmentPreviews(item.clientId'));
    expect(seed).toBeLessThan(pendingItems.indexOf('return buildPendingSendItems('));
  });

  it('captures remote, settling, and unsent queue identities before building visible rows, without requesting pixels', () => {
    const pendingItems = screenSource.slice(
      screenSource.indexOf('const livePendingSendClientIds = useMemo('),
      screenSource.indexOf('const messageListItems = useMemo('),
    );
    expect(pendingItems).toContain('for (const item of [...settlingItemsForRender, ...inputProjection.pendingQueue,');
    expect(pendingItems).toContain('...(inputProjection.unsentInputs ?? []).map(({ item }) => item)]) {');
    const capture = pendingItems.indexOf('rememberSentAttachmentPreviews(item.clientId, item.files ?? [], () => null)');
    expect(capture).toBeGreaterThan(-1);
    expect(capture).toBeLessThan(pendingItems.indexOf('return buildPendingSendItems('));
    expect(pendingItems).toContain('...settlingItemsForRender, ...inputProjection.pendingQueue, ...outboxDisplayItems,');
    expect(pendingItems.slice(0, pendingItems.indexOf('const pendingSendGroupKeys'))).toContain(
      '...(inputProjection.unsentInputs ?? []).map(({ item }) => item)',
    );
    const pruning = pendingItems.indexOf('pruneSentMessageImagePreviews(sentImagePreviewsRef.current, sessionId, livePendingSendClientIds, liveImagePreviewClientIdsRef.current)');
    expect(pruning).toBeGreaterThan(-1);
    expect(pruning).toBeLessThan(capture);
    expect(screenSource).toContain('previewOf, galleryKeyOf, liveImagePreviewClientIdsRef.current)');
    expect(pendingItems).toContain('new Set([...livePendingSendClientIds].map(pendingSendItemKey))');
    expect(screenSource).toContain('pendingSendGroupKeys={pendingSendGroupKeys}');
  });

  it('threads onResolveRemoteMedia from actions through both media blocks into MediaPreview', () => {
    expect(rendererSource).toContain('onResolveRemoteMedia={actions.onResolveRemoteMedia}');
    const attachmentStrip = rendererSource.slice(
      rendererSource.indexOf('function AttachmentStrip'),
      rendererSource.indexOf('function ToolMediaBlock'),
    );
    const toolMediaBlock = rendererSource.slice(
      rendererSource.indexOf('function ToolMediaBlock'),
      rendererSource.indexOf('function MediaPreview'),
    );
    expect(attachmentStrip).toContain('onResolveRemoteMedia={onResolveRemoteMedia}');
    expect(toolMediaBlock).toContain('onResolveRemoteMedia={actions.onResolveRemoteMedia}');
  });

  it('renders same-size resolving and fallback frames inside MediaPreview', () => {
    const mediaPreview = rendererSource.slice(
      rendererSource.indexOf('function MediaPreview'),
      rendererSource.indexOf('const FILE_CHIP_TEST_IDS'),
    );
    expect(mediaPreview).toContain('shouldAutoResolveMediaThumbnail');
    expect(mediaPreview).toContain('mediaThumbnailPhase');
    expect(mediaPreview).toContain('<MessageImagePlaceholder');
    expect(mediaPreview).toContain('message.mediaThumbFallback');
    expect(mediaPreview).toContain('signal, forceRefresh');
  });

  it('renders image attachments desktop-style: in one row outside the bubble, without a filename', () => {
    expect(rendererSource).toContain('{attachmentStripNode}');
    expect(rendererSource).toContain(
      '&& (hasBubbleContent || (!attachmentStripNode && messageQuotes.length === 0));',
    );
    const attachmentStrip = rendererSource.slice(
      rendererSource.indexOf('function AttachmentStrip'),
      rendererSource.indexOf('function ToolMediaBlock'),
    );
    expect(attachmentStrip).toContain('variant="attachment"');
    expect(attachmentStrip).toContain('<AttachmentImageRow');
    const mediaPreview = rendererSource.slice(
      rendererSource.indexOf('function MediaPreview'),
      rendererSource.indexOf('const FILE_CHIP_TEST_IDS'),
    );
    expect(mediaPreview).toContain('attachmentImageDisplaySize');
    expect(mediaPreview).toContain('attachmentImageFallback');
    expect(mediaPreview).not.toContain('mediaCaption');
  });

  it('uses delivered media and file renderers above the pending text bubble', () => {
    const pending = readTextLf(resolve(process.cwd(), 'src/session/PendingSendBubble.tsx'), 'utf8');
    const pendingBranch = rendererSource.slice(
      rendererSource.indexOf("case 'pending_send':"),
      rendererSource.indexOf('const RenderListItemView'),
    );
    expect(pendingBranch).toContain('<PendingAttachmentImage');
    expect(pendingBranch).not.toContain('previewable: true');
    const pendingImage = rendererSource.slice(
      rendererSource.indexOf('function PendingAttachmentImage'),
      rendererSource.indexOf('function MediaPreview'),
    );
    expect(readTextLf(resolve(process.cwd(), 'src/session/MessageLoadingImage.tsx'), 'utf8')).toContain("Image as ExpoImage");
    expect(pendingImage).toContain('<MessageLoadingImage');
    expect(pendingImage).toContain("tile?.contentFit ?? 'contain'");
    expect(pendingImage).toContain('source: { width, height }');
    expect(pendingImage).toContain('attachmentImageDisplaySize');
    expect(pendingImage).toContain('<AttachmentImageFrame');
    expect(pendingImage).not.toContain('Image.getSize');
    expect(pendingBranch).toContain('<FileChip');
    expect(pendingBranch).toContain('<MarkdownBody');
    expect(pendingBranch).not.toContain('onOpenPayload=');
    const attachmentStrip = pending.indexOf('<AttachmentThumbStrip');
    expect(attachmentStrip).toBeGreaterThanOrEqual(0);
    expect(attachmentStrip).toBeLessThan(pending.indexOf('{!letterActive && (activeEdit || hasBody || (item.replyQuote && renderReplyQuote)) ?'));
    expect(pending).toContain('item.fileNames.map(renderFile)');
    expect(pending).not.toContain('height: 72');
    expect(pending).not.toContain('contentFit="cover"');
  });

  it('passes an existing string MIME hint to the ordinary file icon without changing the file name', () => {
    const tree = ts.createSourceFile('MessageRenderer.tsx', rendererSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const findTag = (ownerName: string, tagName: string) => {
      const owner = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === ownerName);
      if (!owner) throw new Error('Missing production function ' + ownerName);
      const tags: ts.JsxSelfClosingElement[] = [];
      function visit(node: ts.Node) {
        if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(tree) === tagName) tags.push(node);
        ts.forEachChild(node, visit);
      }
      visit(owner);
      expect(tags).toHaveLength(1);
      return tags[0]!;
    };
    const findAttribute = (tag: ts.JsxSelfClosingElement, name: string) => {
      const attributes = tag.attributes.properties.filter(ts.isJsxAttribute).filter(attribute => attribute.name.getText(tree) === name);
      expect(attributes).toHaveLength(1);
      return attributes[0]!;
    };
    const stripChip = findTag('AttachmentStrip', 'FileChip');
    expect(findAttribute(stripChip, 'mimeType').initializer?.getText(tree)).toBe('{item.mimeType}');

    const icon = findTag('FileChip', 'FileTypeIcon');
    expect(findAttribute(icon, 'name').initializer?.getText(tree)).toBe('{name || path}');
    const initializer = findAttribute(icon, 'mimeType').initializer;
    if (!initializer || !ts.isJsxExpression(initializer) || !initializer.expression) throw new Error('Missing production file icon MIME expression');
    const expression = initializer.expression.getText(tree);
    expect(expression).toBe("typeof mimeType === 'string' ? mimeType : undefined");
    const selectMime = new Function('mimeType', 'return (' + expression + ');');
    const sheet = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    expect(selectMime(sheet)).toBe(sheet);
    expect(selectMime('application/pdf')).toBe('application/pdf');
    expect(selectMime('')).toBe('');
    for (const value of [undefined, null, 42, { mimeType: sheet }]) expect(selectMime(value)).toBeUndefined();
  });

  it('does not expose a managed-media press handler without a payload viewer', () => {
    const markdownBody = rendererSource.slice(
      rendererSource.indexOf('function MarkdownBody'),
      rendererSource.indexOf('function renderInline'),
    );
    expect(markdownBody).toContain('const openMarkdownMedia = onOpenPayload ? openVideo : undefined;');
    expect(markdownBody).toContain('onOpenMedia: openMarkdownMedia,');
    const mediaCallbackStart = markdownBody.indexOf('const openVideo = useStableCallback(');
    const mediaCallbackEnd = markdownBody.indexOf(
      'const sessionLinkTitles = useMarkdownSessionLinkTitles(text);',
      mediaCallbackStart,
    );
    expect(mediaCallbackStart).toBeGreaterThan(-1);
    expect(mediaCallbackEnd).toBeGreaterThan(mediaCallbackStart);
    const mediaCallback = markdownBody.slice(mediaCallbackStart, mediaCallbackEnd);
    expect(mediaCallback).not.toContain('if (!onOpenPayload) return;');
  });

  it('exempts images from close-time release in the payload viewer', () => {
    expect(rendererSource).toContain("remoteMedia.kind !== 'image'");
    expect(rendererSource).toContain('{ front: true, forceRefresh }');
    expect(rendererSource).toContain('resolve(true);');
  });

  it('routes session-screen resolution through the resolve queue with per-session cleanup', () => {
    expect(cachedQueueSource).toContain('createRemoteMediaResolveQueue');
    expect(screenSource).toContain('createCachedRemoteMediaQueue');
    expect(groupMediaSource).toContain('createCachedRemoteMediaQueue');
    expect(screenSource).toContain('.request(media, opts)');
    expect(screenSource).toContain('releaseAll()');
    expect(screenSource).toContain('[releaseRemoteMediaQueue, sessionId]');
    expect(screenSource).toContain('(remoteMediaQueueRef.current ??= createRemoteMediaQueue()).queue.request(media, opts)');
    const releaseStart = screenSource.indexOf('const releaseRemoteMedia = useCallback');
    const releaseEnd = screenSource.indexOf('const shareLightboxImage', releaseStart);
    const releaseBlock = screenSource.slice(releaseStart, releaseEnd);
    expect(releaseBlock).toContain('remoteMediaQueueRef.current?.queue.evict(sourceUrl)');
    expect(releaseBlock).not.toContain("method: 'DELETE'");
  });

  it('routes image and video payloads to the fullscreen ImageLightbox instead of the generic modal', () => {
    expect(rendererSource).toContain('<ImageLightbox');
    expect(rendererSource).toContain('lightboxImages[galleryImageIndexForPayload(lightboxImages, payload)]');
    expect(rendererSource).toContain('initialImageKey={initialLightboxImage?.key ?? payload.galleryImageKey}');
    expect(rendererSource).toContain('initialUrl={initialLightboxImage?.url ?? payload.media.url}');
    expect(rendererSource).toContain('useMessageGallerySource(flatData, itemKeys, imageLightboxOpen ? payloadSourceGroupKey : null)');
    expect(rendererSource).toContain('const sourceGroupPresent = gallerySource.length > 0;');
    expect(rendererSource).not.toMatch(/(?:listData|flatData)\.some\(\(item\) => item\.key === payloadSourceGroupKey\)/);
    expect(rendererSource).toContain('pendingSendGroupKeys?.has(payloadSourceGroupKey) === true');
    expect(rendererSource).toContain('lightboxImagesForPayload(galleryImages, payload, payloadSourceGroupKey, prev, sourceGroupPresent, retainPendingSnapshot)');
    expect(rendererSource).toContain("const imageLightboxOpen = historyActive && payload?.kind === 'media' && isLightboxMediaKind(payload.media.kind);");
    expect(rendererSource).toContain('payload={historyActive ? payload : null}');
    expect(rendererSource).toMatch(/\(\) =>\s*\(?imageLightboxOpen/);
    expect(rendererSource).toContain(': null),');
    expect(rendererSource).not.toContain('ZoomablePayloadImage');
    expect(rendererSource).not.toContain('message.imageZoomInButton');
    expect(rendererSource).not.toContain('message.galleryPrevButton');
    const lightboxSource = readTextLf(resolve(process.cwd(), 'src/session/ImageLightbox.tsx'), 'utf8');
    expect(lightboxSource).toContain('message.imageLightbox');
    expect(lightboxSource).toContain('shouldDismissLightbox');
    expect(lightboxSource).toContain('runOnJS(onToggleChrome)()');
    expect(lightboxSource).toContain('Gesture.Pinch()');
    expect(lightboxSource).toContain('maxDistance(LIGHTBOX_TAP_MAX_DISTANCE)');
    expect(lightboxSource).toContain('reclampLightboxPan(');
    const doubleTapReclampStart = lightboxSource.indexOf('if (doubleTapBusy.value) {');
    const doubleTapReclampEnd = lightboxSource.indexOf(
      'const next = reclampLightboxPan(\n      translateX.value',
      doubleTapReclampStart,
    );
    expect(doubleTapReclampStart).toBeGreaterThan(-1);
    expect(doubleTapReclampEnd).toBeGreaterThan(doubleTapReclampStart);
    const doubleTapReclamp = lightboxSource.slice(doubleTapReclampStart, doubleTapReclampEnd);
    expect(doubleTapReclamp).toContain('savedTranslateX.value = next.x;');
    expect(doubleTapReclamp).toContain('savedTranslateY.value = next.y;');
    expect(doubleTapReclamp).not.toContain('withTiming(');
    expect(lightboxSource).toContain('if (!finished || !doubleTapBusy.value) return');
    expect(lightboxSource).toContain('compensateLightboxOrigin(');
    expect(lightboxSource).toContain('lightboxPinchTranslation(');
    expect(lightboxSource).toContain('dragLightboxVisualPan(');
    expect(lightboxSource).toContain('duration: motionDuration.instant');
    expect(lightboxSource).toContain('duration: motionDuration.fast');
    expect(lightboxSource).toContain('onFinalize((_event, success)');
    const screenShare = screenSource.includes("await import('expo-sharing')");
    expect(screenShare).toBe(true);
    expect(screenSource).not.toMatch(/^import \* as Sharing from 'expo-sharing';/m);
  });

  it('wires stale-key self-heal: lightbox onError force refresh and orphan release DELETE', () => {
    const lightboxSource = readTextLf(resolve(process.cwd(), 'src/session/ImageLightbox.tsx'), 'utf8');
    expect(lightboxSource).toContain('onImageError && retryable');
    expect(lightboxSource).toContain('setFailedFullUri(uri)');
    expect(lightboxSource).toContain('fullFailedTerminally');
    expect(lightboxSource).toContain('handleImageLoadError');
    expect(lightboxSource).toContain('setFailedPreviewUri(previewUri)');
    expect(lightboxSource).toContain('handleRetryPage');
    expect(lightboxSource).toContain('resolveImage(image, true, true)');
    expect(lightboxSource).toContain('cachedOnly: true');
    expect(cachedQueueSource).toContain('onOrphanResolved');
    expect(lightboxSource).toContain('resolvedUnsupported');
    expect(lightboxSource).toContain('onPress={onToggleChrome}');
    expect(rendererSource).toContain('const lightboxImages = useMemo');
    expect(rendererSource.includes('p.payload.galleryImageSlot === n.payload.galleryImageSlot')).toBe(true);
    expect(rendererSource).toContain('lightboxImagesRef');
    expect(rendererSource).toContain('onClose={closePayload}');
    expect(lightboxSource).toContain('usePreviewPager(listRef, activeIndex, width, true)');
    expect(lightboxSource).toContain('onContentSizeChange={pager.onContentSizeChange}');
    expect(lightboxSource).toContain('pager.accepts(event.nativeEvent)');
    expect(cachedQueueSource).toContain('pendingDiskStores.get(media.ossKey)');
    expect(cachedQueueSource).toContain('const deleteObject');
    const queueSource = readTextLf(resolve(process.cwd(), 'src/session/remoteMediaResolveQueue.ts'), 'utf8');
    expect(queueSource).toContain('onOrphanResolved?.(resolved)');
  });

  it('layers the image disk cache in front of remote fetch with empty-ossKey release exemption', () => {
    expect(cachedQueueSource).toContain('createRemoteMediaDiskCache');
    expect(cachedQueueSource).toContain('createExpoRemoteMediaDiskCacheIO');
    expect(screenSource).not.toContain('createRemoteMediaDiskCache(');
    expect(groupMediaSource).not.toContain('createRemoteMediaDiskCache(');
    expect(cachedQueueSource).toContain("const diskSource = (media.thumbnail ? 'thumb\\u0000' : '') + bareDiskSource;");
    expect(cachedQueueSource).toContain('lookupImage(diskCache, diskSource, media.thumbnail ? bareDiskSource : undefined)');
    expect(cachedQueueSource).toContain('media.thumbnail ? await lookupImage(diskCache, bareDiskSource)');
    expect(cachedQueueSource).toContain('const targetDiskSource = resolved.preview ? diskSource : bareDiskSource;');
    expect(cachedQueueSource).toContain('diskCache.store(targetDiskSource, resolved.url, resolved.mimeType, resolved.size, revision, revision)');
    expect(screenSource).toContain('deviceIdRef.current');
    expect(screenSource).toContain('useLayoutEffect(() => {\n    remoteMediaDepsRef.current = { auth, maker };');
    expect(screenSource).toContain('useLayoutEffect(() => {\n    deviceIdRef.current = deviceId;');
    expect(screenSource).toContain('imageMimeFromUrl(displayUri)');
    expect(screenSource).not.toContain('diskCache.lookup(media.url)');
    expect(screenSource).not.toContain('diskCache.store(media.url');
    expect(screenSource).toContain('downloadRemoteMediaShareTemp');
    expect(cachedQueueSource).toContain('if (!media.ossKey) return;');
    const expoIoSource = readTextLf(resolve(process.cwd(), 'src/session/remoteMediaDiskCacheExpo.ts'), 'utf8');
    expect(expoIoSource).toContain('.dl.tmp');
    expect(expoIoSource).toContain('tmp.moveSync(new File(dir, name), { overwrite: true })');
  });
});
