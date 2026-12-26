import { isIOS, isInstalled, isNative } from './platform';

/**
 * How a generated file left the app. 'unsure': an installed iPhone app could not hand it to the
 * share sheet and tried the ordinary download instead, which such an app may not carry out.
 * 'failed': the app from the App Store could not write the file or open the share sheet.
 */
export type Handed = 'downloaded' | 'shared' | 'cancelled' | 'unsure' | 'failed';

/**
 * The app from the App Store has neither downloads nor the web's share sheet for files: the file
 * is written to the app's own temporary folder and handed to the iOS share sheet from there
 * ("Save to Files", AirDrop, Mail...).
 */
async function shareFromApp(name: string, text: string): Promise<Handed> {
  try {
    const [{ Directory, Encoding, Filesystem }, { Share }] = await Promise.all([
      import('@capacitor/filesystem'),
      import('@capacitor/share'),
    ]);
    const { uri } = await Filesystem.writeFile({
      path: name,
      data: text,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    try {
      await Share.share({ files: [uri], title: name });
      return 'shared';
    } catch (err) {
      // Closing the sheet without choosing anything is reported as an error that says so.
      const said = (err as { message?: unknown } | null)?.message ?? err;
      if (/cancel/i.test(typeof said === 'string' ? said : '')) return 'cancelled';
      throw err;
    }
  } catch (err) {
    console.error('Handing the file to the share sheet failed', err);
    return 'failed';
  }
}

/**
 * Hand a generated file to the user. Resolves once it is known what became of it: an installed
 * iPhone app has no downloads, only the share sheet, and that can be closed without saving.
 */
export async function download(name: string, text: string, type: string): Promise<Handed> {
  if (isNative()) return shareFromApp(name, text);
  const blob = new Blob([text], { type });
  // Installed iOS apps have no downloads; the share sheet ("Save to Files") is the way out.
  const installedOnIOS = isIOS() && isInstalled();
  if (installedOnIOS && typeof navigator.share === 'function') {
    const file = new File([blob], name, { type });
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return 'shared';
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return 'cancelled';
        // Sharing is not possible after all: try the ordinary way below, without promising that
        // it worked.
        console.error('Sharing the file failed', err);
      }
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return installedOnIOS ? 'unsure' : 'downloaded';
}
