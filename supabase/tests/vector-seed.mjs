// Seeds one dose-engine CheckInput (vector "input" shape) into a database as one patient, directly
// as the database owner. Shared by the vector runner and the load_dose_inputs round-trip test.
import { id } from './lib.mjs';

export async function seedCheckInput(db, inp, base, OWNER) {
  // Order-preserving id map: every string id of the vector, sorted, gets an increasing UUID.
  const all = [...new Set([...inp.products.map((x) => x.id), ...inp.regimens.map((x) => x.id),
    ...inp.limits.map((x) => x.id), ...inp.events.map((x) => x.id)])].sort();
  const map = new Map(all.map((s, i) => [s, id(base + i + 1)]));
  const back = new Map([...map].map(([k, u]) => [u, k]));
  const P = id(base);
  await db.query(`insert into patient (id, time_zone, created_by) values ($1, 'UTC', $2)`, [P, OWNER]);
  for (const pr of inp.products) {
    // product_lineage_id (README "Regimen chains and product versions"): absent means the product's own id.
    await db.query(`insert into medication (id, patient_id, name, form, release_type, unit_label, created_by, product_lineage_id)
                    values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [map.get(pr.id), P, pr.name, pr.form, pr.release, pr.unit, OWNER, map.get(pr.product_lineage_id ?? pr.id)]);
    for (const ing of pr.ingredients) {
      await db.query(`insert into medication_ingredient (patient_id, medication_id, ingredient, strength_mg_per_unit, created_by)
                      values ($1, $2, $3, $4, $5)`, [P, map.get(pr.id), ing.ingredient, String(ing.mg_per_unit), OWNER]);
    }
  }
  for (const r of inp.regimens) {
    const src = r.source ?? {};
    await db.query(`insert into regimen (id, patient_id, medication_id, lineage_id, kind, schedule_times, units_per_dose,
                      as_needed_reason, min_interval_minutes, counts_toward_ingredient_total, exclusion_authorised_by,
                      exclusion_reason, rule_prescriber, rule_date, rule_text, created_by)
                    values ($1, $2, $3, $16, $4, $5::time[], $6, $7, $8, $9, $10, $11, $12, $13::date, $14, $15)`,
      [map.get(r.id), P, map.get(r.product_id), r.kind, r.kind === 'scheduled' ? r.schedule_times : null,
       String(r.units_per_dose), r.kind === 'as_needed' ? r.as_needed_reason : null, r.min_interval_minutes,
       r.counts_toward_ingredient_total, r.exclusion?.authorised_by ?? null, r.exclusion?.reason ?? null,
       src.prescriber ?? null, src.date ?? null, src.note ?? null, OWNER,
       map.get(r.lineage_id ?? r.id)]); // regimen chain: absent lineage_id means the row's own id
  }
  for (const l of inp.limits) {
    const src = l.source ?? {};
    let ingredient = l.ingredient ?? null;
    if (l.scope === 'regimen' && l.amount_unit === 'mg' && !ingredient) {
      const reg = inp.regimens.find((x) => x.id === l.regimen_id);
      const prod = inp.products.find((x) => x.id === reg.product_id);
      ingredient = prod.ingredients[0].ingredient; // single-ingredient product (README validation rule)
    }
    await db.query(`insert into dose_limit (id, patient_id, scope, ingredient, regimen_id, window_hours, max_amount, unit,
                      source_prescriber, source_date, source_text, created_by)
                    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11, $12)`,
      [map.get(l.id), P, l.scope, ingredient, l.regimen_id ? map.get(l.regimen_id) : null, l.window_hours,
       String(l.max_amount), l.amount_unit === 'units' ? 'unit' : 'mg', src.prescriber ?? null, src.date ?? null,
       src.note ?? null, OWNER]);
  }
  for (const e of inp.events) {
    await db.query(`insert into dose_event (id, patient_id, regimen_id, taken_at, time_zone, units, status, logged_by,
                      check_result, voided_at, voided_by, void_reason, created_by)
                    values ($1, $2, $3, $4::timestamptz, $5, $6, $7, $8, $9::jsonb, $10::timestamptz, $11, $12, $8)`,
      [map.get(e.id), P, map.get(e.regimen_id), e.taken_at, e.zone, String(e.units), e.status, OWNER,
       e.status === 'taken' ? '{"seeded_by_vector":true}' : null,
       e.voided ? inp.now : null, e.voided ? OWNER : null, e.voided ? 'vector: voided' : null]);
  }
  return { map, back };
}
