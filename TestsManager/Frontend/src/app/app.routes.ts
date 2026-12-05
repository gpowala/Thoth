import { inject } from '@angular/core';
import { RedirectFunction, Router, Routes } from '@angular/router';
import { RepositoriesComponent } from './components/pages/repositories/repositories.component';
import { ManageTestsComponent } from './components/pages/manage-tests/manage-tests.component';
import { CreateTestComponent } from './components/pages/create-test/create-test.component';
import { ConfigurationComponent } from './components/pages/configuration/configuration.component';
import { WorkspaceComponent } from './components/pages/workspace/workspace.component';
import { TestEditComponent } from './components/pages/workspace/test-edit/test-edit.component';

/** Old /tests|/scripts|/plans?repo=&path= links open the repository workspace. */
const legacyWorkspaceRedirect: RedirectFunction = ({ queryParams }) => {
  const repo = Number(queryParams['repo']);
  if (!repo) return '/repositories';
  const path = queryParams['path'];
  return inject(Router).createUrlTree(['/repo', repo], { queryParams: path ? { path } : {} });
};

export const routes: Routes = [
  { path: '', redirectTo: 'repositories', pathMatch: 'full' },
  { path: 'repositories', component: RepositoriesComponent },
  // One repository: Tests / Scripts / Plans tree pane + detail; ?path= selects an item.
  { path: 'repo/:repoId', component: WorkspaceComponent },
  // Edit mode of a saved test (?path=tests/...): the recording view over the test file.
  { path: 'repo/:repoId/edit', component: TestEditComponent },
  { path: 'tests', redirectTo: legacyWorkspaceRedirect },
  { path: 'scripts', redirectTo: legacyWorkspaceRedirect },
  { path: 'plans', redirectTo: legacyWorkspaceRedirect },
  { path: 'manage-tests', component: ManageTestsComponent },
  { path: 'create-test', component: CreateTestComponent },
  { path: 'create-test/:guid', component: CreateTestComponent },
  { path: 'configuration', component: ConfigurationComponent }
];