/**
 * HealthRepo on this device only, with fictional data. Selected automatically when no Supabase
 * settings are present. Follows the approved actions' rules (roles, append-only logs, voids with
 * a reason, superseding regimens and limits, the 5-minute future rule, acknowledgement of an
 * over-limit dose), with the dose engine standing in for the database's check.
 */
import { checkDose as engineCheck, FutureDatedError, type CheckResult } from '@medweb/dose-engine';
import { checkInputFor } from '../engineMapping';
import { RepoError } from '../errors';
import type {
  AuthPort, AuthUser, HealthRepo, LogDoseRequest, LogDoseResult, NewDoseLimit, NewEvent, NewExplanation,
  NewMeasurement, NewMedication, NewSymptomEntry, NewThread, RegimenFields,
} from '../repo';
import type {
  AcceptInviteResult, AccessEntry, EpisodeRow, InviteEntry, MedicationData, NewInvite, PatientSummary, PractitionerRow, Role,
  SymptomThreadRow, TimelineRow, VoidableTable,
} from '../rows';
import { MAX_FUTURE_MS, zonedToInstant } from '../../lib/time';
import { toWallClock } from '../engineMapping';
import { ALL_TABLES, DEMO_STATE_VERSION, patientTimeline, threadStory, type AnyRow, type DemoState } from './state';
import { DEMO_USER_ID, makeIdGenerator, medicationDataFrom, seedDemoState } from './seed';
import type { KeyValueStore } from './store';

export const DEMO_STORAGE_KEY = 'medweb.demo.v1';
const RANK: Record<Role, number> = { viewer: 1, carer: 2, owner: 3 };

export interface DemoRepoOptions {
  store: KeyValueStore;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Zone for a freshly seeded demo patient (defaults to the device zone). */
  zone: string;
}

function normaliseIngredient(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function blank(s: string | null | undefined): boolean {
  return s === null || s === undefined || s.trim() === '';
}

export class DemoRepo implements HealthRepo {
  readonly mode = 'demo' as const;
  readonly auth: AuthPort;
  private state: DemoState | null = null;
  private loading: Promise<DemoState> | null = null;
  private readonly store: KeyValueStore;
  private readonly clock: () => number;
  private readonly zone: string;
  private newId: () => string;

  constructor(opts: DemoRepoOptions) {
    this.store = opts.store;
    this.clock = opts.now ?? (() => Date.now());
    this.zone = opts.zone;
    this.newId = makeIdGenerator(Math.floor(this.clock() / 1000));
    const user: AuthUser = { id: DEMO_USER_ID, email: null };
    this.auth = {
      currentUser: async () => user,
      requestCode: async () => undefined,
      verifyCode: async () => user,
      signOut: async () => undefined,
      onChange: () => () => undefined,
    };
  }

  /** Throws the demo data away and starts again from fresh fictional data. */
  async reset(): Promise<void> {
    await this.store.removeItem(DEMO_STORAGE_KEY);
    this.state = null;
    this.loading = null;
  }

  private async db(): Promise<DemoState> {
    if (this.state) return this.state;
    if (!this.loading) {
      this.loading = (async () => {
        const raw = await this.store.getItem(DEMO_STORAGE_KEY);
        let s: DemoState | null = null;
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as DemoState;
            if (parsed.version === DEMO_STATE_VERSION) s = parsed;
          } catch {
            s = null;
          }
        }
        if (!s) {
          s = seedDemoState(this.clock(), this.zone, this.newId);
          await this.store.setItem(DEMO_STORAGE_KEY, JSON.stringify(s));
        }
        this.state = s;
        return s;
      })();
    }
    return this.loading;
  }

  private async save(): Promise<void> {
    if (this.state) await this.store.setItem(DEMO_STORAGE_KEY, JSON.stringify(this.state));
  }

  private nowIso(): string {
    return new Date(this.clock()).toISOString();
  }

  private requireAccess(s: DemoState, patientId: string | undefined, min: Role): void {
    const a = s.access.find((x) => x.patient_id === patientId && x.user_id === s.user_id);
    if (!a) throw new RepoError('not_found', 'That record could not be found.');
    if (RANK[a.role] < RANK[min]) throw new RepoError('not_allowed', 'You do not have permission to do that for this person.');
  }

  private notFuture(at: string): void {
    if (Date.parse(at) - this.clock() > MAX_FUTURE_MS) {
      throw new RepoError('future_dated', 'That time is more than 5 minutes in the future.');
    }
  }

  private baseRow(patientId: string): AnyRow {
    return {
      id: this.newId(), patient_id: patientId, created_at: this.nowIso(), created_by: DEMO_USER_ID,
      voided_at: null, voided_by: null, void_reason: null, source: 'manual', source_document_id: null,
    };
  }

  private find(s: DemoState, table: VoidableTable, id: string): AnyRow {
    const row = s.tables[table].find((r) => r.id === id);
    if (!row) throw new RepoError('not_found', 'That record could not be found.');
    return row;
  }

  // --- Patients ------------------------------------------------------------------------------

  async listPatients(): Promise<PatientSummary[]> {
    const s = await this.db();
    return s.access
      .filter((a) => a.user_id === s.user_id)
      .map((a) => {
        const p = s.patients.find((x) => x.id === a.patient_id);
        return { patient_id: a.patient_id, role: a.role, time_zone: p?.time_zone ?? 'UTC', label: p?.label ?? null };
      });
  }

  async createPatient(timeZone: string): Promise<string> {
    const s = await this.db();
    const id = this.newId();
    s.patients.push({ id, time_zone: timeZone, label: 'New person' });
    s.access.push({ patient_id: id, user_id: s.user_id, role: 'owner', created_at: this.nowIso() });
    await this.save();
    return id;
  }

  async setPatientLabel(patientId: string, label: string): Promise<void> {
    const s = await this.db();
    const p = s.patients.find((x) => x.id === patientId);
    if (p) p.label = label.trim() || p.label;
    await this.save();
  }

  // --- Medicines -----------------------------------------------------------------------------

  async loadMedicationData(patientId: string): Promise<MedicationData> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'viewer');
    // A copy, so screens never hold references into the store.
    return JSON.parse(JSON.stringify(medicationDataFrom(s, patientId, this.clock()))) as MedicationData;
  }

  async addMedication(patientId: string, m: NewMedication): Promise<string> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'carer');
    if (m.ingredients.length === 0) throw new RepoError('invalid', 'A medicine needs at least one ingredient with its strength in mg per unit.');
    const names = m.ingredients.map((i) => normaliseIngredient(i.name));
    if (new Set(names).size !== names.length) throw new RepoError('invalid', 'The same ingredient is listed twice.');
    if (m.ingredients.some((i) => !(i.strength_mg_per_unit > 0))) throw new RepoError('invalid', 'Each strength must be more than 0 mg.');
    if (blank(m.name) || blank(m.form) || blank(m.unit_label)) throw new RepoError('invalid', 'Name, form and unit are needed.');
    const row: AnyRow = {
      ...this.baseRow(patientId), name: m.name.trim(), form: m.form.trim(), release_type: m.release_type,
      unit_label: m.unit_label.trim(), note: m.note ?? null, coding: null,
      ingredients: m.ingredients.map((i) => ({ ingredient: normaliseIngredient(i.name), strength_mg_per_unit: i.strength_mg_per_unit })),
    };
    s.tables.medication.push(row);
    await this.save();
    return row.id;
  }

  private validateRegimen(f: RegimenFields): void {
    if (!(f.units_per_dose > 0)) throw new RepoError('invalid', 'Units per dose must be more than 0.');
    if (f.kind === 'scheduled' && (!f.schedule_times || f.schedule_times.length === 0)) {
      throw new RepoError('invalid', 'A scheduled medicine needs at least one time.');
    }
    if (f.kind === 'as_needed' && blank(f.as_needed_reason)) throw new RepoError('invalid', 'Say what it is taken for.');
    if (!f.counts_toward_ingredient_total && (blank(f.exclusion_authorised_by) || blank(f.exclusion_reason))) {
      throw new RepoError('invalid', 'Leaving a medicine out of ingredient totals needs who authorised it and why.');
    }
    if (f.min_interval_minutes !== null && blank(f.rule_prescriber) && blank(f.rule_text)) {
      throw new RepoError('invalid', 'A minimum time between doses needs its source (who gave it, or where it came from).');
    }
  }

  private regimenRow(base: AnyRow, f: RegimenFields): AnyRow {
    return {
      ...base,
      kind: f.kind,
      schedule_times: f.kind === 'scheduled' ? (f.schedule_times ?? []).map((t) => `${t}:00`) : null,
      units_per_dose: f.units_per_dose,
      as_needed_reason: f.kind === 'as_needed' ? f.as_needed_reason : null,
      min_interval_minutes: f.min_interval_minutes,
      counts_toward_ingredient_total: f.counts_toward_ingredient_total,
      exclusion_authorised_by: f.counts_toward_ingredient_total ? null : f.exclusion_authorised_by,
      exclusion_reason: f.counts_toward_ingredient_total ? null : f.exclusion_reason,
      rule_prescriber: f.rule_prescriber, rule_date: f.rule_date, rule_text: f.rule_text,
      started_on: f.started_on, note: f.note,
      status: 'active', stopped_at: null, stop_reason: null, superseded_by_id: null,
    };
  }

  async startRegimen(medicationId: string, f: RegimenFields): Promise<string> {
    const s = await this.db();
    const m = this.find(s, 'medication', medicationId);
    this.requireAccess(s, m.patient_id, 'carer');
    if (m.voided_at !== null) throw new RepoError('invalid', 'This medicine was voided.');
    this.validateRegimen(f);
    const base = this.baseRow(m.patient_id);
    const row = this.regimenRow({ ...base, medication_id: m.id, lineage_id: base.id, supersedes_id: null }, f);
    s.tables.regimen.push(row);
    await this.save();
    return row.id;
  }

  async changeRegimen(regimenId: string, f: RegimenFields, reason: string): Promise<string> {
    const s = await this.db();
    const old = this.find(s, 'regimen', regimenId);
    this.requireAccess(s, old.patient_id, 'carer');
    if (old.voided_at !== null || old.status !== 'active') throw new RepoError('invalid', 'Only an active regimen can be changed.');
    this.validateRegimen(f);
    const base = this.baseRow(old.patient_id);
    const row = this.regimenRow({ ...base, medication_id: old.medication_id, lineage_id: old.lineage_id, supersedes_id: old.id }, f);
    s.tables.regimen.push(row);
    old.status = 'stopped';
    old.stopped_at = this.nowIso();
    old.stop_reason = blank(reason) ? 'changed' : reason.trim();
    old.superseded_by_id = row.id;
    await this.save();
    return row.id;
  }

  async stopRegimen(regimenId: string, reason: string): Promise<void> {
    const s = await this.db();
    const r = this.find(s, 'regimen', regimenId);
    this.requireAccess(s, r.patient_id, 'carer');
    if (r.voided_at !== null || r.status !== 'active') throw new RepoError('invalid', 'Only an active regimen can be stopped.');
    r.status = 'stopped';
    r.stopped_at = this.nowIso();
    r.stop_reason = blank(reason) ? null : reason.trim();
    await this.save();
  }

  async setDoseLimit(patientId: string, l: NewDoseLimit): Promise<string> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'carer');
    if (blank(l.source_prescriber) && blank(l.source_text)) {
      throw new RepoError('invalid', 'A limit needs its source: who gave it, or where it came from (for example the pack label).');
    }
    if (!(l.max_amount > 0) || !Number.isInteger(l.window_hours) || l.window_hours < 1 || l.window_hours > 8760) {
      throw new RepoError('invalid', 'The maximum must be more than 0 and the window a whole number of hours.');
    }
    let ingredient = l.ingredient ? normaliseIngredient(l.ingredient) : null;
    let productId: unknown = null;
    if (l.scope === 'ingredient') {
      if (!ingredient || l.unit !== 'mg') throw new RepoError('invalid', 'A limit across all products is for one ingredient, in mg.');
    } else {
      const r = this.find(s, 'regimen', l.regimen_id ?? '');
      if (r.patient_id !== patientId) throw new RepoError('not_found', 'That record could not be found.');
      productId = r.medication_id;
      const med = this.find(s, 'medication', String(r.medication_id));
      const ings = (med.ingredients as { ingredient: string }[]).map((i) => i.ingredient);
      if (l.unit === 'mg') {
        if (!ingredient) {
          if (ings.length !== 1) throw new RepoError('invalid', 'This product has several ingredients: say which one the mg limit counts.');
          ingredient = ings[0] ?? null;
        } else if (!ings.includes(ingredient)) {
          throw new RepoError('invalid', `${ingredient} is not an ingredient of this product.`);
        }
      } else {
        ingredient = null;
      }
    }
    const row: AnyRow = {
      ...this.baseRow(patientId), scope: l.scope, ingredient, regimen_id: l.scope === 'regimen' ? l.regimen_id : null,
      window_hours: l.window_hours, max_amount: l.max_amount, unit: l.unit,
      source_prescriber: l.source_prescriber, source_date: l.source_date, source_text: l.source_text,
      superseded_by_id: null, superseded_at: null, note: l.note,
    };
    const old = s.tables.dose_limit.find((x) => {
      if (x.patient_id !== patientId || x.scope !== l.scope || x.window_hours !== l.window_hours || x.unit !== l.unit) return false;
      if ((x.ingredient ?? null) !== ingredient || x.superseded_by_id !== null || x.voided_at !== null) return false;
      if (l.scope === 'ingredient') return true;
      const xr = s.tables.regimen.find((r) => r.id === x.regimen_id);
      return xr?.medication_id === productId;
    });
    s.tables.dose_limit.push(row);
    if (old) {
      old.superseded_by_id = row.id;
      old.superseded_at = this.nowIso();
    }
    await this.save();
    return row.id;
  }

  private runCheck(s: DemoState, regimen: AnyRow, units: number, at: string): CheckResult {
    const data = medicationDataFrom(s, regimen.patient_id, this.clock());
    const mapped = checkInputFor(data.inputs, { regimen_id: regimen.id, units, at }, this.nowIso());
    try {
      return engineCheck(mapped.input);
    } catch (e) {
      if (e instanceof FutureDatedError) throw new RepoError('future_dated', 'That time is more than 5 minutes in the future.');
      throw new RepoError('invalid', e instanceof Error ? e.message : 'The dose could not be checked.');
    }
  }

  async checkDose(regimenId: string, units: number, at: string): Promise<CheckResult> {
    const s = await this.db();
    const r = this.find(s, 'regimen', regimenId);
    this.requireAccess(s, r.patient_id, 'viewer');
    if (!(units > 0)) throw new RepoError('invalid', 'Units must be a positive number.');
    return this.runCheck(s, r, units, at);
  }

  async logDose(req: LogDoseRequest): Promise<LogDoseResult> {
    const s = await this.db();
    const r = this.find(s, 'regimen', req.regimen_id);
    this.requireAccess(s, r.patient_id, 'carer');
    if (r.voided_at !== null) throw new RepoError('invalid', 'This regimen was voided.');
    const takenAt = req.taken_at ?? this.nowIso();
    if (r.status === 'stopped' && typeof r.stopped_at === 'string' && Date.parse(takenAt) > Date.parse(r.stopped_at)) {
      throw new RepoError('invalid', 'This regimen was stopped before that time; doses after that cannot be logged against it.');
    }
    if (!(req.units > 0)) throw new RepoError('invalid', 'Units must be a positive number.');
    this.notFuture(takenAt);
    // Scheduled slot, with log_dose's rules (supabase 0008): both parts, one of the regimen's
    // times, within 24 h of the dose, and one non-voided event per chain per slot.
    const slot = req.scheduled_slot;
    if (slot) {
      const times = ((r.schedule_times as string[] | null) ?? []).map(toWallClock);
      if (r.kind !== 'scheduled' || !times.includes(slot.time)) {
        throw new RepoError('slot_not_in_schedule', 'That scheduled time is not in this medicine\'s schedule, or is more than a day from the time given.');
      }
      const slotAt = zonedToInstant(slot.date, slot.time, req.time_zone);
      if (Math.abs(Date.parse(takenAt) - slotAt) > 86_400_000) {
        throw new RepoError('slot_not_in_schedule', 'That scheduled time is not in this medicine\'s schedule, or is more than a day from the time given.');
      }
      const taken = s.tables.dose_event.some((e) => e.voided_at === null && e.slot_chain_id === r.lineage_id
        && e.scheduled_local_date === slot.date && typeof e.scheduled_time === 'string' && toWallClock(e.scheduled_time) === slot.time);
      if (taken) {
        throw new RepoError('slot_already_logged', 'Something is already recorded for this scheduled time. To replace it, correct that entry first.');
      }
    }
    let check: CheckResult | null = null;
    let over = false;
    if (req.status === 'taken') {
      check = this.runCheck(s, r, req.units, takenAt);
      over = !check.within_recorded_limits;
      if (over && !req.acknowledge_over_limit) {
        throw new RepoError('needs_acknowledgement', 'This dose is outside a limit you have recorded.', check);
      }
    }
    const row: AnyRow = {
      ...this.baseRow(r.patient_id), regimen_id: r.id, taken_at: new Date(Date.parse(takenAt)).toISOString(),
      time_zone: req.time_zone, units: req.units, status: req.status, logged_by: DEMO_USER_ID, note: req.note,
      check_result: check, acknowledged_over_limit: req.status === 'taken' && over,
      scheduled_local_date: slot?.date ?? null, scheduled_time: slot ? `${slot.time}:00` : null,
      slot_chain_id: slot ? r.lineage_id : null,
    };
    s.tables.dose_event.push(row);
    await this.save();
    return { dose_event_id: row.id, check };
  }

  async voidRecord(table: VoidableTable, id: string, reason: string): Promise<void> {
    const s = await this.db();
    const row = this.find(s, table, id);
    this.requireAccess(s, row.patient_id, 'carer');
    if (blank(reason)) throw new RepoError('invalid', 'A reason is required to void a record.');
    if (row.voided_at !== null) throw new RepoError('invalid', 'This record is already voided.');
    row.voided_at = this.nowIso();
    row.voided_by = DEMO_USER_ID;
    row.void_reason = reason.trim();
    await this.save();
  }

  // --- Problems, quick logs -------------------------------------------------------------------

  async listThreads(patientId: string): Promise<SymptomThreadRow[]> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'viewer');
    return s.tables.symptom_thread
      .filter((t) => t.patient_id === patientId && t.voided_at === null)
      .map((t) => ({ ...t }) as unknown as SymptomThreadRow);
  }

  async createThread(patientId: string, t: NewThread): Promise<string> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'carer');
    if (blank(t.title)) throw new RepoError('invalid', 'Give the problem a short name.');
    const row: AnyRow = {
      ...this.baseRow(patientId), title: t.title.trim(), body_site: t.body_site, coding: null, onset_at: t.onset_at,
      status: 'active', resolved_at: null, cause_known: false, condition_id: null, note: t.note,
    };
    s.tables.symptom_thread.push(row);
    await this.save();
    return row.id;
  }

  async setThreadCauseKnown(threadId: string, causeKnown: boolean): Promise<void> {
    const s = await this.db();
    const t = this.find(s, 'symptom_thread', threadId);
    this.requireAccess(s, t.patient_id, 'carer');
    t.cause_known = causeKnown;
    await this.save();
  }

  async threadStory(threadId: string): Promise<TimelineRow[]> {
    const s = await this.db();
    const t = this.find(s, 'symptom_thread', threadId);
    this.requireAccess(s, t.patient_id, 'viewer');
    return threadStory(s, threadId);
  }

  async openEpisodes(patientId: string): Promise<EpisodeRow[]> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'viewer');
    return s.tables.episode
      .filter((e) => e.patient_id === patientId && e.voided_at === null && e.ended_at === null)
      .map((e) => ({ ...e }) as unknown as EpisodeRow);
  }

  async startEpisode(patientId: string, threadId: string, startedAt: string, note: string | null): Promise<string> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'carer');
    this.find(s, 'symptom_thread', threadId);
    this.notFuture(startedAt);
    const row: AnyRow = {
      ...this.baseRow(patientId), thread_id: threadId, started_at: startedAt, ended_at: null, peak_value: null,
      peak_unit: null, what_was_done: null, hospital_stay_id: null, note,
    };
    s.tables.episode.push(row);
    await this.save();
    return row.id;
  }

  async endEpisode(episodeId: string, endedAt: string): Promise<void> {
    const s = await this.db();
    const e = this.find(s, 'episode', episodeId);
    this.requireAccess(s, e.patient_id, 'carer');
    this.notFuture(endedAt);
    if (Date.parse(endedAt) < Date.parse(String(e.started_at))) throw new RepoError('invalid', 'The end is before the start.');
    e.ended_at = endedAt;
    await this.save();
  }

  async logSymptomEntry(entry: NewSymptomEntry): Promise<string> {
    const s = await this.db();
    const t = this.find(s, 'symptom_thread', entry.thread_id);
    this.requireAccess(s, t.patient_id, 'carer');
    this.notFuture(entry.recorded_at);
    if (entry.severity !== null && (!Number.isInteger(entry.severity) || entry.severity < 0 || entry.severity > 10)) {
      throw new RepoError('invalid', 'Severity is a whole number from 0 to 10.');
    }
    const row: AnyRow = {
      ...this.baseRow(t.patient_id), thread_id: t.id, recorded_at: entry.recorded_at, severity: entry.severity,
      character: entry.character, better_with: entry.better_with, worse_with: entry.worse_with, note: entry.note,
      episode_id: entry.episode_id, encounter_id: null,
    };
    s.tables.symptom_entry.push(row);
    await this.save();
    return row.id;
  }

  async logMeasurement(patientId: string, m: NewMeasurement): Promise<string> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'carer');
    this.notFuture(m.measured_at);
    const kind = m.kind.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(kind) || !Number.isFinite(m.value) || blank(m.unit)) {
      throw new RepoError('invalid', 'Enter a number and its unit.');
    }
    if (kind === 'oxygen_saturation' && (m.unit !== '%' || m.value < 0 || m.value > 100)) throw new RepoError('invalid', 'Oxygen saturation is a percentage from 0 to 100.');
    if (kind === 'temperature' && !((m.unit === '°C' && m.value >= 20 && m.value <= 46) || (m.unit === '°F' && m.value >= 68 && m.value <= 115))) {
      throw new RepoError('invalid', 'That temperature is outside the range the record accepts (20 to 46 °C).');
    }
    if (['weight', 'height', 'heart_rate', 'respiratory_rate'].includes(kind) && m.value <= 0) throw new RepoError('invalid', 'The value must be more than 0.');
    const row: AnyRow = {
      ...this.baseRow(patientId), kind, coding: null, value: m.value, unit: m.unit.trim(), measured_at: m.measured_at,
      episode_id: m.episode_id, encounter_id: null, note: m.note,
    };
    s.tables.measurement.push(row);
    await this.save();
    return row.id;
  }

  private practitionerId(s: DemoState, patientId: string, name: string): string {
    const n = name.trim();
    const existing = s.tables.practitioner.find((p) => p.patient_id === patientId && p.voided_at === null && String(p.name).toLowerCase() === n.toLowerCase());
    if (existing) return existing.id;
    const row: AnyRow = { ...this.baseRow(patientId), name: n, specialty: null, coding: null, organisation: null, note: null };
    s.tables.practitioner.push(row);
    return row.id;
  }

  async addExplanation(patientId: string, e: NewExplanation): Promise<string> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'carer');
    this.find(s, 'symptom_thread', e.thread_id);
    if (blank(e.text) || blank(e.said_by)) throw new RepoError('invalid', 'Write what was said and who said it.');
    const row: AnyRow = {
      ...this.baseRow(patientId), thread_id: e.thread_id, text: e.text.trim(), coding: null,
      practitioner_id: this.practitionerId(s, patientId, e.said_by), stated_on: e.stated_on, status: e.status,
      supersedes_id: e.supersedes_id, encounter_id: null, note: null,
    };
    s.tables.explanation.push(row);
    await this.save();
    return row.id;
  }

  async listPractitioners(patientId: string): Promise<PractitionerRow[]> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'viewer');
    return s.tables.practitioner
      .filter((p) => p.patient_id === patientId && p.voided_at === null)
      .map((p) => ({ ...p }) as unknown as PractitionerRow);
  }

  async addEvent(patientId: string, event: NewEvent, linkThreadId: string | null): Promise<string> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'carer');
    const base = this.baseRow(patientId);
    let row: AnyRow;
    switch (event.table) {
      case 'encounter': {
        const { practitioner_name, ...f } = event.fields;
        this.notFuture(f.occurred_at);
        row = { ...base, ...f, coding: null, hospital_stay_id: null,
          practitioner_id: practitioner_name && !blank(practitioner_name) ? this.practitionerId(s, patientId, practitioner_name) : null };
        break;
      }
      case 'procedure':
        if (blank(event.fields.kind)) throw new RepoError('invalid', 'Say what was done.');
        if (event.fields.amount !== null && blank(event.fields.amount_unit)) throw new RepoError('invalid', 'An amount needs its unit.');
        row = { ...base, ...event.fields, coding: null, practitioner_id: null, encounter_id: null, hospital_stay_id: null, device_line_id: null };
        break;
      case 'treatment_cycle':
        if (blank(event.fields.protocol_name)) throw new RepoError('invalid', 'Give the treatment a name.');
        row = { ...base, ...event.fields, coding: null, drugs: null, condition_id: null };
        break;
      case 'hospital_stay':
        row = { ...base, ...event.fields, coding: null };
        break;
      case 'test_result':
        if (blank(event.fields.name) || (event.fields.value_numeric === null && blank(event.fields.value_text))) {
          throw new RepoError('invalid', 'A test result needs a name and a value.');
        }
        row = { ...base, ...event.fields, coding: null, encounter_id: null };
        break;
    }
    s.tables[event.table].push(row);
    if (linkThreadId) {
      this.find(s, 'symptom_thread', linkThreadId);
      s.tables.record_link.push({
        ...this.baseRow(patientId), from_table: event.table, from_id: row.id, to_table: 'symptom_thread', to_id: linkThreadId,
        relation: 'related', note: null,
      });
    }
    await this.save();
    return row.id;
  }

  async linkRecords(from: { table: VoidableTable; id: string }, to: { table: VoidableTable; id: string }, relation = 'related'): Promise<string> {
    const s = await this.db();
    const a = this.find(s, from.table, from.id);
    const b = this.find(s, to.table, to.id);
    this.requireAccess(s, a.patient_id, 'carer');
    if (a.patient_id !== b.patient_id || a.id === b.id) throw new RepoError('invalid', 'A linked record could not be found.');
    const row: AnyRow = { ...this.baseRow(a.patient_id), from_table: from.table, from_id: a.id, to_table: to.table, to_id: b.id, relation, note: null };
    s.tables.record_link.push(row);
    await this.save();
    return row.id;
  }

  async unlinkRecords(linkId: string, reason: string): Promise<void> {
    await this.voidRecord('record_link', linkId, reason.trim() || 'unlinked');
  }

  // --- Sharing, export, erasure ----------------------------------------------------------------

  async listAccess(patientId: string): Promise<AccessEntry[]> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'owner');
    return s.access.filter((a) => a.patient_id === patientId).map((a) => ({
      user_id: a.user_id, role: a.role, is_me: a.user_id === s.user_id, since: a.created_at,
      display_name: s.people.find((p) => p.user_id === a.user_id)?.display_name ?? null,
    }));
  }

  async listInvites(patientId: string): Promise<InviteEntry[]> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'owner');
    const now = this.clock();
    return s.invites
      .filter((i) => i.patient_id === patientId && !i.used_at && !i.revoked_at && Date.parse(i.expires_at) > now)
      .map((i) => ({ id: i.id, role: i.role, created_at: i.created_at, expires_at: i.expires_at }));
  }

  async createInvite(patientId: string, role: 'carer' | 'viewer', expiresInHours: number): Promise<NewInvite> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'owner');
    if (!Number.isInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > 168) throw new RepoError('invalid', 'An invite lasts between 1 and 168 hours.');
    if ((await this.listInvites(patientId)).length >= 20) throw new RepoError('invalid', 'Too many open invites for this record; withdraw some first.');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const pick = () => Array.from({ length: 5 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
    const code = `${pick()}-${pick()}`;
    const inv = { id: this.newId(), patient_id: patientId, role, code, created_at: this.nowIso(), expires_at: new Date(this.clock() + expiresInHours * 3_600_000).toISOString(), used_at: null, revoked_at: null };
    s.invites.push(inv);
    await this.save();
    return { invite_id: inv.id, code, expires_at: inv.expires_at };
  }

  async revokeInvite(inviteId: string): Promise<void> {
    const s = await this.db();
    const inv = s.invites.find((i) => i.id === inviteId);
    if (!inv) throw new RepoError('not_found', 'That record could not be found.');
    this.requireAccess(s, inv.patient_id, 'owner');
    if (inv.used_at || inv.revoked_at) throw new RepoError('invalid', 'This invite was already used or withdrawn.');
    inv.revoked_at = this.nowIso();
    await this.save();
  }

  async acceptInvite(code: string): Promise<AcceptInviteResult> {
    const s = await this.db();
    const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const inv = s.invites.find((i) => i.code.replace('-', '') === norm && !i.used_at && !i.revoked_at && Date.parse(i.expires_at) > this.clock());
    if (!inv) return { status: 'invalid' };
    if (s.access.some((a) => a.patient_id === inv.patient_id && a.user_id === s.user_id)) return { status: 'already_has_access', patient_id: inv.patient_id };
    inv.used_at = this.nowIso();
    s.access.push({ patient_id: inv.patient_id, user_id: s.user_id, role: inv.role, created_at: this.nowIso() });
    await this.save();
    return { status: 'accepted', patient_id: inv.patient_id, role: inv.role };
  }

  async changeRole(patientId: string, userId: string, role: Role): Promise<void> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'owner');
    if (userId === s.user_id) throw new RepoError('invalid', 'You cannot change your own access.');
    const a = s.access.find((x) => x.patient_id === patientId && x.user_id === userId);
    if (!a) throw new RepoError('not_found', 'That record could not be found.');
    a.role = role;
    await this.save();
  }

  async revokeAccess(patientId: string, userId: string): Promise<void> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'owner');
    const owners = s.access.filter((x) => x.patient_id === patientId && x.role === 'owner');
    if (owners.length === 1 && owners[0]!.user_id === userId) throw new RepoError('invalid', 'The last owner cannot be removed.');
    s.access = s.access.filter((x) => !(x.patient_id === patientId && x.user_id === userId));
    await this.save();
  }

  async exportPatient(patientId: string): Promise<unknown> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'owner');
    const p = s.patients.find((x) => x.id === patientId)!;
    const records: Record<string, AnyRow[]> = {};
    for (const t of ALL_TABLES) records[t] = s.tables[t].filter((r) => r.patient_id === patientId);
    return {
      format: 'medweb-export', note: 'Demo export: fictional data from this device.', exported_at: this.nowIso(),
      patient: { id: p.id, time_zone: p.time_zone },
      access: s.access.filter((a) => a.patient_id === patientId),
      invites: s.invites.filter((i) => i.patient_id === patientId).map(({ code: _c, ...i }) => i),
      records,
      audit_log: [],
    };
  }

  async erasePatient(patientId: string, confirmation: string): Promise<void> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'owner');
    if (confirmation !== patientId) throw new RepoError('invalid', 'The confirmation does not match this record.');
    for (const t of ALL_TABLES) s.tables[t] = s.tables[t].filter((r) => r.patient_id !== patientId);
    s.access = s.access.filter((a) => a.patient_id !== patientId);
    s.invites = s.invites.filter((i) => i.patient_id !== patientId);
    s.patients = s.patients.filter((p) => p.id !== patientId);
    await this.save();
  }

  async timeline(patientId: string, from: string | null, to: string | null): Promise<TimelineRow[]> {
    const s = await this.db();
    this.requireAccess(s, patientId, 'viewer');
    return patientTimeline(s, patientId, from, to);
  }
}
