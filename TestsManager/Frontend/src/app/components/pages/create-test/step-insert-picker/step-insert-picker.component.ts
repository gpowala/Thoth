import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, HostListener, Input, OnInit, Output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatIconModule } from '@angular/material/icon';
import { InsertKind, InsertSide, TreeNode } from '../../../../models/workspace';
import { WorkspaceHttpService } from '../../../../services/workspace-http-service';

export interface PickedInsert {
  kind: InsertKind;
  label?: string;
  scriptPath?: string;
  code?: string;
}

interface ScriptOption {
  path: string;
  title: string;
  description?: string;
  folder: string;
}

/** Dialog for the "+" buttons: insert a repository script (by reference) or an inline Python snippet. */
@Component({
  selector: 'app-step-insert-picker',
  standalone: true,
  imports: [FormsModule, MatIconModule],
  templateUrl: './step-insert-picker.component.html',
  styleUrl: './step-insert-picker.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class StepInsertPickerComponent implements OnInit {
  @Input() repositoryId: number | null = null;
  @Input() repositoryName = '';
  @Input() side: InsertSide = 'after';
  @Input() anchorLabel = '';
  @Input() busy = false;
  @Input() error = '';

  @Output() submitted = new EventEmitter<PickedInsert>();
  @Output() cancelled = new EventEmitter<void>();

  tab: InsertKind = 'script';
  scripts: ScriptOption[] = [];
  loadingScripts = false;
  loadError = '';
  query = '';
  selectedPath: string | null = null;

  snippetLabel = '';
  snippetCode = '';

  constructor(private workspace: WorkspaceHttpService, private cdr: ChangeDetectorRef) {}

  ngOnInit(): void {
    if (!this.repositoryId) {
      this.tab = 'snippet';
      return;
    }
    this.loadingScripts = true;
    this.workspace.getTree(this.repositoryId).subscribe({
      next: tree => {
        const options: ScriptOption[] = [];
        const root = tree.scripts?.path ?? 'scripts';
        const visit = (node?: TreeNode) => {
          if (!node) return;
          if (node.type === 'script') {
            const folder = node.path.slice(root.length + 1).split('/').slice(0, -1).join('/');
            options.push({ path: node.path, title: node.title || node.name, description: node.description, folder });
          }
          node.children?.forEach(visit);
        };
        visit(tree.scripts);
        this.scripts = options;
        this.loadingScripts = false;
        if (options.length === 0) this.tab = 'snippet';
        this.cdr.markForCheck();
      },
      error: () => {
        this.loadingScripts = false;
        this.loadError = 'Could not load scripts for this repository.';
        this.cdr.markForCheck();
      }
    });
  }

  get filteredScripts(): ScriptOption[] {
    const q = this.query.trim().toLowerCase();
    return q
      ? this.scripts.filter(s => s.title.toLowerCase().includes(q) || s.path.toLowerCase().includes(q))
      : this.scripts;
  }

  get canSubmit(): boolean {
    if (this.busy) return false;
    return this.tab === 'script' ? !!this.selectedPath : this.snippetCode.trim().length > 0;
  }

  setTab(tab: InsertKind): void {
    if (tab === 'script' && !this.repositoryId) return;
    this.tab = tab;
  }

  submit(): void {
    if (!this.canSubmit) return;
    if (this.tab === 'script') {
      const script = this.scripts.find(s => s.path === this.selectedPath);
      this.submitted.emit({ kind: 'script', scriptPath: this.selectedPath!, label: script?.title });
    } else {
      this.submitted.emit({ kind: 'snippet', code: this.snippetCode, label: this.snippetLabel.trim() || undefined });
    }
  }

  /** Tab indents inside the snippet editor; Ctrl+Enter submits. */
  onCodeKeydown(event: KeyboardEvent, textarea: HTMLTextAreaElement): void {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.submit();
      return;
    }
    if (event.key !== 'Tab' || event.shiftKey) return;
    event.preventDefault();
    const { selectionStart: start, selectionEnd: end, value } = textarea;
    this.snippetCode = value.slice(0, start) + '    ' + value.slice(end);
    textarea.value = this.snippetCode;
    textarea.selectionStart = textarea.selectionEnd = start + 4;
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    if (!this.busy) this.cancelled.emit();
  }
}
