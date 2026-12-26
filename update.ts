import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { compile } from '@earendil-works/pi-schema';
import YAML from 'yaml';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const schema = (name: string) => compile(JSON.parse(readFileSync(new URL(`./specs/${name}`, import.meta.url), 'utf8')));
const specSchema = schema('schema.json');
const glossarySchema = schema('glossary.schema.json');
const prefixes = { happy_path: 'HP', requirements: 'BR', failure_cases: 'FC', components: 'C',
  component_requirements: 'CR', interfaces: 'I', open_questions: 'OQ' };
export const sections = [...Object.keys(prefixes), 'terms', 'glossary', 'status'];
type Entry = Record<string, any>;
type Confirm = (title: string, message: string, review: { kind: 'draft' | 'roast' | 'approval'; spec: Entry }) => Promise<boolean>;

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function validate(validator: typeof specSchema, document: unknown) {
  const error = validator.errors(document)[0];
  if (error) throw new Error(`${error.path || '/'}: ${error.message}`);
}

function validateFlow(spec: Entry, glossary: Entry) {
  validate(specSchema, spec);
  const components: Entry[] = spec.components ?? [];
  const cr = components.flatMap(c => c.requirements ?? []);
  const entries: Entry[] = Object.keys(prefixes).flatMap(key => key === 'component_requirements' ? cr : spec[key] ?? []);
  const ids = new Set(entries.map(entry => entry.id));
  check(ids.size === entries.length, 'Duplicate ID');
  for (const entry of entries) {
    for (const id of entry.links ?? []) check(ids.has(id), `${entry.id}: unknown link ${id}`);
    if (entry.component) check(ids.has(entry.component), `${entry.id}: unknown component`);
  }
  const terms = new Set(glossary.terms.map((t: Entry) => t.term));
  for (const term of spec.terms ?? []) check(terms.has(term), `Unknown glossary term: ${term}`);
  if (spec.status !== 'draft') {
    const covered = new Set(cr.flatMap(r => r.links));
    const implemented = new Set(spec.interfaces.map((i: Entry) => i.component));
    for (const br of spec.requirements) check(covered.has(br.id), `${br.id} has no component requirement`);
    for (const component of components) check(implemented.has(component.id), `${component.id} has no interface`);
  }
  return ids;
}

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code !== 'ENOENT') throw error;
};

async function read(path: string) {
  const stat = await lstat(path).catch(missing);
  if (!stat) return undefined;
  check(stat.isFile() && stat.nlink === 1, 'Expected a regular, unlinked file');
  return readFile(path, 'utf8');
}

async function save(path: string, text: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(missing);
  }
}

function protectedPath(path: string) {
  const file = basename(path);
  const directory = basename(dirname(path)).toLowerCase();
  return file.toLowerCase() === 'glossary.yaml' ||
    (directory === 'specs' && /^(?:.*\.ya?ml|(?:glossary\.)?schema\.json|\.ids\.json|\.spec-lock)$/i.test(file)) ||
    (directory === 'plans' && /.*\.ya?ml$/i.test(file));
}

export async function blocksWrite(raw: string, cwd: string) {
  let name = raw.replace(/^@/, '').replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ');
  if (name.startsWith('file://')) name = fileURLToPath(name);
  if (name === '~' || name.startsWith('~/')) name = join(homedir(), name.slice(1));
  const path = resolve(cwd, name);
  if (protectedPath(path)) return true;
  const stat = await lstat(path).catch(missing);
  if (stat) return stat.nlink > 1 || protectedPath(await realpath(path));
  const parent = await realpath(dirname(path)).catch(missing);
  return !!parent && protectedPath(join(parent, basename(path)));
}

const slug = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
function counters(raw: string | undefined, flow: string, ids: Set<string>, create: boolean) {
  const ledger = raw === undefined ? {} : JSON.parse(raw);
  check(ledger && typeof ledger === 'object' && !Array.isArray(ledger), 'Invalid ID ledger');
  for (const [name, counts] of Object.entries(ledger)) {
    check(slug.test(name) && counts && typeof counts === 'object' && !Array.isArray(counts), 'Invalid ID ledger');
    for (const [key, count] of Object.entries(counts)) {
      check(Object.values(prefixes).includes(key) && Number.isSafeInteger(count) && count >= 0, 'Invalid ID counter');
    }
  }
  if (!Object.hasOwn(ledger, flow)) {
    check(create, 'Missing ID history; restore specs/.ids.json before editing');
    ledger[flow] = {};
  }
  const counts = ledger[flow];
  for (const id of ids) {
    const [key, number] = id.split('-');
    check(counts[key] >= Number(number), `ID history is behind ${id}; restore specs/.ids.json`);
  }
  return ledger;
}

function change(spec: Entry, glossary: Entry, counts: Entry, input: Entry) {
  const { section, action, id, component, value } = input;
  check(sections.includes(section), 'Unknown section');
  check(section === 'component_requirements' ? typeof component === 'string' : component === undefined, 'Specify component only for component_requirements');
  if (section === 'status') {
    check(action === 'set' && id === undefined, 'Use set for status');
    check((spec.status === 'draft' && value === 'filled') || (spec.status === 'filled' && value === 'approved'), 'Invalid status transition');
    if (value === 'filled') {
      spec.failure_cases ??= [];
      spec.terms ??= [];
      spec.open_questions ??= [];
    }
    spec.status = value;
    return { status: value };
  }
  if (section === 'failure_cases' && action === 'set') {
    check(spec.status === 'draft' && !spec.failure_cases?.length && id === undefined && Array.isArray(value) && !value.length,
      'Only an empty draft failure section may be marked as none');
    spec.failure_cases = [];
    return { failure_cases: [] };
  }
  if (section === 'terms') {
    check(['add', 'remove'].includes(action) && typeof value === 'string' && id === undefined, 'Use add/remove with a term name');
    const terms = spec.terms ??= [];
    if (action === 'add') terms.push(value);
    else {
      check(terms.includes(value), 'Term not linked');
      terms.splice(terms.indexOf(value), 1);
    }
    return value;
  }
  if (section === 'glossary') {
    check(spec.status === 'draft', 'Glossary is read-only during roast');
    check(['add', 'update'].includes(action) && id === undefined && typeof value?.term === 'string', 'Supply a complete glossary entry');
    const index = glossary.terms.findIndex((t: Entry) => t.term === value.term);
    check(action === 'add' ? index < 0 : index >= 0, 'Term already exists or was not found');
    glossary.terms[index < 0 ? glossary.terms.length : index] = value;
    return value;
  }
  const key = prefixes[section as keyof typeof prefixes];
  let items: Entry[];
  if (section === 'component_requirements') {
    const parent = spec.components?.find((c: Entry) => c.id === component);
    check(parent, 'Unknown component');
    items = parent.requirements ??= [];
  } else items = spec[section] ??= [];
  const index = items.findIndex(entry => entry.id === id);
  if (action === 'remove') {
    check(index >= 0 && value === undefined, 'Remove requires an existing ID and no value');
    check(!items[index].requirements?.length, 'Remove component requirements first');
    items.splice(index, 1);
    return { removed: id };
  }
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected an entry object');
  check(!Object.hasOwn(value, 'id'), 'IDs are generated automatically');
  check(section !== 'components' || !Object.hasOwn(value, 'requirements'), 'Write component_requirements separately');
  if (spec.status === 'draft' && value.source === 'agent_proposed') check(section === 'interfaces', 'Only interfaces may be proposed in draft');
  if (action === 'add') {
    check(id === undefined, 'Do not supply an ID on add');
    const next = (counts[key] ?? 0) + 1;
    check(Number.isSafeInteger(next), 'ID counter exhausted');
    counts[key] = next;
    const entry = { id: `${key}-${next}`, ...value };
    items.push(entry);
    return entry;
  }
  check(action === 'update' && index >= 0 && Object.keys(value).length, 'Update requires an existing ID and changed fields');
  items[index] = { ...items[index], ...value };
  return items[index];
}

async function loadFlow(cwd: string, flow: string) {
  check(typeof flow === 'string' && slug.test(flow), 'Flow must be a single filename stem using letters, digits, _ or -');
  const root = await realpath(cwd);
  const dir = join(root, 'specs');
  const file = join(dir, `${flow}.yaml`);
  const glossaryFile = join(root, 'glossary.yaml');
  const idsFile = join(dir, '.ids.json');
  const lock = join(dir, '.spec-lock');
  const snapshot = async () => {
    const stat = await lstat(dir).catch(missing);
    check(!stat || stat.isDirectory(), 'specs must be a real directory');
    return Promise.all([read(file), read(glossaryFile), read(idsFile)]);
  };
  const before = await snapshot();
  const [raw, terms, history] = before;
  const create = raw === undefined;
  const spec = create ? { flow, status: 'draft' } : YAML.parse(raw, { maxAliasCount: 0 });
  const glossary = terms === undefined ? { terms: [] } : YAML.parse(terms, { maxAliasCount: 0 });
  validate(glossarySchema, glossary);
  check(new Set(glossary.terms.map((t: Entry) => t.term)).size === glossary.terms.length, 'Duplicate glossary term');
  const ids = validateFlow(spec, glossary);
  check(spec.flow === flow, 'Flow and filename disagree');
  return { spec, glossary, ids, history, create, dir, file, glossaryFile, idsFile, lock, snapshot, before };
}

export async function listFlows(cwd: string) {
  const dir = join(cwd, 'specs');
  const stat = await lstat(dir).catch(missing);
  if (!stat) return [];
  check(stat.isDirectory(), 'specs must be a real directory');
  const rows: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    if (!name.endsWith('.yaml')) continue;
    const flow = name.slice(0, -5);
    if (!slug.test(flow)) continue;
    try {
      const spec = YAML.parse(await read(join(dir, name)), { maxAliasCount: 0 });
      validate(specSchema, spec);
      check(spec.flow === flow, 'Flow and filename disagree');
      rows.push(`${flow} — ${spec.status}`);
    } catch {
      rows.push(`${flow} — invalid or unreadable`);
    }
  }
  return rows;
}

export async function inspectFlow(cwd: string, flow: string) {
  const { spec, ids, history, create } = await loadFlow(cwd, flow);
  if (create) return undefined;
  if (spec.status !== 'approved') counters(history, flow, ids, false);
  return spec;
}

export async function removeFlow(cwd: string, flow: string, confirm: (detail: string) => Promise<boolean>) {
  const { create, history, file, idsFile, lock, snapshot, before } = await loadFlow(cwd, flow);
  const raw = before[0];
  check(!create && raw !== undefined, 'Spec does not exist');
  const ledger = counters(history, flow, new Set(), true);
  delete ledger[flow];
  if (!await confirm(`Delete specs/${flow}.yaml and reset its ID history? glossary.yaml will not change.`)) return false;

  await mkdir(lock);
  try {
    check((await snapshot()).every((text, i) => text === before[i]), 'Files changed; read again before retrying');
    await unlink(file);
    // shortcut: restore on write errors; use a journal if crash-atomic deletion becomes necessary.
    if (history !== undefined) {
      try {
        await save(idsFile, JSON.stringify(ledger, null, 2) + '\n');
      } catch (error) {
        await save(file, raw);
        throw error;
      }
    }
  } finally {
    await rmdir(lock);
  }
  return true;
}

export async function update(cwd: string, input: Entry, confirm: Confirm, signal?: AbortSignal) {
  const { flow, section, action, value, related, review } = input;
  const mutationKeys = ['section', 'action', 'id', 'component', 'value'];
  check(Object.keys(input).every(k => ['flow', 'related', 'review', ...mutationKeys].includes(k)), 'Unknown argument');
  const { spec, glossary, ids, history, create, dir, file, glossaryFile, idsFile, lock, snapshot, before } = await loadFlow(cwd, flow);
  check(spec.status !== 'approved', 'Approved specs are immutable');
  const roast = spec.status === 'filled';
  const approval = section === 'status' && value === 'approved';
  if (review !== undefined) check(roast && !approval && typeof review === 'string' && review.trim(), 'Review issue is only for roast edits');
  if (related !== undefined) {
    check(review && section !== 'status' && section !== 'glossary' && Array.isArray(related) && related.length && related.every(edit =>
      edit && typeof edit === 'object' && Object.keys(edit).every(k => mutationKeys.includes(k)) &&
      edit.section !== 'status' && edit.section !== 'glossary'), 'Related edits must belong to one roast issue');
  }
  const ledger = counters(history, flow, ids, create);
  const counts = ledger[flow];
  let changed;
  if (create) {
    check(section === 'status' && action === 'set' && value === 'draft' && input.id === undefined && input.component === undefined, 'Create draft first');
    changed = { status: 'draft' };
  } else {
    changed = change(spec, glossary, counts, input);
    if (related) changed = [changed, ...related.map(edit => change(spec, glossary, counts, edit))];
  }
  validate(glossarySchema, glossary);
  validateFlow(spec, glossary);
  const glossaryWrite = section === 'glossary';
  if (roast || glossaryWrite || changed.source === 'agent_proposed') {
    const title = approval ? `Approve ${flow} permanently?` : `${flow}: ${action} ${section}?`;
    const detail = approval ? 'This spec will become immutable.' : JSON.stringify(changed);
    check(await confirm(title, detail, { kind: approval ? 'approval' : roast ? 'roast' : 'draft', spec }), 'Not confirmed; nothing saved');
  }
  signal?.throwIfAborted();
  await mkdir(dir, { recursive: true });
  check((await lstat(dir)).isDirectory(), 'Invalid specs directory');
  // Hold a cross-process lock only for the commit, never during a human decision.
  await mkdir(lock);
  try {
    check((await snapshot()).every((text, i) => text === before[i]), 'Files changed; read again before retrying');
    signal?.throwIfAborted();
    if (glossaryWrite) await save(glossaryFile, YAML.stringify(glossary));
    else {
      // Reserve IDs first: a failed spec write may leave a gap, never a reused ID.
      const next = JSON.stringify(ledger, null, 2) + '\n';
      if (next !== history) await save(idsFile, next);
      await save(file, YAML.stringify(spec));
    }
  } finally {
    await rmdir(lock);
  }
  return changed;
}
