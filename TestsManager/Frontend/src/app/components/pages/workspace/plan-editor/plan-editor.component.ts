import {
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  inject
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { CdkDragDrop, DragDropModule, moveItemInArray, transferArrayItem } from '@angular/cdk/drag-drop';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Subject, Subscription, debounceTime, switchMap, catchError, EMPTY } from 'rxjs';
import { Plan, PlanFragment, PlanScenario, PlanStep, SECTION_KEYWORDS } from '../../../../models/workspace';
import { NarrativeEditorComponent, TextRange } from '../../../../shared/narrative-editor/narrative-editor.component';
import { SECTION_PALETTE, fragmentTitle, makeFragment, nextFragmentId } from '../../../../shared/sections';
import { WorkspaceHttpService } from '../../../../services/workspace-http-service';
import { AiHttpService } from '../../../../services/ai-http-service';
import { AiButtonComponent } from '../../../../shared/ai-button/ai-button.component';
import { PlanReviewComponent } from '../../../../shared/plan-review/plan-review.component';
import { AiPlanController } from '../../../../shared/ai-plan-controller';
import { PlanReview, applyReview } from '../../../../shared/ai-plan';

/** Editor for a `.plan` file: Feature, scenarios and Given/When/Then steps. */
@Component({
  selector: 'app-plan-editor',
  standalone: true,
  imports: [FormsModule, RouterLink, DragDropModule, MatIconModule, NarrativeEditorComponent, AiButtonComponent, PlanReviewComponent],
  templateUrl: './plan-editor.component.html',
  styleUrl: './plan-editor.component.css'
})
export class PlanEditorComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) repositoryId!: number;
  @Input({ required: true }) path!: string;
  /** Plan step / fragment id → tests whose sections are bound to it. */
  @Input() usage: Partial<Record<string, string[]>> = {};

  @Output() saved = new EventEmitter<Plan>();
  @Output() openTest = new EventEmitter<string>();

  readonly keywords = SECTION_KEYWORDS;
  readonly scenarioKinds = ['Scenario', 'Background', 'Scenario Outline', 'Example', 'Rule'];

  draft: Plan | null = null;
  loading = false;
  saving = false;
  error = '';
  private original = '';
  private modifiedAt = '';
  private snackBar = inject(MatSnackBar);

  /** Narrative text selection (to highlight / re-anchor). */
  textSel: TextRange | null = null;
  activeFragment: string | null = null;
  private anchor$ = new Subject<void>();
  private subscription: Subscription;

  /** AI ✦: generate Gherkin from the narrative, then review and apply. */
  readonly ai: AiPlanController;

  constructor(private workspace: WorkspaceHttpService, private host: ElementRef<HTMLElement>, private cdr: ChangeDetectorRef, aiService: AiHttpService) {
    this.ai = new AiPlanController(aiService, workspace, () => this.cdr.markForCheck());
    // Live fragment positions while the narrative is edited.
    this.subscription = this.anchor$.pipe(
      debounceTime(200),
      switchMap(() => {
        const draft = this.draft;
        if (!draft) return EMPTY;
        const text = draft.narrative ?? '';
        return this.workspace.anchorFragments(text, draft.fragments ?? []).pipe(
          catchError(() => EMPTY),
          switchMap(r => (this.draft === draft && (draft.narrative ?? '') === text ? [r] : EMPTY))
        );
      })
    ).subscribe(r => {
      if (this.draft) this.draft.fragments = r.fragments;
      this.cdr.detectChanges();
    });
  }

  ngOnDestroy(): void {
    this.subscription.unsubscribe();
    this.ai.destroy();
  }

  get stepTotal(): number {
    return this.draft?.scenarios.reduce((n, s) => n + s.steps.length, 0) ?? 0;
  }

  generateGherkin(instructions: string): void {
    if (!this.draft) return;
    this.ai.generate({ repositoryId: this.repositoryId, path: this.path, plan: this.draft, narrative: this.draft.narrative ?? '' }, instructions);
  }

  /** Accepted changes are merged into the draft (step ids kept, quotes linked as highlights) and saved. */
  applyAiReview(review: PlanReview): void {
    const draft = this.draft;
    if (!draft) return;
    const merged = applyReview(draft, review, draft.narrative ?? '', draft.fragments ?? []);
    this.draft = { ...merged.plan, fragments: merged.fragments };
    this.ai.discard();
    this.save();
  }

  // ---------------------------------------------------------------------------
  // Narrative + highlights
  // ---------------------------------------------------------------------------

  onNarrative(text: string): void {
    if (!this.draft) return;
    this.draft.narrative = text;
    this.textSel = null;
    this.anchor$.next();
  }

  get fragmentColorMap(): Record<string, string> {
    const out: Record<string, string> = {};
    (this.draft?.fragments ?? []).forEach((f, i) => (out[f.id] = SECTION_PALETTE[i % SECTION_PALETTE.length]));
    return out;
  }

  highlightSelection(): void {
    const draft = this.draft;
    if (!draft || !this.textSel) return;
    const fragment = makeFragment(draft.narrative ?? '', this.textSel.start, this.textSel.end, nextFragmentId(draft.fragments ?? []));
    if (!fragment) return;
    draft.fragments = [...(draft.fragments ?? []), fragment];
    this.textSel = null;
  }

  reanchor(fragment: PlanFragment): void {
    const draft = this.draft;
    if (!draft || !this.textSel) return;
    const fresh = makeFragment(draft.narrative ?? '', this.textSel.start, this.textSel.end, fragment.id);
    if (!fresh) return;
    draft.fragments = (draft.fragments ?? []).map(f => (f.id === fragment.id ? fresh : f));
    this.textSel = null;
  }

  removeFragment(fragment: PlanFragment): void {
    if (!this.draft) return;
    if (this.usage[fragment.id]?.length && !window.confirm('Recorded tests are bound to this highlight. Remove it anyway?')) return;
    this.draft.fragments = (this.draft.fragments ?? []).filter(f => f.id !== fragment.id);
  }

  fragmentById(id?: string): PlanFragment | undefined {
    return id ? this.draft?.fragments?.find(f => f.id === id) : undefined;
  }

  quote(f: PlanFragment): string {
    return fragmentTitle(f.quote, 90);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['path'] || changes['repositoryId']) {
      this.ai.cancel();
      this.ai.review = null;
      this.ai.error = null;
      this.load();
    }
  }

  get dirty(): boolean {
    return !!this.draft && JSON.stringify(this.draft) !== this.original;
  }

  load(): void {
    this.loading = true;
    this.error = '';
    this.workspace.getPlan(this.repositoryId, this.path).subscribe({
      next: file => this.apply(file.plan, file.modifiedAt),
      error: err => {
        this.loading = false;
        this.error = err?.error?.error ?? 'Failed to load plan.';
      }
    });
  }

  private apply(plan: Plan, modifiedAt: string): void {
    this.draft = plan;
    this.original = JSON.stringify(plan);
    this.modifiedAt = modifiedAt;
    this.loading = false;
    this.cdr.detectChanges();
  }

  revert(): void {
    if (this.original) this.draft = JSON.parse(this.original);
  }

  save(): void {
    if (!this.draft || this.saving || !this.dirty) return;
    if (!this.draft.feature.trim()) {
      this.error = 'Feature name is required.';
      return;
    }
    this.saving = true;
    this.error = '';
    this.workspace.savePlan({ repositoryId: this.repositoryId, path: this.path, plan: this.draft, modifiedAt: this.modifiedAt }).subscribe({
      next: file => {
        this.saving = false;
        this.apply(file.plan, file.modifiedAt);
        this.snackBar.open('Plan saved.', 'Close', { duration: 2500 });
        this.saved.emit(file.plan);
      },
      error: err => {
        this.saving = false;
        this.error = err?.error?.error ?? 'Failed to save plan.';
        this.cdr.detectChanges();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Editing
  // ---------------------------------------------------------------------------

  private nextId(prefix: 'p' | 's'): string {
    const ids = prefix === 'p'
      ? this.draft!.scenarios.flatMap(s => s.steps.map(p => p.id))
      : this.draft!.scenarios.map(s => s.id);
    const max = Math.max(0, ...ids.map(id => Number(new RegExp(`^${prefix}(\\d+)$`).exec(id)?.[1] ?? 0)));
    return `${prefix}${max + 1}`;
  }

  addStep(scenario: PlanScenario, index = scenario.steps.length, keyword?: string): void {
    const prev = scenario.steps[index - 1];
    const step: PlanStep = { id: this.nextId('p'), keyword: keyword ?? (prev ? 'And' : 'Given'), text: '' };
    scenario.steps.splice(index, 0, step);
    this.focusStep(step.id);
  }

  removeStep(scenario: PlanScenario, index: number): void {
    scenario.steps.splice(index, 1);
  }

  addScenario(): void {
    const scenario: PlanScenario = { id: this.nextId('s'), kind: 'Scenario', name: '', steps: [] };
    this.draft!.scenarios.push(scenario);
    this.addStep(scenario);
  }

  removeScenario(index: number): void {
    const scenario = this.draft!.scenarios[index];
    if (scenario.steps.some(s => this.usage[s.id]?.length) && !window.confirm('Some steps of this scenario are bound to tests. Remove it anyway?')) return;
    this.draft!.scenarios.splice(index, 1);
  }

  drop(event: CdkDragDrop<PlanStep[]>): void {
    if (event.previousContainer === event.container) {
      moveItemInArray(event.container.data, event.previousIndex, event.currentIndex);
    } else {
      transferArrayItem(event.previousContainer.data, event.container.data, event.previousIndex, event.currentIndex);
    }
  }

  private focusStep(id: string): void {
    setTimeout(() => {
      const input = this.host.nativeElement.querySelector<HTMLInputElement>(`[data-step="${id}"]`);
      input?.focus();
      input?.select();
    });
  }

  /**
   * Enter: new step below · Backspace on empty: delete · Alt+↑/↓: move ·
   * ↑/↓: previous/next step.
   */
  onStepKeydown(event: KeyboardEvent, scenario: PlanScenario, index: number): void {
    const step = scenario.steps[index];
    const all = this.draft!.scenarios.flatMap(s => s.steps);
    const flat = all.indexOf(step);
    if (event.key === 'Enter') {
      event.preventDefault();
      this.addStep(scenario, index + 1);
    } else if (event.key === 'Backspace' && step.text === '') {
      event.preventDefault();
      this.removeStep(scenario, index);
      const prev = all[flat - 1];
      if (prev) this.focusStep(prev.id);
    } else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      const target = index + (event.key === 'ArrowUp' ? -1 : 1);
      if (target >= 0 && target < scenario.steps.length) {
        moveItemInArray(scenario.steps, index, target);
        this.focusStep(step.id);
      }
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const next = all[flat + (event.key === 'ArrowUp' ? -1 : 1)];
      if (next) {
        event.preventDefault();
        this.focusStep(next.id);
      }
    }
  }

  @HostListener('document:keydown', ['$event'])
  onDocumentKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && this.draft) {
      event.preventDefault();
      this.save();
    }
  }

  kwClass(keyword: string): string {
    return `kw-${(keyword || 'and').toLowerCase()}`;
  }

  usageTitle(id: string): string {
    const tests = this.usage[id] ?? [];
    return tests.length ? `Assigned in:\n${tests.join('\n')}` : 'Not assigned to recorded steps in any test';
  }

  trackStep = (_: number, s: PlanStep) => s.id;
}
