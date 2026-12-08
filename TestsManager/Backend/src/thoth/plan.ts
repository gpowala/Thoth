import { v4 as uuidv4 } from 'uuid';
import { fragmentMarker, normalizeKeyword, parseMarker, planHeader } from './markers';
import { PlanFragment, fragmentAt, refreshFragments } from './fragments';

// `.plan` files: test plans stored under thot/plans/.
//
//   # thoth:plan id=0d6c... [source=ai model=gpt-5 generated=2026-12-06T10:00:00Z]
//   Feature: Checkout
//     Returning customers can pay with a saved card.
//
//     Narrative:
//       """
//       A returning customer signs in, adds product 42 to the cart and
//       pays with the saved Visa card.
//       """
//
//     Scenario: Pay with saved card              # id=s1
//       Given I am signed in as admin            # id=p1 from=f1
//       When I add product 42 to the cart        # id=p2 from=f2
//       Then the order confirmation is shown     # id=p3
//
//   # thoth:fragment id=f1 quote="A returning customer signs in" suffix=", adds product 42 to the cart and"
//
// - The narrative is the human-written text (a Gherkin doc string in the feature
//   description, so Gherkin tools read it as description text).
// - Fragments are spans of the narrative (see fragments.ts); `from=fN` links a step
//   to the fragment it was written/generated from.
// - Every scenario and step carries a stable id in a trailing `# id=..` comment;
//   recorded tests bind sections to step ids (`plan-step=p2`) or fragment ids
//   (`plan-fragment=f2`), so text can be reworded or reordered without breaking them.
//
// Limitations: other `#` comment lines, and doc strings / data tables attached to
// steps, are not preserved when a plan is saved from the editor.

export type { PlanFragment } from './fragments';

export interface PlanStep {
    id: string;
    keyword: string;
    text: string;
    /** Id of the narrative fragment the step came from. */
    from?: string;
}

export interface PlanScenario {
    id: string;
    /** Scenario | Background | Scenario Outline | Example | Rule */
    kind: string;
    name: string;
    steps: PlanStep[];
}

export interface Plan {
    id: string;
    feature: string;
    description: string;
    /** Human-written plan text ('' when none). */
    narrative: string;
    fragments: PlanFragment[];
    /** Provenance of the Gherkin: 'ai' when generated (with model and time). */
    source?: string;
    model?: string;
    generated?: string;
    scenarios: PlanScenario[];
}

const FEATURE_RE = /^Feature:\s*(.*)$/i;
const SCENARIO_RE = /^(Scenario Outline|Scenario|Background|Example|Rule):\s*(.*)$/i;
const STEP_RE = /^(Given|When|Then|And|But|\*)(?=\s|$)\s*(.*)$/i;
const NARRATIVE_RE = /^Narrative:\s*$/i;
const DOC_DELIMITERS = ['"""', '```'];
/** Trailing `# id=p1 [from=f1]` on scenario and step lines. */
const ID_SUFFIX_RE = /\s*#\s*id=([A-Za-z0-9_-]+)((?:\s+[a-z][a-z-]*=[A-Za-z0-9_-]+)*)\s*$/;
const ID_RE = /^[A-Za-z0-9_-]+$/;

const SCENARIO_KINDS = ['Scenario Outline', 'Scenario', 'Background', 'Example', 'Rule'];

const canonicalKind = (kind: string) => SCENARIO_KINDS.find(k => k.toLowerCase() === kind.toLowerCase()) ?? 'Scenario';

export function parsePlan(content: string): Plan {
    const plan: Plan = { id: '', feature: '', description: '', narrative: '', fragments: [], scenarios: [] };
    const description: string[] = [];
    let scenario: PlanScenario | null = null;
    let expectNarrative = false;
    /** Open doc string: its delimiter, indentation and whether it is the narrative. */
    let doc: { delimiter: string; indent: number; narrative: boolean; lines: string[] } | null = null;

    for (const raw of (content ?? '').replace(/\r\n/g, '\n').split('\n')) {
        if (doc) {
            if (raw.trim() === doc.delimiter) {
                if (doc.narrative) plan.narrative = doc.lines.join('\n');
                doc = null;
            } else if (doc.narrative) {
                // Gherkin: strip up to the opening delimiter's indentation.
                const lead = /^\s*/.exec(raw)![0].length;
                doc.lines.push(unescapeDoc(raw.slice(Math.min(lead, doc.indent)), doc.delimiter));
            }
            continue;
        }

        const marker = parseMarker(raw);
        if (marker) {
            if (marker.kind === 'plan') {
                if (marker.attrs['id']) plan.id = marker.attrs['id'];
                (['source', 'model', 'generated'] as const).forEach(k => { if (marker.attrs[k]) plan[k] = marker.attrs[k]; });
            } else if (marker.kind === 'fragment' && marker.attrs['id']) {
                plan.fragments.push({
                    id: marker.attrs['id'],
                    quote: marker.attrs['quote'] ?? '',
                    prefix: marker.attrs['prefix'] ?? '',
                    suffix: marker.attrs['suffix'] ?? ''
                });
            }
            continue;
        }

        const delimiter = DOC_DELIMITERS.find(d => raw.trim() === d);
        if (delimiter) {
            // The narrative is a doc string in the feature description (labelled "Narrative:").
            const narrative = !scenario && !plan.narrative && (expectNarrative || plan.scenarios.length === 0);
            doc = { delimiter, indent: /^\s*/.exec(raw)![0].length, narrative, lines: [] };
            expectNarrative = false;
            continue;
        }

        let line = raw;
        let id: string | undefined;
        let extra: Record<string, string> = {};
        const idMatch = ID_SUFFIX_RE.exec(line);
        if (idMatch) {
            id = idMatch[1];
            extra = Object.fromEntries(idMatch[2].trim().split(/\s+/).filter(Boolean).map(kv => kv.split('=') as [string, string]));
            line = line.slice(0, idMatch.index);
        }
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;

        let m: RegExpExecArray | null;
        if ((m = FEATURE_RE.exec(trimmed))) {
            plan.feature = m[1].trim();
        } else if ((m = SCENARIO_RE.exec(trimmed))) {
            scenario = { id: id ?? '', kind: canonicalKind(m[1]), name: m[2].trim(), steps: [] };
            plan.scenarios.push(scenario);
        } else if ((m = STEP_RE.exec(trimmed))) {
            if (!scenario) {
                scenario = { id: '', kind: 'Scenario', name: '', steps: [] };
                plan.scenarios.push(scenario);
            }
            const step: PlanStep = { id: id ?? '', keyword: stepKeyword(m[1]), text: m[2].trim() };
            if (extra['from']) step.from = extra['from'];
            scenario.steps.push(step);
        } else if (!scenario && NARRATIVE_RE.test(trimmed)) {
            expectNarrative = true;
        } else if (!scenario) {
            description.push(trimmed);
        }
        // Free text inside scenarios (tables, comments) is not modelled.
    }
    if (doc?.narrative) plan.narrative = doc.lines.join('\n'); // unterminated doc string

    plan.description = description.join('\n');
    return ensurePlanIds(plan);
}

function stepKeyword(value: string): string {
    return value === '*' ? 'And' : normalizeKeyword(value, 'And');
}

const escapeDoc = (line: string) => line.replace(/"""/g, '\\"\\"\\"');
const unescapeDoc = (line: string, delimiter: string) =>
    delimiter === '"""' ? line.replace(/\\"\\"\\"/g, '"""') : line.replace(/\\`\\`\\`/g, '```');

/** Fills missing/duplicate ids (`s<n>` scenarios, `p<n>` steps, `f<n>` fragments) and the plan id. */
export function ensurePlanIds(plan: Plan): Plan {
    if (!plan.id) plan.id = uuidv4();
    const fix = <T extends { id: string }>(items: T[], prefix: string) => {
        const seen = new Set<string>();
        let next = 1 + Math.max(0, ...items.map(i => (new RegExp(`^${prefix}(\\d+)$`).exec(i.id) ?? [])[1]).map(Number).filter(n => !isNaN(n)));
        for (const item of items) {
            const valid = ID_RE.test(item.id ?? '');
            if (!valid || seen.has(item.id)) item.id = `${prefix}${next++}`;
            seen.add(item.id);
        }
    };
    fix(plan.scenarios, 's');
    fix(plan.scenarios.flatMap(s => s.steps), 'p');
    fix(plan.fragments ?? (plan.fragments = []), 'f');
    return plan;
}

export function serializePlan(input: Plan): string {
    const plan = ensurePlanIds(clonePlan(input));
    const lines: string[] = [
        planHeader(plan.id, { source: plan.source, model: plan.model, generated: plan.generated }),
        `Feature: ${oneLine(plan.feature) || 'Untitled plan'}`
    ];
    const description = (plan.description ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    description.forEach(l => lines.push(`  ${l}`));

    const narrative = normalizeNarrative(plan.narrative);
    if (narrative) {
        lines.push('', '  Narrative:', '    """');
        narrative.split('\n').forEach(l => lines.push(l ? `    ${escapeDoc(l)}` : ''));
        lines.push('    """');
    }

    const fragmentIds = new Set(plan.fragments.map(f => f.id));
    for (const scenario of plan.scenarios) {
        const head = `  ${canonicalKind(scenario.kind)}: ${oneLine(scenario.name)}`.trimEnd();
        const stepLines = scenario.steps.map(s => `    ${stepKeyword(s.keyword)} ${oneLine(s.text)}`.trimEnd());
        const width = Math.max(head.length, ...stepLines.map(l => l.length)) + 2;
        lines.push('');
        lines.push(`${head.padEnd(width)}# id=${scenario.id}`);
        scenario.steps.forEach((step, i) => {
            const from = step.from && fragmentIds.has(step.from) ? ` from=${step.from}` : '';
            lines.push(`${stepLines[i].padEnd(width)}# id=${step.id}${from}`);
        });
    }

    if (plan.fragments.length) {
        lines.push('');
        plan.fragments.forEach(f => lines.push(fragmentMarker(f)));
    }
    return lines.join('\n') + '\n';
}

/** LF line breaks, no trailing spaces, no leading/trailing blank lines. */
export function normalizeNarrative(value: unknown): string {
    return String(value ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map(l => l.replace(/\s+$/, ''))
        .join('\n')
        .replace(/^\n+|\n+$/g, '');
}

/** A new plan; 	extOnly plans start with just the narrative (no placeholder Gherkin). */
export function createPlan(feature: string, description = '', narrative = '', textOnly = false): Plan {
    return ensurePlanIds({
        id: uuidv4(),
        feature: feature.trim(),
        description: description.trim(),
        narrative: normalizeNarrative(narrative),
        fragments: [],
        scenarios: textOnly ? [] : [{
            id: '',
            kind: 'Scenario',
            name: feature.trim(),
            steps: [
                { id: '', keyword: 'Given', text: 'the starting state' },
                { id: '', keyword: 'When', text: 'the user performs the action' },
                { id: '', keyword: 'Then', text: 'the expected outcome is visible' }
            ]
        }]
    });
}

export const planSteps = (plan: Plan): PlanStep[] => plan.scenarios.flatMap(s => s.steps);

const optionalId = (value: unknown): string | undefined => {
    const text = String(value ?? '').trim();
    return ID_RE.test(text) ? text : undefined;
};
const optionalText = (value: unknown, max = 200): string | undefined => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    return text || undefined;
};

/** Defensive copy that also coerces untrusted (API) input into the Plan shape. */
export function clonePlan(input: any): Plan {
    const narrative = normalizeNarrative(input?.narrative);
    return {
        id: String(input?.id ?? ''),
        feature: String(input?.feature ?? ''),
        description: String(input?.description ?? ''),
        narrative,
        fragments: (Array.isArray(input?.fragments) ? input.fragments : []).flatMap((f: any): PlanFragment[] => {
            const id = optionalId(f?.id) ?? '';
            // A fragment given only by position (a new selection) gets its quote from the narrative.
            if (!f?.quote && Number.isInteger(f?.start) && Number.isInteger(f?.end)) {
                const made = fragmentAt(narrative, f.start, f.end, id);
                return made ? [made] : [];
            }
            const quote = String(f?.quote ?? '');
            return quote.trim() ? [{ id, quote, prefix: String(f?.prefix ?? ''), suffix: String(f?.suffix ?? '') }] : [];
        }),
        source: optionalText(input?.source, 40),
        model: optionalText(input?.model, 80),
        generated: optionalText(input?.generated, 40),
        scenarios: (Array.isArray(input?.scenarios) ? input.scenarios : []).map((s: any) => ({
            id: String(s?.id ?? ''),
            kind: canonicalKind(String(s?.kind ?? 'Scenario')),
            name: String(s?.name ?? ''),
            steps: (Array.isArray(s?.steps) ? s.steps : []).map((p: any) => {
                const step: PlanStep = {
                    id: String(p?.id ?? ''),
                    keyword: stepKeyword(String(p?.keyword ?? 'And')),
                    text: String(p?.text ?? '')
                };
                const from = optionalId(p?.from);
                if (from) step.from = from;
                return step;
            })
        }))
    };
}

/** Plan ready to be written: ids filled and fragments re-anchored against its narrative. */
export function preparePlanForSave(input: unknown): Plan {
    const plan = ensurePlanIds(clonePlan(input));
    plan.fragments = refreshFragments(plan.narrative, plan.fragments);
    return plan;
}

// A trailing "# id=x" in user text would be read back as the id; neutralize it.
const oneLine = (text: string) => (text ?? '').replace(/\s+/g, ' ').trim().replace(/#\s*id=/g, '# id\u2011');