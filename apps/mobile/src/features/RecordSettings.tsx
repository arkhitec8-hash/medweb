/**
 * Record settings, for the record's owner: who can see it, invites, export, erase.
 * And, for anyone signed in: accepting an invite code.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { router } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { FormKeys } from '../components/FormKeys';
import { AppText, Button, ButtonRow, Card, Choice, EmptyState, ErrorText, Field, LoadingText, Notice, Screen, Section } from '../components/ui';
import { errorMessage } from '../data/errors';
import type { NewInvite, Role } from '../data/rows';
import { exportFileName, saveJsonFile } from '../lib/exportFile';
import { formatDateTime } from '../lib/time';
import { useApp, usePatient } from '../state/AppState';
import { useWrite } from '../state/queries';
import { colors, space } from '../theme/tokens';

const ROLE_WORD: Record<Role, string> = { owner: 'Owner', carer: 'Carer (can add entries)', viewer: 'Viewer (can only look)' };
/** The word typed to confirm erasing. */
export const ERASE_WORD = 'ERASE';

export function RecordSettingsScreen() {
  const patient = usePatient();
  if (patient.role !== 'owner') {
    return (
      <Screen title="Record settings">
        <Notice title="Owner only">Only the record's owner can share, export or erase it.</Notice>
        <AcceptInviteCard />
      </Screen>
    );
  }
  return (
    <Screen title="Record settings" testID="record-settings">
      <AppText variant="small">{`Record: ${patient.label ?? 'Unnamed record'}`}</AppText>
      <PeopleSection patientId={patient.patient_id} />
      <InviteSection patientId={patient.patient_id} />
      <ExportSection patientId={patient.patient_id} label={patient.label} />
      <EraseSection patientId={patient.patient_id} label={patient.label} />
    </Screen>
  );
}

function PeopleSection(props: { patientId: string }) {
  const { repo } = useApp();
  const q = useQuery({ queryKey: ['access', props.patientId], queryFn: () => repo.listAccess(props.patientId) });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const qc = useQueryClient();
  const act = async (userId: string, fn: () => Promise<void>) => {
    setBusy(userId);
    setError(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['access', props.patientId] });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Section title="Who can see this record">
      {q.isLoading ? <LoadingText /> : q.error ? <ErrorText error={q.error} /> : null}
      {(q.data ?? []).map((a) => (
        <Card key={a.user_id}>
          <AppText variant="label">{a.is_me ? 'You' : a.display_name ?? 'Someone with access'}</AppText>
          <AppText variant="small">{ROLE_WORD[a.role]}</AppText>
          {!a.is_me ? (
            <ButtonRow>
              {a.role !== 'viewer' ? <Button compact variant="secondary" label="Make viewer" disabled={busy === a.user_id} onPress={() => act(a.user_id, () => repo.changeRole(props.patientId, a.user_id, 'viewer'))} /> : null}
              {a.role !== 'carer' ? <Button compact variant="secondary" label="Make carer" disabled={busy === a.user_id} onPress={() => act(a.user_id, () => repo.changeRole(props.patientId, a.user_id, 'carer'))} /> : null}
              <Button compact variant="attention" label="Remove access" accessibilityLabel={`Remove access for ${a.display_name ?? 'this person'}`} disabled={busy === a.user_id}
                onPress={() => act(a.user_id, () => repo.revokeAccess(props.patientId, a.user_id))} />
            </ButtonRow>
          ) : null}
        </Card>
      ))}
      {error ? <AppText color={colors.attention} variant="label">{error}</AppText> : null}
    </Section>
  );
}

function InviteSection(props: { patientId: string }) {
  const { repo } = useApp();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['invites', props.patientId], queryFn: () => repo.listInvites(props.patientId) });
  const [role, setRole] = useState<'carer' | 'viewer' | null>(null);
  const [created, setCreated] = useState<NewInvite | null>(null);
  const create = useWrite(() => repo.createInvite(props.patientId, role ?? 'viewer', 72));
  const revoke = useWrite((id: string) => repo.revokeInvite(id));
  const refresh = () => qc.invalidateQueries({ queryKey: ['invites', props.patientId] });
  return (
    <Section title="Invite someone">
      <AppText variant="small">They sign in to the app and type the code. It works once and expires after 3 days.</AppText>
      <Choice label="They will be able to" value={role} onChange={(v) => { setRole(v); setCreated(null); }} testID="invite-role" options={[
        { value: 'carer', label: 'Add entries (carer)' }, { value: 'viewer', label: 'Only look (viewer)' },
      ]} />
      <ButtonRow>
        <Button label="Create invite code" disabled={role === null || create.isPending}
          onPress={() => create.mutate(undefined, { onSuccess: (inv) => { setCreated(inv); void refresh(); } })} testID="create-invite" />
      </ButtonRow>
      {create.error ? <AppText color={colors.attention}>{errorMessage(create.error)}</AppText> : null}
      {created ? (
        <Notice tone="ok" title="Invite code (shown only now)" testID="invite-code">
          <AppText variant="title" style={{ letterSpacing: 2 }}>{created.code}</AppText>
          <AppText>{`Give this code to the person you are inviting. It expires ${formatDateTime(created.expires_at)}. It will not be shown again.`}</AppText>
          <Button compact variant="quiet" label="I have noted it, hide it" onPress={() => setCreated(null)} />
        </Notice>
      ) : null}
      <AppText variant="label" style={{ marginTop: space.lg }}>Open invites</AppText>
      {q.data && q.data.length === 0 ? <EmptyState>No open invites.</EmptyState> : null}
      {(q.data ?? []).map((i) => (
        <Card key={i.id}>
          <AppText>{`${ROLE_WORD[i.role]} · expires ${formatDateTime(i.expires_at)}`}</AppText>
          <ButtonRow>
            <Button compact variant="secondary" label="Withdraw invite" disabled={revoke.isPending} onPress={() => revoke.mutate(i.id, { onSuccess: () => void refresh() })} />
          </ButtonRow>
        </Card>
      ))}
      {revoke.error ? <AppText color={colors.attention}>{errorMessage(revoke.error)}</AppText> : null}
    </Section>
  );
}

function ExportSection(props: { patientId: string; label: string | null }) {
  const { repo } = useApp();
  const [state, setState] = useState<{ busy: boolean; done: string | null; error: string | null }>({ busy: false, done: null, error: null });
  const run = async () => {
    setState({ busy: true, done: null, error: null });
    try {
      const data = await repo.exportPatient(props.patientId);
      const how = await saveJsonFile(exportFileName(props.label, Date.now()), data);
      setState({ busy: false, done: how === 'downloaded' ? 'The file has been downloaded.' : 'The file was offered to share or save.', error: null });
    } catch (e) {
      setState({ busy: false, done: null, error: errorMessage(e) });
    }
  };
  return (
    <Section title="Export">
      <AppText variant="small">A complete copy of this record as one file (JSON), including corrected entries and the change history. Keep it somewhere private: it is health information.</AppText>
      <ButtonRow>
        <Button variant="secondary" label={state.busy ? 'Preparing…' : 'Export my data'} disabled={state.busy} onPress={run} />
      </ButtonRow>
      {state.done ? <AppText variant="label">{state.done}</AppText> : null}
      {state.error ? <AppText color={colors.attention}>{state.error}</AppText> : null}
    </Section>
  );
}

function EraseSection(props: { patientId: string; label: string | null }) {
  const { repo, patients, selectPatient } = useApp();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const confirmed = typed.trim().toUpperCase() === ERASE_WORD;
  const erase = async () => {
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      // The database's own confirmation is the record id; the person confirms by typing the word.
      await repo.erasePatient(props.patientId, props.patientId);
      const next = patients.find((p) => p.patient_id !== props.patientId);
      if (next) selectPatient(next.patient_id);
      await qc.resetQueries();
      router.replace('/');
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <Section title="Erase this record">
      {!open ? (
        <ButtonRow>
          <Button variant="secondary" label="Erase this record…" onPress={() => setOpen(true)} />
        </ButtonRow>
      ) : (
        <FormKeys onSubmit={erase} onEscape={() => setOpen(false)}>
          <Notice tone="attention" title="This cannot be undone">
            {`Erasing deletes everything in “${props.label ?? 'this record'}” for everyone who can see it: medicines, doses, symptoms, visits and the change history. It cannot be undone from the app. Backups of the service are kept for a retention period before they too are removed. Export your data first if you may want it.`}
          </Notice>
          <Field label={`To confirm, type ${ERASE_WORD}`} value={typed} onChangeText={setTyped} autoCapitalize="none" testID="erase-confirm" />
          {error ? <AppText color={colors.attention}>{error}</AppText> : null}
          <ButtonRow>
            <Button variant="attention" label={busy ? 'Erasing…' : 'Erase permanently'} disabled={!confirmed || busy} onPress={erase} testID="erase" />
            <Button variant="secondary" label="Cancel" onPress={() => { setOpen(false); setTyped(''); }} />
          </ButtonRow>
        </FormKeys>
      )}
    </Section>
  );
}

/** Accept an invite code. Shown on first run (no record yet), in Records, and here. */
export function AcceptInviteCard(props: { onAccepted?: (patientId: string) => void }) {
  const { repo, selectPatient, user, mode } = useApp();
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'attention'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const accept = async () => {
    if (code.trim().length < 10) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await repo.acceptInvite(code);
      if (res.status === 'accepted' || res.status === 'already_has_access') {
        await qc.invalidateQueries({ queryKey: ['patients', user?.id ?? null] });
        selectPatient(res.patient_id);
        setMsg({ tone: 'ok', text: res.status === 'accepted' ? 'Done. You now have access to this record.' : 'You already have access to this record.' });
        setCode('');
        props.onAccepted?.(res.patient_id);
      } else if (res.status === 'rate_limited') {
        setMsg({ tone: 'attention', text: 'Too many tries. Please wait a while and try again.' });
      } else {
        setMsg({ tone: 'attention', text: 'That code did not work. It may be mistyped, already used, withdrawn or expired.' });
      }
    } catch (e) {
      setMsg({ tone: 'attention', text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Have an invite code?">
      <FormKeys onSubmit={accept}>
        <Field label="Invite code" value={code} onChangeText={setCode} autoCapitalize="none" placeholder="XXXXX-XXXXX" testID="invite-input"
          hint={mode === 'demo' ? 'In the demo, try the code DEMO2-INVTE.' : undefined} />
        <ButtonRow>
          <Button label="Use code" disabled={busy || code.trim().length < 10} onPress={accept} />
        </ButtonRow>
        {msg ? <View style={{ marginTop: space.sm }}><Notice tone={msg.tone}>{msg.text}</Notice></View> : null}
      </FormKeys>
    </Section>
  );
}
