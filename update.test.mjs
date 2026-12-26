import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { blocksWrite, update } from './update.ts';

const draft = { flow: 'notes', section: 'status', action: 'set', value: 'draft' };
const source = 'human';
const hp = { step: 'Save a note', source };
const br = { text: 'Store nonblank notes', source, links: ['HP-1'] };
const cr = { text: 'Persist text', links: ['BR-1'], source };
const contract = { component: 'C-1', signature: 'save(text): Note', links: ['BR-1'], source: 'agent_proposed',
  preconditions: [], postconditions: ['Note is readable'], errors: [] };
const term = { term: 'note', meaning: 'A text entry', banned_synonyms: ['memo'] };
const yes = async () => true;
const no = async () => false;
const unexpected = async () => assert.fail('Unexpected confirmation');
function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'super-spec-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test('direct writes to task-plan documents are blocked', async t => {
  const root = project(t);
  for (const path of ['plans/notes.yaml', 'plans/notes.yml', join(root, 'plans/notes.yaml')]) {
    assert.equal(await blocksWrite(path, root), true);
  }
  assert.equal(await blocksWrite('plans/readme.md', root), false);
});

async function fixture(t) {
  const root = project(t);
  const run = (section, action, value, extra = {}, confirm = unexpected) =>
    update(root, { flow: 'notes', section, action, value, ...extra }, confirm);
  const add = (section, value, extra, confirm) => run(section, 'add', value, extra, confirm);
  const file = join(root, 'specs/notes.yaml');
  const read = () => readFileSync(file, 'utf8');
  assert.deepEqual(await update(root, draft, unexpected), { status: 'draft' });
  return { root, run, add, file, read };
}

test('partial draft accepted; unknown fields, missing stored IDs, bad types and incomplete filled rejected without writing', async t => {
  const { root, run, add, file, read } = await fixture(t);
  const before = read();
  await assert.rejects(add('happy_path', { ...hp, unknown: true }));
  await assert.rejects(add('happy_path', { ...hp, step: 5 }));
  await assert.rejects(add('happy_path', { ...hp, id: 'HP-9' }), /automatically/);
  await assert.rejects(run('status', 'set', 'filled'));
  await assert.rejects(run('status', 'set', 'approved'), /transition/);
  await assert.rejects(update(root, { ...draft, flow: '../other' }, yes), /filename/);
  assert.equal(read(), before);
  writeFileSync(file, JSON.stringify({ flow: 'notes', status: 'draft', happy_path: [hp] }));
  await assert.rejects(add('happy_path', hp), /id/);
});

test('per-flow generated IDs survive deletion, restart and nested component updates; replies are one entry', async t => {
  const { root, run, add } = await fixture(t);
  assert.deepEqual(await add('happy_path', hp), { id: 'HP-1', ...hp });
  assert.deepEqual(await run('happy_path', 'remove', undefined, { id: 'HP-1' }), { removed: 'HP-1' });
  const { update: restarted } = await import('./update.ts?restart');
  const request = { flow: 'notes', section: 'happy_path', action: 'add', value: hp };
  assert.equal((await restarted(root, request, unexpected)).id, 'HP-2');
  await update(root, { ...draft, flow: 'other' }, unexpected);
  assert.equal((await update(root, { ...request, flow: 'other' }, unexpected)).id, 'HP-1');
  await add('requirements', { ...br, links: ['HP-2'] });
  await add('components', { name: 'Store' });
  await add('components', { name: 'API' });
  await assert.rejects(add('components', { name: 'Nested', requirements: [cr] }), /separately/);
  assert.equal((await add('component_requirements', cr, { component: 'C-1' })).id, 'CR-1');
  assert.equal((await add('component_requirements', cr, { component: 'C-2' })).id, 'CR-2');
  assert.deepEqual(await run('component_requirements', 'update', { text: 'Return note' }, { component: 'C-2', id: 'CR-2' }),
    { ...cr, text: 'Return note', id: 'CR-2' });
});

test('missing or stale ID history cannot silently reset counters', async t => {
  const { root, run, add, read } = await fixture(t);
  const ledger = join(root, 'specs/.ids.json');
  await add('happy_path', hp);
  const valid = readFileSync(ledger);
  writeFileSync(ledger, '{"notes":{"HP":0}}');
  await assert.rejects(add('happy_path', hp), /behind HP-1/);
  writeFileSync(ledger, valid);
  await run('happy_path', 'remove', undefined, { id: 'HP-1' });
  const before = read();
  rmSync(ledger);
  await assert.rejects(add('happy_path', hp), /Missing ID history/);
  assert.equal(read(), before);
});

test('unknown links, duplicate IDs and invalid proposals fail; no dangling references after removal', async t => {
  const { run, add, file } = await fixture(t);
  await assert.rejects(add('requirements', br), /unknown link/);
  await assert.rejects(add('happy_path', { ...hp, source: 'agent_proposed' }), /Only interfaces/);
  await add('happy_path', hp);
  await add('requirements', br);
  await assert.rejects(run('happy_path', 'remove', undefined, { id: 'HP-1' }), /unknown link/);
  await assert.rejects(add('interfaces', contract), /unknown component/);
  const a = { ...hp, id: 'HP-1' };
  writeFileSync(file, JSON.stringify({ flow: 'notes', status: 'draft', happy_path: [a, a] }));
  await assert.rejects(add('happy_path', hp), /Duplicate ID/);
});

test('shared glossary requires confirmation and only existing names can be linked', async t => {
  const { root, add, run } = await fixture(t);
  await assert.rejects(add('terms', term.term), /Unknown glossary/);
  await assert.rejects(add('glossary', term, {}, no), /Not confirmed/);
  assert.equal(existsSync(join(root, 'glossary.yaml')), false);
  assert.deepEqual(await add('glossary', term, {}, yes), term);
  await assert.rejects(add('glossary', term), /exists/);
  await assert.rejects(run('glossary', 'update', { ...term, meaning: 'different' }, {}, no), /Not confirmed/);
  assert.equal(await add('terms', 'note'), 'note');
  await update(root, { ...draft, flow: 'other' }, unexpected);
  assert.equal(await update(root, { flow: 'other', section: 'terms', action: 'add', value: 'note' }, unexpected), 'note');
});

test('coverage, interface consent, roast confirmation, open questions, final approval and immutability', async t => {
  const { run, add, read } = await fixture(t);
  await add('happy_path', hp);
  await add('requirements', br);
  await add('requirements', { ...br, text: 'Return note' });
  await add('components', { name: 'Store' });
  await add('component_requirements', cr, { component: 'C-1' });
  const before = read();
  await assert.rejects(add('interfaces', contract, {}, no), /Not confirmed/);
  assert.equal(read(), before);
  assert.equal((await add('interfaces', contract, {}, yes)).id, 'I-1');
  await assert.rejects(run('status', 'set', 'filled'), /BR-2/);
  await add('components', { name: 'API' });
  await add('component_requirements', { ...cr, links: ['BR-2'] }, { component: 'C-2' });
  await assert.rejects(run('status', 'set', 'filled'), /C-2/);
  await add('interfaces', { ...contract, component: 'C-2', links: ['BR-2'], source });
  await add('open_questions', { question: 'Maximum size?' });
  assert.deepEqual(await run('status', 'set', 'filled'), { status: 'filled' });
  await assert.rejects(add('glossary', term, {}, yes), /read-only/);
  await assert.rejects(run('status', 'set', 'approved'), /open_questions/);
  await assert.rejects(run('requirements', 'update', { text: 'Changed' }, { id: 'BR-1' }, no), /Not confirmed/);
  await run('open_questions', 'remove', undefined, { id: 'OQ-1' }, yes);
  await assert.rejects(run('status', 'set', 'approved', {}, no), /Not confirmed/);
  assert.deepEqual(await run('status', 'set', 'approved', {}, yes), { status: 'approved' });
  const approved = read();
  await assert.rejects(add('happy_path', hp, {}, yes), /immutable/);
  await assert.rejects(run('status', 'set', 'draft', {}, yes), /immutable/);
  assert.equal(read(), approved);
});

test('changes during confirmation are not overwritten; linked storage is refused', async t => {
  const { root, file, add, read } = await fixture(t);
  const newer = read() + '# concurrent edit\n';
  await assert.rejects(add('glossary', term, {}, async () => { writeFileSync(file, newer); return true; }), /Files changed/);
  assert.equal(read(), newer);
  symlinkSync(file, join(root, 'glossary.yaml'));
  await assert.rejects(add('happy_path', hp), /unlinked/);
  const another = project(t);
  symlinkSync(join(root, 'specs'), join(another, 'specs'));
  await assert.rejects(update(another, draft, yes), /real directory/);
});

test('write protection covers schemas, specs, glossary, ID ledger and symlink aliases, not ordinary files', async t => {
  const { root, file } = await fixture(t);
  symlinkSync(file, join(root, 'alias.txt'));
  symlinkSync(join(root, 'specs'), join(root, 'alias-dir'));
  for (const path of ['specs/a.yaml', '@specs/notes.yaml', 'glossary.yaml', 'specs/.ids.json', 'alias.txt', 'alias-dir/new.yaml',
    'specs/schema.json', 'specs/glossary.schema.json', fileURLToPath(new URL('specs/schema.json', import.meta.url))]) {
    assert.equal(await blocksWrite(path, root), true, path);
  }
  assert.equal(await blocksWrite('README.md', root), false);
  assert.equal(await blocksWrite('specs/README.md', root), false);
});

test('live offline Pi routes QA, shows status previews, and makes one decision per roast issue', { timeout: 15000 }, async t => {
  const root = project(t);
  const bridge = join(root, 'bridge.ts');
  const extension = fileURLToPath(new URL('./spec-update.ts', import.meta.url));
  writeFileSync(bridge, `import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const { lstat, rmdir } = fs;
    let inject = false, committed = false;
    // Fail only the preview read, after the commit has released its lock.
    fs.rmdir = async path => { await rmdir(path); if (inject) committed = true; };
    fs.lstat = async path => {
      if (inject && committed && path.endsWith('/fault.yaml')) throw new Error('injected preview read error');
      return lstat(path);
    };
    syncBuiltinESMExports();
    const { default: load } = await import(${JSON.stringify(extension)});
    export default function(pi) {
      let tool, gate, render, specCommand;
      load(Object.assign(Object.create(pi), {
        registerCommand(name, command) { if (name==='spec') specCommand=command; pi.registerCommand(name, command); },
        registerTool(t) { tool=t; pi.registerTool(t); },
        registerEntryRenderer(type, fn) { render=fn; pi.registerEntryRenderer(type, fn); },
        on(name, fn) { if(name==='tool_call') gate=fn; pi.on(name, fn); }
      }));
      pi.on('input', (event,ctx) => {
        ctx.ui.notify('dispatched: ' + event.text, 'info');
        return {action:'handled'};
      });
      pi.on('user_bash', async (_,ctx) => {
        const blocked = await Promise.all(['write','edit'].map(toolName => gate({toolName,input:{path:'specs/example.yaml'}},ctx)));
        const dialogs = [], previews = [];
        let choice, confirmed = false;
        const ui = { ...ctx.ui, notify: text => previews.push(text), select: async (_, choices) => {
          dialogs.push(choices); return choice;
        }, input: async () => 'Use a different title.', confirm: async (title, detail) => {
          dialogs.push(title); previews.push(detail); return confirmed;
        } };
        const run = (section, action, value, extra) => tool.execute('2', { flow: 'notes', section, action, value, ...extra }, undefined, undefined, { ...ctx, ui });
        const populate = async flow => {
          const save = (section, value, extra) => run(section, 'add', value, {flow, ...extra});
          const result = await save('happy_path',${JSON.stringify(hp)});
          await save('requirements',${JSON.stringify(br)});
          await save('components',{name:'Store'});
          await save('component_requirements',${JSON.stringify(cr)},{component:'C-1'});
          await save('interfaces',{...${JSON.stringify(contract)},source:'human'});
          return result;
        };
        const result = await populate('notes');
        await run('status','set','filled');
        const proposal = {id:'HP-1', review:'HP-1: Add a title.', related:[{section:'requirements',action:'update',id:'BR-1',value:{text:'Store the title'}}]};
        choice = 'Deny';
        const denied = await run('happy_path','update',{step:'Save a titled note'},proposal);
        choice = 'Specify';
        const specified = await run('happy_path','update',{step:'Save a titled note'},proposal);
        const snapshot = previews[0];
        await run('status','set','approved').catch(() => {});
        const afterRefusals = previews.at(-1);
        choice = 'Approve and update spec';
        const saved = await run('happy_path','update',{step:'Save a titled note'},proposal);
        confirmed = true;
        const approved = await run('status','set','approved');
        const approvalPreview = previews.at(-1);
        const rendered = render({data:snapshot}).render(100).join('\\n');
        await run('status','set','draft',{flow:'fault'});
        await populate('fault');
        previews.length = 0;
        let faultResult;
        inject = true;
        try { faultResult = await run('status','set','filled',{flow:'fault'}); }
        finally { inject = false; }
        const completions = specCommand.getArgumentCompletions('li');
        const command = pi.getCommands().find(command => command.name === 'spec');
        return { result: { output:JSON.stringify({command,completions,blocked,result,dialogs,snapshot,afterRefusals,denied,specified,saved,approved,approvalPreview,rendered,faultResult,faultNotice:previews[0]}),exitCode:0,cancelled:false,truncated:false } };
      });
    }`);
  const child = spawn('pi', ['--offline', '--mode', 'rpc', '--no-session', '--agent-dir', join(root, 'pi'), '--no-extensions', '--no-skills', '-e', bridge], { cwd: root });
  t.after(() => child.kill());
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  child.stdin.write(JSON.stringify({ type: 'prompt', message: '/spec notes', id: 'route' }) + '\n');
  let footer, overview;
  for await (const line of createInterface({ input: child.stdout })) {
    const response = JSON.parse(line);
    if (response.method === 'setStatus' && response.statusKey === 'super-spec') footer = response.statusText;
    if (response.method === 'notify' && response.message.startsWith('notes — draft\n')) overview = response.message;
    if (response.id === 'route') assert.ok(response.success, JSON.stringify(response) + errors);
    if (response.method === 'notify' && response.message.startsWith('dispatched:')) {
      assert.equal(footer, '📄 super-spec');
      assert.match(overview, /^notes — draft\nNo steps recorded yet\./);
      assert.match(response.message, /^dispatched: \/skill:spec-qa specs\/notes.yaml\nResume at 1:/);
      child.stdin.write(JSON.stringify({ type: 'bash', command: 'pwd', id: 'probe' }) + '\n');
    }
    if (response.id !== 'probe') continue;
    assert.ok(response.success, JSON.stringify(response) + errors);
    assert.ok(response.data.output.startsWith('{'), errors || response.data.output);
    const { command, completions, blocked, result, dialogs, snapshot, afterRefusals, denied, specified, saved, approved, approvalPreview, rendered, faultResult, faultNotice } = JSON.parse(response.data.output);
    assert.match(command.description, /\/spec list/);
    assert.deepEqual(completions.map(item => item.value), ['list']);
    assert.ok(blocked.every(b => b.block));
    assert.deepEqual(result, { content: [{ type: 'text', text: 'Saved HP-1' }] });
    assert.match(snapshot, /^# notes\n\n\*\*Status:\*\* filled/);
    assert.match(snapshot, /HP-1 — Save a note/);
    assert.match(snapshot, /CR\\-1/);
    assert.match(snapshot, /Postconditions/);
    assert.match(denied.content[0].text, /denied.*Nothing saved/);
    assert.match(specified.content[0].text, /Use a different title.*Nothing saved/);
    assert.match(afterRefusals, /HP-1 — Save a note/);
    assert.match(afterRefusals, /BR-1 — Store nonblank notes/);
    assert.deepEqual(dialogs, [
      ['Deny', 'Approve and update spec', 'Specify'], ['Deny', 'Approve and update spec', 'Specify'],
      'Approve notes permanently?', ['Deny', 'Approve and update spec', 'Specify'], 'Approve notes permanently?',
    ]);
    assert.equal(saved.content[0].text, 'Saved HP-1\nSaved BR-1');
    assert.match(approvalPreview, /HP-1 — Save a titled note/);
    assert.match(approvalPreview, /BR-1 — Store the title/);
    assert.equal(approved.content[0].text, 'Status: approved');
    assert.match(rendered, /CR-1/);
    assert.doesNotMatch(rendered, /CR\\-1/);
    assert.match(rendered, /Postconditions/);
    assert.equal(faultResult.content[0].text, 'Status: filled');
    assert.match(faultNotice, /Saved, but the spec preview could not load: injected preview read error/);
    assert.match(readFileSync(join(root, 'specs/fault.yaml'), 'utf8'), /^status: filled$/m);
    return;
  }
  assert.fail(errors);
});
