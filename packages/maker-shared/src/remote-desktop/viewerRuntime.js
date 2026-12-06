/** Shared browser viewer. Mobile bundles this exact source; Desktop imports it as a CSP-safe module. */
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
      // Keep the detail limit at two viewer points per desktop point. Mobile
      // permits shrinking below fit; Desktop retains its own zoom policy.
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
          // Do not include the interval spanning a suspended viewer or an unknown path.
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
  // Shared ambient backdrop. Minimal viewer embeds may omit its subtree.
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
  // The lower native pad is always relative input, independently of the video
  // surface's touch mode. Keep its contact alive while the finger pauses too.
  let nativeTouchpad = null;
  let touchCursor = null,
    touchCursorTimer = null,
    touchCursorVisible = false;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const cursorImage = find("cursor-image");
  let pending = [],
    pendingSince = 0,
    sending = false,
    // Deadline while a paste shortcut holds the queue (desktop only; 0 = open),
    // and which modifier is copy/paste on the controlled computer.
    inputGateUntil = 0,
    clipboardModifier = "control",
    cx = 0.5,
    cy = 0.5,
    drag = false,
    start = null,
    last = null,
    multi = null,
    hold = null,
    moved = false;
  const pointers = new Map();
  // Device touch (a plugin live screen): fingers are touches on the device, never
  // a mouse or a local pan/zoom. A device without touch input takes no contacts.
  let deviceTouch = false,
    deviceTouchMax = 0;
  const deviceContacts = new Map();
  const mouseButtons = find("mouse-buttons"),
    wheel = find("mouse-wheel"),
    wheelGrip = find("mouse-wheel-grip");
  let nativeMouseControls = false;
  const mouseControlHandlers = new Map();
  function listenMouse(el, type, handler) {
    listen(el, type, handler);
    mouseControlHandlers.set(el.id + ":" + type, handler);
  }
  const keyboardInput = find("keyboard-input");
  const androidHardwareInput = config.androidHardwareInput === true;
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
    // Keep focus inside the native evaluateJavaScript call; WebKit can reject
    // keyboard presentation after requestAnimationFrame loses user activation.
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
      // Text packets have a UTF-16 budget; never split a surrogate pair.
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
  // PointerEvent.buttons uses a different order from PointerEvent.button.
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
  // Insets guide centering and pan limits without clipping the full-screen
  // video surface or adding an opaque strip beside the Dynamic Island.
  // Keep the host's requested insets intact: a skin/posture update can arrive
  // before the WebView grows from its old frame. Bound against the live size
  // when laying out, so that resize restores the complete reserved region.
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
  // Center between the measured top controls and the keyboard edge (stage bottom).
  // The usable center is (topInset + stageHeight) / 2, so shift by topInset / 2.
  // Keep the fitted size and cap the shift when the desktop is too tall to fit.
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
            // Mobile fits both axes; retain Desktop scale semantics.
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
  // 0 at fit, 1 at the pinch limit for the current viewport and display.
  const zoomProgress = (r = layout()) =>
    r.maxZoom > 1
      ? Math.max(0, Math.min(1, (zoom - 1) / (r.maxZoom - 1)))
      : 0;
  // The backdrop uses 5% / 90% / 5% source segments. The middle 90%
  // keeps the fitted picture's scale; each outer 5% stretches uniformly
  // to fill the remaining space, horizontally or vertically as needed.
  // Zoom and pan never move the backdrop: where the picture covers it, the
  // opaque picture simply occludes it, so input mapping stays uniform. Returns
  // null when the fitted picture already covers the stage, unless a Desktop
  // viewer has shrunk its foreground below fit and still needs the backdrop.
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
  // Native video renders beneath this WebView, so z-order cannot hide the
  // status behind the picture; cut the picture's rectangle out instead.
  // Measure the status only after its text or the stage changes, not per frame.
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
    // The ambient layer also fills the notch and the area beneath native
    // controls. Only the interactive picture respects viewport insets.
    const originX = 0;
    // Source segments are resolved at draw time from the live source dimensions;
    // these dest rects only encode where each segment lands on the stage.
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
    // The layer is shown blurred by 16 CSS px, so a quarter-resolution backing
    // store looks the same while each repaint moves a sixteenth of the pixels.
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
  // One canvas, three draws: each source segment stretches into whatever bar
  // the picture leaves open. The live video feeds it once presented; until
  // then the decoded JPEG frame does, so the backdrop always matches the
  // picture's own pixels and scale in the center segment.
  let bgRects = null,
    bgAxis = "x",
    bgDpr = 1,
    bgDrawFrame = null,
    bgLoopFrame = null,
    bgDrawnAt = -Infinity,
    bgTrailing = null;
  // Desktop: the blurred bars need no more than this between repaints while
  // video plays; a trailing repaint still lands the last picture.
  const bgDesktopIntervalMs = 100;
  function drawBackground() {
    if (!bgContext || !bgRects) return;
    const useVideo =
      videoPresented && video.videoWidth > 0 && video.videoHeight > 0;
    const src = useVideo ? video : image;
    // drawImage source rects live in the source's own pixel space, which can
    // differ from dw/dh; fractions of the real bitmap keep every segment lined
    // up with what the picture element actually shows.
    const sw = useVideo ? video.videoWidth : image.naturalWidth;
    const sh = useVideo ? video.videoHeight : image.naturalHeight;
    // Cursor updates can schedule a repaint while the next JPEG is loading.
    // Keep the last backdrop until the replacement has drawable pixels.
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
  // Only the streaming loop stops here; a pending one-shot draw is harmless
  // (it re-paints the preserved frame) and must survive reconnects.
  function stopBackgroundLoop() {
    if (bgLoopFrame !== null) video.cancelVideoFrameCallback?.(bgLoopFrame);
    bgLoopFrame = null;
    clearTimeout(bgTrailing);
    bgTrailing = null;
  }
  function clearBackground() {
    stopBackgroundLoop();
    bgRects = null;
    // Resizing a canvas resets its bitmap; same-value assignment still clears.
    if (bgCanvas) bgCanvas.width = bgCanvas.width;
  }
  listen(image, "load", () => scheduleBackgroundDraw());
  // Older WebViews update the ambient layer on media progress, never with an
  // idle display-refresh loop. Geometry changes still get a one-shot repaint.
  listen(video, "timeupdate", () => {
    if (videoPresented && typeof video.requestVideoFrameCallback !== "function")
      scheduleBackgroundDraw();
  });
  function panBounds(r) {
    const vw = viewportWidth(),
      vh = viewportHeight();
    // Automatic cursor/keyboard positioning grows edge clearance with zoom.
    // Manual phone gestures can use that travel even at or below fit; each axis
    // reaches at most 240 points or 40% of its viewport.
    const ramp = Math.min(0.5, r.maxZoom - 1);
    // On a phone, fit is only a snap point: retain panning travel even at or
    // below it. Desktop keeps the existing zoom-dependent edge clearance.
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
    // A camera position required to expose the cursor is a valid resting point,
    // not elastic overshoot. Preserve it across the next pan/pinch handoff.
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
  // Convert displayed overshoot back to finger travel before the next delta,
  // so reversing direction unwinds smoothly without an edge jump.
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
    // Keep the entire cursor, including its hotspot offset, clear of chrome.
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
  // Same test the camera uses: zoom, or a desktop wider/taller than the view.
  const cursorCanHide = (r) =>
    zoom > 1 ||
    r.width > viewportWidth() ||
    r.height > stage.clientHeight - viewportBottom() ||
    r.x < viewportLeft() ||
    r.x + r.width > viewportLeft() + viewportWidth() ||
    r.y < (usesViewportInsets() ? viewportTop() : 0) ||
    r.y + r.height > stage.clientHeight - viewportBottom();
  // Move by the least needed to bring a covered cursor back inside the safe
  // margin; a cursor that is wholly on screen already stays where it is.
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
  // Settle inside the pan limits, then move only as far as the cursor needs.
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
    stopPanAnimation();
    const r = layout(),
      v = cursorViewport();
    if (cursorNeedsEntry) {
      // Re-enter at the nearest visible edge; do not pull a manually positioned
      // desktop back to the old off-screen cursor before applying this movement.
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
    // The fingers always own the scale. Magnetism is evaluated only after the
    // last finger lifts, symmetrically for enlargement and reduction near fit.
    const fitSnap = snap && endedPinch && !config.desktop && zoom >= 0.8 && zoom <= 1.2;
    const targetZoom = fitSnap ? 1 : zoom;
    zoom = targetZoom;
    const target = layout(), b = panBounds(target);
    let x = bounded(target.x, b.minX, b.maxX),
      y = bounded(target.y, b.minY, b.maxY);
    if (snap && !config.desktop && targetZoom === 1) {
      const centerX = viewportLeft() + (viewportWidth() - target.width) / 2,
        centerY = verticalOffset(target.height) + (viewportHeight() - target.height) / 2;
      // A visible release zone makes returning to fit easy, without resisting
      // the drag. Cap it on larger screens so deliberate offsets stay put.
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
    if (hardwareCursor) cursor.style.display = "none";
    if (config.desktop) {
      // Let the local OS own pointer size, DPI and accessibility preferences.
      // Never use a remote URL or bitmap as the desktop's native cursor.
      cursor.style.display = "none";
      const shape = remoteCursor?.shape;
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
    }
  }
  // Literal source is required: Hermes function.toString() yields bytecode.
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
    // Keep delayed host coordinates from pulling the local touchpad backwards.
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
    // Remote visibility can remain hidden after synthetic mouse movement. Wake
    // the local touchpad cursor until the host reports a visible cursor again.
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
    // A touch snapshot that only moves the same contacts replaces the previous one.
    else if (
      event.kind === "touch" &&
      tail?.kind === "touch" &&
      onlyMoves(tail) &&
      onlyMoves(event) &&
      tail.touches.map((t) => t.id).join() === event.touches.map((t) => t.id).join()
    )
      pending[pending.length - 1] = event;
    // Coalesce only adjacent scrolls, preserving button/key ordering. Bound the
    // accumulated distance so a delayed ACK cannot replay a large scroll backlog.
    else if (event.kind === "scroll" && tail?.kind === "scroll") {
      tail.dx = Math.max(-2000, Math.min(2000, tail.dx + event.dx));
      tail.dy = Math.max(-2000, Math.min(2000, tail.dy + event.dy));
    } else pending.push(event);
    if (pending.length > 64) {
      if (androidHardwareInput) forgetKeys();
      pending = [{ kind: "release" }];
      control = false;
      post({ type: "inputOverflow" });
    }
  }
  let tapRelease = null;
  function flush() {
    if (!pending.length) return;
    // A paste shortcut waits for the controller to push the local clipboard
    // first. That hold is deliberate (and each further paste re-arms it), so
    // the batch's freshness clock only starts once the gate opens.
    if (inputGateUntil) {
      if (performance.now() < inputGateUntil) return;
      inputGateUntil = 0;
      pendingSince = performance.now();
    }
    // Input is an intent about the picture the user saw, not durable work.
    // Never replay old clicks/typing after a stalled ACK or data channel drains.
    if (performance.now() - pendingSince >= 2000) {
      pending = [];
      control = false;
      release();
      updateMouseButtons();
      post({ type: "inputOverflow" });
      return;
    }
    if (sending) return;
    // Do not route around a congested live data channel: the relay could
    // overtake its already-buffered key/button events and reorder input.
    if (pc?.connectionState === "connected" && dc?.readyState === "open" && dc.bufferedAmount >= 16384) return;
    const events = pending.splice(0, 64),
      sequence = ++seq;
    const fieldTap = tapRelease !== null && events.at(-1) === tapRelease;
    if (fieldTap) tapRelease = null;
    if (
      pc?.connectionState === "connected" &&
      dc &&
      dc.readyState === "open" &&
      dc.bufferedAmount < 16384
    ) {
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
    // Hold displacement controls speed, even without further pointer moves.
    // Skip missed ticks while awaiting ACK instead of building a scroll backlog.
    if (wheelY?.moved && !sending) {
      const offset = Math.max(-24, Math.min(24, wheelY.y - wheelY.start));
      if (Math.abs(offset) > 4)
        scrollMouse(Math.sign(offset) * (Math.abs(offset) - 4) * 1.5);
    }
    flush();
  }, 33);
  cleanups.push(() => clearInterval(inputTimer));
  function release() {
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
    // A paste still waiting for its clipboard push is abandoned, never sent
    // late; the release itself must reach the computer at once.
    if (inputGateUntil) {
      inputGateUntil = 0;
      pending = [];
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
  // A small dead zone preserves middle clicks; displacement drives the timer.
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
    // Host input is bounded to the desktop. A camera gesture may start in the
    // surrounding space and must keep that actual anchor to avoid a jump.
    return { x: constrain ? clamp(x) : x, y: constrain ? clamp(y) : y };
  }
  function onlyMoves(event) {
    return event.touches.every((t) => t.phase === "moved" || t.phase === "stationary");
  }
  /** Device touch: every contact goes to the device; nothing pans or zooms the picture. */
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
      // A swipe that starts at the very edge is a system gesture (Home, back).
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
    const p = desktopPoint(e),
      picture = shown ?? layout();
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
    // The Android pointer already supplies immediate feedback. Keep the
    // touch cursor hidden even if an older host cursor packet arrives.
    hardwareCursor = true;
    clearTimeout(touchCursorTimer);
    touchCursor = null;
    touchCursorVisible = false;
    render();
  }
  function useTouchCursor() {
    if (!hardwareCursor || hardwareMouse) return;
    hardwareCursor = false;
    wheelRestX = wheelRestY = 0;
    render();
  }
  function updateHardwareButtons(buttons, p) {
    const changed = hardwareMouse.buttons ^ buttons;
    hardwareMouse.buttons = buttons;
    let sent = false;
    for (const [button, bit] of hardwareMouseBits.entries()) {
      if (!(changed & bit) || heldMouse.has(button) || (button === 0 && drag)) continue;
      queue({ kind: "button", button, down: Boolean(buttons & bit), x: p.x, y: p.y });
      sent = true;
    }
    return sent;
  }
  function handleHardwareMouse(e) {
    const first = e.type === "pointerdown";
    if (first) e.preventDefault();
    if (!control || !hardwareInputEnabled || (hardwareMouse && hardwareMouse.id !== e.pointerId))
      return;
    if (!hardwareMouse && !first && (e.type !== "pointermove" || e.buttons)) return;
    const p = hardwareMousePoint(e, Boolean(hardwareMouse));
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
      queue({ kind: "move", x: p.x, y: p.y });
      return;
    }
    // Extra buttons can keep the pointer captured, but only the three
    // supported buttons have remote edges.
    const ended = e.type === "pointerup" || e.buttons === 0;
    const buttons = first ? hardwareMouseBits[e.button] : e.buttons & 7;
    hardwareMouse.point = p;
    const sent = updateHardwareButtons(ended ? 0 : buttons, p);
    if (!sent) queue({ kind: "move", x: p.x, y: p.y });
    if (ended) hardwareMouse = null;
    if (first || ended || sent) flush();
  }
  function cancelHardwareMouse(e) {
    if (!hardwareMouse || hardwareMouse.id !== e.pointerId) return;
    updateHardwareButtons(0, hardwareMouse.point);
    hardwareMouse = null;
    wheelRestX = wheelRestY = 0;
    flush();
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
    // rAF timestamps describe the frame start and can precede the pointer
    // handler's performance.now(). A zero-time first frame is not a boundary.
    if (dt === 0) {
      edgeFrame = requestAnimationFrame(edgePanTick);
      return;
    }
    // A narrow edge band accelerates smoothly to 720 local pixels per second.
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
    const y =
      r.height > vh
        ? bounded(r.y - velocity(p.y, vh) * 720 * dt, vh - r.height, 0)
        : r.y;
    if (Math.abs(x - r.x) < 0.001 && Math.abs(y - r.y) < 0.001) return;
    stopPanAnimation();
    manualViewMoved = true;
    place(x, y, r);
    // Keep remote hover/drag attached to the local pointer as the picture moves.
    if (control) {
      const next = point(p);
      cx = next.x;
      cy = next.y;
      queue({ kind: "move", x: cx, y: cy });
    }
    render();
    edgeFrame = requestAnimationFrame(edgePanTick);
  }
  function trackEdgePointer(p, picture) {
    if (
      !epoch ||
      desktopPan ||
      p.x < viewportLeft() ||
      p.x > viewportLeft() + viewportWidth() ||
      p.y < 0 ||
      p.y > viewportHeight() ||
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
  function movePair() {
    gestureFrame = null;
    if (pointers.size < 2 || !multi) return;
    const next = pair(),
      span = Math.abs(next.d - multi.d),
      travel = Math.hypot(next.x - multi.x, next.y - multi.y);
    if (multi.kind !== "pinch") {
      const pinchSlop = Math.max(6, Math.min(12, multi.d * 0.04));
      if (span >= pinchSlop && span > travel * 0.65) {
        // A parallel scroll may deliver its two pointer updates in different
        // frames. Confirm separation briefly before taking over as a pinch.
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
        // The centered picture has moved under the fingers since the pinch
        // started. Anchor further enlargement to the picture at fit.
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
        // Bring any pan back continuously over the same near-fit range used
        // on release. A pinch starting inside that range starts at full weight.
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
        // Hosts scroll whatever is under the desktop cursor. Touch mode has no
        // visible pointer, so aim it at the fingers once they are over the
        // desktop; like taps, scrolling over the letterbox does nothing.
        if (!multi.aimed && insideDesktop(next)) {
          const p = point(next);
          cx = p.x;
          cy = p.y;
          queue({ kind: "move", x: cx, y: cy });
          multi.aimed = true;
        }
        // Hosts inject whole pixels; carry fractions so slow drags still scroll.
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
    useTouchCursor();
    // A tablet user can tap back into the picture with a finger and keep
    // typing on the physical keyboard. An open IME keeps its editable focus.
    if (!pointers.size) focusHardwareSurface();
    stopPanAnimation();
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      cursorNeedsEntry = true;
      start = { x: e.clientX, y: e.clientY };
      last = start;
      moved = false;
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
    if (!start || !last) return;
    const now = { x: e.clientX, y: e.clientY },
      dx = now.x - last.x,
      dy = now.y - last.y;
    last = now;
    if (Math.hypot(now.x - start.x, now.y - start.y) > 6) {
      moved = true;
      clearTimeout(hold);
    }
    if (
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
  });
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
    if (pointers.size >= 2 && multi) {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (gestureFrame !== null) cancelAnimationFrame(gestureFrame);
      movePair();
      if (gestureFrame !== null) cancelAnimationFrame(gestureFrame);
      gestureFrame = null;
    }
    pointers.delete(e.pointerId);
    if (drag) endTouchDrag();
    else if (
      start &&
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
    start = null;
    last = null;
    const endedPinch = multi?.kind === "pinch";
    // Keep the gesture kind while one finger is still down; do not snap until
    // all fingers lift. A new pair or cancellation replaces/clears it normally.
    if (!pointers.size) multi = null;
    render();
    if (!pointers.size && manualViewMoved) settlePan(true, endedPinch);
  }
  listen(stage, "pointerup", up);
  function cancelTouchGesture(e) {
    if (!pointers.delete(e.pointerId)) return;
    clearTimeout(hold);
    if (gestureFrame !== null) cancelAnimationFrame(gestureFrame);
    gestureFrame = null;
    endTouchDrag();
    start = last = multi = null;
    settlePan();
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
        const p = androidHardwareInput && control && hardwareInputEnabled && !deviceTouch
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
        }
        const factor =
          e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1;
        // Hosts inject whole pixels; carry fractions so slow trackpad and
        // scaled-display deltas still scroll.
        const sx = wheelRestX + e.deltaX * factor,
          sy = wheelRestY + e.deltaY * factor,
          wx = Math.trunc(sx) || 0,
          wy = Math.trunc(sy) || 0;
        wheelRestX = sx - wx;
        wheelRestY = sy - wy;
        if (!wx && !wy) return;
        if (p) {
          // Reuse the aim for an adjacent same-location scroll. A new aim
          // goes through the same queue before its scroll, never around it.
          const aim = pending.at(-1)?.kind === "scroll" ? pending.at(-2) : null;
          if (aim?.kind !== "move" || aim.x !== p.x || aim.y !== p.y)
            queue({ kind: "move", x: p.x, y: p.y });
        }
        queue({
          kind: "scroll",
          dx: Math.max(-2000, Math.min(2000, wx)),
          dy: Math.max(-2000, Math.min(2000, wy)),
        });
        // Let the existing input tick coalesce trackpad bursts. Key/button
        // edges still flush immediately, preserving their order with scrolls.
      },
      { passive: false },
    );
  listen(config.desktop ? stage : document, "contextmenu", (e) =>
    e.preventDefault(),
  );
  // Scope selection suppression to the desktop surface, preserving the hidden
  // textarea's native keyboard/IME editing and programmatic selection.
  listen(stage, "selectstart", (e) => e.preventDefault());
  listen(stage, "dragstart", (e) => e.preventDefault());
  const normalizedKey = (code) =>
    /^(Shift|Control|Alt|Meta)Right$/.test(code)
      ? code.replace(/Right$/, "Left")
      : code;
  // Remote key state: a key is held from its first keydown until its keyup.
  // macOS sends no keyup for keys first pressed while Command is held (Cmd+C);
  // only those are released together with Command. Membership is decided once,
  // on the not-held -> held transition, so auto-repeat never reclassifies a key.
  const hardwareKeys = new Set();
  const commandKeys = new Set();
  // The wire accepts only left modifier codes. Keep the physical side locally
  // so releasing one side leaves the wire key held until both sides are up.
  const heldModifierSides = new Set();
  const isModifier = (code) => /^(Shift|Control|Alt|Meta)Left$/.test(code);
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
    hardwareKeys.clear();
    commandKeys.clear();
    heldModifierSides.clear();
  }
  function releaseHardwareInput() {
    if (hardwareKeys.size || hardwareMouse) release();
  }
  function suspendHardwareInput() {
    if (
      !pending.length && !hardwareKeys.size && !hardwareMouse && !heldMouse.size &&
      !drag && !pointers.size && !deviceContacts.size && !wheelY && !nativeTouchpad?.down
    ) return;
    // A native blur ends the user's input intent. Keep the sent batch and
    // its ACK fence, but discard everything that has not reached the channel.
    // View-only may already have queued a release with control turned off.
    if (control) pending = [];
    tapRelease = null;
    release();
  }
  // Desktop only. Cmd/Ctrl+V holds the queue until the controller has pushed
  // the local clipboard (or `inputGate` / the deadline releases it); Cmd/Ctrl+C
  // and +X ask it to pull the computer's new copy soon after. Both are intents:
  // the keys themselves still reach the computer unchanged.
  function clipboardShortcut(e, code) {
    const chord = clipboardModifier === "meta" ? e.metaKey : e.ctrlKey;
    if (!config.desktop || e.repeat || e.altKey || !chord) return;
    if (code === "KeyV") {
      inputGateUntil = performance.now() + 1200;
      post({ type: "clipboardIntent", action: "paste" });
    } else if (code === "KeyC" || code === "KeyX")
      post({ type: "clipboardIntent", action: "copy" });
  }
  // Android can report IME handling as Process (or legacy key code 229)
  // before the composition starts or after it commits.
  const androidImeKey = (e) =>
    composing || e.isComposing || e.keyCode === 229 || e.key === "Process";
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
    // The focused textarea delivers characters through input (and editing
    // keys through beforeinput). Forwarding their keydown too types twice on
    // iOS, where the software keyboard reports both events.
    if (
      (config.desktop || keyboardEnabled) &&
      editing &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      (e.key?.length === 1 ||
        e.key === "Process" ||
        e.key === "Dead" ||
        (keyboardEnabled && ["Backspace", "Enter"].includes(e.code)))
    )
      return;
    const code = normalizedKey(e.code);
    if (control && validKeys.has(code)) {
      e.preventDefault();
      if (androidHardwareInput && e.repeat && !hardwareKeys.has(code)) return;
      clipboardShortcut(e, code);
      pressKey(code, e.code, e.repeat);
    }
  });
  listen(document, "keyup", (e) => {
    const code = normalizedKey(e.code);
    // A physical key pressed before composition still needs its remote keyup.
    if (
      releaseKey(code, control && validKeys.has(code), e.code) &&
      (!androidHardwareInput || !androidImeKey(e))
    )
      e.preventDefault();
  });
  if (androidHardwareInput) {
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
  // A height-only resize is the keyboard or a panel: hold a visible cursor
  // where it was on screen, then move only as far as the new size requires.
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
  // Keep one bounded frame in this document only; never persist desktop pixels.
  // Snapshot before detaching the track. A JPEG fallback already lives in image.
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
      /* Keep the previous compatibility frame if WebKit cannot read video. */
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
    // Keep the JPEG decoded and painted as a backing layer. Promote the video
    // only after its first frame; removing the image exposes WebKit repaint gaps.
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
    // Local consent is bounded by the host's picker lifetime. Reuse this retry
    // timer without consuming the finite network-recovery attempts.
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
        // Gathering continues after the offer; the serial exchange flushes late addresses.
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
      // A small control request routed over the live data channel. The host
      // only receives it after advertising support; otherwise the parent uses
      // the relay. `sent` tells the parent whether the channel took it.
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
      // The host kept this peer, but the picture may now come from another display.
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
      case "focusHardware":
        if (!androidHardwareInput) break;
        if (message.enabled === false) {
          if (!hardwareInputEnabled) break;
          hardwareInputEnabled = false;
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
        const before = layout(),
          previousTopInset = viewportTopInset,
          previousBottomInset = viewportBottomInset,
          keyboardOpen = fillHeight && message.keyboardOpen === true;
        const keepHorizontal =
          fillHeight && (keyboardOpen || keyboardViewportOpen);
        // Hiding the rail for the keyboard must not enlarge a width-fitted desktop.
        if (keyboardOpen && (!keyboardViewportOpen || !keyboardFitWidth)) {
          keyboardFitWidth = { stageWidth: stage.clientWidth, width: viewportWidth() };
        }
        if (!keyboardOpen) keyboardFitWidth = null;
        // Opening is observable before the native keyboard has a measured height.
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
        // Hiding the side toolbar changes the viewport center. Keep the image's
        // actual horizontal position instead of following that center sideways.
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
            // A visible cursor holds still; otherwise move just enough to
            // show it. Closing first returns to the normal pan limits.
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
          // Restoring the toolbar can cover the cursor even after a zero-height opening.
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
        // Clear instead of forcing visible: the stylesheet hides an image with
        // no frame yet, otherwise the browser paints a broken-image box.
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
          // A new lease waits for the native screen to own foreground focus.
          hardwareInputEnabled = false;
          showKeyboard(false);
        }
        release();
        pending = [];
        sending = false;
        seq = 0;
        epoch = message.epoch;
        macKeyboard = config.desktop && message.macKeyboard === true;
        clipboardModifier =
          message.clipboardModifier === "meta" ? "meta" : "control";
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
        // Orientation can change which side insets apply after the DOM has
        // already resized. Report that final area even without another resize.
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
        // A local view-only switch keeps host control, so its release must
        // still reach the host even if a batch was waiting for its ACK.
        const releaseHost =
          control && message.enabled !== true && message.release === true;
        release();
        // A new control intent abandons the previous relay batch. Advance the
        // existing sequence fence so a late old ACK cannot unlock a new batch.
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
        // Include actual size even when it lies outside the fit-relative range.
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
      // Cover the viewport instead of fitting inside it (a device screen whose
      // shape differs from the phone's); the overflow stays pannable.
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
        if (message.epoch === epoch && message.sequence === seq)
          sending = false;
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
        closeRtc(message.preserveFrame === true);
        updateMouseButtons();
        render();
        break;
    }
  }
  // iOS can report equal left/right safe areas in both landscape directions.
  // Its interface angle distinguishes the notch side even on a 180-degree turn.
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
