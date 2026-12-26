import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { inspectFlow, listFlows, removeFlow, update } from './update.ts';
import { deleteTaskPlan, loadTaskPlan } from './task-update.ts';
import { validateTaskPlanShape } from './task-plan.ts';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import YAML from 'yaml';

type Entry = Record<string, any>;

export const overviewType = 'spec-overview';

export function resumeAt(spec: Entry): string {
  if (!spec.happy_path?.length) return '1: happy path';
  if (!spec.requirements?.length) return '2: business requirements';
  if (spec.failure_cases === undefined && !spec.components?.length) return '3: failure cases';
  if (!spec.components?.length) return '4: components and their requirements';
  const covered = new Set<string>();
  for (const component of spec.components) {
    if (!component.requirements?.length) return `4: requirements for ${component.id}`;
    for (const cr of component.requirements) for (const link of cr.links) covered.add(link);
  }
  const missing = spec.requirements.find((br: Entry) => !covered.has(br.id));
  if (missing) return `4: component coverage for ${missing.id}`;
  for (const component of spec.components) {
    const contracts = spec.interfaces?.filter((i: Entry) => i.component === component.id);
    if (!contracts?.length) return `5: interface for ${component.id}`;
    for (const contract of contracts) {
      const field = ['signature', 'preconditions', 'postconditions', 'errors'].find(key => contract[key] === undefined);
      if (field) return `5: ${field} for ${contract.id} on ${component.id}`;
    }
  }
  return 'Finish: verify completeness, set filled and stop. Do not start a roast.';
}

function overview(spec: Entry): string {
  const steps = spec.happy_path?.map((entry: Entry) => entry.step.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()) ?? [];
  const words = steps.filter(Boolean).join(' → ').match(/\S+/g) ?? [];
  const description = words.length
    ? words.slice(0, 100).join(' ') + (words.length > 100 ? '…' : '')
    : 'No steps recorded yet.';
  const command = `/spec ${spec.flow}`;
  const guide = spec.status === 'draft'
    ? `Answer one question at a time: happy path, business requirements, failure cases, components, then interfaces. Answers are saved as you go. Run ${command} to resume or, once filled, to start review.`
    : spec.status === 'filled'
    ? 'Review the draft with a different model. Accept, reject, or clarify proposed changes before approving the spec.'
    : `Read specs/${spec.flow}.yaml for implementation and testing. The approved spec is read-only.`;
  return `${spec.flow} — ${spec.status}\n${description}\n\n${guide}`;
}

export async function runSpec(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
  if (!ctx.isIdle()) return ctx.ui.notify('Wait for the current turn before running /spec.', 'warning');
  const arg = args.trim();
  const removal = /^remove\s+(.+)$/.exec(arg);
  if (removal) {
    const flow = removal[1];
    try {
      const removed = await removeFlow(ctx.cwd, flow, detail => ctx.ui.confirm('Delete spec permanently?', detail));
      return ctx.ui.notify(removed ? `Removed specs/${flow}.yaml and reset its ID history.` : 'Removal cancelled. Nothing changed.', 'info');
    } catch (error) {
      return ctx.ui.notify(`Cannot remove spec: ${(error as Error).message}`, 'error');
    }
  }
  if (arg === 'list' || arg === 'all') {
    try {
      const rows = await listFlows(ctx.cwd);
      return ctx.ui.notify(rows.join('\n') || 'No flows found in specs/.', 'info');
    } catch (error) {
      return ctx.ui.notify(`Cannot list flows: ${(error as Error).message}`, 'error');
    }
  }
  const flow = arg || (await ctx.ui.input('Which flow?', 'e.g. checkout'))?.trim();
  if (!flow) return;
  let spec;
  try {
    spec = await inspectFlow(ctx.cwd, flow);
    if (!spec) {
      await update(ctx.cwd, { flow, section: 'status', action: 'set', value: 'draft' }, async () => false);
      spec = { flow, status: 'draft' };
    }
  } catch (error) {
    return ctx.ui.notify(`Cannot open spec: ${(error as Error).message}`, 'error');
  }
  const target = `specs/${flow}.yaml`;
  const summary = overview(spec);
  const tui = ctx.mode === 'tui';
  if (spec.status !== 'filled') {
    if (tui) pi.appendEntry(overviewType, summary);
    else ctx.ui.notify(summary, 'info');
    if (spec.status === 'approved') return;
    const prompt = `/skill:spec-qa ${target}\nResume at ${resumeAt(spec)}.`;
    await pi.sendUserMessage(prompt, { expandPromptTemplates: true });
    return;
  }
  await ctx.newSession({
    setup: async session => { if (tui) session.appendCustomEntry(overviewType, summary); },
    withSession: async fresh => {
      if (!tui) fresh.ui.notify(summary, 'info');
      const prompt = `/skill:spec-roast ${target}`;
      const model = fresh.model && `${fresh.model.provider}/${fresh.model.id}`;
      if (!model || !await fresh.ui.confirm('Start independent review?',
        `Review ${target} with ${model}? Confirm only if this differs from the Q&A model. Choose No to switch with /model first.`)) {
        fresh.ui.notify(`Review not started. Choose a different model with /model, then submit ${prompt}`, 'warning');
        if (fresh.mode === 'tui') fresh.ui.setEditorText(prompt);
        return;
      }
      await fresh.sendUserMessage(prompt, { expandPromptTemplates: true });
    },
  });
}

async function plans(cwd: string): Promise<{ flow: string; status: string }[]> {
  const dir = join(cwd, 'plans');
  const stat = await lstat(dir).catch(error => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (!stat) return [];
  if (!stat.isDirectory()) throw new Error('plans must be a directory');
  const rows: { flow: string; status: string }[] = [];
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.yaml')) continue;
    try {
      const plan = YAML.parse(await readFile(join(dir, name), 'utf8'), { maxAliasCount: 0 });
      validateTaskPlanShape(plan);
      rows.push({ flow: name.slice(0, -5), status: plan.status });
    } catch { rows.push({ flow: name.slice(0, -5), status: 'invalid' }); }
  }
  return rows.sort((a, b) => a.flow.localeCompare(b.flow));
}

function taskPlanMarkdown(plan: Entry) {
  const task = (entry: Entry) => [`## ${entry.id} — ${entry.title}`, entry.description,
    `**Sources:** ${(entry.source_links ?? []).join(', ')}`, `**Status:** ${entry.status}`,
    ...(entry.dependencies?.length ? [`**Dependencies:** ${entry.dependencies.join(', ')}`] : []),
    '### Acceptance criteria', ...entry.acceptance_criteria.map((criterion: Entry) => `- ${criterion.id}: ${criterion.description}`),
    '### Verification', ...entry.verification.map((verification: Entry) => `- ${verification.id}: ${verification.test_file} — ${verification.test_name} (${verification.status})`)].join('\n\n');
  return [`# Task plan — ${plan.flow}`, `**Status:** ${plan.status}`, ...plan.tasks.map(task)].join('\n\n');
}

export async function runPlan(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
  if (!ctx.isIdle()) return ctx.ui.notify('Wait for the current turn before running /plan.', 'warning');
  const arg = args.trim();
  const remove = /^remove\s+(.+)$/.exec(arg);
  const review = /^review\s+(.+)$/.exec(arg);
  try {
    if (arg === 'list') {
      const rows = await plans(ctx.cwd);
      return ctx.ui.notify(rows.map(row => `${row.flow} — ${row.status}`).join('\n') || 'No plans found in plans/.', 'info');
    }
    if (remove) {
      const flow = remove[1];
      await loadTaskPlan(ctx.cwd, flow);
      if (await ctx.ui.confirm('Delete task plan?', `Delete plans/${flow}.yaml? The spec is unchanged.`)) {
        await deleteTaskPlan(ctx.cwd, flow);
        return ctx.ui.notify(`Deleted plans/${flow}.yaml.`, 'info');
      }
      return ctx.ui.notify('Deletion cancelled.', 'info');
    }
    if (review) {
      const plan = await loadTaskPlan(ctx.cwd, review[1]);
      return ctx.ui.notify(taskPlanMarkdown(plan), 'info');
    }
    let flow = arg;
    if (!flow) {
      const existing = await plans(ctx.cwd);
      const choices = existing.map(row => `plan:${row.flow} — ${row.status}`);
      const specs = await listFlows(ctx.cwd);
      const available = specs.filter(row => !row.endsWith(' — invalid or unreadable')).map(row => row.split(' — ')[0])
        .filter(name => !existing.some(row => row.flow === name));
      if (!choices.length && !available.length) return ctx.ui.notify('No specs discoverable.', 'warning');
      if (!ctx.hasUI) return ctx.ui.notify([...existing.map(row => `plan ${row.flow} — ${row.status}`), ...available.map(name => `start new plan: ${name}`)].join('\n'), 'info');
      const selected = await ctx.ui.select('Choose a task plan', [...choices, ...available.map(name => `new:${name}`)]);
      if (!selected) return;
      flow = selected.slice(selected.indexOf(':') + 1).split(' — ')[0];
    }
    const spec = await inspectFlow(ctx.cwd, flow);
    if (!spec) return ctx.ui.notify(`No such flow: ${flow}`, 'error');
    if (spec.status !== 'approved') return ctx.ui.notify(`Spec ${flow} must be approved before task planning.`, 'warning');
    const plan = await loadTaskPlan(ctx.cwd, flow);
    ctx.ui.notify(`Plan ${flow} — ${plan.status}`, 'info');
    await pi.sendUserMessage(`/skill:task-planning specs/${flow}.yaml`, { expandPromptTemplates: true });
  } catch (error) {
    ctx.ui.notify(`Cannot open plan: ${(error as Error).message}`, 'error');
  }
}
