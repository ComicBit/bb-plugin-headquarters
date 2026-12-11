import { z } from 'zod';
// V1 wire compatibility: historical `leo` names and Telegram basis fields
// represent an authenticated operator, not a particular person or installation.
export const replyClassSchema = z.enum(['answer-from-sources', 'unstick', 'relay-leo-answer', 'undo']);
export const policySchema = z.object({ revision: z.number().int().positive(), stopped: z.boolean(), enabledClasses: z.array(replyClassSchema).max(4).refine(v => new Set(v).size === v.length), judgmentDailyCap: z.number().int().min(0).max(10), policyDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), timezone: z.literal('Europe/Rome') }).strict();
export type CofounderPolicy = z.infer<typeof policySchema>;
export const leoEventSchema = z.object({ eventId: z.uuid(), caseKey: z.string().min(1).max(256), generation: z.number().int().positive(), itemId: z.string().min(1).max(256), kind: z.enum(['leo-answer', 'undo']), text: z.string().min(1).max(8000), telegramMessageId: z.string().min(1).max(128) }).strict();
export const sendPageSchema = z.object({ offset: z.number().int().nonnegative(), limit: z.number().int().min(1).max(100) }).strict();
const decisionIdSchema = z.string().regex(/^R-[A-Za-z0-9_-]{1,100}$/);
const basisSchema = z.array(z.object({ kind: z.enum(['file', 'compass', 'leo-message', 'thread-message', 'url']), ref: z.string().min(1).max(1000).regex(/^[^\r\n\u0085\u2028\u2029]+$/) }).strict()).min(1).max(16);
export const replyMetadataSchema = z.object({ decisionId: decisionIdSchema, class: replyClassSchema, basis: basisSchema }).strict();
const contextSchema = z.string().min(1).max(1000).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u).refine(text => text.trim().length > 0, 'Context cannot be blank');
export const replySchema = z.discriminatedUnion('class', [
  replyMetadataSchema.extend({ class: z.enum(['answer-from-sources', 'unstick']), message: z.string().min(1).max(8000).refine(text => text.trim().length > 0, 'Reply cannot be blank') }).strict(),
  z.object({ decisionId: decisionIdSchema, class: z.literal('relay-leo-answer'), eventId: z.uuid(), context: contextSchema.optional() }).strict(),
  z.object({ decisionId: decisionIdSchema, class: z.literal('undo'), eventId: z.uuid(), context: contextSchema.optional() }).strict(),
]);
export type CofounderReply = z.infer<typeof replySchema>;
export const inboundBridgeOpSchema = z.enum(['policy.publish', 'event.deliver', 'sends.read']);
export const envelopeSchema = z.object({ version: z.literal(1), op: z.enum([...inboundBridgeOpSchema.options, 'gate.challenge', 'gate.response']), botKey: z.string().min(1).max(256), requestId: z.uuid(), issuedAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative(), body: z.json(), mac: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type CofounderEnvelope = z.infer<typeof envelopeSchema>;
export const executionScopeSchema = z.object({
  sourceThreadId: z.string().max(128).regex(/^thr_[A-Za-z0-9_-]+$/),
  caseKey: z.string().max(256),
  generation: z.number().int().positive(),
  decisionId: decisionIdSchema,
  class: replyClassSchema,
}).strict().refine(scope => scope.caseKey === `case:${scope.sourceThreadId}`, 'Case must match canonical source thread');
export type ExecutionScope = z.infer<typeof executionScopeSchema>;
export const gateChallengeSchema = z.object({ challenge: z.uuid(), policyRevision: z.number().int().positive(), scope: executionScopeSchema }).strict();
export const gateResponseSchema = z.object({ challenge: z.uuid(), policy: policySchema, scope: executionScopeSchema }).strict();
