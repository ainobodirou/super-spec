import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateTask, validateTaskPlan } from './task-plan.ts';

const source = 'human';
const spec = {
  flow: 'save-note', status: 'approved',
  happy_path: [{ id: 'HP-1', step: 'Save a note', source }],
  requirements: [{ id: 'BR-1', text: 'Persist notes', links: ['HP-1'], source }],
  failure_cases: [{ id: 'FC-1', case: 'Blank note is rejected', links: ['BR-1'], source }],
  components: [{ id: 'C-1', name: 'Note store', requirements: [
    { id: 'CR-1', text: 'Save valid note text', links: ['BR-1'], source },
  ] }],
  interfaces: [{ id: 'I-1', component: 'C-1', signature: 'save(text)', preconditions: [], postconditions: [], errors: [], links: ['BR-1'], source }],
  terms: [], open_questions: [],
};

const plan = {
  flow: 'save-note', status: 'complete', tasks: [{
    id: 'T-1', title: 'Save notes', description: 'Persist valid notes and reject blank ones.',
    source_links: ['CR-1', 'I-1', 'FC-1'],
    acceptance_criteria: [{ id: 'AC-1', description: 'Valid notes persist and blank notes are rejected.' }],
    verification: [{ id: 'V-1', criteria: ['AC-1'], test_file: 'test/notes/save.test.ts',
      test_name: 'saves valid notes and rejects blank notes', command: 'npm test -- test/notes/save.test.ts', status: 'planned' }],
    status: 'planned',
  }],
};

const clone = value => JSON.parse(JSON.stringify(value));

test('validates an incomplete task and a complete task plan separately', () => {
  const partialTask = clone(plan.tasks[0]);
  partialTask.source_links = ['CR-1'];
  assert.doesNotThrow(() => validateTask(spec, partialTask));
  partialTask.dependencies = ['T-2'];
  assert.throws(() => validateTask(spec, partialTask), /unknown dependency/);
  assert.doesNotThrow(() => validateTaskPlan(spec, plan));
  assert.throws(() => validateTaskPlan(spec, { ...plan, status: 'incomplete' }), /status complete/);
});

test('rejects unknown sources, invalid criteria, duplicate test names, uncovered sources, and cycles', () => {
  const longDescription = clone(plan);
  longDescription.tasks[0].description = Array(101).fill('word').join(' ');
  assert.throws(() => validateTaskPlan(spec, longDescription));

  const missingTestFile = clone(plan);
  delete missingTestFile.tasks[0].verification[0].test_file;
  assert.throws(() => validateTaskPlan(spec, missingTestFile));

  const unknown = clone(plan);
  unknown.tasks[0].source_links[0] = 'CR-2';
  assert.throws(() => validateTaskPlan(spec, unknown), /unknown source link/);

  const badCriterion = clone(plan);
  badCriterion.tasks[0].verification[0].criteria = ['AC-2'];
  assert.throws(() => validateTaskPlan(spec, badCriterion), /unknown acceptance criterion/);

  const duplicateTest = clone(plan);
  duplicateTest.tasks.push({ ...clone(plan.tasks[0]), id: 'T-2', source_links: ['CR-1', 'I-1', 'FC-1'],
    acceptance_criteria: [{ id: 'AC-2', description: 'A second criterion.' }],
    verification: [{ ...clone(plan.tasks[0].verification[0]), id: 'V-2', criteria: ['AC-2'] }] });
  assert.throws(() => validateTaskPlan(spec, duplicateTest), /Duplicate test name/);

  const uncovered = clone(plan);
  uncovered.tasks[0].source_links = ['CR-1', 'I-1'];
  assert.throws(() => validateTaskPlan(spec, uncovered), /Required spec source has no task coverage: FC-1/);

  const cycle = clone(plan);
  cycle.tasks[0].dependencies = ['T-2'];
  cycle.tasks.push({ ...clone(plan.tasks[0]), id: 'T-2', dependencies: ['T-1'],
    acceptance_criteria: [{ id: 'AC-2', description: 'A second criterion.' }],
    verification: [{ ...clone(plan.tasks[0].verification[0]), id: 'V-2', criteria: ['AC-2'], test_name: 'second task test' }] });
  assert.throws(() => validateTaskPlan(spec, cycle), /Cyclical task dependency/);
});
