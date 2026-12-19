import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compile } from '@earendil-works/pi-schema';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const spec = compile(JSON.parse(read('specs/schema.json')));
const glossary = compile(JSON.parse(read('specs/glossary.schema.json')));
const draft = { flow: 'save-note', status: 'draft' };
const source = 'human';
const error = { code: 'EMPTY', condition: 'Blank text', expected_behavior: 'Reject without saving' };
const contract = { id: 'I-1', component: 'C-1', signature: 'save(text: string): Note', preconditions: [],
  postconditions: ['The saved note is retrievable'], errors: [error], links: ['BR-1'], source: 'agent_proposed' };
const filled = { ...draft, status: 'filled',
  happy_path: [{ id: 'HP-1', step: 'Save a note', source }],
  requirements: [{ id: 'BR-1', text: 'Persist nonblank notes', links: ['HP-1'], source }],
  components: [{ id: 'C-1', name: 'Store', requirements: [
    { id: 'CR-1', text: 'Store the submitted text', links: ['BR-1'], source },
  ] }], interfaces: [contract], failure_cases: [], terms: [], open_questions: [],
};

test('partial draft accepted', () => {
  assert.ok(spec.check(draft));
  assert.ok(spec.check({ ...draft, components: [{ id: 'C-1', name: 'Store' }] }));
});
test('unknown fields rejected at root and nested levels', () => {
  assert.ok(!spec.check({ ...draft, extra: true }));
  assert.ok(!spec.check({ ...draft, components: [{ ...filled.components[0], source }] }));
  assert.ok(!spec.check({ ...draft, open_questions: [{ id: 'OQ-1', question: 'Limit?', source }] }));
  assert.ok(!spec.check({ ...filled, interfaces: [{ ...contract, errors: [{ ...error, extra: true }] }] }));
});
test('missing ID rejected even in draft', () => {
  assert.ok(!spec.check({ ...draft, happy_path: [{ step: 'Save', source }] }));
});
test('bad types and incomplete error objects rejected', () => {
  for (const change of [{ preconditions: 'none' }, { postconditions: [1] }, { errors: ['EMPTY'] }, { errors: [{ code: 'EMPTY' }] }]) {
    assert.ok(!spec.check({ ...filled, interfaces: [{ ...contract, ...change }] }));
  }
});
test('incomplete filled rejected; complete filled accepts empty failure cases and terms', () => {
  assert.deepEqual(spec.errors(filled), []);
  assert.ok(!spec.check({ ...draft, status: 'filled' }));
  for (const field of ['happy_path', 'requirements', 'components', 'interfaces']) assert.ok(!spec.check({ ...filled, [field]: [] }));
  for (const field of ['signature', 'preconditions', 'postconditions', 'errors']) {
    const partial = { ...contract };
    delete partial[field];
    assert.ok(!spec.check({ ...filled, interfaces: [partial] }));
  }
});
test('failure links accept HP, BR or both, never none or unrelated IDs', () => {
  const accepts = links => spec.check({ ...filled, failure_cases: [{ id: 'FC-1', case: 'Blank text', links, source }] });
  for (const links of [['HP-1'], ['BR-1'], ['HP-1', 'BR-1']]) assert.ok(accepts(links));
  for (const links of [[], ['C-1'], [1], ['BR-0'], ['HP-1', 'HP-1']]) assert.ok(!accepts(links));
});
test('open questions allowed when filled but not when approved', () => {
  const pending = { ...filled, open_questions: [{ id: 'OQ-1', question: 'Size limit?' }] };
  assert.ok(spec.check(pending));
  assert.ok(!spec.check({ ...pending, status: 'approved' }));
  assert.ok(spec.check({ ...filled, status: 'approved' }));
});
test('glossary requires named terms, meanings and a list of banned synonyms', () => {
  const term = { term: 'note', meaning: 'A saved text entry', banned_synonyms: ['memo'] };
  assert.ok(glossary.check({ terms: [] }));
  assert.ok(glossary.check({ terms: [term] }));
  for (const invalid of [{ ...term, meaning: ' ' }, { ...term, source }, { ...term, banned_synonyms: 'memo' }, { term: 'note' }]) {
    assert.ok(!glossary.check({ terms: [invalid] }));
  }
});
