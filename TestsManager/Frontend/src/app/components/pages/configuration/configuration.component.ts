import { ChangeDetectorRef, Component, OnDestroy, OnInit, inject } from '@angular/core';
import { KeyValuePipe } from '@angular/common';
import { Subscription } from 'rxjs';
import { FormsModule } from '@angular/forms';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { ConfigurationHttpService } from '../../../services/configuration-http-service';
import { RecordingSessionService } from '../../../services/recording-session-service';
import { PythonHttpService } from '../../../services/python-http-service';
import { RepositoriesHttpService } from '../../../services/repositories-http-service';
import { JobSummary, PythonStatus } from '../../../models/python';
import { JobOutputComponent } from '../../../shared/job-output/job-output.component';

@Component({
  selector: 'app-configuration',
  standalone: true,
  imports: [FormsModule, KeyValuePipe, MatIconModule, MatProgressSpinnerModule, JobOutputComponent],
  templateUrl: './configuration.component.html',
  styleUrl: './configuration.component.css'
})
export class ConfigurationComponent implements OnInit, OnDestroy {
  databasePath = '';
  defaultDatabasePath = '';
  isSaving = false;
  isConfirmOpen = false;

  private _snackBar = inject(MatSnackBar);

  constructor(
    private configService: ConfigurationHttpService,
    private recordingSessionService: RecordingSessionService,
    private cdr: ChangeDetectorRef,
    private pythonService: PythonHttpService,
    private repositoriesService: RepositoriesHttpService
  ) {}

  ngOnInit(): void {
    this.load();
    this.refreshPython();
  }

  ngOnDestroy(): void {
    this.installStream?.unsubscribe();
  }

  // ---------------------------------------------------------------------------
  // Python environment (runs recorded tests): status + install / repair
  // ---------------------------------------------------------------------------

  python: PythonStatus | null = null;
  pythonLoading = false;
  pythonError: string | null = null;
  installJob: JobSummary | null = null;
  installLines: string[] = [];
  private installStream?: Subscription;

  get installing(): boolean {
    return this.installJob?.status === 'running';
  }

  get packageCount(): number {
    return this.python ? Object.values(this.python.packages).filter(Boolean).length : 0;
  }

  get packageTotal(): number {
    return this.python ? Object.keys(this.python.packages).length : 0;
  }

  refreshPython(): void {
    this.pythonLoading = true;
    this.pythonService.status().subscribe({
      next: status => {
        this.python = status;
        this.pythonError = null;
        this.pythonLoading = false;
        this.cdr.detectChanges();
      },
      error: () => {
        this.pythonError = 'Could not read the Python environment status from the backend.';
        this.pythonLoading = false;
        this.cdr.detectChanges();
      }
    });
  }

  installPython(): void {
    this.pythonService.install().subscribe({
      next: job => {
        this.installJob = job;
        this.installLines = [];
        this.installStream?.unsubscribe();
        this.installStream = this.pythonService.streamJob(job.id).subscribe(event => {
          if (event.type === 'start') {
            this.installJob = event.summary;
            this.installLines = [];
          } else if (event.type === 'line') {
            this.installLines = [...this.installLines, event.line];
          } else {
            this.installJob = event.summary;
            this.openSnackBar(event.summary.status === 'passed' ? 'Python environment is ready.' : 'Python environment setup failed — see the output.');
            this.refreshPython();
          }
          this.cdr.detectChanges();
        });
        this.cdr.detectChanges();
      },
      error: () => this.openSnackBar('Could not start the installer.')
    });
  }

  load(): void {
    this.configService.getConfiguration().subscribe({
      next: (cfg) => {
        this.databasePath = cfg.databasePath;
        this.defaultDatabasePath = cfg.defaultDatabasePath;
        this.cdr.detectChanges();
      },
      error: () => this.openSnackBar('Failed to load configuration.')
    });
  }

  resetToDefault(): void {
    this.databasePath = this.defaultDatabasePath;
  }

  requestSave(): void {
    if (!this.databasePath?.trim()) {
      this.openSnackBar('Database path is required.');
      return;
    }
    this.isConfirmOpen = true;
    this.cdr.detectChanges();
  }

  cancelSave(): void {
    this.isConfirmOpen = false;
    this.cdr.detectChanges();
  }

  confirmSave(): void {
    this.isConfirmOpen = false;
    this.isSaving = true;
    this.cdr.detectChanges();

    this.configService.updateConfiguration(this.databasePath.trim()).subscribe({
      next: (cfg) => {
        this.databasePath = cfg.databasePath;
        // The backend terminated the sessions — drop them from the menu too.
        this.recordingSessionService.clearSessions();
        // Another database means another set of repositories in the navigation.
        this.repositoriesService.refresh();
        this.isSaving = false;
        const terminated = cfg.terminatedSessions ?? 0;
        this.openSnackBar(
          `Database updated.${terminated ? ` ${terminated} recording session(s) ended.` : ''}`
        );
        this.cdr.detectChanges();
      },
      error: () => {
        this.isSaving = false;
        this.openSnackBar('Failed to update database path. Previous database kept.');
        this.cdr.detectChanges();
      }
    });
  }

  openSnackBar(message: string): void {
    this._snackBar.open(message, 'Close', { duration: 4000 });
  }
}
