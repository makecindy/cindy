import { Platform } from "react-native";

export function biometricVerificationLabelKey() {
  return Platform.OS === "ios"
    ? "remoteDesktop.faceIdVerification"
    : "remoteDesktop.biometricVerification";
}

export function supportsAutoUnlock(hostPlatform: string | undefined) {
  return (
    Platform.OS === "ios" &&
    (hostPlatform === "darwin" || hostPlatform === "linux")
  );
}
