/**
 * 控制端平台登记表(deviceId → platform)。
 *
 * platform 来自 relay 广播的 presence 快照(`PresenceSnapshot.platform`):桌面报
 * `process.platform`(`darwin` / `win32` / `linux`),手机报 `Platform.OS`
 * (`ios` / `android`)。两端取值天然不重叠,所以它是现成可用的「控制端是电脑还是
 * 手机」判据 —— 不需要往 relay 协议里新加 clientType 字段。
 *
 * ⚠️ **可信度:仅体验分流,不是安全边界。** 这个值由对端设备在 hello 帧里自报
 * (`HelloPayload.platform`,client→server),本仓没有服务端校验或覆盖 —— 一台改过的
 * 同账号已配对设备可以声称自己是 `ios`。消费方只能拿它做"要不要换个呈现 / 多说一句"
 * 这类无权限后果的分流;任何鉴权、权限或安全判定都不得建立在它上面。
 *
 * 单独成模块而不是留在 device-link/index.ts 里,是为了让 dispatch.ts 也能读:
 * index.ts 已经 import dispatch.ts(`index.ts` 顶部),反向 import 会成环。这里是
 * 无依赖叶子模块,两边都能安全引用,且平台事实只有一份。
 */

/** 桌面平台取值(Node.js `process.platform` 中客户端支持的全集)。 */
const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
/** 手机平台取值(手机侧 `Platform.OS` 的全集)。 */
const MOBILE_PLATFORMS = new Set(['ios', 'android']);

/** 是否桌面平台。未知值保持 fail-closed，不参与桌面词典同步。 */
export function isDesktopPlatform(platform: string | undefined | null): boolean {
  return typeof platform === 'string' && DESKTOP_PLATFORMS.has(platform);
}

/**
 * 是否手机平台。
 *
 * **刻意写成正向判定,而不是 `!isDesktopPlatform(p)`**:presence 可能还没到、旧版本
 * 客户端可能报别的字符串,那些情况下 platform 是未知而非「手机」。取反会把未知一律
 * 当手机,是 fail-open;正向白名单在未知时返回 false,行为退化成「不加任何手机相关
 * 处理」,这才是安全方向。
 */
export function isMobilePlatform(platform: string | undefined | null): boolean {
  return typeof platform === 'string' && MOBILE_PLATFORMS.has(platform);
}

/** 是否支持展示完整远程文件授权卡的平台（桌面与 Web）；手机与未知平台默认收精简只读提示。 */
export function supportsRemoteGhostGrantPlatform(platform: string | undefined | null): boolean {
  return isDesktopPlatform(platform) || platform === 'web';
}

/** 是否当前客户端认识的平台；目录只用这些值初始化在线设备。 */
export function isSupportedControllerPlatform(platform: string | undefined | null): boolean {
  return isDesktopPlatform(platform) || isMobilePlatform(platform);
}

const platformByDevice = new Map<string, string>();
const appByDevice = new Map<string, string>();

/** 平台未知时清除旧值；旧帧缺省 app 不擦除已知标识，显式新值或 owner reset 才替换。 */
export function setControllerPlatform(deviceId: string, platform: string | null, app?: string): void {
  if (platform) platformByDevice.set(deviceId, platform);
  else platformByDevice.delete(deviceId);
  if (app) appByDevice.set(deviceId, app);
}

/** App labels have the same self-reported, presentation-only trust as platform. */
export function getControllerApp(deviceId: string): string | undefined {
  return appByDevice.get(deviceId);
}

/** 未登记(presence 未到 / 已清空)返回 undefined —— 调用方按未知处理,不要猜。 */
export function getControllerPlatform(deviceId: string): string | undefined {
  return platformByDevice.get(deviceId);
}

/** 账号切换 / 连接重置时清空(与其它 presence 缓存同点清理)。保持 0 参数以兼容直接传给 afterEach。 */
export function clearControllerPlatforms(): void {
  platformByDevice.clear();
  appByDevice.clear();
}

/** 清空断链对端的平台登记，同时保留其它健康直连/兼容链路上的对端。 */
export function clearControllerPlatformsExcept(keep?: (deviceId: string) => boolean): void {
  if (!keep) {
    clearControllerPlatforms();
    return;
  }
  for (const id of [...platformByDevice.keys()]) {
    if (!keep(id)) platformByDevice.delete(id);
  }
  for (const id of [...appByDevice.keys()]) {
    if (!keep(id)) appByDevice.delete(id);
  }
}

/** 已登记为手机平台的设备（presence 与目录快照见过的）。同样只做体验分流：用于决定补发推送给谁，不做权限判断。 */
export function knownMobileDeviceIds(): string[] {
  return [...platformByDevice].filter(([, platform]) => isMobilePlatform(platform)).map(([deviceId]) => deviceId);
}
