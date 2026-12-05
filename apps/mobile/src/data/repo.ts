/**
 * The app's typed data layer. Two implementations:
 *  - SupabaseRepo: calls the approved actions (RPCs) and reads through row-level security;
 *  - DemoRepo: fictional data on this device, dose checks by the dose engine.
 * Screens use only this interface (through the hooks in queries.ts).
 *
 * Seams for later features (no UI yet): documents/photos attach through `source_document_id`
 * on records; sharing goes through grant/revoke actions; export reads patient_timeline.
 */
import type { CheckResult } from '@medweb/dose-engine';
import type {
  AcceptInviteResult, AccessEntry, EpisodeRow, InviteEntry, MedicationData, NewInvite, PatientSummary, PractitionerRow, Role,
  ScheduledSlot, SymptomThreadRow, TimelineRow, VoidableTable,
} from './rows';

export type RepoMode = 'demo' | 'supabase';

export interface AuthUser {
  id: string;
  email: string | null;
}

export interface AuthPort {
  /** Current user, or null when signed out. */
  currentUser(): Promise<AuthUser | null>;
  /** Sends a one-time code to the email address. */
  requestCode(email: string): Promise<void>;
  verifyCode(email: string, code: string): Promise<AuthUser>;
  signOut(): Promise<void>;
  onChange(listener: (user: AuthUser | null) => void): () => void;
}

export interface NewIngredient {
  name: string;
  strength_mg_per_unit: number;
}

export interface NewMedication {
  name: string;
  form: string;
  release_type: 'immediate' | 'modified';
  unit_label: string;
  ingredients: NewIngredient[];
  note?: string | null;
}

/** Keys accepted by start_regimen / change_regimen (supabase 0005 _regimen_keys_check). */
export interface RegimenFields {
  kind: 'scheduled' | 'as_needed';
  schedule_times: string[] | null;
  units_per_dose: number;
  as_needed_reason: string | null;
  min_interval_minutes: number | null;
  counts_toward_ingredient_total: boolean;
  exclusion_authorised_by: string | null;
  exclusion_reason: string | null;
  rule_prescriber: string | null;
  rule_date: string | null;
  rule_text: string | null;
  started_on: string | null;
  note: string | null;
}

export interface NewDoseLimit {
  scope: 'ingredient' | 'regimen';
  window_hours: number;
  max_amount: number;
  unit: 'mg' | 'unit';
  ingredient: string | null;
  regimen_id: string | null;
  source_prescriber: string | null;
  source_date: string | null;
  source_text: string | null;
  note: string | null;
}

export interface LogDoseRequest {
  regimen_id: string;
  units: number;
  /** UTC instant, or null for "now" by the authority's own clock (so a dose logged now is never "back-dated"). */
  taken_at: string | null;
  /** IANA zone of the device when logging. */
  time_zone: string;
  status: 'taken' | 'skipped';
  note: string | null;
  acknowledge_over_limit: boolean;
  /** Which scheduled time this answers (scheduled regimens, from Today). Never affects the check. */
  scheduled_slot: ScheduledSlot | null;
}

export interface LogDoseResult {
  dose_event_id: string;
  /** The authoritative check stored with the dose (null for a skipped dose). */
  check: CheckResult | null;
}

export interface NewSymptomEntry {
  thread_id: string;
  severity: number | null;
  recorded_at: string;
  character: string | null;
  better_with: string | null;
  worse_with: string | null;
  note: string | null;
  episode_id: string | null;
}

export interface NewMeasurement {
  kind: string;
  value: number;
  unit: string;
  measured_at: string;
  note: string | null;
  episode_id: string | null;
}

export interface NewThread {
  title: string;
  body_site: string | null;
  onset_at: string | null;
  note: string | null;
}

export interface NewExplanation {
  thread_id: string;
  text: string;
  /** Who said it (a practitioner is found or created by this name). */
  said_by: string;
  stated_on: string;
  status: 'proposed' | 'confirmed' | 'ruled_out';
  supersedes_id: string | null;
}

/** The record types the "Visits and events" forms add, with their database columns. */
export interface NewEncounter {
  occurred_at: string;
  kind: 'clinic_visit' | 'gp_visit' | 'emergency' | 'telehealth' | 'ward_round' | 'home_visit' | 'phone' | 'other';
  /** Practitioner name: found or created. */
  practitioner_name: string | null;
  reason: string | null;
  doctor_said: string | null;
  note: string | null;
}
export interface NewProcedure {
  kind: string;
  performed_at: string;
  body_site: string | null;
  side: 'left' | 'right' | 'bilateral' | 'midline' | 'not_applicable' | null;
  amount: number | null;
  amount_unit: string | null;
  findings: string | null;
  note: string | null;
}
export interface NewTreatmentCycle {
  protocol_name: string;
  cycle_number: number | null;
  start_date: string;
  end_date: string | null;
  drugs_text: string | null;
  note: string | null;
}
export interface NewHospitalStay {
  admitted_at: string;
  discharged_at: string | null;
  facility: string | null;
  ward: string | null;
  reason: string | null;
  note: string | null;
}
export interface NewTestResult {
  name: string;
  value_numeric: number | null;
  value_text: string | null;
  unit: string | null;
  reference_range: string | null;
  resulted_at: string;
  note: string | null;
}

export type NewEvent =
  | { table: 'encounter'; fields: NewEncounter }
  | { table: 'procedure'; fields: NewProcedure }
  | { table: 'treatment_cycle'; fields: NewTreatmentCycle }
  | { table: 'hospital_stay'; fields: NewHospitalStay }
  | { table: 'test_result'; fields: NewTestResult };

export interface HealthRepo {
  readonly mode: RepoMode;
  readonly auth: AuthPort;

  listPatients(): Promise<PatientSummary[]>;
  createPatient(timeZone: string): Promise<string>;
  /** Device-local nickname for a patient (no names are stored with health data). */
  setPatientLabel(patientId: string, label: string): Promise<void>;

  loadMedicationData(patientId: string): Promise<MedicationData>;
  addMedication(patientId: string, med: NewMedication): Promise<string>;
  startRegimen(medicationId: string, fields: RegimenFields): Promise<string>;
  changeRegimen(regimenId: string, fields: RegimenFields, reason: string): Promise<string>;
  stopRegimen(regimenId: string, reason: string): Promise<void>;
  setDoseLimit(patientId: string, limit: NewDoseLimit): Promise<string>;
  /** Read-only preview by the authority (database or, in demo mode, the engine). */
  checkDose(regimenId: string, units: number, at: string): Promise<CheckResult>;
  /** Throws RepoError 'needs_acknowledgement' (with the authoritative check) or 'future_dated'. */
  logDose(req: LogDoseRequest): Promise<LogDoseResult>;

  voidRecord(table: VoidableTable, id: string, reason: string): Promise<void>;

  listThreads(patientId: string): Promise<SymptomThreadRow[]>;
  createThread(patientId: string, thread: NewThread): Promise<string>;
  setThreadCauseKnown(threadId: string, causeKnown: boolean): Promise<void>;
  threadStory(threadId: string): Promise<TimelineRow[]>;
  openEpisodes(patientId: string): Promise<EpisodeRow[]>;
  startEpisode(patientId: string, threadId: string, startedAt: string, note: string | null): Promise<string>;
  endEpisode(episodeId: string, endedAt: string): Promise<void>;
  logSymptomEntry(entry: NewSymptomEntry): Promise<string>;
  logMeasurement(patientId: string, m: NewMeasurement): Promise<string>;
  addExplanation(patientId: string, e: NewExplanation): Promise<string>;
  listPractitioners(patientId: string): Promise<PractitionerRow[]>;
  /** Adds a visit/procedure/cycle/stay/test result, optionally linked to a symptom thread. */
  addEvent(patientId: string, event: NewEvent, linkThreadId: string | null): Promise<string>;

  /** Link two records of one patient (link_records); returns the link id. */
  linkRecords(from: { table: VoidableTable; id: string }, to: { table: VoidableTable; id: string }, relation?: string): Promise<string>;
  unlinkRecords(linkId: string, reason: string): Promise<void>;

  timeline(patientId: string, from: string | null, to: string | null): Promise<TimelineRow[]>;

  // --- Sharing, export, erasure (owner) ---
  listAccess(patientId: string): Promise<AccessEntry[]>;
  listInvites(patientId: string): Promise<InviteEntry[]>;
  createInvite(patientId: string, role: 'carer' | 'viewer', expiresInHours: number): Promise<NewInvite>;
  revokeInvite(inviteId: string): Promise<void>;
  /** Any signed-in user. */
  acceptInvite(code: string): Promise<AcceptInviteResult>;
  changeRole(patientId: string, userId: string, role: Role): Promise<void>;
  revokeAccess(patientId: string, userId: string): Promise<void>;
  /** The complete record as one JSON document (export_patient_data). */
  exportPatient(patientId: string): Promise<unknown>;
  /** Permanent. The database requires the patient id as confirmation. */
  erasePatient(patientId: string, confirmation: string): Promise<void>;
}

export function canWrite(role: Role | null | undefined): boolean {
  return role === 'owner' || role === 'carer';
}
