import { Platform } from "react-native";
import { remoteCredentials } from "../../modules/cindy-remote-credentials/src";

/**
 * Android unlocks only with a native module that verifies host descriptors locally
 * (`localUnlockIdentity`). Older Android installs keep the setting hidden until they
 * update the app; iOS has shipped the same local identity since automatic unlock began.
 */
function phoneSupportsAutoUnlock(): boolean {
  if (Platform.OS === "ios") return true;
  const native = remoteCredentials as {
    localUnlockIdentity?: unknown;
    beginUnlock?: unknown;
  } | null;
  return (
    Platform.OS === "android" &&
    native?.localUnlockIdentity === true &&
    typeof native.beginUnlock === "function"
  );
}

export function biometricVerificationLabelKey() {
  return Platform.OS === "ios"
    ? "remoteDesktop.faceIdVerification"
    : "remoteDesktop.biometricVerification";
}

export function supportsAutoUnlock(hostPlatform: string | undefined) {
  return (
    phoneSupportsAutoUnlock() &&
    (hostPlatform === "darwin" || hostPlatform === "linux")
  );
}
