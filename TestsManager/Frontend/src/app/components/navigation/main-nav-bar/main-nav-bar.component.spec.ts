import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';

import { MainNavBarComponent } from './main-nav-bar.component';

describe('MainNavBarComponent', () => {
  let fixture: ComponentFixture<MainNavBarComponent>;
  let http: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MainNavBarComponent],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()]
    }).compileComponents();

    fixture = TestBed.createComponent(MainNavBarComponent);
    http = TestBed.inject(HttpTestingController);
    fixture.detectChanges();
  });

  it('lists repositories under a Repositories section and has no brand icon', () => {
    http.expectOne(req => req.url.endsWith('/repositories')).flush([
      { id: 2, name: 'shop-web', url: '', user: '', token: '', directory: 'C:/r/shop' },
      { id: 1, name: 'canvas-demo', url: '', user: '', token: '', directory: 'C:/r/canvas' }
    ]);
    fixture.detectChanges();
    const el: HTMLElement = fixture.nativeElement;

    const titles = Array.from(el.querySelectorAll('.nav-section-title')).map(t => t.textContent!.trim().split(/\s+/)[0]);
    expect(titles).toEqual(['Repositories', 'Sessions']);

    const repos = Array.from(el.querySelectorAll<HTMLAnchorElement>('a.nav-repo'));
    expect(repos.map(a => a.querySelector('.nav-repo-name')?.textContent?.trim())).toEqual(['canvas-demo', 'shop-web']);
    expect(repos.map(a => a.querySelector('.nav-avatar')?.textContent?.trim())).toEqual(['CD', 'SW']);
    expect(repos[0].getAttribute('href')).toBe('/repo/1');
    expect(el.querySelector('a.nav-head-btn')?.getAttribute('href')).toBe('/repositories');
    expect(el.querySelector('.nav-brand mat-icon')).toBeNull();
  });
});
