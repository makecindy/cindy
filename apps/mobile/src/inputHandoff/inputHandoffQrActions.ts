import { Linking } from "react-native";
import * as Clipboard from "expo-clipboard";
import { Directory, File, Paths } from "expo-file-system";
import { inputHandoffQrLink, type InputHandoffPicture, type InputHandoffQr } from "@cindy/device-link";

const SHARE_DIR = "input-handoff-qr";
const SHARE_KEEP_MS = 120_000;

export async function openInputHandoffQrLink(qr: InputHandoffQr): Promise<boolean> {
  const link = inputHandoffQrLink(qr);
  if (!link) return false;
  try {
    await Linking.openURL(link.url);
    return true;
  } catch {
    return false;
  }
}

export async function copyInputHandoffQr(qr: InputHandoffQr): Promise<boolean> {
  try {
    await Clipboard.setStringAsync(qr.text);
    return true;
  } catch {
    return false;
  }
}

async function removeShared(): Promise<void> {
  try {
    const directory = new Directory(Paths.cache, SHARE_DIR);
    if (!directory.exists) return;
    const FileSystem = await import("expo-file-system/legacy");
    await Promise.all(
      directory.list().map((entry) => FileSystem.deleteAsync(entry.uri, { idempotent: true }).catch(() => undefined)),
    );
  } catch {
  }
}

export async function shareInputHandoffQr(picture: InputHandoffPicture): Promise<boolean> {
  await removeShared();
  let uri: string | null = null;
  try {
    const directory = new Directory(Paths.cache, SHARE_DIR);
    directory.create({ intermediates: true, idempotent: true });
    const file = new File(directory, `qr-${Date.now().toString(36)}.jpg`);
    uri = file.uri;
    const FileSystem = await import("expo-file-system/legacy");
    await FileSystem.writeAsStringAsync(file.uri, picture.data, { encoding: FileSystem.EncodingType.Base64 });
    const sharing = await import("expo-sharing");
    await sharing.shareAsync(file.uri, { mimeType: "image/jpeg", UTI: "public.jpeg" });
    setTimeout(() => void removeShared(), SHARE_KEEP_MS);
    return true;
  } catch {
    if (uri) await removeShared();
    return false;
  }
}
