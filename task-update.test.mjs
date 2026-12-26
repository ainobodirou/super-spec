import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import YAML from 'yaml';
import { reviewTaskPlan, updateTaskPlan } from './task-update.ts';

const source = 'human';
const spec = { flow: 'notes', status: 'approved',
  happy_path: [{ id: 'HP-1', step: 'Save a note', source }],
  requirements: [{ id: 'BR-1', text: 'Persist notes', links: ['HP-1'], source }],
  failure_cases: [{ id: 'FC-1', case: 'Blank note', links: ['BR-1'], source }],
  components: [{ id: 'C-1', name: 'Store', requirements: [{ id: 'CR-1', text: 'Save notes', links: ['BR-1'], source }] }],
  interfaces: [{ id: 'I-1', component: 'C-1', signature: 'save(note)', preconditions: [], postconditions: [], errors: [], links: ['BR-1'], source }],
  terms: [], open_questions: [] };

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'task-update-'));
  mkdirSync(join(cwd, 'specs'));
  writeFileSync(join(cwd, 'specs/notes.yaml'), YAML.stringify(spec));
  writeFileSync(join(cwd, 'specs/.ids.json'), '{"notes":{"HP":1,"BR":1,"FC":1,"C":1,"CR":1,"I":1}}\n');
  writeFileSync(join(cwd, 'glossary.yaml'), 'terms: []\n');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('creates an incomplete plan, assigns IDs, and validates the completed plan', async t => {
  const cwd = project(t);
  const task = { title: 'Save notes', description: 'Persist valid notes and reject blank ones.', source_links: ['CR-1', 'I-1', 'FC-1'],
    acceptance_criteria: [{ description: 'Valid notes persist and blank notes are rejected.' }],
    verification: [{ criteria: [1], test_file: 'test/notes.test.ts', test_name: 'saves notes', command: 'npm test -- test/notes.test.ts', status: 'planned' }],
    status: 'planned' };
  const saved = await updateTaskPlan(cwd, 'notes', 'add', task);
  assert.equal(saved.plan.status, 'incomplete');
  assert.equal(saved.changed.id, 'T-1');
  assert.equal(saved.changed.acceptance_criteria[0].id, 'AC-1');
  assert.equal(saved.changed.verification[0].criteria[0], 'AC-1');
  await assert.doesNotReject(() => reviewTaskPlan(cwd, 'notes'));
});
