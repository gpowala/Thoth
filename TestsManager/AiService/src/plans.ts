import { z } from 'zod';
import { AiError, CopilotGateway, toAiError } from './copilot';

export const KEYWORDS = ['Given', 'When', 'Then', 'And', 'But'] as const;

/** Sent to the model. No length constraints: strict structured output rejects some of them. */
export const PlanResponseSchema = z.object({
  feature: z.string(),
  description: z.string(),
  scenarios: z.array(z.object({
    name: z.string(),
    steps: z.array(z.object({
      keyword: z.enum(KEYWORDS),
      text: z.string(),
      quote: z.string(),
    })),
  })),
});

/** Checked locally after the answer arrives. */
const ValidPlanSchema = z.object({
  feature: z.string().trim().min(1),
  description: z.string(),
  scenarios: z.array(z.object({
    name: z.string().trim().min(1),
    steps: z.array(z.object({
      keyword: z.enum(KEYWORDS),
      text: z.string().trim().min(1),
      quote: z.string(),
    })).min(1),
  })).min(1),
});

export type GeneratedPlan = z.infer<typeof ValidPlanSchema> & {
  scenarios: { name: string; steps: GeneratedStep[] }[];
};

export interface GeneratedStep {
  keyword: (typeof KEYWORDS)[number];
  text: string;
  /** Verbatim narrative text the step came from ('' when none was found). */
  quote: string;
  /** Position of `quote` in the narrative (end exclusive), when found. */
  start?: number;
  end?: number;
}

export interface GenerateRequest {
  narrative: string;
  feature?: string;
  /** Existing Gherkin text of the plan, if any. */
  gherkin?: string;
  /** Notes written on sections linked to this plan. */
  notes?: string[];
  /** Optional extra instructions from the user. */
  instructions?: string;
  model?: string;
}

export interface GenerateResult {
  plan: GeneratedPlan;
  model: string;
  attempts: number;
  /** Number of step quotes that were not found in the narrative and were cleared. */
  unmatchedQuotes: number;
  /** Number of steps whose quote was located in the narrative (`start`/`end` set). */
  anchoredQuotes: number;
}

export type GenerateStage = 'connecting' | 'generating' | 'validating' | 'retrying';

export const SYSTEM_MESSAGE = [
  'You are the test-plan assistant of Thoth, a UI test recorder.',
  'Convert a human-written test narrative into a Gherkin test plan (Feature, Scenarios, Given/When/Then/And/But steps).',
  'Rules:',
  '- Use only what the narrative says. Do not invent UI details, data or extra scenarios.',
  '- Each step is one complete, readable sentence with its subject, e.g. "the customer signs in with their account", never a fragment such as "opens the shop". Use one step per user action or check; preconditions are Given, actions When, expected results Then (And/But continue the previous keyword).',
  '- Every step has "quote": an exact, verbatim, contiguous substring of the narrative that the step comes from (copy the characters exactly, at most 160 characters). Use "" only when no narrative text supports the step.',
  '- Keep step text short and imperative-neutral, in the narrative\'s language unless the instructions say otherwise.',
  '- "description" is a one-sentence summary or "".',
  '- When an existing plan is given, revise it: keep the wording of steps that are still correct.',
  '- Reply only with JSON that matches the response schema.',
].join('\n');

const MAX_NARRATIVE = 20000;

export const validateGenerateRequest = (body: unknown): GenerateRequest => {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);
  const narrative = str(b.narrative, MAX_NARRATIVE + 1)?.trim();
  if (!narrative) {
    throw new AiError('bad_request', 'The plan has no narrative text to generate from.', 400);
  }
  if (narrative.length > MAX_NARRATIVE) {
    throw new AiError('bad_request', `The narrative is longer than ${MAX_NARRATIVE} characters.`, 400);
  }
  const notes = Array.isArray(b.notes) ? b.notes.filter((n): n is string => typeof n === 'string' && !!n.trim()).slice(0, 50).map(n => n.slice(0, 2000)) : undefined;
  return {
    narrative,
    feature: str(b.feature, 300)?.trim() || undefined,
    gherkin: str(b.gherkin, MAX_NARRATIVE)?.trim() || undefined,
    notes: notes?.length ? notes : undefined,
    instructions: str(b.instructions, 2000)?.trim() || undefined,
    model: str(b.model, 200)?.trim() || undefined,
  };
};

export const buildPrompt = (req: GenerateRequest, previousError?: string): string => {
  const parts = ['Narrative:', '"""', req.narrative, '"""'];
  if (req.feature) {
    parts.push('', `Current feature name: ${req.feature}`);
  }
  if (req.gherkin) {
    parts.push('', 'Existing plan (revise it):', '"""', req.gherkin, '"""');
  }
  if (req.notes?.length) {
    parts.push('', 'Notes from recorded sections (extra context):', ...req.notes.map(n => `- ${n}`));
  }
  if (req.instructions) {
    parts.push('', `Instructions: ${req.instructions}`);
  }
  if (previousError) {
    parts.push('', `Your previous answer was rejected: ${previousError}. Answer again with valid JSON only.`);
  }
  return parts.join('\n');
};

/**
 * Finds `quote` in `narrative`, ignoring case and differences in whitespace, and returns
 * its span in the original text. Searches from `from` first so repeated phrases map to
 * the occurrence that follows the previous step.
 */
export const locateQuote = (narrative: string, quote: string, from = 0): { start: number; end: number } | null => {
  const wanted = quote.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!wanted) return null;
  // Narrative with whitespace runs collapsed to one space, plus a map back to original offsets.
  let flat = '';
  const map: number[] = [];
  for (let i = 0; i < narrative.length; i++) {
    const ch = narrative[i];
    if (/\s/.test(ch)) {
      if (flat.endsWith(' ') || !flat) continue;
      flat += ' ';
    } else {
      flat += ch.toLowerCase();
    }
    map.push(i);
  }
  const fromFlat = map.findIndex(i => i >= from);
  let at = fromFlat >= 0 ? flat.indexOf(wanted, fromFlat) : -1;
  if (at < 0) at = flat.indexOf(wanted);
  if (at < 0) return null;
  return { start: map[at], end: map[at + wanted.length - 1] + 1 };
};

/**
 * Anchors every step quote in the narrative: the quote becomes the exact narrative text
 * and gets `start`/`end`; quotes that are not in the narrative are cleared.
 */
export const anchorQuotes = (plan: GeneratedPlan, narrative: string): { anchored: number; unmatched: number } => {
  let anchored = 0;
  let unmatched = 0;
  let cursor = 0;
  for (const scenario of plan.scenarios) {
    for (const step of scenario.steps) {
      delete step.start;
      delete step.end;
      const quote = step.quote.trim();
      const span = quote ? locateQuote(narrative, quote, cursor) : null;
      if (span) {
        step.quote = narrative.slice(span.start, span.end);
        step.start = span.start;
        step.end = span.end;
        cursor = span.end;
        anchored++;
      } else {
        if (quote) unmatched++;
        step.quote = '';
      }
    }
  }
  return { anchored, unmatched };
};

export const parsePlan = (content: string): GeneratedPlan => {
  let json: unknown;
  try {
    json = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new AiError('invalid_output', 'The answer was not valid JSON.');
  }
  const parsed = ValidPlanSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AiError('invalid_output', `The answer did not match the plan schema (${issue?.path.join('.') || 'root'}: ${issue?.message}).`);
  }
  return parsed.data;
};

/** Generates a plan; retries once when the answer is not a valid plan. */
export const generatePlan = async (
  gateway: CopilotGateway,
  token: string,
  model: string,
  req: GenerateRequest,
  timeoutMs: number,
  onStage: (stage: GenerateStage) => void = () => undefined,
): Promise<GenerateResult> => {
  let lastError: AiError | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    onStage(attempt === 1 ? 'generating' : 'retrying');
    let content: string;
    let usedModel = model;
    try {
      const answer = await gateway.runStructured({
        token,
        model,
        system: SYSTEM_MESSAGE,
        prompt: buildPrompt(req, lastError?.message),
        responseSchema: PlanResponseSchema,
        timeoutMs,
      });
      content = answer.content;
      usedModel = answer.model || model;
    } catch (err) {
      const aiError = toAiError(err, [token]);
      if (aiError.code !== 'invalid_output') {
        throw aiError;
      }
      lastError = aiError;
      continue;
    }
    onStage('validating');
    try {
      const plan = parsePlan(content);
      const { anchored, unmatched } = anchorQuotes(plan, req.narrative);
      if (!anchored && plan.scenarios.some(s => s.steps.length)) {
        throw new AiError('invalid_output', 'none of the step quotes were copied verbatim from the narrative');
      }
      return { plan, model: usedModel, attempts: attempt, unmatchedQuotes: unmatched, anchoredQuotes: anchored };
    } catch (err) {
      lastError = toAiError(err, [token]);
    }
  }
  throw lastError ?? new AiError('invalid_output', 'Copilot did not return a valid plan.');
};
