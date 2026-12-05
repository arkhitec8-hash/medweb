import { useWindowDimensions } from 'react-native';

/** Phone: bottom tabs, one column. Tablet and wider: side navigation and two panes where useful. */
export const WIDE_MIN = 760;
export const DESKTOP_MIN = 1100;

export function useLayout() {
  const { width } = useWindowDimensions();
  return { width, wide: width >= WIDE_MIN, desktop: width >= DESKTOP_MIN };
}
