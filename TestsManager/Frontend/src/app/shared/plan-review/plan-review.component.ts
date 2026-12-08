import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatIconModule } from '@angular/material/icon';
import { PlanReview, ReviewScenario, ReviewStep, reviewCounts, setAllAccepted } from '../ai-plan';
import { fragmentTitle } from '../sections';

/**
 * Review of AI-generated Gherkin against the current plan: added / changed / removed
 * steps and scenarios, each with its own accept toggle. Emits `apply` (with the review,
 * toggles included) or `discard`.
 */
@Component({
  selector: 'app-plan-review',
  standalone: true,
  imports: [FormsModule, MatIconModule],
  changeDetection: ChangeDetectionStrategy.Default,
  templateUrl: './plan-review.component.html',
  styleUrl: './plan-review.component.css'
})
export class PlanReviewComponent {
  @Input({ required: true }) review!: PlanReview;
  /** Plan step id -> number of recorded tests bound to it. */
  @Input() bound: Record<string, number> = {};
  @Input() applying = false;
  /** Narrower layout (plan pane). */
  @Input() compact = false;

  @Output() apply = new EventEmitter<PlanReview>();
  @Output() discard = new EventEmitter<void>();

  get counts() {
    return reviewCounts(this.review);
  }

  acceptAll(): void {
    setAllAccepted(this.review, true);
    this.apply.emit(this.review);
  }

  applySelected(): void {
    this.apply.emit(this.review);
  }

  setAll(accepted: boolean): void {
    setAllAccepted(this.review, accepted);
  }

  /** A scenario's checkbox toggles all of its changes. */
  toggleScenario(sc: ReviewScenario, accepted: boolean): void {
    sc.accepted = accepted;
    sc.steps.forEach(st => {
      if (st.kind !== 'unchanged') st.accepted = accepted;
    });
  }

  scenarioChecked(sc: ReviewScenario): boolean {
    const changes = sc.steps.filter(s => s.kind !== 'unchanged');
    return changes.length ? changes.every(s => s.accepted) : sc.accepted;
  }

  scenarioMixed(sc: ReviewScenario): boolean {
    const changes = sc.steps.filter(s => s.kind !== 'unchanged');
    return changes.some(s => s.accepted) && changes.some(s => !s.accepted);
  }

  hasChanges(sc: ReviewScenario): boolean {
    return sc.kind !== 'unchanged' || sc.steps.some(s => s.kind !== 'unchanged');
  }

  kwClass(keyword: string): string {
    return `kw-${(keyword || 'and').toLowerCase()}`;
  }

  quote(st: ReviewStep): string {
    return fragmentTitle(st.quote, 110);
  }

  boundCount(st: ReviewStep): number {
    return this.bound[st.id] ?? 0;
  }

  mark(kind: string): string {
    return kind === 'added' ? '+' : kind === 'removed' ? '−' : kind === 'changed' ? '~' : '';
  }

  trackStep = (_: number, st: ReviewStep) => st.key;
}
