import { ChangeDetectorRef, Component, ElementRef, HostListener, OnDestroy, OnInit, ViewChild, inject } from '@angular/core';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Subscription, combineLatest } from 'rxjs';
import { RepositoryTree, TreeNode, WorkspaceFile, WorkspaceSection } from '../../../models/workspace';
import { WorkspaceHttpService, planOptions } from '../../../services/workspace-http-service';
import { contentSwap, expandCollapse, fadeRise } from '../../../shared/animations';
import { CodeViewComponent } from '../../../shared/code-view.component';
import { DataTableCellDirective, DataTableColumn, DataTableComponent } from '../../../shared/data-table/data-table.component';
import { PlanEditorComponent } from './plan-editor/plan-editor.component';
import { TestStructureComponent } from './test-structure/test-structure.component';

type ItemSection = WorkspaceSection;

interface Selection {
  repoId: number;
  /** null = the repository node itself. */
  node: TreeNode | null;
  section: ItemSection | null;
}

type DialogMode = 'new-script' | 'new-plan' | 'new-folder' | 'move' | 'delete';

interface DialogState {
  mode: DialogMode;
  repoId: number;
  section: ItemSection;
  /** Folder for new items, item for move/delete. */
  node: TreeNode;
  name: string;
  description: string;
  /** New plan: the plan text (a text-only plan when given). */
  narrative: string;
  target: string;
  error: string;
  busy: boolean;
}

const STEP_ICONS: Record<string, string> = {
  navigation: 'language',
  click: 'ads_click',
  fill: 'edit_note',
  input: 'edit_note',
  keypress: 'keyboard',
  scroll: 'swap_vert',
  'area-select': 'crop_free'
};

/** A piece of a tree label; `m` marks the part matching the search query. */
export interface LabelPart { t: string; m: boolean; }

/** Splits `text` around case-insensitive occurrences of `query` (for highlighting). */
export function highlightParts(text: string, query: string): LabelPart[] {
  const q = query.trim().toLowerCase();
  if (!q) return [{ t: text, m: false }];
  const parts: LabelPart[] = [];
  const lower = text.toLowerCase();
  let at = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, at)) {
    if (i > at) parts.push({ t: text.slice(at, i), m: false });
    parts.push({ t: text.slice(i, i + q.length), m: true });
    at = i + q.length;
  }
  if (at < text.length) parts.push({ t: text.slice(at), m: false });
  return parts;
}

/**
 * One repository's workspace (routed as /repo/:repoId?path=...): a full-height
 * pane with search + Tests / Scripts / Plans tree, and the selected item's detail.
 */
@Component({
  selector: 'app-workspace',
  standalone: true,
  imports: [DatePipe, NgTemplateOutlet, FormsModule, MatIconModule, CodeViewComponent, DataTableComponent, DataTableCellDirective, PlanEditorComponent, TestStructureComponent],
  templateUrl: './workspace.component.html',
  styleUrl: './workspace.component.css',
  animations: [expandCollapse, contentSwap, fadeRise]
})
export class WorkspaceComponent implements OnInit, OnDestroy {
  repoId = 0;
  /** The repository's scan (single entry; tree helpers stay keyed by repo id). */
  repos: RepositoryTree[] = [];
  loading = true;
  loadError: string | null = null;
  query = '';
  readonly sections: ItemSection[] = ['tests', 'scripts', 'plans'];

  @ViewChild('searchInput') private searchInput?: ElementRef<HTMLInputElement>;

  /** Section of the current selection (defaults new items / empty texts to Tests). */
  get section(): ItemSection {
    return this.selection?.section ?? 'tests';
  }

  get repo(): RepositoryTree | undefined {
    return this.repos[0];
  }

  selection: Selection | null = null;
  file: WorkspaceFile | null = null;
  fileLoading = false;

  // Script editor
  editName = '';
  editDescription = '';
  editBody = '';
  saving = false;

  dialog: DialogState | null = null;

  readonly folderColumns: DataTableColumn<TreeNode>[] = [
    { key: 'name', label: 'Name', sortable: true, value: n => n.title || n.name },
    { key: 'type', label: 'Type', sortable: true, width: '96px', cellClass: 'dt-cell-muted' },
    { key: 'info', label: 'Details', cellClass: 'dt-cell-muted', value: n => this.nodeInfo(n) },
    { key: 'modifiedAt', label: 'Modified', sortable: true, width: '170px', cellClass: 'dt-cell-muted' }
  ];
  readonly trackNode = (n: TreeNode) => n.path;

  private expanded = new Set<string>();

  readonly meta: Record<ItemSection, { title: string; subtitle: string; icon: string; item: 'test' | 'script' | 'plan'; a: string; empty: string; folder: string }> = {
    tests: { title: 'Tests', subtitle: 'Recorded tests detected in each repository\u2019s thot/ folder.', icon: 'fact_check', item: 'test', a: 'a test', empty: 'No tests yet', folder: 'Tests folder' },
    scripts: { title: 'Scripts', subtitle: 'Reusable Python scripts you can insert before or after recorded steps.', icon: 'terminal', item: 'script', a: 'a script', empty: 'No scripts yet', folder: 'Scripts folder' },
    plans: { title: 'Plans', subtitle: 'Gherkin-like test plans; bind their steps to sections of recorded tests.', icon: 'event_note', item: 'plan', a: 'a plan', empty: 'No plans yet', folder: 'Plans folder' }
  };
  @ViewChild(PlanEditorComponent) private planEditor?: PlanEditorComponent;
  @ViewChild(TestStructureComponent) private testStructure?: TestStructureComponent;

  rootOf(repo: RepositoryTree, section: ItemSection): TreeNode | undefined {
    return section === 'tests' ? repo.tests : section === 'scripts' ? repo.scripts : repo.plans;
  }

  /** Plan options of the selected repository (for binding tests to plans). */
  get planChoices(): { path: string; title: string }[] {
    return planOptions(this.selectedRepo);
  }

  /** Plan step / fragment id → tests whose sections bind it, for the selected plan. */
  get planUsage(): Record<string, string[]> {
    const plan = this.selection?.node;
    const usage: Record<string, string[]> = {};
    if (!plan || plan.type !== 'plan') return usage;
    const visit = (node?: TreeNode) => {
      if (!node) return;
      if (node.type === 'test' && node.plan === plan.path) {
        [...new Set([...(node.planSteps ?? []), ...(node.planFragments ?? [])])].forEach(id => (usage[id] = [...(usage[id] ?? []), node.path]));
      }
      node.children?.forEach(visit);
    };
    visit(this.selectedRepo?.tests);
    return usage;
  }

  onChildSaved(): void {
    const sel = this.selection;
    this.load();
    if (sel?.node?.type === 'test') this.loadFile(sel.repoId, sel.node.path);
  }
  private initialized = false;
  private pendingSelect: { repoId: number; path: string } | null = null;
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
      combineLatest([this.route.paramMap, this.route.queryParamMap]).subscribe(([params, query]) => {
        const repoId = Number(params.get('repoId'));
        if (repoId !== this.repoId) {
          // Another repository: fresh tree state.
          this.repoId = repoId;
          this.repos = [];
          this.selection = null;
          this.file = null;
          this.query = '';
          this.expanded.clear();
          this.initialized = false;
          this.loadError = null;
          this.load();
        }
        const path = query.get('path');
        if (path) {
          if (this.selection?.node?.path !== path) {
            this.pendingSelect = { repoId, path };
            this.applyPendingSelect();
          }
        } else if (this.selection) {
          this.pendingSelect = null;
          this.selection = null;
          this.file = null;
        }
      })
    );
  }

  /** "/" focuses the tree search (unless typing somewhere else). */
  @HostListener('document:keydown', ['$event'])
  onDocumentKeydown(event: KeyboardEvent): void {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || this.dialog) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    event.preventDefault();
    this.searchInput?.nativeElement.focus();
    this.searchInput?.nativeElement.select();
  }

  onSearchKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.query) this.query = '';
      else this.searchInput?.nativeElement.blur();
      event.stopPropagation();
    }
  }

  parts(text: string): LabelPart[] {
    return highlightParts(text, this.query);
  }

  /** Sections shown in the tree: all of them, or only those with matches while searching. */
  get visibleSections(): ItemSection[] {
    const repo = this.repo;
    if (!repo) return [];
    if (!this.query.trim()) return this.sections;
    return this.sections.filter(s => (this.sectionNode(repo, s)?.children?.length ?? 0) > 0);
  }

  /** Items (not folders) left by the current search. */
  matchCount(node: TreeNode | undefined): number {
    if (!node) return 0;
    return (node.type !== 'folder' ? 1 : 0) + (node.children ?? []).reduce((n, c) => n + this.matchCount(c), 0);
  }

  get totalMatches(): number {
    const repo = this.repo;
    return repo ? this.sections.reduce((n, s) => n + this.matchCount(this.sectionNode(repo, s)), 0) : 0;
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
  }

  // ---------------------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------------------

  load(): void {
    const repoId = this.repoId;
    if (!repoId) return;
    this.loading = true;
    this.workspace.getTree(repoId).subscribe({
      next: tree => {
        if (repoId !== this.repoId) return;
        this.repos = [tree];
        this.loading = false;
        this.loadError = null;
        if (!this.initialized) {
          this.initialized = true;
          this.sections.forEach(s => this.expanded.add(this.sectionKey(repoId, s)));
          // Open the test folders so recorded tests are visible right away.
          const visit = (node?: TreeNode) => {
            if (!node || node.type !== 'folder') return;
            this.expanded.add(this.nodeKey(repoId, node));
            node.children?.forEach(visit);
          };
          tree.tests?.children?.forEach(visit);
        }
        this.refreshSelection();
        this.applyPendingSelect();
        this.cdr.detectChanges();
      },
      error: err => {
        if (repoId !== this.repoId) return;
        this.loading = false;
        this.loadError = err?.status === 404 ? 'This repository is no longer registered.' : err?.error?.error ?? 'Failed to load the repository.';
        this.cdr.detectChanges();
      }
    });
  }

  /** Re-binds the selection to the freshly scanned node (or drops it if gone). */
  private refreshSelection(): void {
    if (!this.selection?.node || !this.selection.section) return;
    const fresh = this.findNode(this.selection.repoId, this.selection.node.path);
    if (fresh) {
      this.selection = { ...this.selection, node: fresh };
    } else {
      this.selection = null;
      this.file = null;
    }
  }

  private applyPendingSelect(): void {
    if (!this.pendingSelect || this.repos.length === 0) return;
    const { repoId, path } = this.pendingSelect;
    const node = this.findNode(repoId, path);
    if (!node) return;
    this.pendingSelect = null;
    this.revealPath(repoId, path);
    this.select(repoId, node, this.sectionOf(repoId, path));
  }

  // ---------------------------------------------------------------------------
  // Tree helpers
  // ---------------------------------------------------------------------------

  repoKey = (repoId: number) => `r:${repoId}`;
  sectionKey = (repoId: number, section: string) => `s:${repoId}:${section}`;
  nodeKey = (repoId: number, node: TreeNode) => `n:${repoId}:${node.path}`;

  isOpen(key: string): boolean {
    return this.query.trim().length > 0 || this.expanded.has(key);
  }

  toggle(key: string): void {
    this.expanded.has(key) ? this.expanded.delete(key) : this.expanded.add(key);
  }

  sectionNode(repo: RepositoryTree, section: ItemSection): TreeNode | undefined {
    const root = this.rootOf(repo, section);
    if (!root) return undefined;
    if (!this.query.trim()) return root;
    const children = (root.children ?? []).map(c => this.filtered(c, root.path)).filter((c): c is TreeNode => !!c);
    return { ...root, children };
  }

  /**
   * Search filter: an item matches by title, file name or path within its section
   * (e.g. "checkout/pay"). Matching folders keep all their content; other folders keep
   * only the branches leading to matches (shown expanded while searching).
   */
  private filtered(node: TreeNode, rootPath: string): TreeNode | null {
    const q = this.query.trim().toLowerCase();
    const rel = node.path.startsWith(rootPath + '/') ? node.path.slice(rootPath.length + 1) : node.path;
    const matches = [node.title, node.name, rel].some(v => !!v && v.toLowerCase().includes(q));
    if (node.type !== 'folder') return matches ? node : null;
    if ((node.title || node.name).toLowerCase().includes(q)) return node;
    const children = (node.children ?? []).map(c => this.filtered(c, rootPath)).filter((c): c is TreeNode => !!c);
    return children.length ? { ...node, children } : null;
  }

  private findNode(repoId: number, path: string): TreeNode | null {
    const repo = this.repos.find(r => r.repository.id === repoId);
    let hit: TreeNode | null = null;
    const visit = (node?: TreeNode) => {
      if (!node || hit) return;
      if (node.path === path) hit = node;
      node.children?.forEach(visit);
    };
    visit(repo?.tests);
    visit(repo?.scripts);
    visit(repo?.plans);
    return hit;
  }

  sectionOf(repoId: number, path: string): ItemSection {
    const repo = this.repos.find(r => r.repository.id === repoId);
    const within = (root?: string) => !!root && (path === root || path.startsWith(root + '/'));
    if (within(repo?.scripts?.path ?? 'scripts')) return 'scripts';
    if (within(repo?.plans?.path ?? 'plans')) return 'plans';
    return 'tests';
  }

  private revealPath(repoId: number, path: string): void {
    this.expanded.add(this.repoKey(repoId));
    this.expanded.add(this.sectionKey(repoId, this.sectionOf(repoId, path)));
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      this.expanded.add(`n:${repoId}:${parts.slice(0, i).join('/')}`);
    }
  }

  count(node: TreeNode | undefined, type: 'test' | 'script' | 'plan'): number {
    if (!node) return 0;
    return (node.type === type ? 1 : 0) + (node.children ?? []).reduce((sum, c) => sum + this.count(c, type), 0);
  }

  nodeIcon(node: TreeNode, open: boolean): string {
    switch (node.type) {
      case 'folder': return open ? 'folder_open' : 'folder';
      case 'test': return 'fact_check';
      case 'script': return 'terminal';
      case 'plan': return 'event_note';
      default: return 'description';
    }
  }

  nodeInfo(node: TreeNode): string {
    switch (node.type) {
      case 'test': return `${node.steps?.length ?? 0} steps` + (node.scriptRefs?.length ? ` · ${node.scriptRefs.length} scripts` : '');
      case 'script': return node.usedBy?.length ? `used by ${node.usedBy.length}` : 'unused';
      case 'plan': return `${node.stepCount ?? 0} steps` + (node.usedBy?.length ? ` · used by ${node.usedBy.length}` : '');
      case 'folder': return `${node.children?.length ?? 0} items`;
      default: return 'not a Thoth file';
    }
  }

  stepIcon(type: string): string {
    return STEP_ICONS[type] ?? 'radio_button_unchecked';
  }

  stepSummary(steps: string[] = []): { type: string; count: number }[] {
    const counts = new Map<string, number>();
    steps.forEach(s => counts.set(s, (counts.get(s) ?? 0) + 1));
    return Array.from(counts, ([type, count]) => ({ type, count }));
  }

  // ---------------------------------------------------------------------------
  // Selection + detail
  // ---------------------------------------------------------------------------

  isSelected(repoId: number, node: TreeNode | null): boolean {
    return !!this.selection && this.selection.repoId === repoId && (this.selection.node?.path ?? null) === (node?.path ?? null);
  }

  get selectionKey(): string {
    return this.selection ? `${this.selection.repoId}:${this.selection.node?.path ?? ''}` : '';
  }

  get selectedRepo(): RepositoryTree | undefined {
    return this.repos.find(r => r.repository.id === this.selection?.repoId);
  }

  selectRepo(repo: RepositoryTree): void {
    if (!this.confirmDiscard()) return;
    this.selection = { repoId: repo.repository.id, node: null, section: null };
    this.file = null;
  }

  onRowClick(repoId: number, node: TreeNode, section: ItemSection): void {
    if (node.type === 'folder') {
      this.toggle(this.nodeKey(repoId, node));
    }
    this.select(repoId, node, section);
  }

  select(repoId: number, node: TreeNode, section: ItemSection): void {
    if (this.isSelected(repoId, node)) return;
    if (!this.confirmDiscard()) return;
    this.selection = { repoId, node, section };
    this.file = null;
    if (node.type !== 'folder') {
      this.loadFile(repoId, node.path);
    }
    // Reflect the selection in the URL so reload / back / forward restore it.
    if (this.route.snapshot.queryParamMap.get('path') !== node.path) {
      this.router.navigate([], { relativeTo: this.route, queryParams: { path: node.path } });
    }
    this.cdr.detectChanges();
  }

  /** Back to the repository overview. */
  clearSelection(): void {
    if (!this.selection || !this.confirmDiscard()) return;
    this.selection = null;
    this.file = null;
    this.router.navigate([], { relativeTo: this.route, queryParams: {} });
  }

  openPath(repoId: number, path: string): void {
    const node = this.findNode(repoId, path);
    if (node) {
      this.revealPath(repoId, path);
      this.select(repoId, node, this.sectionOf(repoId, path));
    }
  }

  loadFile(repoId: number, path: string): void {
    this.fileLoading = true;
    this.workspace.readFile(repoId, path).subscribe({
      next: file => {
        if (this.selection?.node?.path !== path) return;
        this.file = file;
        this.fileLoading = false;
        if (file.kind === 'script') {
          this.editName = file.header?.['name'] ?? '';
          this.editDescription = file.header?.['description'] ?? '';
          this.editBody = file.body ?? '';
        }
        this.cdr.detectChanges();
      },
      error: () => {
        this.fileLoading = false;
        this.toast('Failed to read file.');
        this.cdr.detectChanges();
      }
    });
  }

  get scriptDirty(): boolean {
    const f = this.file;
    if (!f || f.kind !== 'script') return false;
    return this.editName !== (f.header?.['name'] ?? '')
      || this.editDescription !== (f.header?.['description'] ?? '')
      || this.editBody !== (f.body ?? '');
  }

  private confirmDiscard(): boolean {
    const dirty = this.scriptDirty || !!this.planEditor?.dirty || !!this.testStructure?.dirty;
    return !dirty || window.confirm('Discard unsaved changes?');
  }

  revertScript(): void {
    if (!this.file) return;
    this.editName = this.file.header?.['name'] ?? '';
    this.editDescription = this.file.header?.['description'] ?? '';
    this.editBody = this.file.body ?? '';
  }

  saveScript(): void {
    const sel = this.selection;
    if (!sel?.node || !this.file || !this.editName.trim()) return;
    this.saving = true;
    this.workspace.updateScript({
      repositoryId: sel.repoId,
      path: this.file.path,
      name: this.editName.trim(),
      description: this.editDescription.trim(),
      body: this.editBody
    }).subscribe({
      next: file => {
        this.file = file;
        this.editName = file.header?.['name'] ?? '';
        this.editDescription = file.header?.['description'] ?? '';
        this.editBody = file.body ?? '';
        this.saving = false;
        this.toast('Script saved.');
        this.load();
      },
      error: err => {
        this.saving = false;
        this.toast(err?.error?.error ?? 'Failed to save script.');
        this.cdr.detectChanges();
      }
    });
  }

  /** Tab inserts four spaces in the Python editor instead of moving focus. */
  onEditorKeydown(event: KeyboardEvent, textarea: HTMLTextAreaElement): void {
    if (event.key !== 'Tab' || event.shiftKey) return;
    event.preventDefault();
    const { selectionStart: start, selectionEnd: end, value } = textarea;
    this.editBody = value.slice(0, start) + '    ' + value.slice(end);
    textarea.value = this.editBody;
    textarea.selectionStart = textarea.selectionEnd = start + 4;
  }

  copy(text: string): void {
    navigator.clipboard?.writeText(text).then(() => this.toast('Copied to clipboard.'));
  }

  /** Edit mode: the test in the recording view (sections, inserts, reorder, code). */
  editTest(test: TreeNode): void {
    const sel = this.selection;
    if (!sel || !this.confirmDiscard()) return;
    this.router.navigate(['/repo', sel.repoId, 'edit'], { queryParams: { path: test.path } });
  }

  recordInFolder(planPath?: string): void {
    const sel = this.selection;
    const params: Record<string, string> = {};
    if (planPath) params['plan'] = planPath;
    if (sel) {
      params['repo'] = String(sel.repoId);
      if (sel.node?.type === 'folder' && sel.section === 'tests') {
        const root = this.selectedRepo?.tests?.path ?? 'tests';
        const folder = sel.node.path === root ? '' : sel.node.path.slice(root.length + 1);
        if (folder) params['folder'] = folder;
      }
    } else if (this.repos.length === 1) {
      params['repo'] = String(this.repos[0].repository.id);
    }
    this.router.navigate(['/create-test'], { queryParams: params });
  }

  // ---------------------------------------------------------------------------
  // Dialogs: new script / new folder / move / delete
  // ---------------------------------------------------------------------------

  /** Folder that new items go into: the selected folder, the selected item's folder, or the section root. */
  private targetFolder(section: ItemSection): { repoId: number; node: TreeNode } | null {
    const sel = this.selection;
    const repo = sel ? this.selectedRepo : this.repos.find(r => !r.error);
    if (!repo) return null;
    const root = this.rootOf(repo, section);
    if (!root) return null;
    if (sel?.node && sel.section === section) {
      if (sel.node.type === 'folder') return { repoId: repo.repository.id, node: sel.node };
      const parent = this.findNode(repo.repository.id, sel.node.path.split('/').slice(0, -1).join('/'));
      if (parent) return { repoId: repo.repository.id, node: parent };
    }
    return { repoId: repo.repository.id, node: root };
  }

  openDialog(mode: DialogMode, section: ItemSection = this.section, node?: TreeNode): void {
    let repoId: number;
    let target: TreeNode;
    if (node && this.selection) {
      repoId = this.selection.repoId;
      target = node;
    } else {
      const folder = this.targetFolder(section);
      if (!folder) {
        this.toast('Register a repository first.');
        return;
      }
      repoId = folder.repoId;
      target = folder.node;
    }
    this.dialog = {
      mode,
      repoId,
      section,
      node: target,
      name: '',
      description: '',
      narrative: '',
      target: mode === 'move' ? target.path : '',
      error: '',
      busy: false
    };
  }

  closeDialog(): void {
    if (!this.dialog?.busy) this.dialog = null;
  }

  dialogFolderLabel(): string {
    const d = this.dialog;
    if (!d) return '';
    const repo = this.repos.find(r => r.repository.id === d.repoId);
    return `${repo?.repository.name ?? ''} / ${d.node.path}`;
  }

  submitDialog(): void {
    const d = this.dialog;
    if (!d || d.busy) return;
    const done = (path?: string) => {
      this.dialog = null;
      if (path) this.pendingSelect = { repoId: d.repoId, path };
      this.load();
    };
    const fail = (err: any) => {
      d.busy = false;
      d.error = err?.error?.error ?? 'Operation failed.';
      this.cdr.detectChanges();
    };
    const repo = this.repos.find(r => r.repository.id === d.repoId);
    const root = (repo ? this.rootOf(repo, d.section)?.path : undefined) ?? d.section;
    const folderWithinRoot = d.node.path === root ? '' : d.node.path.slice(root.length + 1);

    d.busy = true;
    d.error = '';
    switch (d.mode) {
      case 'new-plan':
        if (!d.name.trim()) return fail({ error: { error: 'Name is required.' } });
        this.workspace.createPlan({ repositoryId: d.repoId, folder: folderWithinRoot, name: d.name.trim(), description: d.description.trim(), narrative: d.narrative.trim() || undefined })
          .subscribe({ next: file => { this.toast('Plan created.'); done(file.path); }, error: fail });
        break;
      case 'new-script':
        if (!d.name.trim()) return fail({ error: { error: 'Name is required.' } });
        this.workspace.createScript({ repositoryId: d.repoId, folder: folderWithinRoot, name: d.name.trim(), description: d.description.trim() })
          .subscribe({ next: file => { this.toast('Script created.'); done(file.path); }, error: fail });
        break;
      case 'new-folder':
        if (!d.name.trim()) return fail({ error: { error: 'Name is required.' } });
        this.workspace.createFolder(d.repoId, `${d.node.path}/${d.name.trim()}`)
          .subscribe({ next: res => { this.expanded.add(`n:${d.repoId}:${d.node.path}`); done(res.path); }, error: fail });
        break;
      case 'move':
        if (!d.target.trim() || d.target.trim() === d.node.path) return fail({ error: { error: 'Enter a new path.' } });
        this.workspace.move(d.repoId, d.node.path, d.target.trim())
          .subscribe({ next: res => { this.selection = null; this.file = null; done(res.path); }, error: fail });
        break;
      case 'delete':
        this.workspace.deleteItem(d.repoId, d.node.path)
          .subscribe({ next: () => { this.selection = null; this.file = null; this.toast('Deleted.'); done(); }, error: fail });
        break;
    }
  }

  private toast(message: string): void {
    this.snackBar.open(message, 'Close', { duration: 3000 });
  }
}
