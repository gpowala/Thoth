import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { BehaviorSubject, Observable, tap } from 'rxjs';
import { Repository } from '../models/repository';
import { ConfigurationProviderService } from './configuration-provider-service';


@Injectable({
  providedIn: 'root'
})
export class RepositoriesHttpService {
  /** Last loaded repository list, shared by the navigation and the Repositories page. */
  private readonly repositoriesSubject = new BehaviorSubject<Repository[] | null>(null);
  readonly repositories$ = this.repositoriesSubject.asObservable();

  constructor(private configurationProviderService: ConfigurationProviderService, private http: HttpClient) {}

  /** Reloads the shared list (navigation) without a caller needing the result. */
  refresh(): void {
    this.getRepositories().subscribe({ error: () => undefined });
  }

  registerRepository(repository: Repository): Observable<Repository> {
    return this.http.get<Repository>(`${this.configurationProviderService.backendApiBaseUrl}/repository`, {
        params: {
            name: encodeURIComponent(repository.name),
            url: encodeURIComponent(repository.url),
            user: encodeURIComponent(repository.user),
            token: encodeURIComponent(repository.token),
            directory: encodeURIComponent(repository.directory),
        }
    });
  }

  unregisterRepository(repositoryId: string): Observable<void> {
    return this.http.delete<void>(`${this.configurationProviderService.backendApiBaseUrl}/repository`, {
      params: {
          id: repositoryId
      }
  });
  }

  getRepositories(): Observable<Repository[]> {
    return this.http.get<Repository[]>(this.configurationProviderService.backendApiBaseUrl + '/repositories')
      .pipe(tap(repositories => this.repositoriesSubject.next(repositories)));
  }

  listDirectories(path?: string): Observable<{
    currentPath: string;
    parentPath: string;
    entries: { name: string; path: string; hasChildren: boolean }[];
    isRoot: boolean;
  }> {
    return this.http.get<{
      currentPath: string;
      parentPath: string;
      entries: { name: string; path: string; hasChildren: boolean }[];
      isRoot: boolean;
    }>(this.configurationProviderService.backendApiBaseUrl + '/filesystem/list', {
      params: path ? { path: encodeURIComponent(path) } : {}
    });
  }

  inspectDirectory(path: string): Observable<{
    isGitRepo: boolean;
    name?: string;
    url?: string;
    user?: string;
    branch?: string;
  }> {
    return this.http.get<{
      isGitRepo: boolean;
      name?: string;
      url?: string;
      user?: string;
      branch?: string;
    }>(this.configurationProviderService.backendApiBaseUrl + '/repository/inspect', {
      params: { path: encodeURIComponent(path) }
    });
  }
}
