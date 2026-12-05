/**
 * The demo database: the same tables and row shapes as supabase/, held as plain JSON, and the
 * read-side functions (record_index, patient_timeline, thread_story) re-implemented from
 * supabase/migrations/0005_actions.sql.
 */
import type { Role, TimelineKind, TimelineRow, VoidableTable } from '../rows';
import { zonedToInstant } from '../../lib/time';

export const DEMO_STATE_VERSION = 4;

export interface AnyRow {
  id: string;
  patient_id: string;
  created_at: string;
  created_by: string;
  voided_at: string | null;
  voided_by?: string | null;
  void_reason?: string | null;
  [column: string]: unknown;
}

export interface DemoPatient {
  id: string;
  time_zone: string;
  label: string;
}

export interface DemoAccess {
  patient_id: string;
  user_id: string;
  role: Role;
  created_at: string;
}

export interface DemoInvite {
  id: string;
  patient_id: string;
  role: Role;
  /** Kept in the demo only so a code can be accepted on this device; the database stores a hash. */
  code: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

export interface DemoPerson {
  user_id: string;
  display_name: string;
}

export interface DemoState {
  version: number;
  user_id: string;
  patients: DemoPatient[];
  access: DemoAccess[];
  invites: DemoInvite[];
  /** Other (fictional) people, so sharing can be shown. */
  people: DemoPerson[];
  tables: Record<VoidableTable, AnyRow[]>;
}

export const ALL_TABLES: VoidableTable[] = [
  'document', 'practitioner', 'hospital_stay', 'encounter', 'condition', 'symptom_thread', 'episode',
  'symptom_entry', 'explanation', 'measurement', 'device_line', 'procedure', 'treatment_cycle',
  'test_result', 'allergy', 'record_link', 'medication', 'regimen', 'dose_limit', 'dose_event',
];

export function emptyTables(): Record<VoidableTable, AnyRow[]> {
  const t = {} as Record<VoidableTable, AnyRow[]>;
  for (const name of ALL_TABLES) t[name] = [];
  return t;
}

function midnight(date: unknown, zone: string): string | null {
  if (typeof date !== 'string') return null;
  return new Date(zonedToInstant(date, '00:00', zone)).toISOString();
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** The instant a record belongs at on the timeline (record_index in 0005). */
export function timelineAt(kind: TimelineKind, row: AnyRow, zone: string): string {
  switch (kind) {
    case 'encounter': return str(row.occurred_at) ?? row.created_at;
    case 'hospital_stay': return str(row.admitted_at) ?? row.created_at;
    case 'condition': return midnight(row.onset_date, zone) ?? row.created_at;
    case 'symptom_thread': return str(row.onset_at) ?? row.created_at;
    case 'symptom_entry': return str(row.recorded_at) ?? row.created_at;
    case 'episode': return str(row.started_at) ?? row.created_at;
    case 'explanation': return midnight(row.stated_on, zone) ?? row.created_at;
    case 'measurement': return str(row.measured_at) ?? row.created_at;
    case 'procedure': return str(row.performed_at) ?? row.created_at;
    case 'treatment_cycle': return midnight(row.start_date, zone) ?? row.created_at;
    case 'test_result': return str(row.resulted_at) ?? row.created_at;
    case 'device_line': return str(row.inserted_at) ?? row.created_at;
    case 'allergy': return midnight(row.noted_on, zone) ?? row.created_at;
    case 'document': return midnight(row.document_date, zone) ?? row.created_at;
    case 'practitioner': return row.created_at;
    case 'medication': return row.created_at;
    case 'regimen': return midnight(row.started_on, zone) ?? row.created_at;
    case 'dose_limit': return row.created_at;
    case 'dose_event': return str(row.taken_at) ?? row.created_at;
  }
}

const TIMELINE_KINDS: TimelineKind[] = ALL_TABLES.filter((t): t is TimelineKind => t !== 'record_link');

export function summaryOf(row: AnyRow): Record<string, unknown> {
  const { patient_id: _p, created_by: _c, voided_at: _v, voided_by: _vb, void_reason: _vr, ...rest } = row;
  return rest;
}

/** summary.links as patient_timeline returns them: every non-voided link touching the record. */
function linksOf(state: DemoState, patientId: string, kind: string, id: string) {
  const out: { link_id: string; relation: string; direction: 'to' | 'from'; table: string; id: string }[] = [];
  for (const l of state.tables.record_link) {
    if (l.voided_at !== null || l.patient_id !== patientId) continue;
    if (l.from_table === kind && l.from_id === id) out.push({ link_id: l.id, relation: String(l.relation), direction: 'to', table: String(l.to_table), id: String(l.to_id) });
    if (l.to_table === kind && l.to_id === id) out.push({ link_id: l.id, relation: String(l.relation), direction: 'from', table: String(l.from_table), id: String(l.from_id) });
  }
  return out;
}

function compareRows(a: TimelineRow, b: TimelineRow): number {
  return Date.parse(a.at) - Date.parse(b.at) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** patient_timeline(patient, from, to): every non-voided record in [from, to), in time order. */
export function patientTimeline(state: DemoState, patientId: string, from: string | null, to: string | null): TimelineRow[] {
  const zone = state.patients.find((p) => p.id === patientId)?.time_zone ?? 'UTC';
  const out: TimelineRow[] = [];
  for (const kind of TIMELINE_KINDS) {
    for (const row of state.tables[kind]) {
      if (row.patient_id !== patientId || row.voided_at !== null) continue;
      const at = timelineAt(kind, row, zone);
      const ms = Date.parse(at);
      if (from !== null && ms < Date.parse(from)) continue;
      if (to !== null && ms >= Date.parse(to)) continue;
      out.push({ at, kind, id: row.id, summary: { ...summaryOf(row), links: linksOf(state, patientId, kind, row.id) } });
    }
  }
  return out.sort(compareRows);
}

/** thread_story(thread): the thread, its entries/episodes/explanations, direct and linked records. */
export function threadStory(state: DemoState, threadId: string): TimelineRow[] {
  const t = state.tables;
  const thread = t.symptom_thread.find((r) => r.id === threadId);
  if (!thread) return [];
  const pid = thread.patient_id;
  const live = (r: AnyRow) => r.voided_at === null;
  const entries = t.symptom_entry.filter((e) => e.thread_id === threadId && live(e));
  const episodes = t.episode.filter((e) => e.thread_id === threadId && live(e));
  const explanations = t.explanation.filter((e) => e.thread_id === threadId && live(e));
  const members: [string, string][] = [
    ['symptom_thread', threadId],
    ...entries.map((e): [string, string] => ['symptom_entry', e.id]),
    ...episodes.map((e): [string, string] => ['episode', e.id]),
    ...explanations.map((e): [string, string] => ['explanation', e.id]),
  ];
  const episodeIds = new Set(episodes.map((e) => e.id));
  const direct: [string, unknown][] = [
    ['condition', thread.condition_id],
    ...entries.map((e): [string, unknown] => ['encounter', e.encounter_id]),
    ...explanations.map((e): [string, unknown] => ['encounter', e.encounter_id]),
    ...explanations.map((e): [string, unknown] => ['practitioner', e.practitioner_id]),
    ...episodes.map((e): [string, unknown] => ['hospital_stay', e.hospital_stay_id]),
    ...t.measurement.filter((m) => typeof m.episode_id === 'string' && episodeIds.has(m.episode_id)).map((m): [string, unknown] => ['measurement', m.id]),
  ];
  const memberKey = new Set(members.map(([k, id]) => `${k}:${id}`));
  const linked: [string, unknown][] = [];
  for (const l of t.record_link) {
    if (l.voided_at !== null || l.patient_id !== pid) continue;
    if (memberKey.has(`${String(l.from_table)}:${String(l.from_id)}`)) linked.push([String(l.to_table), l.to_id]);
    if (memberKey.has(`${String(l.to_table)}:${String(l.to_id)}`)) linked.push([String(l.from_table), l.from_id]);
  }
  const wanted = new Set<string>();
  for (const [k, id] of [...members, ...direct, ...linked]) if (typeof id === 'string') wanted.add(`${k}:${id}`);
  return patientTimeline(state, pid, null, null).filter((r) => wanted.has(`${r.kind}:${r.id}`));
}
