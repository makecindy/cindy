const fs = require("node:fs");
const path = require("node:path");
const { AndroidConfig, withInfoPlist, withStringsXml, withXcodeProject } = require("@expo/config-plugins");
const { patchIncomingShareFormats } = require("./with-incoming-share-formats");
const { patchShareFeedback } = require("./with-incoming-share-feedback");

const OPEN_WITH_DOCUMENT_TYPES = [
  {
    CFBundleTypeName: "Document",
    LSHandlerRank: "Alternate",
    LSItemContentTypes: [
      "com.adobe.pdf",
      "public.rtf",
      "org.idpf.epub-container",
      "com.microsoft.word.doc",
      "org.openxmlformats.wordprocessingml.document",
      "com.microsoft.excel.xls",
      "org.openxmlformats.spreadsheetml.sheet",
      "com.microsoft.powerpoint.ppt",
      "org.openxmlformats.presentationml.presentation",
      "org.oasis-open.opendocument.text",
      "org.oasis-open.opendocument.spreadsheet",
      "org.oasis-open.opendocument.presentation",
    ],
  },
  {
    CFBundleTypeName: "Text and Code",
    LSHandlerRank: "Alternate",
    LSItemContentTypes: [
      "public.plain-text",
      "net.daringfireball.markdown",
      "public.comma-separated-values-text",
      "public.tab-separated-values-text",
      "public.json",
      "public.xml",
      "public.yaml",
      "public.html",
      "public.source-code",
      "public.script",
      "public.shell-script",
      "public.log",
    ],
  },
  {
    CFBundleTypeName: "Image",
    LSHandlerRank: "Alternate",
    LSItemContentTypes: [
      "public.image",
    ],
  },
  {
    CFBundleTypeName: "Archive",
    LSHandlerRank: "Alternate",
    LSItemContentTypes: [
      "public.zip-archive",
      "org.gnu.gnu-zip-archive",
      "public.tar-archive",
      "org.7-zip.7-zip-archive",
      "com.rarlab.rar-archive",
    ],
  },
];

const MANAGED_DOCUMENT_TYPE_NAMES = new Set(
  OPEN_WITH_DOCUMENT_TYPES.map((entry) => entry.CFBundleTypeName),
);

function applyOpenWithDocumentTypes(infoPlist) {
  const existing = Array.isArray(infoPlist.CFBundleDocumentTypes)
    ? infoPlist.CFBundleDocumentTypes.filter(
        (entry) => !MANAGED_DOCUMENT_TYPE_NAMES.has(entry?.CFBundleTypeName),
      )
    : [];
  const next = {
    ...infoPlist,
    CFBundleDocumentTypes: [
      ...existing,
      ...OPEN_WITH_DOCUMENT_TYPES.map((entry) => ({
        ...entry,
        LSItemContentTypes: [...entry.LSItemContentTypes],
      })),
    ],
  };
  if (next.LSSupportsOpeningDocumentsInPlace === undefined) {
    next.LSSupportsOpeningDocumentsInPlace = false;
  }
  return next;
}

function patchShareExtension(source) {
  const replace = (from, to, count) => {
    if (source.split(from).length - 1 !== count) {
      throw new Error(
        "expo-sharing template changed; review incoming-file ownership patch",
      );
    }
    source = source.split(from).join(to);
  };
  replace(
    "  private func handleShare() {",
    "  private var shareStarted = false\n\n  private func handleShare() {\n    guard !shareStarted else { return }\n    shareStarted = true",
    1,
  );
  replace(
    "    let destinationURL = containerURL.appendingPathComponent(fileName)",
    '    let directory = containerURL.appendingPathComponent("cindy-share-" + UUID().uuidString, isDirectory: true)\n    let destinationURL = directory.appendingPathComponent(fileName)',
    2,
  );
  replace(
    "      if FileManager.default.fileExists(atPath: destinationURL.path) {\n        try FileManager.default.removeItem(at: destinationURL)\n      }",
    "      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)",
    1,
  );
  replace(
    "      try data.write(to: destinationURL)\n    } catch {\n      return nil\n    }",
    "      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)\n      try data.write(to: destinationURL)\n    } catch {\n      try? FileManager.default.removeItem(at: directory)\n      return nil\n    }",
    1,
  );
  replace(
    "      userDefaults.set(encoded, forKey: SHARE_INTO_DEFAULTS_KEY)\n      userDefaults.synchronize()",
    '      do {\n        savedSnapshot = try IncomingShareSlot.write(encoded, group: appGroupId)\n        return true\n      } catch {\n        NSLog("[CindyShare] snapshot write failed (%ld)", (error as NSError).code)\n        return false\n      }',
    1,
  );
  replace(
    "        saveToUserDefaults(payload)",
    "        guard saveToUserDefaults(payload) else {\n          self.close()\n          return\n        }",
    1,
  );
  replace(
    "  private func saveToUserDefaults(_ payload: [SharePayload]) {",
    "  private func saveToUserDefaults(_ payload: [SharePayload]) -> Bool {",
    1,
  );
  replace(
    '    guard let userDefaults = UserDefaults(suiteName: appGroupId) else {\n      print("Error: Expo-sharing could not initialize UserDefaults with group: \\(appGroupId)")\n      return\n    }',
    "",
    1,
  );
  replace(
    '      print("Error: Expo-sharing has failed to serialize shared data to JSON")',
    '      print("Error: Expo-sharing has failed to serialize shared data to JSON")\n      return false',
    1,
  );
  source = patchIncomingShareFormats(source);
  return (
    patchShareFeedback(source) +
    "\n" +
    fs.readFileSync(
      path.join(
        __dirname,
        "../modules/cindy-incoming-share/ios/IncomingShareSlot.swift",
      ),
      "utf8",
    )
  );
}

function resolveShareScheme(config) {
  const raw = Array.isArray(config.scheme) ? config.scheme[0] : config.scheme;
  return typeof raw === "string" && raw.trim() ? raw.trim() : "cindy";
}

function withIncomingShareFiles(config) {
  config = withInfoPlist(config, (mod) => {
    mod.modResults = applyOpenWithDocumentTypes(mod.modResults);
    return mod;
  });
  config = withStringsXml(config, (mod) => {
    mod.modResults = AndroidConfig.Strings.setStringItem(
      [{ $: { name: "cindy_incoming_share_scheme", translatable: "false" }, _: resolveShareScheme(config) }],
      mod.modResults,
    );
    return mod;
  });
  return withXcodeProject(config, (mod) => {
    const file = path.join(
      mod.modRequest.platformProjectRoot,
      "expo-sharing-extension",
      "ShareIntoViewController.swift",
    );
    fs.writeFileSync(file, patchShareExtension(fs.readFileSync(file, "utf8")));
    const plist = require('@expo/plist').default;
    const folder = path.dirname(file);
    const infoPath = path.join(folder, 'Info.plist');
    const info = plist.parse(fs.readFileSync(infoPath, 'utf8'));
    const displayName = config.name || 'Cindy';
    info.CFBundleDisplayName = displayName;
    const attributes = info.NSExtension.NSExtensionAttributes;
    attributes.NSExtensionActivationRule = 'SUBQUERY(extensionItems, $item, SUBQUERY($item.attachments, $attachment, ANY $attachment.registeredTypeIdentifiers UTI-CONFORMS-TO "public.data" OR ANY $attachment.registeredTypeIdentifiers UTI-CONFORMS-TO "public.url" OR ANY $attachment.registeredTypeIdentifiers UTI-CONFORMS-TO "public.text" OR ANY $attachment.registeredTypeIdentifiers UTI-CONFORMS-TO "public.directory" OR ANY $attachment.registeredTypeIdentifiers UTI-CONFORMS-TO "com.apple.property-list").@count == $item.attachments.@count).@count == extensionItems.@count';
    attributes.NSExtensionJavaScriptPreprocessingFile = 'incoming-share-webpage';
    fs.writeFileSync(infoPath, plist.build(info));
    const jsName = 'incoming-share-webpage.js';
    fs.copyFileSync(path.join(__dirname, jsName), path.join(folder, jsName));
    const project = mod.modResults;
    const targets = project.pbxNativeTargetSection();
    const target = Object.keys(targets).find(key => !key.endsWith('_comment') && String(targets[key].name).replaceAll('"', '') === 'expo-sharing-extension');
    if (!target) throw new Error('expo-sharing extension target missing');
    const configLists = project.hash.project.objects.XCConfigurationList;
    const buildConfigs = project.hash.project.objects.XCBuildConfiguration;
    const configList = configLists?.[targets[target].buildConfigurationList];
    for (const ref of configList?.buildConfigurations ?? []) {
      const cfg = buildConfigs?.[ref.value];
      if (cfg?.buildSettings) {
        cfg.buildSettings.INFOPLIST_KEY_CFBundleDisplayName = JSON.stringify(displayName);
      }
    }
    const resourcePath = 'expo-sharing-extension/' + jsName;
    const added = project.addResourceFile(resourcePath, { target });
    const references = project.pbxFileReferenceSection();
    const reference = added?.fileRef ?? Object.keys(references).find(key =>
      !key.endsWith('_comment') && String(references[key].path).replaceAll('"', '') === resourcePath);
    const builds = project.pbxBuildFileSection();
    const build = added?.uuid ?? Object.keys(builds).find(key =>
      !key.endsWith('_comment') && builds[key].fileRef === reference);
    const phases = project.hash.project.objects.PBXResourcesBuildPhase;
    const phase = targets[target].buildPhases.map(item => phases[item.value]).find(Boolean);
    if (!build || !phase) throw new Error('expo-sharing resource phase missing');
    for (const [key, value] of Object.entries(phases)) {
      if (!key.endsWith('_comment')) value.files = value.files.filter(item => item.value !== build);
    }
    phase.files.push({ value: build, comment: jsName + ' in Resources' });
    return mod;
  });
}

module.exports = withIncomingShareFiles;
module.exports.patchShareExtension = patchShareExtension;
module.exports.resolveShareScheme = resolveShareScheme;
module.exports.applyOpenWithDocumentTypes = applyOpenWithDocumentTypes;
module.exports.OPEN_WITH_DOCUMENT_TYPES = OPEN_WITH_DOCUMENT_TYPES;
