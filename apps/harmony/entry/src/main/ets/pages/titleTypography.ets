import { TextModifier } from '@kit.ArkUI';
import { deviceInfo } from '@kit.BasicServicesKit';

export function titleTypography(scale: number, backgroundColor?: ResourceColor): NavigationTitleOptions {
  const options: NavigationTitleOptions = { backgroundColor };
  if (deviceInfo.sdkApiVersion >= 13) {
    const modifier = new TextModifier();
    if (scale !== 1) modifier.fontSize(20 * scale);
    options.mainTitleModifier = modifier;
  }
  return options;
}
