import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import YAML from 'yaml';
import { inspectFlow } from './update.ts';
import { validateTask, validateTaskPlan, validateTaskPlanShape } from './task-plan.ts';

type Entry = Record<string, any>;

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function save(path: string, value: Entry) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, YAML.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

function pathFor(cwd: string, flow: string) {
  return join(cwd, 'plans', `${flow}.yaml`);
}

export async function loadTaskPlan(cwd: string, flow: string) {
  const raw = await readFile(pathFor(cwd, flow), 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (raw === undefined) return { flow, status: 'incomplete', tasks: [] };
  const plan = YAML.parse(raw, { maxAliasCount: 0 });
  validateTaskPlanShape(plan);
  check(plan.flow === flow, 'Task plan and filename disagree');
  return plan as Entry;
}

function nextId(tasks: Entry[], prefix: string, offset = 1) {
  const ids = tasks.flatMap(task => [task.id, ...(task.acceptance_criteria ?? []).map((criterion: Entry) => criterion.id),
    ...(task.verification ?? []).map((verification: Entry) => verification.id)]);
  return `${prefix}-${Math.max(0, ...ids.filter(id => id.startsWith(`${prefix}-`)).map(id => Number(id.slice(prefix.length + 1)))) + offset}`;
}

function createTask(tasks: Entry[], value: Entry) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Task must be an object');
  check(!Object.hasOwn(value, 'id'), 'Task IDs are generated automatically');
  const criteria = value.acceptance_criteria;
  check(Array.isArray(criteria) && criteria.length, 'Task needs acceptance criteria');
  const ids = criteria.map((_: Entry, index: number) => nextId(tasks, 'AC', index + 1));
  const task = { ...value, id: nextId(tasks, 'T'),
    acceptance_criteria: criteria.map((criterion: Entry, index: number) => {
      check(criterion && typeof criterion === 'object' && !Object.hasOwn(criterion, 'id'), 'Acceptance criterion IDs are generated automatically');
      return { id: ids[index], ...criterion };
    }),
    verification: value.verification?.map((verification: Entry) => {
      check(verification && typeof verification === 'object' && !Object.hasOwn(verification, 'id'), 'Verification IDs are generated automatically');
      check(Array.isArray(verification.criteria), 'Verification criteria must be criterion indexes');
      const mapped = verification.criteria.map((index: number) => {
        check(Number.isInteger(index) && index >= 1 && index <= ids.length, 'Verification criterion index is invalid');
        return ids[index - 1];
      });
      return { ...verification, id: nextId(tasks, 'V', value.verification.indexOf(verification) + 1), criteria: mapped };
    }),
  };
  return task;
}

export async function updateTaskPlan(cwd: string, flow: string, action: 'add' | 'update' | 'remove', value?: Entry, id?: string) {
  const spec = await inspectFlow(cwd, flow);
  check(spec, 'Spec does not exist');
  const plan = await loadTaskPlan(cwd, flow);
  check(plan.status !== 'complete', 'Approved task plans are read-only; edit or delete only after human confirmation');
  let changed: Entry | string;
  if (action === 'add') {
    const task = createTask(plan.tasks, value as Entry);
    validateTask(spec, task, plan.tasks);
    plan.tasks.push(task);
    changed = task;
  } else if (action === 'update') {
    check(typeof id === 'string', 'Update requires task ID');
    const index = plan.tasks.findIndex((task: Entry) => task.id === id);
    check(index >= 0 && value && value.id === id, 'Update requires the complete existing task with its generated IDs');
    const others = plan.tasks.filter((_: Entry, candidate: number) => candidate !== index);
    validateTask(spec, value, others);
    plan.tasks[index] = value;
    changed = value;
  } else {
    check(typeof id === 'string' && value === undefined, 'Remove requires task ID only');
    const index = plan.tasks.findIndex((task: Entry) => task.id === id);
    check(index >= 0, 'Unknown task ID');
    check(!plan.tasks.some((task: Entry) => task.dependencies?.includes(id)), 'Remove dependent tasks first');
    plan.tasks.splice(index, 1);
    changed = id;
  }
  plan.status = 'incomplete';
  await save(pathFor(cwd, flow), plan);
  return { spec, plan, changed };
}

export async function reviewTaskPlan(cwd: string, flow: string) {
  const spec = await inspectFlow(cwd, flow);
  check(spec, 'Spec does not exist');
  const plan = await loadTaskPlan(cwd, flow);
  validateTaskPlan(spec, { ...plan, status: 'complete' });
  return { spec, plan };
}

export async function setTaskPlanStatus(cwd: string, flow: string, status: 'incomplete' | 'complete') {
  const plan = status === 'complete' ? (await reviewTaskPlan(cwd, flow)).plan : await loadTaskPlan(cwd, flow);
  plan.status = status;
  await save(pathFor(cwd, flow), plan);
  return plan;
}

export async function deleteTaskPlan(cwd: string, flow: string) {
  await unlink(pathFor(cwd, flow));
}
