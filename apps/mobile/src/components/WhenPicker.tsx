/**
 * Choose when something happened. Defaults to now; can go back as far as needed and never more
 * than 5 minutes into the future (docs/dose-rules.md rule 6). Works in the device's local time.
 */
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import {
  addDays, clampToAllowed, deviceZone, isTooFarInFuture, localDate, localTime, MINUTE_MS, HOUR_MS, parseHHMM,
  relativeDay, zonedToInstant,
} from '../lib/time';
import { colors, space } from '../theme/tokens';
import { AppText, Button, ButtonRow, Field } from './ui';

export function WhenPicker(props: {
  label?: string;
  value: number;
  onChange: (ms: number) => void;
  now: number;
  zone?: string;
  testID?: string;
}) {
  const zone = props.zone ?? deviceZone();
  const [timeText, setTimeText] = useState(localTime(props.value, zone));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setTimeText(localTime(props.value, zone)), [props.value, zone]);

  const set = (ms: number) => {
    setError(null);
    props.onChange(clampToAllowed(ms, props.now));
  };
  const applyTime = (text: string) => {
    setTimeText(text);
    const hhmm = parseHHMM(text);
    if (!hhmm) return;
    const ms = zonedToInstant(localDate(props.value, zone), hhmm, zone);
    if (isTooFarInFuture(ms, props.now)) {
      setError('That is later than now. A time can be at most 5 minutes ahead.');
      return;
    }
    setError(null);
    props.onChange(ms);
  };
  const shiftDay = (days: number) => {
    const ms = zonedToInstant(addDays(localDate(props.value, zone), days), localTime(props.value, zone), zone);
    if (isTooFarInFuture(ms, props.now)) {
      setError('That would be in the future.');
      return;
    }
    set(ms);
  };
  const isNow = Math.abs(props.value - props.now) < MINUTE_MS;
  const whenText = `${relativeDay(props.value, props.now, zone)} at ${localTime(props.value, zone)}${isNow ? ' (now)' : ''}`;

  return (
    <View style={{ marginTop: space.lg }} testID={props.testID}>
      <AppText variant="label">{props.label ?? 'When'}</AppText>
      <AppText variant="heading" testID={props.testID ? `${props.testID}-value` : undefined}>{whenText}</AppText>
      <ButtonRow>
        <Button compact variant="secondary" label="Now" onPress={() => set(props.now)} accessibilityLabel="Set time to now" />
        <Button compact variant="secondary" label="−5 min" onPress={() => set(props.value - 5 * MINUTE_MS)} accessibilityLabel="5 minutes earlier" />
        <Button compact variant="secondary" label="−15 min" onPress={() => set(props.value - 15 * MINUTE_MS)} accessibilityLabel="15 minutes earlier" />
        <Button compact variant="secondary" label="−1 h" onPress={() => set(props.value - HOUR_MS)} accessibilityLabel="1 hour earlier" />
        <Button compact variant="secondary" label="Day before" onPress={() => shiftDay(-1)} accessibilityLabel="One day earlier" />
        {!isNow && props.value < props.now - HOUR_MS ? (
          <Button compact variant="secondary" label="+15 min" onPress={() => set(props.value + 15 * MINUTE_MS)} accessibilityLabel="15 minutes later" />
        ) : null}
      </ButtonRow>
      <Field
        label="Or type the time (24-hour)"
        value={timeText}
        onChangeText={applyTime}
        keyboardType="numbers-and-punctuation"
        placeholder="HH:MM"
        testID={props.testID ? `${props.testID}-time` : undefined}
      />
      {error ? <AppText color={colors.attention} variant="label">{error}</AppText> : null}
    </View>
  );
}
