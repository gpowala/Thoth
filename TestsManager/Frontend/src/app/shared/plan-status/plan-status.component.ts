import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { Plan, Section } from '../../models/workspace';
import { rangeOf } from '../sections';

interface StepRow {
  id: string;
  keyword: string;
  text: string;
  section: Section | null;
  range: string;
}

/** The bound plan rendered as Gherkin, with each step's assignment status. */
@Component({
  selector: 'app-plan-status',
  standalone: true,
  imports: [MatIconModule],
  templateUrl: './plan-status.component.html',
  styleUrl: './plan-status.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class PlanStatusComponent implements OnChanges {
  @Input() plan: Plan | null = null;
  @Input() planPath: string | null = null;
  @Input() sections: Section[] = [];
  /** Ordered step keys the section ranges refer to (for "steps 2–4" labels). */
  @Input() order: string[] = [];
  @Output() openPlan = new EventEmitter<void>();
  @Output() showStep = new EventEmitter<Section>();

  scenarios: { id: string; kind: string; name: string; steps: StepRow[] }[] = [];
  unplanned: (Section & { range: string })[] = [];
  missing: (Section & { range: string })[] = [];
  assigned = 0;
  total = 0;

  ngOnChanges(): void {
    const label = (s: Section) => {
      const r = rangeOf(this.order, s);
      return !r ? '' : r[0] === r[1] ? `step ${r[0] + 1}` : `steps ${r[0] + 1}\u2013${r[1] + 1}`;
    };
    const bySection = new Map(this.sections.filter(s => s.planStepId).map(s => [s.planStepId!, s]));
    const ids = new Set<string>();
    this.scenarios = (this.plan?.scenarios ?? []).map(sc => ({
      ...sc,
      steps: sc.steps.map(st => {
        ids.add(st.id);
        const section = bySection.get(st.id) ?? null;
        return { id: st.id, keyword: st.keyword, text: st.text, section, range: section ? label(section) : '' };
      })
    }));
    this.total = ids.size;
    this.assigned = [...ids].filter(id => bySection.has(id)).length;
    this.unplanned = this.sections.filter(s => !s.planStepId).map(s => ({ ...s, range: label(s) }));
    this.missing = this.plan ? this.sections.filter(s => s.planStepId && !ids.has(s.planStepId)).map(s => ({ ...s, range: label(s) })) : [];
  }

  kwClass(keyword: string): string {
    return `kw-${(keyword || 'and').toLowerCase()}`;
  }
}
