/**
 * List plus detail. Desktop widths show both side by side; phones and tablets (narrower content
 * area beside the side navigation) show the detail when there is one (its own URL), otherwise the list.
 */
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { useLayout } from '../theme/layout';
import { colors } from '../theme/tokens';
import { AppText } from './ui';

export function TwoPane(props: { list: ReactNode; detail: ReactNode | null; emptyDetail?: string }) {
  const { desktop, width } = useLayout();
  if (!desktop) return <>{props.detail ?? props.list}</>;
  return (
    <View style={{ flex: 1, flexDirection: 'row' }}>
      <View style={{ width: width >= 1400 ? 460 : 400, borderRightWidth: 1, borderRightColor: colors.border }}>{props.list}</View>
      <View style={{ flex: 1 }}>
        {props.detail ?? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
            <AppText variant="small">{props.emptyDetail ?? 'Choose an item on the left.'}</AppText>
          </View>
        )}
      </View>
    </View>
  );
}

