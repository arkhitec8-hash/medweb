/**
 * Row shapes as the database returns them (supabase/migrations 0001-0005), shared by both
 * implementations of HealthRepo. The demo implementation stores exactly these shapes, so the
 * mapping to dose-engine inputs (engineMapping.ts) is the same code path in demo and Supabase mode.
 *
 * Instants are ISO 8601 strings as PostgREST returns them (e.g. "2026-12-05T14:00:00+00:00");
 * dates are "YYYY-MM-DD"; `numeric` columns arrive as JSON numbers (or strings; both accepted).
 */

export type Role = 'owner' | 'carer' | 'viewer';
export type NumericValue = number | string;

export interface PatientSummary {
  patient_id: string;
  role: Role;
  time_zone: string;
  /** Device-local nickname; patients carry no names in the database. */
  label: string | null;
}

interface RecordColumns {
  id: string;
  patient_id: string;
  created_at: string;
  voided_at: string | null;
  void_reason?: string | null;
}

export interface MedicationIngredientRow {
  ingredient: string;
  strength_mg_per_unit: NumericValue;
}

export interface MedicationRow extends RecordColumns {
  name: string;
  form: string;
  release_type: 'immediate' | 'modified';
  unit_label: string;
  note: string | null;
  /** Versions made by correcting a product share this (the original's id). */
  product_lineage_id: string;
  supersedes_id: string | null;
  superseded_by_id: string | null;
  /** Non-voided ingredients (embedded medication_ingredient rows). */
  ingredients: MedicationIngredientRow[];
}

export interface RegimenRow extends RecordColumns {
  medication_id: string;
  lineage_id: string;
  kind: 'scheduled' | 'as_needed';
  /** Postgres time[]: "07:00:00" (or "07:00"). */
  schedule_times: string[] | null;
  units_per_dose: NumericValue;
  as_needed_reason: string | null;
  min_interval_minutes: number | null;
  counts_toward_ingredient_total: boolean;
  exclusion_authorised_by: string | null;
  exclusion_reason: string | null;
  rule_prescriber: string | null;
  rule_date: string | null;
  rule_text: string | null;
  started_on: string | null;
  status: 'active' | 'stopped';
  stopped_at: string | null;
  stop_reason: string | null;
  supersedes_id: string | null;
  superseded_by_id: string | null;
  note: string | null;
}

export interface DoseLimitRow extends RecordColumns {
  scope: 'ingredient' | 'regimen';
  ingredient: string | null;
  regimen_id: string | null;
  window_hours: number;
  max_amount: NumericValue;
  /** Database spelling: 'unit' (the engine says 'units'). */
  unit: 'mg' | 'unit';
  source_prescriber: string | null;
  source_date: string | null;
  source_text: string | null;
  superseded_by_id: string | null;
  superseded_at: string | null;
  note: string | null;
}

export interface DoseEventRow extends RecordColumns {
  regimen_id: string;
  taken_at: string;
  time_zone: string;
  units: NumericValue;
  status: 'taken' | 'skipped';
  logged_by: string;
  note: string | null;
  check_result: unknown;
  acknowledged_over_limit: boolean;
  /** The scheduled slot this dose answers (local date in the record's zone, wall-clock time), if any. */
  scheduled_local_date: string | null;
  scheduled_time: string | null;
  /** The regimen chain (lineage_id) the slot belongs to; set with the slot. */
  slot_chain_id: string | null;
}

/** Everything the medicine screens and the on-device dose check need for one patient. */
export interface MedicationData {
  patient_id: string;
  time_zone: string;
  /** Every product version, including superseded and voided ones (history). */
  medications: MedicationRow[];
  /** Every regimen row, including stopped, superseded and voided ones. */
  regimens: RegimenRow[];
  /** Every limit row, including superseded and voided ones (history). */
  limits: DoseLimitRow[];
  /**
   * The dose engine's inputs for this patient: load_dose_inputs in Supabase mode, the same shape
   * built from rows in demo mode. The only source for on-device checks and Today's dose list.
   */
  inputs: DoseInputs;
}

/** A dose event as the engine reads it, with the scheduled slot it answers (load_dose_inputs). */
export interface InputEvent {
  id: string;
  regimen_id: string;
  /** UTC instant ending in Z. */
  taken_at: string;
  zone: string;
  units: number | string;
  status: 'taken' | 'skipped';
  voided: boolean;
  logged_by?: string | null;
  scheduled_slot: ScheduledSlot | null;
}

export interface ScheduledSlot {
  /** Local date in the record's zone, "YYYY-MM-DD". */
  date: string;
  /** Wall-clock time, "HH:MM". */
  time: string;
}

/** load_dose_inputs without its extra fields: the engine's CheckInput minus `proposed`. */
export interface DoseInputs {
  now: string;
  /** Events before this instant are not loaded. */
  events_since: string;
  products: import('@medweb/dose-engine').Product[];
  regimens: import('@medweb/dose-engine').Regimen[];
  /** Limits in force only. */
  limits: import('@medweb/dose-engine').DoseLimit[];
  /** Non-voided events since events_since. */
  events: InputEvent[];
}

export interface AccessEntry {
  user_id: string;
  role: Role;
  display_name: string | null;
  is_me: boolean;
  since: string;
}

export interface InviteEntry {
  id: string;
  role: Role;
  created_at: string;
  expires_at: string;
}

export interface NewInvite {
  invite_id: string;
  /** Shown once; never stored by the app. */
  code: string;
  expires_at: string;
}

export type AcceptInviteResult =
  | { status: 'accepted'; patient_id: string; role: Role }
  | { status: 'already_has_access'; patient_id: string }
  | { status: 'invalid' }
  | { status: 'rate_limited'; retry_after: string | null };

export type TimelineKind =
  | 'encounter' | 'hospital_stay' | 'condition' | 'symptom_thread' | 'symptom_entry' | 'episode'
  | 'explanation' | 'measurement' | 'procedure' | 'treatment_cycle' | 'test_result' | 'device_line'
  | 'allergy' | 'document' | 'practitioner' | 'medication' | 'regimen' | 'dose_limit' | 'dose_event';

/** One row of patient_timeline / thread_story. */
export interface TimelineRow {
  at: string;
  kind: TimelineKind;
  id: string;
  summary: Record<string, unknown>;
}

export interface SymptomThreadRow extends RecordColumns {
  title: string;
  body_site: string | null;
  onset_at: string | null;
  status: 'active' | 'resolved';
  resolved_at: string | null;
  cause_known: boolean;
  condition_id: string | null;
  note: string | null;
}

export interface EpisodeRow extends RecordColumns {
  thread_id: string;
  started_at: string;
  ended_at: string | null;
  note: string | null;
}

export interface PractitionerRow extends RecordColumns {
  name: string;
  specialty: string | null;
}

/** Tables void_record accepts. */
export type VoidableTable =
  | 'document' | 'practitioner' | 'hospital_stay' | 'encounter' | 'condition' | 'symptom_thread' | 'episode'
  | 'symptom_entry' | 'explanation' | 'measurement' | 'device_line' | 'procedure' | 'treatment_cycle'
  | 'test_result' | 'allergy' | 'record_link' | 'medication' | 'regimen' | 'dose_limit' | 'dose_event';
