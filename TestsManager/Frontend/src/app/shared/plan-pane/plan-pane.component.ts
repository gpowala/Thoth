import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  EventEmitter,
  HostBinding,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { Subject, Subscription, debounceTime, switchMap, catchError, EMPTY, firstValueFrom } from 'rxjs';
import { Plan, PlanFile, PlanFragment, PlanStep, SECTION_KEYWORDS, Section } from '../../models/workspace';
import { WorkspaceHttpService } from '../../services/workspace-http-service';
import { NarrativeEditorComponent, TextRange } from '../narrative-editor/narrative-editor.component';
import { AiButtonComponent } from '../ai-button/ai-button.component';
import { PlanReviewComponent } from '../plan-review/plan-review.component';
import { AiPlanController } from '../ai-plan-controller';
import { PlanReview, applyReview } from '../ai-plan';
import { AiHttpService } from '../../services/ai-http-service';
import {
  PLAN_FRAGMENT_MIME,
  PLAN_STEP_MIME,
  fragmentColors,
  fragmentTitle,
  makeFragment,
  nextFragmentId,
  normalizeSections,
  rangeOf
} from '../sections';

/** What the pane asks the host to create over its selected recorded steps. */
export interface SectionRequest {
  keyword: string;
  title: string;
  planStepId?: string;
  planFragmentId?: string;
}

const WIDTH_KEY = 'thoth.planPane.width';
const COLLAPSED_KEY = 'thoth.planPane.collapsed';
const MIN_WIDTH = 300;
const MAX_WIDTH = 760;
const ANCHOR_DELAY = 200;
const SAVE_DELAY = 1200;

type PaneSave = 'idle' | 'pending' | 'saving' | 'saved' | 'conflict' | 'error';

/**
 * Plan pane docked on the right of the record / edit views: plan binding, the
 * narrative (with fragment highlights), its fragments and the Gherkin steps, each
 * with assignment status. Sections are created over the host's selected recorded
 * steps (`sectionRequest`); narrative edits auto-save into the .plan file.
 */
@Component({
  selector: 'app-plan-pane',
  standalone: true,
  imports: [FormsModule, RouterLink, MatIconModule, NarrativeEditorComponent, AiButtonComponent, PlanReviewComponent],
  templateUrl: './plan-pane.component.html',
  styleUrl: './plan-pane.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class PlanPaneComponent implements OnChanges, OnDestroy {
  @Input() repositoryId: number | null = null;
  @Input() plans: { path: string; title: string }[] = [];
  @Input() planPath: string | null = null;
  @Input() sections: Section[] = [];
  /** Recorded step keys in display order (section ranges refer to them). */
  @Input() order: string[] = [];
  /** Number of recorded steps selected in the host's steps view. */
  @Input() selectionCount = 0;
  /** Name for a new plan created from the pane (e.g. the test name). */
  @Input() defaultPlanName = '';

  @Output() planPathChange = new EventEmitter<string | null>();
  @Output() planChange = new EventEmitter<Plan | null>();
  @Output() planCreated = new EventEmitter<{ path: string; title: string }>();
  @Output() sectionRequest = new EventEmitter<SectionRequest>();
  @Output() showSection = new EventEmitter<Section>();

  readonly keywords = SECTION_KEYWORDS;

  collapsed = readBool(COLLAPSED_KEY, false);
  width = clamp(readNumber(WIDTH_KEY, 400));
  resizing = false;

  file: PlanFile | null = null;
  loading = false;
  error = '';
  narrative = '';
  fragments: PlanFragment[] = [];
  colors: Record<string, string> = {};
  textSel: TextRange | null = null;
  activeFragment: string | null = null;
  newKeyword = 'When';
  newTitle = '';
  creating = false;
  saveStatus: PaneSave = 'idle';
  saveMessage = '';

  @ViewChild(NarrativeEditorComponent) private editor?: NarrativeEditorComponent;

  private rev = 0;
  private savedRev = 0;
  private saveQueue: Promise<unknown> = Promise.resolve();
  private anchor$ = new Subject<void>();
  private autosave$ = new Subject<void>();
  private subscriptions = new Subscription();

  /** AI ✦: generate Gherkin from the narrative, then review and apply. */
  readonly ai: AiPlanController;
  applying = false;

  constructor(private workspace: WorkspaceHttpService, private cdr: ChangeDetectorRef, aiService: AiHttpService) {
    this.ai = new AiPlanController(aiService, workspace, () => this.cdr.markForCheck());
    this.subscriptions.add(
      this.anchor$.pipe(
        debounceTime(ANCHOR_DELAY),
        switchMap(() => {
          const text = this.narrative;
          return this.workspace.anchorFragments(text, this.fragments.map(storable)).pipe(
            catchError(() => EMPTY),
            switchMap(result => (text === this.narrative ? [result] : EMPTY))
          );
        })
      ).subscribe(result => {
        this.fragments = result.fragments;
        this.cdr.markForCheck();
      })
    );
    this.subscriptions.add(this.autosave$.pipe(debounceTime(SAVE_DELAY)).subscribe(() => this.save()));
  }

  @HostBinding('style.width.px') get hostWidth(): number {
    return this.collapsed ? 44 : this.width;
  }

  @HostBinding('class.collapsed') get isCollapsed(): boolean {
    return this.collapsed;
  }

  @HostBinding('class.resizing') get isResizing(): boolean {
    return this.resizing;
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['planPath'] || changes['repositoryId']) {
      if (this.file?.path !== this.planPath || changes['repositoryId']) this.load();
    }
    if (changes['sections'] || changes['order']) this.colors = fragmentColors(this.order, this.sections);
  }

  ngOnDestroy(): void {
    if (this.dirty) this.save();
    this.subscriptions.unsubscribe();
    this.ai.destroy();
  }

  get dirty(): boolean {
    return this.rev !== this.savedRev;
  }

  get plan(): Plan | null {
    return this.file?.plan ?? null;
  }

  // ---------------------------------------------------------------------------
  // Loading / saving
  // ---------------------------------------------------------------------------

  load(): void {
    this.ai.cancel();
    this.ai.review = null;
    this.ai.error = null;
    this.file = null;
    this.narrative = '';
    this.fragments = [];
    this.textSel = null;
    this.error = '';
    this.saveStatus = 'idle';
    this.rev = this.savedRev = 0;
    if (!this.planPath || !this.repositoryId) {
      this.planChange.emit(null);
      this.cdr.markForCheck();
      return;
    }
    const path = this.planPath;
    this.loading = true;
    this.workspace.getPlan(this.repositoryId, path).subscribe({
      next: file => {
        if (this.planPath !== path) return;
        this.apply(file);
        this.loading = false;
        this.planChange.emit(file.plan);
        this.cdr.markForCheck();
      },
      error: err => {
        this.loading = false;
        this.error = err?.error?.error ?? 'The plan could not be loaded.';
        this.cdr.markForCheck();
      }
    });
  }

  private apply(file: PlanFile): void {
    this.file = file;
    this.narrative = file.plan.narrative ?? '';
    this.fragments = file.plan.fragments ?? [];
  }

  reload(): void {
    this.load();
  }

  /** Writes narrative + fragments (queued: one save at a time). */
  save(force = false): Promise<void> {
    const run = async () => {
      if (!this.file || !this.repositoryId || (!this.dirty && !force)) return;
      const rev = this.rev;
      const file = this.file;
      this.saveStatus = 'saving';
      this.cdr.markForCheck();
      try {
        const saved = await firstValueFrom(this.workspace.savePlan({
          repositoryId: this.repositoryId,
          path: file.path,
          plan: { ...file.plan, narrative: this.narrative, fragments: this.fragments.map(storable) },
          modifiedAt: force ? undefined : file.modifiedAt
        }));
        this.file = saved;
        this.savedRev = rev;
        // Fresh quotes/positions from the server, unless the text changed meanwhile.
        if (rev === this.rev) this.fragments = saved.plan.fragments ?? [];
        this.saveStatus = this.dirty ? 'pending' : 'saved';
        this.planChange.emit(saved.plan);
      } catch (err: any) {
        this.saveStatus = err?.status === 409 ? 'conflict' : 'error';
        this.saveMessage = err?.error?.error ?? 'The plan could not be saved.';
        throw err;
      } finally {
        this.cdr.markForCheck();
      }
    };
    const next = this.saveQueue.then(run, run);
    this.saveQueue = next.catch(() => undefined);
    return next;
  }

  private edited(): void {
    this.rev++;
    if (this.saveStatus !== 'conflict') this.saveStatus = 'pending';
    this.autosave$.next();
    this.cdr.markForCheck();
  }

  // ---------------------------------------------------------------------------
  // Narrative + fragments
  // ---------------------------------------------------------------------------

  onNarrative(text: string): void {
    this.narrative = text;
    this.textSel = null;
    this.anchor$.next();
    this.edited();
  }

  onTextSelection(range: TextRange | null): void {
    this.textSel = range;
    this.newTitle = '';
    this.cdr.markForCheck();
  }

  get selectedQuote(): string {
    return this.textSel ? fragmentTitle(this.narrative.slice(this.textSel.start, this.textSel.end), 120) : '';
  }

  /** Narrative selection + selected recorded steps -> new fragment and a section bound to it. */
  async createFromSelection(): Promise<void> {
    const sel = this.textSel;
    if (!sel || !this.selectionCount || this.creating) return;
    const same = this.fragments.find(f => !f.orphaned && f.start === sel.start && f.end === sel.end);
    const fragment = same ?? makeFragment(this.narrative, sel.start, sel.end, nextFragmentId(this.fragments));
    if (!fragment) return;
    this.creating = true;
    if (!same) {
      this.fragments = [...this.fragments, fragment];
      this.edited();
    }
    try {
      await this.save();
      this.sectionRequest.emit({ keyword: this.newKeyword, title: this.newTitle.trim() || fragmentTitle(fragment.quote), planFragmentId: fragment.id });
      this.textSel = null;
      this.editor?.collapse();
      this.newTitle = '';
    } catch {
      /* status shown in the header */
    } finally {
      this.creating = false;
      this.cdr.markForCheck();
    }
  }

  /** Saves the selection as a fragment without binding it yet. */
  async addFragment(): Promise<void> {
    const sel = this.textSel;
    if (!sel) return;
    const fragment = makeFragment(this.narrative, sel.start, sel.end, nextFragmentId(this.fragments));
    if (!fragment) return;
    this.fragments = [...this.fragments, fragment];
    this.textSel = null;
    this.editor?.collapse();
    this.edited();
  }

  /** Orphaned (or misplaced) fragment: anchor it to the current text selection. */
  reanchor(fragment: PlanFragment): void {
    const sel = this.textSel;
    if (!sel) return;
    const fresh = makeFragment(this.narrative, sel.start, sel.end, fragment.id);
    if (!fresh) return;
    this.fragments = this.fragments.map(f => (f.id === fragment.id ? fresh : f));
    this.textSel = null;
    this.editor?.collapse();
    this.edited();
  }

  removeFragment(fragment: PlanFragment): void {
    if (this.sectionFor('fragment', fragment.id) && !window.confirm('A section is bound to this highlight. Remove the highlight anyway?')) return;
    this.fragments = this.fragments.filter(f => f.id !== fragment.id);
    this.edited();
  }

  assignFragment(fragment: PlanFragment): void {
    this.sectionRequest.emit({ keyword: this.newKeyword, title: fragmentTitle(fragment.quote), planFragmentId: fragment.id });
  }

  assignStep(step: PlanStep): void {
    this.sectionRequest.emit({ keyword: step.keyword, title: step.text, planStepId: step.id });
  }

  // ---------------------------------------------------------------------------
  // AI ✦ Gherkin
  // ---------------------------------------------------------------------------

  generateGherkin(instructions: string): void {
    const file = this.file;
    if (!file || !this.repositoryId) return;
    this.ai.generate({
      repositoryId: this.repositoryId,
      path: file.path,
      plan: { ...file.plan, narrative: this.narrative, fragments: this.fragments },
      narrative: this.narrative,
      sections: this.sections
    }, instructions);
  }

  /** Accepted changes become the plan's Gherkin (step ids kept, quotes linked as highlights) and are saved. */
  async applyAiReview(review: PlanReview): Promise<void> {
    const file = this.file;
    if (!file || this.applying) return;
    this.applying = true;
    const merged = applyReview({ ...file.plan, narrative: this.narrative, fragments: this.fragments }, review, this.narrative, this.fragments);
    this.file = { ...file, plan: { ...merged.plan, fragments: merged.fragments } };
    this.fragments = merged.fragments;
    this.edited();
    try {
      await this.save();
      this.ai.discard();
    } catch {
      /* save status is shown in the header */
    } finally {
      this.applying = false;
      this.cdr.markForCheck();
    }
  }

  // ---------------------------------------------------------------------------
  // Plan binding
  // ---------------------------------------------------------------------------

  choosePlan(path: string | null): void {
    if (this.dirty) this.save();
    this.planPathChange.emit(path);
  }

  /** A new, text-only plan (no Gherkin yet) bound to this test. */
  newTextPlan(): void {
    if (!this.repositoryId || this.creating) return;
    this.creating = true;
    const name = this.defaultPlanName.trim() || 'Untitled plan';
    this.workspace.createPlan({ repositoryId: this.repositoryId, name, textOnly: true }).subscribe({
      next: file => {
        this.creating = false;
        this.planCreated.emit({ path: file.path, title: file.plan.feature || name });
        this.planPathChange.emit(file.path);
        this.cdr.markForCheck();
      },
      error: err => {
        this.creating = false;
        this.error = err?.error?.error ?? 'The plan could not be created.';
        this.cdr.markForCheck();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Status helpers
  // ---------------------------------------------------------------------------

  sectionFor(kind: 'step' | 'fragment', id: string): Section | undefined {
    return normalizeSections(this.order, this.sections).find(s => (kind === 'step' ? s.planStepId : s.planFragmentId) === id);
  }

  rangeLabel(section: Section): string {
    const r = rangeOf(this.order, section);
    if (!r) return '';
    return r[0] === r[1] ? `step ${r[0] + 1}` : `steps ${r[0] + 1}\u2013${r[1] + 1}`;
  }

  fragment(id?: string): PlanFragment | undefined {
    return id ? this.fragments.find(f => f.id === id) : undefined;
  }

  stepStatus(step: PlanStep): 'assigned' | 'orphaned' | 'unassigned' {
    if (this.sectionFor('step', step.id)) return 'assigned';
    if (step.from && this.fragment(step.from)?.orphaned) return 'orphaned';
    return 'unassigned';
  }

  get stepTotal(): number {
    return this.plan?.scenarios.reduce((n, s) => n + s.steps.length, 0) ?? 0;
  }

  get assignedTotal(): number {
    const steps = this.plan?.scenarios.flatMap(s => s.steps) ?? [];
    return steps.filter(s => this.sectionFor('step', s.id)).length + this.fragments.filter(f => this.sectionFor('fragment', f.id)).length;
  }

  get bindableTotal(): number {
    return this.stepTotal + this.fragments.length;
  }

  get orphanCount(): number {
    return this.fragments.filter(f => f.orphaned).length;
  }

  kwClass(keyword: string): string {
    return `kw-${(keyword || 'and').toLowerCase()}`;
  }

  quote(f: PlanFragment): string {
    return fragmentTitle(f.quote, 90);
  }

  // ---------------------------------------------------------------------------
  // Drag onto recorded steps
  // ---------------------------------------------------------------------------

  onStepDragStart(event: DragEvent, step: PlanStep): void {
    event.dataTransfer?.setData(PLAN_STEP_MIME, step.id);
    event.dataTransfer?.setData('text/plain', step.text);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'link';
  }

  onFragmentDragStart(event: DragEvent, fragment: PlanFragment): void {
    event.dataTransfer?.setData(PLAN_FRAGMENT_MIME, fragment.id);
    event.dataTransfer?.setData('text/plain', fragment.quote);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'link';
  }

  // ---------------------------------------------------------------------------
  // Collapse / resize
  // ---------------------------------------------------------------------------

  toggle(): void {
    this.collapsed = !this.collapsed;
    writeValue(COLLAPSED_KEY, String(this.collapsed));
    this.cdr.markForCheck();
  }

  startResize(event: PointerEvent): void {
    if (this.collapsed || event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = this.width;
    this.resizing = true;
    const move = (e: PointerEvent) => {
      this.width = clamp(startWidth + (startX - e.clientX));
      this.cdr.markForCheck();
    };
    const end = () => {
      this.resizing = false;
      writeValue(WIDTH_KEY, String(this.width));
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      this.cdr.markForCheck();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  onResizeKey(event: KeyboardEvent): void {
    const delta = event.key === 'ArrowLeft' ? 24 : event.key === 'ArrowRight' ? -24 : 0;
    if (!delta) return;
    event.preventDefault();
    this.width = clamp(this.width + delta);
    writeValue(WIDTH_KEY, String(this.width));
  }
}

/** Fragment fields stored in the file (positions are recomputed). */
function storable(f: PlanFragment): PlanFragment {
  return { id: f.id, quote: f.quote, prefix: f.prefix ?? '', suffix: f.suffix ?? '' };
}

const clamp = (w: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w)));

function readNumber(key: string, fallback: number): number {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

function readBool(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value === 'true';
  } catch {
    return fallback;
  }
}

function writeValue(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}
