import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runPlan, runSpec } from './command.ts';
import { update, inspectFlow } from './update.ts';
import { updateTaskPlan } from './task-update.ts';
import YAML from 'yaml';

function project(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'spec-route-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const calls = [];
  async function invoke(args = 'notes', { answer, accept = true, cancel = false, mode = 'tui' } = {}) {
    calls.length = 0;
    const ui = { notify: text => calls.push(text), input: async () => answer,
      confirm: async (_, text) => { calls.push(text); return accept; } };
    const send = label => async (prompt, options) => {
      assert.deepEqual(options, { expandPromptTemplates: true });
      calls.push(`${label}: ${prompt}`);
    };
    const append = (type, text) => {
      assert.equal(type, 'spec-overview');
      calls.push(`transcript: ${text}`);
    };
    const pi = { sendUserMessage: send('original'), appendEntry: append };
    await runSpec(pi, args, { cwd, mode, isIdle: () => true, ui, model: { provider: 'one', id: 'writer' },
      async newSession({ setup, withSession }) {
        calls.push('new session');
        if (cancel) return { cancelled: true };
        await setup({ appendCustomEntry: append });
        await withSession({ cwd, mode, model: { provider: 'two', id: 'critic' }, sendUserMessage: send('fresh'),
          ui: { ...ui, confirm: async (_, text) => { calls.push(text); return accept; }, setEditorText: text => calls.push(`editor: ${text}`) } });
        return { cancelled: false };
      } });
    return [...calls];
  }
  const save = (section, value, options = {}) => update(cwd, { flow: 'notes', section, value, action: 'add', ...options }, async () => true);
  return { cwd, invoke, save };
}

test('/spec list and its old alias list flows without creating files or starting a session', async t => {
  const { cwd, invoke } = project(t);
  assert.deepEqual(await invoke('list'), ['No flows found in specs/.']);
  assert.deepEqual(readdirSync(cwd), []);
  await invoke('zebra');
  await invoke('apple');
  writeFileSync(join(cwd, 'specs/broken.yaml'), 'flow: [');
  const expected = ['apple — draft\nbroken — invalid or unreadable\nzebra — draft'];
  assert.deepEqual(await invoke(' list '), expected);
  assert.deepEqual(await invoke('all'), expected);
});

test('/spec remove confirms before deleting and resets only the named flow’s ID history', async t => {
  const { cwd, invoke, save } = project(t);
  await invoke('notes');
  await invoke('other');
  const step = { step: 'Save a note', source: 'human' };
  assert.equal((await save('happy_path', step)).id, 'HP-1');
  const glossary = join(cwd, 'glossary.yaml');
  const glossaryText = '# Shared vocabulary\nterms: []\n';
  writeFileSync(glossary, glossaryText);
  assert.match((await invoke('remove notes', { accept: false }))[1], /Nothing changed/);
  assert.equal((await inspectFlow(cwd, 'notes')).happy_path[0].id, 'HP-1');
  assert.match((await invoke('remove missing'))[0], /Spec does not exist/);
  assert.match((await invoke('remove notes'))[1], /^Removed specs\/notes\.yaml/);
  assert.equal(await inspectFlow(cwd, 'notes'), undefined);
  assert.equal(readFileSync(glossary, 'utf8'), glossaryText);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'specs/.ids.json'), 'utf8')), { other: {} });
  await invoke('notes');
  assert.equal((await save('happy_path', step)).id, 'HP-1');
});

test('startup overview uses the saved steps and caps the description at 100 words', async t => {
  const { invoke, save } = project(t);
  const [empty] = await invoke();
  assert.match(empty, /^transcript: notes — draft\nNo steps recorded yet\./);
  assert.match(empty, /Answer one question at a time: happy path, business requirements, failure cases, components, then interfaces\./);
  assert.match((await invoke('notes', { mode: 'rpc' }))[0], /^notes — draft\n/);
  const step = Array.from({ length: 101 }, (_, i) => `word${i + 1}`).join(' ');
  await save('happy_path', { step, source: 'human' });
  const [overview, route] = await invoke();
  const description = overview.split('\n')[1];
  assert.equal(description.split(' ').length, 100);
  assert.match(description, /^word1 .* word100…$/);
  assert.match(overview, /Run \/spec notes to resume or, once filled, to start review/);
  assert.match(route, /^original: /);
});

test('no name prompts; cancellation, invalid names and malformed specs do not dispatch or overwrite', async t => {
  const { cwd, invoke } = project(t);
  assert.deepEqual(await invoke(''), []);
  assert.match((await invoke('../outside'))[0], /Cannot open/);
  assert.deepEqual(readdirSync(cwd), []);
  assert.match((await invoke('', { answer: 'notes' }))[1], /original: \/skill:spec-qa specs\/notes.yaml/);
  const path = join(cwd, 'specs/notes.yaml');
  writeFileSync(path, 'flow: notes\nstatus: filled\n');
  assert.match((await invoke())[0], /Cannot open/);
  assert.equal(readFileSync(path, 'utf8'), 'flow: notes\nstatus: filled\n');
});

test('one persisted flow: resume every part, stop at filled, review in replacement session, stop at approved', async t => {
  const { cwd, invoke, save } = project(t);
  const source = 'human';
  const resume = async match => {
    const calls = await invoke();
    assert.equal(calls.length, 2);
    assert.match(calls[0], /^transcript: notes — draft\n/);
    assert.match(calls[1], /^original: \/skill:spec-qa specs\/notes.yaml/);
    assert.match(calls[1], match);
  };
  await resume(/1: happy path/);
  await save('happy_path', { step: 'Save a note', source });
  await resume(/2: business/);
  await save('requirements', { text: 'Store note text', source, links: ['HP-1'] });
  await resume(/3: failure/);
  await save('failure_cases', [], { action: 'set' });
  await resume(/4: components/);
  await save('components', { name: 'Notes' });
  await resume(/4: requirements for C-1/);
  await save('component_requirements', { text: 'Persist text', links: ['BR-1'], source }, { component: 'C-1' });
  await resume(/5: interface for C-1/);
  await save('interfaces', { component: 'C-1', links: ['BR-1'], signature: 'save(text)', source });
  await resume(/5: preconditions for I-1/);
  await save('interfaces', { preconditions: [], postconditions: ['Note retrievable'], errors: [] }, { id: 'I-1', action: 'update' });
  await resume(/Finish:/);
  assert.equal((await inspectFlow(cwd, 'notes')).status, 'draft');
  await save('status', 'filled', { action: 'set' });
  assert.deepEqual(await invoke('all'), ['notes — filled']);
  assert.deepEqual(await invoke('notes', { cancel: true }), ['new session']);
  const declined = await invoke('notes', { accept: false });
  assert.match(declined[1], /^transcript: notes — filled\nSave a note\n\nReview the draft with a different model\./);
  assert.match(declined[2], /two\/critic/);
  assert.match(declined[3], /\/model/);
  assert.equal(declined[4], 'editor: /skill:spec-roast specs/notes.yaml');
  assert.ok(!declined.some(call => call.startsWith('fresh:')));
  const roast = await invoke();
  assert.equal(roast[0], 'new session');
  assert.equal(roast[3], 'fresh: /skill:spec-roast specs/notes.yaml');
  await save('status', 'approved', { action: 'set' });
  assert.deepEqual(await invoke(), ['transcript: notes — approved\nSave a note\n\nRead specs/notes.yaml for implementation and testing. The approved spec is read-only.']);
  assert.deepEqual(await invoke('all'), ['notes — approved']);
  assert.deepEqual(readdirSync(join(cwd, 'specs')).sort(), ['.ids.json', 'notes.yaml']);
});

const planSpec = { flow: 'notes', status: 'approved', happy_path: [{ id: 'HP-1', step: 'Save note', source: 'human' }],
  requirements: [{ id: 'BR-1', text: 'Persist notes', links: ['HP-1'], source: 'human' }],
  failure_cases: [{ id: 'FC-1', case: 'Blank note', links: ['BR-1'], source: 'human' }],
  components: [{ id: 'C-1', name: 'Store', requirements: [{ id: 'CR-1', text: 'Save note', links: ['BR-1'], source: 'human' }] }],
  interfaces: [{ id: 'I-1', component: 'C-1', signature: 'save(note)', preconditions: [], postconditions: [], errors: [], links: ['BR-1'], source: 'human' }], terms: [], open_questions: [] };

function planProject(t, status = 'approved') {
  const cwd = mkdtempSync(join(tmpdir(), 'plan-route-'));
  mkdirSync(join(cwd, 'specs'));
  writeFileSync(join(cwd, 'specs/notes.yaml'), YAML.stringify({ ...planSpec, status }));
  writeFileSync(join(cwd, 'specs/.ids.json'), '{"notes":{"HP":1,"BR":1,"FC":1,"C":1,"CR":1,"I":1}}\n');
  writeFileSync(join(cwd, 'glossary.yaml'), 'terms: []\n');
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const calls = [];
  const invoke = async (args, choice = 'plan:notes — incomplete') => {
    calls.length = 0;
    await runPlan({ sendUserMessage: async (prompt, options) => { assert.deepEqual(options, { expandPromptTemplates: true }); calls.push(`send: ${prompt}`); } }, args,
      { cwd, mode: 'rpc', hasUI: true, isIdle: () => true,
        ui: { notify: text => calls.push(text), confirm: async () => true, select: async () => choice } });
    return [...calls];
  };
  const create = () => updateTaskPlan(cwd, 'notes', 'add', { title: 'Save note', description: 'Persist valid notes and reject blank ones.',
    source_links: ['CR-1', 'I-1', 'FC-1'], acceptance_criteria: [{ description: 'Valid notes persist.' }],
    verification: [{ criteria: [1], test_file: 'test/notes.test.ts', test_name: 'saves notes', command: 'npm test -- test/notes.test.ts', status: 'planned' }], status: 'planned' });
  return { invoke, create };
}

test('/plan refuses unapproved specs', async t => {
  const { invoke } = planProject(t, 'filled');
  assert.deepEqual(await invoke('notes'), ['Spec notes must be approved before task planning.']);
});

test('/plan lists, selects, reviews, and removes persisted task plans', async t => {
  const { invoke, create } = planProject(t);
  assert.deepEqual(await invoke('list'), ['No plans found in plans/.']);
  await create();
  assert.deepEqual(await invoke('list'), ['notes — incomplete']);
  const selected = await invoke('');
  assert.deepEqual(selected, ['Plan notes — incomplete', 'send: /skill:task-planning specs/notes.yaml']);
  assert.match((await invoke('review notes'))[0], /^# Task plan — notes\n\n\*\*Status:\*\* incomplete/);
  assert.deepEqual(await invoke('remove notes'), ['Deleted plans/notes.yaml.']);
  assert.deepEqual(await invoke('list'), ['No plans found in plans/.']);
});
