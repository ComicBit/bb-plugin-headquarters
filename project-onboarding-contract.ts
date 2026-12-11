import { z } from 'zod';

export const onboardingProjectIdSchema = z.string().max(128).regex(/^proj_[A-Za-z0-9_-]+$/);
export const projectOnboardingKeySchema = z.string().max(139).regex(/^onboarding:proj_[A-Za-z0-9_-]+$/);
const revisionSchema = z.number().int().nonnegative();
const reasonSchema = z.string().trim().min(1).max(500);
export const projectOnboardingListSchema = z.object({ version: z.literal(1), includeSkipped: z.boolean().default(false), includeCompleted: z.boolean().default(false) }).strict();
const internalPresentationDetails = /[\r\n<>]|https?:\/\/|(?:thr_|proj_)[A-Za-z0-9_-]+|@thread|(?:#msg=|#seq=|\bevent\s+\d+)|\bv?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.-]+)?\b|permitted reads|memory.{0,30}(?:saved|read back)|scope-proposed|unsupported replies/i;
const displaySummarySchema = z.string().trim().min(1).max(600).refine(value => !internalPresentationDetails.test(value), 'Onboarding presentation must use plain words without internal details.')
  .refine(value => (value.match(/[.!?](?=\s|$)/g) ?? []).length <= 3, 'Onboarding presentation permits at most three sentences.');
const displayQuestionSchema = z.string().trim().min(1).max(240).refine(value => !internalPresentationDetails.test(value), 'Onboarding questions must use plain words.');
export const projectOnboardingActionSchema = z.object({
  version: z.literal(1), projectId: onboardingProjectIdSchema, expectedSelectionRevision: revisionSchema,
  action: z.enum(['onboard', 'skip', 'unskip', 'prepare-continuation', 'present', 'describe']), reason: reasonSchema.optional(),
  expectedRequestId: z.string().min(1).max(128).optional(),
  displaySummary: displaySummarySchema.optional(),
  displayQuestions: z.array(displayQuestionSchema).max(2).optional(),
  expectedDescription: z.string().min(1).max(400).optional(),
  description: displayQuestionSchema.optional(),
}).strict().refine(input => input.action !== 'skip' || input.reason !== undefined, 'Skipping requires a reason.')
  .refine(input => input.action === 'present'
    ? input.expectedRequestId !== undefined && input.displaySummary !== undefined
    : input.expectedRequestId === undefined && input.displaySummary === undefined && input.displayQuestions === undefined,
  'Presentation fields are required only for the explicit present action.')
  .refine(input => input.action === 'describe'
    ? input.expectedDescription !== undefined && input.description !== undefined
    : input.expectedDescription === undefined && input.description === undefined,
  'Description fields are required only for the explicit describe action.');
export type ProjectOnboardingAction = z.infer<typeof projectOnboardingActionSchema>;
/** Legacy wire literal retained for existing project walkthrough consumers. */
export const projectOnboardingOutputVersion = 'rocky-project-onboarding/v1';
export const projectOnboardingOutputSchema = z.object({
  schema: z.literal(projectOnboardingOutputVersion), projectId: onboardingProjectIdSchema,
  summary: z.string().trim().min(1).max(1200), questions: z.array(z.string().trim().min(1).max(1200)).max(2),
  github: z.enum(['no-remote', 'scope-proposed', 'scope-confirmed']),
}).strict();
const priorWalkTurnSchema = z.object({
  requestToken: z.string().uuid(), baselineSeq: z.number().int().nonnegative(),
  requestId: z.string().min(1), turnId: z.string().min(1), text: z.string().max(24000), reason: z.string().max(2000).nullable(),
}).strict();
export const projectWalkRecordSchema = z.object({
  projectId: onboardingProjectIdSchema, botKey: z.string().min(1), hostId: z.string().min(1), selectionRevision: revisionSchema,
  onboardingKey: projectOnboardingKeySchema, threadId: z.string().min(1).nullable(), generation: z.number().int().positive().nullable(),
  environmentId: z.string().min(1).nullable(), threadProjectId: z.string().min(1).nullable(),
  phase: z.enum(['new', 'skipped', 'opening', 'open', 'submitting', 'submitted', 'walked', 'failed']),
  mode: z.enum(['walk', 'scope-review']).default('walk'),
  walkedAt: z.number().nonnegative().nullable().default(null),
  requestToken: z.string().uuid(), text: z.string().max(24000), baselineSeq: z.number().int().nonnegative().nullable(),
  requestId: z.string().nullable(), turnId: z.string().nullable(), summary: z.string().max(1200).nullable(),
  questions: z.array(z.string().min(1).max(1200)).max(2), noRemote: z.boolean(), reason: z.string().max(2000).nullable(),
  memoryProof: z.object({ threadId: z.string().min(1), generation: z.number().int().positive(), requestToken: z.string().uuid(), selectionRevision: revisionSchema }).strict().nullable(),
  previousTurn: priorWalkTurnSchema.nullable().default(null),
  earlierTurns: z.array(priorWalkTurnSchema).max(19).default([]),
  presentation: z.object({
    requestId: z.string().min(1), turnId: z.string().min(1),
    displaySummary: displaySummarySchema, displayQuestions: z.array(displayQuestionSchema).max(2), updatedAt: z.string().datetime(),
  }).strict().nullable().default(null),
  descriptionPresentation: z.object({
    sourceDescription: z.string().min(1).max(400), description: displayQuestionSchema, updatedAt: z.string().datetime(),
  }).strict().optional(),
}).strict().refine(record => record.onboardingKey === `onboarding:${record.projectId}`, 'Onboarding key must match the project.');
export type ProjectWalkRecord = z.infer<typeof projectWalkRecordSchema>;
export const projectOnboardingRowSchema = z.object({
  id: onboardingProjectIdSchema, name: z.string(), description: z.string().max(400), createdAt: z.string(),
  hasRemote: z.boolean().nullable(), state: z.enum(['new', 'skipped', 'walking', 'walked', 'failed', 'scope-needed']), reason: z.string().nullable(),
  checkouts: z.array(z.object({ path: z.string(), hostId: z.string(), hostName: z.string().optional() }).strict()).max(1000),
  threadCount: z.number().int().nonnegative(), summary: z.string().max(1200).nullable(), questions: z.array(z.string().min(1).max(1200)).max(2),
  onboardingThreadId: z.string().nullable(),
  displaySummary: displaySummarySchema.optional(),
  displayQuestions: z.array(displayQuestionSchema).max(2).optional(),
  looksAccidental: z.boolean().optional(),
}).strict();
export type ProjectOnboardingRow = z.infer<typeof projectOnboardingRowSchema>;
export const projectOnboardingPageSchema = z.object({ version: z.literal(1), selectionRevision: revisionSchema, botKey: z.string().min(1), observedAt: z.string().datetime(), projects: z.array(projectOnboardingRowSchema).max(1000) }).strict();
export type ProjectOnboardingPage = z.infer<typeof projectOnboardingPageSchema>;
export const projectOnboardingResultSchema = z.object({ version: z.literal(1), projectId: onboardingProjectIdSchema }).strict();
