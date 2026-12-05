/**
 * Save or share an export as a JSON file: a download on web, the share sheet on iOS/Android.
 * The file goes only where the person sends it; nothing is uploaded by the app.
 */
import { Platform } from 'react-native';

export function exportFileName(label: string | null, nowMs: number): string {
  const safeLabel = (label ?? 'record').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'record';
  return `medweb-${safeLabel}-${new Date(nowMs).toISOString().slice(0, 10)}.json`;
}

export async function saveJsonFile(name: string, data: unknown): Promise<'downloaded' | 'shared'> {
  const text = JSON.stringify(data, null, 2);
  if (Platform.OS === 'web') {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return 'downloaded';
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { File, Paths } = require('expo-file-system') as typeof import('expo-file-system');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Sharing = require('expo-sharing') as typeof import('expo-sharing');
  const file = new File(Paths.cache, name);
  if (file.exists) file.delete();
  file.create();
  file.write(text);
  try {
    await Sharing.shareAsync(file.uri, { mimeType: 'application/json', dialogTitle: 'Save or send your record', UTI: 'public.json' });
  } finally {
    // Health data does not stay behind in the app's cache once the share sheet closes.
    if (file.exists) file.delete();
  }
  return 'shared';
}
