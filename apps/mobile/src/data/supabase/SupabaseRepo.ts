/**
 * HealthRepo against Supabase. Every change to medicines and doses goes through the approved
 * actions (supabase/README.md); other health records are inserted directly, as the README allows,
 * under row-level security. Reads go through RLS-protected selects and the timeline functions.
 *
 * Not yet run against a real Supabase project (none exists); the action names and parameters
 * follow supabase/migrations 0001-0005 and are covered by SupabaseRepo.test.ts with a fake client.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { CheckResult } from '@medweb/dose-engine';
import { fromPostgrestError, RepoError } from '../errors';
import type {
  AuthPort, AuthUser, HealthRepo, LogDoseRequest, LogDoseResult, NewDoseLimit, NewEvent, NewExplanation,
  NewMeasurement, NewMedication, NewSymptomEntry, NewThread, RegimenFields,
} from '../repo';
import type {
  AcceptInviteResult, AccessEntry, DoseLimitRow, EpisodeRow, InviteEntry, MedicationData, MedicationRow, NewInvite,
  PatientSummary, PractitionerRow, RegimenRow, Role, SymptomThreadRow, TimelineRow, VoidableTable,
} from '../rows';
import { parseLoadDoseInputs } from '../engineMapping';
import type { KeyValueStore } from '../demo/store';

const LABELS_KEY = 'medweb.patientLabels.v1';
const PAGE = 1000;
/** Back-dating reaches at most this far, so the dose history loaded covers it plus the longest window. */
export const BACKDATE_HISTORY_DAYS = 31;

interface PgResult<T> {
  data: T | null;
  error: { code?: string; message?: string; details?: string | null } | null;
}

function unwrap<T>(r: PgResult<T>): T {
  if (r.error) throw fromPostgrestError(r.error);
  return r.data as T;
}

export class SupabaseRepo implements HealthRepo {
  readonly mode = 'supabase' as const;
  readonly auth: AuthPort;

  constructor(private readonly sb: SupabaseClient, private readonly local: KeyValueStore, private readonly now: () => number = () => Date.now()) {
    const toUser = (u: { id: string; email?: string | null } | null | undefined): AuthUser | null =>
      u ? { id: u.id, email: u.email ?? null } : null;
    this.auth = {
      currentUser: async () => {
        const { data } = await sb.auth.getSession();
        return toUser(data.session?.user);
      },
      requestCode: async (email) => {
        const { error } = await sb.auth.signInWithOtp({ email: email.trim(), options: { shouldCreateUser: true } });
        if (error) throw new RepoError('invalid', error.message);
      },
      verifyCode: async (email, code) => {
        const { data, error } = await sb.auth.verifyOtp({ email: email.trim(), token: code.trim(), type: 'email' });
        if (error || !data.user) throw new RepoError('invalid', error?.message ?? 'That code did not work.');
        return toUser(data.user) as AuthUser;
      },
      signOut: async () => {
        await sb.auth.signOut();
      },
      onChange: (listener) => {
        const { data } = sb.auth.onAuthStateChange((_event, session) => listener(toUser(session?.user)));
        return () => data.subscription.unsubscribe();
      },
    };
  }

  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    return unwrap((await this.sb.rpc(fn, args)) as PgResult<T>);
  }

  private async uid(): Promise<string> {
    const u = await this.auth.currentUser();
    if (!u) throw new RepoError('not_signed_in', 'Please sign in again.');
    return u.id;
  }

  /** Every row of a filtered select, past PostgREST's page size. */
  private async selectAll<T>(table: string, columns: string, filter: (q: any) => any): Promise<T[]> {
    const out: T[] = [];
    for (let from = 0; ; from += PAGE) {
      const q = filter(this.sb.from(table).select(columns)).order('id').range(from, from + PAGE - 1);
      const rows = unwrap((await q) as PgResult<T[]>) ?? [];
      out.push(...rows);
      if (rows.length < PAGE) return out;
    }
  }

  private async labels(): Promise<Record<string, string>> {
    try {
      return JSON.parse((await this.local.getItem(LABELS_KEY)) ?? '{}') as Record<string, string>;
    } catch {
      return {};
    }
  }

  // --- Patients ------------------------------------------------------------------------------

  async listPatients(): Promise<PatientSummary[]> {
    const uid = await this.uid();
    const rows = await this.selectAll<{ patient_id: string; role: Role; patient: { time_zone: string } | null }>(
      'patient_access', 'patient_id, role, patient:patient_id(time_zone)',
      (q) => q.eq('user_id', uid).is('revoked_at', null),
    );
    const labels = await this.labels();
    return rows.map((r) => ({
      patient_id: r.patient_id, role: r.role, time_zone: r.patient?.time_zone ?? 'UTC', label: labels[r.patient_id] ?? null,
    }));
  }

  async createPatient(timeZone: string): Promise<string> {
    return this.rpc<string>('create_patient', { p_time_zone: timeZone });
  }

  async setPatientLabel(patientId: string, label: string): Promise<void> {
    const labels = await this.labels();
    labels[patientId] = label.trim();
    await this.local.setItem(LABELS_KEY, JSON.stringify(labels));
  }

  // --- Medicines -----------------------------------------------------------------------------

  async loadMedicationData(patientId: string): Promise<MedicationData> {
    const byPatient = (q: any) => q.eq('patient_id', patientId);
    const [patient, meds, regimens, limits] = await Promise.all([
      this.sb.from('patient').select('time_zone').eq('id', patientId).single().then((r) => unwrap(r as PgResult<{ time_zone: string }>)),
      this.selectAll<Omit<MedicationRow, 'ingredients'> & { medication_ingredient: { ingredient: string; strength_mg_per_unit: number; voided_at: string | null }[] }>(
        'medication', '*, medication_ingredient(ingredient, strength_mg_per_unit, voided_at)', byPatient),
      this.selectAll<RegimenRow>('regimen', '*', byPatient),
      this.selectAll<DoseLimitRow>('dose_limit', '*', byPatient),
    ]);
    // Enough history for every rule at any time back-dating can reach.
    const longestWindowH = Math.max(24, ...limits.map((l) => l.window_hours), ...regimens.map((r) => (r.min_interval_minutes ?? 0) / 60));
    const eventsSince = new Date(this.now() - (longestWindowH + BACKDATE_HISTORY_DAYS * 24) * 3_600_000).toISOString();
    const inputs = parseLoadDoseInputs(await this.rpc<unknown>('load_dose_inputs', { p_patient_id: patientId, p_events_since: eventsSince }));
    return {
      patient_id: patientId,
      time_zone: patient.time_zone,
      medications: meds.map(({ medication_ingredient, ...m }) => ({
        ...m,
        ingredients: (medication_ingredient ?? [])
          .filter((i) => i.voided_at === null)
          .map((i) => ({ ingredient: i.ingredient, strength_mg_per_unit: i.strength_mg_per_unit })),
      })),
      regimens,
      limits,
      inputs,
    };
  }

  async addMedication(patientId: string, m: NewMedication): Promise<string> {
    return this.rpc<string>('add_medication', {
      p_patient_id: patientId, p_name: m.name, p_form: m.form, p_release_type: m.release_type, p_unit_label: m.unit_label,
      p_ingredients: m.ingredients.map((i) => ({ name: i.name, strength_mg_per_unit: i.strength_mg_per_unit })),
      p_note: m.note ?? null,
    });
  }

  async startRegimen(medicationId: string, f: RegimenFields): Promise<string> {
    return this.rpc<string>('start_regimen', { p_medication_id: medicationId, p_regimen: regimenJson(f) });
  }

  async changeRegimen(regimenId: string, f: RegimenFields, reason: string): Promise<string> {
    const changes = regimenJson(f);
    if (changes.started_on === null) delete changes.started_on; // keep the original start date
    return this.rpc<string>('change_regimen', { p_regimen_id: regimenId, p_changes: changes, p_reason: reason });
  }

  async stopRegimen(regimenId: string, reason: string): Promise<void> {
    await this.rpc<null>('stop_regimen', { p_regimen_id: regimenId, p_reason: reason });
  }

  async setDoseLimit(patientId: string, l: NewDoseLimit): Promise<string> {
    return this.rpc<string>('set_dose_limit', {
      p_patient_id: patientId, p_scope: l.scope, p_window_hours: l.window_hours, p_max_amount: l.max_amount, p_unit: l.unit,
      p_ingredient: l.ingredient, p_regimen_id: l.regimen_id, p_source_prescriber: l.source_prescriber,
      p_source_date: l.source_date, p_source_text: l.source_text, p_note: l.note,
    });
  }

  async checkDose(regimenId: string, units: number, at: string): Promise<CheckResult> {
    return this.rpc<CheckResult>('check_dose', { p_regimen_id: regimenId, p_units: units, p_at: at });
  }

  async logDose(req: LogDoseRequest): Promise<LogDoseResult> {
    return this.rpc<LogDoseResult>('log_dose', {
      p_regimen_id: req.regimen_id, p_units: req.units, p_taken_at: req.taken_at, p_time_zone: req.time_zone,
      p_status: req.status, p_note: req.note, p_acknowledge_over_limit: req.acknowledge_over_limit,
      p_scheduled_date: req.scheduled_slot?.date ?? null, p_scheduled_time: req.scheduled_slot?.time ?? null,
    });
  }

  async voidRecord(table: VoidableTable, id: string, reason: string): Promise<void> {
    await this.rpc<null>('void_record', { p_table: table, p_id: id, p_reason: reason });
  }

  // --- Problems, quick logs -------------------------------------------------------------------

  async listThreads(patientId: string): Promise<SymptomThreadRow[]> {
    return this.selectAll<SymptomThreadRow>('symptom_thread', '*', (q) => q.eq('patient_id', patientId).is('voided_at', null));
  }

  async createThread(patientId: string, t: NewThread): Promise<string> {
    return this.rpc<string>('create_symptom_thread', {
      p_patient_id: patientId, p_title: t.title, p_body_site: t.body_site, p_onset_at: t.onset_at, p_note: t.note,
    });
  }

  /** symptom_thread is an editable table with no action for this; a direct update under RLS, as the README allows. */
  async setThreadCauseKnown(threadId: string, causeKnown: boolean): Promise<void> {
    unwrap((await this.sb.from('symptom_thread').update({ cause_known: causeKnown }).eq('id', threadId)) as PgResult<null>);
  }

  async threadStory(threadId: string): Promise<TimelineRow[]> {
    return this.rpc<TimelineRow[]>('thread_story', { p_thread_id: threadId });
  }

  async openEpisodes(patientId: string): Promise<EpisodeRow[]> {
    return this.selectAll<EpisodeRow>('episode', '*', (q) => q.eq('patient_id', patientId).is('ended_at', null).is('voided_at', null));
  }

  async startEpisode(_patientId: string, threadId: string, startedAt: string, note: string | null): Promise<string> {
    return this.rpc<string>('start_episode', { p_thread_id: threadId, p_started_at: startedAt, p_note: note });
  }

  async endEpisode(episodeId: string, endedAt: string): Promise<void> {
    await this.rpc<null>('end_episode', { p_episode_id: episodeId, p_ended_at: endedAt });
  }

  async logSymptomEntry(e: NewSymptomEntry): Promise<string> {
    return this.rpc<string>('log_symptom_entry', {
      p_thread_id: e.thread_id, p_severity: e.severity, p_recorded_at: e.recorded_at, p_character: e.character,
      p_better_with: e.better_with, p_worse_with: e.worse_with, p_note: e.note, p_episode_id: e.episode_id,
    });
  }

  async logMeasurement(patientId: string, m: NewMeasurement): Promise<string> {
    return this.rpc<string>('log_measurement', {
      p_patient_id: patientId, p_kind: m.kind, p_value: m.value, p_unit: m.unit, p_measured_at: m.measured_at,
      p_note: m.note, p_episode_id: m.episode_id,
    });
  }

  async addExplanation(_patientId: string, e: NewExplanation): Promise<string> {
    return this.rpc<string>('add_explanation', {
      p_thread_id: e.thread_id, p_text: e.text, p_status: e.status, p_stated_on: e.stated_on,
      p_practitioner_name: e.said_by, p_supersedes_id: e.supersedes_id,
    });
  }

  async listPractitioners(patientId: string): Promise<PractitionerRow[]> {
    return this.selectAll<PractitionerRow>('practitioner', '*', (q) => q.eq('patient_id', patientId).is('voided_at', null));
  }

  /** Each add_* action adds the record and, with p_symptom_thread_id, links it in the same transaction. */
  async addEvent(patientId: string, event: NewEvent, linkThreadId: string | null): Promise<string> {
    const p = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [`p_${k}`, v]));
    const link = { p_patient_id: patientId, p_symptom_thread_id: linkThreadId, p_link_relation: 'related' };
    switch (event.table) {
      case 'encounter': {
        const { practitioner_name, ...rest } = event.fields;
        return this.rpc<string>('add_encounter', { ...p(rest), p_practitioner_name: practitioner_name?.trim() || null, ...link });
      }
      case 'procedure': return this.rpc<string>('add_procedure', { ...p({ ...event.fields }), ...link });
      case 'treatment_cycle': return this.rpc<string>('add_treatment_cycle', { ...p({ ...event.fields }), ...link });
      case 'hospital_stay': return this.rpc<string>('add_hospital_stay', { ...p({ ...event.fields }), ...link });
      case 'test_result': return this.rpc<string>('add_test_result', { ...p({ ...event.fields }), ...link });
    }
  }

  async linkRecords(from: { table: VoidableTable; id: string }, to: { table: VoidableTable; id: string }, relation = 'related'): Promise<string> {
    return this.rpc<string>('link_records', { p_from_table: from.table, p_from_id: from.id, p_to_table: to.table, p_to_id: to.id, p_relation: relation });
  }

  async unlinkRecords(linkId: string, reason: string): Promise<void> {
    await this.rpc<null>('unlink_records', { p_link_id: linkId, p_reason: reason.trim() || 'unlinked' });
  }

  // --- Sharing, export, erasure ----------------------------------------------------------------

  async listAccess(patientId: string): Promise<AccessEntry[]> {
    const me = await this.uid();
    const rows = await this.selectAll<{ user_id: string; role: Role; created_at: string }>(
      'patient_access', 'user_id, role, created_at', (q) => q.eq('patient_id', patientId).is('revoked_at', null));
    const ids = rows.map((r) => r.user_id);
    const names = ids.length === 0 ? [] : await this.selectAll<{ id: string; display_name: string }>('profile', 'id, display_name', (q) => q.in('id', ids));
    return rows.map((r) => ({
      user_id: r.user_id, role: r.role, is_me: r.user_id === me, since: r.created_at,
      display_name: names.find((n) => n.id === r.user_id)?.display_name ?? null,
    }));
  }

  async listInvites(patientId: string): Promise<InviteEntry[]> {
    const nowIso = new Date(this.now()).toISOString();
    return this.selectAll<InviteEntry>('patient_invite', 'id, role, created_at, expires_at',
      (q) => q.eq('patient_id', patientId).is('used_at', null).is('revoked_at', null).gt('expires_at', nowIso));
  }

  async createInvite(patientId: string, role: 'carer' | 'viewer', expiresInHours: number): Promise<NewInvite> {
    return this.rpc<NewInvite>('create_patient_invite', { p_patient_id: patientId, p_role: role, p_expires_in_hours: expiresInHours });
  }

  async revokeInvite(inviteId: string): Promise<void> {
    await this.rpc<null>('revoke_patient_invite', { p_invite_id: inviteId });
  }

  async acceptInvite(code: string): Promise<AcceptInviteResult> {
    return this.rpc<AcceptInviteResult>('accept_patient_invite', { p_code: code.trim() });
  }

  async changeRole(patientId: string, userId: string, role: Role): Promise<void> {
    await this.rpc<unknown>('grant_patient_access', { p_patient_id: patientId, p_user_id: userId, p_role: role });
  }

  async revokeAccess(patientId: string, userId: string): Promise<void> {
    await this.rpc<null>('revoke_patient_access', { p_patient_id: patientId, p_user_id: userId });
  }

  async exportPatient(patientId: string): Promise<unknown> {
    return this.rpc<unknown>('export_patient_data', { p_patient_id: patientId });
  }

  async erasePatient(patientId: string, confirmation: string): Promise<void> {
    await this.rpc<unknown>('erase_patient', { p_patient_id: patientId, p_confirmation: confirmation });
  }

  async timeline(patientId: string, from: string | null, to: string | null): Promise<TimelineRow[]> {
    return this.rpc<TimelineRow[]>('patient_timeline', { p_patient_id: patientId, p_from: from, p_to: to });
  }
}

/** RegimenFields -> the jsonb start_regimen / change_regimen accept (only allowed keys). */
export function regimenJson(f: RegimenFields): Record<string, unknown> {
  return {
    kind: f.kind,
    schedule_times: f.kind === 'scheduled' ? f.schedule_times : null,
    units_per_dose: f.units_per_dose,
    as_needed_reason: f.kind === 'as_needed' ? f.as_needed_reason : null,
    min_interval_minutes: f.min_interval_minutes,
    counts_toward_ingredient_total: f.counts_toward_ingredient_total,
    exclusion_authorised_by: f.counts_toward_ingredient_total ? null : f.exclusion_authorised_by,
    exclusion_reason: f.counts_toward_ingredient_total ? null : f.exclusion_reason,
    rule_prescriber: f.rule_prescriber,
    rule_date: f.rule_date,
    rule_text: f.rule_text,
    started_on: f.started_on,
    note: f.note,
  };
}
