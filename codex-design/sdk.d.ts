export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface AgentOptions {
  key: string;
  prompt: string;
  instructions?: string;
  threadId?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  cwd?: string;
  maxToolCalls?: number;
  node?: string;
}
export type FlowKind = "task" | "agent" | "decision" | "parallel" | "merge" | "loop" | "review" | "schedule" | "artifact" | "group" | "input" | "output" | "note";
export type FlowStatus = "planned" | "running" | "completed" | "failed" | "skipped" | "cancelled" | "interrupted" | "waiting_review" | "rejected" | "obsolete";
export interface FlowControl {
  key: string;
  label?: string;
  description?: string;
  type?: "text" | "number" | "range" | "checkbox" | "select";
  value?: string | number | boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: Array<string | { value: string; label?: string }>;
}
export interface FlowNode {
  title?: string;
  kind?: FlowKind;
  description?: string;
  status?: FlowStatus;
  parent?: string | null;
  after?: string | string[];
  data?: Json;
  controls?: FlowControl[];
  position?: { x: number; y: number };
}
export interface FlowEdge { label?: string; kind?: "sequence" | "data" | "contains" | "branch" | "feedback" | "dependency"; }
export interface AgentResult {
  nodeId?: string;
  threadId: string;
  turnId: string;
  text: string;
  usage: Json;
  usageDelta?: { totalTokens: number; inputTokens: number; outputTokens: number; cachedInputTokens: number } | null;
}
export interface WorkflowEvent {
  id: string;
  name: string;
  node: string | null;
  data: Json;
  receivedAt: string;
  internal: boolean;
  storage?: "inline" | "disk";
}
export interface ScheduleTask {
  id: string;
  title?: string;
  event?: string;
  node?: string;
  data?: Json;
  everyMs?: number;
  every?: string;
  at?: string;
  delayMs?: number;
  enabled?: boolean;
}
export interface ScheduledTask extends ScheduleTask {
  event: string;
  node: string;
  enabled: boolean;
  nextAt: string | null;
  lastFiredAt: string | null;
  fires: number;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface PersistentState {
  get(key: string, fallback?: Json): Json;
  all(): { [key: string]: Json };
  set(key: string, value: Json): Promise<Json>;
  delete(key: string): Promise<void>;
}
export interface Context {
  readonly runId: string;
  readonly project: string;
  readonly signal: AbortSignal;
  readonly event: WorkflowEvent | null;
  control(key: string, fallback?: Json): Json;
  controls(): { [key: string]: Json };
  onControl(handler: (controls: { [key: string]: Json }) => void): () => void;
  controlHistory(limit?: number): Promise<Array<{ id: string; at: string; values: { [key: string]: Json } }>>;
  input(key: string, fallback?: Json): Json;
  nextEvent(): Promise<WorkflowEvent>;
  events(): AsyncGenerator<WorkflowEvent, void, void>;
  emit(name: string, data?: Json, options?: { node?: string }): Promise<{ queued: number }>;
  queue: {
    size(): Promise<number>;
    inspect(limit?: number): Promise<{ runId: string; pending: number; inline: number; disk: number; bytes: number; events: WorkflowEvent[]; currentEvent: WorkflowEvent | null; controls: { [key: string]: Json } }>;
    clear(): Promise<{ pending: number; cleared: number }>;
  };
  schedule: {
    list(): Promise<ScheduledTask[]>;
    upsert(task: ScheduleTask): Promise<ScheduledTask>;
    remove(id: string): Promise<{ id: string; removed: boolean }>;
  };
  readonly state: PersistentState;
  readonly graph: {
    node(key: string, options: FlowNode): Promise<string>;
    connect(from: string, to: string, options?: FlowEdge): Promise<void>;
  };
  step<T extends Json>(key: string, work: () => Promise<T> | T, options?: { input?: Json; node?: string }): Promise<T>;
  parallel<T, R>(items: T[], worker: (item: T, index: number) => Promise<R>, options?: { concurrency?: number; key?: string; title?: string }): Promise<R[]>;
  repeat<T extends Json>(key: string, options: { maxIterations: number }, work: (iteration: number) => Promise<{ done: boolean; value: T }>): Promise<T>;
  agent(options: AgentOptions): Promise<AgentResult>;
  publish(key: string, data: Json, options?: { from?: string }): Promise<void>;
  log(text: string): Promise<void>;
  review(key: string, question: string): Promise<{ approved: boolean; note: string }>;
}
export interface Workflow {
  persistent?: boolean;
  run(ctx: Context, input: Json): Promise<Json>;
  handle?(ctx: Context, event: WorkflowEvent): Promise<Json | void>;
  actions?: Record<string, (ctx: Context, input: Json) => Promise<Json>>;
}
export function defineWorkflow<T extends Workflow>(definition: T): T;
export function parallel<T, R>(items: T[], worker: (item: T, index: number) => Promise<R>, options?: { concurrency?: number; signal?: AbortSignal }): Promise<R[]>;
