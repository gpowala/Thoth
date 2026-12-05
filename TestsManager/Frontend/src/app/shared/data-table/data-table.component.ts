import {
  AfterContentInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ContentChildren,
  Directive,
  ElementRef,
  EventEmitter,
  Input,
  NgZone,
  OnChanges,
  OnDestroy,
  Output,
  QueryList,
  SimpleChanges,
  TemplateRef,
  ViewChild
} from '@angular/core';
import { NgClass, NgTemplateOutlet } from '@angular/common';
import { MatIconModule } from '@angular/material/icon';
import { tableRow } from '../animations';

export interface DataTableColumn<T = any> {
  key: string;
  label: string;
  sortable?: boolean;
  width?: string;
  align?: 'left' | 'center' | 'right';
  /** Extra class(es) for body cells, e.g. `dt-cell-strong`, `dt-cell-muted`, `dt-cell-mono`. */
  cellClass?: string;
  /** Value used for display (when no cell template) and sorting. Defaults to `row[key]`. */
  value?: (row: T) => unknown;
}

export type SortDirection = 'asc' | 'desc';

/** Custom cell renderer: `<ng-template dtCell="actions" let-row>...</ng-template>` */
@Directive({ selector: 'ng-template[dtCell]', standalone: true })
export class DataTableCellDirective {
  @Input('dtCell') key!: string;
  constructor(public template: TemplateRef<{ $implicit: any; index: number }>) {}
}

const STAGGER_MS = 35;
const STAGGER_MAX_ROWS = 14;

/**
 * Shared, animated data table: sortable sticky header with scroll shadow,
 * skeleton shimmer while loading, staggered row entrance, smooth row
 * insert/remove and hover highlight sweep.
 */
@Component({
  selector: 'app-data-table',
  standalone: true,
  imports: [NgClass, NgTemplateOutlet, MatIconModule],
  animations: [tableRow],
  templateUrl: './data-table.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class DataTableComponent<T = any> implements OnChanges, AfterContentInit, OnDestroy {
  @Input() columns: DataTableColumn<T>[] = [];
  @Input() rows: T[] = [];
  @Input() loading = false;
  @Input() skeletonRows = 4;
  @Input() emptyIcon = 'inbox';
  @Input() emptyText = 'Nothing here yet.';
  /** Constrain height to scroll inside the table (header stays pinned). */
  @Input() maxHeight: string | null = null;
  @Input() rowClickable = false;
  @Input() selectedKey: unknown = null;
  @Input() trackBy: (row: T) => unknown = (row: any) => row?.id ?? row;
  /** Shows a footer with the row count, e.g. "3 repositories". */
  @Input() itemLabel: string | null = null;
  @Input() sortKey: string | null = null;
  @Input() sortDir: SortDirection = 'asc';

  @Output() rowClick = new EventEmitter<T>();
  @Output() sortChange = new EventEmitter<{ key: string; dir: SortDirection }>();

  @ContentChildren(DataTableCellDirective) private cellTemplates!: QueryList<DataTableCellDirective>;
  @ViewChild('sentinel', { static: true }) private sentinel!: ElementRef<HTMLElement>;

  viewRows: T[] = [];
  skeleton: number[] = [];
  stuck = false;
  private staggering = true;
  private staggerTimer: ReturnType<typeof setTimeout> | null = null;
  private templates = new Map<string, TemplateRef<any>>();
  private observer?: IntersectionObserver;

  constructor(private cdr: ChangeDetectorRef, private zone: NgZone) {}

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['skeletonRows']) {
      this.skeleton = Array.from({ length: this.skeletonRows }, (_, i) => i);
    }
    if (changes['rows'] || changes['sortKey'] || changes['sortDir'] || changes['columns']) {
      this.applySort();
    }
    // Stagger only the first batch of rows; later inserts animate individually.
    if (changes['rows'] && this.staggering && (this.rows?.length ?? 0) > 0 && !this.staggerTimer) {
      const span = Math.min(this.rows.length, STAGGER_MAX_ROWS) * STAGGER_MS + 400;
      this.staggerTimer = setTimeout(() => (this.staggering = false), span);
    }
  }

  ngAfterContentInit(): void {
    const index = () => {
      this.templates.clear();
      this.cellTemplates.forEach(t => this.templates.set(t.key, t.template));
    };
    index();
    this.cellTemplates.changes.subscribe(() => {
      index();
      this.cdr.markForCheck();
    });

    if (!this.skeleton.length) {
      this.skeleton = Array.from({ length: this.skeletonRows }, (_, i) => i);
    }

    if (typeof IntersectionObserver !== 'undefined') {
      this.zone.runOutsideAngular(() => {
        this.observer = new IntersectionObserver(([entry]) => {
          const stuck = !this.maxHeight && !entry.isIntersecting && entry.boundingClientRect.top < 0;
          if (stuck !== this.stuck) {
            this.zone.run(() => {
              this.stuck = stuck;
              this.cdr.markForCheck();
            });
          }
        });
        this.observer.observe(this.sentinel.nativeElement);
      });
    }
  }

  ngOnDestroy(): void {
    this.observer?.disconnect();
    if (this.staggerTimer) {
      clearTimeout(this.staggerTimer);
    }
  }

  templateFor(key: string): TemplateRef<any> | null {
    return this.templates.get(key) ?? null;
  }

  cellValue(row: T, col: DataTableColumn<T>): unknown {
    return col.value ? col.value(row) : (row as any)?.[col.key];
  }

  rowKey(row: T): unknown {
    return this.trackBy(row);
  }

  rowDelay(index: number): number {
    return this.staggering ? Math.min(index, STAGGER_MAX_ROWS) * STAGGER_MS : 0;
  }

  alignClass(col: DataTableColumn<T>): string {
    return col.align === 'right' ? 'dt-align-right' : col.align === 'center' ? 'dt-align-center' : '';
  }

  ariaSort(col: DataTableColumn<T>): string | null {
    if (!col.sortable) return null;
    if (this.sortKey !== col.key) return 'none';
    return this.sortDir === 'asc' ? 'ascending' : 'descending';
  }

  skeletonWidth(row: number, col: number): string {
    return `${40 + ((row * 7 + col * 13) % 45)}%`;
  }

  toggleSort(col: DataTableColumn<T>): void {
    if (!col.sortable) return;
    if (this.sortKey === col.key) {
      this.sortDir = this.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      this.sortKey = col.key;
      this.sortDir = 'asc';
    }
    this.applySort();
    this.sortChange.emit({ key: this.sortKey, dir: this.sortDir });
  }

  onRowClick(row: T): void {
    if (this.rowClickable) {
      this.rowClick.emit(row);
    }
  }

  onScroll(event: Event): void {
    if (!this.maxHeight) return;
    const stuck = (event.target as HTMLElement).scrollTop > 0;
    if (stuck !== this.stuck) {
      this.stuck = stuck;
    }
  }

  private applySort(): void {
    const rows = [...(this.rows ?? [])];
    const col = this.columns.find(c => c.key === this.sortKey);
    if (col) {
      const dir = this.sortDir === 'asc' ? 1 : -1;
      rows.sort((a, b) => dir * compare(this.cellValue(a, col), this.cellValue(b, col)));
    }
    this.viewRows = rows;
  }
}

function compare(a: unknown, b: unknown): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}
