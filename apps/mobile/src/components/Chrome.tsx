/** The frame around every screen: demo marker, patient switcher, bottom navigation. */
import { router, usePathname } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useApp } from '../state/AppState';
import { colors, MAX_WIDTH, space, TOUCH, type } from '../theme/tokens';
import { AppText } from './ui';

export function DemoBanner() {
  const { repo } = useApp();
  if (repo.mode !== 'demo') return null;
  return (
    <View style={styles.demo} accessibilityRole="text" accessibilityLabel="Demo data. Everything shown is fictional and stays on this device." testID="demo-banner">
      <Text style={styles.demoText}>Demo data · fictional, kept only on this device</Text>
    </View>
  );
}

const ROLE_WORD = { owner: 'Owner', carer: 'Carer', viewer: 'View only' } as const;

export function PatientBar() {
  const { patient, patients } = useApp();
  if (!patient) return null;
  const name = patient.label ?? 'Unnamed record';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Record of ${name}, ${ROLE_WORD[patient.role]}. ${patients.length > 1 ? 'Change person' : 'Settings'}`}
      onPress={() => router.push('/patients')}
      style={styles.patientBar}
    >
      <View style={{ flex: 1 }}>
        <AppText variant="label" numberOfLines={2}>{name}</AppText>
        <AppText variant="small">{ROLE_WORD[patient.role]}</AppText>
      </View>
      <AppText variant="label" color={colors.primary}>{patients.length > 1 ? 'Change' : 'Settings'}</AppText>
    </Pressable>
  );
}

const TABS = [
  { href: '/', label: 'Today', match: (p: string) => p === '/' },
  { href: '/problems', label: 'Problems', match: (p: string) => p.startsWith('/problems') },
  { href: '/log', label: 'Log', match: (p: string) => p.startsWith('/log') || p.startsWith('/events') },
  { href: '/timeline', label: 'Timeline', match: (p: string) => p.startsWith('/timeline') },
  { href: '/medicines', label: 'Medicines', match: (p: string) => p.startsWith('/medicines') },
] as const;

/** Tablet and desktop: navigation down the left side, with the record switcher at the top. */
export function SideNav() {
  const path = usePathname();
  const { patient } = useApp();
  return (
    <View style={styles.side} role="navigation" aria-label="Main">
      <AppText variant="heading" style={{ paddingHorizontal: space.md, marginBottom: space.sm }}>medweb</AppText>
      {patient ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Record of ${patient.label ?? 'Unnamed record'}, ${ROLE_WORD[patient.role]}. Change or settings`}
          onPress={() => router.push('/patients')} style={styles.sidePatient}>
          <AppText variant="label" numberOfLines={2}>{patient.label ?? 'Unnamed record'}</AppText>
          <AppText variant="small">{`${ROLE_WORD[patient.role]} · Change`}</AppText>
        </Pressable>
      ) : null}
      {TABS.map((t) => {
        const active = t.match(path);
        const isLog = t.href === '/log';
        return (
          <Pressable
            key={t.href}
            accessibilityRole="link"
            accessibilityLabel={isLog ? 'Quick log' : t.label}
            accessibilityState={{ selected: active }}
            onPress={() => router.navigate(t.href)}
            style={[styles.sideItem, isLog ? styles.logTab : null, active && !isLog ? styles.tabActive : null]}
            testID={`side-${t.label}`}
          >
            <Text style={[styles.sideText, isLog ? { color: colors.primaryText } : null, active && !isLog ? { color: colors.primary } : null]}>
              {`${active && !isLog ? '▸ ' : ''}${isLog ? '+ Quick log' : t.label}`}
            </Text>
          </Pressable>
        );
      })}
      {patient?.role === 'owner' ? (
        <Pressable accessibilityRole="link" onPress={() => router.navigate('/settings')}
          style={[styles.sideItem, path.startsWith('/settings') ? styles.tabActive : null]}>
          <Text style={styles.sideText}>Record settings</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function BottomNav() {
  const path = usePathname();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.nav, { paddingBottom: Math.max(insets.bottom, space.xs) }]} accessibilityRole="tablist">
      <View style={styles.navInner}>
        {TABS.map((t) => {
          const active = t.match(path);
          const isLog = t.href === '/log';
          return (
            <Pressable
              key={t.href}
              accessibilityRole="tab"
              accessibilityLabel={isLog ? 'Quick log' : t.label}
              accessibilityState={{ selected: active }}
              onPress={() => router.navigate(t.href)}
              style={[styles.tab, isLog ? styles.logTab : null, active && !isLog ? styles.tabActive : null]}
              testID={`tab-${t.label}`}
            >
              <Text style={[styles.tabText, isLog ? { color: colors.primaryText } : null, active && !isLog ? { color: colors.primary, textDecorationLine: 'underline' } : null]}>
                {isLog ? '+ Log' : t.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  demo: { backgroundColor: colors.demo, paddingVertical: space.xs, paddingHorizontal: space.md },
  demoText: { color: colors.primaryText, fontSize: type.small, fontWeight: '700', textAlign: 'center' },
  patientBar: {
    flexDirection: 'row', alignItems: 'center', minHeight: TOUCH, paddingHorizontal: space.lg, paddingVertical: space.sm,
    backgroundColor: colors.surface, borderBottomWidth: 1, borderBottomColor: colors.border, gap: space.md,
  },
  side: { width: 232, backgroundColor: colors.surface, borderRightWidth: 1, borderRightColor: colors.border, paddingVertical: space.lg, paddingHorizontal: space.sm, gap: space.xs },
  sidePatient: { minHeight: TOUCH, padding: space.md, marginBottom: space.md, borderRadius: 10, borderWidth: 1, borderColor: colors.border },
  sideItem: { minHeight: TOUCH, justifyContent: 'center', paddingHorizontal: space.md, borderRadius: 10 },
  sideText: { fontSize: type.body, fontWeight: '700', color: colors.text },
  nav: { backgroundColor: colors.surface, borderTopWidth: 1, borderTopColor: colors.border },
  navInner: { flexDirection: 'row', width: '100%', maxWidth: MAX_WIDTH, alignSelf: 'center', paddingHorizontal: space.xs, paddingTop: space.xs, gap: 2 },
  tab: { flex: 1, minHeight: TOUCH + 8, alignItems: 'center', justifyContent: 'center', borderRadius: 10, paddingHorizontal: 2 },
  tabActive: { backgroundColor: colors.primarySoft },
  logTab: { backgroundColor: colors.primary },
  tabText: { fontSize: 15, fontWeight: '700', color: colors.text, textAlign: 'center' },
});
