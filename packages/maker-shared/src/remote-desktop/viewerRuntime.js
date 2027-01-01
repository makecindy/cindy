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
      const MIN_LOSS_PACKETS = 20;
      const receivedCounter = counter(video?.packetsReceived);
      const lostCounter = counter(video?.packetsLost, true);
      let sample = video && Number.isFinite(video.timestamp)
        ? {
            id: video.id,
            ssrc: video.ssrc,
            path: pair?.id,
            bytes: counter(video.bytesReceived),
            frames: counter(video.framesDecoded),
            received: receivedCounter,
            lost: lostCounter,
            lossBase: { received: receivedCounter, lost: lostCounter, time: video.timestamp },
            time: video.timestamp,
            unambiguous: videos.length === 1 && !!transport?.selectedCandidatePairId && !!pair?.id,
          }
        : null;
      let bytesPerSecond = null, decodedFps = null, packetLossPercent = null, lossPending = false;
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
            const frames = delta("frames");
            if (frames !== null) decodedFps = frames * 1000 / elapsed;
            const fallbackBase = {
              received: previous.received,
              lost: previous.lost,
              time: previous.time,
            };
            const carriedBase = previous.lossBase;
            const carriedElapsed = carriedBase ? sample.time - carriedBase.time : 0;
            const base =
              carriedBase && carriedElapsed > 0 && carriedElapsed <= 5000
                ? carriedBase
                : fallbackBase;
            if (
              sample.received !== null &&
              sample.lost !== null &&
              base.received !== null &&
              base.lost !== null &&
              sample.received >= base.received &&
              sample.lost >= base.lost
            ) {
              const received = sample.received - base.received;
              const lost = sample.lost - base.lost;
              const total = received + lost;
              if (total > 0) {
                if (lost === 0) packetLossPercent = 0;
                else if (total >= MIN_LOSS_PACKETS) packetLossPercent = lost * 100 / total;
                else {
                  sample.lossBase = base;
                  lossPending = true;
                }
              }
            }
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
        lossPending,
        sample: sample && [sample.bytes, sample.frames, sample.received, sample.lost].some((value) => value !== null) ? sample : null,
        route: path,
      };
    };

  /* END NETWORK_STATS */ const stage = find("stage"),
    image = find("image"),
    video = find("video"),
    cursor = find("cursor");
  if (config.desktop && stage.tabIndex < 0) stage.tabIndex = 0;
  const fastVideo =
    config.lowLatencyVideo &&
    typeof globalThis.MediaStreamTrackProcessor === "function"
      ? document.createElement("canvas")
      : null;
  const fastVideoContext =
    fastVideo?.getContext("2d", { desynchronized: true, alpha: false }) ??
    null;
  if (fastVideo && fastVideoContext) {
    fastVideo.id = "video-fast";
    fastVideo.setAttribute("aria-hidden", "true");
    Object.assign(fastVideo.style, {
      position: "absolute",
      pointerEvents: "none",
      display: "none",
      zIndex: "2",
    });
    video.after(fastVideo);
    listen(fastVideo, "contextlost", stopFastVideo);
  }
  let fastVideoFeed = null;
  function stopFastVideo() {
    if (fastVideoFeed) fastVideoFeed.stop();
    fastVideoFeed = null;
    if (fastVideo) fastVideo.style.display = "none";
  }
  function startFastVideo(track) {
    stopFastVideo();
    if (!fastVideoContext || !fastVideo.isConnected || fastVideoContext.isContextLost?.()) return;
    const afterIdle = config.lowLatencyVideo === "after-idle";
    if (afterIdle && typeof video.requestVideoFrameCallback !== "function") return;
    let copy, reader;
    try {
      copy = track.clone();
      reader = new globalThis.MediaStreamTrackProcessor({
        track: copy,
        maxBufferSize: 1,
      }).readable.getReader();
    } catch {
      copy?.stop();
      return;
    }
    let stopped = false;
    const previousVisibility = video.style.visibility;
    const idleGapMs = 250, motionGapMs = 90, motionFrames = 5;
    let lastDecodedAt = null, continuous = 0, paintedRtp = null, handoff = null;
    function returnToVideo(_, metadata) {
      handoff = null;
      if (stopped) return;
      if (!Number.isInteger(metadata?.rtpTimestamp)) {
        stopFastVideo();
        return;
      }
      if (continuous >= motionFrames && metadata.rtpTimestamp === paintedRtp) {
        video.style.visibility = previousVisibility;
        fastVideo.style.display = "none";
      }
    }
    const feed = {
      stop() {
        stopped = true;
        if (handoff !== null) video.cancelVideoFrameCallback?.(handoff);
        video.style.visibility = previousVisibility;
        reader.cancel().catch(() => {});
        copy.stop();
      },
    };
    fastVideoFeed = feed;
    const pump = async () => {
      try {
        while (!stopped) {
          const { value: frame, done } = await reader.read();
          if (done) break;
          try {
            if (stopped) break;
            if (afterIdle) {
              const now = performance.now();
              const gap = lastDecodedAt === null ? 0 : now - lastDecodedAt;
              lastDecodedAt = now;
              if (!videoPresented || (fastVideo.style.display !== "block" && gap <= idleGapMs))
                continue;
              paintedRtp = frame.metadata?.()?.rtpTimestamp;
              if (!Number.isInteger(paintedRtp)) break;
              continuous = gap <= motionGapMs ? continuous + 1 : 0;
            }
            const width = frame.displayWidth,
              height = frame.displayHeight;
            if (fastVideo.width !== width || fastVideo.height !== height) {
              fastVideo.width = width;
              fastVideo.height = height;
            }
            fastVideoContext.drawImage(frame, 0, 0, width, height);
            if (videoPresented && fastVideo.style.display !== "block") {
              fastVideo.style.display = "block";
              video.style.visibility = "hidden";
            }
            if (afterIdle && continuous >= motionFrames && handoff === null)
              handoff = video.requestVideoFrameCallback(returnToVideo);
          } finally {
            frame.close();
          }
        }
      } catch {}
      if (fastVideoFeed === feed) stopFastVideo();
    };
    pump();
  }
  const bg = find("bg") || null,
    bgCanvas = find("bg-canvas") || null,
    bgContext = bgCanvas ? bgCanvas.getContext("2d") : null;
  const reducedBackdrop =
    config.desktop ||
    (!config.nativeMedia && /\bAndroid\b/i.test(window.navigator?.userAgent || ""));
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
    swapCmdCtrl = false,
    localIme = false,
    extendedKeys = false,
    pc = null,
    dc = null,
    seq = 0,
    moveSeq = 0,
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
  const MAX_PENDING_INPUTS = 64;
  let pending = [],
    pendingSince = 0,
    sending = false,
    inputGateUntil = 0,
    clipboardModifier = "control",
    pasteOnHost = false,
    ctrlPasteOnHost = false,
    ctrlPasteAsInput = false,
    desktopFiles = false,
    fileClipboard = false,
    uploadingFiles = false,
    fileDragOrigin = null,
    hostPaste = null,
    hostPasteSerial = 0,
    cx = 0.5,
    cy = 0.5,
    drag = false,
    start = null,
    last = null,
    multi = null,
    hold = null,
    panned = false,
    moved = false;
  const pointers = new Map();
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
  const extendedKeySet = new Set([
    "CapsLock",
    "ShiftRight",
    "ControlRight",
    "AltRight",
    "MetaRight",
  ]);
  const desktopUsesTextInput = () => config.desktop && (localIme || deviceTouch);
  const desktopFocusTarget = () =>
    desktopUsesTextInput() ? keyboardInput : stage;
  let keyboardEnabled = false,
    resumeKeyboard = false,
    composing = false,
    reportedComposition = "";
  const keyboardSentinel = "\u200b";
  function reportComposition(text) {
    const next = composing ? text : "";
    if (next === reportedComposition) return;
    reportedComposition = next;
    post({ type: "composition", active: composing && next.length > 0, text: next });
  }
  function resetKeyboard() {
    keyboardInput.value = keyboardSentinel;
    keyboardInput.setSelectionRange(1, 1);
  }
  function showKeyboard(enabled, recovering = false) {
    resumeKeyboard =
      recovering &&
      config.desktop &&
      !document.hidden &&
      document.activeElement === desktopFocusTarget() &&
      document.hasFocus();
    keyboardEnabled = enabled && control;
    if (config.desktop) keyboardInput.readOnly = !keyboardEnabled;
    if (!keyboardEnabled) {
      composing = false;
      reportComposition("");
      resetKeyboard();
      keyboardInput.blur();
      if (config.desktop && document.activeElement === stage) stage.blur();
      return;
    }
    if (config.desktop && !desktopUsesTextInput()) {
      composing = false;
      reportComposition("");
      resetKeyboard();
      if (document.activeElement === keyboardInput) keyboardInput.blur();
      if (document.activeElement !== stage) stage.focus({ preventScroll: true });
      return;
    }
    if (composing) return;
    if (config.desktop && document.activeElement === keyboardInput) return;
    keyboardInput.blur();
    resetKeyboard();
    keyboardInput.focus({ preventScroll: true });
  }
  function keyboardKey(code) {
    if (!keyboardEnabled || !control) return;
    queue({ kind: "key", code, down: true });
    queue({ kind: "key", code, down: false });
    flush();
  }
  function commitKeyboard() {
    if (!keyboardEnabled || !control || composing) return;
    const text = keyboardInput.value.replace(keyboardSentinel, "");
    if (text) {
      let chunk = "";
      let encodedLength = 0;
      for (const character of text) {
        const size = /[\u0000-\u001f\ud800-\udfff]/u.test(character)
          ? 6
          : character === '"' || character === "\\" ? 2 : character.length;
        if (chunk.length + character.length > 4096 || encodedLength + size > 8192) {
          queue({ kind: "text", text: chunk });
          chunk = "";
          encodedLength = 0;
        }
        chunk += character;
        encodedLength += size;
      }
      if (chunk) queue({ kind: "text", text: chunk });
      flush();
    }
    resetKeyboard();
  }
  listen(keyboardInput, "compositionstart", (e) => {
    composing = true;
    reportComposition(
      keyboardInput.value.replace(keyboardSentinel, "") || e.data || "",
    );
  });
  listen(keyboardInput, "compositionupdate", (e) => {
    composing = true;
    reportComposition(
      keyboardInput.value.replace(keyboardSentinel, "") || e.data || "",
    );
  });
  listen(keyboardInput, "compositionend", () => {
    composing = false;
    reportComposition("");
    commitKeyboard();
  });
  listen(keyboardInput, "input", (e) => {
    if (composing || e.isComposing)
      reportComposition(keyboardInput.value.replace(keyboardSentinel, ""));
    else commitKeyboard();
  });
  listen(keyboardInput, "beforeinput", (e) => {
    if (composing || e.isComposing) return;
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
  let showMouseButtons = false,
    wheelY = null;
  function resetWheel() {
    wheelY = null;
    wheelGrip.style.transform = "translateY(0px)";
  }
  listen(document, "visibilitychange", () => {
    if (document.hidden) resumeKeyboard = false;
    resetStats();
    updateFirstFrameDeadline();
  });
  const post = (message, session = epoch) => postMessage({ ...message, epoch: session });
  const clamp = (v) => Math.max(0, Math.min(1, v));
  let fillHeight = false;
  let fitToInsets = false;
  const usesViewportInsets = () => viewerSized || fitToInsets;
  let panAnimation = null,
    viewportRightInset = 0,
    viewportLeftInset = 0,
    viewportBottomInset = 0,
    viewportTopInset = 0,
    portraitKeyboardTopInset = 0;
  let keyboardView = null,
    keyboardFrame = null,
    keyboardShift = 0,
    lastTap = null,
    keepTouchPosition = false;
  let cursorNeedsEntry = true,
    manualViewMoved = false,
    followRest = null,
    shown = null;
  const insetForSize = (inset, size) => Math.min(inset, Math.max(0, size - 1));
  const viewportTop = () => insetForSize(viewportTopInset, stage.clientHeight);
  const viewportBottom = () => {
    const resized = keyboardView?.overlay
      ? Math.max(0, keyboardView.stageHeight - stage.clientHeight) : 0;
    return insetForSize(Math.max(0, viewportBottomInset - resized), stage.clientHeight);
  };
  const viewportLeft = () =>
    fillHeight ? insetForSize(viewportLeftInset, stage.clientWidth) : 0;
  const usableHeight = () =>
    Math.max(1, stage.clientHeight - viewportTop() - viewportBottom());
  const viewportHeight = () =>
    keyboardView?.height ?? (usesViewportInsets() ? usableHeight() : Math.max(1, stage.clientHeight));
  const viewportWidth = () =>
    Math.max(
      1,
      stage.clientWidth -
        viewportLeft() -
        (fillHeight ? insetForSize(viewportRightInset, stage.clientWidth) : 0),
    );
  const verticalOffset = (height) =>
    keyboardShift + (keyboardView?.top ?? normalOffset(height));
  const normalOffset = (height) =>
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
  const touchAtFit = () =>
    !config.desktop && mode === "touch" && zoom <= 1 && !keyboardView;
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
            keyboardView?.width ?? viewportWidth(),
            viewportHeight(),
            dw,
            dh,
            zoom,
            fx,
            fy,
            config.desktop ? fillHeight && !viewerSized : false,
            config.desktop ? 1 : 0.1,
          );
    const centered = touchAtFit() && !keepTouchPosition;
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
    if (nativeVideoActive || (!epoch && !image.src)) {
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
    if (
      reducedBackdrop &&
      bgLoopFrame !== null &&
      bgAxis === seg.axis &&
      bgLayout?.vw === vw && bgLayout.vh === vh &&
      bgLayout.w === seg.w && bgLayout.h === seg.h
    ) return;
    bgLayout = { vw, vh, w: seg.w, h: seg.h };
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
    bgDpr = reducedBackdrop ? 0.25 : Math.min(2, window.devicePixelRatio || 1);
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
    bgLayout = null,
    bgAxis = "x",
    bgDpr = 1,
    bgDrawFrame = null,
    bgLoopFrame = null,
    bgDrawnAt = -Infinity,
    bgTrailing = null;
  const bgIntervalMs = reducedBackdrop ? 100 : 0;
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
    const wait = bgIntervalMs - (performance.now() - bgDrawnAt);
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
    if (bgDrawFrame !== null) cancelAnimationFrame(bgDrawFrame);
    bgDrawFrame = null;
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
    if (keyboardView) {
      const bottom = stage.clientHeight - viewportBottom();
      const top = Math.min(viewportTop(), bottom);
      const slack = Math.min(48, (bottom - top) / 4);
      bounds.minY = Math.min(top, bottom - r.height) - slack;
      bounds.maxY = Math.max(top, bottom - r.height) + slack;
    }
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
  function stopKeyboardAnimation() {
    if (keyboardFrame !== null) cancelAnimationFrame(keyboardFrame);
    keyboardFrame = null;
  }
  function resetKeyboardView() {
    stopKeyboardAnimation();
    keyboardView = null;
    keyboardShift = 0;
    lastTap = null;
    keepTouchPosition = false;
  }
  function rememberTap(up) {
    tapRelease = up;
    lastTap = { y: up.y, at: performance.now() };
    if (keyboardView) {
      keyboardView.anchor = lastTap;
      keyboardView.manual = false;
    }
  }
  function beginKeyboardView() {
    stopPanAnimation();
    stopKeyboardAnimation();
    if (touchAtFit() && !keepTouchPosition) fx = fy = 0.5;
    keyboardView = {
      stageWidth: stage.clientWidth,
      stageHeight: stage.clientHeight,
      width: viewportWidth(),
      height: viewportHeight(),
      availableHeight: usableHeight(),
      top: normalOffset(layout().height),
      anchor: lastTap && performance.now() - lastTap.at < 5000 ? lastTap : null,
      manual: false,
      motionMs: 0,
      closing: false,
    };
  }
  function rebaseKeyboardView() {
    const previous = keyboardView;
    resetKeyboardView();
    if (!previous || previous.closing) return;
    beginKeyboardView();
    keyboardView.overlay = previous.overlay;
    keyboardView.motionMs = previous.motionMs;
    keyboardView.anchor = previous.manual ? null : previous.anchor;
    positionKeyboard(0);
  }
  function keyboardTarget() {
    const r = layout(), baseY = r.y - keyboardShift;
    const bottom = stage.clientHeight - viewportBottom();
    const top = Math.min(bottom, Math.max(viewportTop(), portraitKeyboardTopInset));
    const edge = bottom - (baseY + r.height);
    if (!fillHeight && zoom === 1 && r.height <= bottom - top)
      return Math.min(0, edge);
    const anchor = keyboardView.anchor;
    if (!anchor) return remoteCursor || localCursorAwake
      ? revealedBy(r.x + cx * r.width, baseY + cy * r.height).dy : 0;
    const y = baseY + anchor.y * r.height;
    if (bottom >= keyboardView.stageHeight || y > keyboardView.stageHeight || y < top) return 0;
    const safeBottom = bottom - Math.min(12, (bottom - top) / 4);
    if (y <= bottom) return Math.min(0, safeBottom - y);
    return Math.min(safeBottom - y, Math.max((top + bottom) / 2 - y, edge));
  }
  function positionKeyboard(duration, resizing = false) {
    const view = keyboardView;
    if (view.manual && !view.closing && view.wasClosing !== true) return;
    const from = keyboardShift;
    const to = view.closing ? 0
      : view.manual ? view.manualShift ?? from
      : keyboardTarget() * (1 - (view.slide ?? 0));
    if (keyboardFrame !== null && view.target === to && view.wasClosing === view.closing)
      return;
    stopKeyboardAnimation();
    view.target = to;
    view.wasClosing = view.closing;
    const started = performance.now();
    const ms = reducedMotion.matches || (resizing && Math.abs(to - from) < 24)
      ? 0 : duration;
    const advance = (now) => {
      const elapsed = Math.max(0, now - started);
      const progress = ms && from !== to ? Math.min(1, elapsed / ms) : 1;
      const previous = keyboardShift;
      keyboardShift = progress === 0 ? from : to + (from - to) * (1 - progress) ** 3;
      const waiting = view.closing && stage.clientHeight < view.stageHeight - 1 && elapsed < 600;
      if (progress === 1 && view.closing && !waiting) {
        keyboardView = null;
        if (now !== started) reportViewport();
      }
      keyboardFrame = progress < 1 || waiting ? requestAnimationFrame(advance) : null;
      if (now !== started && (previous !== keyboardShift || !keyboardView)) render();
    };
    advance(started);
  }
  function takeKeyboardControl() {
    lastTap = null;
    if (!keyboardView || keyboardView.closing) return;
    stopKeyboardAnimation();
    keyboardView.manual = true;
    keyboardView.manualShift = keyboardShift;
    if (mode === "touch") keepTouchPosition = true;
  }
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
    lastTap = null;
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
    if (snap && !config.desktop && targetZoom === 1 && !keyboardView) {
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
  let portraitWidth = 0;
  function setPortraitCrop(width) {
    if (!Number.isInteger(width) || width < 0 || width > 16384 || width === portraitWidth)
      return;
    portraitWidth = width;
    render();
  }
  function render(resendViewport = false) {
    const r = layout();
    const previous = shown;
    shown = {
      ...r,
      stageWidth: stage.clientWidth,
      cursorBounds: cursorViewport(0),
    };
    if (
      config.nativeMedia && epoch &&
      (resendViewport || !previous || previous.x !== r.x || previous.y !== r.y ||
        previous.width !== r.width || previous.height !== r.height)
    )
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
    for (const el of fastVideo ? [image, video, fastVideo] : [image, video]) {
      const crop = el !== image && portraitWidth >= 64 ? Math.ceil(portraitWidth / 4) * 4 - portraitWidth : 0;
      el.style.width = r.width * (crop ? 1 + crop / portraitWidth : 1) + "px";
      if (el !== image)
        el.style.clipPath = crop ? "inset(0 " + r.width * crop / portraitWidth + "px 0 0)" : "";
      el.style.height = r.height + "px";
      el.style.left = r.x + "px";
      el.style.top = r.y + "px";
    }
    clipNetworkStatus(r);
    paintBackground();
    renderCursor(r);
  }
  function renderMovement() {
    if (nativeVideoActive && shown) {
      const r = layout();
      if (r.x === shown.x && r.y === shown.y && r.width === shown.width && r.height === shown.height) {
        renderCursor(r);
        return;
      }
    }
    render();
  }
  function renderCursor(r) {
    const directTouch = mode === "touch" && !nativeTouchpad;
    const touchFeedback = control && directTouch && touchCursorVisible;
    const cursorX = directTouch && touchCursor ? touchCursor.x : cx;
    const cursorY = directTouch && touchCursor ? touchCursor.y : cy;
    cursor.style.transition =
      directTouch && !touchFeedback && !reducedMotion.matches
        ? "opacity 120ms ease-out"
        : "none";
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
    if (config.desktop) {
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
      (!nativeOwnsCursor && (!remoteCursor || mode !== "pointer" ||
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
  function clearCursor() {
    clearTimeout(touchCursorTimer);
    touchCursorVisible = false;
    touchCursor = null;
    localCursorAwake = false;
    remoteCursor = null;
    cursorImage.removeAttribute("src");
  }
  function resetCursor() {
    clearCursor();
    render();
  }
  let dcFlushTimer = null;
  let lastDcFlush = -Infinity;
  const DIRECT_INPUT_COALESCE_MS = 4;
  let nativeFlushScheduled = false;
  function isUnorderedMoveBatch(events) {
    return (
      events.length > 0 &&
      events.every(
        (event) =>
          event.kind === "move" || (event.kind === "touch" && onlyMoves(event)),
      )
    );
  }
  function moveChannelReady() {
    return moveDc?.readyState === "open" && moveDc.bufferedAmount < 16384;
  }
  function directChannelReady() {
    return (
      !pasteOnHost &&
      pc?.connectionState === "connected" &&
      dc &&
      dc.readyState === "open" &&
      (dc.bufferedAmount < 16384 ||
        (config.desktop && pending.length === 1 && pending[0].kind === "move" && moveChannelReady()))
    );
  }
  function scheduleDirectFlush(immediate) {
    if (sending || hostPaste || inputGateUntil) return;
    if (nativeVideoActive) {
      if (nativeFlushScheduled) return;
      nativeFlushScheduled = true;
      Promise.resolve().then(() => {
        nativeFlushScheduled = false;
        if (nativeVideoActive && epoch && control) flush();
      });
      return;
    }
    if (!directChannelReady()) return;
    const now = performance.now();
    const wait = immediate
      ? 0
      : Math.max(0, DIRECT_INPUT_COALESCE_MS - (now - lastDcFlush));
    if (wait === 0) {
      clearTimeout(dcFlushTimer);
      dcFlushTimer = null;
      flush();
      return;
    }
    if (dcFlushTimer === null) {
      dcFlushTimer = setTimeout(() => {
        dcFlushTimer = null;
        flush();
      }, wait);
    }
  }
  function queue(event, deferFlush = false) {
    if (!control || (uploadingFiles && event.kind !== "release")) return;
    if (event.kind === "button" || event.kind === "scroll") sendDeferredCommand();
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
    if (pending.length > MAX_PENDING_INPUTS) {
      pending = [{ kind: "release" }];
      control = false;
      post({ type: "inputOverflow" });
      return;
    }
    if (!deferFlush) {
      const coalesced =
        event.kind === "move" ||
        event.kind === "scroll" ||
        (event.kind === "touch" && onlyMoves(event));
      scheduleDirectFlush(!coalesced);
    }
  }
  const MAX_INPUT_JSON_UNITS = 16_384;
  const MAX_INPUT_PAYLOAD_BYTES = 32_768 - 128;
  const MAC_PHYSICAL_KEY_STEPS = 500;
  const MAC_MODIFIER_RELEASE_AND_RESTORE = 2 * 9;
  const SHIFT_OPTION_STEPS = 2;
  const MAX_FALLBACK_PASTE_CODE_POINTS = Math.floor(
    (MAC_PHYSICAL_KEY_STEPS - MAC_MODIFIER_RELEASE_AND_RESTORE - SHIFT_OPTION_STEPS) / (2 + SHIFT_OPTION_STEPS),
  );
  let fallbackPasteBytes = MAX_INPUT_PAYLOAD_BYTES;
  const NATIVE_INPUT_ACK_TIMEOUT_MS = 10_000;
  const INPUT_BUCKET_MS = 100;
  const dispatchedInput = [];
  function recentInput(now) {
    while (dispatchedInput.length && dispatchedInput[0].expires <= now)
      dispatchedInput.shift();
    return dispatchedInput;
  }
  function reserveNativeInput(events) {
    if (!ctrlPasteAsInput) return;
    const now = globalThis.performance.now();
    const expires = Math.ceil(now / INPUT_BUCKET_MS) * INPUT_BUCKET_MS + NATIVE_INPUT_ACK_TIMEOUT_MS;
    const bytes = utf8Bytes(JSON.stringify(events)) + 1;
    const last = recentInput(now).at(-1);
    if (last?.expires === expires) last.bytes += bytes;
    else dispatchedInput.push({ expires, bytes });
  }
  function utf8Bytes(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        bytes += 4;
        i++;
      } else bytes += 3;
    }
    return bytes;
  }
  function takeInputBatch(pasteAt) {
    const limit = Math.min(MAX_PENDING_INPUTS, pasteAt < 0 ? pending.length : pasteAt);
    if (limit > 1 && pending.some((event) => event.kind === "text")) {
      let units = 1;
      let bytes = 1;
      let boundary = 0;
      let hasText = false;
      for (let i = 0; i < limit; i++) {
        if (ctrlPasteAsInput && pending[i].kind === "text") {
          if (hasText) return pending.splice(0, i);
          hasText = true;
        }
        if (pending[i].kind === "text" || pending[i - 1]?.kind === "text") boundary = i;
        const serialized = JSON.stringify(pending[i]);
        units += serialized.length + 1;
        bytes += utf8Bytes(serialized) + 1;
        if (boundary && (units > MAX_INPUT_JSON_UNITS || bytes > MAX_INPUT_PAYLOAD_BYTES))
          return pending.splice(0, boundary);
      }
    }
    return pending.splice(0, limit);
  }
  let tapRelease = null;
  function flush() {
    if (!pending.length || hostPaste) return;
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
    const pasteAt = pending.findIndex((event) => event.kind === "hostPaste");
    if (pasteAt === 0) {
      hostPaste = pending.shift();
      if (hostPaste.fileAction)
        post({ type: "fileIntent", action: hostPaste.fileAction, pasteId: hostPaste.id });
      else post({ type: "clipboardIntent", action: "paste", pasteId: hostPaste.id });
      return;
    }
    const direct = directChannelReady();
    if (!direct && !pasteOnHost && pc?.connectionState === "connected" && dc?.readyState === "open") return;
    const events = takeInputBatch(pasteAt);
    reserveNativeInput(events);
    const fieldTap = tapRelease !== null && events.at(-1) === tapRelease;
    if (fieldTap) tapRelease = null;
    if (direct) {
      clearTimeout(dcFlushTimer);
      dcFlushTimer = null;
      lastDcFlush = performance.now();
      const useMoveChannel =
        !fieldTap && isUnorderedMoveBatch(events) && moveChannelReady();
      try {
        if (useMoveChannel) {
          const sequence = ++moveSeq;
          moveDc.send(JSON.stringify({ sequence, after: lastChannelSequence, events }));
        } else {
          const sequence = ++seq;
          dc.send(JSON.stringify({ sequence, events }));
          lastChannelSequence = sequence;
          if (fieldTap) post({ type: "fieldTap", sequence });
        }
        if (pending.length) pendingSince = performance.now();
      } catch {
        pending = [];
        control = false;
        release();
        post({ type: "inputOverflow" });
      }
    } else {
      const sequence = ++seq;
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
  cleanups.push(() => {
    clearInterval(inputTimer);
    clearTimeout(dcFlushTimer);
    dcFlushTimer = null;
  });
  function release() {
    deviceContacts.clear();
    nativeTouchpad = null;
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
    }
    forgetKeys();
    if (control) {
      queue({ kind: "release" });
      flush();
    }
    heldMouse.clear();
    clearFileDrag();
    wheelRestX = wheelRestY = 0;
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
      if (!control || !showMouseButtons || heldMouse.has(button)) return;
      clearTimeout(hold);
      if (start) start.usedMouseButton = true;
      if (nativeTouchpad?.down) nativeTouchpad.usedMouseButton = true;
      if (!e.nativeInput) el.setPointerCapture(e.pointerId);
      heldMouse.set(button, e.pointerId);
      pressPoint = { x: cx, y: cy };
      queue({ kind: "button", button, down: true, x: cx, y: cy });
      flush();
      updateMouseButtons();
    });
    const up = (e) => {
      e.preventDefault();
      if (heldMouse.get(button) !== e.pointerId) return;
      heldMouse.delete(button);
      const up = { kind: "button", button, down: false, x: cx, y: cy };
      if (!config.desktop && button === 0 && e.type === "pointerup" &&
          pressPoint?.x === cx && pressPoint?.y === cy) rememberTap(up);
      pressPoint = null;
      queue(up);
      flush();
      updateMouseButtons();
    };
    listenMouse(el, "pointerup", up);
    listenMouse(el, "pointercancel", up);
    listenMouse(el, "lostpointercapture", up);
    listenMouse(el, "click", (e) => {
      if (e.detail === 0 && control && showMouseButtons) {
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
    if (!control || !showMouseButtons || wheelY) return;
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
    if (e.detail === 0 && control && showMouseButtons) {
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
    const y =
      r.height > vh
        ? bounded(r.y - velocity(p.y, vh) * 720 * dt, vh - r.height, 0)
        : r.y;
    if (Math.abs(x - r.x) < 0.001 && Math.abs(y - r.y) < 0.001) return;
    stopPanAnimation();
    manualViewMoved = true;
    place(x, y, r);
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
  const fileTarget = config.desktop ? find("file-target") : null;
  let fileHoverFrame = null, fileHoverPoint = null;
  function clearFileDrag() {
    if (fileHoverFrame !== null) cancelAnimationFrame(fileHoverFrame);
    fileHoverFrame = fileHoverPoint = null;
    fileDragOrigin = null;
    if (fileTarget) {
      fileTarget.hidden = true;
      fileTarget.removeAttribute("data-active");
    }
  }
  function insideFileTarget(e) {
    if (!fileTarget || fileTarget.hidden) return false;
    const r = fileTarget.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right &&
      e.clientY >= r.top && e.clientY <= r.bottom;
  }
  if (config.desktop) {
    for (const type of ["dragover", "drop"]) {
      listen(stage, type, (e) => {
        e.preventDefault();
        if (!e.dataTransfer || !e.isTrusted || !e.dataTransfer.types.includes("Files")) return;
        const local = desktopPoint(e);
        const allowed = desktopFiles && control && !uploadingFiles && !deviceTouch && insideDesktop(local);
        if (type === "dragover") {
          e.dataTransfer.dropEffect = allowed ? "copy" : "none";
        } else if (allowed && e.dataTransfer.files.length) {
          showKeyboard(true);
          post({ type: "fileDrop", files: Array.from(e.dataTransfer.files), point: point(local) });
        }
      });
    }
  }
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
      if (e.button === 0 && desktopFiles && e.isTrusted)
        fileDragOrigin = { x: e.clientX, y: e.clientY };
    } else if (!heldMouse.delete(e.button)) return;
    queue({ kind: "button", button: e.button, down, x: cx, y: cy });
    flush();
    render();
  }
  function click(button = 0) {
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
    queue({ kind: "button", button, down: true, x: cx, y: cy }, true);
    const up = { kind: "button", button, down: false, x: cx, y: cy };
    if (!config.desktop && control && button === 0) rememberTap(up);
    queue(up);
  }
  function pan(dx, dy) {
    if (touchAtFit() || (keyboardView && start && !moved)) return;
    takeKeyboardControl();
    panned = true;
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
        if (!multi.candidate)
          multi.candidate = {
            at: Date.now(),
            d: next.d,
            zoom,
            anchor: point(next, false),
          };
        const centeredPinch = !multi.kind && span >= 2 * pinchSlop && span > 4 * travel;
        if (centeredPinch || Date.now() - multi.candidate.at >= 40) {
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
      takeKeyboardControl();
      if (!keyboardView) keepTouchPosition = false;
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
      if (!config.desktop && !keyboardView && mode === "touch" && zoom > 1) {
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
      lastTap = null;
      const dx = next.x - multi.lastX,
        dy = next.y - multi.lastY;
      if (control && mode !== "pan") {
        const sx = multi.restX - dx,
          sy = multi.restY - dy,
          wx = Math.trunc(sx),
          wy = Math.trunc(sy);
        multi.restX = sx - wx;
        multi.restY = sy - wy;
        if (!multi.aimed && (wx || wy) && insideDesktop(next)) {
          const p = point(next);
          cx = p.x;
          cy = p.y;
          queue({ kind: "move", x: cx, y: cy }, true);
          multi.aimed = true;
        }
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
  const SECOND_FINGER_GRACE_MS = 50;
  function beginMobileDrag() {
    if (!start || start.usedMouseButton || drag || !control || mode === "pan" || pointers.size !== 1 || heldMouse.size)
      return false;
    if (mode === "touch") {
      if (!insideDesktop(start)) return false;
      const p = point(start);
      cx = p.x;
      cy = p.y;
    }
    lastTap = null;
    queue({ kind: "button", button: 0, down: true, x: cx, y: cy });
    drag = true;
    return true;
  }
  function beginPendingDrag() {
    if (!start?.pendingDrag || !touchAtFit() || !beginMobileDrag()) return;
    start.pendingDrag = false;
    const p = point(last);
    cx = p.x;
    cy = p.y;
    queue({ kind: "move", x: cx, y: cy });
    renderMovement();
  }
  listen(stage, "pointerdown", (e) => {
    if (deviceTouch) return deviceTouchInput(e);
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
      if (control) reconcileSynthesizedModifiers(e, true);
      mouse(e, true);
      return;
    }
    e.preventDefault();
    stopPanAnimation();
    stage.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      cursorNeedsEntry = true;
      start = {
        x: e.clientX, y: e.clientY, time: performance.now(),
        usedMouseButton: heldMouse.size > 0,
      };
      last = start;
      panned = false;
      moved = false;
      hold = setTimeout(() => {
        if (!moved) beginMobileDrag();
      }, 400);
    } else {
      clearTimeout(hold);
      if (drag) queue({ kind: "release" });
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
  let rawMovePointer = null;
  function desktopMove(e) {
    const local = desktopPoint(e);
    const picture = shown ?? layout();
    if (fileDragOrigin && fileTarget && heldMouse.get(0) === e.pointerId &&
        Math.hypot(e.clientX - fileDragOrigin.x, e.clientY - fileDragOrigin.y) > 18) {
      if (fileTarget.hidden) fileTarget.hidden = false;
      fileHoverPoint = { clientX: e.clientX, clientY: e.clientY };
      if (fileHoverFrame === null) fileHoverFrame = requestAnimationFrame(() => {
        fileHoverFrame = null;
        if (fileHoverPoint) fileTarget.toggleAttribute("data-active", insideFileTarget(fileHoverPoint));
      });
    }
    trackEdgePointer(local, picture);
    if (!control) return;
    if (!heldMouse.size && !insideDesktop(local, picture)) return;
    const p = point(local, true, picture);
    cx = p.x;
    cy = p.y;
    queue({ kind: "move", x: cx, y: cy });
  }
  listen(stage, "pointerrawupdate", (e) => {
    if (deviceTouch || !config.desktop || desktopPan?.id === e.pointerId) return;
    rawMovePointer = e.pointerId;
    desktopMove(e);
  });
  listen(stage, "pointermove", (e) => {
    if (deviceTouch) return deviceTouchInput(e);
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
      if (rawMovePointer === e.pointerId) return;
      desktopMove(e);
      return;
    }
    if (!pointers.has(e.pointerId)) return;
    e.preventDefault();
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
    if (!moved && Math.hypot(now.x - start.x, now.y - start.y) > 6) {
      moved = true;
      clearTimeout(hold);
      if (control && touchAtFit() && !drag && !heldMouse.size && insideDesktop(start)) {
        const wait = SECOND_FINGER_GRACE_MS - (performance.now() - start.time);
        if (wait > 0) {
          start.pendingDrag = true;
          hold = setTimeout(beginPendingDrag, wait);
        } else beginMobileDrag();
      }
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
    renderMovement();
  });
  function up(e) {
    if (deviceTouch) return deviceTouchInput(e);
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
      if (e.button === 0 && fileDragOrigin && heldMouse.get(0) === e.pointerId) {
        const download = e.isTrusted && e.type === "pointerup" && insideFileTarget(e);
        clearFileDrag();
        if (download) {
          heldMouse.delete(0);
          queueHostPaste("download");
          return;
        }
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
    if (start?.pendingDrag) {
      last = { x: e.clientX, y: e.clientY };
      beginPendingDrag();
    }
    pointers.delete(e.pointerId);
    if (drag) {
      if (mode === "touch") {
        const p = point({ x: e.clientX, y: e.clientY });
        cx = p.x;
        cy = p.y;
      }
      queue({ kind: "button", button: 0, down: false, x: cx, y: cy });
      drag = false;
    } else if (
      start &&
      !start.usedMouseButton &&
      !moved &&
      control &&
      mode !== "pan" &&
      !heldMouse.size &&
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
    if (!pointers.size) multi = null;
    render();
    if (!pointers.size && (panned || endedPinch)) settlePan(true, endedPinch);
  }
  listen(stage, "pointerup", up);
  listen(stage, "pointercancel", (e) => {
    if (deviceTouch) return deviceTouchInput(e);
    release();
    settlePan();
  });
  listen(stage, "lostpointercapture", (e) => {
    desktopPan = null;
    if (config.desktop ? heldMouse.size : pointers.has(e.pointerId)) release();
  });
  let wheelRestX = 0,
    wheelRestY = 0;
  if (config.desktop)
    listen(
      stage,
      "wheel",
      (e) => {
        e.preventDefault();
        const local = desktopPoint(e);
        const picture = shown ?? layout();
        if (!control || deviceTouch || desktopPan || !insideDesktop(local, picture)) {
          wheelRestX = wheelRestY = 0;
          return;
        }
        const factor =
          e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1;
        const sx = wheelRestX + e.deltaX * factor,
          sy = wheelRestY + e.deltaY * factor,
          wx = Math.trunc(sx) || 0,
          wy = Math.trunc(sy) || 0;
        wheelRestX = sx - wx;
        wheelRestY = sy - wy;
        if (!wx && !wy) return;
        const target = point(local, true, picture);
        if (pending.at(-1)?.kind !== "scroll" || cx !== target.x || cy !== target.y) {
          cx = target.x;
          cy = target.y;
          queue({ kind: "move", x: cx, y: cy }, true);
        }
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
    !extendedKeys && /^(Shift|Control|Alt|Meta)Right$/.test(code)
      ? code.replace(/Right$/, "Left")
      : code;
  const isAllowedKey = (code) =>
    validKeys.has(code) && (extendedKeys || !extendedKeySet.has(code));
  const hardwareKeys = new Map();
  const synthesizedModifiers = new Set();
  const commandKeys = new Set();
  let deferredCommand = null;
  const modifierPairs = [
    ["ControlLeft", "ControlRight", "ctrlKey", "ctrl"],
    ["AltLeft", "AltRight", "altKey", "alt"],
    ["ShiftLeft", "ShiftRight", "shiftKey", "shift"],
    ["MetaLeft", "MetaRight", "metaKey", "meta"],
  ];
  const isCommandKey = (code) => code === "MetaLeft" || code === "MetaRight";
  const isCtrlPasteModifier = (code) =>
    swapCmdCtrl ? isCommandKey(code) : code === "ControlLeft" || code === "ControlRight";
  const heldControls = () => [...hardwareKeys.values()].filter(isCtrlPasteModifier);
  const isModifier = (code) =>
    /^(Shift|Control|Alt|Meta)(Left|Right)$/.test(code);
  const hasCommandHeld = () =>
    hardwareKeys.has("MetaLeft") || hardwareKeys.has("MetaRight");
  function mappedKeyCode(code) {
    if (!swapCmdCtrl) return code;
    if (code === "MetaLeft") return "ControlLeft";
    if (code === "ControlLeft") return "MetaLeft";
    if (code === "MetaRight") return extendedKeys ? "ControlRight" : "ControlLeft";
    if (code === "ControlRight") return extendedKeys ? "MetaRight" : "MetaLeft";
    return code;
  }
  function sendDeferredCommand() {
    if (!deferredCommand) return;
    const code = deferredCommand.code;
    deferredCommand = null;
    pressKey(code);
  }
  function pressKey(code) {
    const sent = hardwareKeys.get(code) ?? mappedKeyCode(code);
    if (!hardwareKeys.has(code)) {
      if (macKeyboard && hasCommandHeld() && !isModifier(code))
        commandKeys.add(code);
      hardwareKeys.set(code, sent);
    }
    queue({ kind: "key", code: sent, down: true });
  }
  function releaseKey(code, send) {
    if (deferredCommand && code === deferredCommand.code) {
      if (send && deferredCommand.mode === "tap") sendDeferredCommand();
      else {
        deferredCommand = null;
        return send;
      }
    }
    if (
      !hardwareKeys.has(code) &&
      /^(Shift|Control|Alt|Meta)Right$/.test(code)
    ) {
      const leftCode = code.replace(/Right$/, "Left");
      if (synthesizedModifiers.has(leftCode)) {
        return releaseKey(leftCode, send);
      }
    }
    synthesizedModifiers.delete(code);
    commandKeys.delete(code);
    const sent = hardwareKeys.get(code);
    if (!sent) return false;
    hardwareKeys.delete(code);
    if (isCommandKey(code) && !hasCommandHeld()) {
      for (const held of commandKeys) {
        const heldSent = hardwareKeys.get(held);
        if (heldSent && hardwareKeys.delete(held) && send)
          queue({ kind: "key", code: heldSent, down: false }, true);
      }
      commandKeys.clear();
    }
    if (send) queue({ kind: "key", code: sent, down: false });
    return send;
  }
  function reconcileSynthesizedModifiers(snapshot, send, skipCode = "") {
    if (!synthesizedModifiers.size) return false;
    let released = false;
    for (const [leftCode, rightCode, domKey, nativeKey] of modifierPairs) {
      if (!synthesizedModifiers.has(leftCode)) continue;
      if (skipCode === leftCode || skipCode === rightCode) continue;
      const held =
        snapshot[domKey] !== undefined
          ? snapshot[domKey] === true
          : snapshot[nativeKey] === true;
      if (!held && releaseKey(leftCode, send)) released = true;
    }
    return released;
  }
  function forgetKeys() {
    deferredCommand = null;
    synthesizedModifiers.clear();
    hardwareKeys.clear();
    commandKeys.clear();
  }
  function queueHostPaste(fileAction) {
    if ((!pasteOnHost && !ctrlPasteOnHost && !fileAction) || !control) return;
    queue({ kind: "hostPaste", fileAction, id: ++hostPasteSerial, modifiers: [...hardwareKeys.values()].filter(isModifier) });
    flush();
  }
  function clipboardShortcut(e, code) {
    const physCtrl =
      e.ctrlKey ||
      hardwareKeys.has("ControlLeft") ||
      hardwareKeys.has("ControlRight");
    const physMeta =
      e.metaKey ||
      hardwareKeys.has("MetaLeft") ||
      hardwareKeys.has("MetaRight");
    const physAlt =
      e.altKey ||
      hardwareKeys.has("AltLeft") ||
      hardwareKeys.has("AltRight");
    const physShift =
      e.shiftKey ||
      hardwareKeys.has("ShiftLeft") ||
      hardwareKeys.has("ShiftRight");
    if (!config.desktop || physAlt || (physCtrl && physMeta)) return false;
    const remoteCtrl = swapCmdCtrl ? physMeta : physCtrl;
    const remoteMeta = swapCmdCtrl ? physCtrl : physMeta;
    if (ctrlPasteOnHost && fileClipboard && physCtrl && !physShift && code === "KeyV") {
      if (!e.repeat) {
        for (const code of heldControls()) queue({ kind: "key", code, down: false });
        queueHostPaste(desktopFiles ? "paste" : undefined);
      }
      return true;
    }
    const shiftInsertPaste =
      clipboardModifier === "control" &&
      physShift &&
      !remoteCtrl &&
      !remoteMeta &&
      code === "Insert";
    const ctrlInsertCopy =
      clipboardModifier === "control" &&
      remoteCtrl &&
      !physShift &&
      !remoteMeta &&
      code === "Insert";
    const chord = clipboardModifier === "meta" ? remoteMeta : remoteCtrl;
    const isPaste = (chord && code === "KeyV") || shiftInsertPaste;
    const isCopy =
      (chord && (code === "KeyC" || code === "KeyX")) || ctrlInsertCopy;
    if (desktopFiles && fileClipboard && !physShift &&
        (chord || (!swapCmdCtrl && (macKeyboard ? physMeta : physCtrl))) &&
        (code === "KeyC" || code === "KeyV")) {
      if (!swapCmdCtrl && macKeyboard && clipboardModifier === "control" && physMeta &&
          (deferredCommand || hasCommandHeld())) {
        const commandCode =
          deferredCommand?.code ??
          (hardwareKeys.has("MetaRight") ? "MetaRight" : "MetaLeft");
        if (hardwareKeys.has("MetaLeft")) releaseKey("MetaLeft", true);
        if (hardwareKeys.has("MetaRight")) releaseKey("MetaRight", true);
        deferredCommand = { code: commandCode, mode: "clipboard" };
      }
      if (!e.repeat) queueHostPaste(code === "KeyC" ? "copy" : "paste");
      return true;
    }
    if (!isPaste && !isCopy) return false;
    if (isPaste && pasteOnHost) {
      if (!e.repeat) queueHostPaste();
      return true;
    }
    if (e.repeat) return false;
    if (isPaste) {
      inputGateUntil = performance.now() + 1200;
      post({ type: "clipboardIntent", action: "paste" });
    } else if (isCopy)
      post({ type: "clipboardIntent", action: "copy" });
    return false;
  }
  function pasteAsInput(e) {
    if (!ctrlPasteAsInput || !fileClipboard || e.target !== desktopFocusTarget()) return;
    e.preventDefault();
    if (!control || !keyboardEnabled || composing || uploadingFiles || globalThis.document.activeElement !== e.target) return;
    const data = e.clipboardData;
    const text = data && !data.files.length && data.getData("text/plain");
    if (!text) {
      if (desktopFiles) queueHostPaste("paste");
      return;
    }
    const releases = heldControls().map(code => ({ kind: "key", code, down: false }));
    const capacity = MAX_PENDING_INPUTS - pending.length - 3 * releases.length;
    const nativeBytes = (event) => utf8Bytes(JSON.stringify(event)) + 3;
    const reserved = recentInput(globalThis.performance.now()).reduce((sum, bucket) => sum + bucket.bytes, 0);
    let bytes = pending.reduce((sum, event) => sum + nativeBytes(event), reserved);
    for (const event of releases) bytes += 3 * nativeBytes(event);
    const paste = { kind: "text", text };
    if (
      capacity < 1 ||
      text.length > MAX_FALLBACK_PASTE_CODE_POINTS * 2 ||
      Array.from(text).length > MAX_FALLBACK_PASTE_CODE_POINTS ||
      bytes + nativeBytes(paste) > fallbackPasteBytes
    ) {
      post({ type: "pasteTooLong" });
      return;
    }
    for (const event of releases) queue(event);
    queue(paste);
    for (const event of releases) queue({ ...event, down: true });
    flush();
    resetKeyboard();
  }
  listen(keyboardInput, "paste", pasteAsInput);
  if (config.desktop) listen(stage, "paste", pasteAsInput);
  listen(document, "keydown", (e) => {
    if (config.desktop) {
      if (e.ctrlKey && e.altKey && e.code === "Escape") {
        e.preventDefault();
        release();
        showKeyboard(false);
        post({ type: "releaseFocus" });
        return;
      }
      if (document.activeElement !== desktopFocusTarget()) return;
      if (desktopUsesTextInput() && (e.isComposing || composing)) return;
      if (desktopUsesTextInput() && e.code === "CapsLock") return;
    }
    if (e.isComposing || (composing && document.activeElement === keyboardInput)) return;
    const rawCode = normalizedKey(e.code);
    if (synthesizedModifiers.has(rawCode)) synthesizedModifiers.delete(rawCode);
    reconcileSynthesizedModifiers(e, control, rawCode);
    if (
      (desktopUsesTextInput() || (!config.desktop && keyboardEnabled)) &&
      document.activeElement === keyboardInput &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !hardwareKeys.has("ControlLeft") &&
      !hardwareKeys.has("ControlRight") &&
      !hardwareKeys.has("MetaLeft") &&
      !hardwareKeys.has("MetaRight") &&
      !hardwareKeys.has("AltLeft") &&
      !hardwareKeys.has("AltRight") &&
      (e.key?.length === 1 ||
        e.key === "Process" ||
        e.key === "Dead" ||
        (keyboardEnabled && ["Backspace", "Enter"].includes(e.code)))
    )
      return;
    const code = normalizedKey(e.code);
    if (control && isAllowedKey(code)) {
      if (ctrlPasteAsInput && fileClipboard && !uploadingFiles && e.ctrlKey && !e.altKey &&
          !e.metaKey && !e.shiftKey && e.code === "KeyV") {
        if (e.repeat) e.preventDefault();
        return;
      }
      e.preventDefault();
      if (uploadingFiles) return;
      if (macKeyboard && code === "CapsLock") {
        if (!e.repeat) {
          queue({ kind: "key", code, down: true });
          queue({ kind: "key", code, down: false });
          flush();
        }
        return;
      }
      if (!swapCmdCtrl && isCommandKey(code) && macKeyboard && clipboardModifier === "control" &&
          desktopFiles && fileClipboard && !hardwareKeys.size) {
        if (!deferredCommand) deferredCommand = { code, mode: "tap" };
        else if (deferredCommand.code !== code) {
          sendDeferredCommand();
          pressKey(code);
        }
        return;
      }
      if (clipboardShortcut(e, code)) return;
      sendDeferredCommand();
      pressKey(code);
    }
  });
  listen(document, "keyup", (e) => {
    const code = normalizedKey(e.code);
    if (
      macKeyboard &&
      code === "CapsLock" &&
      control &&
      isAllowedKey(code) &&
      (!config.desktop || (!desktopUsesTextInput() && document.activeElement === desktopFocusTarget()))
    ) {
      e.preventDefault();
      queue({ kind: "key", code, down: true });
      queue({ kind: "key", code, down: false });
      flush();
      return;
    }
    let released = releaseKey(code, control && isAllowedKey(code));
    if (reconcileSynthesizedModifiers(e, control)) released = true;
    if (released) e.preventDefault();
  });
  if (config.desktop) {
    listen(document, "focusin", () => {
      resumeKeyboard = false;
    });
    const handleFocusBlur = (e) => {
      const next = e.relatedTarget;
      if (next === stage || next === keyboardInput) return;
      composing = false;
      reportComposition("");
      forgetKeys();
      release();
    };
    listen(keyboardInput, "blur", handleFocusBlur);
    listen(stage, "blur", handleFocusBlur);
  } else {
    listen(keyboardInput, "blur", () => {
      composing = false;
      reportComposition("");
    });
  }
  listen(window, "blur", () => {
    resumeKeyboard = false;
    release();
    settlePan();
  });
  function reportViewport() {
    post({
      type: "viewportChanged",
      width: keyboardView?.width ?? viewportWidth(),
      height: keyboardView?.availableHeight ?? usableHeight(),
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
    release();
    if (keyboardView && (keyboardView.stageWidth !== stage.clientWidth ||
        stage.clientHeight > keyboardView.stageHeight + 1))
      rebaseKeyboardView();
    else if (keyboardView) {
      if (!keyboardView.closing) positionKeyboard(keyboardView.motionMs, true);
    } else keepCursorAcrossResize();
    reportViewport();
    render();
  });
  observer.observe(stage);
  cleanups.push(
    () => observer.disconnect(),
    () => stopKeyboardAnimation(),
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
        const picture = fastVideo?.style.display === "block" ? fastVideo : video;
        context.drawImage(picture, 0, 0, canvas.width, canvas.height);
        image.onload = null;
        image.src = canvas.toDataURL("image/jpeg", 0.7);
      }
    } catch {
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  /* BEGIN RTC */

  function withOpusStereoOffer(sdp) {
    if (typeof sdp !== "string" || !sdp) return sdp;
    const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
    const lines = sdp.split(eol);
    const trailing = lines[lines.length - 1] === "" ? lines.pop() : undefined;
    const sections = [[]];
    for (const line of lines) {
      if (line.startsWith("m=")) sections.push([]);
      sections[sections.length - 1].push(line);
    }
    const out = [];
    for (const section of sections) {
      if (!section[0] || !section[0].startsWith("m=audio")) {
        for (const line of section) out.push(line);
        continue;
      }
      const opus = new Set();
      for (const line of section) {
        const match = /^a=rtpmap:(\d+) opus\/48000(?:\/2)?$/i.exec(line);
        if (match) opus.add(match[1]);
      }
      if (!opus.size) {
        for (const line of section) out.push(line);
        continue;
      }
      const written = new Set();
      for (const line of section) {
        const match = /^a=fmtp:(\d+) (.*)$/.exec(line);
        if (!match || !opus.has(match[1])) {
          out.push(line);
          continue;
        }
        written.add(match[1]);
        const kept = match[2].split(";").filter((part) => part && !/^(?:sprop-)?stereo=/i.test(part.trim()));
        out.push("a=fmtp:" + match[1] + " " + kept.concat("stereo=1").join(";"));
      }
      for (const pt of opus) if (!written.has(pt)) out.push("a=fmtp:" + pt + " stereo=1");
    }
    if (trailing !== undefined) out.push(trailing);
    return out.join(eol);
  }

  var moveDc = null, lastChannelSequence = 0;
  let statsTimer = null,
    statsSample = null,
    statsRevision = 0,
    statsHidden = false;
  function resetStats() {
    statsSample = null;
    statsRevision++;
  }

  let protectedSession = false,
    trickleIce = false,
    attemptId = null,
    retries = 0,
    exchangeId = 0;
  let configPending = false;
  let relayAfterDirect = false;
  let videoPresented = false,
    videoFrameCallback = null,
    videoPaintCallback = null,
    videoFrameFallbackTimer = null;
  function cancelVideoHandoff() {
    if (videoFrameCallback !== null)
      video.cancelVideoFrameCallback?.(videoFrameCallback);
    if (videoPaintCallback !== null) cancelAnimationFrame(videoPaintCallback);
    clearTimeout(videoFrameFallbackTimer);
    videoFrameCallback = videoPaintCallback = videoFrameFallbackTimer = null;
  }
  function revealVideo(g) {
    clearTimeout(videoFrameFallbackTimer);
    videoFrameFallbackTimer = null;
    post({ type: "videoFrameReady", attemptId });
    videoPaintCallback = requestAnimationFrame(() => {
      if (g !== generation) return;
      videoPaintCallback = requestAnimationFrame(() => {
        if (g !== generation) return;
        videoPaintCallback = null;
        videoPresented = true;
        updateFirstFrameDeadline();
        armStableTimer(g);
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
    firstFrameTimer = null,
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
  let videoReceiver = null,
    videoJitterRelaxed = false,
    videoJitterCleanStreak = 0;
  function applyVideoJitterBuffer(receiver, targetMs) {
    if (!receiver) return;
    try {
      if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = targetMs;
    } catch {}
    try {
      if ("playoutDelayHint" in receiver)
        receiver.playoutDelayHint = targetMs === null ? null : targetMs / 1000;
    } catch {}
  }
  function updateVideoJitterBuffer(latencyMs, packetLossPercent, lossPending = false) {
    if (!videoReceiver) return;
    const highRtt = typeof latencyMs === "number" && latencyMs >= 60;
    const hasLoss = typeof packetLossPercent === "number" && packetLossPercent > 0;
    if (highRtt || hasLoss) {
      videoJitterCleanStreak = 0;
      if (!videoJitterRelaxed) {
        videoJitterRelaxed = true;
        applyVideoJitterBuffer(videoReceiver, null);
      }
      return;
    }
    const lowRtt = typeof latencyMs === "number" && latencyMs <= 40;
    if (
      videoJitterRelaxed &&
      lowRtt &&
      !lossPending &&
      (typeof packetLossPercent !== "number" || packetLossPercent === 0)
    ) {
      videoJitterCleanStreak++;
      if (videoJitterCleanStreak >= 2) {
        videoJitterRelaxed = false;
        videoJitterCleanStreak = 0;
        applyVideoJitterBuffer(videoReceiver, 0);
      }
    } else {
      videoJitterCleanStreak = 0;
    }
  }
  let hostFirst = null;
  function deferIceCandidate(side, candidate) {
    if (!hostFirst || !/ typ (srflx|relay)(?: |$)/i.test(candidate.candidate))
      return false;
    hostFirst[side].push(candidate);
    return true;
  }
  function finishHostCheck(rtc, g) {
    if (g !== generation || pc !== rtc || !hostFirst) return;
    clearTimeout(hostFirst.timer);
    const { local, remote } = hostFirst;
    hostFirst = null;
    localCandidates.push(...local);
    for (const candidate of remote) {
      rtc.addIceCandidate(candidate).catch(() => {
        if (g === generation && rtc.connectionState !== "connected")
          failRtc("candidates");
      });
    }
    if (local.length && !icePending) {
      clearTimeout(iceTimer);
      pollIce();
    }
  }
  function waitingForFirstFrame() {
    return !config.desktop && !videoPresented && !statsHidden &&
      !document.hidden && pc?.connectionState === "connected";
  }
  function updateFirstFrameDeadline() {
    if (!waitingForFirstFrame()) {
      clearTimeout(firstFrameTimer);
      firstFrameTimer = null;
      return;
    }
    if (firstFrameTimer !== null) return;
    const g = generation;
    firstFrameTimer = setTimeout(() => {
      if (g !== generation) return;
      firstFrameTimer = null;
      if (waitingForFirstFrame()) failRtc("first-frame-timeout");
    }, 5000);
  }
  function armStableTimer(g) {
    if (stableTimer || pc?.connectionState !== "connected" ||
        (!config.desktop && !videoPresented)) return;
    stableTimer = setTimeout(() => {
      if (g === generation) retries = 0;
    }, net.stableMs);
  }
  function clearRtcTimers() {
    for (const timer of [
      retryTimer,
      deadlineTimer,
      firstFrameTimer,
      disconnectTimer,
      stableTimer,
      iceTimer,
      gatherTimer,
    ])
      clearTimeout(timer);
    retryTimer =
      deadlineTimer =
      firstFrameTimer =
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
    preserveFrame = preserveFrame && !protectedSession;
    configPending = false;
    if (preserveFrame) retainFrame();
    generation++;
    clearRtcTimers();
    cancelVideoHandoff();
    videoPresented = false;
    clearTimeout(hostFirst?.timer);
    hostFirst = null;
    localCandidates = [];
    localAck = remoteAfter = 0;
    icePending = null;
    remoteSeen = new Set();
    attemptId = null;
    clearInterval(statsTimer);
    statsTimer = null;
    videoReceiver = null;
    videoJitterRelaxed = false;
    videoJitterCleanStreak = 0;
    resetStats();
    if (moveDc) moveDc.close();
    if (dc) dc.close();
    if (pc) pc.close();
    pc = null;
    dc = null;
    moveDc = null;
    lastChannelSequence = 0;
    if (typeof stopFastVideo === "function") stopFastVideo();
    video.onplaying = null;
    video.srcObject = null;
    if (typeof setPortraitCrop === "function") setPortraitCrop(0);
    video.style.display = "none";
    video.style.zIndex = "0";
    image.style.display = "block";
    if (typeof stopBackgroundLoop === "function") stopBackgroundLoop();
    if (!preserveFrame) {
      image.onload = null;
      image.removeAttribute("src");
      if (typeof fastVideo !== "undefined" && fastVideo) fastVideo.width = 0;
      if (typeof clearBackground === "function") clearBackground();
    }
  }
  function endProtectedChannel() {
    const closedAttempt = attemptId;
    const closedEpoch = epoch;
    stopViewer(false);
    post({ type: "channelClosed", attemptId: closedAttempt }, closedEpoch);
  }
  function failRtc(reason, canRetry = true) {
    const failedAttempt = attemptId;
    const switchingToRelay = relayAfterDirect &&
      ["connect-timeout", "transport", "disconnected", "candidates"].includes(reason);
    relayAfterDirect = false;
    release();
    closeRtc();
    post({ type: "fallback", attemptId: failedAttempt, reason });
    const capturePending = reason === "capture-pending";
    if (switchingToRelay) retries = 0;
    const maxRetries =
      reason === "connect-timeout" && !useRelayRetries
        ? Math.min(1, net.retryMs.length)
        : net.retryMs.length;
    if (canRetry && epoch && (capturePending || retries < maxRetries)) {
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
        if (!deferIceCandidate("remote", candidate))
          await rtc.addIceCandidate(candidate);
        if (g !== generation) return;
        remoteSeen.add(key);
        if (hostFirst && / typ host(?: |$)/i.test(candidate.candidate))
          hostFirst.remoteHost = true;
      }
      if (g !== generation) return;
      localAck += batch.sent;
      remoteAfter = message.next;
      remoteComplete = message.complete === true;
      icePending = null;
      if (hostFirst && remoteComplete && !hostFirst.remoteHost)
        finishHostCheck(rtc, g);
      if (!icePending && !(
        remoteComplete &&
        rtc.iceGatheringState === "complete" &&
        localAck === localCandidates.length
      ))
        iceTimer = setTimeout(pollIce, net.pollMs);
    } catch {
      if (g === generation) failRtc("candidates");
    }
  }
  const androidPlayback = new WeakMap();
  function androidPlayoutAnswer(sdp) {
    if (
      config.desktop || config.nativeMedia || typeof MediaStream !== "function" ||
      !/\bAndroid\b/i.test(window.navigator?.userAgent || "") || typeof sdp !== "string"
    ) return sdp;
    const sections = sdp.split(/(?=^m=)/m);
    const audio = sections.filter((part) => part.startsWith("m=audio "));
    const picture = sections.filter((part) => part.startsWith("m=video "));
    if (audio.length !== 1 || picture.length !== 1) return sdp;
    const streamId = (section) => {
      const ids = section.match(/^a=msid:.*$/gm);
      return ids?.length === 1 && !/^m=\w+ 0 |^a=(inactive|recvonly)$/m.test(section)
        ? /^a=msid:([a-z0-9-]{1,56}) \S+$/i.exec(ids[0])?.[1]
        : null;
    };
    const id = streamId(audio[0]);
    if (!id || id === "-" || id !== streamId(picture[0])) return sdp;
    const separate = "cindy-a-" + id;
    const audioSection = audio[0].replace(
      /^(a=(?:ssrc:\d+ )?msid:)(\S+)(?= )/gm,
      (line, prefix, stream) => stream === id ? prefix + separate : line,
    );
    sections[sections.indexOf(audio[0])] = audioSection;
    sections[0] = sections[0].replace(
      /^a=msid-semantic:[ \t]*WMS[ \t]+(\S+)$/gm,
      (line, stream) => stream === id ? line + " " + separate : line,
    );
    return sections.join("");
  }
  async function receiveAnswer(message) {
    if (!pc || message.attemptId !== attemptId) return;
    if (!config.desktop && message.relayAfterDirect === true) relayAfterDirect = true;
    if (useRelayRetries === null) useRelayRetries = message.retryRelay === true;
    const rtc = pc,
      g = generation;
    try {
      const sdp = androidPlayoutAnswer(message.sdp);
      const split = sdp !== message.sdp;
      try {
        if (split) androidPlayback.set(rtc, new MediaStream());
        await rtc.setRemoteDescription({ type: "answer", sdp });
      } catch (error) {
        if (!split || g !== generation || pc !== rtc) throw error;
        androidPlayback.delete(rtc);
        await rtc.setRemoteDescription({ type: "answer", sdp: message.sdp });
      }
      if (g !== generation) return;
      clearTimeout(deadlineTimer);
      const connectMs = message.directFallbackReady === true
        ? Math.min(net.connectMs, net.autoDirectConnectMs ?? 6000)
        : !config.desktop && Number.isFinite(message.directConnectMs)
          ? Math.min(net.connectMs, Math.max(1000, message.directConnectMs))
          : net.connectMs;
      deadlineTimer = setTimeout(() => {
        if (g === generation && rtc.connectionState !== "connected")
          failRtc("connect-timeout");
      }, connectMs);
      if (hostFirst) {
        if (localCandidates.some((c) => / typ host(?: |$)/i.test(c.candidate))) {
          hostFirst.remoteHost = /^a=candidate:.* typ host(?: |$)/im.test(message.sdp);
          hostFirst.timer = setTimeout(() => {
            if (rtc.connectionState !== "connected") finishHostCheck(rtc, g);
          }, 650);
        } else {
          localCandidates.push(...hostFirst.local);
          hostFirst = null;
        }
      }
      exchangeUntil = Date.now() + net.exchangeMs;
      pollIce();
    } catch {
      if (g === generation) failRtc("answer");
    }
  }
  async function connect() {
    closeRtc();
    relayAfterDirect = false;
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
          void startRtc(g, iceServers, undefined, true);
        }
      },
      (net.iceConfigMs ?? 8000) + (net.iceConfigBridgeMs ?? 500),
    );
    return post({ type: "iceConfig", attemptId });
  }
  async function receiveIceConfig(message) {
    if (!epoch || !configPending || message.attemptId !== attemptId) return;
    relayAfterDirect = !config.desktop && message.relayAfterDirect === true;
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
  let useRelayRetries = true;
  function serversIncludeTurn(servers) {
    if (!Array.isArray(servers)) return false;
    return servers.some((entry) => {
      const urls = Array.isArray(entry?.urls)
        ? entry.urls
        : typeof entry?.urls === "string"
          ? [entry.urls]
          : [];
      return urls.some((u) => typeof u === "string" && /^turns?:/.test(u));
    });
  }
  async function startRtc(g, servers, transportPolicy, configTimedOut = false) {
    useRelayRetries = serversIncludeTurn(servers) || (!config.desktop && configTimedOut ? null : false);
    try {
      const rtc = new RTCPeerConnection({
        iceServers: servers,
        ...(transportPolicy === "relay" || transportPolicy === "all"
          ? { iceTransportPolicy: transportPolicy }
          : {}),
        bundlePolicy: "max-bundle",
      });
      pc = rtc;
      if (
        typeof config !== "undefined" && config.desktop && trickleIce &&
        transportPolicy !== "relay" &&
        servers?.some((server) =>
          [server.urls].flat().some((url) => /^turns?:/i.test(url)),
        )
      ) hostFirst = { local: [], remote: [], timer: null };
      dc = rtc.createDataChannel("input-v1", { protocol: "portrait-crop-v1" });
      let wasConnected = false;
      if (protectedSession || (typeof config !== "undefined" && config.desktop)) {
        dc.onclose = () => {
          if (g !== generation || pc !== rtc) return;
          if (protectedSession) endProtectedChannel();
          else post({ type: "channelClosed", attemptId });
        };
      }
      const fastChannel = rtc.createDataChannel("input-move-v1", {
        ordered: false,
        maxRetransmits: 0,
      });
      moveDc = fastChannel && fastChannel !== dc ? fastChannel : null;
      rtc.addTransceiver("video", { direction: "recvonly" });
      rtc.addTransceiver("audio", { direction: "recvonly" });
      rtc.onicecandidate = ({ candidate }) => {
        if (
          g !== generation ||
          !candidate?.candidate ||
          !trickleIce ||
          isLinkLocalHostCandidate(candidate.candidate) ||
          localCandidates.length + (hostFirst?.local.length ?? 0) >= net.maxCandidates
        )
          return;
        const entry = {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
          ...(candidate.usernameFragment
            ? { usernameFragment: candidate.usernameFragment }
            : {}),
        };
        if (!deferIceCandidate("local", entry)) localCandidates.push(entry);
      };
      dc.onmessage = (e) => {
        try {
          if (g !== generation || pc !== rtc) return;
          if (typeof e.data !== "string" || e.data.length > 80000) return;
          const message = JSON.parse(e.data);
          if (message.type === "portraitCrop" && typeof setPortraitCrop === "function")
            setPortraitCrop(message.width);
          if (message.type === "cursor") receiveCursor(message.cursor);
          if (message.type === "windowDisplay")
            post({ type: "windowDisplay", id: message.id, serial: message.serial });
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
          updateVideoJitterBuffer(
            result.latencyMs,
            result.packetLossPercent,
            result.lossPending === true,
          );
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
        const receiver = e.receiver;
        if (e.track.kind === "video") {
          videoReceiver = receiver || null;
          videoJitterRelaxed = false;
          videoJitterCleanStreak = 0;
          applyVideoJitterBuffer(videoReceiver, 0);
        } else if (receiver) {
          applyVideoJitterBuffer(receiver, 20);
        }
        if (e.track.kind === "video") {
          resetStats();
          if (typeof startFastVideo === "function") startFastVideo(e.track);
        }
        const playback = androidPlayback.get(rtc);
        if (playback) {
          playback.addTrack(e.track);
          if (video.srcObject !== playback) video.srcObject = playback;
        } else {
          video.srcObject = e.streams[0] || new MediaStream([e.track]);
        }
        if (
          e.track.kind === "video" &&
          typeof video.requestVideoFrameCallback === "function"
        )
          watchFirstFrame();
        video.play().catch(() => {});
      };
      const watchFirstFrame = () => {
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
          const scheduleStaticVideoFallback = () => {
            clearTimeout(videoFrameFallbackTimer);
            videoFrameFallbackTimer = setTimeout(() => {
              videoFrameFallbackTimer = null;
              if (g !== generation || videoPresented) return;
              if (
                video.readyState >= 2 &&
                video.videoWidth > 0 &&
                video.videoHeight > 0
              ) {
                cancelVideoHandoff();
                revealVideo(g);
              } else if (videoFrameCallback !== null) {
                scheduleStaticVideoFallback();
              }
            }, 350);
          };
          scheduleStaticVideoFallback();
        } else waitForVideoFrame(g);
      };
      video.onplaying = watchFirstFrame;
      rtc.onconnectionstatechange = () => {
        if (g !== generation) return;
        if (rtc.connectionState === "connected") wasConnected = true;
        if (
          protectedSession && (wasConnected || videoPresented) &&
          ["disconnected", "failed", "closed"].includes(rtc.connectionState)
        ) {
          endProtectedChannel();
          return;
        }
        updateFirstFrameDeadline();
        if (["failed", "closed"].includes(rtc.connectionState)) {
          failRtc("transport");
          return;
        }
        if (rtc.connectionState === "disconnected") {
          if (hostFirst) {
            exchangeUntil = Date.now() + net.disconnectedMs;
            finishHostCheck(rtc, g);
          }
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
          armStableTimer(g);
          if (videoPresented) post({ type: "streaming", attemptId });
        }
      };
      const offer = await rtc.createOffer();
      const offerSdp = withOpusStereoOffer(offer.sdp);
      await rtc.setLocalDescription(offerSdp === offer.sdp ? offer : { type: offer.type, sdp: offerSdp });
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
    resetKeyboardView();
    viewerSized = message.restore !== true;
    zoom = 1;
    desktopScale = null;
    fx = fy = 0.5;
    followRest = null;
    dw = message.width;
    dh = message.height;
    render();
  }
  function stopViewer(preserveFrame) {
    resetKeyboardView();
    image.onload = null;
    nativeVideoActive = false;
    image.style.visibility = "";
    showKeyboard(false);
    control = false;
    release();
    pending = [];
    sending = false;
    epoch = null;
    dispatchedInput.length = 0;
    hostPaste = null;
    clearCursor();
    closeRtc(preserveFrame);
    protectedSession = false;
    updateMouseButtons();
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
          updateFirstFrameDeadline();
        }
        break;
      case "keyboard":
        showKeyboard(message.enabled === true);
        break;
      case "resume":
        resetStats();
        if (config.nativeMedia && epoch) render(true);
        if (video.srcObject) video.play().catch(() => {});
        break;
      case "releaseInput":
        resumeKeyboard = false;
        release();
        break;
      case "hostPaste":
        queueHostPaste();
        break;
      case "fileProgress":
        if (message.active && (hostPaste?.fileAction === "copy" || hostPaste?.fileAction === "download")) {
          hostPaste = null;
          pendingSince = performance.now();
          flush();
        } else {
          uploadingFiles = message.active === true;
          if (uploadingFiles) release();
        }
        break;
      case "fileClipboard":
        fileClipboard = message.enabled === true;
        break;
      case "keyMapping": {
        const next = config.desktop && message.swapCmdCtrl === true;
        if (swapCmdCtrl !== next) {
          release();
          swapCmdCtrl = next;
        }
        break;
      }
      case "systemKey": {
        if (!config.desktop) break;
        if (message.kind === "escape") {
          release();
          showKeyboard(false);
          post({ type: "releaseFocus" });
          break;
        }
        if (message.kind !== "key") break;
        const code = typeof message.code === "string" ? normalizedKey(message.code) : "";
        if (!isAllowedKey(code)) break;
        if (message.down === true) {
          if (!control || uploadingFiles || document.activeElement !== desktopFocusTarget()) break;
          reconcileSynthesizedModifiers(message, control, code);
          for (const [leftCode, rightCode, , nativeKey] of modifierPairs) {
            const pressed = message[nativeKey] === true;
            if (
              pressed &&
              leftCode !== code &&
              rightCode !== code &&
              !hardwareKeys.has(leftCode) &&
              !hardwareKeys.has(rightCode)
            ) {
              synthesizedModifiers.add(leftCode);
              pressKey(leftCode);
            }
          }
          const synthetic = {
            ctrlKey: message.ctrl === true,
            altKey: message.alt === true,
            shiftKey: message.shift === true,
            metaKey: message.meta === true,
            repeat: message.repeat === true,
          };
          if (clipboardShortcut(synthetic, code)) break;
          sendDeferredCommand();
          pressKey(code);
          flush();
        } else {
          let changed = releaseKey(code, control);
          if (reconcileSynthesizedModifiers(message, control)) changed = true;
          if (changed) flush();
        }
        break;
      }
      case "hostPasteDone":
        if (hostPaste && message.pasteId === hostPaste.id) {
          const modifiers = hostPaste.modifiers;
          const fileAction = hostPaste.fileAction;
          hostPaste = null;
          if (control) {
            while (ctrlPasteOnHost && pending[0]?.kind === "key" &&
                isCtrlPasteModifier(pending[0].code) && !pending[0].down) {
              const index = modifiers.indexOf(pending[0].code);
              if (index < 0) break;
              modifiers.splice(index, 1);
              pending.shift();
            }
            pending.unshift(...modifiers.map((code) => ({ kind: "key", code, down: true })));
            if (fileAction === "paste" && message.pasteText === true) {
              const code = clipboardModifier === "meta" ? "MetaLeft" : "ControlLeft";
              pending.unshift({ kind: "release" }, { kind: "key", code, down: true },
                { kind: "key", code: "KeyV", down: true }, { kind: "key", code: "KeyV", down: false },
                { kind: "key", code, down: false });
            }
            if (fileAction === "download") pending.unshift({ kind: "release" });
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
          nativeTouchpad = { down: true, usedMouseButton: heldMouse.size > 0 };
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
          if (!heldMouse.size && !(nativeTouchpad?.down && nativeTouchpad.usedMouseButton)) {
            click();
            flush();
          }
          break;
        }
        if (!Number.isFinite(message.dx) || !Number.isFinite(message.dy)) break;
        nativeTouchpad ??= { down: false };
        moveTouchpad(message.dx, message.dy);
        queue({ kind: "move", x: cx, y: cy });
        renderMovement();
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
      case "keyboardSlide":
        if (keyboardView?.overlay && !keyboardView.closing && Number.isFinite(message.fraction)) {
          keyboardView.slide = clamp(message.fraction);
          positionKeyboard(message.settle ? keyboardView.motionMs : 0);
          render();
        }
        break;
      case "mouseButtons": {
        nativeMouseControls = message.native === true;
        const before = layout(),
          previousTopInset = viewportTopInset,
          previousBottomInset = viewportBottomInset,
          keyboardOpen = !config.desktop && !deviceTouch &&
            (message.keyboardActive ?? (fillHeight && message.keyboardOpen === true)) === true;
        if (keyboardOpen && !keyboardView) beginKeyboardView();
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
        if (keyboardView) {
          stopPanAnimation();
          keyboardView.overlay = keyboardOpen && message.keyboardOpen === true;
          if (!keyboardView.overlay) keyboardView.slide = 0;
          const r = layout();
          const v = cursorViewport(), x = before.x + cx * r.width;
          const dx = fillHeight && !keyboardView.anchor && (!keyboardOpen || viewportBottom() > 0)
            ? bounded(x, v.minX, v.maxX) - x : 0;
          const y = r.y - keyboardShift;
          const dy = !keyboardOpen && !keyboardView.anchor && !keyboardView.manual && remoteCursor
            ? revealedBy(x, y + cy * r.height).dy : 0;
          if (before.x !== r.x || dx || dy)
            place(before.x + dx, r.y + Math.sign(dy) * Math.ceil(Math.abs(dy)), r);
          keyboardView.closing = !keyboardOpen;
          followRest = { fx, fy, zoom };
          cursorNeedsEntry = false;
          keyboardView.motionMs = Number.isFinite(message.keyboardMotionMs)
            ? bounded(message.keyboardMotionMs, 0, 500) : 0;
          positionKeyboard(keyboardView.motionMs);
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
          for (const button of heldMouse.keys())
            queue({ kind: "button", button, down: false, x: cx, y: cy });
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
        if (protectedSession) stopViewer(false);
        resetKeyboardView();
        resumeKeyboard = false;
        image.onload = null;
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
        resetCursor();
        control = false;
        release();
        pending = [];
        sending = false;
        seq = 0;
        epoch = message.epoch;
        dispatchedInput.length = 0;
        protectedSession = message.privacyActive === true;
        composing = false;
        reportedComposition = "";
        macKeyboard = message.macKeyboard === true;
        swapCmdCtrl = config.desktop && message.swapCmdCtrl === true;
        extendedKeys = message.extendedKeys === true;
        if (config.desktop && typeof message.localIme === "boolean")
          localIme = message.localIme;
        clipboardModifier =
          message.clipboardModifier === "meta" ? "meta" : "control";
        pasteOnHost = config.desktop && message.pasteOnHost === true;
        ctrlPasteOnHost = config.desktop && message.ctrlPasteOnHost === true;
        ctrlPasteAsInput = config.desktop && message.ctrlPasteAsInput === true;
        fallbackPasteBytes = Math.floor(MAX_INPUT_PAYLOAD_BYTES / Math.max(1, message.fallbackDisplayCount || 1));
        desktopFiles = config.desktop && !pasteOnHost && message.desktopFiles === true;
        fileClipboard = message.fileClipboard === true;
        uploadingFiles = false;
        clearFileDrag();
        hostPaste = null;
        inputGateUntil = 0;
        dw = message.width;
        dh = message.height;
        fillHeight = message.fillHeight === true;
        video.muted = !message.audio;
        trickleIce = message.trickleIce === true;
        retries = 0;
        render(true);
        if (!config.nativeMedia) connect();
        break;
      case "nativeVideo":
        if (!config.nativeMedia || message.epoch !== epoch) break;
        nativeVideoActive = message.active === true;
        image.style.visibility = nativeVideoActive ? "hidden" : "";
        render(true);
        break;
      case "nativeCursor":
        if (config.nativeMedia && message.epoch === epoch)
          receiveCursor(message.cursor);
        break;
      case "viewport":
        if (fillHeight !== (message.fillHeight === true)) {
          fillHeight = message.fillHeight === true;
          rebaseKeyboardView();
        }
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
        if (!epoch || ((protectedSession || message.epoch !== undefined) && message.epoch !== epoch)) break;
        if ("cursor" in message) receiveCursor(message.cursor);
        else resetCursor();
        const frameEpoch = epoch;
        const loaded = () => {
          if (epoch !== frameEpoch || image.onload !== loaded) return;
          scheduleBackgroundDraw();
          const displayRevision = message.displayRevision;
          if (displayRevision === undefined) {
            post({ type: "framePresented" });
            return;
          }
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (epoch === frameEpoch && image.onload === loaded && !nativeVideoActive)
              post({ type: "framePresented", displayRevision });
          }));
        };
        image.onload = loaded;
        image.src = "data:image/jpeg;base64," + message.jpeg;
        break;
      }
      case "control": {
        const releaseHost =
          control && message.enabled !== true && message.release === true;
        const queuedRelease = !config.desktop && pending[0]?.kind === "release";
        if (releaseHost || queuedRelease) control = false;
        release();
        seq++;
        sending = false;
        inputGateUntil = 0;
        control = message.enabled;
        if (!control) {
          uploadingFiles = false;
          if (hostPaste?.fileAction || ctrlPasteOnHost) hostPaste = null;
          resetKeyboardView();
          showKeyboard(false, releaseHost);
        }
        else if (resumeKeyboard)
          showKeyboard(document.activeElement === document.body);
        pending = [];
        if (releaseHost && config.desktop) {
          sending = true;
          const events = [{ kind: "release" }];
          reserveNativeInput(events);
          post({ type: "input", sequence: ++seq, events, recoveryRelease: true });
        } else if (releaseHost || queuedRelease) {
          pending = [{ kind: "release" }];
          if (!queuedRelease) pendingSince = performance.now();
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
      case "inputMode": {
        if (!config.desktop) break;
        const next = message.localIme === true;
        if (next === localIme) break;
        const hadFocus =
          document.activeElement === stage ||
          document.activeElement === keyboardInput;
        release();
        forgetKeys();
        composing = false;
        reportComposition("");
        resetKeyboard();
        localIme = next;
        if (hadFocus && control) showKeyboard(true);
        break;
      }
      case "focusInput":
        if (config.desktop && control) showKeyboard(true);
        break;
      case "mode":
        release();
        if (message.mode !== mode) {
          lastTap = null;
          keepTouchPosition = false;
        }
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
        resetKeyboardView();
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
        resetKeyboardView();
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
        if (sending && message.epoch === epoch && message.sequence === seq) {
          sending = false;
          if (pending.length && performance.now() - pendingSince < 2000)
            pendingSince = performance.now();
          if (nativeVideoActive && control) flush();
        }
        break;
      case "stop":
        if (protectedSession && message.epoch !== undefined && message.epoch !== epoch) break;
        stopViewer(message.preserveFrame === true);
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
      image.onload = null;
      clearCursor();
      closeRtc(false);
      for (const cleanup of cleanups) cleanup();
    },
  };
}
