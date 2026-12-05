import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const mobileRoot = resolve(__dirname, "../..");

describe("Android/iOS history backup exclusion and CindyHistoryStorage native contracts", () => {
  it("resolves the full app.json/app.config AndroidManifest plugin chain to expo-secure-store include-only rules", async () => {
    const appJson = JSON.parse(readFileSync(resolve(mobileRoot, "app.json"), "utf8"));
    const plugins: unknown[] = appJson.expo.plugins ?? [];
    expect(plugins).not.toContain("./plugins/with-history-backup-exclusion");
    const secureStoreEntry = plugins.find(
      (entry) =>
        entry === "expo-secure-store" ||
        (Array.isArray(entry) && entry[0] === "expo-secure-store"),
    );
    expect(secureStoreEntry).toBeDefined();
    if (Array.isArray(secureStoreEntry) && secureStoreEntry[1]) {
      expect(
        (secureStoreEntry[1] as { configureAndroidBackup?: boolean }).configureAndroidBackup,
      ).not.toBe(false);
    }

    // Evaluate the ENTIRE real Expo plugin chain (app.json + app.config.ts) against an AndroidManifest
    // so any future plugin that overwrites android:fullBackupContent / android:dataExtractionRules fails immediately.
    const { getConfig } = require(
      require.resolve("@expo/config", { paths: [mobileRoot] }),
    ) as {
      getConfig: (
        projectRoot: string,
        options: { isModdedConfig: boolean; skipSDKVersionRequirement: boolean },
      ) => {
        exp: {
          mods?: {
            android?: {
              manifest?: (cfg: Record<string, unknown>) => Promise<{
                modResults: { manifest: { application: Array<{ $: Record<string, string> }> } };
              }>;
            };
          };
        };
      };
    };
    const { exp } = getConfig(mobileRoot, {
      isModdedConfig: true,
      skipSDKVersionRequirement: true,
    });
    const manifestMod = exp.mods?.android?.manifest;
    expect(manifestMod).toBeTypeOf("function");
    const manifestResult = await manifestMod!({
      modRequest: {
        projectRoot: mobileRoot,
        platformProjectRoot: resolve(mobileRoot, "android"),
        modName: "manifest",
        platform: "android",
        introspect: true,
      },
      modResults: {
        manifest: {
          $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
          application: [
            {
              $: { "android:name": ".MainApplication" },
              activity: [{ $: { "android:name": ".MainActivity" } }],
            },
          ],
        },
      },
    });
    expect(manifestResult.modResults.manifest.application[0].$).toMatchObject({
      "android:fullBackupContent": "@xml/secure_store_backup_rules",
      "android:dataExtractionRules": "@xml/secure_store_data_extraction_rules",
    });

    // Verify the shipped expo-secure-store XML rules remain include-only sharedpref (never including files/ or root/)
    // in both <cloud-backup> and <device-transfer>, while still excluding SecureStore credentials.
    const secureStoreDir = dirname(
      require.resolve("expo-secure-store/package.json", { paths: [mobileRoot] }),
    );
    const legacyXml = readFileSync(
      resolve(secureStoreDir, "android/src/main/res/xml/secure_store_backup_rules.xml"),
      "utf8",
    );
    const modernXml = readFileSync(
      resolve(secureStoreDir, "android/src/main/res/xml/secure_store_data_extraction_rules.xml"),
      "utf8",
    );
    for (const xml of [legacyXml, modernXml]) {
      expect(xml).toContain('<include domain="sharedpref"');
      expect(xml).toContain('<exclude domain="sharedpref" path="SecureStore"');
      expect(xml).not.toMatch(/<include\b[^>]*domain=["'](file|root)["']/);
    }
    const cloudMatch = modernXml.match(/<cloud-backup>([\s\S]*?)<\/cloud-backup>/);
    const transferMatch = modernXml.match(/<device-transfer>([\s\S]*?)<\/device-transfer>/);
    expect(cloudMatch?.[1]).toContain('<include domain="sharedpref"');
    expect(transferMatch?.[1]).toContain('<include domain="sharedpref"');
    expect(cloudMatch?.[1]).not.toMatch(/<include\b[^>]*domain=["'](file|root)["']/);
    expect(transferMatch?.[1]).not.toMatch(/<include\b[^>]*domain=["'](file|root)["']/);
  });

  it("locks CindyHistoryStorage Expo module registration and iOS/Android native exclusion contracts", () => {
    const moduleConfig = JSON.parse(
      readFileSync(
        resolve(mobileRoot, "modules/cindy-history-storage/expo-module.config.json"),
        "utf8",
      ),
    );
    expect(moduleConfig.platforms).toEqual(["apple", "android"]);
    expect(moduleConfig.apple.modules).toContain("CindyHistoryStorageModule");
    expect(moduleConfig.android.modules).toContain(
      "app.cindy.historystorage.CindyHistoryStorageModule",
    );

    const swift = readFileSync(
      resolve(mobileRoot, "modules/cindy-history-storage/ios/CindyHistoryStorageModule.swift"),
      "utf8",
    );
    expect(swift).toContain('Name("CindyHistoryStorage")');
    expect(swift).toContain('AsyncFunction("excludeFromBackup")');
    expect(swift).toContain("resolvingSymlinksInPath");
    expect(swift).toContain("values.isExcludedFromBackup = true");
    expect(swift).toContain(".documentDirectory");

    const kotlinModule = readFileSync(
      resolve(
        mobileRoot,
        "modules/cindy-history-storage/android/src/main/java/app/cindy/historystorage/CindyHistoryStorageModule.kt",
      ),
      "utf8",
    );
    expect(kotlinModule).toContain('Name("CindyHistoryStorage")');
    expect(kotlinModule).toContain('AsyncFunction("excludeFromBackup")');
    expect(kotlinModule).toContain('openXmlResourceParser(cookie, "AndroidManifest.xml")');
    expect(kotlinModule).toContain("HistoryBackupRulesVerifier.isBackupExcludedForSdk");

    const kotlinVerifier = readFileSync(
      resolve(
        mobileRoot,
        "modules/cindy-history-storage/android/src/main/java/app/cindy/historystorage/HistoryBackupRulesVerifier.kt",
      ),
      "utf8",
    );
    expect(kotlinVerifier).toContain("VALID_DOMAINS");
    expect(kotlinVerifier).toContain("legacyBackupXmlExcludesHistoryDir");
    expect(kotlinVerifier).toContain("dataExtractionXmlExcludesHistoryDir");
    expect(kotlinVerifier).toContain("if (sdkInt >= 31)");
    expect(kotlinVerifier).toContain('"history-views-v1"');

    const kotlinTest = readFileSync(
      resolve(
        mobileRoot,
        "modules/cindy-history-storage/android/src/test/java/app/cindy/historystorage/HistoryBackupRulesVerifierTest.kt",
      ),
      "utf8",
    );
    expect(kotlinTest).toContain("acceptsExpoSecureStoreIncludeOnlyRules");
    expect(kotlinTest).toContain("enforcesDataExtractionRulesOnAndroid12EvenWhenAllowBackupIsFalse");
    expect(kotlinTest).toContain("failsClosedOnUnknownDomainsUnsafePathsAndWrongRootRelativeExclude");
  });
});
