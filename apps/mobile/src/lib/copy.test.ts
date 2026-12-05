/**
 * Scans every string the app could show (string literals, template text and JSX text in app/
 * and src/, tests excluded) for the word "safe" and for advice phrasing, like the dose engine's
 * own describe test. Module names in import statements are not user-facing and are skipped.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, resolve } from 'path';
import ts from 'typescript';
import { describeResult, checkDose } from '@medweb/dose-engine';
import { DemoRepo } from '../data/demo/DemoRepo';
import { memoryStore } from '../data/demo/store';
import { buildToday, totalLine } from './today';
import { describeRecord, regimenRules, regimenSummary, limitText } from './format';
import { checkInputFor } from '../data/engineMapping';

const ROOT = resolve(__dirname, '../..');
const FORBIDDEN = /\bsafe(ly|r|st|ty)?\b/i;
// Advice phrasing that must never appear: the app states recorded rules, not what to take.
const ADVICE = /\b(you (can|could|should|may|might) (now )?take|take (another|more|an extra|a double|it now)|catch(ing)? up|double (up|the|your|dose)|make up (for|the)|missed dose,? take|it is (fine|ok|okay) to|recommended|we recommend|suggested dose|try taking|diagnos(is|ed) (is|as)|probably (caused|due)|likely cause)\b/i;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== 'node_modules') out.push(...sourceFiles(p));
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) {
      out.push(p);
    }
  }
  return out;
}

function shownStrings(file: string): { text: string; where: string }[] {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: { text: string; where: string }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isCallExpression(node) && node.expression.getText(sf) === 'require') return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isJsxText(node)) {
      const text = node.text.trim();
      if (text) out.push({ text, where: `${file.slice(ROOT.length + 1)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}` });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const all = [...sourceFiles(join(ROOT, 'app')), ...sourceFiles(join(ROOT, 'src'))].flatMap(shownStrings);

test('the scan sees the app\'s strings', () => {
  expect(all.length).toBeGreaterThan(400);
  expect(all.some((s) => s.text.includes('Cause not known'))).toBe(true);
});

test('no string in the app says "safe"', () => {
  const hits = all.filter((s) => FORBIDDEN.test(s.text));
  expect(hits).toEqual([]);
});

test('no string in the app gives advice on what to take or what something is due to', () => {
  const hits = all.filter((s) => ADVICE.test(s.text));
  expect(hits).toEqual([]);
});

test('the scan patterns themselves catch what they should', () => {
  expect(FORBIDDEN.test('It is safe to take')).toBe(true);
  expect(FORBIDDEN.test('Safety first')).toBe(true);
  expect(ADVICE.test('You can take another dose')).toBe(true);
  expect(ADVICE.test('Take it now to catch up')).toBe(true);
  expect(ADVICE.test('This dose is within the limits you have recorded.')).toBe(false);
});

test('composed text on the demo data (Today, records, rules) is also free of "safe" and advice', async () => {
  const now = Date.parse('2026-12-06T04:30:00Z');
  const repo = new DemoRepo({ store: memoryStore(), zone: 'Australia/Sydney', now: () => now });
  const texts: string[] = [];
  for (const p of await repo.listPatients()) {
    const data = await repo.loadMedicationData(p.patient_id);
    const today = buildToday(data, now);
    texts.push(...today.totals.map((t) => totalLine(t)));
    for (const a of today.asNeeded) if (a.preview.kind === 'result') texts.push(...describeResult(a.preview.result, { timeZone: 'Australia/Sydney' }));
    for (const r of data.regimens) {
      const m = data.medications.find((x) => x.id === r.medication_id)!;
      texts.push(regimenSummary(r, m), ...regimenRules(r));
      // Every scheduled dose, checked at its time, described.
      const mapped = checkInputFor(data.inputs, { regimen_id: r.id, at: new Date(now).toISOString() }, new Date(now).toISOString());
      texts.push(...describeResult(checkDose(mapped.input), { timeZone: 'Australia/Sydney' }));
    }
    for (const l of data.limits) texts.push(limitText(l));
    for (const row of await repo.timeline(p.patient_id, null, null)) {
      const d = describeRecord(row.kind, row.summary);
      texts.push(d.title, ...d.lines);
    }
  }
  expect(texts.length).toBeGreaterThan(50);
  expect(texts.filter((t) => FORBIDDEN.test(t) || ADVICE.test(t))).toEqual([]);
});
