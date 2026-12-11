import { isPureHostRoutedHarnessDecl, type GhostHarnessDecl } from '@cindy/plugin-protocol';
import { isPureHostRoutedPluginEngine } from '../../../shared/pluginEngines.js';
import type { PluginHarness } from '../pluginHarnesses.js';

const MAX_BODY_LENGTH = 256;

const json = (status: number, value: unknown) => ({ status, body: JSON.stringify(value) });

export async function handleGhostEngineSettingsRequest(args: {
  method: string;
  readBodyText: () => Promise<string>;
  isCurrent: () => boolean;
  declared: () => readonly GhostHarnessDecl[] | undefined | null;
  registeredEngine: (harnessId: string) => (Pick<PluginHarness, 'accounts' | 'hostModelRouting' | 'hostModelRoutingDeclared' | 'standaloneProvider'> & {
    models?: readonly unknown[];
  }) | undefined;
  consumeUserGesture: () => boolean;
  open: (harnessId: string) => boolean;
}): Promise<{ status: number; body?: string }> {
  if (!args.isCurrent()) return { status: 403 };
  const declared = args.declared();
  if (declared === null) return { status: 404 };
  if (args.method !== 'POST') return { status: 405 };
  if (!declared?.length) return json(403, { error: 'Declare "harnesses" in ghost.json before opening engine settings' });
  let raw: unknown;
  try {
    const text = await args.readBodyText();
    if (text.length > MAX_BODY_LENGTH) return json(400, { error: 'Body is too long' });
    raw = JSON.parse(text);
  } catch {
    return json(400, { error: 'Body must be JSON' });
  }
  if (!args.isCurrent()) return { status: 403 };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => key !== 'id')) {
    return json(400, { error: 'Body must be {"id":"<engine id>"}' });
  }
  const id = (raw as { id?: unknown }).id;
  if (typeof id !== 'string') return json(400, { error: 'Body must be {"id":"<engine id>"}' });
  const declaredHarness = declared.find((harness) => harness.id === id);
  if (!declaredHarness) return json(403, { error: 'Engine is not declared in ghost.json' });
  const engine = args.registeredEngine(id);
  if (engine ? isPureHostRoutedPluginEngine({ ...engine, models: engine.models ?? [] }) : isPureHostRoutedHarnessDecl(declaredHarness)) {
    return json(403, { error: 'Host-routed harnesses are managed in plugin settings' });
  }
  if (!args.consumeUserGesture()) return json(403, { error: 'Call this from a click or key press in the page' });
  if (!args.open(id)) return json(503, { error: 'No window can show the settings right now' });
  return json(200, { ok: true });
}
