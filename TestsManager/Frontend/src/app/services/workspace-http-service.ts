import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { ConfigurationProviderService } from './configuration-provider-service';
import { Plan, PlanFile, PlanFragment, PlanUsage, RepositoryTree, Section, StructureEditItem, TestStructure, TreeNode, WorkspaceFile } from '../models/workspace';

/** Plan files of a repository tree, as select options. */
export function planOptions(tree: RepositoryTree | undefined): { path: string; title: string }[] {
  const options: { path: string; title: string }[] = [];
  const visit = (node?: TreeNode) => {
    if (!node) return;
    if (node.type === 'plan') options.push({ path: node.path, title: node.title || node.name });
    node.children?.forEach(visit);
  };
  visit(tree?.plans);
  return options;
}

export interface ScriptPayload {
  repositoryId: number;
  name: string;
  description?: string;
  body?: string;
}

/** Files under each repository's thot/ folder (tests, scripts, plans). */
@Injectable({
  providedIn: 'root'
})
export class WorkspaceHttpService {
  constructor(private configurationProviderService: ConfigurationProviderService, private http: HttpClient) {}

  private get baseUrl(): string {
    return this.configurationProviderService.backendApiBaseUrl;
  }

  getWorkspace(): Observable<RepositoryTree[]> {
    return this.http.get<RepositoryTree[]>(`${this.baseUrl}/workspace`);
  }

  getTree(repositoryId: number): Observable<RepositoryTree> {
    return this.http.get<RepositoryTree>(`${this.baseUrl}/workspace/tree`, {
      params: { repositoryId: String(repositoryId) }
    });
  }

  readFile(repositoryId: number, path: string): Observable<WorkspaceFile> {
    return this.http.get<WorkspaceFile>(`${this.baseUrl}/workspace/file`, {
      params: { repositoryId: String(repositoryId), path: encodeURIComponent(path) }
    });
  }

  createScript(payload: ScriptPayload & { folder?: string }): Observable<WorkspaceFile> {
    return this.http.post<WorkspaceFile>(`${this.baseUrl}/workspace/script`, payload);
  }

  updateScript(payload: ScriptPayload & { path: string }): Observable<WorkspaceFile> {
    return this.http.put<WorkspaceFile>(`${this.baseUrl}/workspace/script`, payload);
  }

  createFolder(repositoryId: number, path: string): Observable<{ path: string }> {
    return this.http.post<{ path: string }>(`${this.baseUrl}/workspace/folder`, { repositoryId, path });
  }

  move(repositoryId: number, from: string, to: string): Observable<{ path: string }> {
    return this.http.post<{ path: string }>(`${this.baseUrl}/workspace/move`, { repositoryId, from, to });
  }

  deleteItem(repositoryId: number, path: string): Observable<void> {
    return this.http.delete<void>(`${this.baseUrl}/workspace/item`, {
      params: { repositoryId: String(repositoryId), path: encodeURIComponent(path) }
    });
  }

  getPlan(repositoryId: number, path: string): Observable<PlanFile> {
    return this.http.get<PlanFile>(`${this.baseUrl}/workspace/plan`, {
      params: { repositoryId: String(repositoryId), path: encodeURIComponent(path) }
    });
  }

  /** 	extOnly (or a narrative) starts the plan without placeholder Gherkin. */
  createPlan(payload: { repositoryId: number; name: string; description?: string; folder?: string; narrative?: string; textOnly?: boolean }): Observable<PlanFile> {
    return this.http.post<PlanFile>(`${this.baseUrl}/workspace/plan`, payload);
  }

  /** Tests bound to the plan, by step and by narrative fragment. */
  getPlanUsage(repositoryId: number, path: string): Observable<PlanUsage> {
    return this.http.get<PlanUsage>(`${this.baseUrl}/workspace/plan/usage`, {
      params: { repositoryId: String(repositoryId), path: encodeURIComponent(path) }
    });
  }

  /** Positions of fragments in an unsaved narrative (live highlights). */
  anchorFragments(narrative: string, fragments: PlanFragment[]): Observable<{ fragments: PlanFragment[] }> {
    return this.http.post<{ fragments: PlanFragment[] }>(`${this.baseUrl}/workspace/plan/anchor`, { narrative, fragments });
  }

  savePlan(payload: { repositoryId: number; path: string; plan: Plan; modifiedAt?: string }): Observable<PlanFile> {
    return this.http.put<PlanFile>(`${this.baseUrl}/workspace/plan`, payload);
  }

  getTestStructure(repositoryId: number, path: string): Observable<TestStructure> {
    return this.http.get<TestStructure>(`${this.baseUrl}/workspace/test/structure`, {
      params: { repositoryId: String(repositoryId), path: encodeURIComponent(path) }
    });
  }

  saveTestStructure(payload: {
    repositoryId: number;
    path: string;
    plan: string | null;
    sections: Section[];
    /** Edit mode: the full item list in its new order (reorder / delete / insert / code edits). */
    items?: StructureEditItem[];
    modifiedAt?: string;
  }): Observable<TestStructure> {
    return this.http.put<TestStructure>(`${this.baseUrl}/workspace/test/structure`, payload);
  }

  /** The script as it would be saved with these (unsaved) sections / plan. */
  previewTestStructure(payload: { repositoryId: number; path: string; plan: string | null; sections: Section[]; items?: StructureEditItem[] }): Observable<{ script: string }> {
    return this.http.post<{ script: string }>(`${this.baseUrl}/workspace/test/structure/preview`, payload);
  }

  /** URL of a baseline image inside the tests folder. */
  testImageUrl(repositoryId: number, path: string): string {
    return `${this.baseUrl}/workspace/test/image?repositoryId=${repositoryId}&path=${encodeURIComponent(path)}`;
  }
}
