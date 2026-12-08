import { ChangeDetectorRef, Component, HostListener, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { EMPTY, Observable, Subject, Subscription, catchError, combineLatest, debounceTime, map, of, switchMap, tap, throwError } from 'rxjs';
import { InsertSide, Plan, Section, StructureEditItem, TestStructure, TreeNode } from '../../../../models/workspace';
import { SaveState } from '../../../../models/session';
import { JobStatus } from '../../../../models/python';
import { WorkspaceHttpService, planOptions } from '../../../../services/workspace-http-service';
import { SectionedItem, SectionedStepsComponent, StepFilter } from '../../../../shared/sectioned-steps/sectioned-steps.component';
import { LiveCodeComponent } from '../../../../shared/live-code/live-code.component';
import { PlanPaneComponent, SectionRequest } from '../../../../shared/plan-pane/plan-pane.component';
import { Range, assignFragment, assignPlanStep, newSectionId, placeSection } from '../../../../shared/sections';
import { SaveIndicatorComponent } from '../../../../shared/save-indicator/save-indicator.component';
import { TestRunComponent } from '../../../../shared/test-run/test-run.component';
import { FlowComponent } from '../../../../shared/flow.component';
import { cardEnter, fadeRise } from '../../../../shared/animations';
import { EditItem, insertItem, keysOf, moveItem, newEditKey, rekeyAfterSave, removeItem, toEditPayload } from '../../../../shared/test-edit';
import { PickedInsert, StepInsertPickerComponent } from '../../create-test/step-insert-picker/step-insert-picker.component';

const PREVIEW_DELAY = 200;
const AUTOSAVE_DELAY = 900;

const STEP_TITLES: Record<string, string> = {
  navigation: 'Open page',
  click: 'Click',
  fill: 'Fill',
  input: 'Input',
  select: 'Select',
  keypress: 'Type',
  scroll: 'Scroll',
  'area-select': 'Visual check'
};

type Tab = 'steps' | 'code' | 'run';

/**
 * Edit mode for a saved test (/repo/:repoId/edit?path=...): the recording view's
 * step cards, sections, plan binding and "+" inserts over the parsed test file.
 * Steps can be reordered, removed and their code edited; changes auto-save back
 * into the file (hand-written code inside steps is kept as-is).
 */
@Component({
  selector: 'app-test-edit',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatIconModule,
    SectionedStepsComponent,
    LiveCodeComponent,
    PlanPaneComponent,
    SaveIndicatorComponent,
    TestRunComponent,
    StepInsertPickerComponent,
    FlowComponent
  ],
  templateUrl: './test-edit.component.html',
  styleUrls: ['../../create-test/create-test.component.css', './test-edit.component.css'],
  animations: [cardEnter, fadeRise]
})
export class TestEditComponent implements OnInit, OnDestroy {
  readonly Math = Math;
  repoId = 0;
  path = '';
  repoName = '';
  testTitle = '';
  plans: { path: string; title: string }[] = [];

  structure: TestStructure | null = null;
  items: EditItem[] = [];
  sections: Section[] = [];
  planPath: string | null = null;
  plan: Plan | null = null;
  sectionedItems: SectionedItem[] = [];

  loading = true;
  error = '';
  script = '';
  saveState: SaveState = { status: 'idle' };
  activeTab: Tab = 'steps';
  stepFilter: StepFilter = 'all';
  runStatus: JobStatus | null = null;

  editingKey: string | null = null;
  editBuffer = '';
  picker: { side: InsertSide; anchorKey: string | null; anchorLabel: string; busy: boolean; error: string } | null = null;

  readonly stepFilters: { id: StepFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'recorded', label: 'Recorded' },
    { id: 'sections', label: 'Sections' },
    { id: 'scripts', label: 'Scripts' }
  ];

  @ViewChild(FlowComponent) private flow?: FlowComponent;
  @ViewChild(SectionedStepsComponent) stepsView?: SectionedStepsComponent;
  /** Selected steps (positions in order). */
  stepSelection: Range | null = null;
  @ViewChild(TestRunComponent) private testRun?: TestRunComponent;

  /** Edit revision vs. the revision last written to disk. */
  private rev = 0;
  private savedRev = 0;
  private saving = false;
  /** Successful saves so far; >0 holds = auto-save paused (an Undo is on offer). */
  private saveSeq = 0;
  private holdSave = 0;
  private destroyed = false;
  private preview$ = new Subject<void>();
  private autosave$ = new Subject<void>();
  private subscriptions = new Subscription();
  private snackBar = inject(MatSnackBar);

  constructor(
    private workspace: WorkspaceHttpService,
    private route: ActivatedRoute,
    private router: Router,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    this.subscriptions.add(
      this.preview$.pipe(
        debounceTime(PREVIEW_DELAY),
        switchMap(() => this.workspace.previewTestStructure(this.payload()).pipe(catchError(() => EMPTY)))
      ).subscribe(result => {
        this.script = result.script;
        this.detect();
      })
    );
    this.subscriptions.add(
      this.autosave$.pipe(debounceTime(AUTOSAVE_DELAY)).subscribe(() => {
        if (this.dirty && this.saveState.status !== 'conflict' && !this.saving && !this.holdSave) this.saveNow();
      })
    );
    this.subscriptions.add(
      combineLatest([this.route.paramMap, this.route.queryParamMap]).subscribe(([params, query]) => {
        const repoId = Number(params.get('repoId'));
        const path = query.get('path') ?? '';
        if (repoId === this.repoId && path === this.path) return;
        this.repoId = repoId;
        this.path = path;
        this.load();
      })
    );
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.subscriptions.unsubscribe();
    // Leaving with unsaved edits (e.g. a navigation click): write them out.
    if (this.dirty && this.saveState.status !== 'conflict' && !this.saving) this.saveNow();
  }

  get dirty(): boolean {
    return this.rev !== this.savedRev;
  }

  get stepCount(): number {
    return this.items.filter(i => i.kind === 'step').length;
  }

  get order(): string[] {
    return keysOf(this.items);
  }

  private detect(): void {
    if (!this.destroyed) this.cdr.detectChanges();
  }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  load(): void {
    if (!this.repoId || !this.path) {
      this.loading = false;
      this.error = 'No test selected.';
      return;
    }
    this.loading = true;
    this.error = '';
    this.workspace.getTree(this.repoId).subscribe({
      next: tree => {
        this.repoName = tree.repository.name;
        this.plans = planOptions(tree);
        this.testTitle = findTitle(tree.tests, this.path) ?? this.testTitle;
        this.detect();
      },
      error: () => undefined
    });
    this.workspace.getTestStructure(this.repoId, this.path).subscribe({
      next: s => {
        this.apply(s);
        this.rev = this.savedRev = 0;
        this.saveState = { status: 'idle', path: s.path };
        this.preview$.next();
      },
      error: err => {
        this.loading = false;
        this.error = err?.error?.error ?? 'Failed to open the test.';
        this.detect();
      }
    });
  }

  private apply(s: TestStructure): void {
    this.structure = s;
    this.items = s.items.map(i => ({ ...i }));
    this.sections = s.sections;
    this.testTitle = this.testTitle || s.path.split('/').pop()!.replace(/\.py$/, '');
    this.loading = false;
    this.loadPlan(s.plan);
    this.rebuild();
  }

  private loadPlan(path: string | null): void {
    if (path && path === this.planPath && this.plan) return;
    this.planPath = path;
    this.plan = null;
    if (!path) return;
    this.workspace.getPlan(this.repoId, path).subscribe({
      next: file => {
        if (this.planPath === path) {
          this.plan = file.plan;
          this.detect();
        }
      },
      error: () => this.toast(`Plan ${path} could not be loaded.`)
    });
  }

  private rebuild(): void {
    this.sectionedItems = this.items.map((item, index) => ({ key: item.key, ownerKey: item.key, kind: item.kind, data: { item, index } }));
    this.detect();
    this.flow?.schedule();
  }

  // ---------------------------------------------------------------------------
  // Edits
  // ---------------------------------------------------------------------------

  /** Any edit: re-render, refresh the live script and schedule an auto-save. */
  private edited(): void {
    this.rev++;
    this.rebuild();
    this.preview$.next();
    if (this.saveState.status !== 'conflict') this.saveState = { ...this.saveState, status: 'pending' };
    this.autosave$.next();
  }

  onSections(sections: Section[]): void {
    this.sections = sections;
    this.edited();
  }

  onPlanPath(path: string | null): void {
    this.loadPlan(path);
    this.edited();
  }

  /** Plan pane: a section over the selected steps, bound to a narrative fragment or Gherkin step. */
  onSectionRequest(request: SectionRequest): void {
    const range = this.stepSelection;
    if (!range) return;
    const order = this.order;
    const next = request.planStepId
      ? assignPlanStep(order, this.sections, { id: request.planStepId, keyword: request.keyword, text: request.title }, range)
      : request.planFragmentId
        ? assignFragment(order, this.sections, { id: request.planFragmentId, quote: request.title }, range, request.keyword)
        : placeSection(order, this.sections, { id: newSectionId(), keyword: request.keyword, title: request.title }, range);
    this.onSections(next.map(s => (request.planFragmentId && s.planFragmentId === request.planFragmentId ? { ...s, keyword: request.keyword, title: request.title } : s)));
    this.stepsView?.clearSelection();
  }

  onPlanCreated(option: { path: string; title: string }): void {
    if (!this.plans.some(p => p.path === option.path)) this.plans = [...this.plans, option];
  }

  move(item: EditItem, delta: number, event?: Event): void {
    event?.stopPropagation();
    const next = moveItem(this.items, item.key, delta);
    if (next === this.items) return;
    this.items = next;
    this.edited();
  }

  remove(item: EditItem, event?: Event): void {
    event?.stopPropagation();
    if (item.kind === 'code' && !window.confirm('Remove this block of custom code from the test?')) return;
    const before = { items: this.items, sections: this.sections };
    const next = removeItem(this.items, this.sections, item.key);
    this.items = next.items;
    this.sections = next.sections;
    if (this.editingKey === item.key) this.editingKey = null;
    // Auto-save waits while "Undo" is offered (item keys are renumbered by a save).
    const seq = this.saveSeq;
    this.holdSave++;
    this.edited();
    const ref = this.snackBar.open(`${this.title(item)} removed.`, 'Undo', { duration: 6000 });
    ref.afterDismissed().subscribe(() => {
      this.holdSave--;
      this.autosave$.next();
    });
    ref.onAction().subscribe(() => {
      if (this.destroyed) return;
      if (seq !== this.saveSeq) {
        this.toast('Already saved — the removed step can no longer be restored here.');
        return;
      }
      this.items = before.items;
      this.sections = before.sections;
      this.edited();
    });
  }

  startEdit(item: EditItem, event?: Event): void {
    event?.stopPropagation();
    this.editingKey = item.key;
    this.editBuffer = item.code.join('\n');
    this.detect();
    this.flow?.schedule();
  }

  cancelEdit(event?: Event): void {
    event?.stopPropagation();
    this.editingKey = null;
    this.rebuild();
  }

  applyEdit(item: EditItem, event?: Event): void {
    event?.stopPropagation();
    const code = this.editBuffer.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n');
    this.editingKey = null;
    if (JSON.stringify(code) === JSON.stringify(item.code)) {
      this.rebuild();
      return;
    }
    this.items = this.items.map(i => {
      if (i.key !== item.key) return i;
      if (i.insert) return { ...i, code, insert: { ...i.insert, code: code.join('\n') } };
      return { ...i, code, codeChanged: true };
    });
    this.edited();
  }

  /** Tab inserts spaces; Ctrl+Enter applies; Escape cancels. */
  onEditorKeydown(event: KeyboardEvent, item: EditItem, textarea: HTMLTextAreaElement): void {
    event.stopPropagation();
    if (event.key === 'Tab' && !event.shiftKey) {
      event.preventDefault();
      const { selectionStart: s, selectionEnd: e, value } = textarea;
      this.editBuffer = value.slice(0, s) + '    ' + value.slice(e);
      textarea.value = this.editBuffer;
      textarea.selectionStart = textarea.selectionEnd = s + 4;
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.applyEdit(item);
    } else if (event.key === 'Escape') {
      this.cancelEdit();
    }
  }

  openPicker(side: InsertSide, item: EditItem, event?: Event): void {
    event?.stopPropagation();
    this.picker = { side, anchorKey: item.key, anchorLabel: `${this.title(item)}${item.n ? ' #' + item.n : ''}`, busy: false, error: '' };
  }

  closePicker(): void {
    this.picker = null;
  }

  submitInsert(picked: PickedInsert): void {
    const picker = this.picker;
    if (!picker) return;
    const kind = picked.kind === 'script' ? 'script' : 'snippet';
    const code = (picked.code ?? '').replace(/\s+$/, '');
    const item: EditItem = {
      key: newEditKey(),
      kind,
      label: picked.label,
      ref: kind === 'script' ? picked.scriptPath : undefined,
      code: kind === 'script' ? [`run_script(page, os.path.join(THOT_DIR or BASE_DIR, "${picked.scriptPath}"))`] : (code || 'pass').split('\n'),
      insert: { kind, label: picked.label, code: kind === 'snippet' ? code : undefined, ref: kind === 'script' ? picked.scriptPath : undefined }
    };
    this.items = insertItem(this.items, picker.anchorKey, picker.side, item);
    this.picker = null;
    this.edited();
  }

  // ---------------------------------------------------------------------------
  // Saving
  // ---------------------------------------------------------------------------

  private payload(items: StructureEditItem[] = toEditPayload(this.items)) {
    return { repositoryId: this.repoId, path: this.path, plan: this.planPath, sections: this.sections, items };
  }

  /** Writes the edited test; `force` skips the "changed on disk" check. Emits the saved path. */
  save(force = false): Observable<string> {
    if (!this.structure) return throwError(() => new Error('Test not loaded.'));
    if (this.saving) return throwError(() => new Error('A save is already in progress — try again in a moment.'));
    const sent = toEditPayload(this.items);
    const rev = this.rev;
    this.saving = true;
    this.saveState = { ...this.saveState, status: 'saving' };
    return this.workspace.saveTestStructure({ ...this.payload(sent), modifiedAt: force ? undefined : this.structure.modifiedAt }).pipe(
      tap({
        next: s => {
          this.saving = false;
          this.saveSeq++;
          this.structure = s;
          if (rev === this.rev) {
            this.items = s.items.map(i => ({ ...i }));
            this.sections = s.sections;
          } else {
            // Edited again while saving: keep those edits, re-keyed to the saved file.
            const next = rekeyAfterSave(this.items, this.sections, sent, s.items);
            this.items = next.items;
            this.sections = next.sections;
            this.autosave$.next();
          }
          if (this.editingKey && !this.items.some(i => i.key === this.editingKey)) this.editingKey = null;
          this.savedRev = rev;
          this.saveState = { status: this.dirty ? 'pending' : 'saved', path: s.path, savedAt: new Date().toISOString() };
          this.rebuild();
        },
        error: err => {
          this.saving = false;
          const conflict = err?.status === 409;
          this.saveState = { status: conflict ? 'conflict' : 'error', path: this.path, message: err?.error?.error ?? 'Failed to save the test.' };
          this.detect();
        }
      }),
      map(s => s.path)
    );
  }

  saveNow(force = false): void {
    this.save(force).subscribe({ error: () => undefined });
  }

  overwrite(): void {
    if (window.confirm('The test file changed on disk. Overwrite it with your edits?')) this.saveNow(true);
  }

  reload(): void {
    if (!this.dirty || window.confirm('Discard your unsaved edits and reload the file from disk?')) {
      this.editingKey = null;
      this.load();
    }
  }

  /** Run tab: write pending edits first, then run the file. */
  readonly prepareRun = (): Observable<string | null> => (this.dirty ? this.save() : of(this.path));

  runTest(): void {
    this.setTab('run');
    this.detect();
    this.testRun?.run();
  }

  /** Back to the test view (pending edits are written first). */
  done(): void {
    const back = () => this.router.navigate(['/repo', this.repoId], { queryParams: { path: this.structure?.path ?? this.path } });
    if (!this.dirty) {
      back();
      return;
    }
    this.save().subscribe({
      next: () => back(),
      error: () => this.toast('Could not save your edits — see the save status next to Done.')
    });
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (this.dirty) this.saveNow();
    }
  }

  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.dirty) event.preventDefault();
  }

  // ---------------------------------------------------------------------------
  // View helpers
  // ---------------------------------------------------------------------------

  setTab(tab: Tab): void {
    this.activeTab = tab;
    if (tab === 'steps') this.flow?.schedule();
  }

  setFilter(filter: StepFilter): void {
    this.stepFilter = filter;
    this.flow?.schedule();
  }

  filterCount(filter: StepFilter): number {
    switch (filter) {
      case 'recorded': return this.stepCount;
      case 'scripts': return this.items.filter(i => i.kind === 'script' || i.kind === 'snippet').length;
      case 'sections': return this.sections.length;
      default: return this.items.length;
    }
  }

  planAssigned(): number {
    const ids = new Set(this.plan?.scenarios.flatMap(s => s.steps.map(p => p.id)) ?? []);
    return new Set(this.sections.filter(s => s.planStepId && ids.has(s.planStepId)).map(s => s.planStepId)).size;
  }

  planStepCount(): number {
    return this.plan?.scenarios.reduce((n, s) => n + s.steps.length, 0) ?? 0;
  }

  openPlan(): void {
    if (this.planPath) this.router.navigate(['/repo', this.repoId], { queryParams: { path: this.planPath } });
  }

  title(item: EditItem): string {
    switch (item.kind) {
      case 'step': return item.label || STEP_TITLES[item.type ?? ''] || item.type || 'Step';
      case 'script': return item.label || (item.ref ?? 'Script').split('/').pop()!.replace(/\.py$/, '').replace(/_/g, ' ');
      case 'snippet': return item.label || 'Python snippet';
      default: return 'Custom code';
    }
  }

  /** One-line summary of what a step does (URL, typed text, target). */
  summary(item: EditItem): string {
    const code = item.code.join('\n');
    const literal = (re: RegExp) => re.exec(code)?.[1];
    const first = item.code.find(l => l.trim() && !l.trim().startsWith('#'))?.trim() ?? '';
    const target = literal(/(?:locator|get_by_test_id)\(\s*"([^"]*)"/);
    switch (item.type) {
      case 'navigation': return literal(/page\.(?:goto|wait_for_url)\(\s*"([^"]*)"/) ?? first;
      case 'fill':
      case 'input':
      case 'select': {
        const value = literal(/\.(?:fill|type|select_option)\(\s*"([^"]*)"/);
        return value !== undefined ? `Text: ${value}` : first;
      }
      case 'keypress': {
        const keys = literal(/keyboard\.(?:type|press)\(\s*"([^"]*)"/);
        return keys !== undefined ? `Keys: ${keys}` : first;
      }
      case 'click':
        if (/visual_click\(/.test(code)) return 'Visual target (image match)';
        return target !== undefined ? `Target: ${target}` : first;
      case 'area-select': {
        const m = /"width":\s*([\d.]+),\s*"height":\s*([\d.]+)/.exec(code);
        return m ? `Region ${Math.round(+m[1])} × ${Math.round(+m[2])} must match` : 'Region must match';
      }
      default: return target !== undefined ? `Target: ${target}` : first;
    }
  }

  imageUrl(path: string): string {
    return this.workspace.testImageUrl(this.repoId, path);
  }

  imageLabel(path: string): string {
    const name = path.split('/').pop() ?? '';
    if (/_click\.png$/i.test(name)) return 'Target';
    if (/_region\.png$/i.test(name)) return 'Expected';
    return 'Baseline';
  }

  isFirst(item: EditItem): boolean {
    return this.items[0]?.key === item.key;
  }

  isLast(item: EditItem): boolean {
    return this.items[this.items.length - 1]?.key === item.key;
  }

  private toast(message: string): void {
    this.snackBar.open(message, 'Close', { duration: 4000 });
  }
}

function findTitle(root: TreeNode | undefined, path: string): string | undefined {
  if (!root) return undefined;
  if (root.path === path) return root.title || root.name;
  for (const child of root.children ?? []) {
    const hit = findTitle(child, path);
    if (hit) return hit;
  }
  return undefined;
}
