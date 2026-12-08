import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnDestroy,
  OnInit,
  Output,
  ViewChild
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { Subscription } from 'rxjs';
import { AiAvailability } from '../../models/ai';
import { AiHttpService } from '../../services/ai-http-service';

/**
 * The AI ✦ button in the corner of the narrative editor. Opens a small popover with
 * optional instructions and "Generate"; when AI isn't usable it explains why and links
 * to Configuration. Shimmers while `busy` (click again to cancel).
 */
@Component({
  selector: 'app-ai-button',
  standalone: true,
  imports: [FormsModule, RouterLink, MatIconModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <button type="button" class="ai-btn" data-ai-button
      [class.busy]="busy" [class.unavailable]="!busy && (!canGenerate || !hasText)" [class.open]="open"
      [attr.aria-expanded]="open" aria-haspopup="dialog" [attr.aria-label]="tooltip" [title]="tooltip"
      (click)="toggle()" (mouseenter)="check()" (focus)="check()">
      <svg class="ai-spark" viewBox="0 0 24 24" aria-hidden="true">
        <defs>
          <linearGradient [attr.id]="gradientId" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stop-color="#9aa5ff" />
            <stop offset="0.55" stop-color="#c879ff" />
            <stop offset="1" stop-color="#4cc3e0" />
          </linearGradient>
        </defs>
        <path class="ai-star big" [attr.fill]="'url(#' + gradientId + ')'"
          d="M10 3.5c.5 3.6 2.4 5.5 6 6-3.6.5-5.5 2.4-6 6-.5-3.6-2.4-5.5-6-6 3.6-.5 5.5-2.4 6-6Z" />
        <path class="ai-star small" [attr.fill]="'url(#' + gradientId + ')'"
          d="M18 13.5c.25 1.8 1.2 2.75 3 3-1.8.25-2.75 1.2-3 3-.25-1.8-1.2-2.75-3-3 1.8-.25 2.75-1.2 3-3Z" />
        <path class="ai-star tiny" [attr.fill]="'url(#' + gradientId + ')'"
          d="M17.5 2.5c.15 1 .65 1.5 1.5 1.65-.85.15-1.35.65-1.5 1.6-.15-.95-.65-1.45-1.5-1.6.85-.15 1.35-.65 1.5-1.65Z" />
      </svg>
    </button>

    @if (open) {
      <div class="ai-pop" role="dialog" aria-label="Generate Gherkin with AI" data-ai-popover (keydown.escape)="close()">
        @if (!availability || availability.state === 'loading') {
          <div class="ai-pop-loading"><span class="skeleton" style="width: 70%"></span><span class="skeleton" style="width: 45%"></span></div>
        } @else if (!availability.ready) {
          <div class="ai-pop-title"><mat-icon>info</mat-icon>AI is unavailable</div>
          <p class="ai-pop-text" data-ai-reason>{{ availability.message }}</p>
          <div class="ai-pop-actions">
            <button type="button" class="btn btn-ghost" (click)="recheck()">Check again</button>
            <a class="btn btn-primary" routerLink="/configuration" (click)="close()" data-ai-config-link><mat-icon>settings</mat-icon>Configuration</a>
          </div>
        } @else if (!hasText) {
          <div class="ai-pop-title"><mat-icon>edit_note</mat-icon>Write the plan first</div>
          <p class="ai-pop-text">Describe the test in your own words in the narrative, then generate Gherkin from it.</p>
        } @else {
          <div class="ai-pop-title"><span class="ai-pop-spark">✦</span>{{ hasGherkin ? 'Regenerate Gherkin' : 'Generate Gherkin' }} from the narrative</div>
          <p class="ai-pop-text">
            Copilot writes scenarios and steps, each quoting the narrative text it came from. You review every change before
            it is saved; the narrative itself is never changed.
          </p>
          <label class="ai-pop-label" for="aiInstructions">Instructions <span class="field-optional">optional</span></label>
          <textarea #instructionsBox id="aiInstructions" class="textarea ai-pop-input" rows="3" [(ngModel)]="instructions"
            placeholder="e.g. one scenario per path · write steps in English · keep it short" (keydown)="onKey($event)"></textarea>
          <div class="ai-pop-actions">
            <span class="ai-pop-hint"><span class="kbd">Ctrl</span>+<span class="kbd">Enter</span></span>
            <button type="button" class="btn btn-primary ai-go" (click)="go()" data-ai-generate>
              <span class="ai-pop-spark">✦</span>{{ hasGherkin ? 'Regenerate' : 'Generate' }}
            </button>
          </div>
        }
      </div>
    }
  `,
  styleUrl: './ai-button.component.css'
})
export class AiButtonComponent implements OnInit, OnDestroy {
  /** Generation in progress: the button shimmers; clicking cancels. */
  @Input() busy = false;
  /** The narrative has text to generate from. */
  @Input() hasText = false;
  /** The plan already has Gherkin (labels say Regenerate). */
  @Input() hasGherkin = false;
  @Input() instructions = '';

  @Output() generate = new EventEmitter<string>();
  @Output() cancel = new EventEmitter<void>();

  @ViewChild('instructionsBox') private instructionsBox?: ElementRef<HTMLTextAreaElement>;

  availability: AiAvailability | null = null;
  open = false;
  readonly gradientId = `ai-grad-${Math.random().toString(36).slice(2, 8)}`;
  private sub?: Subscription;

  constructor(private ai: AiHttpService, private host: ElementRef<HTMLElement>, private cdr: ChangeDetectorRef) {}

  ngOnInit(): void {
    this.check();
  }

  ngOnDestroy(): void {
    this.sub?.unsubscribe();
  }

  get canGenerate(): boolean {
    return !!this.availability?.ready;
  }

  get tooltip(): string {
    if (this.busy) return 'Generating Gherkin… (click to cancel)';
    if (!this.availability || this.availability.state === 'loading') return 'Checking AI…';
    if (!this.availability.ready) return this.availability.message;
    return this.hasText ? this.availability.message : 'Write the narrative first, then generate Gherkin from it';
  }

  check(force = false): void {
    this.sub?.unsubscribe();
    this.sub = this.ai.availability(force).subscribe(a => {
      this.availability = a;
      this.cdr.markForCheck();
    });
  }

  recheck(): void {
    this.availability = null;
    this.check(true);
  }

  toggle(): void {
    if (this.busy) {
      this.cancel.emit();
      return;
    }
    if (this.open) {
      this.close();
      return;
    }
    this.open = true;
    this.check();
    this.cdr.markForCheck();
    setTimeout(() => this.instructionsBox?.nativeElement.focus());
  }

  close(): void {
    this.open = false;
    this.cdr.markForCheck();
  }

  go(): void {
    if (!this.canGenerate || !this.hasText) return;
    this.open = false;
    this.generate.emit(this.instructions);
    this.cdr.markForCheck();
  }

  onKey(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.go();
    }
  }

  @HostListener('document:pointerdown', ['$event'])
  onOutside(event: PointerEvent): void {
    if (this.open && !this.host.nativeElement.contains(event.target as Node)) this.close();
  }
}
