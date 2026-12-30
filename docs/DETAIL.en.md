# Chat (Local Memory) user guide

[简体中文](DETAIL.md) · [Installation and project home](README.en.md) · [Changelog](CHANGELOG.en.md)

## What gets saved or sent to a model

“Local” means the library is stored on the DSH host. It doesn't mean offline chat or end-to-end confidentiality. The chat model still receives conversation context, the persona, a short memory overview, and details retrieved as needed.

| Feature | When it runs | How to stop it |
| --- | --- | --- |
| Automatic archiving | At the end of a turn, the library saves user input sent to the model family, assistant replies, attachment references, and relevant records of failed requests. The full archive isn't sent on every turn. | There's no separate switch. Use another preset to stop adding new turns to the archive. |
| Automatic consolidation | On by default. Once the turn threshold is reached and the session is idle, it can make an extra request with archived text and relevant cards to a model from that family or a model you specify for consolidation. | In plugin settings, turn off **自动后台静默整理** (automatic consolidation), then click **保存策略与白名单** (save policy and allowlist) at the bottom of the page. Confirm the change was saved. You can still select **立即整理** (consolidate now), which also calls a model. |
| **工作目录与聊天留存** (working directory and saving chat files) | On by default. The model may receive the current working directory. With DSH's permission, the assistant can create image or note files in that local directory. | Turn this off in plugin settings. The switch saves separately, without clicking **保存策略与白名单**. Existing messages and files remain. Messages you type or session recovery notices can still include paths. |

Turning off automatic consolidation or file saving doesn't stop archiving. Model, search, image, and video services can use the network, consume quota, or incur charges under their providers' rules.

Sessions in the same DSH profile and model family share a plugin library even across workspaces. Family libraries separate plugin memory, not the history of an existing DSH session. If you switch families in that session, DSH may still send earlier messages to the new model. Start a new session to separate chat contexts, or use different profiles to separate plugin libraries.

## Use the memory library

Open **记忆库** (memory library) from the main sidebar or the chat's right sidebar. Choose a model family, then choose what to view.

- **人设** (persona): The built-in template is used if you haven't set one. Save your changes. Existing Antigravity sessions may keep their starting configuration, so start a new session after editing a persona.
- **对话归档** (conversation archive): View, correct, or remove past text, remove an image reference, or delete a whole turn. The assistant can look up archived turns and knowledge cards as needed.
- **知识卡片** (knowledge cards): Edit them by hand or consolidate them from past conversations. If you correct or remove a source, derived content based on it is withdrawn. A card with other sources may be marked for review.
- **图片** (images): The library archives only image attachments DSH can read from the session, including uploads and supported generation or editing results. URLs, path-only results, and unreadable old attachments don't count as originals. If you explicitly ask the assistant to inspect an original and the model supports images, the assistant can send the selected original to that model. Other sessions may still reference the same image in the family library.

When you filter conversations or images by date, changing the time zone takes you back to page 1 the next time you turn the page or refresh. You don't need to re-enter your filters.

## Tool and file permissions

**Tool allowlist.** Finding a tool doesn't authorize it. To allow extra tools, click **保存策略与白名单** (save policy and allowlist). Your route must also provide the tool. The plugin blocks known shell, general-purpose project write, desktop automation, session coordination, and subagent tools by name, and blocks tools with the `mnemon_` prefix. Other tools you add are still subject to host permissions.

If tools or permissions change during an operation, the plugin may stop it. A request that's already been sent can't be recalled. Check where each tool sends your data before enabling it.

**工作目录与聊天留存** (working directory and saving chat files). Under **Settings → Chat (Local Memory)**, look for the switch in **对话策略与工具集硬锁** (chat policy and tool restrictions). When the DSH sandbox and approvals allow it, the assistant can create files only under `聊天留存/图片/` (images) or `聊天留存/留言/` (notes) in the current local working directory. It doesn't scan directories, overwrite files, or download external links.

- Images must be DSH attachments from the current session (PNG, JPEG, WebP, or GIF, up to 32 MiB). Notes must be UTF-8 plain text with no external links, up to 64 KiB.
- The plugin refuses to write if it can't verify authorization, if the directory is remote, or if the policy is read-only. If saving fails, check that the current session has permission to write to its local working directory.
- The memory library's management endpoint accepts only local requests and shouldn't be exposed through a proxy. If the library page is unavailable, use the host's default local interface.

## Find or change storage locations

By default, the library lives in `~/.dsh-chat-mode/profiles/<profile>/data/`. The adjacent `storage.json` is the fixed pointer to the library. `~` is the home directory of the account running the **DSH host**, not the home directory of a remote browser device. The plugin doesn't encrypt these files. Protect the host account, file permissions, and backups.

| Data | Location |
| --- | --- |
| Library policy, archive, cards and card history, forgetting records, and consolidation progress | `settings.json` in the library root and `kb.sqlite` for each family |
| Original images, thumbnails, and metadata | The family's `media/` by default; you can set a separate image directory |
| Persona, Markdown copies of cards, and index | The family's `persona.md` and `wiki/` by default; you can place each outside the main library |

1. **Choose a location.** Go to **Settings → Chat (Local Memory) → 存储位置** (storage location). Choose a local volume that supports file locking and SQLite WAL. Don't use a network share or a directory link. Check the destination, then move the library, create an empty one, or attach a complete compatible library. The plugin doesn't merge directories.
2. **Apply and restart.** Select **应用存储位置** (apply storage location) and confirm. Quit DSH completely and restart it. Until then, new records go to the current library. The `storage.json` pointer stays in place.
3. **Check the old copy.** Verify the new location before deciding whether to keep or remove the old library. Changing storage leaves the old copy in place; later corrections and deletions don't reach it.

**Separate directories.** After changing storage, check the directories for images, personas, and Markdown copies separately. If a separate image or mirror directory is unavailable, the plugin won't silently write to the main library instead. If the main library is unavailable, chat requests stop until you fix or locate it again.

**Antigravity persona copies.** Only the `antigravity` route needs a compatible `dsh-agy-link` and an available MCP bridge (`mcpConfigScope` set to `global` or `both`).

When the plugin detects the registered bridge, it can write a copy of the persona to `~/.gemini/config/agents/local-chat-kb-<profile>-<family>/agent.md` and to existing isolated account directories.

These copies are outside the memory library and don't move with it. If writing a copy needed for the main chat fails, the plugin doesn't switch to the default agent.

## Delete data and uninstall

1. **Delete individual records.** In **记忆库** (memory library), choose a family and use **对话归档** (conversation archive) to edit text, remove an image reference, or delete a turn. Images still in use are retained. Files in an unavailable external image directory can't be removed. A normally deleted card can be restored from history. To remove a saved copy, permanently delete that copy from history. Deleting text or database records isn't secure erasure.
2. **Uninstall the plugin.** Before uninstalling, use **存储位置** (storage location) to note the main library, any separate directories, and which family they belong to. Remove the plugin in the DSH plugin manager for your profile and restart if prompted. Uninstalling doesn't delete the library, files saved in chat working directories, or Antigravity persona copies.
3. **Clean up local copies.** Close every DSH instance using the library. Decide what to keep or back up. Check the storage pointer, main library, old copies left by relocation, separate directories, files saved in working directories, and the corresponding Antigravity persona copies. Delete only files that belong to the target library. Don't delete other profiles, entire shared directories, or files belonging to other tools.
4. **Clean up elsewhere.** Removing the library doesn't delete DSH's original sessions or attachments, other backups, or provider copies. If you need to remove them, do it in the systems that hold them. Deleting only the DSH attachment leaves the library copy intact. If you later explicitly ask to inspect the original, the plugin may restore the independent copy to DSH's attachment library, provided the reference still exists and the host allows saving it. Ordinary searches don't restore attachments.

## DSH requirements and test coverage

- Preset ID: `local-chat-kb`. Declared DSH version range: `>=0.3.0-rc.2 <0.4.0-0 || >=0.4.0-rc.1 <0.4.1-0`.
- Offline tests on Windows x64 covered tool permissions and local file saving with DSH `0.3.0-rc.2`, `0.3.0-rc.5`, `0.4.0-rc.1`, and `0.4.0-rc.2`; cross-timezone calendar retrieval and local execution-host wrappers were tested offline on `0.4.0-rc.2`. Other platforms and live provider accounts were not tested.
