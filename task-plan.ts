import { readFileSync } from 'node:fs';
import { compile } from '@earendil-works/pi-schema';

type Entry = Record<string, any>;

const schema = (name: string) => compile(JSON.parse(readFileSync(new URL(`./specs/${name}`, import.meta.url), 'utf8')));
const taskPlanSchema = schema('task-plan.schema.json');

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export function validateTaskPlanShape(document: unknown) {
  const error = taskPlanSchema.errors(document)[0];
  if (error) throw new Error(`${error.path || '/'}: ${error.message}`);
}

function specEntries(spec: Entry) {
  const entries = new Map<string, Entry>();
  const add = (entry: Entry, links: string[] = []) => {
    check(!entries.has(entry.id), `Duplicate spec ID: ${entry.id}`);
    entries.set(entry.id, { ...entry, links });
  };
  for (const entry of spec.happy_path ?? []) add(entry);
  for (const entry of spec.requirements ?? []) add(entry, entry.links);
  for (const entry of spec.failure_cases ?? []) add(entry, entry.links);
  for (const component of spec.components ?? []) {
    add(component, (component.requirements ?? []).map((requirement: Entry) => requirement.id));
    for (const requirement of component.requirements ?? []) add(requirement, requirement.links);
  }
  for (const entry of spec.interfaces ?? []) add(entry, [entry.component, ...(entry.links ?? [])]);
  for (const entry of entries.values()) {
    for (const link of entry.links) check(entries.has(link), `${entry.id}: unknown spec link ${link}`);
  }
  return entries;
}

function reachesIntent(id: string, entries: Map<string, Entry>, seen = new Set<string>()): boolean {
  if (/^(HP|BR)-/.test(id)) return true;
  if (seen.has(id)) return false;
  seen.add(id);
  const entry = entries.get(id);
  return !!entry && entry.links.some((link: string) => reachesIntent(link, entries, seen));
}

function ensureUnique(values: string[], label: string) {
  const seen = new Set<string>();
  for (const value of values) {
    check(!seen.has(value), `Duplicate ${label}: ${value}`);
    seen.add(value);
  }
}

function ensureAcyclic(tasks: Entry[]) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    check(!visiting.has(id), `Cyclical task dependency: ${id}`);
    const task = byId.get(id);
    check(task, `Unknown dependency ${id}`);
    visiting.add(id);
    for (const dependency of task.dependencies ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.id);
}

function values(tasks: Entry[], key: 'acceptance_criteria' | 'verification', field: string) {
  return tasks.flatMap(task => (task[key] ?? []).map((entry: Entry) => entry[field]));
}

/** Validates one complete task before it is added to an incomplete plan. */
export function validateTask(spec: Entry, task: unknown, existingTasks: Entry[] = []) {
  check(spec?.status === 'approved', 'Task plans require an approved spec');
  validateTaskPlanShape({ flow: spec.flow, status: 'incomplete', tasks: [task] });
  const candidate = task as Entry;
  const entries = specEntries(spec);

  check(!existingTasks.some(existing => existing.id === candidate.id), `Duplicate task ID: ${candidate.id}`);
  ensureUnique(candidate.acceptance_criteria.map((criterion: Entry) => criterion.id), 'acceptance criterion ID');
  ensureUnique(candidate.verification.map((verification: Entry) => verification.id), 'verification ID');
  ensureUnique(candidate.verification.map((verification: Entry) => verification.test_name), 'test name');
  for (const [key, label] of [['acceptance_criteria', 'acceptance criterion ID'], ['verification', 'verification ID']] as const) {
    const field = key === 'acceptance_criteria' ? 'id' : 'id';
    const candidateValues = values([candidate], key, field);
    const existingValues = values(existingTasks, key, field);
    for (const value of candidateValues) check(!existingValues.includes(value), `Duplicate ${label}: ${value}`);
  }
  for (const verification of candidate.verification) {
    check(!values(existingTasks, 'verification', 'test_name').includes(verification.test_name), `Duplicate test name: ${verification.test_name}`);
  }

  for (const source of candidate.source_links) {
    check(entries.has(source), `${candidate.id}: unknown source link ${source}`);
    check(reachesIntent(source, entries), `${candidate.id}: source link ${source} does not reach a happy path or business requirement`);
  }
  const criteria = new Set(candidate.acceptance_criteria.map((criterion: Entry) => criterion.id));
  for (const verification of candidate.verification) {
    for (const criterion of verification.criteria) check(criteria.has(criterion), `${candidate.id}: unknown acceptance criterion ${criterion}`);
    check(verification.test_file && verification.test_name, `${candidate.id}: verification ${verification.id} requires test_file and test_name`);
  }

  const existingIds = new Set(existingTasks.map(existing => existing.id));
  for (const dependency of candidate.dependencies ?? []) check(existingIds.has(dependency), `${candidate.id}: unknown dependency ${dependency}`);
  ensureAcyclic([...existingTasks, candidate]);
}

/** Validates that a complete task plan covers the whole approved spec flow. */
export function validateTaskPlan(spec: Entry, plan: unknown) {
  validateTaskPlanShape(plan);
  const taskPlan = plan as Entry;
  check(taskPlan.status === 'complete', 'Final task-plan validation requires status complete');
  check(taskPlan.flow === spec.flow, `Task plan flow does not match approved spec: ${spec.flow}`);

  const tasks: Entry[] = taskPlan.tasks;
  ensureUnique(tasks.map(task => task.id), 'task ID');
  for (const [index, task] of tasks.entries()) validateTask(spec, task, tasks.filter((_, other) => other !== index));

  const sourced = new Set(tasks.flatMap(task => task.source_links));
  const componentRequirements = (spec.components ?? []).flatMap((component: Entry) => component.requirements ?? []);
  for (const source of [...componentRequirements, ...(spec.interfaces ?? []), ...(spec.failure_cases ?? [])]) {
    check(sourced.has(source.id), `Required spec source has no task coverage: ${source.id}`);
  }
  for (const component of spec.components ?? []) {
    const covered = sourced.has(component.id) || component.requirements.some((requirement: Entry) => sourced.has(requirement.id)) ||
      (spec.interfaces ?? []).some((contract: Entry) => contract.component === component.id && sourced.has(contract.id));
    check(covered, `Component has no task coverage: ${component.id}`);
  }
  for (const failure of spec.failure_cases ?? []) {
    const task = tasks.find(candidate => candidate.source_links.includes(failure.id));
    check(task?.verification.length, `Failure case has no verification coverage: ${failure.id}`);
  }
}
