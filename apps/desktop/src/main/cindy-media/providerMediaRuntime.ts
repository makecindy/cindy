import type { AgentKind, MediaCapability, ProviderVideoApi } from '@cindy/model-providers';
import type { ImageParameters, ImageProtocol } from './imageParameters.js';
import { supportsMediaCapability } from './mediaCapabilities.js';
import type { SharedImageStart } from './sharedImageClient.js';

export interface ProviderMediaRuntimeModel {
  id: string;
  name: string;
  providerId: string;
  mode: 'image_generation' | 'video_generation' | 'audio_speech';
  modalities: { input: string[]; output: string[] };
  officialDocs?: string;
  imageProtocol?: ImageProtocol;
  videoProtocol?: ProviderVideoApi;
  guideProtocol?: string;
  guideDriven?: boolean;
  sourceAgent?: AgentKind;
  sourceAgents?: AgentKind[];
}

export interface ProviderVideoConnection {
  baseUrl: string;
  headers: Record<string, string>;
  revision: string;
  matchesRevision?(persistedRevision: string): boolean;
  imageProtocol?: 'gemini';
  requestModelId?: string;
  onAuthRejected?(failure: { status: number; body: string }): Promise<unknown>;
  assertCurrent(): void;
}

export interface ProviderMediaRuntimeRequest extends ImageParameters {
  providerId: string;
  modelId: string;
  capability: MediaCapability;
  prompt: string;
  imagePaths: string[];
  signal?: AbortSignal;
}

export type ProviderMediaRuntimeResult = {
  buffer: Buffer;
  mimeType: string;
} | { url: string };

interface ProviderMediaRuntime {
  generateSharedSubscriptionImage?(request: SharedImageStart, assertAllowed: () => void, signal: AbortSignal): Promise<{ buffer: Buffer; mimeType: string }>;
  guideTarget?(target: { providerId: string; agent: AgentKind; modelId: string }): { providerId: string; agent: AgentKind; modelId: string };
  guideScope?(target: { providerId: string; agent: AgentKind; modelId: string }): string | null;
  guideProtocol?(target: { providerId: string; agent: AgentKind; modelId: string }): string | undefined;
  guideOfficialOnly?(target: { providerId: string; agent: AgentKind; modelId: string }): boolean;
  pausedModel?(providerId: string | undefined, modelId: string): boolean;
  resolveHttpConnection?(providerId: string, modelId: string, capability: MediaCapability, agent: AgentKind): ProviderVideoConnection | null | Promise<ProviderVideoConnection | null>;
  listModels(capabilities?: readonly MediaCapability[]): ProviderMediaRuntimeModel[];
  listVideoModels?(capabilities?: readonly MediaCapability[]): ProviderMediaRuntimeModel[];
  listGuideModels?(capabilities?: readonly MediaCapability[]): ProviderMediaRuntimeModel[];
  listExecutableModels?(): ProviderMediaRuntimeModel[];
  listExecutableVideoModels?(): ProviderMediaRuntimeModel[];
  listExecutableGuideModels?(): ProviderMediaRuntimeModel[];
  resolveVideoConnection?(providerId: string, modelId: string, agent?: AgentKind): ProviderVideoConnection | null | Promise<ProviderVideoConnection | null>;
  invoke(request: ProviderMediaRuntimeRequest): Promise<ProviderMediaRuntimeResult>;
}

let runtime: ProviderMediaRuntime | null = null;

export function providerMediaGuideTarget(target: { providerId: string; agent: AgentKind; modelId: string }) {
  return runtime?.guideTarget?.(target) ?? target;
}

export function providerMediaGuideScope(target: { providerId: string; agent: AgentKind; modelId: string }): string | null {
  return runtime?.guideScope?.(target) ?? null;
}

export function providerMediaGuideProtocol(target: { providerId: string; agent: AgentKind; modelId: string }): string | undefined {
  return runtime?.guideProtocol?.(target);
}

export function providerMediaGuideOfficialOnly(target: { providerId: string; agent: AgentKind; modelId: string }): boolean {
  return runtime?.guideOfficialOnly?.(target) === true;
}

export function isProviderMediaModelPaused(providerId: string | undefined, modelId: string): boolean {
  return runtime?.pausedModel?.(providerId, modelId) === true;
}

export function isMediaUrlWithinBase(url: string, baseUrl: string): boolean {
  try {
    const base = new URL(baseUrl);
    const resolved = new URL(url);
    const prefix = base.pathname.replace(/\/+$/, '');
    return resolved.origin === base.origin &&
      (resolved.pathname === prefix || resolved.pathname.startsWith(`${prefix}/`)) &&
      (!prefix || !decodeURIComponent(resolved.pathname).split(/[\\/]/).some(segment => segment === '.' || segment === '..'));
  } catch {
    return false;
  }
}

export function resolveProviderHttpConnection(providerId: string, modelId: string, capability: MediaCapability, agent: AgentKind) {
  return runtime?.resolveHttpConnection?.(providerId, modelId, capability, agent) ?? null;
}

export function configureProviderMediaRuntime(next: ProviderMediaRuntime): void {
  runtime = next;
}

export async function generateSharedSubscriptionImage(request: SharedImageStart, assertAllowed: () => void, signal: AbortSignal) {
  if (!runtime?.generateSharedSubscriptionImage) throw new Error('SHARED_IMAGE_UNAVAILABLE');
  return runtime.generateSharedSubscriptionImage(request, assertAllowed, signal);
}

export function listProviderMediaModels(capabilities: readonly MediaCapability[] = []): ProviderMediaRuntimeModel[] {
  return [
    ...(runtime?.listModels(capabilities) ?? []),
    ...(runtime?.listVideoModels?.(capabilities).filter(model => model.videoProtocol || model.guideDriven) ?? []),
    ...(runtime?.listGuideModels?.(capabilities).filter(model => model.guideDriven) ?? []),
  ];
}

export function resolveProviderVideoConnection(providerId: string, modelId: string, agent?: AgentKind): ProviderVideoConnection | null | Promise<ProviderVideoConnection | null> {
  return runtime?.resolveVideoConnection?.(providerId, modelId, agent) ?? null;
}

export function listReadyProviderMediaModels(): ProviderMediaRuntimeModel[] {
  return [
    ...(runtime?.listExecutableModels?.() ?? listProviderMediaModels()),
    ...(runtime?.listExecutableVideoModels?.() ?? runtime?.listVideoModels?.() ?? []),
    ...(runtime?.listExecutableGuideModels?.() ?? runtime?.listGuideModels?.() ?? []),
  ];
}

export function resolveProviderMediaModel(
  providerId: string,
  modelId: string,
  capability: MediaCapability,
): ProviderMediaRuntimeModel | null {
  return (
    listProviderMediaModels([capability]).find(
      (model) =>
        model.providerId === providerId &&
        model.id === modelId &&
        supportsMediaCapability(model.modalities, capability),
    ) ?? null
  );
}

export async function invokeProviderMedia(
  request: ProviderMediaRuntimeRequest,
): Promise<ProviderMediaRuntimeResult> {
  const active = resolveProviderMediaModel(
    request.providerId,
    request.modelId,
    request.capability,
  );
  if (!active || !runtime) throw new Error('第三方媒体模型或执行来源当前不可用');
  return runtime.invoke(request);
}
