import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const xcode = require('xcode');
const { configureProject } = require('../../plugins/with-usage-widgets');
const targetName = 'CindyHomeWidgets';
const italianPath = `${targetName}/it.lproj`;
const englishPath = `${targetName}/en.lproj`;
const mobileRoot = path.resolve(import.meta.dirname, '../..');

function appProject() {
  const project = xcode.project('unused.pbxproj');
  project.hash = { project: { rootObject: 'ROOT', objects: {
    PBXProject: { ROOT: { isa: 'PBXProject', targets: [{ value: 'APP', comment: 'App' }], mainGroup: 'GROUP', attributes: {} } },
    PBXNativeTarget: { APP: { isa: 'PBXNativeTarget', name: 'App', buildPhases: [], dependencies: [], buildConfigurationList: 'CONFIG' } },
    PBXGroup: {
      GROUP: { isa: 'PBXGroup', children: [{ value: 'RESOURCES', comment: 'Resources' }], sourceTree: '"<group>"' },
      PRODUCTS: { isa: 'PBXGroup', name: 'Products', children: [], sourceTree: '"<group>"' },
      RESOURCES: { isa: 'PBXGroup', name: 'Resources', path: 'App/Resources', children: [], sourceTree: '"<group>"' },
    },
    PBXFileReference: {}, PBXBuildFile: {}, PBXTargetDependency: {}, PBXContainerItemProxy: {},
    XCConfigurationList: { CONFIG: { buildConfigurations: [{ value: 'DEBUG', comment: 'Debug' }] } },
    XCBuildConfiguration: { DEBUG: { isa: 'XCBuildConfiguration', name: 'Debug', buildSettings: {} } },
  } } };
  return project;
}

function resourcePaths(project: ReturnType<typeof appProject>, targetId: string): string[] {
  const buildFiles = project.pbxBuildFileSection();
  const references = project.pbxFileReferenceSection();
  return project.pbxResourcesBuildPhaseObj(targetId).files.map(({ value }: { value: string }) =>
    references[buildFiles[value].fileRef].path.replaceAll('"', ''));
}

describe('usage widget localization resources', () => {
  it.each(['new target', 'retained target', 'retained target with a shared reference'])(
    'registers Italian once on the widget resources phase of a %s',
    (scenario) => {
      const project = appProject();
      const appResources = scenario === 'retained target with a shared reference' ? [italianPath] : [];
      project.addBuildPhase(appResources, 'PBXResourcesBuildPhase', 'Resources', 'APP');
      let retainedId: string | undefined;
      if (scenario !== 'new target') {
        const retained = project.addTarget(targetName, 'app_extension', targetName, 'org.example.cindy.widget');
        retainedId = retained.uuid;
        project.addBuildPhase([], 'PBXSourcesBuildPhase', 'Sources', retainedId);
        project.addBuildPhase([englishPath], 'PBXResourcesBuildPhase', 'Resources', retainedId);
      }
      const platformRoot = mkdtempSync(path.join(tmpdir(), 'cindy-widget-localizations-'));
      try {
        const config = { ios: { bundleIdentifier: 'org.example.cindy' } };
        configureProject(project, config, platformRoot, mobileRoot);
        configureProject(project, config, platformRoot, mobileRoot);

        const widgetIds = Object.keys(project.pbxNativeTargetSection()).filter(id =>
          project.pbxNativeTargetSection()[id].name === `"${targetName}"`);
        expect(widgetIds).toHaveLength(1);
        if (retainedId) expect(widgetIds[0]).toBe(retainedId);
        const widgetResources = resourcePaths(project, widgetIds[0]);
        expect(widgetResources.filter(resource => resource === italianPath)).toHaveLength(1);
        expect(widgetResources.filter(resource => resource === englishPath)).toHaveLength(1);
        expect(resourcePaths(project, 'APP')).toEqual(appResources);
        expect(project.hasFile(italianPath)).toMatchObject({ lastKnownFileType: 'folder', sourceTree: 'SOURCE_ROOT' });
        expect(existsSync(path.join(platformRoot, italianPath, 'Localizable.strings'))).toBe(true);
      } finally {
        rmSync(platformRoot, { recursive: true, force: true });
      }
    },
  );
});
