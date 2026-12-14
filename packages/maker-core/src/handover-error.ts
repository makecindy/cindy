const guidance = {
  WRITER_RESTART_REQUIRED: '检测到未退场的旧版后台进程，请先完全退出旧版或重启电脑后重试。',
  WRITER_UPGRADE_REQUIRED: '请升级 Cindy 后重新启动。',
  HOST_PROFILE_ADOPTED: '此资料已切换到本机 Host，请关闭旧版桌面并使用客户端模式。',
  WRITER_STILL_RUNNING: '请关闭仍在使用此资料的 Cindy 进程，再重新启动。',
  HANDOVER_UNVERIFIED: '无法确认写者已退出或交接记录完整，请关闭旧版本并核对资料目录。',
};

const ADMISSION_ERROR_TAG = Symbol.for('cindy.AdmissionError');

export class AdmissionError extends Error {
  readonly code: keyof typeof guidance;
  readonly [ADMISSION_ERROR_TAG] = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && (value as { [ADMISSION_ERROR_TAG]?: boolean })[ADMISSION_ERROR_TAG] === true;
  }

  constructor(code: keyof typeof guidance) {
    super(`${code}: ${guidance[code]}`);
    this.name = 'AdmissionError';
    this.code = code;
  }
}
