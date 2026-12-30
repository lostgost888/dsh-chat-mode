# Chat (Local Memory)

[简体中文](../README.md) · [User guide](DETAIL.en.md) · [Changelog](CHANGELOG.en.md)

Start a chat with local memory in [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). Browse conversations, knowledge cards, and images in the memory library, correct or remove records, and set a persona for each model family. This preset keeps the common search and media tools your route provides. It doesn't replace built-in Chat or change the default preset.

## Install and get started

In DSH, enter `@lostgost/dsh-chat-mode` under **Plugins → Add plugin** (`插件 → 添加插件`) to install and enable it. See the [changelog](CHANGELOG.en.md) for released versions.

After installing, restart if prompted and start a new session with **对话模式（本地记忆）** (Chat with local memory). Open **记忆库** (memory library) from the main sidebar or the chat's right sidebar, then choose a model family. Manage storage, consolidation, and tool access under **Settings → Chat (Local Memory)**. The preset and some controls still use Chinese labels in the English interface. See the [user guide](DETAIL.en.md#dsh-requirements-and-test-coverage) for the DSH version range and test coverage.

## Local storage doesn't mean offline chat

The chat model still receives conversation context, the persona, a short memory overview, and details retrieved as needed. Search and media tools can also use the network, consume quota, or incur charges.

- **Automatic archiving:** Each turn is saved in the memory library after it ends. Sessions in the same DSH profile and model family share a library across workspaces. There's no separate switch to stop archiving; use a different preset if you don't want new turns archived.
- **自动后台静默整理** (automatic consolidation): On by default. It can send archived text and relevant cards to a model from that family or a model you specify for consolidation, which can use extra quota or incur charges. To turn it off, switch it off, then click **保存策略与白名单** (save policy and allowlist) at the bottom of the page. Confirm the change was saved.
- **工作目录与聊天留存** (working directory and saving chat files): On by default. The model may see the current working directory. If DSH allows it, the assistant can save images from this session or plain-text notes in that local directory. Changing this switch saves it separately; you don't need to click **保存策略与白名单**.

Turning off consolidation or file saving doesn't stop archiving. If you switch model families in the same session, DSH can still send earlier messages to the new model. Start a new session to separate chat contexts.

The default tool set doesn't include a general-purpose shell, project file tools, desktop automation, or subagent tools. Before adding a tool, check what data it can access. Adding it to the allowlist doesn't grant host permissions. Removing a library record doesn't delete DSH's original session, saved files, backups, or provider copies. Uninstalling doesn't clear local records. See the [guide to permissions and cleanup](DETAIL.en.md).

## Optional integrations

| Project | What it does in this preset |
| --- | --- |
| [Agy Link (dsh-agy-link)](https://github.com/amlyczz/dsh-agy-link) | Only the `antigravity` route needs a compatible bridge and its MCP configuration. Direct model routes don't need it. |
| [Grok Kit](https://github.com/MaRi23333/dsh-grok-kit) | Optional. Use enabled Grok tools to search, generate or edit images, or run video tasks. |
| [Codex Subscription](https://github.com/WSL043/dsh-codex-subscription) | Optional. Generate images when it provides `codex_image_generate`. |
| [Conversation Timezone (dsh-timezone-set)](https://github.com/lostgost888/dsh-timezone-set) | Optional. Read-only integration aligns memory calendar-day filters and displayed timestamps with the configured conversation time zone, falling back to the browser or local zone when unset or `auto`. |
| [Mnemon (dsh-mnemon)](https://github.com/omdsh-dev/dsh-mnemon) | Can coexist; not required. This preset doesn't use its tools or automatically injected memory. Other presets follow their own settings. |
