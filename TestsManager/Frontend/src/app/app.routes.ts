import { inject } from '@angular/core';
import { RedirectFunction, Router, Routes } from '@angular/router';
import { RepositoriesComponent } from './components/pages/repositories/repositories.component';

/** Old /tests|/scripts|/plans?repo=&path= links open the repository workspace. */
const legacyWorkspaceRedirect: RedirectFunction = ({ queryParams }) => {
  const repo = Number(queryParams['repo']);
  if (!repo) return '/repositories';
  const path = queryParams['path'];
  return inject(Router).createUrlTree(['/repo', repo], { queryParams: path ? { path } : {} });
};

// Pages other than the start page load on demand (keeps the initial bundle small).
const workspace = () => import('./components/pages/workspace/workspace.component').then(m => m.WorkspaceComponent);
const createTest = () => import('./components/pages/create-test/create-test.component').then(m => m.CreateTestComponent);

export const routes: Routes = [
  { path: '', redirectTo: 'repositories', pathMatch: 'full' },
  { path: 'repositories', component: RepositoriesComponent },
  // One repository: Tests / Scripts / Plans tree pane + detail; ?path= selects an item.
  { path: 'repo/:repoId', loadComponent: workspace },
  // Edit mode of a saved test (?path=tests/...): the recording view over the test file.
  { path: 'repo/:repoId/edit', loadComponent: () => import('./components/pages/workspace/test-edit/test-edit.component').then(m => m.TestEditComponent) },
  { path: 'tests', redirectTo: legacyWorkspaceRedirect },
  { path: 'scripts', redirectTo: legacyWorkspaceRedirect },
  { path: 'plans', redirectTo: legacyWorkspaceRedirect },
  { path: 'manage-tests', loadComponent: () => import('./components/pages/manage-tests/manage-tests.component').then(m => m.ManageTestsComponent) },
  { path: 'create-test', loadComponent: createTest },
  { path: 'create-test/:guid', loadComponent: createTest },
  { path: 'configuration', loadComponent: () => import('./components/pages/configuration/configuration.component').then(m => m.ConfigurationComponent) }
];
