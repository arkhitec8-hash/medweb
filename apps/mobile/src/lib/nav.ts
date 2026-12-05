import { router, type Href } from 'expo-router';

/** Back if there is somewhere to go back to (a screen opened from a link has no history). */
export function goBack(fallback: Href = '/'): void {
  if (router.canGoBack()) router.back();
  else router.replace(fallback);
}
