import { Component, OnDestroy } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { MainNavBarComponent } from "./components/navigation/main-nav-bar/main-nav-bar.component";
import { ElectronIpcService } from './services/electron-ipc-service';
import { ConfigurationProviderService } from './services/configuration-provider-service';
import { InternalEventsBusService } from './services/internal-events-bus-service';
import { routeTransition } from './shared/animations';
@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet, MainNavBarComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
  animations: [routeTransition]
})
export class AppComponent implements OnDestroy {
  title = 'thot-test-manager';
  navBarExpanded = true;
  reducedMotion = false;

  private motionQuery?: MediaQueryList;
  private readonly onMotionChange = (e: MediaQueryListEvent) => (this.reducedMotion = e.matches);
  
  constructor(private ipcService: ElectronIpcService, private configurationProviderService: ConfigurationProviderService, private internalEventsBusService: InternalEventsBusService) {
    if (typeof window !== 'undefined' && window.matchMedia) {
      this.motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = this.motionQuery.matches;
      this.motionQuery.addEventListener('change', this.onMotionChange);
    }
  }

  ngOnDestroy(): void {
    this.motionQuery?.removeEventListener('change', this.onMotionChange);
  }

  onNavBarToggled(isExpanded: boolean) {
    this.navBarExpanded = isExpanded;
  }

  /** Animation state per route pattern (param changes within a route don't re-animate). */
  routeKey(outlet: RouterOutlet): string {
    return outlet.isActivated ? outlet.activatedRoute.routeConfig?.path ?? '' : '';
  }
}
