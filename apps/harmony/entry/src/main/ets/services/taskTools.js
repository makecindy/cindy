import { request as httpRequest } from './platform';
import { openControllerLink } from './controllerLink';
import { deviceLinkApiBaseUrl, resolveDesktopIceServers, REMOTE_DESKTOP_ICE_CONFIG_PATH, REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS, RemoteDesktopViewerSession, REMOTE_DESKTOP_CHANNEL, REMOTE_DESKTOP_MAX_FRAME_BYTES,
  filterFileNameMatches, FILE_INLINE_MAX_BYTES, DEVICE_LINK_MEDIA_FETCH_CHANNEL, buildLegacyAttachmentOssRef, exportDeviceFile,
  normalizeRemoteOpDirEntries, buildFileBrowserGridItems, PROJECT_ALIASES_GET_CHANNEL, parseHostProjectAliasesSnapshot, projectAliasComparisonKey, resolveProjectIcon,
  PROJECT_AUTO_ICON_CHANNEL, PROJECT_ICON_IMAGE_CHANNEL, isProjectImage, isProjectImageDraft, parseProjectLetters, parseAutomaticProjectIcon,
  defaultProjectLetters, defaultProjectColor, projectDirectoryName } from './protocol.generated';

export function defaultProjectMark(projectName = '') {
  const name = typeof projectName === 'string' ? projectName.trim() : '';
  if (!name) return {};
  return { letters: defaultProjectLetters(name), color: defaultProjectColor(name) };
}

export async function projectMark(invoke, projectKey, owner, fallbackName = '') {
  const directoryName = fallbackName || projectDirectoryName(String(projectKey || '').replace(/^(?:local:|remote:[^:]+:)/, ''));
  const info = parseHostProjectAliasesSnapshot(await invoke(PROJECT_ALIASES_GET_CHANNEL, []));
  if (!info || (info.ownerStamp && info.ownerStamp.dataOwnerId !== owner)) return defaultProjectMark(directoryName);
  const comparison = projectAliasComparisonKey(projectKey, info.platform);
  const alias = info.aliases.find(row => projectAliasComparisonKey(row.projectKey, info.platform) === comparison)?.alias || '';
  const label = alias || directoryName;
  const value = resolveProjectIcon(info, projectKey);
  if (isProjectImage(value)) {
    const image = await invoke(PROJECT_ICON_IMAGE_CHANNEL, [{ projectKey }]);
    if (isProjectImageDraft(image)) return { image };
  } else if (!value && info.settingsVersion >= 4) {
    const result = parseAutomaticProjectIcon(await invoke(PROJECT_AUTO_ICON_CHANNEL, [{ projectKey }]));
    if (result?.image && !result.candidate) return { image: result.image };
  }
  const parsed = parseProjectLetters(value);
  if (parsed) return { letters: parsed.text, color: parsed.color };
  if (!value || isProjectImage(value) || isProjectImageDraft(value)) return defaultProjectMark(label);
  if (value.startsWith('symbol:')) return {};
  return { emoji: value };
}

export function desktopViewer(workspace, host = workspace.state.device, devicePageCurrent) {
  const { version, client } = workspace;
  const owner = workspace.session?.id;
  const task = workspace.state.task;
  const current = () => workspace.client === client && workspace.session?.id === owner && (devicePageCurrent ? devicePageCurrent() :
    workspace.version === version && workspace.state.device === host && workspace.state.task === task && workspace.state.linked);
  const request = async (operation, beforeSend) => {
    const guard = () => {
      if (workspace.session?.id !== owner || (operation.op !== 'stop' && !current())) throw new Error('DESKTOP_VIDEO_STOPPED');
      beforeSend?.();
    };
    guard();
    const reply = await client.invoke(host, { channel: REMOTE_DESKTOP_CHANNEL, args: [operation] }, undefined, { beforeDispatch: guard });
    if (!reply.ok) {
      const code = reply.error?.message?.match(/\bDESKTOP_[A-Z_]+\b/)?.[0] || reply.error?.code;
      throw new Error(code || 'DESKTOP_UNAVAILABLE');
    }
    return reply.result;
  };
  const session = new RemoteDesktopViewerSession(request);
  let capabilities;
  let sequence = 0;
  let controlEpoch = 0;
  let accepting = false;
  let queue = Promise.resolve();
  const cancelInput = () => { accepting = false; controlEpoch++; };
  return {
    async connect(displayId) {
      cancelInput();
      if (devicePageCurrent && !client.isLinkReady(host)) {
        if (!current()) throw new Error('DESKTOP_VIDEO_STOPPED');
        await openControllerLink(client, host);
        if (!current()) throw new Error('DESKTOP_VIDEO_STOPPED');
      }
      const { caps, lease } = await session.connect({ displayId, isCurrent: current, control: !displayId });
      capabilities=caps;
      accepting = lease.controlling;
      return { canControl: !!caps.canControl, controlling: accepting, width: lease.display.width, height: lease.display.height,
        displays:caps.displays.map(d=>({id:d.id,title:d.name||d.id})),displayId:lease.display.id||caps.displays[0]?.id,clipboard:caps.clipboardText===true,
        platform: typeof caps.platform === 'string' ? caps.platform : '', switchInputSourceSupported: caps.switchInputSource === true, extendedKeys: caps.extendedKeys === true };
    },
    async control(enabled) {
      cancelInput();
      const epoch = controlEpoch;
      const reply = await session.control(enabled);
      if (epoch !== controlEpoch || !current()) return false;
      accepting = enabled && reply.controlling;
      return accepting;
    },
    async heartbeat() {
      const result = await session.heartbeat();
      if (!result.controlling && accepting) cancelInput();
      return accepting;
    },
    input(events) {
      const lease = session.lease;
      if (!accepting || !lease?.controlling || !current()) return Promise.reject(new Error('DESKTOP_VIEW_ONLY'));
      const epoch = controlEpoch;
      const check = () => {
        if (!accepting || epoch !== controlEpoch || session.lease !== lease || !lease.controlling || !current()) throw new Error('DESKTOP_VIEW_ONLY');
      };
      const dispatch = async () => {
        check();
        try { await request({ op: 'input', lease: lease.lease, sequence: ++sequence, events }, check); }
        catch (error) {
          if (epoch === controlEpoch) cancelInput();
          throw error;
        }
      };
      const result = queue.then(dispatch);
      queue = result.catch(() => {});
      return result;
    },
    async switchInputSource() {
      const lease = session.lease, epoch = controlEpoch;
      if (!accepting || !lease?.controlling || !current()) throw new Error('DESKTOP_VIEW_ONLY');
      if (capabilities?.switchInputSource) {
        const switched = await session.switchInputSource().catch(() => false);
        if (epoch !== controlEpoch || !current() || session.lease !== lease) return false;
        if (switched) return true;
      }
      if (!accepting || epoch !== controlEpoch || !current() || session.lease !== lease || !lease.controlling) throw new Error('DESKTOP_VIEW_ONLY');
      const keys = capabilities?.platform === 'win32' ? ['MetaLeft', 'Space'] : ['ControlLeft', 'Space'];
      await this.input([
        ...keys.map(code => ({ kind: 'key', code, down: true })),
        ...[...keys].reverse().map(code => ({ kind: 'key', code, down: false })),
      ]);
      return true;
    },
    async iceServers() {
      const lease=session.lease;
      const servers=await resolveDesktopIceServers(async()=>{
        const token=await workspace.token();
        if(!lease || !current() || session.lease!==lease)throw new Error('DESKTOP_VIDEO_STOPPED');
        return httpRequest(deviceLinkApiBaseUrl+REMOTE_DESKTOP_ICE_CONFIG_PATH,null,token);
      });
      if(!lease || !current() || session.lease!==lease)throw new Error('DESKTOP_VIDEO_STOPPED');
      return JSON.stringify(servers);
    },
    async offer(sdp) {
      const lease=session.lease;
      if(!lease || !current() || typeof sdp!=='string' || !sdp || sdp.length>64000)throw new Error('DESKTOP_VIDEO_STOPPED');
      const result=await request({op:'offer',lease:lease.lease,sdp});
      if(lease!==session.lease || !current() || typeof result?.sdp!=='string' || result.sdp.length>64000)throw new Error('DESKTOP_VIDEO_STOPPED');
      return result.sdp;
    },
    async clipboard(action,text) {
      const lease=session.lease,epoch=controlEpoch;
      const guard=()=>{if (!capabilities?.clipboardText || !lease?.controlling || !accepting || epoch!==controlEpoch ||
        !current() || lease!==session.lease)throw new Error('DESKTOP_VIEW_ONLY');};
      guard();
      if(action!=='copy' && (action!=='paste' || typeof text!=='string' || !text.length || text.length>REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS))throw new Error('CLIPBOARD_INVALID');
      const result=await request({op:'clipboard',lease:lease.lease,action,...(action==='paste'?{text}:{})},guard);
      guard();
      if(action==='copy' && (typeof result?.text!=='string' || !result.text.length || result.text.length>REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS)) throw new Error('CLIPBOARD_EMPTY');
      return action==='copy'?result.text:'';
    },
    async frame() {
      const lease = session.lease;
      if (!lease || !current()) throw new Error('DESKTOP_VIDEO_STOPPED');
      const { jpeg } = await request({ op: 'frame', lease: lease.lease });
      if (session.lease !== lease || !current()) return '';
      return typeof jpeg === 'string' && jpeg.length && jpeg.length <= Math.ceil(REMOTE_DESKTOP_MAX_FRAME_BYTES / 3) * 4
        ? 'data:image/jpeg;base64,' + jpeg : '';
    },
    stop() { cancelInput(); return session.stop(); },
  };
}

export function desktopPoint(x, y, width, height, screenWidth, screenHeight) {
  if (![x, y, width, height, screenWidth, screenHeight].every(Number.isFinite) ||
      Math.min(width, height, screenWidth, screenHeight) <= 0) return undefined;
  const scale = Math.min(width / screenWidth, height / screenHeight);
  const w = screenWidth * scale, h = screenHeight * scale;
  const px = (x - (width - w) / 2) / w, py = (y - (height - h) / 2) / h;
  return px >= 0 && py >= 0 && px <= 1 && py <= 1 ? { x: px, y: py } : undefined;
}

export class TaskFileSearch {
  constructor(invoke, workdir) {
    this.invoke = invoke;
    this.workdir = workdir;
    this.revision = 0;
  }
  supersede() { this.revision++; }
  async search(query, content) {
    query = query.trim();
    if (content) {
      if (query.length < 2) return [];
      const revision = ++this.revision;
      const read = async () => revision === this.revision
        ? this.invoke('file-browser:remote-op', [{ op: 'searchCollect', workdir: this.workdir, query, maxMatches: 200 }])
        : { matches: [] };
      const pending = this.pending ? this.pending.then(read) : read();
      this.pending = pending.catch(() => {});
      const res = await pending;
      if (!Array.isArray(res?.matches)) throw new Error('SEARCH_FAILED');
      return res.matches.map(m => ({ relPath: m.relPath, name: m.relPath.split('/').pop(), type: 'file', line: m.lineNumber, excerpt: m.lineText }));
    }
    if (!query) return [];
    this.index ??= this.invoke('file-browser:remote-op', [{ op: 'listAllFiles', workdir: this.workdir, cap: 20000 }])
      .then(res => { if (!Array.isArray(res?.files)) throw new Error('SEARCH_FAILED'); return res.files; })
      .catch(error => { this.index = undefined; throw error; });
    return filterFileNameMatches(await this.index, query).map(m => ({ ...m, type: 'file' }));
  }
}

export async function taskMedia(ws, workdir, relPath, kind, isVisible, onCancel, preview) {
  const version = ws.version;
  const guard = () => {
    ws.guard(version);
    if (!isVisible() || !workdir || !ws.state.task || !ws.state.linked || !ws.state.taskTools || ws.state.taskDirectory !== workdir) throw new Error('PREVIEW_CLOSED');
  };
  const invoke = async (ch, args) => { guard(); const value = await ws.invoke(ch, args, version); guard(); return value; };
  const op = args => invoke('file-browser:remote-op', [args]);
  const readDir = preview?.directory || workdir;
  const caps = await op({ op: 'caps', workdir:readDir });
  let media;
  if (caps?.fileRead) {
    const ref = await op({ op: 'fileUrl', workdir:readDir, relPath });
    if (ref?.ok !== true || !ref.url?.startsWith('xdt-file://open?')) throw new Error('READ_FAILED');
    media = await invoke(DEVICE_LINK_MEDIA_FETCH_CHANNEL, [{ url: ref.url }]);
  } else {
    media = await exportDeviceFile(op, readDir, relPath);
  }
  guard();
  if (preview && (!Number.isSafeInteger(media?.size) || media.size > preview.maxBytes)) throw new Error('PREVIEW_TOO_LARGE');
  let asset;
  if (typeof media?.inlineBase64 === 'string') {
    if (!Number.isSafeInteger(media.size) || media.size < 1 || media.size > FILE_INLINE_MAX_BYTES ||
        media.inlineBase64.length !== 4 * Math.ceil(media.size / 3)) throw new Error('INVALID_PREVIEW');
    asset = await ws.native.stageFilePreview(ws.context, relPath, media.inlineBase64);
  } else {
    if (!media?.ossKey) throw new Error('READ_FAILED');
    const url = await ws.attachmentUrl(buildLegacyAttachmentOssRef({ ossKey: media.ossKey }), guard);
    if (kind !== 'pdf' && kind !== 'document') return { url };
    asset = await ws.native.downloadFilePreview(ws.context, relPath, url, media.size, onCancel);
  }
  try { guard(); return asset; }
  catch (error) { await asset.dispose(); throw error; }
}

export function directoryRows(entries, sort, locale) {
  const dates = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const localizer = {
    translate: (key, fallback, args) => args?.time ?
      dates.format(key.endsWith('.yesterday') ? -1 : 0, 'day') + ' ' + args.time : fallback,
  };
  return buildFileBrowserGridItems(entries, sort, Date.now(), localizer).map(item => ({
    name: item.name, type: item.kind === 'dir' ? 'directory' : 'file', relPath: item.relPath, meta: item.metaLabel,
  }));
}

export async function readTaskFiles(invoke, workdir, relPath, directory) {
  const res = await invoke('file-browser:remote-op', [{ op: directory ? 'listDir' : 'readFile', workdir, relPath }]);
  if (directory) {
    if (!Array.isArray(res) && !Array.isArray(res?.entries)) throw new Error('READ_FAILED');
    return { entries: normalizeRemoteOpDirEntries(res) };
  }
  if (res?.ok !== true || typeof res.data?.content !== 'string') throw new Error(res?.code || 'READ_FAILED');
  return { text: res.data.content, truncated: res.data.truncated === true };
}
