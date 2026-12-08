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
import { AiHttpService, aiError } from '../../../services/ai-http-service';
import { AiConnectionResult, AiErrorBody, AiModelInfo, AiState, AiStatus, aiStateOf } from '../../../models/ai';

export { aiStateOf } from '../../../models/ai';
export type { AiState } from '../../../models/ai';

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
    private repositoriesService: RepositoriesHttpService,
    private aiService: AiHttpService
  ) {}

  ngOnInit(): void {
    this.load();
    this.refreshPython();
    this.refreshAi();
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

  // ---------------------------------------------------------------------------
  // AI (GitHub Copilot): token, model, connection test. The token is write-only.
  // ---------------------------------------------------------------------------

  ai: AiStatus | null = null;
  aiLoading = false;
  aiUnavailable: AiErrorBody | null = null;
  aiModels: AiModelInfo[] = [];
  aiModelsError: string | null = null;
  tokenInput = '';
  showToken = false;
  aiSaving = false;
  aiTesting = false;
  aiTest: AiConnectionResult | null = null;
  aiTokenError: string | null = null;

  get aiState(): AiState {
    return aiStateOf(this.ai, this.aiUnavailable);
  }

  get aiStateLabel(): string {
    switch (this.aiState) {
      case 'connected': return 'Connected';
      case 'not-configured': return 'Not configured';
      case 'rejected': return 'Token rejected';
      case 'sdk-error': return 'SDK error';
      case 'unavailable': return 'Unavailable';
      default: return 'Checking…';
    }
  }

  get tokenSourceLabel(): string {
    switch (this.ai?.tokenSource) {
      case 'keyring': return 'Windows Credential Manager';
      case 'file': return 'local file (credential store unavailable)';
      case 'env': return 'THOTH_GITHUB_TOKEN environment variable';
      default: return '';
    }
  }

  /** The configured model first, so a model missing from the list is still selectable. */
  get aiModelOptions(): AiModelInfo[] {
    const current = this.ai?.model ?? 'auto';
    const list = this.aiModels.length ? this.aiModels : [{ id: 'auto', name: 'Auto', enabled: true }];
    return list.some(m => m.id === current) ? list : [{ id: current, name: current, enabled: true }, ...list];
  }

  refreshAi(refresh = false): void {
    this.aiLoading = true;
    this.aiService.status(refresh).subscribe({
      next: status => this.applyAiStatus(status),
      error: err => {
        this.ai = null;
        this.aiUnavailable = aiError(err);
        this.aiLoading = false;
        this.cdr.detectChanges();
      }
    });
  }

  private applyAiStatus(status: AiStatus): void {
    this.ai = status;
    this.aiUnavailable = null;
    this.aiLoading = false;
    if (this.aiState === 'connected') {
      this.loadAiModels();
    } else {
      this.aiModels = [];
    }
    this.cdr.detectChanges();
  }

  loadAiModels(): void {
    this.aiService.models().subscribe({
      next: result => {
        this.aiModels = result.models;
        this.aiModelsError = null;
        this.cdr.detectChanges();
      },
      error: err => {
        this.aiModelsError = aiError(err).error;
        this.cdr.detectChanges();
      }
    });
  }

  saveToken(): void {
    const token = this.tokenInput.trim();
    if (!token) {
      this.aiTokenError = 'Paste a GitHub token first.';
      return;
    }
    this.aiSaving = true;
    this.aiTokenError = null;
    this.aiService.saveConfig({ token }).subscribe({
      next: status => {
        this.tokenInput = '';
        this.showToken = false;
        this.aiSaving = false;
        this.aiTest = null;
        this.applyAiStatus(status);
        this.openSnackBar(status.auth?.isAuthenticated ? `Token saved. Signed in as ${status.auth.login}.` : 'Token saved.');
      },
      error: err => {
        this.aiSaving = false;
        this.aiTokenError = aiError(err).error;
        this.cdr.detectChanges();
      }
    });
  }

  removeToken(): void {
    this.aiSaving = true;
    this.aiService.saveConfig({ token: null }).subscribe({
      next: status => {
        this.aiSaving = false;
        this.aiTest = null;
        this.applyAiStatus(status);
        this.openSnackBar('Token removed.');
      },
      error: err => {
        this.aiSaving = false;
        this.openSnackBar(aiError(err).error);
        this.cdr.detectChanges();
      }
    });
  }

  setModel(model: string): void {
    this.aiService.saveConfig({ model }).subscribe({
      next: status => {
        this.ai = status;
        this.cdr.detectChanges();
      },
      error: err => this.openSnackBar(aiError(err).error)
    });
  }

  /** Tests the typed (unsaved) token when there is one, otherwise the stored token. */
  testAiConnection(): void {
    const typed = this.tokenInput.trim() || undefined;
    this.aiTesting = true;
    this.aiTest = null;
    this.aiService.testConnection(typed).subscribe({
      next: result => {
        this.aiTesting = false;
        this.aiTest = result;
        if (!typed) {
          this.refreshAi(true);
        }
        this.cdr.detectChanges();
      },
      error: err => {
        const body = aiError(err);
        this.aiTesting = false;
        this.aiTest = { ok: false, code: body.code, error: body.error };
        if (body.code === 'ai_unavailable') {
          this.aiUnavailable = body;
          this.ai = null;
        }
        this.cdr.detectChanges();
      }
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
