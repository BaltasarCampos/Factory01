// Specify output check (FR-016a, AC-010): `spec.md` states the problem, the non-goals and the
// affected areas, and defines at least one acceptance criterion, each with an `AC-###` ID and
// testable as Given/When/Then. A section is a heading (`## Problem`) or, in a tier 1 one-line
// spec, a labelled line (`**Problem**: …`). Template placeholders and comments are not content.
//
// Criterion lines (FR-042, AC-097) are read by one parser, `criterionLines`, which the Specify
// check uses and `ac-map` and `red-green` will use: every list item under Acceptance Scenarios or
// Edge Cases, whatever its wording, and, anywhere else, a line with two or more of a capitalised
// Given, When or Then, or one of them in bold, plus any line that starts with an ID. Each must
// start with exactly one `**AC-###**`. Lowercase "when … then" prose is not a criterion line.
//
// A question under `## Clarifications` that is not settled keeps the spec incomplete; when the
// questions waiting for the Owner are all that is missing, the stop is a waiting one (T180, T182,
// questions.ts).
import type { SessionOutput } from '../../hooks/session-commits.js';
import type { CheckResult } from '../../hooks/stop.js';
import { committed, featureDir, featureFiles } from './feature.js';
import {
  parseAnswers,
  questionProblems,
  questionsIn,
  standing,
  type Question,
  type QuestionFile,
} from './questions.js';

export const SPEC_SECTIONS = ['Problem', 'Non-goals', 'Affected areas'] as const;

export interface SpecResult extends CheckResult {
  missing: string[];
  /** Acceptance criterion IDs defined in the spec, in order. */
  acs: string[];
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A line that says something: not blank and not a `[placeholder]`. */
export const meaningful = (line: string) => {
  const text = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim();
  return text !== '' && !/^\[[^\]]*\]$/.test(text);
};

export interface Section {
  /** 0-based index of the first content line; a labelled section's is its own line. */
  first: number;
  /** The index of its heading line; a labelled section has none. */
  heading?: number;
  lines: string[];
}

/** The section's content lines, or undefined when the spec has no such section. */
export const section = (lines: readonly string[], name: string) => sectionAt(lines, name)?.lines;

/** As `section`, with where the lines are. */
export function sectionAt(lines: readonly string[], name: string): Section | undefined {
  const heading = new RegExp(`^(#{2,})\\s+${escape(name)}\\b`, 'i');
  const labelled = new RegExp(`^\\*\\*${escape(name)}:?\\*\\*:?(.*)$`, 'i');
  for (const [i, line] of lines.entries()) {
    const label = labelled.exec(line);
    if (label) return { first: i, lines: [label[1] ?? ''] };
    const level = heading.exec(line)?.[1]?.length;
    if (level === undefined) continue;
    const rest = lines.slice(i + 1);
    const end = rest.findIndex((l) => {
      const next = /^(#+)\s/.exec(l)?.[1]?.length;
      return next !== undefined && next <= level;
    });
    return { first: i + 1, heading: i, lines: end === -1 ? rest : rest.slice(0, end) };
  }
  return undefined;
}

/**
 * The sections spec.md has: what its readers look for there (SPEC_SECTIONS, Clarifications, the
 * criteria's two regions) and Risks. Assumptions and Conflicts are plan.md's and Integrate's, not
 * spec.md's. A label naming one, with its colon, ends a bare label's lines; any other bold line,
 * a bold word with no colon included, is one of them.
 */
const READ_SECTIONS = [
  ...SPEC_SECTIONS,
  'Risks',
  'Clarifications',
  'Acceptance Scenarios',
  'Edge Cases',
];

/**
 * Every section of that name, read so that nothing in it goes unread (T061 (152), CommonMark's
 * fences). A heading of any level, or a label, is looked for on every line, fenced or not, so a
 * fence misread can only make a section longer: fence state only keeps a section from ending at a
 * heading inside it. A labelled line is read whatever ends it, a CR or U+2028 included; a bare
 * label takes the lines under it up to a heading, a rule or a label naming a section the factory
 * reads. Only the Risks reader uses it: `sectionAt` keeps its reading for its other readers (T061
 * (157)).
 */
export function sectionsAt(lines: readonly string[], name: string): Section[] {
  const heading = new RegExp(`^(#+)\\s+${escape(name)}\\b`, 'i');
  const label = (n: string) => `^\\*\\*(?:${n}):?\\*\\*:?`;
  const labelled = new RegExp(`${label(escape(name))}(.*)$`, 'is');
  const other = new RegExp(
    `^\\*\\*(?:${READ_SECTIONS.map(escape).join('|')})(?:\\*\\*:|:\\*\\*)`,
    'i',
  );
  // A backtick fence's info string holds no backtick; it closes on a line of its own character,
  // as long, and nothing else after it.
  let fence: string | undefined;
  const fenced = lines.map((written) => {
    const line = written.replace(/\r$/, '');
    const open = fence;
    if (open === undefined) {
      fence = /^ {0,3}(`{3,})[^`]*$/.exec(line)?.[1] ?? /^ {0,3}(~{3,})/.exec(line)?.[1];
      return fence !== undefined;
    }
    const mark = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
    if (mark !== undefined && mark[0] === open[0] && mark.length >= open.length) fence = undefined;
    return true;
  });
  const until = (from: number, ends: (line: string) => boolean) => {
    const end = lines.findIndex((l, j) => j >= from && !fenced[j] && ends(l));
    return lines.slice(from, end === -1 ? undefined : end);
  };
  const found: Section[] = [];
  let read = 0;
  for (const [i, line] of lines.entries()) {
    // A line inside a section already found is that section's text.
    if (i < read) continue;
    const named = labelled.exec(line);
    if (named) {
      const rest = named[1] ?? '';
      const under = /\S/.test(rest)
        ? []
        : until(i + 1, (l) => /^(#+\s|---|\*\*\*\s*$|___)/.test(l) || other.test(l));
      found.push({ first: i, lines: [rest, ...under] });
      read = i + 1 + under.length;
      continue;
    }
    const level = heading.exec(line)?.[1]?.length;
    if (level === undefined) continue;
    const body = until(i + 1, (l) => (/^(#+)\s/.exec(l)?.[1]?.length ?? Infinity) <= level);
    found.push({ first: i + 1, heading: i, lines: body });
    read = i + 1 + body.length;
  }
  return found;
}

export interface CriterionLine {
  /** 1-based line number in `spec.md`. */
  line: number;
  /** The leading `**AC-###**`, when the line has exactly one. */
  id?: string;
  problem?: string;
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const REGION = /^(?:#+\s+|\*\*)(?:Acceptance Scenarios|Edge Cases)\b/i;
const REGION_END = /^(?:#+\s|\*\*[^*]+\*\*:|---|\*\*\*\s*$|___)/;
const LEADING_ID = /^\*\*(AC-\d+)\*\*(?![\w*-])/;
const BOLD_ID = /\*\*AC-\d+\*\*/g;
const KEYWORDS = ['Given', 'When', 'Then'].map((k) => new RegExp(`\\b${k}\\b`));
const BOLD_KEYWORD = /\*\*(?:Given|When|Then)\b/i;

/** Comments blanked, keeping line numbers. */
export const uncommented = (text: string) =>
  text.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, '')).split('\n');

/** Every criterion line of a spec, with its ID or what is wrong with it. */
export function criterionLines(text: string): CriterionLine[] {
  let region = false;
  return uncommented(text).flatMap((raw, i): CriterionLine[] => {
    const line = raw.trim();
    if (REGION.test(line)) {
      region = true;
      return [];
    }
    if (REGION_END.test(line)) region = false;
    const item = LIST_ITEM.exec(raw);
    const body = item ? raw.slice(item[0].length).trim() : line;
    const keywords = KEYWORDS.filter((k) => k.test(body)).length;
    const lead = LEADING_ID.exec(body)?.[1];
    const ids = body.match(BOLD_ID)?.length ?? 0;
    const criterion = (region && item) || keywords >= 2 || BOLD_KEYWORD.test(body);
    if (!criterion && lead === undefined && !/^\*\*AC-/.test(body)) return [];
    const at = { line: i + 1 };
    if (lead === undefined)
      return [{ ...at, problem: 'criterion line without a leading **AC-###** ID' }];
    if (ids > 1)
      return [{ ...at, problem: `criterion line with ${String(ids)} **AC-###** IDs; exactly one` }];
    return [{ ...at, id: lead }];
  });
}

const indent = (line: string) => /^[ \t]*/.exec(line)?.[0].length ?? 0;

/**
 * Each line `criterionLines` counts under an ID, with its continuation lines, as written: every
 * line indented deeper, and an unindented one that carries on its paragraph. Another criterion's
 * ID ends it, as does a heading, a list item or a paragraph no deeper than it.
 */
export function criteria(text: string): { id: string; lines: string[] }[] {
  const written = text.split('\n');
  const read = uncommented(text);
  const found = criterionLines(text);
  const ids = new Set(found.flatMap((c) => (c.id === undefined ? [] : [c.line - 1])));
  return found.flatMap(({ line, id }) => {
    if (id === undefined) return [];
    const start = line - 1;
    let end = start;
    let blank = false;
    for (let i = start + 1; i < read.length && !ids.has(i); i++) {
      const next = read[i] ?? '';
      if (next.trim() === '') {
        blank = true;
        continue;
      }
      const deeper = indent(next) > indent(read[start] ?? '');
      if (!deeper && (blank || /^\s*#+\s/.test(next) || LIST_ITEM.test(next))) break;
      end = i;
      blank = false;
    }
    return [{ id, lines: written.slice(start, end + 1) }];
  });
}

/**
 * The file's questions as problems: those the follow-up rule refuses and lines with two `→ A:`,
 * those with the Owner's answer for the command to apply, then those waiting for the Owner.
 * Waiting is set when the waiting questions are all that is missing.
 */
export function withQuestions(
  text: string,
  file: QuestionFile,
  missing: readonly string[],
  answers: ReadonlyMap<number, string>,
): { missing: string[]; waiting?: true } {
  const questions = questionsIn(text, file);
  const { refused, missing: late } = questionProblems(questions, file);
  const asked = questions.filter((q) => !refused.includes(q.n));
  const at = (q: Question) => standing(q, answers);
  const apply = asked
    .filter((q) => at(q) === 'apply')
    .map((q) => `${file}: Q${String(q.n)} has the Owner's answer to apply`);
  const waits = asked
    .filter((q) => !['settled', 'apply'].includes(at(q)))
    .map((q) => `${file}: Q${String(q.n)} waits for the Owner's answer`);
  const all = [...missing, ...late, ...apply, ...waits];
  return all.length === waits.length && waits.length > 0
    ? { missing: all, waiting: true }
    : { missing: all };
}

/** `answers`: the Owner's `answers.md`; without it no applied answer is the Owner's. */
export function checkSpec(
  text: string,
  answers: ReadonlyMap<number, string> = new Map(),
): SpecResult {
  const lines = uncommented(text);
  const missing: string[] = [];
  for (const name of SPEC_SECTIONS) {
    const content = section(lines, name);
    if (content === undefined) missing.push(`spec.md: no ${name} section`);
    else if (!content.some(meaningful)) missing.push(`spec.md: the ${name} section is empty`);
  }

  const defined = new Map<string, number>();
  for (const { line, id, problem } of criterionLines(text)) {
    if (id === undefined) {
      missing.push(`spec.md:${String(line)}: ${problem ?? ''}`);
      continue;
    }
    defined.set(id, (defined.get(id) ?? 0) + 1);
    if (!/\bGiven\b[\s\S]*\bWhen\b[\s\S]*\bThen\b/.test(lines[line - 1] ?? ''))
      missing.push(`spec.md: ${id} has no Given/When/Then`);
  }
  if (defined.size === 0) missing.push('spec.md: no acceptance criteria (**AC-###** lines)');
  for (const [id, count] of defined)
    if (count > 1)
      missing.push(`spec.md: ${id} is defined ${count === 2 ? 'twice' : `${String(count)} times`}`);
  const asked = withQuestions(text, 'spec.md', missing, answers);
  return { ...asked, complete: asked.missing.length === 0, acs: [...defined.keys()] };
}

/** The stop hook's check for Specify: the committed `spec.md` of the feature folder. */
export function specStopCheck(at: SessionOutput): CheckResult {
  const files = featureFiles(at, ['spec.md']);
  const spec = files.text['spec.md'];
  if (spec === undefined) return { complete: false, missing: files.missing };
  const result = checkSpec(spec, committedAnswers(at));
  // Waiting for the Owner's answers is a complete stop: the dispatcher holds the station.
  return result.waiting ? { complete: true } : result;
}

/** The Owner's answers as committed in the feature folder at the session's head. */
export const committedAnswers = (at: SessionOutput) =>
  parseAnswers(committed(at, `${featureDir(at)}/answers.md`));
