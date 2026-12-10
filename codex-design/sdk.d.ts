export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface AgentOptions {
  key: string;
  prompt: string;
  instructions?: string;
  threadId?: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  sandbox?: "read-only" | "workspace-write";
  cwd?: string;
  maxToolCalls?: number;
  node?: string;
}
export type FlowKind = "task" | "agent" | "decision" | "parallel" | "loop" | "review" | "artifact" | "group" | "input" | "output" | "note";
export type FlowStatus = "planned" | "running" | "completed" | "failed" | "skipped" | "cancelled" | "interrupted" | "waiting_review" | "rejected" | "obsolete";
export interface FlowNode {
  title?: string;
  kind?: FlowKind;
  description?: string;
  status?: FlowStatus;
  parent?: string | null;
  after?: string | string[];
  data?: Json;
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
export interface Context {
  readonly runId: string;
  readonly project: string;
  readonly signal: AbortSignal;
  input(key: string, fallback?: Json): Json;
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
  run(ctx: Context, input: Json): Promise<Json>;
  actions?: Record<string, (ctx: Context, input: Json) => Promise<Json>>;
}
export function defineWorkflow<T extends Workflow>(definition: T): T;
export function parallel<T, R>(items: T[], worker: (item: T, index: number) => Promise<R>, options?: { concurrency?: number; signal?: AbortSignal }): Promise<R[]>;
