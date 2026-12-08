import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  Output,
  TemplateRef
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatIconModule } from '@angular/material/icon';
import { Plan, PlanFragment, PlanStep, SECTION_KEYWORDS, Section } from '../../models/workspace';
import { fadeRise } from '../animations';
import {
  PLAN_FRAGMENT_MIME,
  PLAN_STEP_MIME,
  Range,
  assignFragment,
  assignPlanStep,
  fragmentTitle,
  sectionColors,
  flattenPlan,
  newSectionId,
  normalizeSections,
  placeSection,
  rangeOf,
  removeSection,
  resizeSection,
  updateSection
} from '../sections';

export interface SectionedItem {
  /** Unique item key (tracking). */
  key: string;
  /** Key section ranges and selection operate on (inserts share their anchor step's key). */
  ownerKey: string;
  kind: 'step' | 'script' | 'snippet' | 'code';
  data: any;
}

export type StepFilter = 'all' | 'recorded' | 'sections' | 'scripts';

interface Group {
  key: string;
  section: Section | null;
  items: SectionedItem[];
}


/**
 * Renders steps grouped into Gherkin-like section bands. Click / shift-click
 * selects a contiguous range that can be grouped into a section or bound to a
 * plan step (pick from the plan panel or drag a plan step onto a step). Item
 * markup is supplied by the host via `itemTemplate`.
 */
@Component({
  selector: 'app-sectioned-steps',
  standalone: true,
  imports: [NgTemplateOutlet, FormsModule, MatIconModule],
  templateUrl: './sectioned-steps.component.html',
  styleUrl: './sectioned-steps.component.css',
  animations: [fadeRise],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class SectionedStepsComponent implements OnChanges {
  @Input() items: SectionedItem[] = [];
  @Input() sections: Section[] = [];
  @Input() plan: Plan | null = null;
  @Input() plans: { path: string; title: string }[] = [];
  @Input() planPath: string | null = null;
  @Input() filter: StepFilter = 'all';
  @Input() layout: 'grid' | 'list' = 'grid';
  @Input() itemTemplate: TemplateRef<any> | null = null;
  /** Without a repository there are no plans to choose from. */
  @Input() plansAvailable = true;
  /** The inline plan panel; hosts with the plan pane hide it. */
  @Input() showPlanPanel = true;

  @Output() sectionsChange = new EventEmitter<Section[]>();
  @Output() planPathChange = new EventEmitter<string | null>();
  /** Selected range of step positions (in `order`), or null. */
  @Output() selectionChange = new EventEmitter<Range | null>();

  readonly keywords = SECTION_KEYWORDS;

  order: string[] = [];
  groups: Group[] = [];
  visibleGroups: Group[] = [];
  planSteps: (PlanStep & { scenario: string })[] = [];
  private assigned = new Map<string, Section>();

  anchor: number | null = null;
  focus: number | null = null;
  newKeyword = 'When';
  newTitle = '';
  dropKey: string | null = null;
  draggingStep: string | null = null;
  colors = new Map<string, string>();
  /** Sections whose notes editor is open. */
  notesOpen = new Set<string>();
  private lastSelectionKey = '';

  constructor(private cdr: ChangeDetectorRef) {}

  ngOnChanges(): void {
    this.order = [];
    for (const item of this.items) {
      if (!this.order.includes(item.ownerKey)) this.order.push(item.ownerKey);
    }
    const sections = normalizeSections(this.order, this.sections ?? []);
    this.groups = this.buildGroups(sections);
    this.planSteps = flattenPlan(this.plan);
    this.assigned = new Map(sections.filter(s => s.planStepId).map(s => [s.planStepId!, s]));
    this.colors = sectionColors(this.order, sections);
    if (this.selection && this.selection[1] >= this.order.length) this.clearSelection();
    this.applyFilter();
  }

  private notifySelection(): void {
    const s = this.selection;
    const key = s ? `${s[0]}:${s[1]}` : '';
    if (key === this.lastSelectionKey) return;
    this.lastSelectionKey = key;
    this.selectionChange.emit(s ? [s[0], s[1]] : null);
  }

  private buildGroups(sections: Section[]): Group[] {
    const ranges = sections.map(s => ({ s, r: rangeOf(this.order, s)! }));
    const groups: Group[] = [];
    for (const item of this.items) {
      const idx = this.order.indexOf(item.ownerKey);
      const section = ranges.find(x => idx >= x.r[0] && idx <= x.r[1])?.s ?? null;
      const last = groups[groups.length - 1];
      if (last && (last.section?.id ?? null) === (section?.id ?? null)) {
        last.items.push(item);
      } else {
        groups.push({ key: section ? `s:${section.id}` : `l:${item.key}`, section, items: [item] });
      }
    }
    return groups;
  }

  private applyFilter(): void {
    const keep = (item: SectionedItem) =>
      this.filter === 'recorded' ? item.kind === 'step'
        : this.filter === 'scripts' ? item.kind === 'script' || item.kind === 'snippet'
          : true;
    this.visibleGroups = this.groups
      .filter(g => this.filter !== 'sections' || !!g.section)
      .map(g => ({ ...g, items: g.items.filter(keep) }))
      .filter(g => g.items.length > 0);
  }

  // ---------------------------------------------------------------------------
  // Selection
  // ---------------------------------------------------------------------------

  get selection(): Range | null {
    if (this.anchor === null || this.focus === null) return null;
    return this.anchor <= this.focus ? [this.anchor, this.focus] : [this.focus, this.anchor];
  }

  get selectionCount(): number {
    const s = this.selection;
    return s ? s[1] - s[0] + 1 : 0;
  }

  isSelected(item: SectionedItem): boolean {
    const s = this.selection;
    const idx = this.order.indexOf(item.ownerKey);
    return !!s && idx >= s[0] && idx <= s[1];
  }

  /** Shift+click extends the step selection, not the browser's text selection (which can reach into other editors). */
  onItemMousedown(event: MouseEvent): void {
    if (event.shiftKey && !(event.target as HTMLElement).closest('input, textarea, select')) event.preventDefault();
  }

  onItemClick(event: MouseEvent, item: SectionedItem): void {
    const target = event.target as HTMLElement;
    if (target.closest('button, a, input, select, textarea, .event-envelope')) return;
    const idx = this.order.indexOf(item.ownerKey);
    if (event.shiftKey && this.anchor !== null) {
      this.focus = idx;
      window.getSelection()?.removeAllRanges();
    } else if (this.selectionCount === 1 && this.anchor === idx) {
      this.clearSelection();
    } else {
      this.anchor = this.focus = idx;
    }
    this.notifySelection();
  }

  selectSection(section: Section): void {
    const r = rangeOf(this.order, section);
    if (r) [this.anchor, this.focus] = r;
    this.notifySelection();
    this.cdr.markForCheck();
  }

  clearSelection(): void {
    this.anchor = this.focus = null;
    this.notifySelection();
    this.cdr.markForCheck();
  }

  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    const typing = (event.target as HTMLElement)?.closest?.('input, textarea, select, [contenteditable]');
    if (event.key === 'Escape' && this.selection) {
      this.clearSelection();
      this.cdr.markForCheck();
    } else if (!typing && (event.key === 'g' || event.key === 'G') && this.selection && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      this.groupSelection();
      this.cdr.markForCheck();
    }
  }

  // ---------------------------------------------------------------------------
  // Section edits (all emitted; the host owns persistence)
  // ---------------------------------------------------------------------------

  private emit(sections: Section[]): void {
    this.sectionsChange.emit(normalizeSections(this.order, sections));
  }

  groupSelection(): void {
    const range = this.selection;
    if (!range) return;
    const title = this.newTitle.trim() || this.defaultTitle(range);
    this.emit(placeSection(this.order, this.sections, { id: newSectionId(), keyword: this.newKeyword, title }, range));
    this.newTitle = '';
    this.clearSelection();
  }

  private defaultTitle(range: Range): string {
    return range[0] === range[1] ? `Step ${range[0] + 1}` : `Steps ${range[0] + 1}\u2013${range[1] + 1}`;
  }

  setKeyword(section: Section, keyword: string): void {
    this.emit(updateSection(this.sections, section.id, { keyword }));
  }

  setTitle(section: Section, title: string): void {
    if ((section.title ?? '') === title.trim()) return;
    this.emit(updateSection(this.sections, section.id, { title: title.trim() || undefined }));
  }

  ungroup(section: Section): void {
    this.emit(removeSection(this.sections, section.id));
  }

  resize(section: Section, edge: 'start' | 'end', delta: number): void {
    this.emit(resizeSection(this.order, this.sections, section.id, edge, delta));
  }

  canResize(section: Section, edge: 'start' | 'end', delta: number): boolean {
    const r = rangeOf(this.order, section);
    if (!r) return false;
    if (edge === 'start') return delta < 0 ? r[0] > 0 : r[0] < r[1];
    return delta > 0 ? r[1] < this.order.length - 1 : r[1] > r[0];
  }

  /** Re-fits a section to the current selection. */
  fitToSelection(section: Section): void {
    const range = this.selection;
    if (!range) return;
    this.emit(placeSection(this.order, this.sections, section, range));
    this.clearSelection();
  }

  unbindPlanStep(section: Section): void {
    this.emit(updateSection(this.sections, section.id, { planStepId: undefined }));
  }

  unbindFragment(section: Section): void {
    this.emit(updateSection(this.sections, section.id, { planFragmentId: undefined }));
  }

  // ---------------------------------------------------------------------------
  // Notes
  // ---------------------------------------------------------------------------

  toggleNotes(section: Section): void {
    this.notesOpen.has(section.id) ? this.notesOpen.delete(section.id) : this.notesOpen.add(section.id);
  }

  setNotes(section: Section, value: string): void {
    const notes = value.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');
    if ((section.notes ?? '') === notes) return;
    this.emit(updateSection(this.sections, section.id, { notes: notes.trim() ? notes : undefined }));
  }

  /** Ctrl+Enter saves and closes; Escape closes (saving on blur). */
  onNotesKey(event: KeyboardEvent, section: Section, area: HTMLTextAreaElement): void {
    if ((event.key === 'Enter' && (event.ctrlKey || event.metaKey)) || event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.setNotes(section, area.value);
      this.notesOpen.delete(section.id);
    }
  }

  notesPreview(notes: string): string {
    const first = notes.split('\n').find(l => l.trim()) ?? '';
    return first.length > 140 ? first.slice(0, 139) + '\u2026' : first;
  }

  // ---------------------------------------------------------------------------
  // Fragments
  // ---------------------------------------------------------------------------

  fragment(id?: string | null): PlanFragment | undefined {
    return id ? this.plan?.fragments?.find(f => f.id === id) : undefined;
  }

  fragmentLabel(f: PlanFragment): string {
    return fragmentTitle(f.quote, 48);
  }

  // ---------------------------------------------------------------------------
  // Plan
  // ---------------------------------------------------------------------------

  planStep(id?: string | null): (PlanStep & { scenario: string }) | undefined {
    return id ? this.planSteps.find(s => s.id === id) : undefined;
  }

  assignedTo(step: PlanStep): Section | undefined {
    return this.assigned.get(step.id);
  }

  get assignedCount(): number {
    return this.planSteps.filter(s => this.assigned.has(s.id)).length;
  }

  rangeLabel(section: Section): string {
    const r = rangeOf(this.order, section);
    if (!r) return '';
    return r[0] === r[1] ? `step ${r[0] + 1}` : `steps ${r[0] + 1}\u2013${r[1] + 1}`;
  }

  assignToSelection(step: PlanStep): void {
    const range = this.selection;
    if (!range) return;
    this.emit(assignPlanStep(this.order, this.sections, step, range));
    this.clearSelection();
  }

  onPlanStepDragStart(event: DragEvent, step: PlanStep): void {
    event.dataTransfer?.setData(PLAN_STEP_MIME, step.id);
    event.dataTransfer?.setData('text/plain', step.text);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'link';
    this.draggingStep = step.id;
  }

  onPlanStepDragEnd(): void {
    this.draggingStep = null;
    this.dropKey = null;
  }

  onItemDragOver(event: DragEvent, item: SectionedItem): void {
    const types = event.dataTransfer?.types ?? [];
    if (!event.dataTransfer || (!types.includes(PLAN_STEP_MIME) && !types.includes(PLAN_FRAGMENT_MIME))) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'link';
    this.dropKey = item.ownerKey;
  }

  onItemDragLeave(item: SectionedItem): void {
    if (this.dropKey === item.ownerKey) this.dropKey = null;
  }

  /**
   * Dropping a plan step or a narrative fragment on a step binds it to the selection
   * (if the step is in it) or to that step.
   */
  onItemDrop(event: DragEvent, item: SectionedItem): void {
    const stepId = event.dataTransfer?.getData(PLAN_STEP_MIME);
    const fragmentId = event.dataTransfer?.getData(PLAN_FRAGMENT_MIME);
    this.dropKey = null;
    this.draggingStep = null;
    const step = this.planStep(stepId);
    const fragment = this.fragment(fragmentId);
    if (!step && !fragment) return;
    event.preventDefault();
    const idx = this.order.indexOf(item.ownerKey);
    const range: Range = this.isSelected(item) && this.selection ? this.selection : [idx, idx];
    this.emit(step
      ? assignPlanStep(this.order, this.sections, step, range)
      : assignFragment(this.order, this.sections, fragment!, range, this.newKeyword));
    this.clearSelection();
  }

  isDropTarget(item: SectionedItem): boolean {
    if (!this.dropKey) return false;
    const idx = this.order.indexOf(item.ownerKey);
    const dropIdx = this.order.indexOf(this.dropKey);
    const sel = this.selection;
    if (sel && dropIdx >= sel[0] && dropIdx <= sel[1]) return idx >= sel[0] && idx <= sel[1];
    return idx === dropIdx;
  }

  kwClass(keyword: string): string {
    return `kw-${(keyword || 'and').toLowerCase()}`;
  }
}
