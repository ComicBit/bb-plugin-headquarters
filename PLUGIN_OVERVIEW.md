## Your control room

See which agents are working, which questions and permissions are waiting for you, and what has changed across your projects. Rearrange the cards to keep the live agent roster, machine usage, scheduled work, and GitHub progress in view. Choose an existing BB conversation as your assistant without changing its provider, model, credentials, or home.

## Planning with explicit boundaries

Ask for current progress, retain per-project knowledge, and agree source mappings or plans through native confirmation forms. Unavailable sources stay explicit. Approving a plan does not start agents or authorize new project work. Optional needs-attention forwarding sends only new or changed pending items to your chosen conversation and defaults off.

## Independent integrations

Headquarters works without Nudger. If the separately installed [Nudger plugin](https://github.com/ComicBit/bb-plugin-nudger) is running, its validated snapshot adds nudge history, Jev cost estimates and current final-reply obstacles. Headquarters itself never classifies replies or sends continuation nudges. Account Pooler usage and local gardener reports are optional.

## Requirements and costs

Requires BB 0.46 or newer and Plugin SDK 0.6.39 or newer. The dashboard works without Hermes, Nudger, or a selected assistant. Chat uses the selected conversation’s normal provider subscription or credentials. Choosing a Hermes bot requires the separate Hermes Chats plugin. GitHub progress requires authenticated `gh` on the BB server and confirmed source scopes. Nudger uses its own settings, external processing, and potential detector costs.

The installed plugin ID remains orchestrator to preserve upgrade state; its display name is Headquarters.
