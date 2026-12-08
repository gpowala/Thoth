import { ChangeDetectorRef, Component, EventEmitter, HostListener, Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Subject, Subscription, debounceTime, switchMap, catchError, EMPTY } from 'rxjs';
import { Plan, Section, StructureItem, TestStructure } from '../../../../models/workspace';
import { SaveState } from '../../../../models/session';
import { WorkspaceHttpService } from '../../../../services/workspace-http-service';
import { SectionedItem, SectionedStepsComponent, StepFilter } from '../../../../shared/sectioned-steps/sectioned-steps.component';
import { LiveCodeComponent } from '../../../../shared/live-code/live-code.component';
import { PlanStatusComponent } from '../../../../shared/plan-status/plan-status.component';
import { SaveIndicatorComponent } from '../../../../shared/save-indicator/save-indicator.component';
import { TestRunComponent } from '../../../../shared/test-run/test-run.component';
import { JobStatus } from '../../../../models/python';

const STEP_ICONS: Record<string, string> = {
  navigation: 'language',
  click: 'ads_click',
  fill: 'edit_note',
  input: 'edit_note',
  keypress: 'keyboard',
  scroll: 'swap_vert',
  'area-select': 'crop_free'
};

const PREVIEW_DELAY = 200;
const AUTOSAVE_DELAY = 1500;

/**
 * Sections + plan binding of an existing test, edited in place and written back
 * as `# thoth:` comments (the step code itself is never rewritten). Tabs show
 * the steps, the live script (regenerated on every edit) and the plan coverage;
 * edits are auto-saved (debounced) unless the file changed on disk meanwhile.
 */
@Component({
  selector: 'app-test-structure',
  standalone: true,
  imports: [FormsModule, MatIconModule, SectionedStepsComponent, LiveCodeComponent, PlanStatusComponent, SaveIndicatorComponent, TestRunComponent],
  templateUrl: './test-structure.component.html',
  styleUrl: './test-structure.component.css'
})
export class TestStructureComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) repositoryId!: number;
  @Input({ required: true }) path!: string;
  @Input() plans: { path: string; title: string }[] = [];

  @Output() saved = new EventEmitter<TestStructure>();

  structure: TestStructure | null = null;
  items: SectionedItem[] = [];
  sections: Section[] = [];
  planPath: string | null = null;
  plan: Plan | null = null;
  filter: StepFilter = 'all';
  activeTab: 'steps' | 'code' | 'plan' | 'run' = 'steps';
  runStatus: JobStatus | null = null;
  @ViewChild(TestRunComponent) private testRun?: TestRunComponent;

  runTest(): void {
    this.activeTab = 'run';
    this.testRun?.run();
  }
  loading = false;
  error = '';

  script = '';
  autoSave = true;
  saveState: SaveState = { status: 'idle' };

  readonly filters: { id: StepFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'recorded', label: 'Recorded' },
    { id: 'sections', label: 'Sections' },
    { id: 'scripts', label: 'Scripts' }
  ];

  private preview$ = new Subject<void>();
  private autosave$ = new Subject<void>();
  private subscriptions = new Subscription();
  private snackBar = inject(MatSnackBar);

  constructor(private workspace: WorkspaceHttpService, private router: Router, private cdr: ChangeDetectorRef) {
    this.subscriptions.add(
      this.preview$.pipe(
        debounceTime(PREVIEW_DELAY),
        switchMap(() => this.workspace.previewTestStructure(this.payload()).pipe(catchError(() => EMPTY)))
      ).subscribe(result => {
        this.script = result.script;
        this.cdr.detectChanges();
      })
    );
    this.subscriptions.add(
      this.autosave$.pipe(debounceTime(AUTOSAVE_DELAY)).subscribe(() => {
        if (this.autoSave && this.dirty && this.saveState.status !== 'conflict') this.save();
      })
    );
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['path'] || changes['repositoryId']) {
      this.runStatus = null;
      this.load();
    }
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
  }

  get dirty(): boolean {
    const s = this.structure;
    if (!s) return false;
    return this.planPath !== s.plan || JSON.stringify(this.strip(this.sections)) !== JSON.stringify(this.strip(s.sections));
  }

  private strip(sections: Section[]) {
    return sections.map(s => ({ id: s.id, keyword: s.keyword, title: s.title || undefined, planStepId: s.planStepId || undefined, planFragmentId: s.planFragmentId || undefined, notes: s.notes || undefined, fromKey: s.fromKey, toKey: s.toKey }));
  }

  private payload() {
    return { repositoryId: this.repositoryId, path: this.path, plan: this.planPath, sections: this.sections };
  }

  get order(): string[] {
    return this.items.map(i => i.ownerKey);
  }

  load(): void {
    this.loading = true;
    this.error = '';
    this.workspace.getTestStructure(this.repositoryId, this.path).subscribe({
      next: s => {
        this.apply(s);
        this.saveState = { status: 'idle', path: s.path };
        this.preview$.next();
      },
      error: err => {
        this.loading = false;
        this.error = err?.error?.error ?? 'Failed to read the test structure.';
        this.cdr.detectChanges();
      }
    });
  }

  private apply(structure: TestStructure): void {
    this.structure = structure;
    this.items = structure.items.map(item => ({ key: item.key, ownerKey: item.key, kind: item.kind, data: item }));
    this.sections = structure.sections;
    this.loading = false;
    this.loadPlan(structure.plan);
    this.cdr.detectChanges();
  }

  private loadPlan(path: string | null): void {
    if (path && path === this.planPath && this.plan) return;
    this.planPath = path;
    this.plan = null;
    if (!path) return;
    this.workspace.getPlan(this.repositoryId, path).subscribe({
      next: file => {
        if (this.planPath === path) {
          this.plan = file.plan;
          this.cdr.detectChanges();
        }
      },
      error: () => this.toast(`Plan ${path} could not be loaded.`)
    });
  }

  onSections(sections: Section[]): void {
    this.sections = sections;
    this.edited();
  }

  onPlanPath(path: string | null): void {
    this.loadPlan(path);
    this.edited();
  }

  /** Any edit: refresh the live script and schedule an auto-save. */
  private edited(): void {
    this.preview$.next();
    if (this.saveState.status !== 'conflict') {
      this.saveState = { ...this.saveState, status: this.dirty ? 'pending' : 'saved' };
    }
    if (this.autoSave) this.autosave$.next();
  }

  toggleAutoSave(): void {
    this.autoSave = !this.autoSave;
    if (this.autoSave) this.autosave$.next();
  }

  revert(): void {
    if (!this.structure) return;
    this.apply(this.structure);
    this.saveState = { status: 'idle', path: this.structure.path };
    this.preview$.next();
  }

  /** Writes the sections; `force` skips the "changed on disk" check. */
  save(force = false): void {
    if (!this.structure || this.saveState.status === 'saving' || (!this.dirty && !force)) return;
    this.saveState = { ...this.saveState, status: 'saving' };
    this.workspace.saveTestStructure({ ...this.payload(), modifiedAt: force ? undefined : this.structure.modifiedAt }).subscribe({
      next: s => {
        const editedSince = JSON.stringify(this.strip(this.sections)) !== JSON.stringify(this.strip(s.sections)) || this.planPath !== s.plan;
        this.structure = s;
        if (!editedSince) this.apply(s);
        this.saveState = { status: editedSince ? 'pending' : 'saved', path: s.path, savedAt: new Date().toISOString() };
        if (editedSince && this.autoSave) this.autosave$.next();
        this.saved.emit(s);
        this.cdr.detectChanges();
      },
      error: err => {
        const conflict = err?.status === 409;
        this.saveState = {
          status: conflict ? 'conflict' : 'error',
          path: this.structure?.path,
          message: err?.error?.error ?? 'Failed to save sections.'
        };
        this.cdr.detectChanges();
      }
    });
  }

  overwrite(): void {
    if (window.confirm('The test file changed on disk. Overwrite it with your section edits?')) this.save(true);
  }

  reload(): void {
    this.load();
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && this.dirty) {
      event.preventDefault();
      this.save();
    }
  }

  openPlan(): void {
    if (this.planPath) this.router.navigate(['/repo', this.repositoryId], { queryParams: { path: this.planPath } });
  }

  planAssigned(): number {
    const ids = new Set(this.plan?.scenarios.flatMap(s => s.steps.map(p => p.id)) ?? []);
    return new Set(this.sections.filter(s => s.planStepId && ids.has(s.planStepId)).map(s => s.planStepId)).size;
  }

  planStepCount(): number {
    return this.plan?.scenarios.reduce((n, s) => n + s.steps.length, 0) ?? 0;
  }

  icon(item: StructureItem): string {
    if (item.kind === 'script') return 'terminal';
    if (item.kind === 'snippet') return 'code';
    if (item.kind === 'code') return 'notes';
    return STEP_ICONS[item.type ?? ''] ?? 'radio_button_unchecked';
  }

  label(item: StructureItem): string {
    switch (item.kind) {
      case 'script': return item.label || (item.ref ?? '').split('/').pop()?.replace(/\.py$/, '') || 'Script';
      case 'snippet': return item.label || 'Python snippet';
      case 'code': return 'Code';
      default: return item.type ?? 'step';
    }
  }

  preview(item: StructureItem): string {
    if (item.kind === 'script') return item.ref ?? '';
    return item.code.find(l => l.trim() !== '')?.trim() ?? '';
  }

  private toast(message: string): void {
    this.snackBar.open(message, 'Close', { duration: 3000 });
  }
}
