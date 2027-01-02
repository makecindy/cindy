import { createHash, createHmac } from 'node:crypto';
import type { MediaResultExtractor, PreparedMediaInvocationGuide } from '../../shared/mediaInvocation.js';
import type { CustomMediaConnection } from '../cindy-brain/customMediaConnection.js';
import type { ProviderVideoApi } from '@cindy/model-providers';

export function videoConnectionRevision(providerId: string, modelId: string, binding: CustomMediaConnection): string {
  if (binding.mediaProtocol) {
    return 'preset-media:1:' + createHash('sha256')
      .update(JSON.stringify([providerId, modelId, binding.agent, binding.baseUrl, binding.mediaProtocol])).digest('hex');
  }
  const { authorization, ...headers } = binding.headers;
  return `1:${createHmac('sha256', authorization ?? 'loopback-no-auth')
    .update(JSON.stringify([providerId, modelId, binding.agent, binding.baseUrl,
      Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)),
      ...(binding.videoApi && binding.videoApi !== 'xai-videos' ? [binding.videoApi] : [])]))
    .digest('hex')}`;
}

export function isXaiVideo15(modelId: string): boolean {
  return modelId.slice(modelId.lastIndexOf('/') + 1) === 'grok-imagine-video-1.5';
}

export function validateCustomVideoBody(body: Record<string, unknown>, image: boolean, protocol: ProviderVideoApi = 'xai-videos', modelId = ''): void {
  if (protocol === 'minimax-videos') return validateMinimaxVideoBody(body, image);
  if (protocol === 'openai-videos') return validateOpenaiVideoBody(body, image);
  if (isXaiVideo15(modelId)) return validateXaiVideo15Body(body, image);
  const allowed = new Set(['prompt', 'duration', 'resolution', 'aspect_ratio', ...(image ? ['image'] : [])]);
  if (Object.keys(body).some(key => !allowed.has(key))) throw new Error('视频请求包含当前协议不支持的字段');
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new Error('视频请求必须提供 prompt');
  if (body.duration !== undefined && (!Number.isInteger(body.duration) || Number(body.duration) < 1 || Number(body.duration) > 15)) throw new Error('视频时长必须为 1–15 秒的整数');
  if (body.resolution !== undefined && (typeof body.resolution !== 'string' || !['480p', '720p', '1080p'].includes(body.resolution))) throw new Error('视频分辨率不受支持');
  if (body.aspect_ratio !== undefined && (typeof body.aspect_ratio !== 'string' || !['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3'].includes(body.aspect_ratio))) throw new Error('视频画幅不受支持');
  if (image) {
    const ref = body.image as Record<string, unknown> | undefined;
    if (!ref || Array.isArray(ref) || Object.keys(ref).length !== 1 || typeof ref.url !== 'string' || !ref.url) throw new Error('图生视频必须提供一张图片: image: {url}');
    if (!/^(cindy-media:\/\/blobs\/|xdt-image:\/\/|data:image\/(png|jpeg|webp);base64,|https:\/\/)/.test(ref.url)) throw new Error('图生视频需要有效的图片引用');
  }
}

function validateXaiVideo15Body(body: Record<string, unknown>, image: boolean): void {
  const fields = ['prompt', 'duration', 'resolution', 'aspect_ratio', ...(image ? ['image', 'last_frame', 'keyframes', 'reference_images'] : [])];
  if (Object.keys(body).some(key => !fields.includes(key))) throw new Error('视频请求包含当前协议不支持的字段');
  const reference = body.last_frame !== undefined || body.keyframes !== undefined || body.reference_images !== undefined;
  if (body.resolution !== undefined && (typeof body.resolution !== 'string' || !['480p', '720p', ...(reference ? [] : ['1080p'])].includes(body.resolution)))
    throw new Error('首尾帧、关键帧和参考图视频最高支持 720p');
  const hasInput = body.image !== undefined || reference;
  if ((!hasInput || body.prompt !== undefined) && (typeof body.prompt !== 'string' || !body.prompt.trim()))
    throw new Error('文生视频必须提供 prompt');
  if (image && !hasInput) throw new Error('图生视频必须提供首帧、尾帧、关键帧或参考图');
  if (body.duration !== undefined && (!Number.isInteger(body.duration) || Number(body.duration) < 1 || Number(body.duration) > 15))
    throw new Error('视频时长必须为 1–15 秒的整数');
  if (body.aspect_ratio !== undefined && (typeof body.aspect_ratio !== 'string' || !['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', '5:2'].includes(body.aspect_ratio)))
    throw new Error('视频画幅不受支持');
  const frame = (value: unknown) => {
    if (!plainObject(value) || Object.keys(value).length !== 1 || typeof value.url !== 'string' ||
        !/^(cindy-media:\/\/blobs\/|xdt-image:\/\/|data:image\/(png|jpeg|webp);base64,|https:\/\/)/.test(value.url))
      throw new Error('图片必须是有效的 image: {url} 引用');
  };
  if (body.image !== undefined) frame(body.image);
  if (body.last_frame !== undefined) frame(body.last_frame);
  if (body.reference_images !== undefined) {
    if (!Array.isArray(body.reference_images) || body.reference_images.length < 1 || body.reference_images.length > 14)
      throw new Error('参考图数量必须为 1–14 张');
    body.reference_images.forEach(frame);
  }
  if (body.keyframes !== undefined) {
    if (!Array.isArray(body.keyframes) || body.keyframes.length < 1 || body.keyframes.length > 4)
      throw new Error('关键帧数量必须为 1–4 张');
    const slots = new Set<number>();
    for (const keyframe of body.keyframes) {
      if (!plainObject(keyframe) || Object.keys(keyframe).some(key => !['image', 'timestamp_s'].includes(key)) ||
          typeof keyframe.timestamp_s !== 'number' || !Number.isFinite(keyframe.timestamp_s) ||
          keyframe.timestamp_s <= 0 || keyframe.timestamp_s >= Number(body.duration ?? 8))
        throw new Error('关键帧时间必须位于视频内部');
      frame(keyframe.image);
      const slot = Math.round(keyframe.timestamp_s * 3);
      if (slots.has(slot)) throw new Error('关键帧不能落在同一个 1/3 秒时间格');
      slots.add(slot);
    }
  }
}

export function videoRelayResultHosts(baseUrl: string): string[] {
  const host = new URL(baseUrl).hostname.toLowerCase();
  return /^(?=.*[a-z])[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && !host.endsWith('.local') ? [host] : [];
}

const TOKEN_PLAN_ORIGIN = 'https://token-plan.cn-beijing.maas.aliyuncs.com';
const HAPPY_WAN_ROUTE = {
  baseUrl: TOKEN_PLAN_ORIGIN + '/api/v1',
  submitPath: '/services/aigc/video-generation/video-synthesis',
  pollPath: '/tasks/{taskId}',
  resultOrigin({ kind, path }: MediaResultExtractor) {
    if (kind === 'video' && path.length === 2 && path[0] === 'output' && path[1] === 'video_url')
      return 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com';
  },
} as const;

export function happyWanTokenPlanRoute(guide: PreparedMediaInvocationGuide, baseUrl: string) {
  if (guide.binding.executor !== 'provider-http' || guide.binding.guideSource !== 'official' ||
      guide.modelId !== 'happywan' || !guide.capability.startsWith('video.') ||
      guide.request.method !== 'POST' || guide.response.mode !== 'async') return;
  const { poll } = guide.response;
  if (poll.method !== 'GET' || poll.contentPath) return;
  const base = baseUrl.replace(/\/+$/, '');
  if (!['', '/compatible-mode/v1', '/apps/anthropic', '/api/v1'].some(path => base === TOKEN_PLAN_ORIGIN + path)) return;
  const prefixes = ['/dashscope/api/v1', '/api/v1'];
  if (base === HAPPY_WAN_ROUTE.baseUrl) prefixes.push('');
  if (prefixes.some(prefix => guide.request.path === prefix + HAPPY_WAN_ROUTE.submitPath &&
      poll.path === prefix + HAPPY_WAN_ROUTE.pollPath)) return HAPPY_WAN_ROUTE;
}

const MINIMAX_RESOLUTIONS = ['480P', '768P', '2K'];
const MINIMAX_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
const MINIMAX_FRAME_ROLES = ['first_frame', 'last_frame'];
const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function validateMinimaxVideoBody(body: Record<string, unknown>, image: boolean): void {
  if (Object.keys(body).some(key => !['content', 'resolution', 'duration', 'ratio'].includes(key))) throw new Error('视频请求包含当前协议不支持的字段');
  if (typeof body.resolution !== 'string' || !MINIMAX_RESOLUTIONS.includes(body.resolution)) throw new Error('视频分辨率必须为 480P、768P 或 2K');
  if (!Number.isInteger(body.duration) || Number(body.duration) < 4 || Number(body.duration) > 15) throw new Error('视频时长必须为 4–15 秒的整数');
  if (body.ratio === undefined ? !image : typeof body.ratio !== 'string' || !(image ? ['adaptive', ...MINIMAX_RATIOS] : MINIMAX_RATIOS).includes(body.ratio)) throw new Error('视频画幅不受支持');
  validateMinimaxContent(body.content, image);
}

function validateMinimaxContent(content: unknown, image: boolean): void {
  if (!Array.isArray(content) || !content.every(plainObject)) throw new Error('视频请求必须提供 content 数组');
  const texts = content.filter(item => item.type === 'text');
  if (texts.length !== 1 || Object.keys(texts[0]!).some(key => key !== 'type' && key !== 'text') ||
      typeof texts[0]!.text !== 'string' || !texts[0]!.text.trim() || texts[0]!.text.length > 7000) {
    throw new Error('content 必须且只能包含一条非空 text（最多 7000 字符）');
  }
  const frames = content.filter(item => item.type !== 'text');
  if (!image) {
    if (frames.length) throw new Error('文生视频的 content 只能包含 text');
    return;
  }
  if (frames.length < 1 || frames.length > 2) throw new Error('图生视频需要 1–2 张首帧或尾帧图片');
  const roles = frames.map(item => {
    if (item.type !== 'image_url' || Object.keys(item).some(key => !['type', 'image_url', 'role'].includes(key))) throw new Error('图生视频只支持首帧、尾帧图片，不支持参考素材');
    const role = item.role ?? 'first_frame';
    if (typeof role !== 'string' || !MINIMAX_FRAME_ROLES.includes(role)) throw new Error('图片 role 只能是 first_frame 或 last_frame');
    const ref = item.image_url;
    if (!plainObject(ref) || Object.keys(ref).length !== 1 || typeof ref.url !== 'string' || !ref.url) throw new Error('图片必须写成 image_url: {url}');
    if (!/^(cindy-media:\/\/blobs\/|xdt-image:\/\/|data:image\/(png|jpeg|webp);base64,|https:\/\/)/.test(ref.url)) throw new Error('图生视频需要有效的图片引用');
    return role;
  });
  if (new Set(roles).size !== roles.length) throw new Error('首帧和尾帧各最多一张');
}

function validateOpenaiVideoBody(body: Record<string, unknown>, image: boolean): void {
  const fields = ['prompt', 'seconds', 'size', 'content', 'input_reference', 'duration', 'ratio', 'resolution', 'watermark'];
  if (Object.keys(body).some(key => !fields.includes(key))) throw new Error('视频请求包含当前协议不支持的字段');
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new Error('视频请求必须提供 prompt');
  if (body.seconds !== undefined && (typeof body.seconds !== 'string' || !/^[1-9][0-9]{0,2}$/.test(body.seconds))) throw new Error('seconds 必须是表示整数秒的字符串');
  if (body.size !== undefined && (typeof body.size !== 'string' || !/^[0-9A-Za-z:x]{1,32}$/.test(body.size))) throw new Error('size 格式不受支持');
  if (body.duration !== undefined && (!Number.isInteger(body.duration) || Number(body.duration) < 1 || Number(body.duration) > 60)) throw new Error('duration 必须为 1–60 秒的整数');
  if (body.ratio !== undefined && (typeof body.ratio !== 'string' || !/^(adaptive|[1-9][0-9]?:[1-9][0-9]?)$/.test(body.ratio) || (!image && body.ratio === 'adaptive'))) throw new Error('视频画幅不受支持');
  if (body.resolution !== undefined && (typeof body.resolution !== 'string' || !/^[0-9]{3,4}[pP]$|^[1-9][kK]$/.test(body.resolution))) throw new Error('视频分辨率不受支持');
  if (body.watermark !== undefined && typeof body.watermark !== 'boolean') throw new Error('watermark 必须是布尔值');
  if (body.input_reference !== undefined) {
    if (!image || body.content !== undefined) throw new Error('input_reference 仅用于图生视频，且不能与 content 混用');
    const refs = Array.isArray(body.input_reference) ? body.input_reference : [body.input_reference];
    if (refs.length < 1 || refs.length > 2 || refs.some(ref => typeof ref !== 'string' ||
      !/^(cindy-media:\/\/blobs\/|xdt-image:\/\/|data:image\/(png|jpeg|webp);base64,|https:\/\/)/.test(ref))) {
      throw new Error('input_reference 必须提供 1–2 条有效的图片引用');
    }
  } else if (body.content !== undefined || image) validateMinimaxContent(body.content, image);
}
