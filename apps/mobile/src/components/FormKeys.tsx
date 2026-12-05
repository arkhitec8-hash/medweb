/**
 * Keyboard handling for a form or an open panel on web/desktop: Enter submits (from a single-line
 * text field), Escape closes. On iOS/Android it renders its children unchanged.
 * react-native-web does not pass key handlers through View, so a DOM listener is attached.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { Platform, View } from 'react-native';

export function FormKeys(props: { onSubmit?: () => void; onEscape?: () => void; children: ReactNode }) {
  const ref = useRef<View>(null);
  const handlers = useRef(props);
  handlers.current = props;
  useEffect(() => {
    if (Platform.OS !== 'web') return undefined;
    const node = ref.current as unknown as HTMLElement | null;
    if (!node || typeof node.addEventListener !== 'function') return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const { onSubmit, onEscape } = handlers.current;
      const target = e.target as HTMLElement | null;
      if (e.key === 'Escape' && onEscape) {
        e.preventDefault();
        e.stopPropagation();
        onEscape();
      } else if (e.key === 'Enter' && onSubmit && !e.shiftKey && target?.tagName === 'INPUT') {
        // Only from a single-line text field: Enter on a focused button already presses it, and
        // a multi-line note keeps its new lines.
        e.preventDefault();
        e.stopPropagation();
        onSubmit();
      }
    };
    node.addEventListener('keydown', onKeyDown);
    return () => node.removeEventListener('keydown', onKeyDown);
  }, []);
  if (Platform.OS !== 'web') return <>{props.children}</>;
  return <View ref={ref}>{props.children}</View>;
}
