import { Subscription, firstValueFrom } from 'rxjs';
import { AiErrorBody, GenerateStage, aiErrorMessage, isAiSetupError } from '../models/ai';
import { Plan, Section } from '../models/workspace';
import { AiHttpService, aiError } from '../services/ai-http-service';
import { WorkspaceHttpService } from '../services/workspace-http-service';
import { PlanReview, buildReview, gherkinText, planNotes } from './ai-plan';

export interface AiGenerateContext {
  repositoryId: number;
  path: string;
  plan: Plan;
  narrative: string;
  /** Sections being edited in this view (their notes and plan bindings count too). */
  sections?: Section[];
}

/**
 * The "generate Gherkin with AI" flow shared by the plan pane and the plan editor:
 * collects context (current Gherkin, section notes, bound step ids), streams the
 * generation and turns the answer into a review. Hosts apply the review themselves.
 */
export class AiPlanController {
  busy = false;
  stage: GenerateStage | null = null;
  error: (AiErrorBody & { message: string; setup: boolean }) | null = null;
  review: PlanReview | null = null;
  /** Plan step id -> number of recorded tests bound to it (shown in the review). */
  bound: Record<string, number> = {};
  instructions = '';

  private run?: Subscription;
  private lastContext?: AiGenerateContext;

  constructor(private ai: AiHttpService, private workspace: WorkspaceHttpService, private changed: () => void) {}

  async generate(context: AiGenerateContext, instructions = this.instructions): Promise<void> {
    if (this.busy || !context.narrative.trim()) return;
    this.cancel();
    this.instructions = instructions;
    this.lastContext = context;
    this.busy = true;
    this.stage = 'connecting';
    this.error = null;
    this.review = null;
    this.changed();

    let usage: Awaited<ReturnType<typeof this.loadUsage>> = { notes: [], byStep: {} };
    try {
      usage = await this.loadUsage(context);
    } catch {
      /* usage only adds context */
    }
    const bound: Record<string, number> = {};
    Object.entries(usage.byStep).forEach(([id, tests]) => (bound[id] = tests.length));
    (context.sections ?? []).forEach(s => {
      if (s.planStepId) bound[s.planStepId] = Math.max(1, bound[s.planStepId] ?? 0);
    });
    this.bound = bound;

    const plan = context.plan;
    this.run = this.ai.generatePlan({
      narrative: context.narrative,
      feature: plan.feature,
      gherkin: gherkinText(plan) || undefined,
      notes: planNotes({ ...plan, narrative: context.narrative }, usage.notes, context.sections ?? []),
      instructions: instructions.trim() || undefined
    }).subscribe({
      next: event => {
        if (event.type === 'progress') {
          this.stage = event.stage;
        } else {
          this.review = buildReview(plan, event.result, new Set(Object.keys(bound)));
        }
        this.changed();
      },
      error: err => {
        const body = aiError(err);
        this.busy = false;
        this.stage = null;
        this.error = { ...body, message: aiErrorMessage(body), setup: isAiSetupError(body.code) };
        this.changed();
      },
      complete: () => {
        this.busy = false;
        this.stage = null;
        this.changed();
      }
    });
  }

  retry(): void {
    if (this.lastContext) this.generate(this.lastContext);
  }

  cancel(): void {
    this.run?.unsubscribe();
    this.run = undefined;
    if (this.busy) {
      this.busy = false;
      this.stage = null;
      this.changed();
    }
  }

  discard(): void {
    this.review = null;
    this.changed();
  }

  dismissError(): void {
    this.error = null;
    this.changed();
  }

  destroy(): void {
    this.run?.unsubscribe();
  }

  get stageLabel(): string {
    switch (this.stage) {
      case 'connecting': return 'Connecting to Copilot…';
      case 'generating': return 'Writing Gherkin from the narrative…';
      case 'validating': return 'Checking the answer…';
      case 'retrying': return 'Answer was not valid — asking again…';
      default: return '';
    }
  }

  private async loadUsage(context: AiGenerateContext) {
    const usage = await firstValueFrom(this.workspace.getPlanUsage(context.repositoryId, context.path));
    return { notes: usage.notes ?? [], byStep: usage.byStep ?? {} };
  }
}
