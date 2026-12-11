import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { envelopeSchema } from './cofounder-contract.js';
import { alignmentKeySchema, alignmentTriggerSchema, alignmentBindingSchema } from './alignment-routing.js';
import { watcherSignalSchema } from './watcher-contract.js';
import { forwardedStopsRequestSchema, forwardedStopsPageSchema } from './forwarded-stops.js';
export const cofounderRpcContract = defineRpcContract({
  /** Durable source-stop lifecycle only; never a case verdict or an instruction to refresh routing. */
  forwarded_stops_v1: { input: forwardedStopsRequestSchema, output: forwardedStopsPageSchema },
  cofounder_bridge: { input: envelopeSchema, output: z.unknown() },
  watcher_signal: { input: watcherSignalSchema, output: z.object({ admitted: z.boolean() }).strict() },
  alignment_trigger: { input: alignmentTriggerSchema, output: alignmentBindingSchema },
  alignment_find: { input: z.object({ alignmentKey: alignmentKeySchema }).strict(), output: alignmentBindingSchema.nullable() },
  alignment_result: { input: z.object({ alignmentKey: alignmentKeySchema }).strict(), output: alignmentBindingSchema.nullable() },
  alignment_retire: { input: z.object({ alignmentKey: alignmentKeySchema }).strict(), output: alignmentBindingSchema },
});
