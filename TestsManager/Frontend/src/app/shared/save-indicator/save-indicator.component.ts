import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output } from '@angular/core';
import { DatePipe } from '@angular/common';
import { MatIconModule } from '@angular/material/icon';
import { SaveState } from '../../models/session';

/** Compact auto-save status: saved / saving / pending / conflict (with overwrite) / error. */
@Component({
  selector: 'app-save-indicator',
  standalone: true,
  imports: [DatePipe, MatIconModule],
  template: `
    @if (state; as s) {
      <span class="si" [class]="'si-' + s.status" [title]="tooltip(s)" role="status" aria-live="polite">
        @switch (s.status) {
          @case ('saved') { <mat-icon>cloud_done</mat-icon><span>Saved {{ s.savedAt | date: 'HH:mm:ss' }}</span> }
          @case ('saving') { <span class="si-spinner"></span><span>Saving…</span> }
          @case ('pending') { <span class="si-dot"></span><span>Unsaved changes</span> }
          @case ('conflict') {
            <mat-icon>warning_amber</mat-icon><span>File changed on disk</span>
            @if (overwritable) { <button type="button" class="si-action" (click)="overwrite.emit()">Overwrite</button> }
            @if (reloadable) { <button type="button" class="si-action" (click)="reload.emit()">Reload</button> }
          }
          @case ('error') { <mat-icon>error_outline</mat-icon><span>Save failed</span><button type="button" class="si-action" (click)="retry.emit()">Retry</button> }
          @case ('unbound') { <mat-icon>cloud_off</mat-icon><span>Not saved — no repository</span> }
          @default { <mat-icon>cloud_queue</mat-icon><span>Auto-save on</span> }
        }
      </span>
    }
  `,
  styles: [`
    .si { display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--radius-pill);
      font-size: 12px; color: var(--text-2); white-space: nowrap; background: var(--surface-1); transition: color var(--dur-2) ease, border-color var(--dur-2) ease, background-color var(--dur-2) ease; }
    .si mat-icon { font-size: 15px; width: 15px; height: 15px; }
    .si-saved { color: var(--success); border-color: rgba(62, 207, 142, 0.3); }
    .si-saved mat-icon { animation: tick-pop var(--dur-3) var(--ease-out); }
    .si-pending { color: var(--warning); }
    .si-conflict, .si-error { color: var(--danger); border-color: rgba(242, 85, 90, 0.4); background: var(--danger-soft); }
    .si-unbound { color: var(--text-3); }
    .si-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--warning); animation: rec-pulse 1.6s infinite; }
    .si-spinner { width: 11px; height: 11px; border-radius: 50%; border: 2px solid var(--border-strong); border-top-color: var(--text-1); animation: si-spin 0.7s linear infinite; }
    .si-action { margin-left: 2px; padding: 0 6px; height: 18px; border: 1px solid currentColor; border-radius: var(--radius-pill); background: transparent; color: inherit; font: inherit; font-size: 11px; cursor: pointer; }
    .si-action:hover { background: rgba(255, 255, 255, 0.06); }
    @keyframes si-spin { to { transform: rotate(360deg); } }
  `],
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class SaveIndicatorComponent {
  @Input() state: SaveState | null = null;
  @Input() overwritable = true;
  @Input() reloadable = false;
  @Output() overwrite = new EventEmitter<void>();
  @Output() reload = new EventEmitter<void>();
  @Output() retry = new EventEmitter<void>();

  tooltip(s: SaveState): string {
    return [s.message, s.path ? `thot/${s.path}` : ''].filter(Boolean).join('\n');
  }
}
