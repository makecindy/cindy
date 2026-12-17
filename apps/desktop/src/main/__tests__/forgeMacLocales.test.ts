import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { stageMacPermissionLocales } from '../../../forge-mac-locales';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('stages eleven native locales for the app and helpers without losing existing strings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mac-locales-'));
  fixtures.push(root);
  const resources = path.join(root, 'Cindy.app', 'Contents', 'Resources');
  const helper = path.join(root, 'Cindy.app', 'Contents', 'Frameworks', 'Cindy Helper (Renderer).app', 'Contents', 'Resources');
  const strings = path.join(resources, 'fr.lproj', 'InfoPlist.strings');
  const compiledStrings = path.join(helper, 'en.lproj', 'InfoPlist.strings');
  const regional = path.join(resources, 'es_419.lproj');
  fs.mkdirSync(path.dirname(strings), { recursive: true });
  fs.mkdirSync(path.dirname(compiledStrings), { recursive: true });
  fs.mkdirSync(regional, { recursive: true });
  fs.writeFileSync(compiledStrings, Buffer.from('bplist00\0compiled-native-resource'));
  vi.mocked(execFileSync).mockReturnValue(JSON.stringify({ CFBundleDisplayName: 'Cindy Helper' }));
  fs.writeFileSync(strings, '\ufeff"CFBundleDisplayName" = "Cindy";\n', 'utf16le');
  stageMacPermissionLocales(resources);
  const first = fs.readFileSync(strings);
  const firstCompiled = fs.readFileSync(compiledStrings);
  stageMacPermissionLocales(resources);
  expect(fs.readFileSync(strings)).toEqual(first);
  expect(fs.readFileSync(compiledStrings)).toEqual(firstCompiled);
  const text = first.toString('utf16le');
  expect(text).toContain('"CFBundleDisplayName" = "Cindy";');
  expect(text).toContain('"NSMicrophoneUsageDescription" = "Cindy utilise le microphone pour la saisie vocale et les enregistrements d’écran.";');
  expect(text).toContain('"NSSpeechRecognitionUsageDescription" = "Cindy utilise la reconnaissance vocale sur l’appareil pour l’aperçu instantané de la saisie vocale et le secours hors ligne.";');
  expect(text).toContain('"NSAudioCaptureUsageDescription" = "Cindy capture le son de l’ordinateur pour les enregistrements d’écran et le bureau à distance connecté.";');
  expect(text).toContain('"NSContactsUsageDescription"');
  expect(fs.readFileSync(compiledStrings, 'utf8')).toContain('"CFBundleDisplayName" = "Cindy Helper";');
  expect(fs.readFileSync(path.join(regional, 'InfoPlist.strings'), 'utf8')).toContain('"NSMicrophoneUsageDescription" = "Cindy usa el micrófono para la entrada de voz y las grabaciones de pantalla.";');
  for (const dir of [resources, helper]) {
    expect(fs.readdirSync(dir).filter(name => name.endsWith('.lproj') && name !== 'es_419.lproj').sort()).toEqual([
      'de.lproj', 'en.lproj', 'es.lproj', 'fr.lproj', 'id.lproj', 'it.lproj', 'ja.lproj', 'ko.lproj', 'pt-BR.lproj', 'pt-PT.lproj', 'zh-Hans.lproj', 'zh-Hant.lproj',
    ]);
    expect(fs.readFileSync(path.join(dir, 'pt-BR.lproj', 'InfoPlist.strings'), 'utf8')).toContain('se conectar diretamente, com criptografia');
  }
});
