import { Component, ChangeDetectionStrategy, ChangeDetectorRef, inject } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { Repository } from '../../../models/repository';
import { RepositoriesHttpService } from '../../../services/repositories-http-service';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { DataTableCellDirective, DataTableColumn, DataTableComponent } from '../../../shared/data-table/data-table.component';

@Component({
  selector: 'app-repositories',
  standalone: true,
  imports: [
    MatIconModule,
    FormsModule,
    MatProgressSpinnerModule,
    DataTableComponent,
    DataTableCellDirective
  ],
  templateUrl: './repositories.component.html',
  styleUrl: './repositories.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class RepositoriesComponent {
  repositories: Repository[] = [];
  isLoadingRepositories = true;

  readonly columns: DataTableColumn<Repository>[] = [
    { key: 'id', label: 'ID', sortable: true, width: '64px', cellClass: 'dt-cell-muted dt-cell-mono' },
    { key: 'name', label: 'Name', sortable: true, cellClass: 'dt-cell-strong' },
    { key: 'url', label: 'URL', sortable: true },
    { key: 'user', label: 'User', sortable: true },
    { key: 'directory', label: 'Local directory', sortable: true, cellClass: 'dt-cell-muted' },
    { key: 'actions', label: '', width: '56px', align: 'right' }
  ];

  readonly trackRepository = (repo: Repository) => repo.id;

  repositoryName: string = "";
  repositoryUrl: string = "";
  repositoryUser: string = "";
  repositoryToken: string = "";
  repositoryLocalDirectory: string = "";

  private _snackBar = inject(MatSnackBar);
  isCloningRespotitory: boolean = false;
  isSelectingDirectory: boolean = false;
  isDirectoryDialogOpen: boolean = false;
  isAddRepositoryDialogOpen: boolean = false;
  existingRepoDetected: boolean = false;
  directoryDialogMessage: string = "";
  currentDirectoryPath: string = "";
  currentDirectoryParentPath: string = "";
  isCurrentDirectoryRoot: boolean = true;
  directoryEntries: { name: string; path: string; hasChildren: boolean }[] = [];

  constructor(
    private repositoryHttpService: RepositoriesHttpService,
    private cdr: ChangeDetectorRef,
    private router: Router
  ) {
    this.getRepositories();
  }

  openRepository(repo: Repository): void {
    this.router.navigate(['/repo', repo.id]);
  }

  browseForDirectory() {
    this.directoryDialogMessage = "";
    this.isDirectoryDialogOpen = true;
    this.cdr.detectChanges();
    const initialPath = this.repositoryLocalDirectory?.trim();
    this.loadDirectoryEntries(initialPath ? initialPath : undefined, Boolean(initialPath));
  }

  openAddRepositoryDialog() {
    this.isAddRepositoryDialogOpen = true;
    this.cdr.detectChanges();
  }

  closeAddRepositoryDialog() {
    if (this.isCloningRespotitory) {
      return;
    }
    this.isAddRepositoryDialogOpen = false;
    this.cdr.detectChanges();
  }

  closeDirectoryDialog() {
    if (this.isSelectingDirectory) {
      return;
    }
    this.isDirectoryDialogOpen = false;
    this.directoryDialogMessage = "";
    this.cdr.detectChanges();
  }

  selectCurrentDirectory() {
    if (!this.currentDirectoryPath) {
      this.directoryDialogMessage = "Select a folder before continuing.";
      this.cdr.detectChanges();
      return;
    }
    const selected = this.currentDirectoryPath;
    this.repositoryLocalDirectory = selected;
    this.isDirectoryDialogOpen = false;
    this.directoryDialogMessage = "";
    this.existingRepoDetected = false;
    this.cdr.detectChanges();

    // Inspect the folder — if it already holds a git repo, prefill the details.
    this.repositoryHttpService.inspectDirectory(selected).subscribe({
      next: (info) => {
        if (info.isGitRepo) {
          this.existingRepoDetected = true;
          if (info.name) this.repositoryName = info.name;
          if (info.url) this.repositoryUrl = info.url;
          if (info.user) this.repositoryUser = info.user;
        } else {
          this.existingRepoDetected = false;
        }
        this.cdr.detectChanges();
      },
      error: () => {
        // Inspection failed — leave the fields as they are.
        this.existingRepoDetected = false;
        this.cdr.detectChanges();
      }
    });
  }

  loadDirectoryEntries(path?: string, allowFallback: boolean = false) {
    if (this.isSelectingDirectory) {
      return;
    }

    this.isSelectingDirectory = true;
    this.directoryDialogMessage = "";
    this.cdr.detectChanges();

    this.repositoryHttpService.listDirectories(path).subscribe({
      next: (response) => {
        this.isSelectingDirectory = false;
        this.currentDirectoryPath = response.currentPath;
        this.currentDirectoryParentPath = response.parentPath;
        this.isCurrentDirectoryRoot = response.isRoot;
        this.directoryEntries = response.entries;
        this.cdr.detectChanges();
      },
      error: () => {
        this.isSelectingDirectory = false;
        if (allowFallback && path) {
          this.directoryDialogMessage = "Selected path was not found. Showing roots instead.";
          this.cdr.detectChanges();
          this.loadDirectoryEntries();
          return;
        }
        this.directoryDialogMessage = "Unable to load directories.";
        this.cdr.detectChanges();
      }
    });
  }

  openDirectory(entry: { name: string; path: string; hasChildren: boolean }) {
    this.loadDirectoryEntries(entry.path);
  }

  goUpDirectory() {
    if (this.isCurrentDirectoryRoot) {
      return;
    }
    if (!this.currentDirectoryParentPath) {
      this.loadDirectoryEntries();
      return;
    }
    this.loadDirectoryEntries(this.currentDirectoryParentPath);
  }

  getRepositories(): void {
    this.repositoryHttpService.getRepositories().subscribe({
      next: (repos: Repository[]) => {
        this.repositories = repos;
        this.isLoadingRepositories = false;
        this.cdr.detectChanges();
      },
      error: (error) => {
        console.error('Error fetching repositories:', error);
        this.isLoadingRepositories = false;
        this.cdr.detectChanges();
      }
    });
  }

  registerRepository(): void {
    if (!this.repositoryName || !this.repositoryUrl || !this.repositoryUser || !this.repositoryToken || !this.repositoryLocalDirectory) {
      this.openSnackBar('Please fill in all fields!', 'Close');
      return;
    }

    this.isCloningRespotitory = true;

    const newRepository: Repository = {
      id: 0, // The backend will assign the actual ID
      name: this.repositoryName,
      url: this.repositoryUrl,
      user: this.repositoryUser,
      token: this.repositoryToken,
      directory: this.repositoryLocalDirectory
    };

    this.repositoryHttpService.registerRepository(newRepository).subscribe({
      next: (registeredRepo: Repository) => {
        this.getRepositories();

        this.clearNewRepositoryData();

        this.isCloningRespotitory = false;
        this.isAddRepositoryDialogOpen = false;
        this.cdr.detectChanges()

        this.openSnackBar('Repository registered successfully!', 'Close');
      },
      error: (error) => {
        this.getRepositories();

        this.clearNewRepositoryData();

        this.isCloningRespotitory = false;
        this.cdr.detectChanges()

        this.openSnackBar(`Failed to register repository! Error: ${error}`, 'Close');
      }
    });
  }

  unregisterRepository(repositoryId: number): void {
    this.repositoryHttpService.unregisterRepository(repositoryId.toString()).subscribe({
      next: () => {
        this.repositories = this.repositories.filter(repo => repo.id !== repositoryId);
        this.cdr.detectChanges();
        console.log('Repository unregistered successfully');
        this.getRepositories();
      },
      error: (error) => {
        console.error('Error unregistering repository:', error);
      }
    });
  }

  clearNewRepositoryData() {
    this.repositoryName = "";
    this.repositoryUrl = "";
    this.repositoryUser = "";
    this.repositoryToken = "";
    this.repositoryLocalDirectory = "";
    this.existingRepoDetected = false;
  }

  openSnackBar(message: string, action: string) {
    this._snackBar.open(message, action);
  }
}
