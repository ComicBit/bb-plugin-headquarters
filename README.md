# Headquarters

Headquarters is a BB dashboard for agent activity, pending operator decisions, and GitHub progress across projects. The dashboard works without an assistant, Hermes Chats, or [Nudger](https://github.com/ComicBit/bb-plugin-nudger). The display name is **Headquarters**; the installed plugin ID remains `orchestrator` so upgrades retain existing settings and data.

![Headquarters demo dashboard with assistant chat, pending approvals, project progress, and active agents](./screenshots/dashboard.jpg)

*Screenshot uses fictional projects and activity.*

## Install

Requires BB 0.46 or newer with Plugin SDK 0.6.39 or newer. Install **Headquarters** from BB Community, or build and install this checkout with Node and npm:

```sh
npm ci
npm run build
bb plugin install path:.
```

Open **Headquarters** in the BB sidebar. **Customize** lets you hide, move, or restore cards and replace the dashboard picture.

## Choose an assistant

In **Settings → Installed plugins → Headquarters → Headquarters assistant**, choose an existing BB thread or a bot from the separately installed Hermes Chats plugin. Choosing a conversation does not send anything, start work, or change its provider, model, credentials, or home. Chat uses that conversation's normal provider account. A Hermes Chats bot can be onboarded explicitly from Settings; project memory is scoped to the selected assistant.

GitHub cards need authenticated `gh` on the BB server and operator-confirmed scopes. Confirming a scope is not permission to publish a plan or start work. Headquarters' native forms show what will change before confirming.

If you still use the legacy dedicated `bb_orchestrator` ACP profile rather than Hermes Chats or a native thread, keep its installed policy companion synchronized with this release's `hermes-plugin/` sources. Headquarters validates the installed contract before granting that profile access.

## Optional integrations

- **Forward agent needs you to Headquarters** is off by default. When enabled, Headquarters forwards new or changed stops to the selected assistant after a configurable wait. It does not answer native questions or permissions. Set **Excluded manager threads** (`forwardingExcludedManagerThreadIds`) to whitespace-separated BB thread IDs if those threads and their descendants report through another coordinator. Titles do not confer an exclusion.
- **Hermes Chats**: explicit Bot Chat onboarding, separate case conversations, and read-only alignments require the corresponding Hermes Chats RPCs. Cases stay in shadow mode: the assistant records what it would do; it cannot send a reply back to a source agent.
- **Review and watcher plugins**: leave **Trusted integration plugins** (`trustedIntegrationPluginIds`) blank unless you intend to let another plugin report watcher signals, read forwarded-stop history, or start/read/retire scheduled alignments. Use exact BB plugin IDs separated by whitespace. Private alignment keys and project-onboarding mutations require the native frontend or CLI even when that list is configured. See the [integration contracts](skills/headquarters/SKILL.md).
- **Signed review bridge**: leave **Signed review bridge bot** (`cofounderBotKey`) blank to disable it. An operator can bind it to the exact selected Hermes Chats bot and install a signed peer on that bot's host. See the [bridge contract](skills/headquarters/SKILL.md). It does not enable replies or grant approval authority.
- **Gardening** reads `gardening/report.json` and the adjacent ledger from profiles on the BB server. Reports are read-only; the dashboard stores only its own seen marker. **Nudger** and **Account Pooler** install and configure independently. Nudger classification can use a paid external detector.

## Develop

```sh
npm ci
npm run typecheck
npm test
npm run build
bb plugin publish --check
```

The vendored Nudger tarball pins the shared protocol build; it does not install or activate Nudger in BB. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for licensing and bundled assets.
