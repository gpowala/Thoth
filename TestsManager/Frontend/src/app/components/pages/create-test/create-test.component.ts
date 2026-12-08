import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { Observable, Subscription, map } from 'rxjs';
import { MatIconModule } from '@angular/material/icon';
import { Repository } from '../../../models/repository';
import { RepositoriesHttpService } from '../../../services/repositories-http-service';
import { Session } from '../../../models/session';
import { ClickEvent } from '../../../models/events/click-event';
import { KeypressEvent } from '../../../models/events/keypress-event';
import { AreaSelectEvent } from '../../../models/events/area-select-event';
import { ScrollEvent } from '../../../models/events/scroll-event';
import { InputEvent } from '../../../models/events/input-event';
import { NavigationEvent } from '../../../models/events/navigation-event';
import { IEvent } from '../../../models/events/event-interface';
import { RecordingSessionService } from '../../../services/recording-session-service';
import { WorkspaceHttpService } from '../../../services/workspace-http-service';
import { InsertSide, Plan, Section, StepInsert, TreeNode } from '../../../models/workspace';
import { SectionedItem, SectionedStepsComponent, StepFilter } from '../../../shared/sectioned-steps/sectioned-steps.component';
import { planOptions } from '../../../services/workspace-http-service';
import { LiveCodeComponent } from '../../../shared/live-code/live-code.component';
import { PlanPaneComponent, SectionRequest } from '../../../shared/plan-pane/plan-pane.component';
import { Range, assignFragment, assignPlanStep, newSectionId, placeSection } from '../../../shared/sections';
import { SaveIndicatorComponent } from '../../../shared/save-indicator/save-indicator.component';
import { TestRunComponent } from '../../../shared/test-run/test-run.component';
import { JobStatus } from '../../../models/python';
import { cardEnter, expandCollapse, fadeRise } from '../../../shared/animations';
import { TimelineItem, mergeTimeline } from '../../../shared/step-timeline';
import { FlowComponent } from '../../../shared/flow.component';
import { PickedInsert, StepInsertPickerComponent } from './step-insert-picker/step-insert-picker.component';

export enum TestCreationStatus {
  SESSION_SETUP = 'SESSION_SETUP',
  SESSION_CREATED = 'SESSION_CREATED',
  SESSION_STARTED = 'SESSION_STARTED',
  SESSION_STOPPED = 'SESSION_STOPPED'
}

@Component({
  selector: 'app-create-test',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatIconModule,
    StepInsertPickerComponent,
    SectionedStepsComponent,
    LiveCodeComponent,
    PlanPaneComponent,
    SaveIndicatorComponent,
    TestRunComponent,
    FlowComponent
  ],
  animations: [cardEnter, expandCollapse, fadeRise],
  templateUrl: './create-test.component.html',
  styleUrl: './create-test.component.css'
})
export class CreateTestComponent implements OnInit, AfterViewInit, OnDestroy {
  TestCreationStatus = TestCreationStatus;
  status: TestCreationStatus = TestCreationStatus.SESSION_SETUP;

  session: Session = new Session();
  processedEvents: IEvent[] = [];

  // Dotted flow connectors between the step cards.
  @ViewChild(FlowComponent) private flow?: FlowComponent;

  repositories: Repository[] = [];
  selectedRepositoryId: number | null = null;
  testName: string = '';
  testDescription: string = '';
  testFolder: string = '';
  testFolders: string[] = [];
  private repoChosenExplicitly = false;

  /** Recorded events interleaved with inserted scripts/snippets. */
  timeline: TimelineItem<IEvent>[] = [];
  /** Timeline items for the section editor; inserts belong to their anchor step. */
  sectionedItems: SectionedItem[] = [];
  stepFilter: StepFilter = 'all';
  readonly stepFilters: { id: StepFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'recorded', label: 'Recorded' },
    { id: 'sections', label: 'Sections' },
    { id: 'scripts', label: 'Scripts' }
  ];
  /** Plans of the session's repository and the loaded bound plan. */
  planChoices: { path: string; title: string }[] = [];
  plan: Plan | null = null;
  private loadedPlanPath: string | null = null;
  private plansForRepo: number | null = null;
  /** Setup form: plans of the selected repository. */
  testPlans: { path: string; title: string }[] = [];
  testPlanPath: string | null = null;
  picker: {
    side: InsertSide;
    anchorEventId?: string;
    relativeToInsertId?: string;
    anchorLabel: string;
    busy: boolean;
    error: string;
  } | null = null;

  linkCopied = false;
  private linkCopiedTimeout: ReturnType<typeof setTimeout> | null = null;

  // Steps of a freshly opened session cascade in; live inserts appear immediately.
  private staggerSteps = false;
  private staggerTimeout: ReturnType<typeof setTimeout> | null = null;

  private guid: string | null = null;
  private subscriptions = new Subscription();

  constructor(
    private repositoryHttpService: RepositoriesHttpService,
    private recordingSessionService: RecordingSessionService,
    private workspaceHttpService: WorkspaceHttpService,
    private route: ActivatedRoute,
    private router: Router,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit(): void {
    this.getRepositories();

    // Deep link from the Tests view: /create-test?repo=<id>&folder=<path>
    this.subscriptions.add(
      this.route.queryParamMap.subscribe(params => {
        const repoId = Number(params.get('repo'));
        if (repoId) {
          this.repoChosenExplicitly = true;
          this.selectedRepositoryId = repoId;
          this.testFolder = params.get('folder') ?? '';
          this.testPlanPath = params.get('plan');
          this.onRepositoryChange();
        }
      })
    );

    this.subscriptions.add(
      this.route.paramMap.subscribe(params => {
        const guid = params.get('guid');
        if (guid !== this.guid) {
          this.generatedScript = null;
          this.bundlePath = null;
          this.generatedTestPath = null;
          this.picker = null;
        }
        this.guid = guid;
        this.startStepStagger();
        this.syncFromStore();
      })
    );

    // React to live updates (session linked, new events, ...) from the store.
    this.subscriptions.add(
      this.recordingSessionService.sessions$.subscribe(() => this.syncFromStore())
    );
  }

  ngAfterViewInit(): void {
    this.scheduleFlowUpdate();
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
    if (this.linkCopiedTimeout) {
      clearTimeout(this.linkCopiedTimeout);
    }
    if (this.staggerTimeout) {
      clearTimeout(this.staggerTimeout);
    }
  }

  getRepositories(): void {
    this.repositoryHttpService.getRepositories().subscribe({
      next: (repos: Repository[]) => {
        this.repositories = repos;
        // Default to the only repository so recordings land in a repo by default.
        if (this.selectedRepositoryId === null && repos.length === 1 && !this.repoChosenExplicitly) {
          this.selectedRepositoryId = repos[0].id;
          this.onRepositoryChange();
        }
        this.cdr.detectChanges();
      },
      error: (error) => {
        console.error('Error fetching repositories:', error);
      }
    });
  }

  /** Existing test folders of the selected repository (suggestions for the folder field). */
  onRepositoryChange(): void {
    this.testFolders = [];
    this.testPlans = [];
    const repoId = this.selectedRepositoryId;
    if (repoId === null) return;
    this.workspaceHttpService.getTree(repoId).subscribe({
      next: tree => {
        if (this.selectedRepositoryId !== repoId) return;
        const root = tree.tests?.path ?? 'tests';
        const folders: string[] = [];
        const visit = (node?: TreeNode) => {
          if (!node) return;
          if (node.type === 'folder' && node.path !== root) folders.push(node.path.slice(root.length + 1));
          node.children?.forEach(visit);
        };
        visit(tree.tests);
        this.testFolders = folders;
        this.testPlans = planOptions(tree);
        if (this.testPlanPath && !this.testPlans.some(p => p.path === this.testPlanPath)) this.testPlanPath = null;
        this.cdr.detectChanges();
      },
      error: () => (this.testFolders = [])
    });
  }

  /** Preview of the generated file name (mirrors the backend slug). */
  testFileStem(): string {
    const slug = (this.testName || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return slug || 'recorded_test';
  }

  createRecordingSession(): void {
    const repository = this.repositories.find(r => r.id === this.selectedRepositoryId);
    this.recordingSessionService.createRecordingSession({
      name: this.testName,
      description: this.testDescription,
      repositoryId: repository?.id ?? null,
      repositoryName: repository?.name ?? '',
      folder: repository ? this.testFolder.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : ''
    }).subscribe({
      next: (session: Session) => {
        const planPath = repository ? this.testPlanPath : null;
        this.testName = '';
        this.testDescription = '';
        this.testFolder = '';
        this.testPlanPath = null;
        if (planPath) {
          this.recordingSessionService.setStructure(session, [], planPath).subscribe({
            error: (error) => console.error('Error binding plan:', error)
          });
        }
        this.router.navigate(['/create-test', session.guid]);
      },
      error: (error) => console.error('Error creating session:', error)
    });
  }

  // ---------------------------------------------------------------------------
  // Inserted steps (repository scripts / inline snippets)
  // ---------------------------------------------------------------------------

  itemKey(item: TimelineItem<IEvent>): string {
    return item.kind === 'event' ? `e:${item.event.id}` : `i:${item.insert.id}`;
  }

  scriptTitle(path?: string): string {
    return (path ?? '').split('/').pop()?.replace(/\.py$/i, '') || 'Script';
  }

  openPicker(side: InsertSide, event: IEvent | null, relativeTo?: StepInsert): void {
    let anchorLabel: string;
    if (relativeTo) {
      anchorLabel = relativeTo.label || (relativeTo.kind === 'script' ? this.scriptTitle(relativeTo.scriptPath) : 'Python snippet');
    } else {
      const n = this.processedEvents.findIndex(e => e.id === event?.id) + 1;
      anchorLabel = `step ${n} · ${this.eventTitle(event)}`;
    }
    this.picker = {
      side,
      anchorEventId: relativeTo ? undefined : event?.id,
      relativeToInsertId: relativeTo?.id,
      anchorLabel,
      busy: false,
      error: ''
    };
  }

  closePicker(): void {
    if (!this.picker?.busy) this.picker = null;
  }

  submitInsert(picked: PickedInsert): void {
    const picker = this.picker;
    if (!picker) return;
    picker.busy = true;
    picker.error = '';
    this.recordingSessionService.addInsert(this.session, {
      ...picked,
      side: picker.side,
      anchorEventId: picker.anchorEventId,
      relativeToInsertId: picker.relativeToInsertId
    }).subscribe({
      next: () => {
        this.picker = null;
        this.cdr.detectChanges();
      },
      error: (err) => {
        picker.busy = false;
        picker.error = err?.error?.error ?? 'Failed to insert step.';
        this.cdr.detectChanges();
      }
    });
  }

  removeInsert(insert: StepInsert): void {
    this.recordingSessionService.removeInsert(this.session, insert.id).subscribe({
      error: (error) => console.error('Error removing inserted step:', error)
    });
  }

  // ---------------------------------------------------------------------------
  // Sections + plan binding (persisted on the backend session, emitted as # thoth: comments)
  // ---------------------------------------------------------------------------

  setFilter(filter: StepFilter): void {
    this.stepFilter = filter;
    this.scheduleFlowUpdate();
  }

  filterCount(filter: StepFilter): number {
    switch (filter) {
      case 'recorded': return this.processedEvents.length;
      case 'scripts': return this.session.status.inserts?.length ?? 0;
      case 'sections': return this.session.status.sections?.length ?? 0;
      default: return this.sectionedItems.length;
    }
  }

  // ---------------------------------------------------------------------------
  // Plan pane (right): sections from narrative selections / Gherkin steps
  // ---------------------------------------------------------------------------

  @ViewChild(SectionedStepsComponent) stepsView?: SectionedStepsComponent;
  /** Selected recorded steps (positions in the steps view's order). */
  stepSelection: Range | null = null;

  /** Keys section ranges refer to (same order as the steps view). */
  get sectionOrder(): string[] {
    return [...new Set(this.sectionedItems.map(i => i.ownerKey))];
  }

  get showPane(): boolean {
    return !!this.session.guid && !!this.session.repositoryId && this.status !== TestCreationStatus.SESSION_SETUP;
  }

  onSectionRequest(request: SectionRequest): void {
    const range = this.stepSelection;
    const order = this.sectionOrder;
    if (!range) return;
    const sections = this.session.status.sections;
    const next = request.planStepId
      ? assignPlanStep(order, sections, { id: request.planStepId, keyword: request.keyword, text: request.title }, range)
      : request.planFragmentId
        ? assignFragment(order, sections, { id: request.planFragmentId, quote: request.title }, range, request.keyword)
        : placeSection(order, sections, { id: newSectionId(), keyword: request.keyword, title: request.title }, range);
    this.saveStructure(next.map(s => (s.planFragmentId === request.planFragmentId && request.planFragmentId ? { ...s, keyword: request.keyword, title: request.title } : s)), this.session.status.planPath);
    this.stepsView?.clearSelection();
  }

  onPlanCreated(option: { path: string; title: string }): void {
    if (!this.planChoices.some(p => p.path === option.path)) this.planChoices = [...this.planChoices, option];
  }

  saveStructure(sections: Section[], planPath: string | null): void {
    this.recordingSessionService.setStructure(this.session, sections, planPath).subscribe({
      error: (error) => console.error('Error saving sections:', error)
    });
    this.scheduleFlowUpdate();
  }

  /** Loads the repository's plan list once and the bound plan whenever it changes. */
  private syncPlans(session: Session): void {
    const repoId = session.repositoryId;
    if (repoId && this.plansForRepo !== repoId) {
      this.plansForRepo = repoId;
      this.workspaceHttpService.getTree(repoId).subscribe({
        next: tree => {
          this.planChoices = planOptions(tree);
          this.cdr.detectChanges();
        }
      });
    }
    const planPath = session.status.planPath;
    if (planPath === this.loadedPlanPath) return;
    this.loadedPlanPath = planPath;
    this.plan = null;
    if (planPath && repoId) {
      this.workspaceHttpService.getPlan(repoId, planPath).subscribe({
        next: file => {
          if (this.loadedPlanPath === planPath) {
            this.plan = file.plan;
            this.cdr.detectChanges();
          }
        },
        error: (error) => console.error('Error loading plan:', error)
      });
    }
  }

  openGeneratedTest(): void {
    const path = this.generatedTestPath ?? this.session.status.save?.path;
    if (!this.session.repositoryId || !path) return;
    this.router.navigate(['/repo', this.session.repositoryId], { queryParams: { path } });
  }

  /** Human-readable step title per event type. */
  eventTitle(event: any): string {
    switch (event.type) {
      case 'click': return 'Click';
      case 'keypress': return 'Keypress';
      case 'area-select': return 'Visual assertion';
      case 'scroll': return 'Scroll';
      case 'input': return this.inputTitle(event);
      case 'navigation': return event.navType === 'initial' ? 'Open page' : 'Navigation';
      default: return event.type;
    }
  }

  private inputTitle(event: any): string {
    switch (event.controlType) {
      case 'select': return 'Select option';
      case 'checkbox': return 'Checkbox';
      case 'radio': return 'Radio';
      default: return 'Text input';
    }
  }

  /** DOM/visual classification for the hover badge (null when the event carries none). */
  eventModality(event: any): string | null {
    return event.targetKind ?? null;
  }

  /**
   * A display-friendly view of the full captured envelope, shown on hover.
   * Heavy base64 image blobs are omitted; everything else (coordinates,
   * classifier, selectors, geometry) is surfaced so Phase 0 capture is verifiable.
   */
  eventEnvelope(event: any): any {
    const base: any = { type: event.type, id: event.id, timestamp: event.timestamp };
    switch (event.type) {
      case 'click':
        return {
          ...base,
          coordinates: { x: event.x, y: event.y },
          targetKind: event.targetKind ?? null,
          tag: event.tag ?? null,
          selectors: event.selectors ?? null,
          boundingRect: event.boundingRect ?? null
        };
      case 'keypress':
        return { ...base, keys: event.keys };
      case 'area-select':
        return {
          ...base,
          targetKind: event.targetKind ?? null,
          rect: { top: event.top, bottom: event.bottom, left: event.left, right: event.right }
        };
      case 'scroll':
        return { ...base, targetKind: event.targetKind ?? null, scroll: { x: event.x, y: event.y } };
      case 'input':
        return {
          ...base,
          controlType: event.controlType,
          value: event.value,
          checked: event.checked,
          selectedText: event.selectedText ?? null,
          targetKind: event.targetKind ?? null,
          tag: event.tag ?? null,
          selectors: event.selectors ?? null
        };
      case 'navigation':
        return { ...base, url: event.url, navType: event.navType };
      default:
        return base;
    }
  }

  /** Explicit generation (no-repository bundle); repository-bound tests auto-save. */
  generatedScript: string | null = null;
  bundlePath: string | null = null;
  generatedTestPath: string | null = null;

  generateScript(): void {
    if (!this.session.guid) {
      return;
    }
    this.recordingSessionService.generateScript(this.session.guid).subscribe({
      next: (result) => {
        this.generatedScript = result.script;
        this.bundlePath = result.bundlePath ?? null;
        this.generatedTestPath = result.testPath ?? null;
        this.setTab('code');
        this.cdr.detectChanges();
      },
      error: (error) => console.error('Error generating script:', error)
    });
  }

  saveNow(force: boolean): void {
    if (force && !window.confirm('The test file was changed outside this session. Overwrite it with the recorded test?')) return;
    this.recordingSessionService.saveNow(this.session, force).subscribe({
      error: (error) => console.error('Error saving test:', error)
    });
  }

  // ---------------------------------------------------------------------------
  // Run (repository-bound sessions): save the live test, then run it with pytest
  // ---------------------------------------------------------------------------

  runStatus: JobStatus | null = null;
  @ViewChild(TestRunComponent) private testRun?: TestRunComponent;

  /** Flushes the debounced auto-save so the run uses the current recording. */
  readonly prepareRun = (): Observable<string | null> =>
    this.recordingSessionService.saveNow(this.session, false).pipe(
      map(state => {
        if (state.status !== 'saved' || !state.path) {
          throw new Error(state.status === 'conflict'
            ? 'The test file changed on disk — overwrite or reload it before running.'
            : state.message || 'The test could not be saved.');
        }
        return state.path;
      })
    );

  runTest(): void {
    this.setTab('run');
    this.cdr.detectChanges();
    this.testRun?.run();
  }

  // ---------------------------------------------------------------------------
  // Tabs: Steps | Code | Plan | Run
  // ---------------------------------------------------------------------------

  activeTab: 'steps' | 'code' | 'run' = 'steps';
  /** Code changed while another tab was open. */
  unseenCode = false;
  private seenCodeVersion = 0;

  setTab(tab: 'steps' | 'code' | 'run'): void {
    this.activeTab = tab;
    if (tab === 'code') {
      this.unseenCode = false;
      this.seenCodeVersion = this.session.status.code?.version ?? 0;
    }
    if (tab === 'steps') this.scheduleFlowUpdate();
  }

  private trackUnseenCode(): void {
    const version = this.session.status.code?.version ?? 0;
    if (this.activeTab === 'code') this.seenCodeVersion = version;
    else if (version > this.seenCodeVersion && this.seenCodeVersion > 0) this.unseenCode = true;
    else if (!this.seenCodeVersion) this.seenCodeVersion = version;
  }

  /** Recorded event ids in display order (section ranges refer to these). */
  get eventOrder(): string[] {
    return this.processedEvents.map(e => e.id);
  }

  planStepCount(): number {
    return this.plan?.scenarios.reduce((n, s) => n + s.steps.length, 0) ?? 0;
  }

  planAssigned(): number {
    const ids = new Set(this.plan?.scenarios.flatMap(s => s.steps.map(p => p.id)) ?? []);
    return new Set(this.session.status.sections.filter(s => s.planStepId && ids.has(s.planStepId)).map(s => s.planStepId)).size;
  }

  openPlan(): void {
    if (!this.session.repositoryId || !this.session.status.planPath) return;
    this.router.navigate(['/repo', this.session.repositoryId], { queryParams: { path: this.session.status.planPath } });
  }

  stopSession(): void {
    if (!this.session.guid) {
      return;
    }
    this.recordingSessionService.stopRecordingSession(this.session).subscribe({
      error: (error) => console.error('Error stopping session:', error)
    });
  }

  async copyLink(input: HTMLInputElement): Promise<void> {
    const url = this.session.url ?? '';
    if (!url) {
      return;
    }

    let copied = false;
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
    } catch {
      // Fallback for non-secure contexts / older engines.
      input.focus();
      input.select();
      copied = document.execCommand('copy');
      input.setSelectionRange(0, 0);
      input.blur();
    }

    if (!copied) {
      return;
    }

    this.linkCopied = true;
    if (this.linkCopiedTimeout) {
      clearTimeout(this.linkCopiedTimeout);
    }
    this.linkCopiedTimeout = setTimeout(() => {
      this.linkCopied = false;
      this.linkCopiedTimeout = null;
      this.cdr.detectChanges();
    }, 2000);
    this.cdr.detectChanges();
  }

  private syncFromStore(): void {
    if (!this.guid) {
      this.status = TestCreationStatus.SESSION_SETUP;
      this.session = new Session();
      this.processedEvents = [];
      this.timeline = [];
      this.sectionedItems = [];
      this.cdr.detectChanges();
      return;
    }

    const session = this.recordingSessionService.getSession(this.guid);
    if (!session) {
      // Session is unknown (e.g. after a full page reload cleared the store).
      this.router.navigate(['/create-test']);
      return;
    }

    this.session = session;
    this.status = this.deriveStatus(session);
    this.processSessionEvents(session);
    this.timeline = mergeTimeline(this.processedEvents, session.status.inserts ?? []);
    this.sectionedItems = this.timeline.map((item, index) => item.kind === 'event'
      ? { key: `e:${item.event.id}`, ownerKey: item.event.id, kind: 'step' as const, data: { item, index } }
      : { key: `i:${item.insert.id}`, ownerKey: this.processedEvents.some(e => e.id === item.insert.anchorEventId) ? item.insert.anchorEventId : `orphan:${item.insert.id}`, kind: item.insert.kind, data: { item, index } });
    this.syncPlans(session);
    this.trackUnseenCode();
    this.cdr.detectChanges();
    this.scheduleFlowUpdate();
  }

  stepDelay(index: number): number {
    return this.staggerSteps ? Math.min(index, 12) * 40 : 0;
  }

  private startStepStagger(): void {
    this.staggerSteps = true;
    if (this.staggerTimeout) {
      clearTimeout(this.staggerTimeout);
    }
    this.staggerTimeout = setTimeout(() => {
      this.staggerSteps = false;
      this.staggerTimeout = null;
    }, 800);
  }

  scheduleFlowUpdate(): void {
    this.flow?.schedule();
  }

  private deriveStatus(session: Session): TestCreationStatus {
    if (session.status.isActive) {
      return TestCreationStatus.SESSION_STARTED;
    }
    if (session.hasBeenActive) {
      return TestCreationStatus.SESSION_STOPPED;
    }
    return TestCreationStatus.SESSION_CREATED;
  }

  private processSessionEvents(session: Session): void {
    if (!session.guid || session.status.events.length === 0) {
      this.processedEvents = [];
      return;
    }

    // Keypress grouping now happens on the backend (typing bursts arrive as a
    // single, already-merged keypress event), so mapping is a straight pass.
    const mappedEvents = session.status.events.map((event: any) => {
      const data = JSON.parse(event.data);
      switch (event.type) {
        case 'click':
          return new ClickEvent(event.id, event.timestamp, data.x, data.y, data.fullClickViewFilepath, data.minTrimmedClickViewFilepath, data.maxTrimmedClickViewFilepath, data.fullClickViewBase64, data.minTrimmedClickViewBase64, data.maxTrimmedClickViewBase64, data.targetKind, data.selectors, data.boundingRect, data.tag);
        case 'keypress':
          return new KeypressEvent(event.id, event.timestamp, data.keys);
        case 'area-select':
          return new AreaSelectEvent(event.id, event.timestamp, data.top, data.bottom, data.left, data.right, data.areaSelectViewFilepath, data.areaSelectViewBase64, data.fullViewFilepath, data.fullViewBase64, data.targetKind);
        case 'scroll':
          return new ScrollEvent(event.id, event.timestamp, data.x, data.y, data.targetKind, data.fullViewBase64);
        case 'input':
          return new InputEvent(event.id, event.timestamp, data.controlType, data.value, data.checked, data.selectedText, data.targetKind, data.selectors, data.tag, data.fullViewBase64);
        case 'navigation':
          return new NavigationEvent(event.id, event.timestamp, data.url, data.navType, data.fullViewBase64);
        default:
          throw new Error(`Unknown event type: ${event.type}`);
      }
    });

    // Order by client capture time (timestamps are ISO strings from the backend).
    mappedEvents.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    this.processedEvents = mappedEvents;
  }
}
