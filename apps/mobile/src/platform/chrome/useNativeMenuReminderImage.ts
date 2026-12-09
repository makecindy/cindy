import { useEffect, useState } from 'react';
import { Image, Platform } from 'react-native';

export function useNativeMenuReminderImage(enabled: boolean): string | undefined {
  const [path, setPath] = useState<string>();
  useEffect(() => {
    if (!enabled || Platform.OS !== 'ios') return;
    let disposed = false;
    let removeImage: (() => void) | undefined;
    void (async () => {
      const [{ ImageManipulator, SaveFormat }, { File }] = await Promise.all([
        import('expo-image-manipulator'),
        import('expo-file-system'),
      ]);
      if (disposed) return;
      const source = Image.resolveAssetSource(require('../../../assets/navigation/filter-reminder.png'));
      if (!source) return;
      const context = ImageManipulator.manipulate(source.uri);
      let image: Awaited<ReturnType<typeof context.renderAsync>> | undefined;
      try {
        context.resize({ width: 20, height: 20 });
        image = await context.renderAsync();
        const saved = await image.saveAsync({ format: SaveFormat.PNG });
        removeImage = () => {
          try { new File(saved.uri).delete(); } catch { }
        };
        if (disposed) removeImage();
        else setPath(decodeURIComponent(saved.uri.replace(/^file:\/\//, '')));
      } finally {
        image?.release();
        context.release();
      }
    })().catch(() => { });
    return () => { disposed = true; removeImage?.(); };
  }, [enabled]);
  return path;
}
