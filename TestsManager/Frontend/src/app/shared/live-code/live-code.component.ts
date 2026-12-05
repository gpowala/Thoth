import {
  AfterViewChecked,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  Input,
  OnChanges,
  OnDestroy,
  SimpleChanges,
  ViewChild
} from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { changedLines } from '../line-diff';
import { Token, highlightPython } from '../python-highlight';

interface Line {
  /** Changes when the line flashes so the row is re-created and the animation replays. */
  key: string;
  tokens: Token[];
  changed: boolean;
}

const FLASH_MS = 1600;

/**
 * Read-only, syntax-highlighted Python view for code that changes live: lines
 * that differ from the previous version flash briefly and (when following)
 * the first changed line is scrolled into view.
 */
@Component({
  selector: 'app-live-code',
  standalone: true,
  imports: [MatIconModule],
  templateUrl: './live-code.component.html',
  styleUrl: './live-code.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class LiveCodeComponent implements OnChanges, AfterViewChecked, OnDestroy {
  @Input() code = '';
  @Input() title = 'Generated test';
  @Input() subtitle = '';
  @Input() maxHeight = 'calc(100vh - 260px)';

  @ViewChild('scroller', { static: true }) private scroller!: ElementRef<HTMLElement>;

  lines: Line[] = [];
  follow = true;
  copied = false;
  lastChangeCount = 0;

  private previous: string[] | null = null;
  private generation = 0;
  private scrollTo: number | null = null;
  private clearTimer: ReturnType<typeof setTimeout> | null = null;
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private cdr: ChangeDetectorRef) {}

  ngOnChanges(changes: SimpleChanges): void {
    if (!changes['code']) return;
    const text = (this.code ?? '').replace(/\r\n/g, '\n').replace(/\n$/, '');
    const next = text.split('\n');
    // The first render is not a "change"; only later versions flash.
    const changed = new Set(this.previous ? changedLines(this.previous, next) : []);
    this.previous = next;
    this.generation++;
    const tokens = highlightPython(text);
    this.lines = tokens.map((t, i) => ({
      key: changed.has(i) ? `${i}:${this.generation}` : `${i}`,
      tokens: t,
      changed: changed.has(i)
    }));
    this.lastChangeCount = changed.size;
    if (changed.size && this.follow) this.scrollTo = Math.min(...changed);

    if (this.clearTimer) clearTimeout(this.clearTimer);
    if (changed.size) {
      this.clearTimer = setTimeout(() => {
        this.lines = this.lines.map(l => (l.changed ? { ...l, changed: false } : l));
        this.cdr.markForCheck();
      }, FLASH_MS);
    }
  }

  ngAfterViewChecked(): void {
    if (this.scrollTo === null) return;
    const row = this.scroller.nativeElement.querySelector<HTMLElement>(`[data-line="${this.scrollTo}"]`);
    this.scrollTo = null;
    if (!row) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const box = this.scroller.nativeElement;
    const top = row.offsetTop - box.clientHeight / 3;
    box.scrollTo({ top: Math.max(0, top), behavior: reduced ? 'auto' : 'smooth' });
  }

  ngOnDestroy(): void {
    if (this.clearTimer) clearTimeout(this.clearTimer);
    if (this.copiedTimer) clearTimeout(this.copiedTimer);
  }

  async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.code ?? '');
      this.copied = true;
      if (this.copiedTimer) clearTimeout(this.copiedTimer);
      this.copiedTimer = setTimeout(() => {
        this.copied = false;
        this.cdr.markForCheck();
      }, 1800);
      this.cdr.markForCheck();
    } catch (error) {
      console.error('Copy failed:', error);
    }
  }

  toggleFollow(): void {
    this.follow = !this.follow;
  }
}
