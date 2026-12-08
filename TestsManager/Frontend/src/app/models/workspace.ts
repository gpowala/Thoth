export type WorkspaceSection = 'tests' | 'scripts' | 'plans';
export type TreeNodeType = 'folder' | 'test' | 'script' | 'plan' | 'file';

export interface TreeNode {
  type: TreeNodeType;
  name: string;
  /** Relative to the repository's thot/ folder, forward slashes. */
  path: string;
  children?: TreeNode[];
  id?: string;
  title?: string;
  description?: string;
  recorded?: string;
  modifiedAt?: string;
  steps?: string[];
  scriptRefs?: string[];
  snippets?: number;
  baselines?: number;
  usedBy?: string[];
  plan?: string;
  sections?: number;
  planSteps?: string[];
  /** Tests: narrative fragment ids bound by sections. Plans: has narrative, fragment count, provenance. */
  planFragments?: string[];
  narrative?: boolean;
  fragments?: number;
  source?: string;
  scenarios?: number;
  stepCount?: number;
}

export interface RepositoryTree {
  repository: { id: number; name: string; directory: string };
  thotDir?: string;
  tests?: TreeNode;
  scripts?: TreeNode;
  plans?: TreeNode;
  error?: string;
}

export interface WorkspaceFile {
  path: string;
  content: string;
  modifiedAt: string;
  kind: 'test' | 'script' | 'file';
  header: Record<string, string> | null;
  body?: string;
}

export type InsertKind = 'script' | 'snippet';
export type InsertSide = 'before' | 'after';

/** A repository script or inline snippet inserted between recorded steps. */
export interface StepInsert {
  id: string;
  kind: InsertKind;
  anchorEventId: string;
  side: InsertSide;
  order: number;
  label?: string;
  scriptPath?: string;
  code?: string;
  createdAt: string;
}

export interface InsertRequest {
  kind: InsertKind;
  side: InsertSide;
  anchorEventId?: string;
  relativeToInsertId?: string;
  label?: string;
  scriptPath?: string;
  code?: string;
}

// ---------------------------------------------------------------------------
// Plans + sections (Phase 3)
// ---------------------------------------------------------------------------

export const SECTION_KEYWORDS = ['Given', 'When', 'Then', 'And', 'But'] as const;
export type SectionKeyword = (typeof SECTION_KEYWORDS)[number];

export interface PlanStep {
  id: string;
  keyword: string;
  text: string;
  /** Narrative fragment the step came from. */
  from?: string;
}

/** A span of a plan's narrative (quote + context); positions are computed by the backend. */
export interface PlanFragment {
  id: string;
  quote: string;
  prefix?: string;
  suffix?: string;
  /** Current position in the narrative (end exclusive); absent when orphaned. */
  start?: number;
  end?: number;
  match?: 'exact' | 'context' | 'fuzzy';
  orphaned?: boolean;
}

export interface PlanScenario {
  id: string;
  kind: string;
  name: string;
  steps: PlanStep[];
}

export interface Plan {
  id: string;
  feature: string;
  description: string;
  /** Human-written plan text ('' when none). */
  narrative?: string;
  fragments?: PlanFragment[];
  /** 'ai' when the Gherkin was generated (with model and time). */
  source?: string;
  model?: string;
  generated?: string;
  scenarios: PlanScenario[];
}

/** Tests bound to a plan, by plan step and by narrative fragment. */
export interface PlanUsage {
  path: string;
  tests: { path: string; title: string; steps: string[]; fragments: string[] }[];
  byStep: Record<string, string[]>;
  byFragment: Record<string, string[]>;
  /** Notes of sections bound to the plan's steps / fragments (AI context). */
  notes?: { test: string; section: string; keyword: string; planStepId?: string; planFragmentId?: string; text: string }[];
}

export interface PlanFile {
  path: string;
  modifiedAt: string;
  plan: Plan;
}

/** A Gherkin-like group of consecutive steps; fromKey/toKey are step (owner) keys. */
export interface Section {
  id: string;
  keyword: string;
  title?: string;
  planStepId?: string;
  /** Bound narrative fragment of the plan. */
  planFragmentId?: string;
  /** Free multi-line context for people and the AI. */
  notes?: string;
  fromKey: string;
  toKey: string;
}

export interface StructureItem {
  key: string;
  kind: 'code' | 'step' | 'script' | 'snippet';
  type?: string;
  n?: number;
  label?: string;
  ref?: string;
  code: string[];
  /** Baseline images the step's code refers to (thot-relative). */
  images?: string[];
}

/** Edit-mode item list entry: existing key ("i3") or a new key with an insert. */
export interface StructureEditItem {
  key: string;
  code?: string[];
  insert?: { kind: 'snippet' | 'script'; label?: string; code?: string; ref?: string };
}

export interface TestStructure {
  path: string;
  modifiedAt: string;
  plan: string | null;
  items: StructureItem[];
  sections: Section[];
}