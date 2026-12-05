import { ChangeDetectionStrategy, Component, Input, OnChanges } from '@angular/core';

interface CodeLine {
  text: string;
  kind: 'marker' | 'comment' | 'code';
}

/** Read-only, line-numbered code view; `# thoth:` marker lines are highlighted. */
@Component({
  selector: 'app-code-view',
  standalone: true,
  template: `<pre class="code-view" [style.max-height]="maxHeight">@for (line of lines; track $index) {<span class="code-line" [class.marker]="line.kind === 'marker'" [class.comment]="line.kind === 'comment'">{{ line.text || ' ' }}</span>}</pre>`,
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class CodeViewComponent implements OnChanges {
  @Input() code = '';
  @Input() maxHeight: string | null = null;

  lines: CodeLine[] = [];

  ngOnChanges(): void {
    this.lines = (this.code ?? '').replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').map(text => ({
      text,
      kind: /^\s*#\s*thoth:/i.test(text) ? 'marker' : /^\s*#/.test(text) ? 'comment' : 'code'
    }));
  }
}
