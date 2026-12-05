/**
 * Building blocks. All controls have an accessible role and label, a touch target of at least
 * 48 pt, and text that scales with the system font size (no fixed heights on text).
 */
import { useState, type ReactNode } from 'react';
import {
  Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View,
  type KeyboardTypeOptions, type StyleProp, type TextStyle, type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BUTTON_HEIGHT, colors, MAX_WIDTH, radius, space, TOUCH, type } from '../theme/tokens';
import { FormKeys } from './FormKeys';

type TextVariant = 'title' | 'heading' | 'body' | 'small' | 'label';

export function AppText(props: {
  children: ReactNode;
  variant?: TextVariant;
  color?: string;
  style?: StyleProp<TextStyle>;
  header?: boolean;
  testID?: string;
  numberOfLines?: number;
}) {
  const v = props.variant ?? 'body';
  return (
    <Text
      accessibilityRole={props.header || v === 'title' || v === 'heading' ? 'header' : undefined}
      style={[textStyles[v], props.color ? { color: props.color } : null, props.style]}
      testID={props.testID}
      numberOfLines={props.numberOfLines}
    >
      {props.children}
    </Text>
  );
}

const textStyles = StyleSheet.create({
  title: { fontSize: type.title, fontWeight: '700', color: colors.text, lineHeight: type.title * 1.25 },
  heading: { fontSize: type.heading, fontWeight: '700', color: colors.text, lineHeight: type.heading * 1.3 },
  body: { fontSize: type.body, color: colors.text, lineHeight: type.body * 1.4 },
  small: { fontSize: type.small, color: colors.muted, lineHeight: type.small * 1.4 },
  label: { fontSize: type.small, fontWeight: '600', color: colors.text, lineHeight: type.small * 1.35 },
});

/**
 * A screen's scrolling content column. `onSubmit` makes Enter in a text field submit the form on
 * web/desktop; `onEscape` lets Escape back out.
 */
export function Screen(props: { children: ReactNode; title?: string; testID?: string; scroll?: boolean; onSubmit?: () => void; onEscape?: () => void }) {
  const insets = useSafeAreaInsets();
  const body = (
    <FormKeys onSubmit={props.onSubmit} onEscape={props.onEscape}>
      <View style={styles.column}>
        {props.title ? <AppText variant="title" style={{ marginBottom: space.md }}>{props.title}</AppText> : null}
        {props.children}
      </View>
    </FormKeys>
  );
  if (props.scroll === false) return <View style={[styles.screen, { paddingBottom: insets.bottom }]} testID={props.testID}>{body}</View>;
  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={{ paddingBottom: insets.bottom + space.xxl, paddingTop: space.md }}
      keyboardShouldPersistTaps="handled"
      testID={props.testID}
    >
      {body}
    </ScrollView>
  );
}

type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'attention';

export function Button(props: {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  disabled?: boolean;
  hint?: string;
  accessibilityLabel?: string;
  testID?: string;
  style?: StyleProp<ViewStyle>;
  compact?: boolean;
}) {
  const v = props.variant ?? 'primary';
  const palette = buttonPalette[v];
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityHint={props.hint}
      accessibilityState={{ disabled: !!props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      testID={props.testID}
      style={({ pressed }) => [
        styles.button,
        props.compact ? styles.buttonCompact : null,
        { backgroundColor: palette.bg, borderColor: palette.border },
        pressed ? { opacity: 0.8 } : null,
        props.disabled ? { opacity: 0.45 } : null,
        props.style,
      ]}
    >
      <Text style={[styles.buttonText, { color: palette.fg }]}>{props.label}</Text>
    </Pressable>
  );
}

const buttonPalette: Record<ButtonVariant, { bg: string; fg: string; border: string }> = {
  primary: { bg: colors.primary, fg: colors.primaryText, border: colors.primary },
  secondary: { bg: colors.surface, fg: colors.primary, border: colors.primary },
  quiet: { bg: 'transparent', fg: colors.primary, border: 'transparent' },
  attention: { bg: colors.attention, fg: colors.primaryText, border: colors.attention },
};

export function ButtonRow(props: { children: ReactNode }) {
  return <View style={styles.buttonRow}>{props.children}</View>;
}

export function Card(props: { children: ReactNode; style?: StyleProp<ViewStyle>; testID?: string; accessibilityLabel?: string }) {
  return <View style={[styles.card, props.style]} testID={props.testID} accessibilityLabel={props.accessibilityLabel}>{props.children}</View>;
}

export function Section(props: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <View style={{ marginTop: space.xl }}>
      <View style={styles.sectionHead}>
        <AppText variant="heading" style={{ flexShrink: 1 }}>{props.title}</AppText>
        {props.action}
      </View>
      {props.children}
    </View>
  );
}

export function Field(props: {
  label: string;
  value: string;
  onChangeText: (s: string) => void;
  hint?: string;
  error?: string | null;
  keyboardType?: KeyboardTypeOptions;
  multiline?: boolean;
  placeholder?: string;
  testID?: string;
  autoCapitalize?: 'none' | 'sentences' | 'words';
  unit?: string;
  autoFocus?: boolean;
}) {
  return (
    <View style={styles.field}>
      <AppText variant="label">{props.label}</AppText>
      {props.hint ? <AppText variant="small">{props.hint}</AppText> : null}
      <View style={styles.inputRow}>
        <TextInput
          accessibilityLabel={props.unit ? `${props.label}, in ${props.unit}` : props.label}
          accessibilityHint={props.hint}
          value={props.value}
          onChangeText={props.onChangeText}
          keyboardType={props.keyboardType}
          multiline={props.multiline}
          placeholder={props.placeholder}
          placeholderTextColor={colors.muted}
          autoCapitalize={props.autoCapitalize}
          autoFocus={props.autoFocus}
          testID={props.testID}
          style={[styles.input, props.multiline ? { minHeight: 96, textAlignVertical: 'top' } : null, props.error ? { borderColor: colors.attention, borderWidth: 2 } : null]}
        />
        {props.unit ? <AppText style={{ marginLeft: space.sm }}>{props.unit}</AppText> : null}
      </View>
      {props.error ? <AppText color={colors.attention} variant="label">{`Check this: ${props.error}`}</AppText> : null}
    </View>
  );
}

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
}

/** A row of large options; the chosen one shows a tick as well as colour. */
export function Choice<T extends string>(props: {
  label: string;
  options: ChoiceOption<T>[];
  value: T | null;
  onChange: (v: T) => void;
  testID?: string;
  wrap?: boolean;
}) {
  return (
    <View style={styles.field} accessibilityRole="radiogroup" accessibilityLabel={props.label}>
      <AppText variant="label">{props.label}</AppText>
      <View style={[styles.choiceRow, props.wrap === false ? null : { flexWrap: 'wrap' }]}>
        {props.options.map((o) => {
          const selected = o.value === props.value;
          return (
            <Pressable
              key={o.value}
              accessibilityRole="radio"
              accessibilityLabel={o.label}
              accessibilityState={{ selected, checked: selected }}
              onPress={() => props.onChange(o.value)}
              testID={props.testID ? `${props.testID}-${o.value}` : undefined}
              style={[styles.choice, selected ? styles.choiceSelected : null]}
            >
              <Text style={[styles.choiceText, selected ? { color: colors.primaryText } : null]}>
                {selected ? `✓ ${o.label}` : o.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function SwitchRow(props: { label: string; value: boolean; onChange: (v: boolean) => void; hint?: string; testID?: string }) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={props.label}
      accessibilityHint={props.hint}
      accessibilityState={{ checked: props.value }}
      onPress={() => props.onChange(!props.value)}
      style={styles.switchRow}
      testID={props.testID}
    >
      <View style={{ flex: 1, paddingRight: space.md }}>
        <AppText>{props.label}</AppText>
        {props.hint ? <AppText variant="small">{props.hint}</AppText> : null}
      </View>
      <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
        <Switch value={props.value} onValueChange={props.onChange} trackColor={{ true: colors.primary, false: colors.border }} />
      </View>
      <AppText variant="label" style={{ marginLeft: space.sm, minWidth: 32 }}>{props.value ? 'Yes' : 'No'}</AppText>
    </Pressable>
  );
}

export type Tone = 'info' | 'attention' | 'ok' | 'demo';
const tonePalette: Record<Tone, { bg: string; fg: string; border: string }> = {
  info: { bg: colors.primarySoft, fg: colors.text, border: colors.primary },
  attention: { bg: colors.attentionSoft, fg: colors.text, border: colors.attention },
  ok: { bg: colors.okSoft, fg: colors.text, border: colors.ok },
  demo: { bg: colors.demoSoft, fg: colors.text, border: colors.demo },
};

/** A boxed message. `title` is always words, so tone is never carried by colour alone. */
export function Notice(props: { tone?: Tone; title?: string; children?: ReactNode; testID?: string }) {
  const p = tonePalette[props.tone ?? 'info'];
  return (
    <View style={[styles.notice, { backgroundColor: p.bg, borderLeftColor: p.border }]} testID={props.testID} accessible>
      {props.title ? <AppText variant="label" style={{ marginBottom: space.xs }}>{props.title}</AppText> : null}
      {typeof props.children === 'string' ? <AppText>{props.children}</AppText> : props.children}
    </View>
  );
}

export function Row(props: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  return <View style={[styles.row, props.style]}>{props.children}</View>;
}

export function Divider() {
  return <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginVertical: space.sm }} />;
}

/** A field that reveals optional details only when asked, to keep the common path short. */
export function MoreDetails(props: { label?: string; children: ReactNode; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(!!props.initiallyOpen);
  return (
    <View>
      <Button
        variant="quiet"
        label={open ? `Hide ${props.label ?? 'details'}` : `Add ${props.label ?? 'details'}`}
        onPress={() => setOpen(!open)}
        accessibilityLabel={open ? `Hide ${props.label ?? 'details'}` : `Add ${props.label ?? 'details'}`}
        style={{ alignSelf: 'flex-start' }}
        compact
      />
      {open ? props.children : null}
    </View>
  );
}

export function EmptyState(props: { children: string }) {
  return <AppText variant="small" style={{ marginVertical: space.md }}>{props.children}</AppText>;
}

export function LoadingText() {
  return <AppText variant="small" style={{ marginVertical: space.md }}>Loading…</AppText>;
}

export function ErrorText(props: { error: unknown }) {
  const msg = props.error instanceof Error ? props.error.message : 'Something went wrong.';
  return <Notice tone="attention" title="Could not load">{msg}</Notice>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  column: { width: '100%', maxWidth: MAX_WIDTH, alignSelf: 'center', paddingHorizontal: space.lg },
  button: {
    minHeight: BUTTON_HEIGHT, minWidth: TOUCH, paddingHorizontal: space.lg, paddingVertical: space.sm,
    borderRadius: radius.md, borderWidth: 2, alignItems: 'center', justifyContent: 'center',
  },
  buttonCompact: { minHeight: TOUCH, paddingHorizontal: space.md },
  buttonText: { fontSize: type.body, fontWeight: '700', textAlign: 'center' },
  buttonRow: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm, marginTop: space.sm },
  card: {
    backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.lg, marginTop: space.md,
    borderWidth: 1, borderColor: colors.border,
  },
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: space.sm },
  field: { marginTop: space.lg, gap: space.xs },
  inputRow: { flexDirection: 'row', alignItems: 'center' },
  input: {
    flex: 1, minHeight: TOUCH + 4, borderWidth: 1, borderColor: colors.muted, borderRadius: radius.sm,
    paddingHorizontal: space.md, paddingVertical: space.sm, fontSize: type.body, color: colors.text, backgroundColor: colors.surface,
  },
  choiceRow: { flexDirection: 'row', gap: space.sm },
  choice: {
    minHeight: TOUCH, minWidth: TOUCH, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md,
    borderWidth: 2, borderColor: colors.primary, backgroundColor: colors.surface, justifyContent: 'center', alignItems: 'center',
  },
  choiceSelected: { backgroundColor: colors.primary },
  choiceText: { fontSize: type.body, color: colors.primary, fontWeight: '600' },
  switchRow: { flexDirection: 'row', alignItems: 'center', minHeight: TOUCH, marginTop: space.lg },
  notice: { borderLeftWidth: 6, borderRadius: radius.sm, padding: space.md, marginTop: space.md },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: space.sm },
});
