# Headquarters and Nudger

Independent BB plugins for cross-project coordination and bounded continuation of unnecessarily stopped agent work.

## Language

**Headquarters**:
The dashboard and selected native assistant that understand progress, maintain scoped project memory, plan with the operator and surface genuine attention items. Provider-neutral and independently installable; does not initiate project work unprompted. Stable installed ID/package remain `orchestrator`/`bb-plugin-orchestrator` for upgrade continuity.
_Avoid_: slapper, worker, Hermes-only

**Nudger**:
The independently installable watcher that classifies final execution-ending assistant messages as continuation candidates, obstacles or completion. Owns detector/secret/machine settings, timers, per-thread controls and history. Optional public-protocol integration with Headquarters; no planner or authority to resolve human decisions.
_Avoid_: project manager, permission approver

**Nudge**:
An attributed continuation prompt for unfinished, already-authorized work. It does not grant permissions, answer a product question or authorize new scope. Historical records/copy may call it a slap.
_Avoid_: approval, new assignment

**Mandate**:
The work and stopping boundary assigned to a conversation. An individual issue can be complete while a wider mandate remains unfinished.
_Avoid_: last response, issue status

**Blocker**:
A condition preventing authorized progress, including missing permissions, an unresolved decision, or uncertainty requiring operator input. It is not merely an old or idle conversation.
_Avoid_: stale thread, unnecessary stop

**Project memory**:
Durable knowledge scoped to the selected assistant and BB project. Legacy Hermes selections retain profile-confined project files; native selections use Headquarters' thread/project storage. It is not silently copied or shared between assistants.
_Avoid_: cross-bot notebook, global project summary

**Project mapping**:
The explicit operator-confirmed definition of which work sources/items belong to a BB project, proposed by the selected assistant. It is not an ownership guess from a repository name or bare issue number.
_Avoid_: inferred ownership, global issue bucket

## Project-local knowledge failures

`KnowledgeSnapshot.projectFailures` is a required array of `{ projectId, reason }` for the selected assistant. `sync` returns the same snapshot contract. A malformed mapping/scope, mismatched project/digest, or invalid operator receipt excludes only that project's mapping; it never becomes an empty valid mapping or changes the stored signed bytes. Snapshot and mapping/plan operations for healthy projects continue. A changed assistant/profile operation authority remains a fatal error rather than a project warning.

GitHub refresh failures are attributed to every project whose confirmed mapping depends on the failed source, including explicit item and Project-qualified include/exclude/shared dependencies. Last-good source items and their success timestamp/version remain available with `complete: false` and the current error; successful sources continue refreshing and produce deltas normally. A failed attempt does not invent item removals. Invalid mappings cannot authorize deletion of cached sources, so cleanup waits until mappings can all be verified.

Mapping failures are recomputed on every read and clear when the exact stored mapping and receipt verify again. Source failures survive service recreation via persisted source observations and clear only after that source succeeds or a newly confirmed boundary no longer depends on it. Drafting and publishing a GitHub plan for a failed project rejects with its current failure; an unrelated project's failure does not grant or revoke its authority. Dashboard/index consumers must render `projectFailures` by project rather than treating a successful overall refresh as universal project health.

## Project walks

`project-onboarding.ts` is the selected-assistant per-project walk module; `project-onboarding-contract.ts` owns its public read/action/result schemas. Records extend the existing completed onboarding attempt with `projectWalks`, never replacing its frozen index or original walked/skipped arrays. `conversation-runtime.ts` retains the HC execution mapping and canonical profile authority while confining memory paths and proposals to one project. `tools.ts` filters configuration, cached execution and returned knowledge; `project-file-read.ts` reads declared checkout documentation through the public host-routed SDK only. `knowledge.snapshot/listProposals` can scope before profile reads. Dashboard and authenticated native operator clients share the action; missing consumer authority never becomes a source-send fallback.

