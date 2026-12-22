import { createRequire } from "node:module";

const { chromium } = createRequire(
  process.versions.electron && process.resourcesPath && !process.defaultApp
    ? new URL("../app.asar/package.json", import.meta.url)
    : new URL(
        "../../packages/browser-control-runtime/package.json",
        import.meta.url,
      ),
)("playwright-core");

export async function launch() {
  for (const channel of ["chrome", "msedge", undefined]) {
    try {
      return await chromium.launch({
        channel,
        headless: true,
        timeout: 6000,
        chromiumSandbox: true,
      });
    } catch {}
  }
  throw Error("请先安装 Chrome 或 Edge");
}

function fixture(target) {
  return `<!doctype html><meta charset="utf-8"><style>
  body{background:#101831;color:white;margin:0;font:22px system-ui}
  button{position:absolute;background:#22d699;border:none;border-radius:12px;font:600 18px system-ui;padding:14px 26px}
  </style><canvas width="800" height="480"></canvas>
  <script>
  const c=document.querySelector('canvas'), ctx=c.getContext('2d');
  let n=0,x,y;
  const web=${target === "web"},bug=${target === "bug"};
  function paint(){
    ctx.fillStyle='#101831';ctx.fillRect(0,0,800,480);
    ctx.fillStyle='white';ctx.font='22px system-ui';
    ctx.fillText((web?'预订流程':'CindyTest   /   反应挑战')+'     '+n,30,50);
    if(!web){
      ctx.fillStyle='#334055';ctx.fillRect(368,32,400,12);
      ctx.fillStyle='#fff';ctx.fillRect(368,32,4*n,12);
    }
    x=105+(n*257)%580;y=118+(n*123)%290;
    if(web){
      const b=document.createElement('button');
      b.textContent=['选择日期','查看余票','选择座位','确认预订','返回首页'][n%5];
      b.style.left=x+'px';b.style.top=y+'px';document.body.append(b);
      b.onclick=()=>{b.remove();n++;paint()};
    }else{
      ctx.beginPath();ctx.arc(x,y,24,0,2*Math.PI);ctx.fillStyle='#22d699';ctx.fill();
    }
  }
  c.onclick=e=>{if(!web&&Math.hypot(e.clientX-x,e.clientY-y)<24&&(!bug||n<4)){n++;paint()}};
  paint();
  </script>`;
}

export async function openPage({ target, url }, signal) {
  const browser = await launch();
  const listeners = new Set(),
    waiters = new Set();
  let closed = false,
    closing;
  function wake() {
    for (const resolve of waiters) resolve();
    waiters.clear();
  }
  function close() {
    closed = true;
    signal.removeEventListener("abort", close);
    listeners.clear();
    wake();
    return (closing ??= browser.close().catch(() => {}));
  }
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const context = await browser.newContext({
      viewport: { width: 800, height: 480 },
      acceptDownloads: false,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const origin = target === "site" ? new URL(url).origin : null;
    let blocked = false;
    context.on("page", (popup) => {
      blocked = true;
      void popup.close().catch(() => {});
    });
    if (origin) {
      await context.route("**/*", (route) => {
        const r = route.request();
        if (r.isNavigationRequest() && new URL(r.url()).origin !== origin) {
          blocked = true;
          return route.abort();
        }
        return route.continue();
      });
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15000 });
    } else await page.setContent(fixture(target));
    function guard() {
      signal.throwIfAborted();
      if (
        closed ||
        blocked ||
        page.isClosed() ||
        (origin && new URL(page.url()).origin !== origin)
      )
        throw Error("测试页面已切换");
    }
    const session = await context.newCDPSession(page);
    let latest,
      seq = 0,
      cutoff = 0,
      navigation = 0,
      navigated = false;
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        navigation++;
        navigated = true;
        latest = undefined;
        cutoff = Date.now();
      }
    });
    session.on("Page.screencastFrame", (frame) => {
      void session
        .send("Page.screencastFrameAck", { sessionId: frame.sessionId })
        .catch(() => {});
      if (
        closed ||
        blocked ||
        signal.aborted ||
        page.isClosed() ||
        (origin && new URL(page.url()).origin !== origin)
      )
        return;
      const stamp = frame.metadata.timestamp * 1000;
      if (!Number.isFinite(stamp) || stamp < cutoff || Date.now() - stamp > 100)
        return;
      cutoff = stamp;
      latest = {
        frame: Buffer.from(frame.data, "base64"),
        seq: ++seq,
        at: performance.now(),
      };
      wake();
      for (const listener of listeners) listener(latest);
    });
    await session.send("Page.startScreencast", {
      format: "jpeg",
      quality: 88,
      everyNthFrame: 1,
    });
    async function fresh() {
      guard();
      const frame = await page.screenshot({
        type: "jpeg",
        quality: 88,
        timeout: 2000,
      });
      guard();
      latest = undefined;
      cutoff = Date.now();
      return frame;
    }
    async function isCanvas(x, y) {
      guard();
      if (navigated || !Number.isFinite(x) || !Number.isFinite(y)) return false;
      const { frameTree } = await session.send("Page.getFrameTree");
      const { executionContextId } = await session.send(
        "Page.createIsolatedWorld",
        {
          frameId: frameTree.frame.id,
          worldName: "CindyTestHitTest",
        },
      );
      const { result } = await session.send("Runtime.evaluate", {
        contextId: executionContextId,
        expression: `document.elementFromPoint(${x},${y}) instanceof HTMLCanvasElement`,
        returnByValue: true,
      });
      guard();
      return !navigated && result.value === true;
    }
    function requirePoint(x, y) {
      if (
        !Number.isInteger(x) ||
        !Number.isInteger(y) ||
        x < 0 ||
        y < 0 ||
        x >= 800 ||
        y >= 480
      )
        throw Error("操作坐标越界");
    }
    let operating = false;
    async function operate(action) {
      guard();
      if (operating) throw Error("上一项操作仍在进行");
      operating = true;
      latest = undefined;
      cutoff = Date.now();
      try {
        await action();
        guard();
      } finally {
        operating = false;
      }
    }
    async function withPress(down, up, move) {
      try {
        await down();
        guard();
        if (move) await move();
      } finally {
        if (!closed && !page.isClosed()) await up();
      }
    }
    return {
      get generation() {
        return navigation;
      },
      scoreDisplay: target === "game" || target === "bug",
      fresh,
      isCanvas,
      subscribe(callback) {
        guard();
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
      async capture() {
        guard();
        if (!latest) {
          await new Promise((resolve) => {
            const done = () => {
              clearTimeout(timer);
              waiters.delete(done);
              resolve();
            };
            const timer = setTimeout(done, 85);
            waiters.add(done);
          });
        }
        guard();
        const sample = latest;
        latest = undefined;
        return sample && performance.now() - sample.at <= 100
          ? sample.frame
          : fresh();
      },
      async click(x, y) {
        requirePoint(x, y);
        await operate(() => page.mouse.click(x, y));
      },
      async key(key) {
        if (
          ![
            "Space",
            "ArrowUp",
            "ArrowDown",
            "ArrowLeft",
            "ArrowRight",
          ].includes(key)
        )
          throw Error("不支持的按键");
        await operate(() =>
          withPress(
            () => page.keyboard.down(key),
            () => page.keyboard.up(key),
          ),
        );
      },
      async drag(x, y, toX, toY) {
        requirePoint(x, y);
        requirePoint(toX, toY);
        await operate(async () => {
          await page.mouse.move(x, y);
          guard();
          await withPress(
            () => page.mouse.down(),
            () => page.mouse.up(),
            async () => {
              for (let i = 1; i <= 8; i++) {
                guard();
                await page.mouse.move(
                  x + ((toX - x) * i) / 8,
                  y + ((toY - y) * i) / 8,
                );
              }
            },
          );
        });
      },
      async scroll(x, y, deltaY) {
        requirePoint(x, y);
        if (!Number.isInteger(deltaY) || !deltaY || Math.abs(deltaY) > 800)
          throw Error("滚动距离越界");
        await operate(async () => {
          await page.mouse.move(x, y);
          guard();
          await page.mouse.wheel(0, deltaY);
        });
      },
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
