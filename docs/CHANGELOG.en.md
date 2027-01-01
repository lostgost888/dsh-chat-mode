# Changelog

[简体中文](../CHANGELOG.md) · [Project home](README.en.md)

## 0.4.3 · 2027-01-01

- Fixed an issue that could leave the DSH Settings dialog with a title but no navigation or content when the plugin was enabled. The settings entry and the main, sidebar, and floating memory library views now have access to the UI language. No memory library reset or migration is needed.

## 0.4.2 · 2026-12-30

- Fixed a bug where changing the time zone and turning the page could skip some conversations or images in a date search. The memory library now takes you back to page 1 and tells you why.

## 0.4.1 · 2026-12-30

- **Cross-timezone calendar alignment:** Plain calendar-date filters (cards, conversation turns, and archived images), background consolidation timestamps, and the memory library manager now interpret calendar-day boundaries and format timestamps in the active conversation time zone, displaying the active zone explicitly. Optionally reads `@lostgost/dsh-timezone-set` when installed; falls back to the session's reported browser time zone or the local machine zone when unset or `auto`. Handles 23/25-hour DST transitions and non-whole-hour offsets without migrating existing UTC SQLite records.
- **Execution-host wrapper compatibility:** Declares `host: 'independent'` on `chat_kb_search` and `chat_kb_note`, and accepts legitimate local execution-host wrappers for `chat_workspace_save` by verifying step declarations, visible entries, and underlying scope registrations together. Same-name replacements, forged `origin` chains, revoked permissions, and non-local execution-host writes remain blocked with clear non-retry diagnostics.

## 0.4.0 · 2026-12-29 (first public release)

- Adds the separate **Chat (Local Memory)** (`对话模式（本地记忆）`) preset without changing DSH's default preset or built-in Chat.
- Archives conversations by model family. Find, correct, or remove records in the memory library, manage personas, knowledge cards, and images, or change the local storage location.
- Automatic consolidation and saving images and notes (`工作目录与聊天留存`) are on by default. Turn either off without stopping the archive. Consolidation can use extra model quota; saving files still needs DSH's permission.
- Tool access depends on the allowlist, active route, and host permissions. The [project home](README.en.md#optional-integrations) lists optional search, media, and bridge integrations and explains how the preset coexists with Mnemon.

See the [installation instructions](README.en.md#install-and-get-started) and the [guide to data, permissions, cleanup, and DSH requirements](DETAIL.en.md).
