import { ChangeDetectionStrategy, Component, ElementRef, EventEmitter, Input, OnChanges, Output, ViewChild } from '@angular/core';
import { PlanFragment } from '../../models/workspace';

export interface TextRange {
  start: number;
  end: number;
}

export interface NarrativeSegment {
  text: string;
  /** Fragment covering this piece (first one wins when fragments overlap). */
  fragment?: string;
  color?: string;
  /** Inside the pending (not yet saved) text selection. */
  pending?: boolean;
}

/** Splits the narrative into plain / highlighted runs for the backdrop. */
export function narrativeSegments(text: string, fragments: PlanFragment[], colors: Record<string, string>, pending: TextRange | null): NarrativeSegment[] {
  const anchored = fragments.filter(f => !f.orphaned && f.start !== undefined && f.end !== undefined && f.end! > f.start! && f.end! <= text.length);
  const cuts = new Set<number>([0, text.length]);
  anchored.forEach(f => { cuts.add(f.start!); cuts.add(f.end!); });
  if (pending && pending.end > pending.start) { cuts.add(Math.max(0, pending.start)); cuts.add(Math.min(text.length, pending.end)); }
  const points = [...cuts].filter(p => p >= 0 && p <= text.length).sort((a, b) => a - b);
  const segments: NarrativeSegment[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const [a, b] = [points[i], points[i + 1]];
    if (b <= a) continue;
    const f = anchored.find(x => x.start! <= a && x.end! >= b);
    const seg: NarrativeSegment = { text: text.slice(a, b) };
    if (f) { seg.fragment = f.id; if (colors[f.id]) seg.color = colors[f.id]; }
    if (pending && pending.start <= a && pending.end >= b) seg.pending = true;
    const last = segments[segments.length - 1];
    if (last && last.fragment === seg.fragment && last.pending === seg.pending) last.text += seg.text;
    else segments.push(seg);
  }
  return segments;
}

/**
 * Plain-text plan narrative with fragment highlights: a transparent textarea over a
 * backdrop that renders the same text with <mark>s. The top-right corner hosts the
 * AI ✦ action via the `[ne-corner]` content slot; `glow` shimmers the border while it works.
 */
@Component({
  selector: 'app-narrative-editor',
  standalone: true,
  template: `
    <div class="ne" [class.ne-glow]="glow">
      <div class="ne-backdrop" aria-hidden="true">@for (s of segments; track $index) {@if (s.fragment || s.pending) {<mark class="ne-mark" [class.ne-pending]="s.pending" [class.ne-active]="!!s.fragment && s.fragment === activeId" [class.ne-unbound]="!!s.fragment && !s.color" [style.--fc]="s.color || null" [attr.data-fragment]="s.fragment || null">{{ s.text }}</mark>} @else {<span>{{ s.text }}</span>}}<span class="ne-tail">&#8203;</span></div>
      <textarea #area class="ne-input" spellcheck="true" [value]="text" [placeholder]="placeholder" [readOnly]="readonly"
        aria-label="Plan narrative" (input)="onInput()" (select)="report()" (mouseup)="report()" (keyup)="report()"></textarea>
      <!-- Corner actions (the AI ✦ button). -->
      <div class="ne-corner"><ng-content select="[ne-corner]"></ng-content></div>
    </div>
  `,
  styles: [`
    :host { display: block; }
    .ne {
      position: relative; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-sunken);
      transition: border-color var(--dur-2) ease, box-shadow var(--dur-2) ease;
    }
    .ne:focus-within { border-color: var(--border-focus); box-shadow: 0 0 0 3px var(--accent-soft); }
    .ne-backdrop, .ne-input {
      margin: 0; padding: 12px 44px 14px 14px; border: 0;
      font-family: var(--font); font-size: 13px; line-height: 1.65; letter-spacing: normal;
      white-space: pre-wrap; overflow-wrap: break-word; word-break: normal; tab-size: 4;
    }
    .ne-backdrop { min-height: var(--ne-min-height, 132px); color: transparent; pointer-events: none; }
    .ne-input {
      position: absolute; inset: 0; width: 100%; height: 100%; resize: none; overflow: hidden;
      background: transparent; color: var(--text-1); caret-color: var(--accent); outline: none;
    }
    .ne-input::placeholder { color: var(--text-3); }
    .ne-input::selection { background: rgba(124, 139, 255, 0.35); }
    .ne-mark {
      --fc: var(--text-3);
      color: transparent; border-radius: 3px;
      background: color-mix(in srgb, var(--fc) 24%, transparent);
      box-shadow: inset 0 -2px 0 color-mix(in srgb, var(--fc) 80%, transparent);
      transition: background-color var(--dur-2) ease;
    }
    .ne-mark.ne-unbound { background: rgba(255, 255, 255, 0.07); box-shadow: inset 0 -1px 0 var(--text-3); }
    .ne-mark.ne-active { background: color-mix(in srgb, var(--fc) 48%, transparent); }
    .ne-mark.ne-pending { background: rgba(124, 139, 255, 0.18); box-shadow: inset 0 0 0 1px rgba(124, 139, 255, 0.7); }
    .ne-corner { position: absolute; top: 6px; right: 6px; z-index: 3; display: flex; gap: 4px; min-width: 28px; min-height: 28px; }
    .ne-glow { border-color: transparent; }
    .ne-glow::before {
      content: ''; position: absolute; inset: -1px; z-index: 0; border-radius: inherit; padding: 1px; pointer-events: none;
      background: linear-gradient(110deg, rgba(124, 139, 255, 0.25) 0%, #9aa5ff 25%, #c879ff 40%, #4cc3e0 55%, rgba(124, 139, 255, 0.25) 80%) 0 0 / 300% 100%;
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask-composite: exclude;
      animation: ne-glow 2.2s linear infinite;
    }
    @keyframes ne-glow { to { background-position: -300% 0; } }
    @media (prefers-reduced-motion: reduce) { .ne-glow::before { animation: none; background-position: 50% 0; } }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class NarrativeEditorComponent implements OnChanges {
  @Input() text = '';
  /** Animated border while an AI action works on this text. */
  @Input() glow = false;
  @Input() placeholder = 'Write the plan in your own words — what the test does and what it checks…';
  @Input() readonly = false;
  @Input() fragments: PlanFragment[] | null = [];
  @Input() colors: Record<string, string> | null = {};
  /** Selection kept visible while focus is elsewhere (e.g. while picking recorded steps). */
  @Input() pending: TextRange | null = null;
  /** Fragment emphasised (hovered in a list). */
  @Input() activeId: string | null = null;

  @Output() textChange = new EventEmitter<string>();
  @Output() selectionChange = new EventEmitter<TextRange | null>();

  @ViewChild('area', { static: true }) private area!: ElementRef<HTMLTextAreaElement>;

  segments: NarrativeSegment[] = [];
  private lastSelection = '';

  ngOnChanges(): void {
    this.refresh();
  }

  private refresh(): void {
    this.segments = narrativeSegments(this.text ?? '', this.fragments ?? [], this.colors ?? {}, this.pending);
  }

  onInput(): void {
    this.text = this.area.nativeElement.value;
    this.refresh();
    this.textChange.emit(this.text);
    this.report();
  }

  report(): void {
    const el = this.area.nativeElement;
    // Browsers fire `select` on an unfocused textarea when the page selection changes (e.g. Shift+click elsewhere).
    if (document.activeElement !== el) return;
    const { selectionStart: s, selectionEnd: e } = el;
    const key = `${s}:${e}`;
    if (key === this.lastSelection) return;
    this.lastSelection = key;
    this.selectionChange.emit(e > s ? { start: s, end: e } : null);
  }

  /** Drops the text selection (after it was turned into a fragment). */
  collapse(): void {
    const el = this.area.nativeElement;
    el.setSelectionRange(el.selectionEnd, el.selectionEnd);
    this.lastSelection = '';
  }

  /** Programmatic selection (tests / "show fragment"). */
  select(range: TextRange): void {
    const el = this.area.nativeElement;
    el.focus();
    el.setSelectionRange(range.start, range.end);
    this.report();
  }
}
