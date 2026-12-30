import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Maker } from '@cindy/maker-core';
import { scanAllSkills } from '../../skillhub/scanner';
import { FORGE_GUIDE } from '../../../shared/forgeGuide/forgeGuide';

vi.mock('../../skillhub/customizationScanHost', async () => {
  const { buildSkillList } = await import('../../skillhub/skillListProjection');
  return { projectSkillList: vi.fn(async (input) => buildSkillList(input)) };
});

vi.mock('../../skillhub/registry', () => ({
  registryService: { listAllInstalls: vi.fn(async () => []), getInstall: vi.fn(async () => null) },
}));

import {
  builtInSkillPluginRoot,
  migrateBuiltInGlobalSkillLinks,
  activeCindyBuiltInAgentSkills,
  BUILT_IN_SKILLS_BUNDLE_VERSION_BASE,
  BUILT_IN_SKILLS_VERSION_RECORDS_DIRECTORY,
  builtInSkillDescriptors,
  builtInSkillDescriptorsAsync,
  markCindyBuiltInAgentSkills,
  prepareBuiltInSkills,
  readBuiltInSkillsBundleVersion,
  refreshBuiltInClaudeSkillLinks,
  resolveBundledSystemSkillsRoot,
} from '../built-in-skills';

const roots: string[] = [];
const BUILT_IN_SKILLS_BUNDLE_VERSION = BUILT_IN_SKILLS_BUNDLE_VERSION_BASE + 1;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-built-in-skills-'));
  roots.push(root);
  const bundledRoot = path.join(root, 'resources', 'system-skills');
  const source = path.join(bundledRoot, 'cindy-skill-creator');
  const learnSource = path.join(bundledRoot, 'learn');
  const pluginSource = path.join(bundledRoot, 'cindy-plugin-creator');
  const themeSource = path.join(bundledRoot, 'cindy-theme-creator');
  const userDataDir = path.join(root, 'user-data');
  const appDataDir = path.join(root, 'app-data');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(path.join(source, 'scripts'), { recursive: true });
  fs.mkdirSync(learnSource, { recursive: true });
  fs.mkdirSync(pluginSource, { recursive: true });
  fs.mkdirSync(themeSource, { recursive: true });
  fs.writeFileSync(
    path.join(themeSource, 'SKILL.md'),
    '---\nname: cindy-theme-creator\ndescription: Create Cindy themes\n---\n\n# Theme Creator\n',
  );
  fs.writeFileSync(
    path.join(pluginSource, 'SKILL.md'),
    '---\nname: cindy-plugin-creator\ndescription: Create Cindy plugins\n---\n\n# Plugin Creator\n',
  );
  fs.writeFileSync(
    path.join(source, 'SKILL.md'),
    '---\nname: cindy-skill-creator\ndescription: Create Skills\n---\n\n# Creator\n',
  );
  fs.writeFileSync(path.join(source, 'scripts', 'validate.py'), 'print("ok")\n');
  const versionRecords = path.join(bundledRoot, BUILT_IN_SKILLS_VERSION_RECORDS_DIRECTORY);
  fs.mkdirSync(versionRecords, { recursive: true });
  fs.writeFileSync(path.join(versionRecords, 'fixture.md'), 'fixture bundle\n');
  fs.writeFileSync(
    path.join(learnSource, 'SKILL.md'),
    '---\nname: learn\ndescription: Start Cindy Learn\n---\n\n# Learn\n',
  );
  const withSharedMutation = async <T>(
    _names: readonly string[],
    operation: () => Promise<T>,
  ): Promise<T> => operation();
  const replaceDirectoryEntryAtomically = process.platform === 'win32'
    ? async (replacement: string, destination: string) => {
      const previousTarget = await fs.promises.readlink(destination);
      await fs.promises.unlink(destination);
      try {
        await fs.promises.rename(replacement, destination);
      } catch (error) {
        await fs.promises.symlink(previousTarget, destination, 'junction');
        throw error;
      }
    }
    : undefined;
  return {
    bundledRoot,
    source,
    userDataDir,
    appDataDir,
    homeDir,
    withSharedMutation,
    ...(replaceDirectoryEntryAtomically ? { replaceDirectoryEntryAtomically } : {}),
  };
}

async function prepareAndProjectBuiltInSkills(
  input: ReturnType<typeof fixture> & { bundleVersion?: number },
) {
  return prepareBuiltInSkills(input);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('built-in Skills', () => {
  it('ships the theme creator and its verification resources through the managed bundle', async () => {
    const input = fixture();
    const result = await prepareBuiltInSkills({
      ...input,
      bundledRoot: path.resolve(__dirname, '../../../../resources/system-skills'),
    });
    expect(result.warnings).toEqual([]);
    expect(result.projectionSafe).toBe(true);
    const theme = result.descriptors.find((item) => item.name === 'cindy-theme-creator');
    expect(theme).toBeDefined();
    expect(fs.realpathSync(theme!.nativeClaudePath)).toBe(fs.realpathSync(theme!.absolutePath));
    for (const resource of ['SKILL.md', 'references/capabilities.md', 'references/verification.md', 'scripts/validate_theme.py']) {
      expect(fs.statSync(path.join(theme!.absolutePath, resource)).isFile()).toBe(true);
    }
  });

  it.each([83, 97, 98, 99, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112].flatMap(bundleVersion => ['success', 'missing-source'].map(mode => ({ bundleVersion, mode }))))('upgrades the pre-theme bundle $bundleVersion without losing existing Skills ($mode)', async ({ bundleVersion, mode }) => {
    const input = fixture();
    const previous = await prepareBuiltInSkills({ ...input, bundleVersion });
    const theme = previous.descriptors.find((item) => item.name === 'cindy-theme-creator')!;
    const manifestPath = path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete manifest.fingerprints[theme.name];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.rmSync(theme.absolutePath, { recursive: true });
    fs.unlinkSync(theme.nativeClaudePath);
    const existing = previous.descriptors.filter((item) => item.name !== theme.name);
    expect(builtInSkillDescriptors(input.userDataDir, input.appDataDir)).toEqual(existing);
    if (mode === 'missing-source') fs.rmSync(path.join(input.bundledRoot, theme.name), { recursive: true });

    const shipped = await readBuiltInSkillsBundleVersion(path.resolve(__dirname, '../../../../resources/system-skills'));
    const updated = await prepareBuiltInSkills({ ...input, bundleVersion: shipped });
    expect(updated.projectionSafe).toBe(true);
    expect(updated.descriptors).toEqual(mode === 'success' ? previous.descriptors : existing);
    if (mode === 'success') expect(updated.warnings).toEqual([]);
    else expect(updated.warnings.length).toBeGreaterThan(0);
  });

  it('stays above every bundle version pre-release builds of the /pr removal wrote', async () => {
    const shipped = await readBuiltInSkillsBundleVersion(
      path.resolve(__dirname, '../../../../resources/system-skills'),
    );
    expect(shipped).toBeGreaterThan(78);
    expect(shipped).toBeGreaterThan(BUILT_IN_SKILLS_BUNDLE_VERSION_BASE);
  });

  it('counts one bundle version per record file and refuses a bundle without records', async () => {
    const input = fixture();
    const records = path.join(input.bundledRoot, BUILT_IN_SKILLS_VERSION_RECORDS_DIRECTORY);
    expect(await readBuiltInSkillsBundleVersion(input.bundledRoot)).toBe(BUILT_IN_SKILLS_BUNDLE_VERSION_BASE + 1);

    fs.writeFileSync(path.join(records, 'second.md'), 'second change\n');
    fs.writeFileSync(path.join(records, 'notes.txt'), 'not a record\n');
    fs.mkdirSync(path.join(records, 'nested.md'));
    expect(await readBuiltInSkillsBundleVersion(input.bundledRoot)).toBe(BUILT_IN_SKILLS_BUNDLE_VERSION_BASE + 2);
    const prepared = await prepareAndProjectBuiltInSkills(input);
    expect(prepared.warnings).toEqual([]);
    const manifest = JSON.parse(fs.readFileSync(
      path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json'),
      'utf8',
    ));
    expect(manifest.bundleVersion).toBe(BUILT_IN_SKILLS_BUNDLE_VERSION_BASE + 2);

    fs.rmSync(records, { recursive: true });
    await expect(prepareAndProjectBuiltInSkills(input)).rejects.toThrow(/version records are missing/);
    fs.mkdirSync(records);
    await expect(readBuiltInSkillsBundleVersion(input.bundledRoot)).rejects.toThrow(/version records are empty/);
  });

  it('ships the plugin creator and all its references through the managed bundle', async () => {
    const input = fixture();
    const result = await prepareBuiltInSkills({
      ...input,
      bundledRoot: path.resolve(__dirname, '../../../../resources/system-skills'),
    });
    expect(result.warnings).toEqual([]);
    expect(result.projectionSafe).toBe(true);
    const plugin = result.descriptors.find((item) => item.name === 'cindy-plugin-creator')!;
    expect(fs.realpathSync(plugin.nativeClaudePath)).toBe(fs.realpathSync(plugin.absolutePath));
    const entry = fs.readFileSync(path.join(plugin.absolutePath, 'SKILL.md'), 'utf8');
    const referencePaths = [...entry.matchAll(/\]\((references\/[^)]+\.md)\)/g)].map((match) => match[1]!);
    expect(referencePaths.length).toBeGreaterThan(0);
    for (const relative of referencePaths) {
      expect(fs.statSync(path.join(plugin.absolutePath, relative)).isFile()).toBe(true);
    }
    const references = path.join(plugin.absolutePath, 'references');
    const chapters = fs.readdirSync(references).filter(file => file.endsWith('.md')).sort();
    let remainingGuide = FORGE_GUIDE;
    for (const file of chapters) {
      const chapter = fs.readFileSync(path.join(references, file), 'utf8');
      expect(remainingGuide).toContain(chapter);
      remainingGuide = remainingGuide.replace(chapter, '');
    }
    for (const example of ['static/ghost.json', 'static/main.js', 'static/ui/page.html', 'loader/main.js', 'loader/ui/page.html', 'files/main.js', 'REFERENCE.md', 'README.md']) {
      expect(fs.statSync(path.join(references, 'examples/interactive-pages', example)).isFile()).toBe(true);
    }
    expect(remainingGuide.trim()).toBe('');
    expect(new Set(referencePaths.map((file) => path.basename(file)))).toEqual(new Set(chapters));
  });

  it.each(['success', 'missing-source'] as const)('upgrades a two-Skill bundle without losing existing Skills (%s)', async (mode) => {
    const input = fixture();
    const previous = await prepareBuiltInSkills({ ...input, bundleVersion: 12 });
    const plugin = previous.descriptors.find((item) => item.name === 'cindy-plugin-creator')!;
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const manifestPath = path.join(root, '.cindy-system-skills.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete manifest.fingerprints['cindy-plugin-creator'];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.rmSync(plugin.absolutePath, { recursive: true });
    fs.unlinkSync(plugin.nativeClaudePath);
    const existingDescriptors = previous.descriptors.filter((item) => item.name !== plugin.name);
    expect(builtInSkillDescriptors(input.userDataDir, input.appDataDir)).toEqual(existingDescriptors);
    if (mode === 'missing-source') {
      fs.rmSync(path.join(input.bundledRoot, plugin.name), { recursive: true });
    }
    const updated = await prepareBuiltInSkills(input);
    expect(updated.projectionSafe).toBe(true);
    if (mode === 'success') {
      expect(updated.warnings).toEqual([]);
      expect(updated.descriptors).toEqual(previous.descriptors);
      expect(fs.readFileSync(path.join(plugin.nativeClaudePath, 'SKILL.md'), 'utf8')).toContain('# Plugin Creator');
    } else {
      expect(updated.warnings.join('\n')).toContain('bundled Skill is missing SKILL.md');
      expect(updated.descriptors).toEqual(existingDescriptors);
      expect(fs.existsSync(plugin.nativeClaudePath)).toBe(false);
    }
    for (const descriptor of updated.descriptors) {
      expect(fs.realpathSync(descriptor.nativeClaudePath)).toBe(fs.realpathSync(descriptor.absolutePath));
    }
  });

  it('publishes a fresh bundle without replacing an entry created in the same preparation', async () => {
    const replaceDirectoryEntryAtomically = vi.fn(async () => {
      throw new Error('fresh preparation must not need an existing-entry replacement');
    });
    const result = await prepareBuiltInSkills({ ...fixture(), replaceDirectoryEntryAtomically });
    expect(result.warnings).toEqual([]);
    expect(result.projectionSafe).toBe(true);
    expect(replaceDirectoryEntryAtomically).not.toHaveBeenCalled();
  });

  it('materializes immutable versioned bytes and exposes the active version', async () => {
    const input = fixture();
    const first = await prepareAndProjectBuiltInSkills(input);
    const descriptor = builtInSkillDescriptors(input.userDataDir, input.appDataDir)[0]!;
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, '.cindy-system-skills.json'), 'utf8'),
    );
    const link = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    expect(first.changed).toBe(true);
    expect(first.warnings).toEqual([]);
    expect(manifest).toMatchObject({
      schemaVersion: 3,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION,
    });
    expect(descriptor.absolutePath).toBe(
      path.join(root, '.active', 'cindy-skill-creator'),
    );
    const firstImmutablePath = fs.realpathSync(descriptor.absolutePath);
    expect(firstImmutablePath).toBe(
      fs.realpathSync(path.join(root, '.versions', manifest.activeBundle, 'cindy-skill-creator')),
    );
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(descriptor.absolutePath));
    expect(fs.realpathSync(descriptor.nativeClaudePath)).toBe(
      fs.realpathSync(descriptor.absolutePath),
    );
    expect(fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8')).toContain(
      '# Creator',
    );
    const learnDescriptor = first.descriptors.find((item) => item.name === 'learn')!;
    expect(fs.realpathSync(path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'learn'))).toBe(
      fs.realpathSync(learnDescriptor.absolutePath),
    );
    expect(fs.readFileSync(path.join(learnDescriptor.absolutePath, 'SKILL.md'), 'utf8')).toContain(
      '# Learn',
    );

    const second = await prepareAndProjectBuiltInSkills(input);
    expect(second.changed).toBe(false);

    fs.writeFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), '# Tampered\n');
    const repaired = await prepareAndProjectBuiltInSkills(input);
    const repairedDescriptor = repaired.descriptors.find(
      (item) => item.name === 'cindy-skill-creator',
    )!;
    expect(repaired.changed).toBe(true);
    expect(repairedDescriptor.absolutePath).toBe(descriptor.absolutePath);
    expect(fs.realpathSync(repairedDescriptor.absolutePath)).not.toBe(firstImmutablePath);
    expect(fs.readFileSync(path.join(repairedDescriptor.absolutePath, 'SKILL.md'), 'utf8')).toContain(
      '# Creator',
    );
    expect(fs.readFileSync(path.join(firstImmutablePath, 'SKILL.md'), 'utf8')).toBe('# Tampered\n');

    fs.appendFileSync(path.join(input.source, 'SKILL.md'), '\nUpdated\n');
    const updated = await prepareAndProjectBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    });
    expect(updated.changed).toBe(true);
    const updatedDescriptor = updated.descriptors.find(
      (item) => item.name === 'cindy-skill-creator',
    )!;
    expect(fs.readFileSync(path.join(updatedDescriptor.absolutePath, 'SKILL.md'), 'utf8')).toContain(
      'Updated',
    );
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(updatedDescriptor.absolutePath));
  });

  it('does not let an older or conflicting bundle overwrite newer shared bytes', async () => {
    const input = fixture();
    fs.appendFileSync(path.join(input.source, 'SKILL.md'), '\nNewer bundle\n');
    const newer = await prepareBuiltInSkills({ ...input, bundleVersion: 2 });
    const descriptor = newer.descriptors[0]!;
    const installed = fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8');

    fs.writeFileSync(
      path.join(input.source, 'SKILL.md'),
      '---\nname: cindy-skill-creator\ndescription: Old bundle\n---\n\n# Old\n',
    );
    const older = await prepareBuiltInSkills({ ...input, bundleVersion: 1 });
    expect(fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8')).toBe(installed);
    expect(older.warnings.join('\n')).toContain('only carries older bundle 1');
    expect(older.persistentWarnings).toEqual([
      'kept built-in Skill bundle 2; this build only carries older bundle 1',
    ]);

    const conflicting = await prepareBuiltInSkills({ ...input, bundleVersion: 2 });
    expect(fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8')).toBe(installed);
    expect(conflicting.warnings.join('\n')).toContain('bundle version 2 was reused');
    expect(conflicting.persistentWarnings).toEqual([
      'kept built-in Skill cindy-skill-creator because bundle version 2 was reused for different bytes',
    ]);
  });

  it('fails closed when an existing bundle manifest is corrupt', async () => {
    const input = fixture();
    const newer = await prepareBuiltInSkills({ ...input, bundleVersion: 5 });
    const descriptor = newer.descriptors[0]!;
    const manifestPath = path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    const installed = fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8');
    fs.writeFileSync(manifestPath, '{ invalid json');
    fs.writeFileSync(
      path.join(input.source, 'SKILL.md'),
      '---\nname: cindy-skill-creator\ndescription: Old bundle\n---\n\n# Old\n',
    );

    const older = await prepareBuiltInSkills({ ...input, bundleVersion: 4 });

    expect(fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8')).toBe(installed);
    expect(older.changed).toBe(false);
    expect(older.projectionSafe).toBe(false);
    expect(older.warnings.join('\n')).toContain('manifest is unavailable');
  });

  it('preserves existing projections when a manifest has a corrupt shape', async () => {
    const input = fixture();
    await prepareAndProjectBuiltInSkills(input);
    const sharedLink = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    const claudeLink = sharedLink;
    const sharedTarget = fs.realpathSync(sharedLink);
    const claudeTarget = fs.realpathSync(claudeLink);
    const manifestPath = path.join(
      input.appDataDir,
      'Cindy',
      'shared-system-skills',
      '.cindy-system-skills.json',
    );
    fs.writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 3,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION,
      fingerprints: {},
      activeBundle: 'damaged',
    }));

    const failed = await prepareAndProjectBuiltInSkills(input);

    expect(failed.projectionSafe).toBe(false);
    expect(failed.warnings.join('\n')).toContain('manifest is unavailable');
    expect(fs.realpathSync(sharedLink)).toBe(sharedTarget);
    expect(fs.realpathSync(claudeLink)).toBe(claudeTarget);
  });

  it('does not infer a first install when the manifest is missing beside existing Skills', async () => {
    const input = fixture();
    const newer = await prepareBuiltInSkills({ ...input, bundleVersion: 5 });
    const descriptor = newer.descriptors[0]!;
    const manifestPath = path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    const installed = fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8');
    fs.unlinkSync(manifestPath);

    const retried = await prepareBuiltInSkills({ ...input, bundleVersion: 4 });

    expect(fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8')).toBe(installed);
    expect(retried.changed).toBe(false);
    expect(retried.warnings.join('\n')).toContain('manifest is unavailable');
  });

  it('restores the atomic manifest backup before applying version ordering', async () => {
    const input = fixture();
    const newer = await prepareBuiltInSkills({ ...input, bundleVersion: 5 });
    const descriptor = newer.descriptors[0]!;
    const manifestPath = path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    const installed = fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8');
    fs.renameSync(manifestPath, `${manifestPath}.bak`);
    fs.writeFileSync(
      path.join(input.source, 'SKILL.md'),
      '---\nname: cindy-skill-creator\ndescription: Old bundle\n---\n\n# Old\n',
    );

    const older = await prepareBuiltInSkills({ ...input, bundleVersion: 4 });

    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.existsSync(`${manifestPath}.bak`)).toBe(false);
    expect(fs.readFileSync(path.join(descriptor.absolutePath, 'SKILL.md'), 'utf8')).toBe(installed);
    expect(older.warnings.join('\n')).toContain('only carries older bundle 4');
  });

  it('advances the bundle version only after every Skill is ready and retries partial upgrades', async () => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    fs.appendFileSync(path.join(input.source, 'SKILL.md'), '\nCreator v2\n');
    fs.writeFileSync(path.join(input.bundledRoot, 'learn', 'SKILL.md'), 'Learn v2\n');
    fs.renameSync(
      path.join(input.bundledRoot, 'learn', 'SKILL.md'),
      path.join(input.bundledRoot, 'learn', 'SKILL.md.missing'),
    );

    const partial = await prepareBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    });
    const manifestPath = path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).bundleVersion).toBe(
      BUILT_IN_SKILLS_BUNDLE_VERSION,
    );
    expect(partial.warnings.join('\n')).toContain('missing SKILL.md');
    expect(
      fs.readFileSync(path.join(partial.descriptors[0]!.absolutePath, 'SKILL.md'), 'utf8'),
    ).not.toContain('Creator v2');

    fs.renameSync(
      path.join(input.bundledRoot, 'learn', 'SKILL.md.missing'),
      path.join(input.bundledRoot, 'learn', 'SKILL.md'),
    );
    const retried = await prepareBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    });
    expect(retried.warnings).toEqual([]);
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).bundleVersion).toBe(
      BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    );
    expect(
      fs.readFileSync(
        path.join(
          retried.descriptors.find((descriptor) => descriptor.name === 'learn')!.absolutePath,
          'SKILL.md',
        ),
        'utf8',
      ),
    ).toBe('Learn v2\n');
  });

  it('keeps the active bundle readable when publishing a new version directory fails', async () => {
    const input = fixture();
    const initial = await prepareBuiltInSkills(input);
    const creator = initial.descriptors.find((descriptor) => descriptor.name === 'cindy-skill-creator')!;
    const learn = initial.descriptors.find((descriptor) => descriptor.name === 'learn')!;
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const manifestPath = path.join(root, '.cindy-system-skills.json');
    const initialManifest = fs.readFileSync(manifestPath, 'utf8');
    const initialActiveBundle = JSON.parse(initialManifest).activeBundle as string;
    const initialCreator = fs.readFileSync(path.join(creator.absolutePath, 'SKILL.md'), 'utf8');
    const initialLearn = fs.readFileSync(path.join(learn.absolutePath, 'SKILL.md'), 'utf8');
    fs.appendFileSync(path.join(input.source, 'SKILL.md'), '\nCreator v2\n');
    fs.writeFileSync(path.join(input.bundledRoot, 'learn', 'SKILL.md'), 'Learn v2\n');

    const versionsRoot = path.join(root, '.versions');
    const originalRename = fs.promises.rename.bind(fs.promises);
    let activeBundleWasReadable = false;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (
        path.dirname(String(source)) === versionsRoot &&
        path.basename(String(source)).endsWith('.pending') &&
        path.dirname(String(destination)) === versionsRoot
      ) {
        activeBundleWasReadable = fs.existsSync(path.join(creator.absolutePath, 'SKILL.md'));
        throw new Error('blocked version publish');
      }
      await originalRename(source, destination);
    });

    const failed = await prepareBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    });

    expect(failed.changed).toBe(false);
    expect(failed.warnings.join('\n')).toContain('blocked version publish');
    expect(activeBundleWasReadable).toBe(true);
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(initialManifest);
    expect(fs.readFileSync(path.join(creator.absolutePath, 'SKILL.md'), 'utf8')).toBe(initialCreator);
    expect(fs.readFileSync(path.join(learn.absolutePath, 'SKILL.md'), 'utf8')).toBe(initialLearn);
    expect(fs.readdirSync(versionsRoot)).toEqual([initialActiveBundle]);
  });

  it('keeps the previous version active when the manifest pointer switch fails', async () => {
    const input = fixture();
    const initial = await prepareBuiltInSkills(input);
    const creator = initial.descriptors.find((descriptor) => descriptor.name === 'cindy-skill-creator')!;
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const versionsRoot = path.join(root, '.versions');
    const manifestPath = path.join(root, '.cindy-system-skills.json');
    const initialManifest = fs.readFileSync(manifestPath, 'utf8');
    const initialActiveBundle = JSON.parse(initialManifest).activeBundle as string;
    fs.appendFileSync(path.join(input.source, 'SKILL.md'), '\nCreator v2\n');

    const originalRename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(destination) === manifestPath && String(source).endsWith('.tmp')) {
        throw new Error('blocked manifest switch');
      }
      originalRename(source, destination);
    });

    const failed = await prepareBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    });

    expect(failed.changed).toBe(false);
    expect(failed.warnings.join('\n')).toContain('blocked manifest switch');
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(initialManifest);
    expect(fs.readFileSync(path.join(creator.absolutePath, 'SKILL.md'), 'utf8')).not.toContain(
      'Creator v2',
    );
    expect(failed.descriptors[0]!.absolutePath).toBe(creator.absolutePath);
    expect(fs.readdirSync(versionsRoot)).toEqual([initialActiveBundle]);
  });

  it('keeps every managed projection on one stable target across bundle upgrades', async () => {
    const input = fixture();
    const initial = await prepareBuiltInSkills(input);
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const initialCreator = initial.descriptors.find(
      (descriptor) => descriptor.name === 'cindy-skill-creator',
    )!;
    const initialLearn = initial.descriptors.find((descriptor) => descriptor.name === 'learn')!;
    const creatorLink = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    const learnLink = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'learn');
    const nativeCreatorLink = initialCreator.nativeClaudePath;
    const nativeLearnLink = initialLearn.nativeClaudePath;
    const initialCreatorBytes = fs.realpathSync(initialCreator.absolutePath);
    const initialLearnBytes = fs.realpathSync(initialLearn.absolutePath);
    const projectionTargets = new Map([
      [creatorLink, fs.readlinkSync(creatorLink)],
      [learnLink, fs.readlinkSync(learnLink)],
      [nativeCreatorLink, fs.readlinkSync(nativeCreatorLink)],
      [nativeLearnLink, fs.readlinkSync(nativeLearnLink)],
    ]);
    fs.appendFileSync(path.join(input.source, 'SKILL.md'), '\nCreator v2\n');
    fs.appendFileSync(path.join(input.bundledRoot, 'learn', 'SKILL.md'), '\nLearn v2\n');

    const updated = await prepareBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    });

    expect(updated.warnings).toEqual([]);
    expect(updated.projectionSafe).toBe(true);
    for (const [linkPath, target] of projectionTargets) {
      expect(fs.readlinkSync(linkPath)).toBe(target);
    }
    expect(fs.readlinkSync(creatorLink)).toBe(path.join(root, '.active', 'cindy-skill-creator'));
    expect(fs.realpathSync(creatorLink)).not.toBe(initialCreatorBytes);
    expect(fs.realpathSync(learnLink)).not.toBe(initialLearnBytes);
    expect(fs.realpathSync(nativeCreatorLink)).toBe(fs.realpathSync(creatorLink));
    expect(fs.realpathSync(nativeLearnLink)).toBe(fs.realpathSync(learnLink));
  });

  it('finishes a committed active-pointer switch after an interrupted upgrade', async () => {
    const input = fixture();
    const initial = await prepareBuiltInSkills(input);
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const activePath = path.join(root, '.active');
    const oldActiveTarget = fs.readlinkSync(activePath);
    const oldCreatorBytes = fs.realpathSync(initial.descriptors[0]!.absolutePath);
    fs.appendFileSync(path.join(input.source, 'SKILL.md'), '\nCreator v2\n');

    const upgraded = await prepareBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    });
    const committedCreatorBytes = fs.realpathSync(upgraded.descriptors[0]!.absolutePath);
    expect(committedCreatorBytes).not.toBe(oldCreatorBytes);

    fs.unlinkSync(activePath);
    fs.symlinkSync(oldActiveTarget, activePath, process.platform === 'win32' ? 'junction' : 'dir');
    const sharedLink = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    expect(fs.realpathSync(sharedLink)).toBe(oldCreatorBytes);

    const recovered = await prepareBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
    });

    expect(recovered.changed).toBe(true);
    expect(recovered.projectionSafe).toBe(true);
    expect(recovered.warnings).toEqual([]);
    expect(fs.realpathSync(sharedLink)).toBe(committedCreatorBytes);
  });

  it('repairs a committed active pointer redirected outside the managed versions directory', async () => {
    const input = fixture();
    const initial = await prepareBuiltInSkills(input);
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const activePath = path.join(root, '.active');
    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, '.cindy-system-skills.json'), 'utf8'),
    );
    const committedRoot = path.join(root, '.versions', manifest.activeBundle);
    const redirectedRoot = path.join(input.appDataDir, 'redirected-system-skills');
    const redirectedCreator = path.join(redirectedRoot, 'cindy-skill-creator');
    fs.mkdirSync(redirectedCreator, { recursive: true });
    fs.writeFileSync(path.join(redirectedCreator, 'SKILL.md'), '# Redirected\n');
    fs.unlinkSync(activePath);
    fs.symlinkSync(redirectedRoot, activePath, process.platform === 'win32' ? 'junction' : 'dir');
    const sharedLink = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    expect(fs.realpathSync(sharedLink)).toBe(fs.realpathSync(redirectedCreator));

    const recovered = await prepareBuiltInSkills(input);

    expect(recovered.changed).toBe(true);
    expect(recovered.projectionSafe).toBe(true);
    expect(recovered.warnings).toEqual([]);
    expect(fs.realpathSync(activePath)).toBe(fs.realpathSync(committedRoot));
    expect(fs.realpathSync(sharedLink)).toBe(fs.realpathSync(initial.descriptors[0]!.absolutePath));
    expect(fs.readFileSync(path.join(redirectedCreator, 'SKILL.md'), 'utf8')).toBe(
      '# Redirected\n',
    );
  });

  it.each(['directory', 'outside-link', 'wrong-bundle', 'modified-content', 'missing-manifest', 'linked-bundle', 'missing-creator-fingerprint'])(
    'withholds official identity from %s even after successful preparation',
    async (damage) => {
      const input = fixture();
      const prepared = await prepareBuiltInSkills(input);
      const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
      const active = path.join(root, '.active');
      const target = fs.realpathSync(active);
      const skillPath = path.join(active, 'cindy-skill-creator');
      expect(prepared.projectionSafe).toBe(true);
      expect(builtInSkillDescriptors(input.userDataDir, input.appDataDir)).toHaveLength(4);
      await expect(builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir)).resolves.toHaveLength(4);
      if (damage === 'modified-content') {
        fs.appendFileSync(path.join(skillPath, 'SKILL.md'), '\nChanged');
      } else if (damage === 'missing-manifest') {
        fs.unlinkSync(path.join(root, '.cindy-system-skills.json'));
      } else if (damage === 'missing-creator-fingerprint') {
        const manifestPath = path.join(root, '.cindy-system-skills.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        delete manifest.fingerprints['cindy-plugin-creator'];
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        fs.rmSync(path.join(active, 'cindy-plugin-creator'), { recursive: true });
      } else if (damage === 'linked-bundle') {
        const outside = path.join(input.homeDir, 'substituted-bundle');
        fs.renameSync(target, outside);
        fs.symlinkSync(outside, target, process.platform === 'win32' ? 'junction' : 'dir');
      } else {
        fs.unlinkSync(active);
        const replacement = damage === 'directory' ? active
          : damage === 'outside-link' ? path.join(input.homeDir, 'outside-bundle')
            : path.join(root, '.versions', 'v10-0123456789abcdef-11111111-1111-1111-1111-111111111111');
        fs.cpSync(target, replacement, { recursive: true });
        if (damage !== 'directory') {
          fs.symlinkSync(replacement, active, process.platform === 'win32' ? 'junction' : 'dir');
        }
      }
      const descriptors = builtInSkillDescriptors(input.userDataDir, input.appDataDir);
      expect(descriptors).toEqual([]);
      await expect(builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir)).resolves.toEqual([]);
      const [command] = markCindyBuiltInAgentSkills([{
        kind: 'agent-skill', name: 'cindy-skill-creator', source: 'skill',
        path: path.join(skillPath, 'SKILL.md'), scope: 'user', enabled: true, builtIn: true,
      }], descriptors);
      expect(command?.builtIn).toBeUndefined();
      const maker = { listCustomizations: async () => ({ errors: [], items: [{
        engine: 'codex', kind: 'skill', scope: 'user', name: 'cindy-skill-creator',
        absolutePath: skillPath, mdPath: path.join(skillPath, 'SKILL.md'), files: [],
      }] }) } as unknown as Maker;
      const scanned = await scanAllSkills({}, maker, [], descriptors);
      expect(scanned.skills).toHaveLength(1);
      expect(scanned.skills[0]?.builtIn).not.toBe(true);
    },
  );

  it('prepares an existing bundle without blocking the event loop on synchronous Skill file reads', async () => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    const slowFiles = new Set(['SKILL.md', 'validate.py']);
    const wait = new Int32Array(new SharedArrayBuffer(4));
    const block = () => { Atomics.wait(wait, 0, 0, 100); };
    const isInstalledSkillFile = (file: string) => {
      const resolved = path.resolve(file);
      return slowFiles.has(path.basename(resolved))
        && resolved.includes(`${path.sep}.active${path.sep}`);
    };
    const originalRead = fs.readFileSync;
    const originalLstat = fs.lstatSync;
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (isInstalledSkillFile(String(args[0]))) block();
      return originalRead(...args);
    }) as typeof fs.readFileSync);
    const lstat = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
      if (isInstalledSkillFile(String(target))) block();
      return originalLstat(target, options as never);
    }) as typeof fs.lstatSync);
    let last = performance.now();
    let maxLagMs = 0;
    let nextTick: (() => void) | undefined;
    const probe = setInterval(() => {
      const now = performance.now();
      maxLagMs = Math.max(maxLagMs, now - last);
      last = now;
      nextTick?.();
    }, 5);
    try {
      last = performance.now();
      const prepared = await prepareBuiltInSkills(input);
      expect(prepared.projectionSafe).toBe(true);
      await new Promise<void>(resolve => { nextTick = resolve; });
      expect(maxLagMs).toBeLessThan(300);
    } finally {
      clearInterval(probe);
      read.mockRestore();
      lstat.mockRestore();
    }
  });

  it('prepares an existing bundle with bounded independent verification reads', async () => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    const expected = builtInSkillDescriptors(input.userDataDir, input.appDataDir);
    const targets = new Set(expected.map(item => fs.realpathSync.native(item.absolutePath)));
    const readdir = fs.promises.readdir.bind(fs.promises);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let signalStarted!: () => void;
    const firstStarted = new Promise<void>(resolve => { signalStarted = resolve; });
    let started = 0;
    vi.spyOn(fs.promises, 'readdir').mockImplementation(async (...args) => {
      if (targets.has(fs.realpathSync.native(String(args[0])))) {
        started += 1;
        signalStarted();
        await gate;
      }
      return readdir(...args);
    });
    const pending = prepareBuiltInSkills(input);
    await firstStarted;
    try {
      expect(started).toBe(4);
    } finally {
      release();
      const prepared = await pending;
      expect(prepared.projectionSafe).toBe(true);
      expect(prepared.warnings).toEqual([]);
      expect(prepared.descriptors).toEqual(expected);
    }
  });

  it.each([false, true])('reads bundled source fingerprints in four lanes and drains failures (errors=%s)', async (errors) => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    const expected = builtInSkillDescriptors(input.userDataDir, input.appDataDir);
    const sources = expected.map(item => path.join(input.bundledRoot, item.name, 'SKILL.md'));
    const stat = fs.promises.stat.bind(fs.promises);
    let releaseFirst!: () => void;
    let releaseRest!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const restGate = new Promise<void>(resolve => { releaseRest = resolve; });
    let signalStarted!: () => void;
    const firstStarted = new Promise<void>(resolve => { signalStarted = resolve; });
    let started = 0;
    let settled = false;
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (...args) => {
      const index = sources.indexOf(String(args[0]));
      if (index >= 0) {
        started++;
        signalStarted();
        await (index === 0 ? firstGate : restGate);
        if (errors && index < 2) throw new Error('fixture source unavailable');
      }
      return stat(...args);
    });
    const pending = prepareBuiltInSkills(input).finally(() => { settled = true; });
    await firstStarted;
    try {
      expect(started).toBe(4);
      releaseFirst();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      releaseFirst();
      releaseRest();
      const prepared = await pending;
      expect(prepared.projectionSafe).toBe(true);
      expect(prepared.changed).toBe(false);
      expect(prepared.descriptors).toEqual(expected);
      expect(prepared.warnings).toEqual(errors ? expected.slice(0, 2).map(item =>
        `could not materialize built-in Skill ${item.name}: bundled Skill is missing SKILL.md: ${path.join(input.bundledRoot, item.name)}`) : []);
      expect(builtInSkillDescriptors(input.userDataDir, input.appDataDir)).toEqual(expected);
    }
  });

  it('verifies independent built-in Skills in bounded parallel lanes without changing catalog order', async () => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    const expected = builtInSkillDescriptors(input.userDataDir, input.appDataDir);
    const targets = new Set(expected.map(item => fs.realpathSync.native(item.absolutePath)));
    const lstat = fs.promises.lstat.bind(fs.promises);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = 0;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      if (args[1] === undefined && targets.has(fs.realpathSync.native(String(args[0])))) {
        started += 1;
        await gate;
      }
      return lstat(...args);
    });
    const pending = builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir);
    try {
      expect(started).toBe(4);
    } finally {
      release();
      await expect(pending).resolves.toEqual(expected);
    }
  });

  it('withholds official identity when the manifest changes during async verification', async () => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    const manifestPath = path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const pending = builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir);
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, bundleVersion: manifest.bundleVersion + 1 }));
    await expect(pending).resolves.toEqual([]);
    await expect(builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir)).resolves.toHaveLength(4);
  });

  it.each(['rewrite', 'add-file', 'replace-directory'] as const)(
    'rejects %s in an earlier Skill while a later Skill is being hashed', async damage => {
      const input = fixture();
      fs.mkdirSync(input.appDataDir, { recursive: true });
      const linkedAppData = path.join(path.dirname(input.appDataDir), 'linked-app-data');
      fs.symlinkSync(input.appDataDir, linkedAppData, process.platform === 'win32' ? 'junction' : 'dir');
      input.appDataDir = linkedAppData;
      await prepareBuiltInSkills(input);
      const descriptors = builtInSkillDescriptors(input.userDataDir, input.appDataDir);
      const first = fs.realpathSync.native(descriptors[0]!.absolutePath);
      const later = fs.realpathSync.native(descriptors[1]!.absolutePath);
      const readFile = fs.promises.readFile.bind(fs.promises);
      let changed = false;
      vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
        const result = await readFile(...args);
        if (!changed && fs.realpathSync.native(String(args[0])).startsWith(later + path.sep)) {
          changed = true;
          if (damage === 'rewrite') {
            const file = path.join(first, 'SKILL.md');
            const stat = fs.statSync(file);
            const bytes = fs.readFileSync(file);
            bytes[0] = bytes[0]! ^ 1;
            fs.writeFileSync(file, bytes);
            fs.utimesSync(file, stat.atime, stat.mtime);
          } else if (damage === 'add-file') {
            fs.writeFileSync(path.join(first, 'added.txt'), 'changed');
          } else {
            const backup = first + '-previous';
            fs.renameSync(first, backup);
            fs.cpSync(backup, first, { recursive: true });
          }
        }
        return result;
      });
      await expect(builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir)).resolves.toEqual([]);
      expect(changed).toBe(true);
    },
  );

  it('withholds official identity when the active pointer is redirected during stamp verification', async () => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const active = path.join(root, '.active');
    const redirected = path.join(input.homeDir, 'redirected-system-skills');
    fs.cpSync(fs.realpathSync(active), redirected, { recursive: true });
    const expected = builtInSkillDescriptors(input.userDataDir, input.appDataDir);
    const targets = new Set(expected.map(item => fs.realpathSync.native(item.absolutePath)));
    const lstat = fs.promises.lstat.bind(fs.promises);
    const hashed = new Set<string>();
    let paused = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let signalPaused!: () => void;
    const reachedGate = new Promise<void>(resolve => { signalPaused = resolve; });
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const entry = String(args[0]);
      const isTarget = targets.has(fs.realpathSync.native(entry));
      if (!paused && args[1]?.bigint === true && hashed.has(entry) && isTarget) {
        paused = true;
        signalPaused();
        await gate;
      }
      if (args[1]?.bigint === true && isTarget) hashed.add(entry);
      return lstat(...args);
    });
    const pending = builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir);
    await reachedGate;
    try {
      fs.unlinkSync(active);
      fs.symlinkSync(redirected, active, process.platform === 'win32' ? 'junction' : 'dir');
    } finally {
      release();
    }
    await expect(pending).resolves.toEqual([]);
  });

  it('does not overwrite a non-link active pointer placeholder', async () => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const activePath = path.join(root, '.active');
    fs.unlinkSync(activePath);
    fs.mkdirSync(path.join(activePath, 'cindy-skill-creator'), { recursive: true });
    fs.writeFileSync(
      path.join(activePath, 'cindy-skill-creator', 'SKILL.md'),
      '# User placeholder\n',
    );

    const failed = await prepareBuiltInSkills(input);

    expect(failed.changed).toBe(false);
    expect(failed.projectionSafe).toBe(false);
    expect(failed.descriptors).toEqual([]);
    expect(failed.warnings.join('\n')).toContain('active pointer is not a link');
    expect(fs.lstatSync(activePath).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(activePath, 'cindy-skill-creator', 'SKILL.md'), 'utf8')).toBe(
      '# User placeholder\n',
    );
  });

  it('restores the previous manifest and active pointer when publication fails', async () => {
    const input = fixture();
    const initial = await prepareBuiltInSkills(input);
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const manifestPath = path.join(root, '.cindy-system-skills.json');
    const activePath = path.join(root, '.active');
    const initialManifest = fs.readFileSync(manifestPath, 'utf8');
    const initialActiveTarget = fs.readlinkSync(activePath);
    const initialCreatorBytes = fs.realpathSync(initial.descriptors[0]!.absolutePath);
    fs.appendFileSync(path.join(input.source, 'SKILL.md'), '\nCreator v2\n');

    const failed = await prepareBuiltInSkills({
      ...input,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1,
      replaceDirectoryEntryAtomically: async (replacement, destination) => {
        expect(replacement).toContain('.active.next-');
        expect(destination).toBe(activePath);
        expect(fs.existsSync(activePath)).toBe(true);
        throw new Error('blocked active pointer switch');
      },
    });

    expect(failed.projectionSafe).toBe(true);
    expect(failed.warnings.join('\n')).toContain('blocked active pointer switch');
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(initialManifest);
    expect(fs.readlinkSync(activePath)).toBe(initialActiveTarget);
    expect(fs.realpathSync(initial.descriptors[0]!.absolutePath)).toBe(initialCreatorBytes);
    expect(fs.readdirSync(path.join(root, '.versions'))).toEqual([
      JSON.parse(initialManifest).activeBundle,
    ]);
  });

  it('repairs projections left on an unpublished bundle before another activation', async () => {
    const input = fixture();
    const initial = await prepareBuiltInSkills(input);
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const orphanBundle = 'v10-aaaaaaaaaaaaaaaa-00000000-0000-0000-0000-000000000000';
    const orphanRoot = path.join(root, '.versions', orphanBundle);
    const bundleRoot = fs.realpathSync(path.dirname(initial.descriptors[0]!.absolutePath));
    fs.cpSync(bundleRoot, orphanRoot, {
      recursive: true,
      dereference: true,
    });
    expect(fs.lstatSync(orphanRoot).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(orphanRoot).isDirectory()).toBe(true);
    expect(fs.realpathSync(orphanRoot)).not.toBe(bundleRoot);
    const creatorLink = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    fs.unlinkSync(creatorLink);
    fs.symlinkSync(
      path.join(orphanRoot, 'cindy-skill-creator'),
      creatorLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    expect(fs.realpathSync(creatorLink)).not.toBe(
      fs.realpathSync(initial.descriptors[0]!.absolutePath),
    );

    const repaired = await prepareBuiltInSkills(input);

    expect(repaired.projectionSafe).toBe(true);
    expect(fs.realpathSync(creatorLink)).toBe(
      fs.realpathSync(initial.descriptors[0]!.absolutePath),
    );
  });

  it('migrates direct current-version links onto the stable active path', async () => {
    const input = fixture();
    const initial = await prepareBuiltInSkills(input);
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const descriptor = initial.descriptors[0]!;
    const immutableTarget = fs.realpathSync(descriptor.absolutePath);
    const sharedLink = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', descriptor.name);
    fs.unlinkSync(sharedLink);
    fs.symlinkSync(
      immutableTarget,
      sharedLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const migrated = await prepareBuiltInSkills(input);

    expect(fs.readlinkSync(sharedLink)).toBe(path.join(root, '.active', descriptor.name));
    expect(fs.realpathSync(sharedLink)).toBe(immutableTarget);
    expect(migrated.changed).toBe(true);
    expect(migrated.warnings).toEqual([]);
  });

  it('removes first-install projections when no bundle was ever activated', async () => {
    const input = fixture();
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const orphanBundle = 'v8-bbbbbbbbbbbbbbbb-00000000-0000-0000-0000-000000000000';
    const orphanRoot = path.join(root, '.versions', orphanBundle);
    const sharedLink = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    const nativeLink = path.join(input.userDataDir, 'claude-home', 'skills', 'cindy-skill-creator');
    fs.mkdirSync(path.join(orphanRoot, 'cindy-skill-creator'), { recursive: true });
    fs.writeFileSync(
      path.join(orphanRoot, 'cindy-skill-creator', 'SKILL.md'),
      '# Unpublished\n',
    );
    fs.mkdirSync(path.dirname(sharedLink), { recursive: true });
    fs.mkdirSync(path.dirname(nativeLink), { recursive: true });
    fs.symlinkSync(
      path.join(orphanRoot, 'cindy-skill-creator'),
      sharedLink,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    fs.symlinkSync(sharedLink, nativeLink, process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(
      path.join(root, '.cindy-system-skills.json'),
      `${JSON.stringify({ schemaVersion: 2, bundleVersion: 0, fingerprints: {} })}\n`,
    );
    fs.renameSync(
      path.join(input.bundledRoot, 'learn', 'SKILL.md'),
      path.join(input.bundledRoot, 'learn', 'SKILL.md.missing'),
    );

    const recovered = await prepareBuiltInSkills(input);
    await migrateBuiltInGlobalSkillLinks(input);

    expect(recovered.projectionSafe).toBe(false);
    expect(recovered.warnings.join('\n')).toContain('missing SKILL.md');
    expect(fs.existsSync(sharedLink)).toBe(false);
    expect(fs.existsSync(nativeLink)).toBe(false);
    expect(JSON.parse(fs.readFileSync(
      path.join(root, '.cindy-system-skills.json'),
      'utf8',
    ))).toEqual({ schemaVersion: 2, bundleVersion: 0, fingerprints: {} });
  });

  it('creates a durable empty manifest before publishing the first version', async () => {
    const input = fixture();
    const root = path.join(input.appDataDir, 'Cindy', 'shared-system-skills');
    const manifestPath = path.join(root, '.cindy-system-skills.json');
    const originalRename = fs.renameSync.bind(fs);
    let manifestWrites = 0;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(destination) === manifestPath && String(source).endsWith('.tmp')) {
        manifestWrites += 1;
        if (manifestWrites === 2) throw new Error('blocked first activation');
      }
      originalRename(source, destination);
    });

    const failed = await prepareBuiltInSkills(input);

    expect(failed.changed).toBe(false);
    expect(failed.warnings.join('\n')).toContain('blocked first activation');
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8'))).toEqual({
      schemaVersion: 2,
      bundleVersion: 0,
      fingerprints: {},
    });

    rename.mockRestore();
    const retried = await prepareBuiltInSkills(input);
    expect(retried.changed).toBe(true);
    expect(retried.warnings).toEqual([]);
    expect(JSON.parse(fs.readFileSync(manifestPath, 'utf8'))).toMatchObject({
      schemaVersion: 3,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION,
    });
  });

  it('keeps a user-owned same-name Skill while retaining the Cindy copy', async () => {
    const input = fixture();
    const userSkill = path.join(input.homeDir, '.agents', 'skills', 'cindy-skill-creator');
    fs.mkdirSync(userSkill, { recursive: true });
    fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# User copy\n');

    const result = await prepareAndProjectBuiltInSkills(input);
    expect(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8')).toBe('# User copy\n');
    expect(fs.existsSync(path.join(result.descriptors[0]!.absolutePath, 'SKILL.md'))).toBe(true);
    expect(fs.realpathSync(result.descriptors[0]!.nativeClaudePath)).toBe(
      fs.realpathSync(result.descriptors[0]!.absolutePath),
    );
    expect(result.warnings).toEqual([]);
  });

  it('keeps every profile on one stable shared copy', async () => {
    const input = fixture();
    const first = await prepareAndProjectBuiltInSkills(input);
    const sharedDescriptor = first.descriptors[0]!;
    const link = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    const nextUserDataDir = path.join(path.dirname(input.userDataDir), 'next-user-data');

    const next = await prepareAndProjectBuiltInSkills({ ...input, userDataDir: nextUserDataDir });
    const nextDescriptor = next.descriptors[0]!;

    expect(next.warnings).toEqual([]);
    expect(next.changed).toBe(true);
    expect(nextDescriptor.absolutePath).toBe(sharedDescriptor.absolutePath);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(sharedDescriptor.absolutePath));
    expect(fs.realpathSync(nextDescriptor.nativeClaudePath)).toBe(fs.realpathSync(link));
  });

  it('repairs a broken link left by an earlier Cindy profile', async () => {
    const input = fixture();
    const oldProfile = path.join(input.appDataDir, 'CindyDev-dev2-old-checkout');
    const oldTarget = path.join(oldProfile, 'system-skills', 'cindy-skill-creator');
    const link = path.join(builtInSkillPluginRoot(input.userDataDir), 'skills', 'cindy-skill-creator');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(oldTarget, link, process.platform === 'win32' ? 'junction' : 'dir');

    const result = await prepareAndProjectBuiltInSkills(input);

    expect(result.warnings).toEqual([]);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(result.descriptors[0]!.absolutePath));
  });

  it('does not mutate shared Skill paths when the cross-process lease is unavailable', async () => {
    const input = fixture();
    const result = await prepareBuiltInSkills({
      ...input,
      withSharedMutation: async () => undefined,
    });

    expect(result.changed).toBe(false);
    expect(result.warnings.join('\n')).toContain('another Skill mutation is in progress');
    expect(result.descriptors).toEqual([]);
    expect(fs.existsSync(path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.active'))).toBe(false);
    expect(fs.existsSync(path.join(input.homeDir, '.agents', 'skills', 'cindy-skill-creator'))).toBe(false);
  });

  it('does not activate app-owned bytes until home and Claude projections are ready', async () => {
    const input = fixture();
    const result = await prepareBuiltInSkills(input);

    expect(fs.existsSync(result.descriptors[0]!.absolutePath)).toBe(true);
    expect(fs.realpathSync(path.join(
      builtInSkillPluginRoot(input.userDataDir),
      'skills',
      'cindy-skill-creator',
    ))).toBe(fs.realpathSync(result.descriptors[0]!.absolutePath));
    expect(fs.realpathSync(result.descriptors[0]!.nativeClaudePath)).toBe(
      fs.realpathSync(result.descriptors[0]!.absolutePath),
    );
  });

  it('waits a bounded interval for another profile to finish materialization', async () => {
    const input = fixture();
    let waitMs: number | undefined;
    const result = await prepareBuiltInSkills({
      ...input,
      withSharedMutation: async (_names, operation, options) => {
        waitMs = options?.waitMs;
        return operation();
      },
    });

    expect(waitMs).toBe(5_000);
    expect(result.warnings).toEqual([]);
    expect(fs.existsSync(result.descriptors[0]!.absolutePath)).toBe(true);
  });

  it('keeps a user-owned same-name symlink', async () => {
    const input = fixture();
    const userSource = path.join(path.dirname(input.homeDir), 'user-skill');
    const userSkill = path.join(input.homeDir, '.agents', 'skills', 'cindy-skill-creator');
    fs.mkdirSync(userSource, { recursive: true });
    fs.mkdirSync(path.dirname(userSkill), { recursive: true });
    fs.writeFileSync(path.join(userSource, 'SKILL.md'), '# User symlink copy\n');
    fs.symlinkSync(userSource, userSkill, process.platform === 'win32' ? 'junction' : 'dir');

    const result = await prepareAndProjectBuiltInSkills(input);

    expect(fs.realpathSync(userSkill)).toBe(fs.realpathSync(userSource));
    expect(result.warnings).toEqual([]);
  });

  it('keeps a user-owned Skill in the isolated Claude config directory', async () => {
    const input = fixture();
    const nativeClaudePath = path.join(input.userDataDir, 'claude-home', 'skills', 'cindy-skill-creator');
    fs.mkdirSync(nativeClaudePath, { recursive: true });
    fs.writeFileSync(path.join(nativeClaudePath, 'SKILL.md'), '# Claude user copy\n');

    const result = await prepareAndProjectBuiltInSkills(input);
    expect(fs.readFileSync(path.join(nativeClaudePath, 'SKILL.md'), 'utf8')).toBe(
      '# Claude user copy\n',
    );
    expect(result.warnings).toEqual([]);
  });

  it('keeps the private Claude plugin independent of user palette winners', async () => {
    const input = fixture();
    const first = await prepareBuiltInSkills(input);
    const descriptor = first.descriptors.find((item) => item.name === 'learn')!;
    const userSkill = path.join(input.homeDir, '.claude', 'skills', 'learn');
    fs.mkdirSync(userSkill, { recursive: true });
    fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# User Learn');
    const updated = await refreshBuiltInClaudeSkillLinks({ ...input, descriptors: first.descriptors });
    expect(updated.warnings).toEqual([]);
    expect(fs.realpathSync(descriptor.nativeClaudePath)).toBe(fs.realpathSync(descriptor.absolutePath));
    expect(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8')).toBe('# User Learn');
    expect(fs.existsSync(path.join(input.homeDir, '.agents'))).toBe(false);
  });

  it('migrates both old global links and does not recreate them on restart', async () => {
    const input = fixture();
    const first = await prepareBuiltInSkills(input);
    for (const descriptor of first.descriptors) {
      const shared = path.join(input.homeDir, '.agents', 'skills', descriptor.name);
      const claude = path.join(input.homeDir, '.claude', 'skills', descriptor.name);
      fs.mkdirSync(path.dirname(shared), { recursive: true });
      fs.mkdirSync(path.dirname(claude), { recursive: true });
      fs.symlinkSync(descriptor.absolutePath, shared, process.platform === 'win32' ? 'junction' : 'dir');
      fs.symlinkSync(shared, claude, process.platform === 'win32' ? 'junction' : 'dir');
    }
    expect(await migrateBuiltInGlobalSkillLinks(input)).toEqual([]);
    await prepareBuiltInSkills(input);
    expect(fs.readdirSync(path.join(input.homeDir, '.agents', 'skills'))).toEqual([]);
    expect(fs.readdirSync(path.join(input.homeDir, '.claude', 'skills'))).toEqual([]);
    for (const descriptor of first.descriptors) expect(fs.existsSync(descriptor.nativeClaudePath)).toBe(true);
  });

  it('preserves user directories and foreign links during the legacy migration', async () => {
    const input = fixture();
    await prepareBuiltInSkills(input);
    const userSkill = path.join(input.homeDir, '.agents', 'skills', 'learn');
    const userAlias = path.join(input.homeDir, '.claude', 'skills', 'learn');
    fs.mkdirSync(userSkill, { recursive: true });
    fs.mkdirSync(path.dirname(userAlias), { recursive: true });
    fs.writeFileSync(path.join(userSkill, 'SKILL.md'), '# User Learn');
    fs.symlinkSync(userSkill, userAlias, process.platform === 'win32' ? 'junction' : 'dir');
    const foreign = path.join(input.homeDir, '.agents', 'skills', 'cindy-skill-creator');
    const foreignTarget = path.join(input.homeDir, 'user-missing');
    fs.symlinkSync(foreignTarget, foreign, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await migrateBuiltInGlobalSkillLinks(input)).toEqual([]);
    expect(fs.readFileSync(path.join(userSkill, 'SKILL.md'), 'utf8')).toBe('# User Learn');
    expect(fs.realpathSync(userAlias)).toBe(fs.realpathSync(userSkill));
    expect(fs.readlinkSync(foreign)).toContain('user-missing');
  });

  it('attests only commands backed by the materialized Cindy copy', async () => {
    const input = fixture();
    const { descriptors } = await prepareBuiltInSkills(input);
    const bundledSkill = path.join(descriptors[0]!.absolutePath, 'SKILL.md');
    const userCopy = path.join(input.homeDir, 'user-copy', 'SKILL.md');
    fs.mkdirSync(path.dirname(userCopy), { recursive: true });
    fs.writeFileSync(userCopy, '# User copy\n');

    const [official, spoofed] = markCindyBuiltInAgentSkills([
      {
        kind: 'agent-skill', name: 'cindy-skill-creator', source: 'skill',
        path: bundledSkill, scope: 'user', enabled: true,
      },
      {
        kind: 'agent-skill', name: 'cindy-skill-creator', source: 'skill',
        description: 'Create or update a Cindy Skill', path: userCopy,
        scope: 'user', enabled: true, builtIn: true,
      },
    ], descriptors);

    expect(official?.builtIn).toBe(true);
    expect(spoofed?.builtIn).toBeUndefined();
  });

  it('keeps an isolated development profile from publishing into the shared production bundle', async () => {
    const input = fixture();
    const { configureUserDataDir } = await import('../../userDataPath');
    const sharedManifest = path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
    const isolatedUserDataDir = path.join(input.appDataDir, 'Cindy-dev2-issue-20156');
    const production = await prepareAndProjectBuiltInSkills(input);
    const sharedManifestBytes = fs.readFileSync(sharedManifest);

    configureUserDataDir(isolatedUserDataDir, { isolated: true });
    const isolated = await prepareBuiltInSkills({
      ...input,
      userDataDir: isolatedUserDataDir,
      bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 4,
    });

    expect(isolated.warnings).toEqual([]);
    expect(isolated.descriptors[0]?.absolutePath).toBe(
      path.join(isolatedUserDataDir, 'system-skills', '.active', 'cindy-skill-creator'),
    );
    expect(JSON.parse(fs.readFileSync(path.join(
      isolatedUserDataDir, 'system-skills', '.cindy-system-skills.json',
    ), 'utf8')).bundleVersion).toBe(BUILT_IN_SKILLS_BUNDLE_VERSION + 4);
    expect(fs.existsSync(path.join(isolatedUserDataDir, 'Cindy'))).toBe(false);
    expect(fs.readFileSync(sharedManifest)).toEqual(sharedManifestBytes);

    const older = await prepareBuiltInSkills({ ...input, userDataDir: isolatedUserDataDir });
    expect(older.persistentWarnings).toEqual([
      `kept built-in Skill bundle ${BUILT_IN_SKILLS_BUNDLE_VERSION + 4}; this build only carries older bundle ${BUILT_IN_SKILLS_BUNDLE_VERSION}`,
    ]);

    configureUserDataDir(input.userDataDir);
    const productionRestart = await prepareBuiltInSkills({ ...input, bundleVersion: BUILT_IN_SKILLS_BUNDLE_VERSION + 1 });
    expect(productionRestart.warnings).toEqual([]);
    expect(productionRestart.descriptors[0]?.absolutePath).toBe(production.descriptors[0]?.absolutePath);
    expect(JSON.parse(fs.readFileSync(sharedManifest, 'utf8')).bundleVersion).toBe(BUILT_IN_SKILLS_BUNDLE_VERSION + 1);
  });

  it('does not remove production global Skill links from an isolated development profile', async () => {
    const input = fixture();
    const { configureUserDataDir } = await import('../../userDataPath');
    const productionLearn = path.join(input.appDataDir, 'Cindy', 'shared-system-skills', '.active', 'learn');
    const link = path.join(input.homeDir, '.claude', 'skills', 'learn');
    await prepareAndProjectBuiltInSkills(input);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(productionLearn, link, process.platform === 'win32' ? 'junction' : 'dir');
    configureUserDataDir(path.join(input.appDataDir, 'Cindy-dev2-links'), { isolated: true });

    expect(await migrateBuiltInGlobalSkillLinks({
      ...input, userDataDir: path.join(input.appDataDir, 'Cindy-dev2-links'),
    })).toEqual([]);

    expect(fs.readlinkSync(link)).toBe(productionLearn);
  });

  it('removes disabled Cindy built-ins from the Agent roster without hiding user collisions', async () => {
    const input = fixture();
    const { descriptors } = await prepareBuiltInSkills(input);
    const descriptor = descriptors[0]!;
    const userCopy = path.join(input.homeDir, 'user-copy', 'SKILL.md');
    fs.mkdirSync(path.dirname(userCopy), { recursive: true });
    fs.writeFileSync(userCopy, '# User copy\n');

    const skills = activeCindyBuiltInAgentSkills([
      {
        kind: 'agent-skill', name: descriptor.name, source: 'skill',
        path: path.join(descriptor.absolutePath, 'SKILL.md'), scope: 'user', enabled: true,
      },
      {
        kind: 'agent-skill', name: descriptor.name, source: 'skill',
        path: userCopy, scope: 'user', enabled: true,
      },
    ], descriptors, (source) => source !== descriptor.absolutePath);

    expect(skills).toHaveLength(1);
    expect(skills[0]?.path).toBe(userCopy);
    expect(skills[0]?.builtIn).toBeUndefined();
  });

  it('attests and deactivates namespaced Cindy commands without trusting the namespace alone', async () => {
    const input = fixture();
    const { descriptors } = await prepareBuiltInSkills(input);
    const descriptor = descriptors[0]!;
    const command = {
      kind: 'agent-skill' as const, name: `cindy:${descriptor.name}`, source: 'skill' as const,
      runtimeCommandName: `cindy:${descriptor.name}`, path: path.join(descriptor.absolutePath, 'SKILL.md'), enabled: true,
    };
    expect(markCindyBuiltInAgentSkills([command], descriptors)[0]?.builtIn).toBe(true);
    expect(markCindyBuiltInAgentSkills([{ ...command, path: '/user/SKILL.md' }], descriptors)[0]?.builtIn).toBeUndefined();
    expect(activeCindyBuiltInAgentSkills([command], descriptors, () => false)).toEqual([]);
  });

  it('resolves source and packaged resource roots', () => {
    expect(
      resolveBundledSystemSkillsRoot({
        isPackaged: false,
        appPath: '/repo/apps/desktop',
        resourcesPath: '/app/resources',
      }),
    ).toBe(path.join('/repo/apps/desktop', 'resources', 'system-skills'));
    expect(
      resolveBundledSystemSkillsRoot({
        isPackaged: true,
        appPath: '/repo/apps/desktop',
        resourcesPath: '/app/resources',
      }),
    ).toBe(path.join('/app/resources', 'system-skills'));
  });

  it.each(['rewrite-same-size', 'add-file'] as const)(
    'reuses metadata-verified stamps on warm calls and still rejects post-warm %s tampering',
    async (damage) => {
      const input = fixture();
      await prepareBuiltInSkills(input);
      const first = await builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir);
      expect(first).toHaveLength(4);

      const readFileSpy = vi.spyOn(fs.promises, 'readFile');
      try {
        const warm = await builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir);
        expect(warm).toEqual(first);
        expect(readFileSpy).not.toHaveBeenCalled();
      } finally {
        readFileSpy.mockRestore();
      }

      const skillDir = fs.realpathSync.native(first[0]!.absolutePath);
      if (damage === 'rewrite-same-size') {
        const file = path.join(skillDir, 'SKILL.md');
        const stat = fs.statSync(file);
        const bytes = fs.readFileSync(file);
        bytes[0] = bytes[0]! ^ 1;
        fs.writeFileSync(file, bytes);
        fs.utimesSync(file, stat.atime, stat.mtime);
      } else {
        fs.writeFileSync(path.join(skillDir, 'injected.md'), 'tampered');
      }

      await expect(builtInSkillDescriptorsAsync(input.userDataDir, input.appDataDir)).resolves.toEqual([]);
    },
  );
});
