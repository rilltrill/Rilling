import { isIOS, isInstalled } from './platform';

/** How a generated file left the app. */
export type Handed = 'downloaded' | 'shared' | 'cancelled';

/**
 * Hand a generated file to the user. Resolves once it is known what became of it: an installed
 * iPhone app has no downloads, only the share sheet, and that can be closed without saving.
 */
export async function download(name: string, text: string, type: string): Promise<Handed> {
  const blob = new Blob([text], { type });
  // Installed iOS apps have no downloads; the share sheet ("Save to Files") is the way out.
  if (isIOS() && isInstalled() && typeof navigator.share === 'function') {
    const file = new File([blob], name, { type });
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return 'shared';
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return 'cancelled';
        // Sharing is not possible after all: try the ordinary way below.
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
  return 'downloaded';
}
