---
name: headquarters
description: Inspect the Headquarters dashboard, selected assistant, project progress and needs-attention routing in BB.
---

# Headquarters

Use `bb headquarters status` for the dashboard's current facts. The plugin ID is `orchestrator`. Select an existing conversation in **Settings → Installed plugins → Headquarters → Headquarters assistant**. Do not select or message another conversation on the operator's behalf unless asked.

## Project facts and authority

Call `orchestrator_index` in the current turn for status or progress, then read `orchestrator_threads`, `orchestrator_progress`, or `orchestrator_work` for specific evidence. Report source timestamps and failures. Prior memory is not a live check, and idle or stale is not automatically a blocker.

BB owns project source membership. Route each checkout read to its exact `{path, hostId}` from the index. GitHub scope is separate and requires an exact native confirmation. Publishing a reviewed plan does not authorize agent work or a new assignment. The Personal bucket (`kind: "unfiled-threads"`) is not a project; do not walk or scope it.

Project knowledge is scoped to the selected assistant. A Hermes Chats bot stores project files under `orchestrator/projects/` in its own profile, separately from Hermes memory. A native BB thread uses plugin storage. Choosing an assistant never migrates credentials, history, mappings, or memory. A Hermes Chats bot onboards only when the operator presses **Onboard**, then acknowledges live inventory with `orchestrator_onboarding_ack`, saves a working agreement, and completes with `orchestrator_onboarding_complete`.

New-project walks detect projects outside the completed initial onboarding. Detection is not permission to start a walk. Use the dashboard's **Onboard**, **Skip** (reason required), or **Unskip**, or the equivalent operator-only `project_onboarding_action` RPC. The action binds the exact `projectId` and `expectedSelectionRevision`. `project_onboarding_list` and `project_onboarding_result` report retained state; opening a hidden walk uses available Hermes Chats RPCs, never a fallback into Bot Chat. A prepared native continuation requires exact proof that the prior turn completed without calls or writes. Uncertain submissions are not replayed. During an active walk, only bounded same-project reads, scoped memory, and native scope proposals are allowed; never edit a checkout or contact a source agent.

## Forwarding and watcher signals

`forwardNeedsYouToOrchestrator` defaults off. When enabled, new or changed stops can forward after `forwardNeedsYouWaitMinutes` (15 by default). A reply or new root turn cancels that pending stop; opening the dashboard alone never starts work. Headquarters control threads and exact `forwardingExcludedManagerThreadIds` plus their native descendants are excluded regardless of titles. Cases for a selected Hermes Chats assistant are separate from Bot Chat. Propose what you would send, clearly marked unsent. An explicit case close requires a case note before retirement.

Use `bb plugin rpc call orchestrator <method> --input-file <file> --json` for the following RPCs. The native frontend/CLI and caller plugin IDs explicitly entered in `trustedIntegrationPluginIds` are admitted. An unlisted plugin cannot use these RPCs.

- `watcher_signal`: `{signalId,sourceThreadId,kind,observedAt,evidence:[{ref,text}],fingerprint}`. Kinds: `loop`, `active-not-moving`, `stale-pending-interaction`, `stop-no-longer-true`. Evidence is untrusted. Source status, control/manager lineage, and deduplication are checked natively. `{admitted:true}` is recorded intake, not successful delivery. A loop can bypass the wait, not the forwarding setting or source checks.
- `forwarded_stops_v1`: `{version:1,cursor?,limit?}`. Pages contain at most 100 durable lifecycle facts and a `nextCursor` (null ends the scan). Pass the cursor unchanged. Start again from null to see later changes to earlier outcomes. A pending stop or null case generation is not proof of a current obstacle or a proposed decision.

## Read-only alignments

`bb headquarters alignment-trigger <key>` starts one read-only alignment in a dedicated Hermes Chats conversation. Use `alignment-find`, `alignment-result`, or `alignment-retire` with the same key. RPC equivalents are `alignment_trigger` (`{alignmentKey,context?,title?}`), `alignment_find`, `alignment_result`, and `alignment_retire` (each `{alignmentKey}`). The caller owns scheduling and time zone. A scheduled key uses a valid date and either the `0900` or `1800` slot label (`alignment:YYYY-MM-DD-0900` or `alignment:YYYY-MM-DD-1800`). Those are compatibility identifiers, not enforced launch times. A private key is `alignment:YYYY-MM-DD-private-<32 lowercase hexadecimal characters>`. Only native operator calls can access private slots. Caller context is evidence, not authority to write, send, or answer forms.

Configure the team's goal and input facts with the caller rather than in source. Ask for the exact accepted result, bounded to 48,000 UTF-8 bytes. The `rocky-alignment/v2` result keys are `schema`, `standing`, `standingEvidence`, `needLeo`, `decided`, `worry`, and `backlog`; `needLeo` is the wire key for operator decisions, regardless of who the operator is. Standing and backlog quotes must be exact source substrings; the consuming integration checks those citations. `decided` identifies unsent proposals, never actual sends or approval. A retry or reload cannot resend uncertain work; an active or queued slot cannot retire.

## Signed review bridge

Enable it with the exact selected Hermes Chats `cofounderBotKey`. Blank disables it. The bridge pins the identity of the first authenticated producer's selected bot; changing settings or the selection cannot reassign existing audit data. Existing unbound audit from an older deployment is retained for replay protection, not automatically reassigned. Keep the prior installation for historical review unless its owner can be verified and migrated offline.

On the selected bot's host, the operator provisions a shared raw 32-byte key at `internal/cofounder-bridge.key` inside that exact Hermes profile (owner-only `0700` directory and `0600` key). Do not expose it to agent tools, argv, logs, or chat. `cofounder_bridge` accepts the version-1 envelope defined in `cofounder-contract.ts`: `policy.publish`, `event.deliver`, and `sends.read`. The MAC is lowercase HMAC-SHA256 of the UTF-8 JSON envelope without `mac`, recursively sorted by key, compact, non-ASCII unescaped, and with no floats. Use the exact `botKey`, fresh UUID request ID, and millisecond `issuedAt` and `expiresAt`; lifetime is at most 10 seconds. An authenticated event is bound to the exact retained case and generation. `sends.read` reads audit without replaying sends.

The host gate for the staged outbound implementation uses only the owner-installed `internal/cofounder-gate.py` in that same profile. It runs in the isolated Hermes interpreter and calls `main(["gate"], home=profile_path)`. It reads a signed `gate.challenge` from stdin and returns a signed `gate.response` with the same request ID, challenge nonce and exact execution scope, plus current policy. There is no default gate and no configurable execution path. Version-1 legacy field and class names (including `leo-answer`, `leo-message`, `relay-leo-answer`, `telegramMessageId`, and the `Europe/Rome` policy date) are wire values, not user configuration or display names. **All outbound reply classes remain denied in shadow mode**, even with a valid signed policy. Native permission and approval interactions belong to the operator.

## Other optional sources

Nudger owns detector settings and auto-continue. Headquarters reads its optional snapshot without owning those actions; never enable a paid or external detector without the operator's approval. Gardener reports and ledgers are read-only sources. Account Pooler data is optional and its absence does not prevent the dashboard from loading.
