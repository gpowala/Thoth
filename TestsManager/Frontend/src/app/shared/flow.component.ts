import { AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, HostBinding, HostListener, Input, NgZone, OnDestroy } from '@angular/core';
import { bandSpans, pickConnectorY } from './flow-route';

/**
 * Container that draws dotted connectors between its `.step-card` descendants in
 * document order (straight within a row, wrapping between rows, routed around
 * section bands). Connectors are painted above bands/card backgrounds.
 * Hosts call `schedule()` after layout changes the observers can't see.
 */
@Component({
  selector: 'app-flow',
  standalone: true,
  template: `
    <svg class="flow-svg" [attr.width]="width" [attr.height]="height" aria-hidden="true">
      <path class="flow-path" [attr.d]="path"></path>
    </svg>
    <ng-content></ng-content>
  `,
  styles: [`
    :host { position: relative; display: block; }
    .flow-svg {
      position: absolute; top: 0; left: 0; overflow: visible; pointer-events: none;
      /* Above section bands and card backgrounds so the dots are always visible;
         hovered cards (z 50) and popovers still lift above them. */
      z-index: 5;
    }
    .flow-path { fill: none; stroke: var(--text-2); stroke-width: 1.5; stroke-linecap: round; stroke-dasharray: 1 6; opacity: 0.85; }
    /* Connectors "march" while recording is live */
    :host(.live) .flow-path { stroke: var(--accent); animation: flow-march 0.9s linear infinite; }
    @keyframes flow-march { to { stroke-dashoffset: -7; } }
    @media (prefers-reduced-motion: reduce) { :host(.live) .flow-path { animation: none; } }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class FlowComponent implements AfterViewInit, OnDestroy {
  @Input() @HostBinding('class.live') live = false;

  path = '';
  width = 0;
  height = 0;

  private resizeObserver?: ResizeObserver;
  private mutationObserver?: MutationObserver;
  private rafId: number | null = null;

  constructor(private host: ElementRef<HTMLElement>, private zone: NgZone, private cdr: ChangeDetectorRef) {}

  ngAfterViewInit(): void {
    this.zone.runOutsideAngular(() => {
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(() => this.schedule());
        this.resizeObserver.observe(this.host.nativeElement);
      }
      if (typeof MutationObserver !== 'undefined') {
        this.mutationObserver = new MutationObserver(() => this.schedule());
        this.mutationObserver.observe(this.host.nativeElement, { childList: true, subtree: true });
      }
    });
    this.schedule();
  }

  ngOnDestroy(): void {
    this.resizeObserver?.disconnect();
    this.mutationObserver?.disconnect();
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
  }

  /** Re-measure once section bands / cards finish animating in. */
  @HostListener('animationend')
  @HostListener('transitionend')
  onSettled(): void {
    this.schedule();
  }

  schedule(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.zone.runOutsideAngular(() => {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.update();
      });
    });
  }

  private update(): void {
    const container = this.host.nativeElement;
    const cards = Array.from(container.querySelectorAll<HTMLElement>('.step-card'));
    const width = container.clientWidth;
    const height = container.clientHeight;
    const path = cards.length < 2 ? '' : this.compute(container, cards);
    if (path === this.path && width === this.width && height === this.height) return;
    this.path = path;
    this.width = width;
    this.height = height;
    this.zone.run(() => this.cdr.detectChanges());
  }

  private compute(container: HTMLElement, cards: HTMLElement[]): string {
    const origin = container.getBoundingClientRect();
    const boxes = cards.map(el => {
      const r = el.getBoundingClientRect();
      return {
        left: r.left - origin.left,
        right: r.right - origin.left,
        top: r.top - origin.top,
        bottom: r.bottom - origin.top,
        cx: r.left - origin.left + r.width / 2,
        cy: r.top - origin.top + r.height / 2
      };
    });

    // Section bands: wrap connectors must not run along their borders or across their headers.
    const bands = Array.from(container.querySelectorAll<HTMLElement>('.ss-band')).map(band => {
      const r = band.getBoundingClientRect();
      const head = band.querySelector<HTMLElement>('.ss-band-head')?.getBoundingClientRect();
      return { top: r.top - origin.top, headBottom: (head?.bottom ?? r.top) - origin.top, bottom: r.bottom - origin.top, left: r.left - origin.left };
    });
    const blocked = bands.flatMap(band => bandSpans(band.top, band.headBottom, band.bottom));

    let d = '';
    for (let i = 0; i < boxes.length - 1; i++) {
      const a = boxes[i];
      const b = boxes[i + 1];
      // Same grid row: tops aligned and the next card to the right (cards may differ in height).
      if (Math.abs(a.top - b.top) < 4 && b.left >= a.right - 1) {
        // Straight dotted connector across the column gap.
        const y = Math.min(a.cy, b.cy);
        d += roundedPath([[a.right, y], [b.left, y]], 10);
        continue;
      }
      // Wrap: drop into free space (row gap or the gap between sections), run across to the next card.
      const midY = pickConnectorY(a.bottom, b.top, blocked);
      // Entering a new section: go down its left padding gutter and into the card's side,
      // so the dots never cross the section's header.
      const entered = bands.find(band => band.top > midY && band.headBottom <= b.top + 1);
      const gutterX = entered ? (entered.left + b.left) / 2 : -1;
      d += entered && b.left - gutterX >= 4
        ? roundedPath([[a.cx, a.bottom], [a.cx, midY], [gutterX, midY], [gutterX, b.cy], [b.left, b.cy]], 8)
        : roundedPath([[a.cx, a.bottom], [a.cx, midY], [b.cx, midY], [b.cx, b.top]], 10);
    }
    return d.trim();
  }
}

/** Polyline through `points` with rounded corners, as an SVG path. */
export function roundedPath(points: number[][], radius: number): string {
  if (points.length < 2) return '';
  const round = (n: number) => Math.round(n * 100) / 100;
  let d = `M ${round(points[0][0])} ${round(points[0][1])} `;
  for (let i = 1; i < points.length - 1; i++) {
    const [x0, y0] = points[i - 1];
    const [x1, y1] = points[i];
    const [x2, y2] = points[i + 1];
    const len1 = Math.hypot(x1 - x0, y1 - y0) || 1;
    const len2 = Math.hypot(x2 - x1, y2 - y1) || 1;
    const r1 = Math.min(radius, len1 / 2);
    const r2 = Math.min(radius, len2 / 2);
    const ix = x1 - ((x1 - x0) / len1) * r1;
    const iy = y1 - ((y1 - y0) / len1) * r1;
    const ox = x1 + ((x2 - x1) / len2) * r2;
    const oy = y1 + ((y2 - y1) / len2) * r2;
    d += `L ${round(ix)} ${round(iy)} Q ${round(x1)} ${round(y1)} ${round(ox)} ${round(oy)} `;
  }
  const last = points[points.length - 1];
  d += `L ${round(last[0])} ${round(last[1])} `;
  return d;
}
