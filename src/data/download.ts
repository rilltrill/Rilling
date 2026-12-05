import { isIOS, isInstalled } from './platform';

/** Hand a generated file to the user. */
export function download(name: string, text: string, type: string): void {
  const blob = new Blob([text], { type });
  // Installed iOS apps have no downloads; the share sheet ("Save to Files") is the way out.
  if (isIOS() && isInstalled() && typeof navigator.share === 'function') {
    const file = new File([blob], name, { type });
    if (navigator.canShare?.({ files: [file] })) {
      void navigator.share({ files: [file], title: name }).catch(() => undefined);
      return;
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
}
