import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from 'zod';
import type { BotProfile } from './bot-contract.js';
import type { ConfirmationRow } from './confirmation-contract.js';

export type ProjectResponse = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["list"]>>[number];
type ThreadResponse = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
export const checkoutSchema: z.ZodType<Pick<ProjectResponse['sources'][number], 'path' | 'hostId'>> = z.object({
  path: z.string().min(1), hostId: z.string().min(1),
}).strict();
export function projectCheckouts(project: ProjectResponse): Array<z.infer<typeof checkoutSchema>> {
  return project.sources.map(({ path, hostId }) => ({ path, hostId }));
}


export const repositorySchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).transform(value => value.toLowerCase());
export const itemIdSchema = z.string().regex(/^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(issues|pull)\/[1-9][0-9]*|github-project:[A-Za-z0-9_=-]+:[A-Za-z0-9_=-]+)$/);
export const mappingSchema = z.object({
  projectId: z.string().min(1),
  scopes: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('repository'), repository: repositorySchema, milestone: z.number().int().positive().nullable(), labels: z.array(z.string().min(1)).max(100) }).strict(),
    z.object({ kind: z.literal('project'), projectId: z.string().regex(/^PVT_[A-Za-z0-9_=-]+$/) }).strict(),
  ])).max(100),
  include: z.array(itemIdSchema).max(1000), exclude: z.array(itemIdSchema).max(1000), shared: z.array(itemIdSchema).max(1000),
  evidence: z.array(z.string().min(1)).min(1).max(100),
}).strict();
export type ProjectMapping = z.infer<typeof mappingSchema>;
export interface WorkItem {
  id: string; nodeId: string; kind: 'issue' | 'pull' | 'draft' | 'redacted'; repository: string | null;
  number: number | null; url: string | null; title: string | null; state: string | null;
  updatedAt: string | null; labels: string[]; assignees: string[]; milestone: number | null;
  projectIds: string[]; projectItems: Array<{ projectId: string; itemId: string; archived: boolean; updatedAt: string; fields: unknown[] }>;
  pull: null | { headSha: string; draft: boolean; mergedAt: string | null; reviews: unknown[]; checks: unknown[]; statuses: unknown[]; reviewDecision: string | null; mergeable: string | null; mergeStateStatus: string | null };
  unavailableFields?: string[];
}
export interface SourceObservation {
  source: string; attemptedAt: string; succeededAt: string | null; error: string | null; complete: boolean; version: string | null; items: WorkItem[];
}
export interface WorkDelta { source: string; itemId: string; beforeVersion: string | null; afterVersion: string | null; changedFields: string[]; observedAt: string; url: string | null }
export interface ChangeIndex { entries: WorkDelta[]; omitted: number }
export interface WorkAssignment { item: WorkItem; version: string; projectIds: string[]; resolution: 'assigned' | 'shared' | 'unresolved' }
export const workItemSchema: z.ZodType<WorkItem> = z.object({
  id: z.string().min(1), nodeId: z.string(), kind: z.enum(['issue', 'pull', 'draft', 'redacted']),
  repository: repositorySchema.nullable(), number: z.number().int().positive().nullable(),
  url: z.string().nullable(), title: z.string().nullable(), state: z.string().nullable(),
  updatedAt: z.string().nullable(), labels: z.array(z.string()), assignees: z.array(z.string()),
  milestone: z.number().int().positive().nullable(), projectIds: z.array(z.string()),
  projectItems: z.array(z.object({
    projectId: z.string(), itemId: z.string(), archived: z.boolean(), updatedAt: z.string(), fields: z.array(z.unknown()),
  }).strict()),
  pull: z.object({
    headSha: z.string(), draft: z.boolean(), mergedAt: z.string().nullable(),
    reviews: z.array(z.unknown()), checks: z.array(z.unknown()), statuses: z.array(z.unknown()),
    reviewDecision: z.string().nullable(), mergeable: z.string().nullable(), mergeStateStatus: z.string().nullable(),
  }).strict().nullable(),
  unavailableFields: z.array(z.string()).optional(),
}).strict();
export const sourceMetadataSchema = z.object({
  source: z.string().min(1), attemptedAt: z.string(), succeededAt: z.string().nullable(),
  error: z.string().nullable(), complete: z.boolean(), version: z.string().nullable(),
  generation: z.string().uuid(), chunks: z.number().int().nonnegative(),
}).strict();
export const changeIndexSchema: z.ZodType<ChangeIndex> = z.object({
  entries: z.array(z.object({
    source: z.string(), itemId: z.string(), beforeVersion: z.string().nullable(), afterVersion: z.string().nullable(),
    changedFields: z.array(z.string()), observedAt: z.string(), url: z.string().nullable(),
  }).strict()).max(500), omitted: z.number().int().nonnegative(),
}).strict();
export const curatedSchema = z.object({
  projectId: z.string().min(1), kind: z.enum(['briefing', 'attention', 'joint-plan']),
  title: z.string().min(1).max(240), text: z.string().min(1).max(24000),
  evidence: z.array(z.object({ source: z.string().min(1), version: z.string().min(1) }).strict()).min(1).max(100),
}).strict();
export type CuratedInput = z.infer<typeof curatedSchema>;
export interface CuratedContribution extends CuratedInput { reviewedAt: string; callerThreadId: string }
export const issueFieldsSchema = z.object({
  title: z.string().min(1).max(256).optional(), body: z.string().max(65536).optional(),
  labels: z.array(z.string().min(1)).max(100).optional(), assignees: z.array(z.string().min(1)).max(100).optional(),
  milestone: z.number().int().positive().nullable().optional(), state: z.enum(['open', 'closed']).optional(),
}).strict().refine(fields => Object.keys(fields).length > 0, 'An issue edit must specify fields');
export const planSchema = z.object({
  projectId: z.string().min(1), title: z.string().min(1).max(256),
  changes: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('create'), repository: repositorySchema, fields: z.object({ title: z.string().min(1).max(256), body: z.string().max(65536), labels: z.array(z.string().min(1)).max(100), assignees: z.array(z.string().min(1)).max(100), milestone: z.number().int().positive().nullable() }).strict() }).strict(),
    z.object({ kind: z.literal('edit'), itemId: itemIdSchema, expectedVersion: z.string().min(1), fields: issueFieldsSchema }).strict(),
  ])).min(1).max(100),
}).strict();
export type PlanInput = z.infer<typeof planSchema>;
export interface Proposal<T> { id: string; botId: string; projectId: string; callerThreadId: string; createdAt: string; digest: string; baseMappingDigest: string | null; content: T; state: 'draft' | 'approved' | 'publishing' | 'published' | 'uncertain'; results: Array<{ index: number; itemId: string | null; state: 'written' | 'uncertain'; error: string | null }>; approval: OperatorReceipt | null }
export interface OperatorReceipt { id: string; proposalId: string; threadId: string; digest: string; approvedAt: string }
export const operatorReceiptSchema: z.ZodType<OperatorReceipt> = z.object({
  id: z.string().min(1), proposalId: z.string().uuid(), threadId: z.string().min(1),
  digest: z.string().min(1), approvedAt: z.string().min(1),
}).strict();
export const proposalStateSchema = z.enum(['draft', 'approved', 'publishing', 'published', 'uncertain']);
export const proposalResultSchema = z.object({
  index: z.number().int().nonnegative(), itemId: z.string().nullable(),
  state: z.enum(['written', 'uncertain']), error: z.string().nullable(),
}).strict();
const storedProposalSchema = z.object({
  id: z.string().uuid(), botId: z.string().min(1), projectId: z.string().min(1),
  callerThreadId: z.string().min(1), createdAt: z.string().min(1), digest: z.string().min(1),
  baseMappingDigest: z.string().nullable(), state: proposalStateSchema,
  results: z.array(proposalResultSchema).max(100), approval: operatorReceiptSchema.nullable(),
}).strict();
export const mappingProposalSchema = storedProposalSchema.extend({ content: mappingSchema });
export const planProposalSchema = storedProposalSchema.extend({ content: planSchema });
export interface OperatorConfirmation {
  /** `title`, `intro` and `rows` are what the operator reads; `details` is the exact proposal the digest covers. */
  /** A retained pending request reuses its exact payload and original deadline; terminal outcomes never reopen. */
  confirm(input: { threadId: string; proposalId: string; digest: string; title: string; intro: string; rows: ConfirmationRow[]; details: string; signal?: AbortSignal; lifetimeSignal?: AbortSignal; onReopen?: () => Promise<void> }): Promise<OperatorReceipt | null>;
  verify(receipt: OperatorReceipt, input: { threadId: string; digest: string; proposalId: string }): Promise<boolean>;
}
export interface EvidenceRequest { projectId: string; threadId: string; reason: string; afterSeq?: number; beforeSeq?: number; limit?: number; eventSeq?: number; excerptOffset?: number }
export interface BlockerSignal { id: string; threadId: string; projectId: string; revision: string; text: string; source: string; observedAt: string }
export const blockerSignalSchema: z.ZodType<BlockerSignal> = z.object({
  id: z.string().min(1).max(256), threadId: z.string().min(1), projectId: z.string().min(1),
  revision: z.string().min(1).max(256), text: z.string().min(1),
  source: z.string().min(1), observedAt: z.string().min(1),
}).strict();

export interface ProjectMemory {
  projectId: string;
  text: string;
  evidence: string[];
  checkouts: Array<z.infer<typeof checkoutSchema>>;
  reviewedAt: string;
  callerThreadId: string;
}
export type ListedProposal = Proposal<ProjectMapping | PlanInput> & { kind: "mapping" | "plan"; changed: boolean };
/** Current project-local mapping validation or source refresh failure; other projects remain available. */
export interface ProjectFailure { projectId: string; reason: string }
export interface KnowledgeSnapshot {
  botId: string;
  projects: ProjectResponse[];
  threads: ThreadResponse[];
  mappings: ProjectMapping[];
  /** Invalid mappings are omitted. Failed GitHub reads retain explicitly stale observations/work; plan writes pause. */
  projectFailures: ProjectFailure[];
  sources: Omit<SourceObservation, "items">[];
  work: WorkAssignment[];
  curated: CuratedContribution[];
  memories: ProjectMemory[];
  proposals: ListedProposal[];
  blockers: BlockerSignal[];
  changes: ChangeIndex;
  /** The operator's working agreement with this assistant; null when none is saved. Absent in snapshots built elsewhere. */
  agreement?: string | null;
  observedAt: string;
}
export interface KnowledgeService {
  /** Schedule retained exact approvals after runtime initialization; does not wait for a human response. */
  resumePendingConfirmations(): Promise<void>;
  snapshot(botId: string, originatingProfile?: BotProfile, projectId?: string): Promise<KnowledgeSnapshot>;
  sync(botId: string): Promise<KnowledgeSnapshot>;
  listProposals(botId: string, originatingProfile?: BotProfile, projectId?: string): Promise<ListedProposal[]>;
  proposeMapping(callerThreadId: string, input: unknown): Promise<Proposal<ProjectMapping>>;
  confirmMapping(callerThreadId: string, proposalId: string, options?: { signal?: AbortSignal }): Promise<Proposal<ProjectMapping>>;
  publishCurated(callerThreadId: string, input: unknown): Promise<CuratedContribution>;
  writeMemory(callerThreadId: string, input: unknown): Promise<ProjectMemory>;
  draftPlan(callerThreadId: string, input: unknown): Promise<Proposal<PlanInput>>;
  approveAndPublish(callerThreadId: string, proposalId: string, options?: { signal?: AbortSignal }): Promise<Proposal<PlanInput>>;
  readEvidence(callerThreadId: string, input: EvidenceRequest): Promise<unknown>;
  recordBlocker(signal: BlockerSignal): Promise<boolean>;
  clearBlocker(id: string): Promise<boolean>;
  sourceVersion(value: unknown): string;
}
