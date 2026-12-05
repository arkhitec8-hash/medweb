/** Switch between the records you can see, name them on this device, sign out or reset the demo. */
import { router } from 'expo-router';
import { useState } from 'react';
import { AppText, Button, ButtonRow, Card, Field, Notice, Screen, Section } from '../components/ui';
import { DemoRepo } from '../data/demo/DemoRepo';
import { useApp } from '../state/AppState';
import { useQueryClient } from '@tanstack/react-query';
import { CreatePatientScreen } from './CreatePatient';
import { AcceptInviteCard } from './RecordSettings';

const ROLE_TEXT = { owner: 'Owner: can add and change everything', carer: 'Carer: can add entries', viewer: 'View only' } as const;

export function PatientsScreen() {
  const app = useApp();
  const qc = useQueryClient();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  if (adding) return <CreatePatientScreen onCreated={() => { setAdding(false); router.navigate('/'); }} />;
  return (
    <Screen title="Records">
      <AppText variant="small">Records you can see. Choose whose record to look at.</AppText>
      {app.patients.map((p) => {
        const current = p.patient_id === app.patient?.patient_id;
        return (
          <Card key={p.patient_id}>
            <AppText variant="heading">{`${current ? '✓ ' : ''}${p.label ?? 'Unnamed record'}`}</AppText>
            <AppText variant="small">{ROLE_TEXT[p.role]}</AppText>
            <AppText variant="small">{`Time zone: ${p.time_zone}`}</AppText>
            <ButtonRow>
              {!current ? <Button label="Switch to this record" accessibilityLabel={`Switch to ${p.label ?? 'this record'}`} onPress={() => { app.selectPatient(p.patient_id); router.navigate('/'); }} /> : null}
              <Button variant="secondary" compact label="Rename on this device" onPress={() => { setRenaming(p.patient_id); setName(p.label ?? ''); }} />
            </ButtonRow>
            {renaming === p.patient_id ? (
              <>
                <Field label="Name shown on this device" value={name} onChangeText={setName} />
                <ButtonRow>
                  <Button label="Save name" onPress={async () => { await app.repo.setPatientLabel(p.patient_id, name); setRenaming(null); await qc.invalidateQueries({ queryKey: ['patients'] }); }} />
                  <Button variant="secondary" label="Cancel" onPress={() => setRenaming(null)} />
                </ButtonRow>
              </>
            ) : null}
          </Card>
        );
      })}
      <ButtonRow>
        {app.patient?.role === 'owner' ? <Button variant="secondary" label="Sharing, export and erase" onPress={() => router.push('/settings')} /> : null}
        <Button variant="secondary" label="Start another record" onPress={() => setAdding(true)} />
      </ButtonRow>
      <AcceptInviteCard onAccepted={() => router.navigate('/')} />
      <Section title="This device">
        {app.repo instanceof DemoRepo ? (
          <>
            <Notice tone="demo" title="Demo data">Everything here is fictional and stays on this device. Nothing is sent anywhere.</Notice>
            <ButtonRow>
              <Button variant="secondary" label="Start the demo again" onPress={async () => {
                await (app.repo as DemoRepo).reset();
                await qc.resetQueries();
                router.navigate('/');
              }} />
            </ButtonRow>
          </>
        ) : (
          <ButtonRow>
            <Button variant="secondary" label="Sign out" onPress={async () => { await app.repo.auth.signOut(); app.setUser(null); }} />
          </ButtonRow>
        )}
      </Section>
    </Screen>
  );
}
