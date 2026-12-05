import { v4 as uuidv4 } from 'uuid';
import { normalizeKeyword, parseMarker, planHeader } from './markers';

// `.plan` files: Gherkin-like test plans stored under thot/plans/.
//
//   # thoth:plan id=0d6c...
//   Feature: Checkout
//     Returning customers can pay with a saved card.
//
//     Scenario: Pay with saved card              # id=s1
//       Given I am signed in as admin            # id=p1
//       When I add product 42 to the cart        # id=p2
//       Then the order confirmation is shown     # id=p3
//
// Every scenario and step carries a stable id in a trailing `# id=..` comment;
// recorded tests bind sections to step ids (`# thoth:section ... plan-step=p2`),
// so steps can be reworded or reordered without breaking those bindings.
//
// Limitations: other `#` comment lines, doc strings and data tables are not
// preserved when a plan is saved from the editor.

export interface PlanStep {
    id: string;
    keyword: string;
    text: string;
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
    scenarios: PlanScenario[];
}

const FEATURE_RE = /^Feature:\s*(.*)$/i;
const SCENARIO_RE = /^(Scenario Outline|Scenario|Background|Example|Rule):\s*(.*)$/i;
const STEP_RE = /^(Given|When|Then|And|But|\*)(?=\s|$)\s*(.*)$/i;
const ID_SUFFIX_RE = /\s*#\s*id=([A-Za-z0-9_-]+)\s*$/;

const SCENARIO_KINDS = ['Scenario Outline', 'Scenario', 'Background', 'Example', 'Rule'];

const canonicalKind = (kind: string) => SCENARIO_KINDS.find(k => k.toLowerCase() === kind.toLowerCase()) ?? 'Scenario';

export function parsePlan(content: string): Plan {
    const plan: Plan = { id: '', feature: '', description: '', scenarios: [] };
    const description: string[] = [];
    let scenario: PlanScenario | null = null;

    for (const raw of (content ?? '').replace(/\r\n/g, '\n').split('\n')) {
        const marker = parseMarker(raw);
        if (marker) {
            if (marker.kind === 'plan' && marker.attrs['id']) plan.id = marker.attrs['id'];
            continue;
        }

        let line = raw;
        let id: string | undefined;
        const idMatch = ID_SUFFIX_RE.exec(line);
        if (idMatch) {
            id = idMatch[1];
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
            scenario.steps.push({ id: id ?? '', keyword: stepKeyword(m[1]), text: m[2].trim() });
        } else if (!scenario) {
            description.push(trimmed);
        }
        // Free text inside scenarios (doc strings, tables) is not modelled.
    }

    plan.description = description.join('\n');
    return ensurePlanIds(plan);
}

function stepKeyword(value: string): string {
    return value === '*' ? 'And' : normalizeKeyword(value, 'And');
}

/** Fills missing/duplicate ids (`s<n>` for scenarios, `p<n>` for steps) and the plan id. */
export function ensurePlanIds(plan: Plan): Plan {
    if (!plan.id) plan.id = uuidv4();
    const fix = <T extends { id: string }>(items: T[], prefix: string) => {
        const seen = new Set<string>();
        let next = 1 + Math.max(0, ...items.map(i => (new RegExp(`^${prefix}(\\d+)$`).exec(i.id) ?? [])[1]).map(Number).filter(n => !isNaN(n)));
        for (const item of items) {
            const valid = /^[A-Za-z0-9_-]+$/.test(item.id ?? '');
            if (!valid || seen.has(item.id)) item.id = `${prefix}${next++}`;
            seen.add(item.id);
        }
    };
    fix(plan.scenarios, 's');
    fix(plan.scenarios.flatMap(s => s.steps), 'p');
    return plan;
}

export function serializePlan(input: Plan): string {
    const plan = ensurePlanIds(clonePlan(input));
    const lines: string[] = [planHeader(plan.id), `Feature: ${oneLine(plan.feature) || 'Untitled plan'}`];
    const description = (plan.description ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    description.forEach(l => lines.push(`  ${l}`));

    for (const scenario of plan.scenarios) {
        const head = `  ${canonicalKind(scenario.kind)}: ${oneLine(scenario.name)}`.trimEnd();
        const stepLines = scenario.steps.map(s => `    ${stepKeyword(s.keyword)} ${oneLine(s.text)}`.trimEnd());
        const width = Math.max(head.length, ...stepLines.map(l => l.length)) + 2;
        lines.push('');
        lines.push(`${head.padEnd(width)}# id=${scenario.id}`);
        scenario.steps.forEach((step, i) => lines.push(`${stepLines[i].padEnd(width)}# id=${step.id}`));
    }
    return lines.join('\n') + '\n';
}

export function createPlan(feature: string, description = ''): Plan {
    return ensurePlanIds({
        id: uuidv4(),
        feature: feature.trim(),
        description: description.trim(),
        scenarios: [{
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

/** Defensive copy that also coerces untrusted (API) input into the Plan shape. */
export function clonePlan(input: any): Plan {
    return {
        id: String(input?.id ?? ''),
        feature: String(input?.feature ?? ''),
        description: String(input?.description ?? ''),
        scenarios: (Array.isArray(input?.scenarios) ? input.scenarios : []).map((s: any) => ({
            id: String(s?.id ?? ''),
            kind: canonicalKind(String(s?.kind ?? 'Scenario')),
            name: String(s?.name ?? ''),
            steps: (Array.isArray(s?.steps) ? s.steps : []).map((p: any) => ({
                id: String(p?.id ?? ''),
                keyword: stepKeyword(String(p?.keyword ?? 'And')),
                text: String(p?.text ?? '')
            }))
        }))
    };
}

// A trailing "# id=x" in user text would be read back as the id; neutralize it.
const oneLine = (text: string) => (text ?? '').replace(/\s+/g, ' ').trim().replace(/#\s*id=/g, '# id\u2011');
