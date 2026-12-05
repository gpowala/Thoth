import {
  AfterViewInit,
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  NgZone,
  OnDestroy,
  Output,
  ViewChild
} from '@angular/core';
import { NavigationEnd, Router, RouterModule } from '@angular/router';
import { CommonModule } from '@angular/common';
import { MatIconModule } from '@angular/material/icon';
import { Observable, Subscription, filter } from 'rxjs';
import { RecordingSessionService } from '../../../services/recording-session-service';
import { Session } from '../../../models/session';
import { Repository } from '../../../models/repository';
import { RepositoriesHttpService } from '../../../services/repositories-http-service';

type SessionState = 'recording' | 'stopped' | 'waiting';

@Component({
  selector: 'app-main-nav-bar',
  standalone: true,
  imports: [CommonModule, RouterModule, MatIconModule],
  templateUrl: './main-nav-bar.component.html',
  styleUrl: './main-nav-bar.component.css'
})
export class MainNavBarComponent implements AfterViewInit, OnDestroy {
  isExpanded = true;
  sessions$: Observable<Session[]>;
  repositories: Repository[] = [];
  reposLoaded = false;

  /** Sliding highlight that follows the active nav item. */
  indicator = { top: 0, height: 0, visible: false, ready: false };

  @Output() navBarToggled = new EventEmitter<boolean>();
  @ViewChild('nav', { static: true }) private navRef!: ElementRef<HTMLElement>;

  private subscriptions = new Subscription();
  private resizeObserver?: ResizeObserver;
  private rafId: number | null = null;

  constructor(
    public router: Router,
    private recordingSessionService: RecordingSessionService,
    private repositoriesService: RepositoriesHttpService,
    private zone: NgZone,
    private cdr: ChangeDetectorRef
  ) {
    this.sessions$ = this.recordingSessionService.sessions$;
  }

  ngAfterViewInit(): void {
    this.subscriptions.add(
      this.router.events
        .pipe(filter(e => e instanceof NavigationEnd))
        .subscribe(() => this.scheduleIndicatorUpdate())
    );
    this.subscriptions.add(this.sessions$.subscribe(() => this.scheduleIndicatorUpdate()));
    this.subscriptions.add(
      this.repositoriesService.repositories$.subscribe(repos => {
        if (!repos) return;
        this.repositories = [...repos].sort((a, b) => a.name.localeCompare(b.name));
        this.reposLoaded = true;
        this.cdr.detectChanges();
        this.scheduleIndicatorUpdate();
      })
    );
    this.repositoriesService.refresh();

    if (typeof ResizeObserver !== 'undefined') {
      this.zone.runOutsideAngular(() => {
        this.resizeObserver = new ResizeObserver(() => this.scheduleIndicatorUpdate());
        this.resizeObserver.observe(this.navRef.nativeElement);
      });
    }
    this.scheduleIndicatorUpdate();
  }

  ngOnDestroy(): void {
    this.subscriptions.unsubscribe();
    this.resizeObserver?.disconnect();
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
    }
  }

  /** Two-letter monogram: "canvas-demo" -> "CD", "Shop" -> "SH". */
  initials(name: string): string {
    const words = (name || '?').split(/[\s_\-.]+/).filter(Boolean);
    return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? '?').slice(0, 2)).toUpperCase();
  }

  /** Stable per-name hue for the monogram. */
  hue(name: string): number {
    let h = 0;
    for (const ch of name || '') h = (h * 31 + ch.charCodeAt(0)) % 360;
    return h;
  }

  sessionState(session: Session): SessionState {
    if (session.status.isActive) {
      return 'recording';
    }
    if (session.hasBeenActive) {
      return 'stopped';
    }
    return 'waiting';
  }

  sessionStateLabel(session: Session): string {
    switch (this.sessionState(session)) {
      case 'recording': return 'Recording';
      case 'stopped': return 'Stopped';
      default: return 'Waiting to connect';
    }
  }

  toggleNavBar() {
    this.isExpanded = !this.isExpanded;
    this.navBarToggled.emit(this.isExpanded);
    this.scheduleIndicatorUpdate();
  }

  /** Measure after RouterLinkActive has applied its classes (next frame). */
  scheduleIndicatorUpdate(): void {
    if (this.rafId !== null) {
      return;
    }
    this.zone.runOutsideAngular(() => {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.zone.run(() => this.updateIndicator());
      });
    });
  }

  private updateIndicator(): void {
    const nav = this.navRef.nativeElement;
    const active = nav.querySelector<HTMLElement>('.nav-item.active');
    const next = { ...this.indicator };

    if (!active) {
      next.visible = false;
    } else {
      const navRect = nav.getBoundingClientRect();
      const rect = active.getBoundingClientRect();
      const scroller = active.closest<HTMLElement>('.nav-scroll');
      let visible = true;
      if (scroller) {
        const s = scroller.getBoundingClientRect();
        visible = rect.bottom > s.top + 4 && rect.top < s.bottom - 4;
      }
      next.top = rect.top - navRect.top;
      next.height = rect.height;
      next.visible = visible;
    }

    const changed =
      next.top !== this.indicator.top ||
      next.height !== this.indicator.height ||
      next.visible !== this.indicator.visible;
    if (!changed && this.indicator.ready) {
      return;
    }
    this.indicator = next;
    this.cdr.detectChanges();

    // Enable the slide transition only after the first placement.
    if (!this.indicator.ready && this.indicator.visible) {
      requestAnimationFrame(() => {
        this.indicator = { ...this.indicator, ready: true };
        this.cdr.detectChanges();
      });
    }
  }
}
