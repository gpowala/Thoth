import { AfterViewChecked, ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, Input, ViewChild } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { JobStatus } from '../../models/python';

export type LineKind = 'cmd' | 'pass' | 'fail' | 'warn' | 'info' | 'plain';

/** Colors pytest / pip / install.bat output lines. */
export function classifyLine(line: string): LineKind {
  if (line.startsWith('$ ')) return 'cmd';
  if (/\bFAILED\b|\bERROR\b|Traceback|AssertionError|TimeoutError|^E\s|^\s*ERROR:|\b\d+ (failed|errors?)\b|\[thoth\].*(failed|error|not found|could not)/.test(line)) return 'fail';
  if (/\bPASSED\b|^=+ .*\bpassed\b|\[ok\]|Successfully installed|environment is ready/i.test(line)) return 'pass';
  if (/\bWARNING\b|\bwarn(ing)?:|\[warn\]/i.test(line)) return 'warn';
  if (/^=+ |^-+ |^\[thoth\]|^\[\d\/\d\]/.test(line)) return 'info';
  return 'plain';
}

/** Terminal-style streamed output with status header, auto-scroll and per-line coloring. */
@Component({
  selector: 'app-job-output',
  standalone: true,
  imports: [MatIconModule],
  template: `
    <div [class]="'jo jo-' + (status ?? 'idle')">
      <div class="jo-head">
        <span class="jo-status">
          @switch (status) {
            @case ('running') { <span class="jo-spinner"></span>Running }
            @case ('passed') { <mat-icon>check_circle</mat-icon>{{ passedLabel }} }
            @case ('failed') { <mat-icon>cancel</mat-icon>{{ failedLabel }} }
            @case ('error') { <mat-icon>error_outline</mat-icon>Error }
            @default { <mat-icon>terminal</mat-icon>Output }
          }
        </span>
        @if (title) { <span class="jo-title" [title]="title">{{ title }}</span> }
        <span class="jo-spacer"></span>
        @if (durationMs != null) { <span class="jo-meta tabular">{{ (durationMs / 1000).toFixed(1) }}s</span> }
        <span class="jo-meta tabular">{{ lines.length }} lines</span>
        <button type="button" class="jo-copy" (click)="copy()" [disabled]="!lines.length" [title]="copied ? 'Copied' : 'Copy output'">
          <mat-icon>{{ copied ? 'done' : 'content_copy' }}</mat-icon>
        </button>
      </div>
      <div class="jo-body" #body (scroll)="onScroll()" role="log" aria-live="polite">
        @for (line of lines; track $index) {
          <div [class]="'jo-line jo-' + kind(line)">{{ line || ' ' }}</div>
        } @empty {
          <div class="jo-empty">{{ placeholder }}</div>
        }
        @if (status === 'running') { <div class="jo-cursor"></div> }
      </div>
    </div>
  `,
  styles: [`
    :host { display: block; }
    .jo { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-sunken); overflow: hidden;
      transition: border-color var(--dur-3) ease, box-shadow var(--dur-3) ease; }
    .jo-passed { border-color: rgba(62, 207, 142, 0.35); box-shadow: 0 0 0 1px rgba(62, 207, 142, 0.08), 0 0 28px -14px rgba(62, 207, 142, 0.6); }
    .jo-failed, .jo-error { border-color: rgba(242, 85, 90, 0.4); box-shadow: 0 0 0 1px rgba(242, 85, 90, 0.08), 0 0 28px -14px rgba(242, 85, 90, 0.6); }
    .jo-head { display: flex; align-items: center; gap: 10px; height: 36px; padding: 0 8px 0 12px; border-bottom: 1px solid var(--border); background: var(--surface-1); font-size: 12px; }
    .jo-status { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; color: var(--text-2); white-space: nowrap; }
    .jo-status mat-icon { font-size: 16px; width: 16px; height: 16px; animation: tick-pop var(--dur-3) var(--ease-out); }
    .jo-passed .jo-status { color: var(--success); }
    .jo-failed .jo-status, .jo-error .jo-status { color: var(--danger); }
    .jo-running .jo-status { color: var(--text-1); }
    .jo-title { color: var(--text-3); font-family: var(--font-mono); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .jo-spacer { flex: 1; }
    .jo-meta { color: var(--text-3); font-size: 11.5px; white-space: nowrap; }
    .jo-copy { display: inline-grid; place-items: center; width: 26px; height: 26px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--text-3); cursor: pointer;
      transition: background-color var(--dur-1) ease, color var(--dur-1) ease; }
    .jo-copy:hover:not(:disabled) { background: var(--surface-3); color: var(--text-1); }
    .jo-copy:disabled { opacity: 0.4; cursor: default; }
    .jo-copy mat-icon { font-size: 15px; width: 15px; height: 15px; }
    .jo-body { max-height: var(--jo-height, 380px); min-height: 120px; overflow: auto; padding: 10px 0; font-family: var(--font-mono); font-size: 12px; line-height: 1.6; font-variant-ligatures: none; }
    .jo-line { padding: 0 14px; white-space: pre-wrap; word-break: break-word; color: var(--text-2); animation: jo-in var(--dur-2) var(--ease-out); }
    .jo-cmd { color: var(--text-3); }
    .jo-pass { color: var(--success); }
    .jo-fail { color: var(--danger); background: rgba(242, 85, 90, 0.05); }
    .jo-warn { color: var(--warning); }
    .jo-info { color: var(--text-1); }
    .jo-empty { padding: 18px 14px; color: var(--text-3); font-family: var(--font); font-size: 12.5px; }
    .jo-cursor { width: 7px; height: 13px; margin: 2px 14px; background: var(--text-2); animation: jo-blink 1s steps(1) infinite; }
    .jo-spinner { width: 11px; height: 11px; border-radius: 50%; border: 2px solid var(--border-strong); border-top-color: var(--text-1); animation: jo-spin 0.7s linear infinite; }
    @keyframes jo-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }
    @keyframes jo-blink { 50% { opacity: 0; } }
    @keyframes jo-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .jo-line, .jo-cursor, .jo-status mat-icon { animation: none; } }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class JobOutputComponent implements AfterViewChecked {
  @Input() lines: string[] = [];
  @Input() status: JobStatus | null = null;
  @Input() title = '';
  @Input() durationMs: number | null | undefined = null;
  @Input() placeholder = 'No output yet.';
  @Input() passedLabel = 'Passed';
  @Input() failedLabel = 'Failed';

  @ViewChild('body') private body?: ElementRef<HTMLElement>;
  copied = false;
  private stick = true;
  private renderedCount = 0;

  readonly kind = classifyLine;

  constructor(private cdr: ChangeDetectorRef) {}

  onScroll(): void {
    const el = this.body?.nativeElement;
    if (el) this.stick = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  }

  ngAfterViewChecked(): void {
    const el = this.body?.nativeElement;
    if (!el || this.lines.length === this.renderedCount) return;
    if (this.lines.length < this.renderedCount) this.stick = true;
    this.renderedCount = this.lines.length;
    if (this.stick) el.scrollTop = el.scrollHeight;
  }

  copy(): void {
    navigator.clipboard?.writeText(this.lines.join('\n')).then(() => {
      this.copied = true;
      this.cdr.markForCheck();
      setTimeout(() => {
        this.copied = false;
        this.cdr.markForCheck();
      }, 1400);
    });
  }
}
