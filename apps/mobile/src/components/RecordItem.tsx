import { View } from 'react-native';
import type { TimelineRow, VoidableTable } from '../data/rows';
import { describeRecord, KIND_LABEL, LOG_KINDS } from '../lib/format';
import { formatDateTime } from '../lib/time';
import { colors, space } from '../theme/tokens';
import { router } from 'expo-router';
import { AppText, Button, Card } from './ui';
import { VoidControl } from './VoidControl';

type Names = Parameters<typeof describeRecord>[2];

/** One record on the timeline or in a problem's story. Log entries can be corrected by voiding. */
export function RecordItem(props: { row: TimelineRow; names: Names; showKind?: boolean; selected?: boolean; openable?: boolean }) {
  const { row } = props;
  const d = describeRecord(row.kind, row.summary, props.names);
  return (
    <Card testID={`record-${row.kind}-${row.id}`} style={props.selected ? { borderColor: colors.primary, borderWidth: 3 } : undefined}>
      <AppText variant="small">{`${formatDateTime(row.at)}${props.showKind === false ? '' : ` · ${KIND_LABEL[row.kind]}`}`}</AppText>
      <AppText variant="label">{d.title}</AppText>
      <View style={{ gap: 2, marginTop: space.xs }}>
        {d.lines.map((l, i) => <AppText key={i}>{l}</AppText>)}
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }}>
        {props.openable ? (
          <Button compact variant="quiet" label={props.selected ? 'Showing' : 'Open'} accessibilityLabel={`Open: ${d.title}`}
            onPress={() => router.push({ pathname: '/timeline/[kind]/[id]', params: { kind: row.kind, id: row.id } })} />
        ) : null}
        {LOG_KINDS.includes(row.kind) ? <VoidControl table={row.kind as VoidableTable} id={row.id} what={d.title} /> : null}
      </View>
    </Card>
  );
}
