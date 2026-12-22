import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { darkColors, lightColors, motionDuration } from "@/theme/tokens";

describe("startup splash overlay", () => {
  const read = (rel: string) =>
    readFileSync(resolve(process.cwd(), rel), "utf8").replace(/\r\n/g, "\n");

  it("root layout mounts a single persistent splash overlay above the gate chain", () => {
    const layout = read("app/_layout.tsx");

    expect(layout).toContain("from '@/components/StartupSplashOverlay'");
    expect(layout.match(/<StartupSplashOverlay/g)).toHaveLength(1);
    expect(layout).toMatch(/hidden=\{endpointGate\.status === 'error'/);
    expect(layout).toMatch(/hidden=\{[^}]*forcedUpdate !== null\}/);
    expect(layout).not.toContain('variant="splash"');
  });

  it("gates render null while pending instead of their own splash instance", () => {
    const layout = read("app/_layout.tsx");
    const index = read("app/index.tsx");

    expect(layout).toContain("if (!otaReady) {\n    return null;\n  }");
    expect(layout).toContain("if (!channelGate.ready) return null;");
    expect(index).toContain("if (!auth.initialized) return null;");
    expect(index).not.toContain('variant="splash"');
  });

  it("defers non-first-screen bridges while keeping startup, auth, push, share, and outbox immediate", () => {
    const layout = read("app/_layout.tsx");
    const deferredStart = layout.indexOf("function DeferredStartupBridges()");
    const rootAfterStart = layout.indexOf("function RootAfterUpdateChannel(");
    const navGateStart = layout.indexOf("function NavigationGate()");
    expect(deferredStart).toBeGreaterThan(-1);
    expect(rootAfterStart).toBeGreaterThan(deferredStart);
    const deferredSection = layout.slice(deferredStart, rootAfterStart);
    const rootAfterSection = layout.slice(rootAfterStart, layout.indexOf("function RootAfterEndpoints()"));
    const navGateSection = layout.slice(navGateStart, layout.indexOf("function EndpointHandoffBridge("));

    for (const bridge of [
      "<CarPlayCompanionBridge />",
      "<WatchVoiceBridge />",
      "<RemoteHistoryPrefetchBridge />",
      "<UsageWidgetBridge />",
      "<AgentActivityBridge />",
      "<ShortcutsRuntimeBridge />",
      "<HandheldModeBridge />",
    ]) {
      expect(deferredSection).toContain(bridge);
      expect(rootAfterSection).not.toContain(bridge);
    }

    for (const critical of [
      "<AuthProvider>",
      "<AuthHandoffBridge />",
      "<PushNotificationsBridge />",
      "<DeviceLinkProvider>",
      "<NotificationActionBridge />",
      "<MobileOutboxBridge />",
      "<DeferredStartupBridges />",
    ]) {
      expect(rootAfterSection).toContain(critical);
    }

    expect(navGateSection).toContain("<IncomingShareBridge />");
    expect(navGateSection).toMatch(/<DeferredStartupMount waitForSplash=\{false\}>\s*<ShortcutsForegroundBridge \/>\s*<\/DeferredStartupMount>/);
  });

  it("fades the Android native-frame bridge before releasing the outer overlay", () => {
    const overlay = read("src/components/StartupSplashOverlay.tsx");

    expect(overlay).toContain("useNativeDriver: true");
    expect(overlay).toContain("StyleSheet.absoluteFill");
    expect(overlay).toContain("<CenteredScreen");
    expect(overlay).toContain('variant="splash"');
    expect(overlay).toContain("nativeSplashHeroAsset");
    expect(overlay).toContain("colors.brandSplashBackground");
    expect(overlay).toContain("height: 128");
    expect(overlay).toContain("width: 128");
    expect(overlay).toContain("duration: motionDuration.fast");
    expect(motionDuration.fast).toBe(150);
    expect(overlay).toContain(
      "if (releaseRequested && !nativeBridgeMounted) setReleased(true);",
    );
    expect(overlay).toContain("handoffContext?.state.reducedMotion");
  });

  it("keeps iOS unchanged while Android uses a theme-independent brand anchor", () => {
    const appConfig = JSON.parse(read("app.json")) as {
      expo: { plugins: (string | [string, Record<string, unknown>])[] };
    };
    const splashPlugin = appConfig.expo.plugins.find(
      (p): p is [string, Record<string, unknown>] =>
        Array.isArray(p) && p[0] === "expo-splash-screen",
    );

    expect(splashPlugin).toBeDefined();
    const splashConfig = splashPlugin?.[1] as {
      backgroundColor?: string;
      image?: string;
      dark?: { backgroundColor?: string; image?: string };
      android?: {
        backgroundColor?: string;
        image?: string;
        imageWidth?: number;
        dark?: { backgroundColor?: string; image?: string };
      };
    };

    expect(splashConfig).not.toHaveProperty("image");
    expect(splashConfig.backgroundColor).toBe(
      lightColors.brandSplashBackground,
    );
    expect(splashConfig.dark).toEqual({
      backgroundColor: darkColors.brandSplashBackground,
    });
    expect(splashConfig.android).toEqual({
      backgroundColor: lightColors.brandSplashBackground,
      image: "./assets/login/login-hero@2x.png",
      imageWidth: 128,
      dark: {
        backgroundColor: darkColors.brandSplashBackground,
      },
    });

    const heroSha256 = (file: string) =>
      createHash("sha256")
        .update(readFileSync(resolve(process.cwd(), file)))
        .digest("hex");
    expect(heroSha256("assets/login/login-hero@2x.png")).toBe(
      "4e0ce24b482ac28e1160ded2166a29a0054f497c5f63a21b7211805e9aa3ff01",
    );
    expect(heroSha256("assets/login/login-hero@2x.webp")).toBe(
      "bea66b43c0b3f6de34ceb2c84317086607e908447123d105a4d27f6810c7d645",
    );
    expect(heroSha256("assets/login/login-hero@3x.webp")).toBe(
      "3c59ae5e73687bb8659031d379247b5f35d6d179d84fcb14ecd32824c0709599",
    );
  });

  it("generates a dedicated Android splash icon and the same light/night brand background", () => {
    const nodeRequire = createRequire(import.meta.url);
    const expoCli = nodeRequire.resolve("expo/bin/cli");
    const expoHome = mkdtempSync(join(tmpdir(), "cindy-expo-home-"));
    let output: string;
    try {
      output = execFileSync(
        process.execPath,
        [expoCli, "config", "--type", "introspect", "--json"],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          env: { ...process.env, NODE_ENV: "development", HOME: expoHome, USERPROFILE: expoHome },
        },
      );
    } finally {
      rmSync(expoHome, { recursive: true, force: true });
    }
    const introspected = JSON.parse(output) as {
      _internal: {
        modResults: {
          android: {
            colors: { resources: { color: AndroidResource[] } };
            colorsNight: { resources: { color: AndroidResource[] } };
            styles: { resources: { style: AndroidStyle[] } };
          };
        };
      };
    };
    const android = introspected._internal.modResults.android;
    const splashStyle = android.styles.resources.style.find(
      (style) => style.$.name === "Theme.App.SplashScreen",
    );
    const splashItems = Object.fromEntries(
      (splashStyle?.item ?? []).map((item) => [item.$.name, item._]),
    );
    const colorValue = (resources: AndroidResource[]) =>
      resources.find((color) => color.$.name === "splashscreen_background")?._;

    expect(splashItems.windowSplashScreenAnimatedIcon).toBe(
      "@drawable/splashscreen_logo",
    );
    expect(splashItems.windowSplashScreenBackground).toBe(
      "@color/splashscreen_background",
    );
    expect(colorValue(android.colors.resources.color)).toBe(
      lightColors.brandSplashBackground,
    );
    expect(colorValue(android.colorsNight.resources.color)).toBe(
      darkColors.brandSplashBackground,
    );
  });
});

interface AndroidResource {
  _: string;
  $: { name: string };
}

interface AndroidStyle {
  $: { name: string };
  item?: AndroidResource[];
}
