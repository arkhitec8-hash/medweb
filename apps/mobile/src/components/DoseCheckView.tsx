/**
 * Shows a dose check exactly as the dose engine's describeResult words it. Nothing here adds
 * advice: the only extra words say where the result came from.
 */
import type { CheckResult } from '@medweb/dose-engine';
import { View } from 'react-native';
import type { MedicationData } from '../data/rows';
import { describe } from '../lib/doseCheck';
import { space } from '../theme/tokens';
import { AppText, Notice } from './ui';

export function DoseCheckView(props: {
  result: CheckResult;
  data: MedicationData | null;
  origin: 'device' | 'server';
  testID?: string;
}) {
  const lines = describe(props.result, props.data);
  const [first, ...rest] = lines;
  const within = props.result.within_recorded_limits;
  return (
    <Notice
      tone={within ? 'ok' : 'attention'}
      title={within ? 'Check: within your recorded limits' : 'Check: outside a limit you recorded'}
      testID={props.testID}
    >
      <View style={{ gap: space.sm }}>
        {first ? <AppText>{first}</AppText> : null}
        {rest.map((l, i) => <AppText key={i}>{l}</AppText>)}
        <AppText variant="small">
          {props.origin === 'server' ? 'This is the check stored with the record.' : 'Checked on this device against the medicines, limits and doses recorded so far.'}
        </AppText>
      </View>
    </Notice>
  );
}
