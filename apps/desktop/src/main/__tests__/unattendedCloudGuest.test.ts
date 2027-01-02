import { describe, expect, it } from 'vitest';
import { isUnattendedCloudGuest } from '../unattendedCloudGuest';

describe('isUnattendedCloudGuest', () => {
  it('普通电脑没有登记文件，照常询问用户', () => {
    expect(isUnattendedCloudGuest(() => null)).toBe(false);
  });

  it('有登记文件的云桌面按无人值守处理', () => {
    expect(isUnattendedCloudGuest(() => ({ requestId: 'request' }))).toBe(true);
  });

  it('登记文件存在但读不了时仍按无人值守处理，不停在弹框上', () => {
    expect(isUnattendedCloudGuest(() => {
      throw new Error('Invalid cloud enrollment file');
    })).toBe(true);
  });
});
