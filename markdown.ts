type Entry = Record<string, any>;

const sections = {
  happy_path: 'Happy path', requirements: 'Business requirements', failure_cases: 'Failure cases',
  components: 'Components', interfaces: 'Interfaces', terms: 'Glossary terms', open_questions: 'Open questions',
};

// Spec strings are content, not Markdown links, HTML, or terminal commands.
const text = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, '\\$&');
const label = (key: string) => key[0].toUpperCase() + key.slice(1).replaceAll('_', ' ');

function fields(entry: Entry, indent = ''): string[] {
  return Object.entries(entry).flatMap(([key, value]) => {
    const title = `${indent}- **${label(key)}:**`;
    if (!Array.isArray(value)) return [`${title} ${text(String(value))}`];
    if (!value.length) return [`${title} None`];
    if (value.every(item => typeof item === 'string')) return [title, ...value.map(item => `${indent}  - ${text(item)}`)];
    return [title, ...value.flatMap(item => {
      const [first, ...rest] = fields(item, `${indent}    `);
      return [`${indent}  - ${first.trim().slice(2)}`, ...rest];
    })];
  });
}

export function specMarkdown(spec: Entry): string {
  return [`# ${text(spec.flow)}`, `**Status:** ${text(spec.status)}`, ...Object.entries(sections).flatMap(([key, title]) => {
    const entries = spec[key] ?? [];
    return [`## ${title}`, ...(entries.length ? entries.map((entry: Entry | string) => {
      if (typeof entry === 'string') return `- ${text(entry)}`;
      const { id, step, text: rule, case: failure, name, signature, question, ...rest } = entry;
      const headline = step ?? rule ?? failure ?? name ?? signature ?? question;
      return [`### ${id} — ${text(headline)}`, ...fields(rest)].join('\n');
    }) : ['None'])];
  })].join('\n\n');
}

export function issueMarkdown(issue: string, edits: Entry[]): string {
  return [`## Review issue`, text(issue), ...edits.map(({ section, action, id, component, value }) => {
    const title = `### ${label(action)} ${label(section)}${id ? ` — ${text(id)}` : ''}${component ? ` (${text(component)})` : ''}`;
    if (value && typeof value === 'object' && !Array.isArray(value)) return [title, ...fields(value)].join('\n');
    return value === undefined ? title : `${title}\n${text(String(value))}`;
  })].join('\n\n');
}
