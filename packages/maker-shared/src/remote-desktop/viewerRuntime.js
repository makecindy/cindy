export function mountRemoteDesktopViewer(root, postMessage, config) {
  const cleanups = [];
  const listen = (target, type, fn, options) => {
    target.addEventListener(type, fn, options);
    cleanups.push(() => target.removeEventListener(type, fn, options));
  };
  const find = (id) =>
    root.getElementById
      ? root.getElementById(id)
      : root.querySelector("#" + id);
  const { net, iceServers } = config;
  let nativeVideoActive = false;
  const validKeys = new Set(config.keyCodes);
  const transform =
    /* BEGIN TRANSFORM */
    function desktopTransform(
      vw,
      vh,
      dw,
      dh,
      zoom,
      fx,
      fy,
      fillHeight = false,
      minZoom = 1,
    ) {
      const fit = fillHeight
        ? vh / Math.max(1, dh)
        : Math.min(vw / Math.max(1, dw), vh / Math.max(1, dh));
      const maxZoom = Math.max(1, 2 / fit);
      const scale = fit * Math.max(minZoom, Math.min(maxZoom, zoom));
      const width = dw * scale;
      const height = dh * scale;
      const x =
        width <= vw
          ? (vw - width) / 2
          : Math.min(0, Math.max(vw - width, vw / 2 - fx * width));
      const y =
        height <= vh
          ? (vh - height) / 2
          : Math.min(0, Math.max(vh - height, vh / 2 - fy * height));
      return { x, y, width, height, scale, maxZoom };
    };
  /* END TRANSFORM */ const networkStats =
    /* BEGIN NETWORK_STATS */
    function networkStats(stats, previous) {
      const rows = [...stats.values()];
      const videos = rows.filter(
        (s) =>
          s.type === "inbound-rtp" &&
          (s.kind === "video" || s.mediaType === "video"),
      );
      const video = videos[0];
      const transport = video?.transportId
        ? stats.get(video.transportId)
        : rows.find((s) => s.type === "transport" && s.selectedCandidatePairId);
      const pair = transport?.selectedCandidatePairId
        ? stats.get(transport.selectedCandidatePairId)
        : rows.find(
            (s) =>
              s.type === "candidate-pair" &&
              s.state === "succeeded" &&
              s.nominated,
          );
      const local = pair && stats.get(pair.localCandidateId),
        remote = pair && stats.get(pair.remoteCandidateId);
      const direct = ["host", "srflx", "prflx"];
      const route =
        local?.candidateType === "relay" || remote?.candidateType === "relay"
          ? "relay"
          : direct.includes(local?.candidateType) &&
              direct.includes(remote?.candidateType)
            ? "direct"
            : "video";
      const counter = (value, signed = false) =>
        Number.isSafeInteger(value) && (signed || value >= 0) ? value : null;
      let sample = video && Number.isFinite(video.timestamp)
        ? {
            id: video.id,
            ssrc: video.ssrc,
            path: pair?.id,
            bytes: counter(video.bytesReceived),
            frames: counter(video.framesDecoded),
            received: counter(video.packetsReceived),
            lost: counter(video.packetsLost, true),
            time: video.timestamp,
            unambiguous: videos.length === 1 && !!transport?.selectedCandidatePairId && !!pair?.id,
          }
        : null;
      let bytesPerSecond = null, decodedFps = null, packetLossPercent = null;
      if (
        sample && previous && sample.id === previous.id &&
        sample.ssrc === previous.ssrc && sample.path === previous.path
      ) {
        const elapsed = sample.time - previous.time;
        if (elapsed <= 0) sample = null;
        else {
          const delta = (metric) => {
            const value = sample[metric], before = previous[metric];
            return value !== null && before !== null && value >= before ? value - before : null;
          };
          const bytes = delta("bytes");
          if (bytes !== null) bytesPerSecond = bytes * 1000 / elapsed;
          if (elapsed <= 5000 && sample.unambiguous && previous.unambiguous) {
            const frames = delta("frames"), received = delta("received"), lost = delta("lost");
            if (frames !== null) decodedFps = frames * 1000 / elapsed;
            if (received !== null && lost !== null && received + lost > 0)
              packetLossPercent = lost * 100 / (received + lost);
          }
        }
      }
      const latencyMs =
        Number.isFinite(pair?.currentRoundTripTime) &&
        pair.currentRoundTripTime >= 0
          ? pair.currentRoundTripTime * 1000
          : null;
      const pick = (value, allowed) =>
        typeof value === "string" && allowed.includes(value) ? value : null;
      const candidateTypes = ["host", "srflx", "prflx", "relay"];
      const networkTypes = [
        "ethernet",
        "wifi",
        "cellular",
        "vpn",
        "bluetooth",
        "unknown",
      ];
      const protocols = ["udp", "tcp", "tls"];
      const path =
        local || remote
          ? {
              localType: pick(local?.candidateType, candidateTypes),
              remoteType: pick(remote?.candidateType, candidateTypes),
              localNetwork: pick(local?.networkType, networkTypes),
              protocol: pick(local?.protocol, protocols),
              relayProtocol: pick(local?.relayProtocol, protocols),
            }
          : null;
      return {
        transport: route,
        bytesPerSecond,
        latencyMs,
        decodedFps,
        packetLossPercent,
        sample: sample && [sample.bytes, sample.frames, sample.received, sample.lost].some((value) => value !== null) ? sample : null,
        route: path,
      };
    };

  /* END NETWORK_STATS */ const stage = find("stage"),
    image = find("image"),
    video = find("video"),
    cursor = find("cursor");
  const bg = find("bg") || null,
    bgCanvas = find("bg-canvas") || null,
    bgContext = bgCanvas ? bgCanvas.getContext("2d") : null;
  let dw = 1920,
    dh = 1080,
    viewerSized = false,
    zoom = 1,
    desktopScale = null,
    reportedScaleMode = null,
    desktopPan = null,
    edgePointer = null,
    edgeFrame = null,
    edgeTime = 0,
    fx = 0.5,
    fy = 0.5,
    mode = "pointer",
    control = false,
    macKeyboard = false,
    pc = null,
    dc = null,
    seq = 0,
    generation = 0,
    epoch = null,
    gestureFrame = null;
  let remoteCursor = null,
    lastLocalMove = 0,
    localCursorAwake = false;
  let nativeTouchpad = null;
  let touchCursor = null,
    touchCursorTimer = null,
    touchCursorVisible = false;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const cursorImage = find("cursor-image");
  let pending = [],
    pendingSince = 0,
    sending = false,
    inputGateUntil = 0,
    clipboardModifier = "control",
    pasteOnHost = false,
    hostPaste = null,
    hostPasteSerial = 0,
    cx = 0.5,
    cy = 0.5,
    drag = false,
    start = null,
    last = null,
    multi = null,
    hold = null,
    moved = false;
  const pointers = new Map();
  let deviceTouch = false,
    deviceTouchMax = 0;
  const deviceContacts = new Map();
  const mouseButtons = find("mouse-buttons"),
    wheel = find("mouse-wheel"),
    wheelGrip = find("mouse-wheel-grip");
  let nativeMouseControls = false, revealOnTouch = false, toolbarWidth = 0;
  const mouseControlHandlers = new Map();
  function listenMouse(el, type, handler) {
    listen(el, type, handler);
    mouseControlHandlers.set(el.id + ":" + type, handler);
  }
  const keyboardInput = find("keyboard-input");
  const androidHardwareInput = config.androidHardwareInput === true;
  let peripherals = {}, actionInFlight = null, actionTimeout = null;
  let transferPointer = null;
  let inputFrame = null, lastBatchAt = 0, relayDelay = 0, activity = "";
  function reportHardware(value) {
    if (!androidHardwareInput || activity === value) return;
    activity = value;
    post({ type: "hardwareActivity", value, epoch });
  }
  function scheduleInput() {
    if (!androidHardwareInput || inputFrame !== null || sending || actionInFlight) return;
    inputFrame = requestAnimationFrame(() => {
      inputFrame = null;
      if (pending.length && !sending) flush();
    });
  }
  function cancelAction() {
    clearTimeout(actionTimeout);
    actionInFlight = null;
    transferPointer = null;
  }
  cleanups.push(() => {
    if (inputFrame !== null) cancelAnimationFrame(inputFrame);
    cancelAction();
  });
  let keyboardEnabled = false,
    hardwareInputEnabled = !androidHardwareInput,
    composing = false;
  const keyboardSentinel = "\u200b";
  function focusHardwareSurface() {
    if (
      androidHardwareInput && hardwareInputEnabled && control && !keyboardEnabled
    )
      stage.focus({ preventScroll: true });
  }
  function canEditKeyboard() {
    return keyboardEnabled && control && (
      !androidHardwareInput || (hardwareInputEnabled && document.activeElement === keyboardInput)
    );
  }
  function resetKeyboard() {
    keyboardInput.value = keyboardSentinel;
    keyboardInput.setSelectionRange(1, 1);
  }
  function showKeyboard(enabled) {
    keyboardEnabled = enabled && control && hardwareInputEnabled;
    if (!keyboardEnabled) {
      composing = false;
      resetKeyboard();
      keyboardInput.blur();
      return;
    }
    if (composing) return;
    if ((config.desktop || androidHardwareInput) && document.activeElement === keyboardInput)
      return;
    keyboardInput.blur();
    resetKeyboard();
    keyboardInput.focus({ preventScroll: true });
  }
  function keyboardKey(code) {
    if (!canEditKeyboard()) return;
    queue({ kind: "key", code, down: true });
    queue({ kind: "key", code, down: false });
    flush();
  }
  function commitKeyboard() {
    if (!canEditKeyboard() || composing) return;
    const text = keyboardInput.value.replace(keyboardSentinel, "");
    if (text) {
      let chunk = "";
      for (const character of text) {
        if (chunk.length + character.length > 4096) {
          queue({ kind: "text", text: chunk });
          chunk = "";
        }
        chunk += character;
      }
      if (chunk) queue({ kind: "text", text: chunk });
      flush();
    }
    resetKeyboard();
  }
  listen(keyboardInput, "compositionstart", () => {
    if (!androidHardwareInput || canEditKeyboard()) composing = true;
  });
  listen(keyboardInput, "compositionend", () => {
    composing = false;
    commitKeyboard();
  });
  listen(keyboardInput, "input", (e) => {
    if (!e.isComposing) commitKeyboard();
  });
  listen(keyboardInput, "beforeinput", (e) => {
    if (composing || e.isComposing || (androidHardwareInput && !canEditKeyboard()))
      return;
    if (e.inputType === "deleteContentBackward") {
      e.preventDefault();
      keyboardKey("Backspace");
      resetKeyboard();
    } else if (
      e.inputType === "insertLineBreak" ||
      e.inputType === "insertParagraph"
    ) {
      e.preventDefault();
      keyboardKey("Enter");
      resetKeyboard();
    }
  });
  const heldMouse = new Map();
  const hardwareMouseBits = [1, 4, 2];
  let hardwareMouse = null,
    hardwareCursor = false,
    wheelRestX = 0,
    wheelRestY = 0;
  const hardwareButtonDown = (button) =>
    Boolean(hardwareMouse?.buttons & hardwareMouseBits[button]);
  const buttonDownOutsideControls = (button) =>
    hardwareButtonDown(button) || (androidHardwareInput && button === 0 && drag);
  const hardwareMouseEvent = (e) =>
    androidHardwareInput && e.pointerType === "mouse";
  const ignoresMouseControl = (e) => hardwareMouseEvent(e) && e.button !== 0;
  let showMouseButtons = false,
    wheelY = null;
  function resetWheel() {
    wheelY = null;
    wheelGrip.style.transform = "translateY(0px)";
  }
  listen(document, "visibilitychange", () => resetStats());
  const post = (message) => postMessage({ ...message, epoch });
  const clamp = (v) => Math.max(0, Math.min(1, v));
  let fillHeight = false;
  let fitToInsets = false;
  const usesViewportInsets = () => viewerSized || fitToInsets;
  let panAnimation = null,
    viewportRightInset = 0,
    viewportLeftInset = 0,
    viewportBottomInset = 0,
    viewportTopInset = 0,
    keyboardViewportInset = 0,
    portraitKeyboardTopInset = 0;
  let keyboardViewportOpen = false;
  let keyboardFitWidth = null;
  let cursorNeedsEntry = true,
    manualViewMoved = false,
    followRest = null,
    shown = null;
  const insetForSize = (inset, size) => Math.min(inset, Math.max(0, size - 1));
  const viewportTop = () => insetForSize(viewportTopInset, stage.clientHeight);
  const viewportBottom = () =>
    insetForSize(viewportBottomInset, stage.clientHeight);
  const viewportLeft = () =>
    fillHeight ? insetForSize(viewportLeftInset, stage.clientWidth) : 0;
  const usableHeight = () =>
    Math.max(1, stage.clientHeight - viewportTop() - viewportBottom());
  const viewportHeight = () =>
    usesViewportInsets() ? usableHeight() : Math.max(1, stage.clientHeight);
  const viewportWidth = () =>
    Math.max(
      1,
      stage.clientWidth -
        viewportLeft() -
        (fillHeight ? insetForSize(viewportRightInset, stage.clientWidth) : 0),
    );
  const verticalOffset = (height) =>
    (usesViewportInsets() ? viewportTop() : 0) +
    (fillHeight
      ? 0
      : Math.min(
          Math.max(
            0,
            portraitKeyboardTopInset - (usesViewportInsets() ? viewportTop() : 0),
          ) / 2,
          Math.max(0, (viewportHeight() - height) / 2),
        ));
  const touchAtFit = () => !config.desktop && mode === "touch" && zoom <= 1;
  const layout = () => {
    const r =
      config.desktop && desktopScale !== null
        ? {
            scale: desktopScale,
            width: dw * desktopScale,
            height: dh * desktopScale,
            maxZoom: 1,
          }
        : transform(
            keyboardFitWidth?.stageWidth === stage.clientWidth
              ? keyboardFitWidth.width : viewportWidth(),
            viewportHeight(),
            dw,
            dh,
            zoom,
            fx,
            fy,
            config.desktop ? fillHeight && !viewerSized : false,
            config.desktop ? 1 : 0.1,
          );
    const centered = touchAtFit();
    return {
      ...r,
      x: viewportLeft() + viewportWidth() / 2 - (centered ? 0.5 : fx) * r.width,
      y: viewportHeight() / 2 + verticalOffset(r.height) - (centered ? 0.5 : fy) * r.height,
    };
  };
  const zoomProgress = (r = layout()) =>
    r.maxZoom > 1
      ? Math.max(0, Math.min(1, (zoom - 1) / (r.maxZoom - 1)))
      : 0;
  const bgEdgeFraction = 0.05;
  const bgCenterFraction = 1 - 2 * bgEdgeFraction;
  function backgroundSegments(vw, vh, dw, dh, fill, includeFitted = false) {
    if (!(vw > 0 && vh > 0 && dw > 0 && dh > 0)) return null;
    const s = fill
      ? vh / Math.max(1, dh)
      : Math.min(vw / dw, vh / Math.max(1, dh));
    const w = dw * s,
      h = dh * s;
    if (w < vw || (includeFitted && w === vw && h === vh)) {
      const centerW = w * bgCenterFraction,
        centerX = vw / 2 - centerW / 2,
        sideW = centerX,
        top = (vh - h) / 2;
      return { axis: "x", s, w, h, top, centerW, centerX, sideW };
    }
    if (h < vh) {
      const centerH = h * bgCenterFraction,
        centerY = vh / 2 - centerH / 2,
        sideH = centerY,
        left = (vw - w) / 2;
      return { axis: "y", s, w, h, left, centerH, centerY, sideH };
    }
    return null;
  }
  let statusOrigin = null;
  function clipNetworkStatus(r = layout()) {
    const status = find("network-status");
    if (!status) return;
    if (!nativeVideoActive || status.style.display === "none" || status.hasAttribute("data-quality")) {
      status.style.clipPath = "";
      return;
    }
    if (!statusOrigin)
      statusOrigin = { x: status.offsetLeft, y: status.offsetTop };
    const left = r.x - statusOrigin.x,
      top = r.y - statusOrigin.y,
      right = left + r.width,
      bottom = top + r.height;
    status.style.clipPath = `polygon(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,${left}px ${top}px,${right}px ${top}px,${right}px ${bottom}px,${left}px ${bottom}px,${left}px ${top}px)`;
  }
  function paintBackground() {
    if (nativeVideoActive) {
      if (bg) bg.style.display = "none";
      return;
    }
    if (!bg || !bgCanvas || !bgContext) return;
    const vw = stage.clientWidth,
      vh = stage.clientHeight;
    const picture = config.desktop ? layout() : null;
    const coversStage =
      picture &&
      picture.x <= 0 &&
      picture.y <= 0 &&
      picture.x + picture.width >= vw &&
      picture.y + picture.height >= vh;
    const seg = coversStage
      ? null
      : backgroundSegments(vw, vh, dw, dh, config.desktop ? fillHeight : false,
          config.desktop || zoom < 1 || manualViewMoved);
    if (!seg) {
      bg.style.display = "none";
      bgRects = null;
      stopBackgroundLoop();
      return;
    }
    bg.style.display = "block";
    bgAxis = seg.axis;
    const originX = 0;
    bgRects =
      seg.axis === "x"
        ? [
            {
              x: originX,
              y: seg.top,
              w: seg.sideW,
              h: seg.h,
            },
            {
              x: originX + seg.centerX,
              y: seg.top,
              w: seg.centerW,
              h: seg.h,
            },
            {
              x: originX + seg.centerX + seg.centerW,
              y: seg.top,
              w: seg.sideW,
              h: seg.h,
            },
          ]
        : [
            {
              x: seg.left,
              y: 0,
              w: seg.w,
              h: seg.sideH,
            },
            {
              x: seg.left,
              y: seg.centerY,
              w: seg.w,
              h: seg.centerH,
            },
            {
              x: seg.left,
              y: seg.centerY + seg.centerH,
              w: seg.w,
              h: seg.sideH,
            },
          ];
    bgDpr = config.desktop ? 0.25 : Math.min(2, window.devicePixelRatio || 1);
    const bw = Math.round(vw * bgDpr),
      bh = Math.round(vh * bgDpr);
    if (bgCanvas.width !== bw || bgCanvas.height !== bh) {
      bgCanvas.width = bw;
      bgCanvas.height = bh;
    }
    scheduleBackgroundDraw();
    startBackgroundLoop();
  }
  let bgRects = null,
    bgAxis = "x",
    bgDpr = 1,
    bgDrawFrame = null,
    bgLoopFrame = null,
    bgDrawnAt = -Infinity,
    bgTrailing = null;
  const bgDesktopIntervalMs = 100;
  function drawBackground() {
    if (!bgContext || !bgRects) return;
    const useVideo =
      videoPresented && video.videoWidth > 0 && video.videoHeight > 0;
    const src = useVideo ? video : image;
    const sw = useVideo ? video.videoWidth : image.naturalWidth;
    const sh = useVideo ? video.videoHeight : image.naturalHeight;
    if ((!useVideo && !image.complete) || !(sw > 0 && sh > 0)) return;
    bgDrawnAt = performance.now();
    bgContext.setTransform(bgDpr, 0, 0, bgDpr, 0, 0);
    bgContext.clearRect(0, 0, bgCanvas.width / bgDpr, bgCanvas.height / bgDpr);
    const horizontal = bgAxis === "x";
    const sourceLength = horizontal ? sw : sh;
    const cuts = [0, bgEdgeFraction, 1 - bgEdgeFraction, 1];
    for (let i = 0; i < bgRects.length; i++) {
      const rect = bgRects[i];
      const origin = cuts[i] * sourceLength;
      const length = (cuts[i + 1] - cuts[i]) * sourceLength;
      bgContext.drawImage(
        src,
        horizontal ? origin : 0,
        horizontal ? 0 : origin,
        horizontal ? length : sw,
        horizontal ? sh : length,
        rect.x,
        rect.y,
        rect.w,
        rect.h,
      );
    }
  }
  function scheduleBackgroundDraw() {
    if (bgDrawFrame !== null || !bgRects || !bgContext) return;
    bgDrawFrame = requestAnimationFrame(() => {
      bgDrawFrame = null;
      drawBackground();
    });
  }
  function startBackgroundLoop() {
    if (
      bgLoopFrame !== null ||
      !bgContext ||
      !bgRects ||
      !videoPresented ||
      typeof video.requestVideoFrameCallback !== "function"
    )
      return;
    const frame = video.requestVideoFrameCallback(() => {
      if (bgLoopFrame !== frame) return;
      bgLoopFrame = null;
      drawStreamingBackground();
      startBackgroundLoop();
    });
    bgLoopFrame = frame;
  }
  function drawStreamingBackground() {
    const wait = config.desktop
      ? bgDesktopIntervalMs - (performance.now() - bgDrawnAt)
      : 0;
    if (wait <= 0) {
      clearTimeout(bgTrailing);
      bgTrailing = null;
      drawBackground();
    } else if (bgTrailing === null)
      bgTrailing = setTimeout(() => {
        bgTrailing = null;
        drawBackground();
      }, wait);
  }
  function stopBackgroundLoop() {
    if (bgLoopFrame !== null) video.cancelVideoFrameCallback?.(bgLoopFrame);
    bgLoopFrame = null;
    clearTimeout(bgTrailing);
    bgTrailing = null;
  }
  function clearBackground() {
    stopBackgroundLoop();
    bgRects = null;
    if (bgCanvas) bgCanvas.width = bgCanvas.width;
  }
  listen(image, "load", () => scheduleBackgroundDraw());
  listen(video, "timeupdate", () => {
    if (videoPresented && typeof video.requestVideoFrameCallback !== "function")
      scheduleBackgroundDraw();
  });
  function panBounds(r) {
    const vw = viewportWidth(),
      vh = viewportHeight();
    const ramp = Math.min(0.5, r.maxZoom - 1);
    const grown =
      !config.desktop && (manualViewMoved || zoom < 1)
        ? 1
        : ramp > 0 ? clamp((zoom - 1) / ramp) : 0;
    const axis = (viewport, content) => {
      const clearance = grown * Math.min(240, viewport * 0.4);
      return content <= viewport
        ? {
            min: (viewport - content) / 2 - clearance,
            max: (viewport - content) / 2 + clearance,
          }
        : { min: viewport - content - clearance, max: clearance };
    };
    const x = axis(vw, r.width),
      y = axis(vh, r.height);
    const bounds = {
      minX: viewportLeft() + x.min,
      maxX: viewportLeft() + x.max,
      minY: y.min + verticalOffset(r.height),
      maxY: y.max + verticalOffset(r.height),
    };
    if (followRest) {
      const restX = viewportLeft() + vw / 2 - followRest.fx * r.width,
        restY = vh / 2 + verticalOffset(r.height) - followRest.fy * r.height;
      const weight =
        followRest.zoom > 1 ? clamp((zoom - 1) / (followRest.zoom - 1)) : 1;
      bounds.minX += Math.min(0, restX - bounds.minX) * weight;
      bounds.maxX += Math.max(0, restX - bounds.maxX) * weight;
      bounds.minY += Math.min(0, restY - bounds.minY) * weight;
      bounds.maxY += Math.max(0, restY - bounds.maxY) * weight;
    }
    return bounds;
  }
  const bounded = (v, min, max) => Math.max(min, Math.min(max, v));
  function rubber(v, min, max, inverse = false) {
    const edge = bounded(v, min, max),
      d = v - edge;
    const reach = 40 + 40 * zoomProgress();
    return (
      edge +
      Math.sign(d) *
        (inverse
          ? (reach * Math.abs(d)) / Math.max(1, reach - Math.abs(d))
          : (reach * Math.abs(d)) / (reach + Math.abs(d)))
    );
  }
  function place(x, y, r) {
    fx = (viewportLeft() + viewportWidth() / 2 - x) / r.width;
    fy = (viewportHeight() / 2 + verticalOffset(r.height) - y) / r.height;
  }
  function cursorViewport(margin = 8) {
    const hotX = remoteCursor?.hotX ?? 9,
      hotY = remoteCursor?.hotY ?? 9;
    const w = remoteCursor?.width ?? 18,
      h = remoteCursor?.height ?? 18;
    const left = viewportLeft(),
      right = left + viewportWidth(),
      bottom = Math.max(1, stage.clientHeight - viewportBottom());
    const minX = Math.min(right - 1, left + margin + hotX),
      minY = Math.min(
        bottom - 1,
        (usesViewportInsets() ? viewportTop() : 0) + margin + hotY,
      );
    return {
      minX,
      maxX: Math.max(minX, right - margin - (w - hotX)),
      minY,
      maxY: Math.max(minY, bottom - margin - (h - hotY)),
    };
  }
  const cursorCanHide = (r) =>
    zoom > 1 ||
    r.width > viewportWidth() ||
    r.height > stage.clientHeight - viewportBottom() ||
    r.x < viewportLeft() ||
    r.x + r.width > viewportLeft() + viewportWidth() ||
    r.y < (usesViewportInsets() ? viewportTop() : 0) ||
    r.y + r.height > stage.clientHeight - viewportBottom();
  const revealedBy = (px, py) => {
    const seen = cursorViewport(0),
      safe = cursorViewport();
    return {
      dx:
        px < seen.minX || px > seen.maxX
          ? bounded(px, safe.minX, safe.maxX) - px
          : 0,
      dy:
        py < seen.minY || py > seen.maxY
          ? bounded(py, safe.minY, safe.maxY) - py
          : 0,
    };
  };
  function revealCursor() {
    stopPanAnimation();
    followRest = null;
    const r = layout(),
      b = panBounds(r);
    let x = bounded(r.x, b.minX, b.maxX),
      y = bounded(r.y, b.minY, b.maxY);
    const by = revealedBy(x + cx * r.width, y + cy * r.height);
    x += by.dx;
    y += by.dy;
    place(x, y, r);
    followRest = { fx, fy, zoom };
    cursorNeedsEntry = false;
    manualViewMoved = false;
  }
  function moveTouchpad(dx, dy) {
    dx *= peripherals.speed ?? 1;
    dy *= peripherals.speed ?? 1;
    stopPanAnimation();
    const r = layout(),
      v = cursorViewport();
    if (cursorNeedsEntry) {
      cx = clamp((bounded(r.x + cx * r.width, v.minX, v.maxX) - r.x) / r.width);
      cy = clamp(
        (bounded(r.y + cy * r.height, v.minY, v.maxY) - r.y) / r.height,
      );
      cursorNeedsEntry = false;
    }
    cx = clamp(cx + dx / r.width);
    cy = clamp(cy + dy / r.height);
    const x = r.x + cx * r.width,
      y = r.y + cy * r.height;
    if (cursorCanHide(r)) {
      place(
        r.x + bounded(x, v.minX, v.maxX) - x,
        r.y + bounded(y, v.minY, v.maxY) - y,
        r,
      );
      followRest = { fx, fy, zoom };
    }
    manualViewMoved = false;
  }
  function stopPanAnimation() {
    if (panAnimation !== null) cancelAnimationFrame(panAnimation);
    panAnimation = null;
  }
  function settlePan(snap = false, endedPinch = false) {
    stopPanAnimation();
    const r = layout(), fromZoom = zoom;
    const fitSnap = snap && endedPinch && !config.desktop && zoom >= 0.8 && zoom <= 1.2;
    const targetZoom = fitSnap ? 1 : zoom;
    zoom = targetZoom;
    const target = layout(), b = panBounds(target);
    let x = bounded(target.x, b.minX, b.maxX),
      y = bounded(target.y, b.minY, b.maxY);
    if (snap && !config.desktop && targetZoom === 1) {
      const centerX = viewportLeft() + (viewportWidth() - target.width) / 2,
        centerY = verticalOffset(target.height) + (viewportHeight() - target.height) / 2;
      const snapX = Math.min(96, viewportWidth() * 0.2),
        snapY = Math.min(96, viewportHeight() * 0.2);
      if (fitSnap || Math.abs(x - centerX) <= snapX) x = centerX;
      if (fitSnap || Math.abs(y - centerY) <= snapY) y = centerY;
    }
    zoom = fromZoom;
    if (fitSnap) followRest = null;
    if (x === r.x && y === r.y && targetZoom === fromZoom) {
      if (fitSnap) manualViewMoved = false;
      return;
    }
    const apply = (progress) => {
      zoom = fromZoom + (targetZoom - fromZoom) * progress;
      place(r.x + (x - r.x) * progress, r.y + (y - r.y) * progress, layout());
      if (progress === 1 && fitSnap) manualViewMoved = false;
      render();
    };
    if (reducedMotion.matches) {
      apply(1);
      return;
    }
    const started = performance.now();
    const tick = (now) => {
      const t = Math.min(1, (now - started) / 280),
        ease = 1 - Math.pow(1 - t, 3);
      apply(ease);
      panAnimation = t < 1 ? requestAnimationFrame(tick) : null;
    };
    panAnimation = requestAnimationFrame(tick);
  }
  function render() {
    const r = layout();
    shown = {
      ...r,
      stageWidth: stage.clientWidth,
      cursorBounds: cursorViewport(0),
    };
    if (config.nativeMedia && epoch)
      post({
        type: "nativeViewport",
        fillHeight: false,
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
      });
    if (config.desktop && epoch) {
      const scaleMode =
        desktopScale === null
          ? "fit"
          : desktopScale === 1
            ? "actual"
            : "custom";
      if (reportedScaleMode !== scaleMode) {
        reportedScaleMode = scaleMode;
        post({ type: "scaleMode", mode: scaleMode });
      }
    }
    const directTouch = mode === "touch" && !nativeTouchpad;
    const touchFeedback = control && directTouch && touchCursorVisible;
    const cursorX = directTouch && touchCursor ? touchCursor.x : cx;
    const cursorY = directTouch && touchCursor ? touchCursor.y : cy;
    cursor.style.transition =
      directTouch && !touchFeedback && !reducedMotion.matches
        ? "opacity 120ms ease-out"
        : "none";
    for (const el of [image, video]) {
      el.style.width = r.width + "px";
      el.style.height = r.height + "px";
      el.style.left = r.x + "px";
      el.style.top = r.y + "px";
    }
    clipNetworkStatus(r);
    paintBackground();
    if (remoteCursor) {
      cursor.style.width = remoteCursor.width + "px";
      cursor.style.height = remoteCursor.height + "px";
      cursor.style.border = "0";
      cursor.style.borderRadius = "0";
      cursor.style.transform = "none";
      cursor.style.left = r.x + cursorX * r.width - remoteCursor.hotX + "px";
      cursor.style.top = r.y + cursorY * r.height - remoteCursor.hotY + "px";
      cursor.style.display = "block";
      cursor.style.opacity = (
        directTouch
          ? touchFeedback
          : remoteCursor.visible ||
            (control && (mode === "pointer" || nativeTouchpad) && localCursorAwake)
      )
        ? "1"
        : "0";
    } else {
      cursor.style.opacity = (directTouch ? !touchFeedback : false)
        ? "0"
        : "1";
      cursor.style.width = "18px";
      cursor.style.height = "18px";
      cursor.style.border = "2px solid var(--foreground)";
      cursor.style.borderRadius = "50%";
      cursor.style.transform = "translate(-50%,-50%)";
      cursor.style.left = r.x + cursorX * r.width + "px";
      cursor.style.top = r.y + cursorY * r.height + "px";
      cursor.style.display =
        !config.desktop && control && (mode === "pointer" || mode === "touch")
          ? "block"
          : "none";
    }
    if (config.desktop || hardwareCursor) {
      cursor.style.display = "none";
      const shape = remoteCursor?.visible ? remoteCursor.shape : undefined;
      stage.style.cursor =
        control &&
        [
          "default",
          "text",
          "vertical-text",
          "pointer",
          "crosshair",
          "grab",
          "grabbing",
          "ew-resize",
          "ns-resize",
          "nwse-resize",
          "nesw-resize",
          "move",
          "not-allowed",
          "copy",
          "alias",
          "wait",
          "progress",
          "help",
        ].includes(shape)
          ? shape
          : "default";
    } else if (androidHardwareInput) stage.style.cursor = "default";
  }
  function validCursor(v) {
    return (
      !!v &&
      typeof v === "object" &&
      typeof v.visible === "boolean" &&
      [v.x, v.y, v.width, v.height, v.hotX, v.hotY].every(Number.isFinite) &&
      v.x >= 0 &&
      v.x <= 1 &&
      v.y >= 0 &&
      v.y <= 1 &&
      v.width > 0 &&
      v.width <= 256 &&
      v.height > 0 &&
      v.height <= 256 &&
      v.hotX >= 0 &&
      v.hotX <= v.width &&
      v.hotY >= 0 &&
      v.hotY <= v.height &&
      typeof v.png === "string" &&
      v.png.length <= 65536 &&
      /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(v.png)
    );
  }
  function receiveCursor(value) {
    if (value === null) {
      if (remoteCursor) {
        remoteCursor = { ...remoteCursor, visible: false };
        render();
      }
      return;
    }
    if (!validCursor(value)) return;
    if (!remoteCursor || remoteCursor.png !== value.png)
      cursorImage.src = "data:image/png;base64," + value.png;
    const nativeOwnsCursor = nativeTouchpad &&
      (nativeTouchpad.down ||
        performance.now() - Math.max(lastLocalMove, nativeTouchpad.endedAt ?? 0) <= 200);
    if (
      !control ||
      (!hardwareCursor && !nativeOwnsCursor && (!remoteCursor || mode !== "pointer" ||
        (!pointers.size && performance.now() - lastLocalMove > 200)))
    ) {
      cx = value.x;
      cy = value.y;
      nativeTouchpad = null;
    }
    if (value.visible) localCursorAwake = false;
    remoteCursor = value;
    render();
  }
  function resetCursor() {
    clearTimeout(touchCursorTimer);
    touchCursorVisible = false;
    touchCursor = null;
    localCursorAwake = false;
    remoteCursor = null;
    cursorImage.removeAttribute("src");
    render();
  }
  function queue(event) {
    if (!control) return;
    if (androidHardwareInput && event.kind === "release") forgetKeys();
    if (!pending.length) pendingSince = performance.now();
    if (event.kind === "move" && (mode === "pointer" || nativeTouchpad)) localCursorAwake = true;
    if (event.kind === "key" || event.kind === "text") {
      localCursorAwake = false;
      render();
    }
    if (event.kind === "move" || event.kind === "button")
      lastLocalMove = performance.now();
    const tail = pending[pending.length - 1];
    if (event.kind === "move" && tail?.kind === "move")
      pending[pending.length - 1] = event;
    else if (
      event.kind === "touch" &&
      tail?.kind === "touch" &&
      onlyMoves(tail) &&
      onlyMoves(event) &&
      tail.touches.map((t) => t.id).join() === event.touches.map((t) => t.id).join()
    )
      pending[pending.length - 1] = event;
    else if (event.kind === "scroll" && tail?.kind === "scroll") {
      tail.dx = Math.max(-2000, Math.min(2000, tail.dx + event.dx));
      tail.dy = Math.max(-2000, Math.min(2000, tail.dy + event.dy));
    } else pending.push(event);
    scheduleInput();
    if (pending.length > 64) {
      if (androidHardwareInput) forgetKeys();
      pending = [{ kind: "release" }];
      control = false;
      post({ type: "inputOverflow" });
    }
  }
  let tapRelease = null;
  function flush() {
    if (!pending.length || hostPaste || actionInFlight) return;
    if (inputGateUntil) {
      if (performance.now() < inputGateUntil) return;
      inputGateUntil = 0;
      pendingSince = performance.now();
    }
    if (performance.now() - pendingSince >= 2000) {
      pending = [];
      control = false;
      release();
      updateMouseButtons();
      post({ type: "inputOverflow" });
      return;
    }
    if (sending) return;
    const pasteAt = pending.findIndex((event) =>
      event.kind === "hostPaste" || event.kind === "hardwareAction");
    if (pasteAt === 0) {
      if (pending[0].kind === "hardwareAction") {
        actionInFlight = pending.shift();
        const { id, action, dragging, x, y } = actionInFlight;
        post({ type: "hardwareAction", epoch, id, action, dragging, x, y, sequence: seq });
        actionTimeout = setTimeout(() => {
          if (actionInFlight?.id !== id) return;
          release();
          if (dragging) post({ type: "inputOverflow" });
        }, 8000);
        return;
      }
      hostPaste = pending.shift();
      post({ type: "clipboardIntent", action: "paste", pasteId: hostPaste.id });
      return;
    }
    const direct = !pasteOnHost && pc?.connectionState === "connected" && dc?.readyState === "open";
    if (direct && dc.bufferedAmount >= 16384) return;
    if (androidHardwareInput && !direct && relayDelay > 45 &&
        performance.now() - lastBatchAt < Math.min(80, relayDelay * 0.75) &&
        pending.every((item) => item.kind === "move" || item.kind === "scroll")) {
      scheduleInput();
      return;
    }
    lastBatchAt = performance.now();
    const events = pending.splice(0, pasteAt < 0 ? 64 : Math.min(64, pasteAt)),
      sequence = ++seq;
    const fieldTap = tapRelease !== null && events.at(-1) === tapRelease;
    if (fieldTap) tapRelease = null;
    if (direct) {
      try {
        dc.send(JSON.stringify({ sequence, events }));
        if (fieldTap) post({ type: "fieldTap", sequence });
      } catch {
        pending = [];
        control = false;
        release();
        post({ type: "inputOverflow" });
      }
    } else {
      sending = true;
      post({ type: "input", sequence, events, ...(fieldTap ? { fieldTap: true } : {}) });
    }
  }
  const inputTimer = setInterval(() => {
    if (wheelY?.moved && !sending) {
      const offset = Math.max(-24, Math.min(24, wheelY.y - wheelY.start));
      if (Math.abs(offset) > 4)
        scrollMouse(Math.sign(offset) * (Math.abs(offset) - 4) * 1.5);
    }
    flush();
  }, 33);
  cleanups.push(() => clearInterval(inputTimer));
  function release() {
    transferPointer = null;
    if (actionInFlight || pending.some((item) => item.kind === "hardwareAction")) {
      if (actionInFlight) post({ type: "hardwareCancel", id: actionInFlight.id });
      cancelAction();
      pending = [];
    }
    deviceContacts.clear();
    nativeTouchpad = null;
    const capturedMouse = hardwareMouse;
    hardwareMouse = null;
    if (capturedMouse && stage.hasPointerCapture?.(capturedMouse.id))
      stage.releasePointerCapture(capturedMouse.id);
    if (androidHardwareInput) wheelRestX = wheelRestY = 0;
    stopEdgePan();
    desktopPan = null;
    clearTimeout(hold);
    if (gestureFrame !== null) cancelAnimationFrame(gestureFrame);
    gestureFrame = null;
    if (inputGateUntil) {
      inputGateUntil = 0;
      pending = [];
    }
    if (hostPaste || pending.some((event) => event.kind === "hostPaste")) {
      pending = [];
      if (hostPaste) hostPaste.modifiers = [];
      forgetKeys();
    }
    if (control) {
      queue({ kind: "release" });
      flush();
    } else if (androidHardwareInput) forgetKeys();
    heldMouse.clear();
    resetWheel();
    updateMouseButtons();
    drag = false;
    pointers.clear();
    start = null;
    last = null;
    multi = null;
  }
  function updateMouseButtons() {
    mouseButtons.style.display =
      showMouseButtons && control && !nativeMouseControls ? "block" : "none";
    for (const [name, button] of [
      ["left", 0],
      ["right", 2],
    ])
      find("mouse-" + name).setAttribute(
        "aria-pressed",
        String(heldMouse.has(button)),
      );
  }
  for (const [name, button] of [
    ["left", 0],
    ["right", 2],
  ]) {
    const el = find("mouse-" + name);
    let pressPoint = null;
    listenMouse(el, "pointerdown", (e) => {
      e.preventDefault();
      if (!control || !showMouseButtons || ignoresMouseControl(e) || heldMouse.has(button))
        return;
      clearTimeout(hold);
      if (!e.nativeInput) el.setPointerCapture(e.pointerId);
      heldMouse.set(button, e.pointerId);
      if (!buttonDownOutsideControls(button)) {
        pressPoint = { x: cx, y: cy };
        queue({ kind: "button", button, down: true, x: cx, y: cy });
      }
      flush();
      updateMouseButtons();
    });
    const up = (e) => {
      e.preventDefault();
      if (heldMouse.get(button) !== e.pointerId) return;
      heldMouse.delete(button);
      const up = { kind: "button", button, down: false, x: cx, y: cy };
      if (!buttonDownOutsideControls(button)) {
        if (!config.desktop && button === 0 && e.type === "pointerup" &&
            pressPoint?.x === cx && pressPoint?.y === cy) tapRelease = up;
        queue(up);
      }
      pressPoint = null;
      flush();
      updateMouseButtons();
    };
    listenMouse(el, "pointerup", up);
    listenMouse(el, "pointercancel", up);
    listenMouse(el, "lostpointercapture", up);
    listenMouse(el, "click", (e) => {
      if (e.detail === 0 && control && showMouseButtons && !ignoresMouseControl(e)) {
        click(button);
        flush();
      }
    });
  }
  const scrollMouse = (dy) => {
    if (control && showMouseButtons && Number.isFinite(dy)) {
      queue({ kind: "scroll", dx: 0, dy: Math.max(-2000, Math.min(2000, dy)) });
    }
  };
  listenMouse(wheel, "pointerdown", (e) => {
    e.preventDefault();
    if (!control || !showMouseButtons || ignoresMouseControl(e) || wheelY) return;
    if (!e.nativeInput) wheel.setPointerCapture(e.pointerId);
    wheelY = { id: e.pointerId, y: e.clientY, start: e.clientY, moved: false };
  });
  listenMouse(wheel, "pointermove", (e) => {
    if (!wheelY || wheelY.id !== e.pointerId) return;
    e.preventDefault();
    wheelGrip.style.transform =
      "translateY(" +
      Math.max(-24, Math.min(24, e.clientY - wheelY.start)) +
      "px)";
    wheelY.y = e.clientY;
    if (Math.abs(e.clientY - wheelY.start) > 4) wheelY.moved = true;
  });
  listenMouse(wheel, "pointerup", (e) => {
    if (!wheelY || wheelY.id !== e.pointerId) return;
    e.preventDefault();
    if (!wheelY.moved && control && showMouseButtons) {
      click(1);
      flush();
    }
    resetWheel();
  });
  const cancelWheel = (e) => {
    if (wheelY?.id === e.pointerId) resetWheel();
  };
  listenMouse(wheel, "pointercancel", cancelWheel);
  listenMouse(wheel, "lostpointercapture", cancelWheel);
  listenMouse(wheel, "click", (e) => {
    if (e.detail === 0 && control && showMouseButtons && !ignoresMouseControl(e)) {
      click(1);
      flush();
    }
  });
  listenMouse(wheel, "keydown", (e) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      scrollMouse(e.key === "ArrowUp" ? -120 : 120);
    }
  });
  function insideDesktop(p, r = layout()) {
    return (
      p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height
    );
  }
  function point(p, constrain = true, r = layout()) {
    const x = (p.x - r.x) / r.width, y = (p.y - r.y) / r.height;
    return { x: constrain ? clamp(x) : x, y: constrain ? clamp(y) : y };
  }
  function onlyMoves(event) {
    return event.touches.every((t) => t.phase === "moved" || t.phase === "stationary");
  }
  function deviceTouchInput(e) {
    e.preventDefault();
    if (!control) return;
    const local = config.desktop ? desktopPoint(e) : { x: e.clientX, y: e.clientY };
    const contact = deviceContacts.get(e.pointerId);
    let edge;
    if (e.type === "pointerdown") {
      if (contact || deviceContacts.size >= deviceTouchMax || !insideDesktop(local)) return;
      if (!e.nativeInput) stage.setPointerCapture(e.pointerId);
      let id = 0;
      const used = new Set([...deviceContacts.values()].map((c) => c.id));
      while (used.has(id)) id++;
      const p = point(local);
      deviceContacts.set(e.pointerId, { id, x: p.x, y: p.y, phase: "began" });
      if (deviceContacts.size === 1) {
        const r = layout(),
          band = Math.max(12, Math.min(28, Math.min(r.width, r.height) * 0.04));
        const near = {
          bottom: r.y + r.height - local.y,
          top: local.y - r.y,
          left: local.x - r.x,
          right: r.x + r.width - local.x,
        };
        edge = Object.keys(near)
          .filter((key) => near[key] <= band)
          .sort((a, b) => near[a] - near[b])[0];
      }
    } else if (!contact) return;
    else if (e.type === "pointermove") {
      const p = point(local);
      if (Math.abs(p.x - contact.x) < 0.0005 && Math.abs(p.y - contact.y) < 0.0005) return;
      contact.x = p.x;
      contact.y = p.y;
      contact.phase = "moved";
    } else {
      if (e.type === "pointerup") {
        const p = point(local);
        contact.x = p.x;
        contact.y = p.y;
      }
      contact.phase = e.type === "pointerup" ? "ended" : "cancelled";
    }
    const touches = [...deviceContacts.values()].map(({ id, x, y, phase }) => ({ id, x, y, phase }));
    queue({ kind: "touch", touches, ...(edge ? { edge } : {}) });
    for (const [pointerId, item] of deviceContacts) {
      if (item.phase === "ended" || item.phase === "cancelled") deviceContacts.delete(pointerId);
      else item.phase = "stationary";
    }
    flush();
  }
  const desktopPoint = (e) => {
    const bounds = stage.getBoundingClientRect();
    return { x: e.clientX - bounds.left, y: e.clientY - bounds.top };
  };
  function hardwareMousePoint(e, constrain) {
    return localMousePoint(desktopPoint(e), constrain);
  }
  function localMousePoint(p, constrain) {
    const picture = shown ?? layout();
    const viewportY = usesViewportInsets() ? viewportTop() : 0;
    const left = Math.max(viewportLeft(), picture.x),
      top = Math.max(viewportY, picture.y),
      right = Math.min(viewportLeft() + viewportWidth(), picture.x + picture.width),
      bottom = Math.min(viewportY + viewportHeight(), picture.y + picture.height);
    if (left >= right || top >= bottom) return null;
    if (!constrain && (p.x < left || p.x > right || p.y < top || p.y > bottom))
      return null;
    return point(
      { x: bounded(p.x, left, right), y: bounded(p.y, top, bottom) },
      true,
      picture,
    );
  }
  function useHardwareCursor(p) {
    cx = p.x;
    cy = p.y;
    if (hardwareCursor) return;
    hardwareCursor = true;
    clearTimeout(touchCursorTimer);
    touchCursor = null;
    touchCursorVisible = false;
    render();
  }
  function useTouchCursor() {
    revealOnTouch = false;
    reportHardware("touch");
    if (!hardwareCursor || hardwareMouse) return;
    hardwareCursor = false;
    wheelRestX = wheelRestY = 0;
    render();
  }
  function queueHardwarePointer(event, local = hardwareMouse?.local) {
    if (transferPointer && local) transferPointer.set(event, local);
    queue(event);
  }
  function updateHardwareButtons(buttons, p) {
    const changed = hardwareMouse.buttons ^ buttons;
    hardwareMouse.buttons = buttons;
    let sent = false;
    for (const [button, bit] of hardwareMouseBits.entries()) {
      if (!(changed & bit) || heldMouse.has(button) || (button === 0 && drag)) continue;
      queueHardwarePointer({ kind: "button", button, down: Boolean(buttons & bit), x: p.x, y: p.y });
      sent = true;
    }
    return sent;
  }
  function handleHardwareMouse(e) {
    const first = e.type === "pointerdown";
    if (first) e.preventDefault();
    if (!control || !hardwareInputEnabled || pointers.size || (hardwareMouse && hardwareMouse.id !== e.pointerId))
      return;
    if (e.type === "pointermove" && !e.buttons && !hardwareMouse) {
      if (heldMouse.size || wheelY) return;
      const local = desktopPoint(e);
      const nearRight = activity === "edge" ? Math.max(84, toolbarWidth + 8) : 24;
      const nearBottom = activity === "edge" ? Math.max(84, viewportBottom() + 8) : 24;
      reportHardware(local.x >= stage.clientWidth - nearRight || local.y >= stage.clientHeight - nearBottom
        ? "edge" : "mouse");
    }
    if (e.button === 3 || e.button === 4) {
      e.preventDefault();
      if (e.type !== "pointerup" && e.buttons & (e.button === 3 ? 8 : 16) &&
          hardwareMousePoint(e, Boolean(hardwareMouse))) sideButton(e.button);
      if (!hardwareMouse || e.buttons & 7) return;
    }
    if (!hardwareMouse && !first && (e.type !== "pointermove" || e.buttons)) return;
    const local = desktopPoint(e);
    const p = localMousePoint(local, Boolean(hardwareMouse));
    if (!p) {
      wheelRestX = wheelRestY = 0;
      if (e.type === "pointerup") cancelHardwareMouse(e);
      return;
    }
    if (first) {
      const bit = hardwareMouseBits[e.button];
      if (hardwareMouse || !bit || !(e.buttons & bit)) return;
      focusHardwareSurface();
      stage.setPointerCapture(e.pointerId);
      hardwareMouse = { id: e.pointerId, buttons: 0, point: p };
    }
    useHardwareCursor(p);
    if (!hardwareMouse) {
      queueHardwarePointer({ kind: "move", x: p.x, y: p.y }, local);
      return;
    }
    const ended = e.type === "pointerup" || e.buttons === 0;
    const buttons = first ? hardwareMouseBits[e.button] : e.buttons & 7;
    hardwareMouse.point = p;
    hardwareMouse.local = local;
    const sent = updateHardwareButtons(ended ? 0 : buttons, p);
    if (!ended && (buttons & 1) && !transferPointer) {
      const top = usesViewportInsets() ? viewportTop() : 0;
      trackEdgePointer({
        x: bounded(local.x, viewportLeft(), viewportLeft() + viewportWidth()),
        y: bounded(local.y, top, top + viewportHeight()),
      }, shown ?? layout());
    } else stopEdgePan();
    if (!sent) queueHardwarePointer({ kind: "move", x: p.x, y: p.y });
    if (ended) hardwareMouse = null;
    if (first || ended || sent) flush();
  }
  function cancelHardwareMouse(e) {
    if (!hardwareMouse || hardwareMouse.id !== e.pointerId) return;
    stopEdgePan();
    updateHardwareButtons(0, hardwareMouse.point);
    hardwareMouse = null;
    wheelRestX = wheelRestY = 0;
    flush();
  }
  let wheelAim = null;
  function aimHardwareWheel(p) {
    const tail = pending.at(-1);
    const redundantHover = tail?.kind === "move" && tail.x === p.x && tail.y === p.y &&
      !hardwareMouse && !heldMouse.size && !drag;
    const scrollIndex = redundantHover ? -2 : -1;
    if (wheelAim && pending.at(scrollIndex)?.kind === "scroll" &&
        pending.at(scrollIndex - 1) === wheelAim) {
      const picture = shown ?? layout();
      const drift = Math.hypot((p.x - wheelAim.x) * picture.width, (p.y - wheelAim.y) * picture.height);
      if (drift <= 2) {
        if (redundantHover) pending.pop();
        return;
      }
    }
    wheelAim = { kind: "move", x: p.x, y: p.y };
    queue(wheelAim);
  }
  function stopEdgePan() {
    if (edgeFrame !== null) cancelAnimationFrame(edgeFrame);
    edgeFrame = null;
    edgePointer = null;
  }
  function edgePanTick(now) {
    edgeFrame = null;
    if (!edgePointer || desktopPan || !epoch) return;
    const r = layout(),
      vw = viewportWidth(),
      vh = viewportHeight();
    const p = edgePointer;
    const dt = Math.min(32, Math.max(0, now - edgeTime)) / 1000;
    edgeTime = now;
    if (dt === 0) {
      edgeFrame = requestAnimationFrame(edgePanTick);
      return;
    }
    const velocity = (position, extent) => {
      const band = Math.min(28, extent / 4);
      return position < band
        ? -(1 - position / band)
        : position > extent - band
          ? (position - extent + band) / band
          : 0;
    };
    const x =
      r.width > vw
        ? bounded(
            r.x - velocity(p.x - viewportLeft(), vw) * 720 * dt,
            viewportLeft() + vw - r.width,
            viewportLeft(),
          )
        : r.x;
    const top = usesViewportInsets() ? viewportTop() : 0;
    const y =
      r.height > vh
        ? bounded(r.y - velocity(p.y - top, vh) * 720 * dt, top + vh - r.height, top)
        : r.y;
    if (Math.abs(x - r.x) < 0.001 && Math.abs(y - r.y) < 0.001) return;
    stopPanAnimation();
    manualViewMoved = true;
    place(x, y, r);
    if (control) {
      const next = point(p);
      if (hardwareMouse) hardwareMouse.point = next;
      cx = next.x;
      cy = next.y;
      queue({ kind: "move", x: cx, y: cy });
    }
    render();
    edgeFrame = requestAnimationFrame(edgePanTick);
  }
  function trackEdgePointer(p, picture) {
    const top = usesViewportInsets() ? viewportTop() : 0;
    if (
      !epoch ||
      desktopPan ||
      p.x < viewportLeft() ||
      p.x > viewportLeft() + viewportWidth() ||
      p.y < top ||
      p.y > top + viewportHeight() ||
      !insideDesktop(p, picture)
    ) {
      stopEdgePan();
      return;
    }
    edgePointer = p;
    if (edgeFrame === null) {
      edgeTime = performance.now();
      edgeFrame = requestAnimationFrame(edgePanTick);
    }
  }
  listen(stage, "pointerleave", stopEdgePan);
  function mouse(e, down) {
    if (!control || ![0, 1, 2].includes(e.button)) return;
    const local = desktopPoint(e);
    if (down && !insideDesktop(local)) return;
    const p = point(local);
    cx = p.x;
    cy = p.y;
    if (down) {
      showKeyboard(true);
      stage.setPointerCapture(e.pointerId);
      heldMouse.set(e.button, e.pointerId);
    } else if (!heldMouse.delete(e.button)) return;
    queue({ kind: "button", button: e.button, down, x: cx, y: cy });
    flush();
    render();
  }
  function click(button = 0) {
    if (hardwareButtonDown(button)) return;
    useTouchCursor();
    if (control && mode === "touch") {
      clearTimeout(touchCursorTimer);
      touchCursor = { x: cx, y: cy };
      touchCursorVisible = true;
      render();
      touchCursorTimer = setTimeout(() => {
        touchCursorVisible = false;
        render();
      }, 450);
    }
    queue({ kind: "button", button, down: true, x: cx, y: cy });
    const up = { kind: "button", button, down: false, x: cx, y: cy };
    if (!config.desktop && control && button === 0) tapRelease = up;
    queue(up);
  }
  function endTouchDrag() {
    if (!drag) return;
    if (!hardwareButtonDown(0) && (!androidHardwareInput || !heldMouse.has(0)))
      queue({ kind: "button", button: 0, down: false, x: cx, y: cy });
    drag = false;
  }
  function pan(dx, dy) {
    if (touchAtFit()) return;
    manualViewMoved = true;
    cursorNeedsEntry = true;
    stopPanAnimation();
    const r = layout(),
      b = panBounds(r);
    place(
      rubber(rubber(r.x, b.minX, b.maxX, true) + dx, b.minX, b.maxX),
      rubber(rubber(r.y, b.minY, b.maxY, true) + dy, b.minY, b.maxY),
      r,
    );
    render();
  }
  function pair() {
    const [a, b] = [...pointers.values()];
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      d: Math.hypot(a.x - b.x, a.y - b.y),
    };
  }
  function beginPair() {
    const p = pair();
    multi = {
      ...p,
      lastX: p.x,
      lastY: p.y,
      zoom,
      anchor: point(p, false),
      kind: null,
    };
  }
  function movePair() {
    gestureFrame = null;
    if (pointers.size < 2 || !multi) return;
    const next = pair(),
      span = Math.abs(next.d - multi.d),
      travel = Math.hypot(next.x - multi.x, next.y - multi.y);
    if (multi.kind !== "pinch") {
      const pinchSlop = Math.max(6, Math.min(12, multi.d * 0.04));
      if (span >= pinchSlop && span > travel * 0.65) {
        if (!multi.candidate)
          multi.candidate = {
            at: Date.now(),
            d: next.d,
            zoom,
            anchor: point(next, false),
          };
        if (Date.now() - multi.candidate.at >= 40) {
          if (multi.kind === "scroll") {
            multi.d = multi.candidate.d;
            multi.zoom = multi.candidate.zoom;
            multi.anchor = multi.candidate.anchor;
          }
          multi.kind = "pinch";
          multi.candidate = null;
        } else {
          gestureFrame = requestAnimationFrame(movePair);
          return;
        }
      } else {
        multi.candidate = null;
        if (!multi.kind && travel > 8 && travel > span) {
          multi.kind = "scroll";
          multi.restX = 0;
          multi.restY = 0;
          multi.aimed = mode !== "touch";
        }
      }
    }
    if (multi.kind === "pinch") {
      manualViewMoved = true;
      cursorNeedsEntry = true;
      const { maxZoom } = layout();
      const requestedZoom = Math.max(
        0.1,
        Math.min(
          maxZoom,
          (Math.min(maxZoom, multi.zoom) * next.d) / Math.max(1, multi.d),
        ),
      );
      if (touchAtFit() && requestedZoom > 1) {
        zoom = 1;
        multi.anchor = point(next, false);
      }
      zoom = requestedZoom;
      const r = layout();
      fx =
        multi.anchor.x +
        (viewportLeft() + viewportWidth() / 2 - next.x) / r.width;
      fy =
        multi.anchor.y +
        (viewportHeight() / 2 + verticalOffset(r.height) - next.y) / r.height;
      if (!config.desktop && mode === "touch" && zoom > 1) {
        const range = multi.zoom > 1 ? Math.min(0.2, multi.zoom - 1) : 0.2;
        const weight = Math.min(1, (zoom - 1) / range);
        fx = 0.5 + (fx - 0.5) * weight;
        fy = 0.5 + (fy - 0.5) * weight;
      }
      const moved = layout(),
        b = panBounds(moved);
      place(
        rubber(moved.x, b.minX, b.maxX),
        rubber(moved.y, b.minY, b.maxY),
        moved,
      );
    } else if (multi.kind === "scroll") {
      const dx = next.x - multi.lastX,
        dy = next.y - multi.lastY;
      if (control && mode !== "pan") {
        if (!multi.aimed && insideDesktop(next)) {
          const p = point(next);
          cx = p.x;
          cy = p.y;
          queue({ kind: "move", x: cx, y: cy });
          multi.aimed = true;
        }
        const sx = multi.restX - dx,
          sy = multi.restY - dy,
          wx = Math.trunc(sx),
          wy = Math.trunc(sy);
        multi.restX = sx - wx;
        multi.restY = sy - wy;
        if (multi.aimed && (wx || wy))
          queue({
            kind: "scroll",
            dx: Math.max(-2000, Math.min(2000, wx)),
            dy: Math.max(-2000, Math.min(2000, wy)),
          });
      } else pan(dx, dy);
    }
    if (multi.kind) {
      multi.lastX = next.x;
      multi.lastY = next.y;
    }
    render();
  }
  listen(stage, "pointerdown", (e) => {
    if (deviceTouch) return deviceTouchInput(e);
    if (hardwareMouseEvent(e)) return handleHardwareMouse(e);
    if (config.desktop) {
      e.preventDefault();
      if (
        e.button === 1 &&
        (layout().width > viewportWidth() || layout().height > viewportHeight())
      ) {
        stopEdgePan();
        stopPanAnimation();
        desktopPan = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          start: e,
          moved: false,
        };
        stage.setPointerCapture(e.pointerId);
        return;
      }
      mouse(e, true);
      return;
    }
    e.preventDefault();
    if (androidHardwareInput && control && (!hardwareInputEnabled || hardwareMouse)) return;
    const revealing = revealOnTouch && e.pointerType !== "pen" && !pointers.size &&
      !heldMouse.size && !wheelY;
    useTouchCursor();
    if (!pointers.size) focusHardwareSurface();
    stopPanAnimation();
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      cursorNeedsEntry = true;
      start = { x: e.clientX, y: e.clientY, revealing };
      last = start;
      moved = false;
      if (revealing) return;
      hold = setTimeout(() => {
        if (
          control &&
          mode !== "pan" &&
          !moved &&
          pointers.size === 1 &&
          !heldMouse.size &&
          !hardwareMouse?.buttons &&
          (mode !== "touch" || insideDesktop(start))
        ) {
          if (mode === "touch") {
            const p = point(start);
            cx = p.x;
            cy = p.y;
          }
          queue({ kind: "button", button: 0, down: true, x: cx, y: cy });
          drag = true;
        }
      }, 400);
    } else {
      clearTimeout(hold);
      if (drag && !androidHardwareInput) queue({ kind: "release" });
      else endTouchDrag();
      drag = false;
      start = null;
      if (pointers.size === 2 || !androidHardwareInput) beginPair();
    }
  });
  listen(stage, "pointermove", (e) => {
    if (deviceTouch) return deviceTouchInput(e);
    if (hardwareMouseEvent(e)) return handleHardwareMouse(e);
    if (config.desktop) {
      if (desktopPan?.id === e.pointerId) {
        const dx = e.clientX - desktopPan.x,
          dy = e.clientY - desktopPan.y;
        if (!desktopPan.moved && Math.hypot(dx, dy) < 3) return;
        desktopPan.moved = true;
        desktopPan.x = e.clientX;
        desktopPan.y = e.clientY;
        pan(dx, dy);
        return;
      }
      const local = desktopPoint(e);
      const picture = shown ?? layout();
      trackEdgePointer(local, picture);
      if (!control) return;
      if (!heldMouse.size && !insideDesktop(local, picture)) return;
      const p = point(local, true, picture);
      cx = p.x;
      cy = p.y;
      queue({ kind: "move", x: cx, y: cy });
      return;
    }
    if (!pointers.has(e.pointerId)) return;
    e.preventDefault();
    useTouchCursor();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2) {
      if (gestureFrame === null) gestureFrame = requestAnimationFrame(movePair);
      return;
    }
    moveSingle(e);
  });
  function moveSingle(e) {
    if (!start || !last) return;
    if ((start.revealing || start.panning) && !drag && !moved &&
        Math.hypot(e.clientX - start.x, e.clientY - start.y) <= 6) return;
    const now = { x: e.clientX, y: e.clientY },
      dx = now.x - last.x,
      dy = now.y - last.y;
    last = now;
    if (Math.hypot(now.x - start.x, now.y - start.y) > 6) {
      moved = true;
      clearTimeout(hold);
    }
    if (
      start.panning ||
      !control ||
      mode === "pan" ||
      (mode === "touch" && !drag && !heldMouse.size)
    ) {
      pan(dx, dy);
      return;
    }
    if (mode === "pointer") {
      moveTouchpad(dx, dy);
    } else {
      const p = point(now);
      cx = p.x;
      cy = p.y;
    }
    queue({ kind: "move", x: cx, y: cy });
    render();
  }
  function isExtraContact(id) {
    return androidHardwareInput && pointers.size > 2 &&
      ![...pointers.keys()].slice(0, 2).includes(id);
  }
  function resumeTouchGesture() {
    start = last = null;
    if (!pointers.size) multi = null;
    else if (androidHardwareInput && pointers.size >= 2) beginPair();
    else if (androidHardwareInput && multi?.kind === "pinch") {
      last = pointers.values().next().value;
      start = { ...last, panning: true };
      moved = false;
    }
  }
  function up(e) {
    if (deviceTouch) return deviceTouchInput(e);
    if (hardwareMouseEvent(e)) return handleHardwareMouse(e);
    if (config.desktop) {
      if (desktopPan?.id === e.pointerId) {
        const gesture = desktopPan;
        desktopPan = null;
        if (gesture.moved) settlePan();
        else {
          mouse(gesture.start, true);
          mouse(e, false);
        }
        return;
      }
      mouse(e, false);
      return;
    }
    if (!pointers.has(e.pointerId)) return;
    clearTimeout(hold);
    if (isExtraContact(e.pointerId)) {
      pointers.delete(e.pointerId);
      return;
    }
    if (pointers.size >= 2 && multi) {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (gestureFrame !== null) cancelAnimationFrame(gestureFrame);
      movePair();
      if (gestureFrame !== null) cancelAnimationFrame(gestureFrame);
      gestureFrame = null;
    } else if (androidHardwareInput && start && last &&
        (e.clientX !== last.x || e.clientY !== last.y) &&
        (drag || moved || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 6)) {
      moveSingle(e);
    }
    pointers.delete(e.pointerId);
    if (drag) endTouchDrag();
    else if (
      start &&
      !start.revealing &&
      !start.panning &&
      !moved &&
      control &&
      mode !== "pan" &&
      !heldMouse.size &&
      !hardwareMouse?.buttons &&
      e.type === "pointerup" &&
      (mode !== "touch" || insideDesktop({ x: e.clientX, y: e.clientY }))
    ) {
      if (mode === "touch") {
        const p = point({ x: e.clientX, y: e.clientY });
        cx = p.x;
        cy = p.y;
      }
      click();
    }
    const endedPinch = multi?.kind === "pinch";
    resumeTouchGesture();
    render();
    if (!pointers.size && manualViewMoved) settlePan(true, endedPinch);
  }
  listen(stage, "pointerup", up);
  function cancelTouchGesture(e) {
    const extra = isExtraContact(e.pointerId);
    if (!pointers.delete(e.pointerId) || extra) return;
    clearTimeout(hold);
    if (gestureFrame !== null) cancelAnimationFrame(gestureFrame);
    gestureFrame = null;
    endTouchDrag();
    resumeTouchGesture();
    if (!pointers.size) settlePan();
  }
  listen(stage, "pointercancel", (e) => {
    if (deviceTouch) return deviceTouchInput(e);
    if (hardwareMouseEvent(e) || (hardwareMouse && hardwareMouse.id === e.pointerId))
      return cancelHardwareMouse(e);
    if (androidHardwareInput) return cancelTouchGesture(e);
    release();
    settlePan();
  });
  listen(stage, "lostpointercapture", (e) => {
    if (hardwareMouseEvent(e) || (hardwareMouse && hardwareMouse.id === e.pointerId))
      return cancelHardwareMouse(e);
    if (androidHardwareInput && !deviceTouch) return cancelTouchGesture(e);
    desktopPan = null;
    if (config.desktop && heldMouse.size) release();
  });
  if (config.desktop || androidHardwareInput)
    listen(
      stage,
      "wheel",
      (e) => {
        if (config.desktop) e.preventDefault();
        const p = androidHardwareInput && control && hardwareInputEnabled && !deviceTouch && !pointers.size
          ? hardwareMousePoint(e, false)
          : null;
        if (!control || (androidHardwareInput && !p)) {
          wheelRestX = wheelRestY = 0;
          return;
        }
        if (!Number.isFinite(e.deltaX) || !Number.isFinite(e.deltaY)) return;
        if (p) {
          e.preventDefault();
          useHardwareCursor(p);
          if (e.ctrlKey && !hardwareKeys.has("ControlLeft") && !hardwareMouse && e.deltaMode === 0) {
            stopPanAnimation();
            const local = desktopPoint(e);
            zoom = bounded(zoom * Math.exp(-e.deltaY / 300), 1, layout().maxZoom);
            const r = layout();
            place(local.x - p.x * r.width, local.y - p.y * r.height, r);
            manualViewMoved = true;
            render();
            return;
          }
        }
        const factor = (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1) *
          (peripherals.speed ?? 1) * (peripherals.reverse ? -1 : 1);
        const sideways = p && e.shiftKey && !e.deltaX;
        const sx = wheelRestX + (sideways ? e.deltaY : e.deltaX) * factor,
          sy = wheelRestY + (sideways ? 0 : e.deltaY) * factor,
          wx = Math.trunc(sx) || 0,
          wy = Math.trunc(sy) || 0;
        wheelRestX = sx - wx;
        wheelRestY = sy - wy;
        if (!wx && !wy) return;
        if (p) aimHardwareWheel(p);
        queue({
          kind: "scroll",
          dx: Math.max(-2000, Math.min(2000, wx)),
          dy: Math.max(-2000, Math.min(2000, wy)),
        });
      },
      { passive: false },
    );
  listen(config.desktop ? stage : document, "contextmenu", (e) =>
    e.preventDefault(),
  );
  listen(stage, "selectstart", (e) => e.preventDefault());
  listen(stage, "dragstart", (e) => e.preventDefault());
  const normalizedKey = (code) =>
    /^(Shift|Control|Alt|Meta)Right$/.test(code)
      ? code.replace(/Right$/, "Left")
      : code;
  const hardwareKeys = new Set();
  const commandKeys = new Set();
  const heldModifierSides = new Set();
  const physicalKeys = new Map();
  const numpadKeys = new Map([
    ["NumpadEnter", "Enter"], ["NumpadSubtract", "Minus"], ["NumpadDivide", "Slash"],
    ["NumpadDecimal", "Period"], ["NumpadComma", "Comma"], ["NumpadEqual", "Equal"],
    ["IntlBackslash", "Backslash"],
  ]);
  const numpadSymbols = new Map([
    ["NumpadAdd", "+"], ["NumpadMultiply", "*"], ["NumpadSubtract", "-"],
    ["NumpadDivide", "/"], ["NumpadEqual", "="], ["NumpadComma", ","],
  ]);
  const numpadBySymbol = new Map([...numpadSymbols].map(([code, symbol]) => [symbol, code]));
  numpadBySymbol.set(".", "NumpadDecimal");
  const numpadByKeyCode = new Map([
    [106, "NumpadMultiply"], [107, "NumpadAdd"], [109, "NumpadSubtract"],
    [110, "NumpadDecimal"], [111, "NumpadDivide"],
  ]);
  function hardwareCode(e) {
    if (/^Numpad[0-9]$/.test(e.code) || e.code === "NumpadDecimal") {
      if (/^(Home|End|Insert|Delete|PageUp|PageDown|Arrow(Up|Down|Left|Right))$/.test(e.key))
        return e.key;
      if (e.key === "Clear") return "";
      if ((!e.key || e.key === "Unidentified") && e.getModifierState?.("NumLock") === false) {
        if (e.code === "NumpadDecimal") return "Delete";
        return ["Insert", "End", "ArrowDown", "PageDown", "ArrowLeft", "",
          "ArrowRight", "Home", "ArrowUp", "PageUp"][Number(e.code.at(-1))];
      }
      if (e.code !== "NumpadDecimal") return "Digit" + e.code.at(-1);
      if (e.key === ",") return "Comma";
    }
    return numpadKeys.get(e.code) ?? normalizedKey(e.code);
  }
  const isModifier = (code) => /^(Shift|Control|Alt|Meta)Left$/.test(code);
  function withModifiers(keys, action) {
    const prior = [...hardwareKeys].filter(isModifier);
    const change = (from, to) => {
      for (const code of from) if (!to.includes(code)) queue({ kind: "key", code, down: false });
      for (const code of to) if (!from.includes(code)) queue({ kind: "key", code, down: true });
    };
    change(prior, keys);
    action();
    change(keys, prior);
  }
  function chord(code, ...keys) {
    if (hardwareKeys.has(code)) return;
    withModifiers(keys, () => {
      queue({ kind: "key", code, down: true });
      queue({ kind: "key", code, down: false });
    });
  }
  function hardwareAction(action) {
    if (!control || !hardwareInputEnabled || deviceTouch) return;
    const navigating = action === "next" || action === "previous";
    const dragging = hardwareButtonDown(0);
    if (navigating && (!peripherals.multiple || (dragging && !peripherals.dragDisplay))) return;
    if (hardwareMouse && (!navigating || hardwareMouse.buttons !== 1)) return;
    if (navigating || (peripherals.linked && (action === "copy" || action === "paste"))) {
      if (heldMouse.size || drag || transferPointer) return;
      if (navigating && (actionInFlight || pending.some((item) => item.kind === "hardwareAction"))) return;
      stopEdgePan();
      if (dragging) transferPointer = new WeakMap();
      withModifiers([], () => queue({
        kind: "hardwareAction", id: ++hostPasteSerial, action, dragging, x: cx, y: cy,
      }));
    } else if (action === "back" || action === "forward") {
      const back = action === "back";
      if (macKeyboard) chord(back ? "BracketLeft" : "BracketRight", "MetaLeft");
      else chord(back ? "ArrowLeft" : "ArrowRight", "AltLeft");
    } else if (["copy", "paste", "undo"].includes(action)) {
      chord(action === "copy" ? "KeyC" : action === "paste" ? "KeyV" : "KeyZ",
        macKeyboard ? "MetaLeft" : "ControlLeft");
    }
    flush();
  }
  let lastSide = null;
  function sideButton(button, native = false) {
    if (pointers.size) return;
    const now = performance.now();
    if (lastSide?.button === button && lastSide.native !== native && now - lastSide.at < 120) {
      lastSide = null;
      return;
    }
    lastSide = { button, native, at: now };
    hardwareAction(button === 3 ? peripherals.back ?? "back" : peripherals.forward ?? "forward");
  }
  function handleShortcut(e) {
    if (physicalKeys.get(e.code)) return false;
    const numpadOperator = e.code === "NumpadDecimal" && (e.key === "." || e.key === ",")
      ? e.key : numpadSymbols.get(e.code);
    if (physicalKeys.get(e.code) === "" && !numpadOperator) return true;
    const consume = (run) => {
      if (!e.repeat) {
        physicalKeys.set(e.code, "");
        run();
      }
      return true;
    };
    if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && !e.getModifierState?.("AltGraph")) {
      if (peripherals.multiple && ["ArrowLeft", "ArrowRight"].includes(e.code))
        return consume(() => hardwareAction(e.code === "ArrowLeft" ? "previous" : "next"));
      if (e.code === peripherals.hotkey && peripherals.action && peripherals.action !== "off" &&
          (peripherals.multiple || !["previous", "next"].includes(peripherals.action)))
        return consume(() => hardwareAction(peripherals.action));
    }
    if (numpadOperator) {
      const modified = e.ctrlKey || e.altKey || e.metaKey;
      if (modified && numpadOperator !== "+" && numpadOperator !== "*")
        return physicalKeys.has(e.code);
      if (!e.repeat || physicalKeys.has(e.code)) {
        physicalKeys.set(e.code, "");
        if (modified) {
          const modifiers = [...hardwareKeys].filter((code) => isModifier(code) && code !== "ShiftLeft");
          chord(numpadOperator === "+" ? "Equal" : "Digit8", ...modifiers, "ShiftLeft");
        } else {
          withModifiers([], () => queue({ kind: "text", text: numpadOperator }));
        }
      }
      return true;
    }
    const translated = macKeyboard && peripherals.macShortcuts && e.ctrlKey &&
      !e.metaKey && !heldModifierSides.has("ControlRight");
    const command = macKeyboard ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (e.altKey || !(translated || command)) return false;
    if (peripherals.linked && !e.shiftKey && ["KeyC", "KeyV"].includes(e.code))
      return consume(() => hardwareAction(e.code === "KeyC" ? "copy" : "paste"));
    if (translated && /^Key[ACVXZSFYW]$/.test(e.code))
      return consume(() => chord(e.code, "MetaLeft", ...(e.shiftKey ? ["ShiftLeft"] : [])));
    return false;
  }
  function pressKey(code, physicalCode, repeat) {
    if (androidHardwareInput && isModifier(code)) {
      if (repeat) return;
      heldModifierSides.add(physicalCode);
      if (hardwareKeys.has(code)) return;
    }
    if (!hardwareKeys.has(code)) {
      if (macKeyboard && hardwareKeys.has("MetaLeft") && !isModifier(code))
        commandKeys.add(code);
      hardwareKeys.add(code);
    }
    queue({ kind: "key", code, down: true });
  }
  function releaseKey(code, send, physicalCode) {
    if (androidHardwareInput && isModifier(code)) {
      if (!heldModifierSides.delete(physicalCode)) return false;
      if (
        heldModifierSides.has(code) || heldModifierSides.has(code.replace(/Left$/, "Right"))
      )
        return send;
    }
    commandKeys.delete(code);
    if (!hardwareKeys.delete(code)) return false;
    if (code === "MetaLeft") {
      for (const held of commandKeys)
        if (hardwareKeys.delete(held) && send)
          queue({ kind: "key", code: held, down: false });
      commandKeys.clear();
    }
    if (send) queue({ kind: "key", code, down: false });
    return send;
  }
  function forgetKeys() {
    physicalKeys.clear();
    hardwareKeys.clear();
    commandKeys.clear();
    heldModifierSides.clear();
  }
  function releaseHardwareInput() {
    if (hardwareKeys.size || hardwareMouse || actionInFlight || physicalKeys.size) release();
  }
  function suspendHardwareInput() {
    if (composing) {
      composing = false;
      resetKeyboard();
    }
    if (
      !pending.length && !hardwareKeys.size && !physicalKeys.size && !hardwareMouse && !heldMouse.size && !actionInFlight &&
      !drag && !pointers.size && !deviceContacts.size && !wheelY && !nativeTouchpad?.down
    ) return;
    if (control) pending = [];
    tapRelease = null;
    release();
  }
  function queueHostPaste() {
    if (!pasteOnHost || !control) return;
    queue({ kind: "hostPaste", id: ++hostPasteSerial, modifiers: [...hardwareKeys].filter(isModifier) });
    flush();
  }
  function clipboardShortcut(e, code) {
    const chord = clipboardModifier === "meta" ? e.metaKey : e.ctrlKey;
    if (!config.desktop || e.altKey || !chord) return false;
    if (code === "KeyV" && pasteOnHost) {
      if (!e.repeat) queueHostPaste();
      return true;
    }
    if (e.repeat) return false;
    if (code === "KeyV") {
      inputGateUntil = performance.now() + 1200;
      post({ type: "clipboardIntent", action: "paste" });
    } else if (code === "KeyC" || code === "KeyX")
      post({ type: "clipboardIntent", action: "copy" });
    return false;
  }
  const androidImeKey = (e) =>
    composing || e.isComposing || e.keyCode === 229 || e.key === "Process";
  function physicalKey(e) {
    if (e.code && e.code !== "Unidentified") return e.code;
    const keypad = numpadByKeyCode.get(e.keyCode);
    if (keypad) return keypad;
    if (/^(Control|Shift|Alt|Meta)$/.test(e.key))
      return e.key + (e.location === 2 ? "Right" : "Left");
    if (/^[a-zA-Z]$/.test(e.key)) return "Key" + e.key.toUpperCase();
    if (/^[0-9]$/.test(e.key)) return (e.location === 3 ? "Numpad" : "Digit") + e.key;
    if (e.key === " ") return "Space";
    if (e.location === 3 && e.key === "Enter") return "NumpadEnter";
    if ((e.location === 3 || !e.keyCode) && numpadBySymbol.has(e.key))
      return numpadBySymbol.get(e.key);
    return validKeys.has(e.key) ? e.key : "";
  }
  listen(document, "keydown", (e) => {
    if (config.desktop) {
      if (e.ctrlKey && e.altKey && e.code === "Escape") {
        e.preventDefault();
        release();
        showKeyboard(false);
        post({ type: "releaseFocus" });
        return;
      }
      if (
        document.activeElement !== keyboardInput ||
        e.isComposing ||
        composing
      )
        return;
    }
    const editing = document.activeElement === keyboardInput;
    if (androidHardwareInput) {
      if (!hardwareInputEnabled || androidImeKey(e)) return;
      if (editing) {
        if (!keyboardEnabled || e.key === "Dead" || e.key === "AltGraph" ||
            (e.key?.length === 1 && e.getModifierState?.("AltGraph")))
          return;
      } else if (document.activeElement !== stage) return;
    }
    if (
      (config.desktop || keyboardEnabled) &&
      editing &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      (e.key?.length === 1 ||
        e.key === "Process" ||
        e.key === "Dead" ||
        (keyboardEnabled && ["Backspace", "Enter", "NumpadEnter"].includes(e.code)))
    )
      return;
    const physical = androidHardwareInput ? physicalKey(e) : e.code;
    const hardware = physical !== e.code ? {
      code: physical, key: e.key, repeat: e.repeat, ctrlKey: e.ctrlKey, metaKey: e.metaKey,
      altKey: e.altKey, shiftKey: e.shiftKey, getModifierState: e.getModifierState?.bind(e),
    } : e;
    if (androidHardwareInput && control && !deviceTouch && handleShortcut(hardware)) {
      e.preventDefault();
      return;
    }
    const code = androidHardwareInput ? physicalKeys.get(physical) ?? hardwareCode(hardware) : normalizedKey(physical);
    if (control && validKeys.has(code)) {
      e.preventDefault();
      if (androidHardwareInput && e.repeat && !hardwareKeys.has(code)) return;
      if (androidHardwareInput && !isModifier(code)) {
        if (!physicalKeys.has(physical) && hardwareKeys.has(code)) {
          physicalKeys.set(physical, code);
          return;
        }
        physicalKeys.set(physical, code);
      }
      if (clipboardShortcut(e, code)) return;
      pressKey(code, physical, e.repeat);
    }
  });
  listen(document, "keyup", (e) => {
    const physical = androidHardwareInput ? physicalKey(e) : e.code;
    const code = physicalKeys.get(physical) ?? normalizedKey(physical);
    if (androidHardwareInput && !isModifier(code)) {
      if (!physicalKeys.delete(physical)) return;
      if (!code || [...physicalKeys.values()].includes(code)) {
        e.preventDefault();
        return;
      }
    }
    if (
      releaseKey(code, control && validKeys.has(code), physical) &&
      (!androidHardwareInput || !androidImeKey(e))
    )
      e.preventDefault();
  });
  if (androidHardwareInput) {
    listen(stage, "auxclick", (e) => {
      if (e.button === 3 || e.button === 4) e.preventDefault();
    });
    listen(stage, "blur", releaseHardwareInput);
    listen(keyboardInput, "blur", () => {
      if (composing) {
        composing = false;
        resetKeyboard();
      }
      releaseHardwareInput();
    });
  } else if (config.desktop)
    listen(keyboardInput, "blur", () => {
      forgetKeys();
      release();
    });
  listen(window, "blur", () => {
    if (androidHardwareInput) suspendHardwareInput();
    else release();
    settlePan();
  });
  function reportViewport() {
    post({
      type: "viewportChanged",
      width: viewportWidth(),
      height: usableHeight(),
    });
  }
  function keepCursorAcrossResize() {
    const before = shown;
    if (!before) return settlePan();
    const bounds = before.cursorBounds;
    const x = before.x + cx * before.width, y = before.y + cy * before.height;
    if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) {
      settlePan();
      return;
    }
    if (before.stageWidth === stage.clientWidth) {
      const r = layout();
      place(
        before.x + cx * (before.width - r.width),
        before.y + cy * (before.height - r.height),
        r,
      );
    }
    revealCursor();
  }
  const observer = new ResizeObserver(() => {
    statusOrigin = null;
    reportViewport();
    release();
    keepCursorAcrossResize();
    render();
  });
  observer.observe(stage);
  cleanups.push(
    () => observer.disconnect(),
    () => stopPanAnimation(),
    () => stopBackgroundLoop(),
    () => clearTimeout(touchCursorTimer),
  );
  function retainFrame() {
    if (
      !videoPresented ||
      video.style.display !== "block" ||
      video.readyState < 2 ||
      !video.videoWidth ||
      !video.videoHeight
    )
      return;
    const canvas = document.createElement("canvas");
    try {
      const scale = Math.min(
        1,
        1280 / Math.max(video.videoWidth, video.videoHeight),
      );
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      const context = canvas.getContext("2d");
      if (context) {
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        image.src = canvas.toDataURL("image/jpeg", 0.7);
      }
    } catch {
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  /* BEGIN RTC */

  let statsTimer = null,
    statsSample = null,
    statsRevision = 0,
    statsHidden = false;
  function resetStats() {
    statsSample = null;
    statsRevision++;
  }

  let trickleIce = false,
    attemptId = null,
    retries = 0,
    exchangeId = 0;
  let configPending = false;
  let videoPresented = false,
    videoFrameCallback = null,
    videoPaintCallback = null;
  function cancelVideoHandoff() {
    if (videoFrameCallback !== null)
      video.cancelVideoFrameCallback?.(videoFrameCallback);
    if (videoPaintCallback !== null) cancelAnimationFrame(videoPaintCallback);
    videoFrameCallback = videoPaintCallback = null;
  }
  function revealVideo(g) {
    post({ type: "videoFrameReady", attemptId });
    videoPaintCallback = requestAnimationFrame(() => {
      if (g !== generation) return;
      videoPaintCallback = requestAnimationFrame(() => {
        if (g !== generation) return;
        videoPaintCallback = null;
        videoPresented = true;
        video.style.zIndex = "2";
        if (typeof startBackgroundLoop === "function") startBackgroundLoop();
        post({ type: "streaming", attemptId });
        post({
          type: "pipCapability",
          supported: !!(
            video.webkitSupportsPresentationMode?.("picture-in-picture") ||
            document.pictureInPictureEnabled
          ),
        });
      });
    });
  }
  function waitForVideoFrame(g) {
    if (g !== generation) return;
    if (
      video.readyState >= 2 &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    ) {
      revealVideo(g);
      return;
    }
    videoPaintCallback = requestAnimationFrame(() => waitForVideoFrame(g));
  }
  let retryTimer = null,
    deadlineTimer = null,
    disconnectTimer = null,
    stableTimer = null,
    iceTimer = null,
    gatherTimer = null,
    gatherDone = null;
  let localCandidates = [],
    localAck = 0,
    remoteAfter = 0,
    icePending = null,
    remoteSeen = new Set(),
    exchangeUntil = 0,
    remoteComplete = false;
  function clearRtcTimers() {
    for (const timer of [
      retryTimer,
      deadlineTimer,
      disconnectTimer,
      stableTimer,
      iceTimer,
      gatherTimer,
    ])
      clearTimeout(timer);
    retryTimer =
      deadlineTimer =
      disconnectTimer =
      stableTimer =
      iceTimer =
      gatherTimer =
        null;
    if (gatherDone) {
      gatherDone();
      gatherDone = null;
    }
  }
  function closeRtc(preserveFrame = true) {
    configPending = false;
    if (preserveFrame) retainFrame();
    generation++;
    clearRtcTimers();
    cancelVideoHandoff();
    videoPresented = false;
    localCandidates = [];
    localAck = remoteAfter = 0;
    icePending = null;
    remoteSeen = new Set();
    attemptId = null;
    clearInterval(statsTimer);
    statsTimer = null;
    resetStats();
    if (dc) dc.close();
    if (pc) pc.close();
    pc = null;
    dc = null;
    video.onplaying = null;
    video.srcObject = null;
    video.style.display = "none";
    video.style.zIndex = "0";
    image.style.display = "block";
    if (typeof stopBackgroundLoop === "function") stopBackgroundLoop();
    if (!preserveFrame) {
      image.removeAttribute("src");
      if (typeof clearBackground === "function") clearBackground();
    }
  }
  function failRtc(reason, canRetry = true) {
    const failedAttempt = attemptId;
    release();
    closeRtc();
    post({ type: "fallback", attemptId: failedAttempt, reason });
    const capturePending = reason === "capture-pending";
    if (canRetry && epoch && (capturePending || retries < net.retryMs.length)) {
      const delay = capturePending
        ? net.retryMs[net.retryMs.length - 1]
        : net.retryMs[retries++];
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (epoch) connect();
      }, delay);
    }
  }
  function pollIce() {
    if (
      !pc ||
      !trickleIce ||
      !pc.remoteDescription ||
      icePending ||
      Date.now() >= exchangeUntil
    )
      return;
    const candidates = localCandidates.slice(
      localAck,
      localAck + net.batchSize,
    );
    icePending = {
      after: remoteAfter,
      sent: candidates.length,
      exchangeId: ++exchangeId,
    };
    post({
      type: "ice",
      attemptId,
      candidates,
      after: remoteAfter,
      exchangeId,
    });
    iceTimer = setTimeout(() => {
      icePending = null;
      pollIce();
    }, 4500);
  }
  async function receiveIce(message) {
    if (
      !pc ||
      !icePending ||
      message.attemptId !== attemptId ||
      message.exchangeId !== icePending.exchangeId
    )
      return;
    const rtc = pc,
      g = generation,
      batch = icePending;
    clearTimeout(iceTimer);
    try {
      if (message.error) {
        icePending = null;
        iceTimer = setTimeout(pollIce, 1000);
        return;
      }
      if (
        !Array.isArray(message.candidates) ||
        message.candidates.length > net.batchSize ||
        message.next !== batch.after + message.candidates.length ||
        message.next > net.maxCandidates
      )
        throw new Error();
      for (const candidate of message.candidates) {
        if (g !== generation) return;
        const key = JSON.stringify(candidate);
        if (remoteSeen.has(key)) continue;
        if (remoteSeen.size >= net.maxCandidates) throw new Error();
        await rtc.addIceCandidate(candidate);
        if (g !== generation) return;
        remoteSeen.add(key);
      }
      if (g !== generation) return;
      localAck += batch.sent;
      remoteAfter = message.next;
      remoteComplete = message.complete === true;
      icePending = null;
      if (!(
        remoteComplete &&
        rtc.iceGatheringState === "complete" &&
        localAck === localCandidates.length
      ))
        iceTimer = setTimeout(pollIce, net.pollMs);
    } catch {
      if (g === generation) failRtc("candidates");
    }
  }
  async function receiveAnswer(message) {
    if (!pc || message.attemptId !== attemptId) return;
    const rtc = pc,
      g = generation;
    try {
      await rtc.setRemoteDescription({ type: "answer", sdp: message.sdp });
      if (g !== generation) return;
      clearTimeout(deadlineTimer);
      deadlineTimer = setTimeout(() => {
        if (g === generation && rtc.connectionState !== "connected")
          failRtc("connect-timeout");
      }, net.connectMs);
      exchangeUntil = Date.now() + net.exchangeMs;
      pollIce();
    } catch {
      if (g === generation) failRtc("answer");
    }
  }
  async function connect() {
    closeRtc();
    const g = generation;
    attemptId = String(g);
    if (!window.RTCPeerConnection) {
      failRtc("unsupported", false);
      return;
    }
    configPending = true;
    deadlineTimer = setTimeout(
      () => {
        if (g === generation && configPending) {
          configPending = false;
          void startRtc(g, iceServers);
        }
      },
      (net.iceConfigMs ?? 8000) + (net.iceConfigBridgeMs ?? 500),
    );
    return post({ type: "iceConfig", attemptId });
  }
  async function receiveIceConfig(message) {
    if (!epoch || !configPending || message.attemptId !== attemptId) return;
    configPending = false;
    clearTimeout(deadlineTimer);
    deadlineTimer = null;
    await startRtc(generation, message.iceServers, message.iceTransportPolicy);
  }
  function isLinkLocalHostCandidate(line) {
    const parts = String(line || "")
      .trim()
      .split(/\s+/);
    if (
      parts.length < 8 ||
      !parts[0].startsWith("candidate:") ||
      parts[6] !== "typ" ||
      parts[7] !== "host"
    )
      return false;
    const address = parts[4].split("%")[0].toLowerCase();
    const ipv4 = address.startsWith("::ffff:") ? address.slice(7) : address;
    const octets = /^169\.254\.(\d{1,3})\.(\d{1,3})$/.exec(ipv4);
    if (octets) return Number(octets[1]) <= 255 && Number(octets[2]) <= 255;
    return /^fe[89ab][0-9a-f]:/.test(address);
  }
  async function startRtc(g, servers, transportPolicy) {
    try {
      const rtc = new RTCPeerConnection({
        iceServers: servers,
        ...(transportPolicy === "relay" || transportPolicy === "all"
          ? { iceTransportPolicy: transportPolicy }
          : {}),
        bundlePolicy: "max-bundle",
      });
      pc = rtc;
      dc = rtc.createDataChannel("input-v1");
      rtc.addTransceiver("video", { direction: "recvonly" });
      rtc.addTransceiver("audio", { direction: "recvonly" });
      rtc.onicecandidate = ({ candidate }) => {
        if (
          g !== generation ||
          !candidate?.candidate ||
          !trickleIce ||
          isLinkLocalHostCandidate(candidate.candidate) ||
          localCandidates.length >= net.maxCandidates
        )
          return;
        localCandidates.push({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
          ...(candidate.usernameFragment
            ? { usernameFragment: candidate.usernameFragment }
            : {}),
        });
      };
      dc.onmessage = (e) => {
        try {
          if (g !== generation || pc !== rtc) return;
          if (typeof e.data !== "string" || e.data.length > 80000) return;
          const message = JSON.parse(e.data);
          if (message.type === "cursor") receiveCursor(message.cursor);
          if (
            message.type === "reply" &&
            typeof message.id === "string" &&
            message.id.length <= 64
          )
            post({
              type: "channelReply",
              id: message.id,
              ok: message.ok === true,
              result: message.result,
              error: typeof message.error === "string" ? message.error : null,
            });
          if (
            (video.webkitPresentationMode === "picture-in-picture" ||
              document.pictureInPictureElement === video) &&
            message.type === "viewPing" &&
            typeof message.challenge === "string" &&
            message.challenge.length <= 64 &&
            dc?.readyState === "open"
          )
            dc.send(message.challenge);
        } catch {}
      };
      let readingStats = false;
      const canSample = () => g === generation && pc === rtc &&
        rtc.connectionState === "connected" && !document.hidden && !statsHidden;
      statsTimer = setInterval(async () => {
        if (readingStats || !canSample()) return;
        readingStats = true;
        const revision = statsRevision;
        try {
          const stats = await rtc.getStats();
          if (!canSample() || statsRevision !== revision) return;
          const result = networkStats(stats, statsSample);
          statsSample = result.sample;
          post({
            type: "network",
            attemptId,
            transport: result.transport,
            bytesPerSecond: result.bytesPerSecond,
            latencyMs: result.latencyMs,
            decodedFps: result.decodedFps,
            packetLossPercent: result.packetLossPercent,
            ...(result.route ? { route: result.route } : {}),
          });
        } catch {
          if (canSample() && statsRevision === revision) {
            resetStats();
            post({ type: "network", attemptId, transport: "video" });
          }
        } finally {
          readingStats = false;
        }
      }, 1000);
      rtc.ontrack = (e) => {
        if (g !== generation) return;
        if (e.track.kind === "video") resetStats();
        video.srcObject = e.streams[0] || new MediaStream([e.track]);
        video.play().catch(() => {});
      };
      video.onplaying = () => {
        if (
          g !== generation ||
          videoPresented ||
          videoFrameCallback !== null ||
          videoPaintCallback !== null
        )
          return;
        video.style.display = "block";
        render();
        if (typeof scheduleBackgroundDraw === "function")
          scheduleBackgroundDraw();
        if (typeof video.requestVideoFrameCallback === "function") {
          videoFrameCallback = video.requestVideoFrameCallback(() => {
            if (g !== generation) return;
            videoFrameCallback = null;
            revealVideo(g);
          });
        } else waitForVideoFrame(g);
      };
      rtc.onconnectionstatechange = () => {
        if (g !== generation) return;
        if (["failed", "closed"].includes(rtc.connectionState)) {
          failRtc("transport");
          return;
        }
        if (rtc.connectionState === "disconnected") {
          resetStats();
          clearTimeout(stableTimer);
          stableTimer = null;
          if (!disconnectTimer) {
            release();
            post({ type: "reconnecting", attemptId });
            disconnectTimer = setTimeout(() => {
              if (g === generation) failRtc("disconnected");
            }, net.disconnectedMs);
          }
        } else if (rtc.connectionState === "connected") {
          clearTimeout(disconnectTimer);
          disconnectTimer = null;
          clearTimeout(deadlineTimer);
          if (!stableTimer)
            stableTimer = setTimeout(() => {
              if (g === generation) retries = 0;
            }, net.stableMs);
          if (videoPresented) post({ type: "streaming", attemptId });
        }
      };
      await rtc.setLocalDescription(await rtc.createOffer());
      if (!trickleIce)
        await new Promise((resolve) => {
          if (rtc.iceGatheringState === "complete") return resolve();
          gatherDone = resolve;
          gatherTimer = setTimeout(resolve, net.legacyGatherMs);
          rtc.onicegatheringstatechange = () => {
            if (rtc.iceGatheringState === "complete") {
              clearTimeout(gatherTimer);
              resolve();
            }
          };
        });
      if (g !== generation) return;
      post({ type: "offer", attemptId, sdp: rtc.localDescription.sdp });
      deadlineTimer = setTimeout(() => {
        if (g === generation) failRtc("answer-timeout");
      }, net.answerMs);
    } catch {
      if (g === generation) failRtc("setup");
    }
  }

  /* END RTC */
  function reportPresentation() {
    post({
      type: "presentation",
      active:
        video.webkitPresentationMode === "picture-in-picture" ||
        document.pictureInPictureElement === video,
    });
  }
  listen(video, "webkitpresentationmodechanged", reportPresentation);
  listen(video, "enterpictureinpicture", reportPresentation);
  listen(video, "leavepictureinpicture", reportPresentation);
  function applyDisplayGeometry(message) {
    if (
      !Number.isInteger(message.width) ||
      !Number.isInteger(message.height) ||
      message.width < 320 ||
      message.height < 320 ||
      (message.restore !== true &&
        (message.width > 2560 || message.height > 2560))
    )
      return;
    release();
    stopPanAnimation();
    viewerSized = message.restore !== true;
    zoom = 1;
    desktopScale = null;
    fx = fy = 0.5;
    followRest = null;
    dw = message.width;
    dh = message.height;
    render();
  }
  function receive(event) {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    switch (message.type) {
      case "channelRequest": {
        const id =
          typeof message.id === "string" && message.id.length <= 64
            ? message.id
            : null;
        if (!id) break;
        let sent = false;
        try {
          const data = JSON.stringify({
            type: "request",
            id,
            request: message.request,
          });
          if (
            pc?.connectionState === "connected" &&
            dc?.readyState === "open" &&
            dc.bufferedAmount < 16384 &&
            data.length <= 32768
          ) {
            dc.send(data);
            sent = true;
          }
        } catch {}
        post({ type: "channelRequestState", id, sent });
        break;
      }
      case "measureViewport":
        post({
          type: "viewportSize",
          width: viewportWidth(),
          height: usableHeight(),
        });
        break;
      case "presentation":
        if (config.nativeMedia) {
          release();
          showKeyboard(false);
          break;
        }
        try {
          if (message.enabled) {
            release();
            showKeyboard(false);
            if (video.webkitSupportsPresentationMode?.("picture-in-picture"))
              video.webkitSetPresentationMode("picture-in-picture");
            else if (video.requestPictureInPicture)
              video
                .requestPictureInPicture()
                .catch(() => post({ type: "presentationFailed" }));
            else post({ type: "presentationFailed" });
          } else if (video.webkitSetPresentationMode)
            video.webkitSetPresentationMode("inline");
          else if (document.pictureInPictureElement)
            document.exitPictureInPicture().catch(() => {});
        } catch {
          post({ type: "presentationFailed" });
        }
        break;
      case "videoSettings":
        applyDisplayGeometry(message);
        video.muted = !message.audio;
        retries = 0;
        if (!config.nativeMedia) connect();
        break;
      case "displayGeometry":
        resetStats();
        applyDisplayGeometry(message);
        break;
      case "statsVisibility":
        if (statsHidden !== (message.hidden === true)) {
          statsHidden = message.hidden === true;
          resetStats();
        }
        break;
      case "keyboard":
        showKeyboard(message.enabled === true);
        break;
      case "peripherals":
        if (!androidHardwareInput || message.epoch !== epoch) break;
        peripherals = { ...message, speed: [0.5, 1, 1.5, 2].includes(message.speed) ? message.speed : 1 };
        macKeyboard = message.mac === true;
        wheelRestX = wheelRestY = 0;
        break;
      case "sideButton":
        if (androidHardwareInput && message.epoch === epoch && [3, 4].includes(message.button))
          sideButton(message.button, true);
        break;
      case "hardwareRemoved":
        if (androidHardwareInput && message.epoch === epoch) {
          if (message.keyboard && !message.pointer) {
            for (const code of [...hardwareKeys].reverse()) queue({ kind: "key", code, down: false });
            forgetKeys();
            flush();
          } else {
            if (message.pointer && !message.keyboard && !actionInFlight) {
              const id = hardwareMouse?.id;
              if (id !== undefined) {
                cancelHardwareMouse({ pointerId: id });
                if (stage.hasPointerCapture?.(id)) stage.releasePointerCapture(id);
              }
            } else suspendHardwareInput();
            activity = "";
            useTouchCursor();
          }
        }
        break;
      case "hardwareDone": {
        if (!actionInFlight || message.epoch !== epoch || message.id !== actionInFlight.id) break;
        const dragging = actionInFlight.dragging;
        const pointerLocations = transferPointer;
        cancelAction();
        if (dragging) {
          if (!message.ok || !(message.width > 0 && message.height > 0)) {
            pending = [];
            release();
            break;
          }
          stopPanAnimation();
          dw = message.width;
          dh = message.height;
          zoom = 1;
          fx = fy = 0.5;
          followRest = null;
          remoteCursor = null;
          resetStats();
          render();
          for (const event of pending) {
            const local = pointerLocations?.get(event);
            if (!local) continue;
            const target = localMousePoint(local, true);
            if (!target) continue;
            event.x = target.x;
            event.y = target.y;
            if (hardwareCursor) useHardwareCursor(target);
          }
          if (hardwareMouse?.local) {
            const target = localMousePoint(hardwareMouse.local, true);
            if (target) {
              hardwareMouse.point = target;
              useHardwareCursor(target);
            }
          }
        }
        pendingSince = performance.now();
        flush();
        break;
      }
      case "focusHardware":
        if (!androidHardwareInput) break;
        if (message.enabled === false) {
          if (!hardwareInputEnabled) break;
          hardwareInputEnabled = false;
          activity = "";
          suspendHardwareInput();
          if (keyboardEnabled) showKeyboard(false);
          if (document.activeElement === stage) stage.blur();
        } else {
          hardwareInputEnabled = true;
          focusHardwareSurface();
        }
        break;
      case "resume":
        resetStats();
        if (video.srcObject) video.play().catch(() => {});
        break;
      case "releaseInput":
        release();
        break;
      case "hostPaste":
        queueHostPaste();
        break;
      case "hostPasteDone":
        if (hostPaste && message.pasteId === hostPaste.id) {
          const modifiers = hostPaste.modifiers;
          hostPaste = null;
          if (control) {
            pending.unshift(...modifiers.map((code) => ({ kind: "key", code, down: true })));
            pendingSince = performance.now();
            flush();
          }
        }
        break;
      case "inputGate":
        if (inputGateUntil) pendingSince = performance.now();
        inputGateUntil = 0;
        flush();
        break;
      case "theme":
        if (/^#[0-9a-f]{3,8}$/i.test(message.surface)) {
          document.body.style.background = config.nativeMedia
            ? "transparent"
            : message.surface;
          document.documentElement.style.background = config.nativeMedia
            ? "transparent"
            : message.surface;
          document.documentElement.style.setProperty(
            "--surface",
            message.surface,
          );
        }
        if (/^#[0-9a-f]{3,8}$/i.test(message.foreground)) {
          cursor.style.borderColor = message.foreground;
          document.documentElement.style.setProperty(
            "--foreground",
            message.foreground,
          );
        }
        break;
      case "networkStatus": {
        const status = find("network-status");
        if (!status) break;
        status.textContent =
          typeof message.text === "string" ? message.text : "";
        status.style.display = status.textContent ? "block" : "none";
        if (message.quality === true) status.setAttribute("data-quality", "");
        else status.removeAttribute("data-quality");
        for (const key of ["top", "right", "fontSize"]) {
          if (Number.isFinite(message[key]) && message[key] >= 0)
            status.style[key] = message[key] + "px";
        }
        if (/^#[0-9a-f]{3,8}$/i.test(message.color))
          status.style.color = message.color;
        statusOrigin = null;
        clipNetworkStatus();
        break;
      }
      case "nativeTouchpad": {
        if (!nativeMouseControls || !control) break;
        if (message.phase === "start") {
          useTouchCursor();
          nativeTouchpad = { down: true };
          break;
        }
        if (message.phase === "end") {
          if (nativeTouchpad) {
            nativeTouchpad.down = false;
            nativeTouchpad.endedAt = performance.now();
          }
          break;
        }
        if (message.tap === true) {
          if (!heldMouse.size && !hardwareMouse?.buttons) { click(); flush(); }
          break;
        }
        if (!Number.isFinite(message.dx) || !Number.isFinite(message.dy)) break;
        useTouchCursor();
        nativeTouchpad ??= { down: false };
        moveTouchpad(message.dx, message.dy);
        queue({ kind: "move", x: cx, y: cy });
        render();
        break;
      }
      case "nativeMouse": {
        if (
          !nativeMouseControls ||
          !["left", "right", "wheel"].includes(message.control)
        )
          break;
        if (
          ![
            "pointerdown",
            "pointermove",
            "pointerup",
            "pointercancel",
            "click",
          ].includes(message.event)
        )
          break;
        if (!Number.isFinite(message.id) || !Number.isFinite(message.y)) break;
        mouseControlHandlers.get(
          "mouse-" + message.control + ":" + message.event,
        )?.({
          type: message.event,
          pointerId: message.id,
          clientY: message.y,
          detail: 0,
          nativeInput: true,
          preventDefault() {},
        });
        break;
      }
      case "mouseButtons": {
        nativeMouseControls = message.native === true;
        revealOnTouch = androidHardwareInput && message.revealOnTouch === true && activity !== "touch";
        const before = layout(),
          previousTopInset = viewportTopInset,
          previousBottomInset = viewportBottomInset,
          keyboardOpen = fillHeight && message.keyboardOpen === true;
        const keepHorizontal =
          fillHeight && (keyboardOpen || keyboardViewportOpen);
        if (keyboardOpen && (!keyboardViewportOpen || !keyboardFitWidth)) {
          keyboardFitWidth = { stageWidth: stage.clientWidth, width: viewportWidth() };
        }
        if (!keyboardOpen) keyboardFitWidth = null;
        keyboardViewportOpen = keyboardOpen;
        const fitChanged = fitToInsets !== (message.fitToInsets === true);
        fitToInsets = message.fitToInsets === true;
        const previousOffset = portraitKeyboardTopInset;
        if (Number.isFinite(message.portraitKeyboardTopInset))
          portraitKeyboardTopInset = Math.max(
            0,
            message.portraitKeyboardTopInset,
          );
        const offsetChanged = previousOffset !== portraitKeyboardTopInset;
        let sideInsetsChanged = false;
        if (Number.isFinite(message.topInset))
          viewportTopInset = Math.max(0, message.topInset);
        if (Number.isFinite(message.bottomInset))
          viewportBottomInset = Math.max(0, message.bottomInset);
        if (Number.isFinite(message.leftInset)) {
          const inset = Math.max(0, message.leftInset);
          sideInsetsChanged = sideInsetsChanged || inset !== viewportLeftInset;
          viewportLeftInset = inset;
        }
        if (Number.isFinite(message.rightInset)) {
          const inset = Math.max(0, message.rightInset);
          sideInsetsChanged = sideInsetsChanged || inset !== viewportRightInset;
          viewportRightInset = inset;
        }
        if (keepHorizontal) {
          stopPanAnimation();
          const r = layout();
          place(before.x, r.y, r);
        }
        const keyboardInset = keyboardOpen ? viewportBottom() : 0;
        if (keyboardInset !== keyboardViewportInset) {
          const wasOpen = keyboardViewportInset > 0;
          keyboardViewportInset = keyboardInset;
          if (fillHeight && (keyboardInset > 0 || wasOpen)) {
            const r = layout();
            let y = r.y;
            if (keyboardInset === 0) {
              followRest = null;
              const b = panBounds(r);
              y = bounded(y, b.minY, b.maxY);
            }
            y += revealedBy(r.x + cx * r.width, y + cy * r.height).dy;
            place(r.x, y, r);
            cursorNeedsEntry = false;
            manualViewMoved = false;
          }
        }
        if (keepHorizontal) {
          if (!keyboardOpen || keyboardInset > 0) {
            const r = layout(),
              v = cursorViewport(),
              x = r.x + cx * r.width;
            place(r.x + bounded(x, v.minX, v.maxX) - x, r.y, r);
          }
          followRest = { fx, fy, zoom };
          render();
        } else if (
          fitChanged ||
          sideInsetsChanged ||
          offsetChanged ||
          (usesViewportInsets() && previousTopInset !== viewportTopInset) ||
          (usesViewportInsets() && previousBottomInset !== viewportBottomInset)
        ) {
          settlePan();
          render();
        }
        reportViewport();
        if (!message.enabled) {
          for (const button of heldMouse.keys()) {
            if (!buttonDownOutsideControls(button))
              queue({ kind: "button", button, down: false, x: cx, y: cy });
          }
          heldMouse.clear();
          resetWheel();
          flush();
        }
        for (const [edge, value] of [
          ["bottom", message.bottomInset],
          ["right", message.rightInset],
        ])
          if (Number.isFinite(value) && value >= 0 && value <= 4096)
            mouseButtons.style[edge] = value + "px";
        const wheelRightInset = message.wheelRightInset;
        if (
          Number.isFinite(wheelRightInset) &&
          wheelRightInset >= 0 &&
          wheelRightInset <= 4096
        ) {
          toolbarWidth = wheelRightInset;
          wheel.style.marginRight = wheelRightInset + "px";
        }
        showMouseButtons = message.enabled === true;
        for (const name of ["left", "right", "wheel"])
          if (typeof message.labels?.[name] === "string")
            find("mouse-" + name).setAttribute(
              "aria-label",
              message.labels[name],
            );
        updateMouseButtons();
        break;
      }
      case "init":
        nativeVideoActive = false;
        image.style.visibility = "";
        desktopScale = null;
        reportedScaleMode = null;
        if (config.desktop) {
          zoom = 1;
          fx = 0.5;
          fy = 0.5;
        }
        viewerSized = false;
        followRest = null;
        cursorNeedsEntry = true;
        stopPanAnimation();
        hardwareCursor = false;
        resetCursor();
        control = false;
        if (androidHardwareInput) {
          hardwareInputEnabled = false;
          showKeyboard(false);
        }
        release();
        pending = [];
        sending = false;
        seq = 0;
        epoch = message.epoch;
        peripherals = {};
        activity = "";
        revealOnTouch = false;
        relayDelay = 0;
        macKeyboard = config.desktop && message.macKeyboard === true;
        clipboardModifier =
          message.clipboardModifier === "meta" ? "meta" : "control";
        pasteOnHost = config.desktop && message.pasteOnHost === true;
        hostPaste = null;
        inputGateUntil = 0;
        dw = message.width;
        dh = message.height;
        fillHeight = message.fillHeight === true;
        video.muted = !message.audio;
        trickleIce = message.trickleIce === true;
        retries = 0;
        render();
        if (!config.nativeMedia) connect();
        break;
      case "nativeVideo":
        if (!config.nativeMedia || message.epoch !== epoch) break;
        nativeVideoActive = message.active === true;
        image.style.visibility = nativeVideoActive ? "hidden" : "";
        clipNetworkStatus();
        paintBackground();
        break;
      case "nativeCursor":
        if (config.nativeMedia && message.epoch === epoch)
          receiveCursor(message.cursor);
        break;
      case "viewport":
        if (fillHeight !== (message.fillHeight === true)) keyboardFitWidth = null;
        fillHeight = message.fillHeight === true;
        release();
        render();
        reportViewport();
        break;
      case "answer":
        if (message.epoch === epoch) void receiveAnswer(message);
        break;
      case "iceConfig":
        if (message.epoch === epoch) void receiveIceConfig(message);
        break;
      case "ice":
        if (message.epoch === epoch) void receiveIce(message);
        break;
      case "fallback":
        if (message.epoch === epoch && message.attemptId === attemptId)
          failRtc(
            message.capturePending === true ? "capture-pending" : "host",
            message.retry !== false,
          );
        break;
      case "frame": {
        if ("cursor" in message) receiveCursor(message.cursor);
        else resetCursor();
        const frameEpoch = epoch;
        image.onload = () => {
          if (epoch === frameEpoch) {
            scheduleBackgroundDraw();
            post({ type: "framePresented" });
          }
        };
        image.src = "data:image/jpeg;base64," + message.jpeg;
        break;
      }
      case "control": {
        const releaseHost =
          control && message.enabled !== true && message.release === true;
        release();
        seq++;
        sending = false;
        inputGateUntil = 0;
        control = message.enabled;
        if (!control) showKeyboard(false);
        pending = [];
        if (releaseHost) {
          pending = [{ kind: "release" }];
          pendingSince = performance.now();
          flush();
        }
        updateMouseButtons();
        render();
        break;
      }
      case "deviceTouch":
        release();
        deviceTouch = message.enabled === true;
        deviceTouchMax =
          deviceTouch && Number.isInteger(message.maxTouches)
            ? Math.max(0, Math.min(10, message.maxTouches))
            : 0;
        break;
      case "mode":
        release();
        if (message.mode !== "pointer") followRest = null;
        settlePan();
        clearTimeout(touchCursorTimer);
        touchCursorVisible = false;
        mode = message.mode;
        render();
        break;
      case "zoom":
        stopEdgePan();
        if (
          !config.desktop ||
          !Number.isFinite(message.factor) ||
          message.factor <= 0
        )
          break;
        followRest = null;
        cursorNeedsEntry = true;
        manualViewMoved = true;
        stopPanAnimation();
        const fitScale = Math.min(viewportWidth() / dw, viewportHeight() / dh);
        desktopScale = Math.max(
          Math.min(fitScale, 1) * 0.1,
          Math.min(Math.max(5 * fitScale, 5), layout().scale * message.factor),
        );
        if (Math.abs(desktopScale - fitScale) < 1e-9) desktopScale = null;
        if (desktopScale === null) {
          fx = 0.5;
          fy = 0.5;
          manualViewMoved = false;
        }
        render();
        settlePan();
        break;
      case "actualSize":
        stopEdgePan();
        if (!config.desktop) break;
        followRest = null;
        cursorNeedsEntry = true;
        manualViewMoved = true;
        stopPanAnimation();
        desktopScale = 1;
        fx = 0.5;
        fy = 0.5;
        render();
        break;
      case "fit":
        stopEdgePan();
        desktopScale = null;
        followRest = null;
        cursorNeedsEntry = true;
        manualViewMoved = false;
        stopPanAnimation();
        zoom = 1;
        fx = 0.5;
        fy = 0.5;
        render();
        break;
      case "fill": {
        if (config.desktop) break;
        stopPanAnimation();
        const fit = Math.min(viewportWidth() / dw, viewportHeight() / dh);
        const cover = Math.max(viewportWidth() / dw, viewportHeight() / dh);
        manualViewMoved = false;
        zoom = 1;
        zoom = Math.max(1, Math.min(layout().maxZoom, cover / fit));
        fx = 0.5;
        fy = 0.5;
        render();
        break;
      }
      case "rightClick":
        click(2);
        break;
      case "events":
        for (const e of message.events) queue(e);
        flush();
        break;
      case "ack":
        if (message.epoch === epoch && message.sequence === seq && sending) {
          sending = false;
          if (androidHardwareInput) {
            relayDelay = relayDelay * 0.75 + Math.min(1000, performance.now() - lastBatchAt) * 0.25;
            if (pending.some((item) => item.kind !== "move" && item.kind !== "scroll")) flush();
            else if (pending.length) scheduleInput();
          }
        }
        break;
      case "stop":
        nativeVideoActive = false;
        image.style.visibility = "";
        showKeyboard(false);
        control = false;
        release();
        pending = [];
        sending = false;
        epoch = null;
        hostPaste = null;
        closeRtc(message.preserveFrame === true);
        updateMouseButtons();
        render();
        break;
    }
  }
  const reportOrientation = () => {
    const angle =
      typeof window.orientation === "number"
        ? window.orientation
        : window.screen?.orientation?.angle;
    if (Number.isFinite(angle)) post({ type: "orientation", angle });
  };
  listen(window, "orientationchange", reportOrientation);
  if (window.screen?.orientation?.addEventListener)
    listen(window.screen.orientation, "change", reportOrientation);
  render();
  reportOrientation();
  post({ type: "ready" });
  return {
    receive: (message) => receive({ data: JSON.stringify(message) }),
    dispose: () => {
      release();
      epoch = null;
      closeRtc(false);
      if (bgDrawFrame !== null) cancelAnimationFrame(bgDrawFrame);
      bgDrawFrame = null;
      clearTimeout(bgTrailing);
      bgTrailing = null;
      for (const cleanup of cleanups) cleanup();
    },
  };
}
