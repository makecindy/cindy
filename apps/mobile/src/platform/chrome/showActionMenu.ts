import { ActionSheetIOS, Alert, Platform } from "react-native";
import {
  iosBottomActionSheetAvailable,
  showIosBottomActionSheet,
} from "xdt-ios-action-sheet";
import {
  buildIosActionSheetSpec,
  resolveIosActionSheetResult,
  type ChromeActionMenuRequest,
  type ChromeActionMenuResult,
  type IosActionSheetSpec,
} from "@/platform/chrome/actionMenuModel";
import { presentNativeActionMenu } from "@/session/nativeModalPresentation";

let actionMenuPresented = false;

export function usesSystemActionMenu(): boolean {
  return Platform.OS === "ios";
}

function presentIosActionSheet(spec: IosActionSheetSpec): Promise<number> {
  if (__DEV__) {
    console.log(
      `[cindy-action-sheet] presenter=${iosBottomActionSheetAvailable ? "native-sheet" : "fallback-ActionSheetIOS"}`,
    );
  }
  const native = showIosBottomActionSheet({
    cancelButtonIndex: spec.cancelButtonIndex,
    options: spec.options,
    ...(spec.destructiveButtonIndex !== undefined
      ? { destructiveButtonIndex: spec.destructiveButtonIndex }
      : {}),
    ...(spec.message ? { message: spec.message } : {}),
    ...(spec.title ? { title: spec.title } : {}),
    ...(spec.userInterfaceStyle
      ? { userInterfaceStyle: spec.userInterfaceStyle }
      : {}),
  });
  if (native) return native;

  return new Promise((resolve) => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options: spec.options,
        cancelButtonIndex: spec.cancelButtonIndex,
        destructiveButtonIndex: spec.destructiveButtonIndex,
        title: spec.title,
        message: spec.message,
        userInterfaceStyle: spec.userInterfaceStyle,
      },
      (buttonIndex) => {
        resolve(buttonIndex);
      },
    );
  });
}

export async function showActionMenu<K extends string>(
  request: ChromeActionMenuRequest<K>,
): Promise<ChromeActionMenuResult<K>> {
  if (Platform.OS !== "ios" || actionMenuPresented) {
    return { kind: "cancel" };
  }
  actionMenuPresented = true;
  try {
    const spec = buildIosActionSheetSpec(request);
    const buttonIndex = await new Promise<number>((resolve, reject) => {
      presentNativeActionMenu((dismiss) => {
        presentIosActionSheet(spec).then(
          (index) => {
            dismiss();
            resolve(index);
          },
          (error) => {
            dismiss();
            reject(error);
          },
        );
      });
    });
    return resolveIosActionSheetResult(spec, buttonIndex);
  } finally {
    actionMenuPresented = false;
  }
}

export function showConfirm(input: {
  title: string;
  message?: string;
  cancelLabel: string;
  confirmLabel: string;
  destructive?: boolean;
  cancelable?: boolean;
  onConfirm?: () => void;
}): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const present = (dismiss?: () => void) => {
      const finish = (accepted: boolean) => {
        if (settled) return;
        settled = true;
        dismiss?.();
        resolve(accepted);
      };
      Alert.alert(input.title, input.message, [
        {
          style: "cancel",
          text: input.cancelLabel,
          onPress: () => finish(false),
        },
        {
          style: input.destructive === true ? "destructive" : "default",
          text: input.confirmLabel,
          onPress: () => { input.onConfirm?.(); finish(true); },
        },
      ], { cancelable: input.cancelable ?? false, onDismiss: () => finish(false) });
    };
    if (Platform.OS === "ios") {
      presentNativeActionMenu(present);
    } else {
      present();
    }
  });
}
