import { Type } from '@earendil-works/pi-ai';
import { getMarkdownTheme, withFileMutationQueue, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Markdown, Text } from '@earendil-works/pi-tui';
import { join } from 'node:path';
import YAML from 'yaml';
import { blocksWrite, inspectFlow, sections, update } from './update.ts';
import { deleteTaskPlan, reviewTaskPlan, setTaskPlanStatus, updateTaskPlan } from './task-update.ts';
import { overviewType, runPlan, runSpec } from './command.ts';
import { issueMarkdown, specMarkdown } from './markdown.ts';

const mutation = {
  section: Type.String({ enum: sections }),
  action: Type.String({ enum: ['add', 'update', 'remove', 'set'] }),
  id: Type.Optional(Type.String()),
  component: Type.Optional(Type.String()),
  value: Type.Optional(Type.Unknown()),
};
const approve = 'Approve and update spec';
const deny = 'Deny';
const specify = 'Specify';
const previewType = 'spec-preview';
const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: undefined });

function saved(entry: any): string {
  if (Array.isArray(entry)) return entry.map(saved).join('\n');
  if (entry.status) return `Status: ${entry.status}`;
  if (entry.removed) return `Removed ${entry.removed}`;
  if (entry.failure_cases) return 'Saved: no failure cases';
  return `Saved ${entry.id ?? entry.term ?? entry}`;
}

export default function (pi: ExtensionAPI) {
  pi.registerEntryRenderer<string>(overviewType, entry => new Text(entry.data ?? '', 1, 0));
  pi.registerEntryRenderer<string>(previewType, entry => new Markdown(entry.data ?? '', 1, 0, getMarkdownTheme()));

  pi.registerCommand('plan', {
    description: '/plan [flow] to create or resume a task plan; /plan list; /plan remove <flow>; /plan review <flow>',
    handler: (args, ctx) => runPlan(pi, args, ctx),
  });

  pi.registerCommand('spec', {
    description: '/spec <flow> to start, resume or review; /spec list; /spec remove <flow> to delete',
    getArgumentCompletions: prefix => [
      { value: 'list', label: 'list', description: 'List flows and stages' },
      { value: 'remove ', label: 'remove <flow>', description: 'Delete a flow after confirmation' },
    ].filter(item => item.value.startsWith(prefix)),
    handler: (args, ctx) => runSpec(pi, args, ctx),
  });

  pi.on('session_start', (_event, ctx) => {
    if (ctx.hasUI) ctx.ui.setStatus('super-spec', '📄 super-spec');
  });

  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName !== 'write' && event.toolName !== 'edit') return;
    try {
      if (!await blocksWrite(event.input.path as string, ctx.cwd)) return;
      return { block: true, reason: 'Use spec_update for specs and glossary, and task_update for task plans. Managed documents are protected.' };
    } catch {
      return { block: true, reason: 'Cannot verify write destination.' };
    }
  });

  pi.registerTool({
    name: 'task_update', label: 'Update task plan', executionMode: 'sequential',
    description: 'Create or edit one derived implementation task at a time. Add assigns task, criterion, and verification IDs automatically; verification criteria are 1-based indexes into acceptance_criteria. Review validates the complete plan and asks the human to approve, reject, or request edits. Delete requires human confirmation.',
    parameters: Type.Object({
      flow: Type.String(), action: Type.String({ enum: ['add', 'update', 'remove', 'review', 'delete'] }),
      id: Type.Optional(Type.String()), task: Type.Optional(Type.Unknown()),
    }, { additionalProperties: false }),
    async execute(_id, input, signal, _onUpdate, ctx) {
      const spec = await inspectFlow(ctx.cwd, input.flow);
      if (!spec) throw new Error('Spec does not exist');
      if (spec.status !== 'approved') {
        if (!ctx.hasUI || !await ctx.ui.confirm('Plan against unapproved spec?', `${input.flow} is ${spec.status}. Continue anyway?`, { signal })) {
          return result('No task-plan change saved.');
        }
      }
      return withFileMutationQueue(join(ctx.cwd, 'plans', `${input.flow}.yaml`), async () => {
        if (input.action === 'delete') {
          if (!ctx.hasUI || !await ctx.ui.confirm('Delete task plan?', `Delete plans/${input.flow}.yaml? The spec is unchanged.`, { signal })) return result('Deletion cancelled.');
          await deleteTaskPlan(ctx.cwd, input.flow);
          return result(`Deleted plans/${input.flow}.yaml.`);
        }
        if (input.action === 'review') {
          const { plan } = await reviewTaskPlan(ctx.cwd, input.flow);
          const preview = '```yaml\n' + YAML.stringify(plan).trimEnd() + '\n```';
          if (!ctx.hasUI) return result(preview);
          const decision = await ctx.ui.select('Review task plan', ['Approve', 'Reject', 'Edit'], { signal, blockedKind: 'permission' });
          if (decision === 'Approve') {
            await setTaskPlanStatus(ctx.cwd, input.flow, 'complete');
            return result(`${preview}\n\nApproved: plan status is complete.`);
          }
          await setTaskPlanStatus(ctx.cwd, input.flow, 'incomplete');
          if (decision === 'Edit') {
            const edits = await ctx.ui.input('What should change?', undefined, { signal });
            return result(`${preview}\n\nPlan remains incomplete. User edits: ${edits?.trim() || 'none provided'}`);
          }
          return result(`${preview}\n\nPlan remains incomplete.`);
        }
        const changed = await updateTaskPlan(ctx.cwd, input.flow, input.action as 'add' | 'update' | 'remove', input.task as Record<string, any>, input.id);
        return result(`${input.action === 'remove' ? 'Removed' : 'Saved'} ${typeof changed.changed === 'string' ? changed.changed : changed.changed.id}. Plan status: incomplete.`);
      });
    },
  });

  pi.registerTool({
    name: 'spec_update', label: 'Update spec', executionMode: 'sequential',
    description: 'Change an entry in a project flow. Set status draft to create, filled to finish QA, approved after review. Add without IDs; update with id and changed fields; remove by id. Use component_requirements with parent component ID. Use terms with a glossary name, glossary with the full term object. During roast, provide review and optionally related edits for one decision. Returns saved IDs or status, or user feedback without saving.',
    parameters: Type.Object({
      flow: Type.String(), ...mutation,
      review: Type.Optional(Type.String({ description: 'Roast only: affected ID or section, what is wrong, and the proposed fix.' })),
      related: Type.Optional(Type.Array(Type.Object(mutation, { additionalProperties: false }), { description: 'Roast only: additional edits to the same flow needed to resolve this issue.' })),
    }, { additionalProperties: false }),
    renderCall(input, theme) {
      return new Text(theme.fg('toolTitle', 'spec_update ') + `${input.action} ${input.id ?? input.section}`, 0, 0);
    },
    async execute(_id, input, signal, _onUpdate, ctx) {
      const show = (markdown: string) => {
        if (ctx.mode === 'tui') pi.appendEntry(previewType, markdown);
        else if (ctx.hasUI) ctx.ui.notify(markdown, 'info');
      };
      let feedback: string | undefined;
      try {
        return await withFileMutationQueue(join(ctx.cwd, 'specs', '.ids.json'), async () => {
          const changed = await update(ctx.cwd, input, async (title, detail, { kind, spec }) => {
            if (!ctx.hasUI) return false;
            if (kind === 'approval') {
              const markdown = specMarkdown({ ...spec, status: 'filled' });
              if (ctx.mode === 'tui') show(markdown);
              return ctx.ui.confirm(title, ctx.mode === 'tui' ? `${detail} Review the spec above.` : `${markdown}\n\n${detail}`, { signal });
            }
            if (kind === 'draft') return ctx.ui.confirm(title, detail, { signal });
            if (!input.review) throw new Error('Provide a review issue before asking for a roast decision.');
            show(issueMarkdown(input.review, [input, ...(input.related ?? [])]));
            const decision = await ctx.ui.select('Review this proposed spec change', [deny, approve, specify], { signal, blockedKind: 'permission' });
            if (decision === approve) return true;
            if (decision === specify) {
              const answer = await ctx.ui.input('What should change?', undefined, { signal });
              feedback = answer?.trim() ? `User specified: ${answer.trim()}` : 'Specification cancelled.';
            } else feedback = decision === deny ? 'User denied this proposal.' : 'Review cancelled.';
            return false;
          }, signal);
          if (changed.status === 'filled') {
            try {
              const spec = await inspectFlow(ctx.cwd, input.flow);
              if (spec) show(specMarkdown(spec));
            } catch (error) {
              ctx.ui.notify(`Saved, but the spec preview could not load: ${(error as Error).message}`, 'warning');
            }
            ctx.ui.notify(`Filled. Run /spec ${input.flow} again for review with a different model.`, 'info');
          }
          return result(input.section === 'terms' && input.action === 'remove' ? `Unlinked ${changed}` : saved(changed));
        });
      } catch (error) {
        if (feedback && (error as Error).message === 'Not confirmed; nothing saved') return result(`${feedback} Nothing saved.`);
        throw error;
      }
    },
  });
}
