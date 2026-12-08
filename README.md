# WhatsApp Web (Guarded) Plugin for Antigravity

A self-contained, natively typed (Node.js v26 `.ts`, zero build step) Antigravity plugin bundling:

- **WhatsApp Web Sidecar** (`sidecars/whatsapp-web/main.ts`, `sidecars/whatsapp-web/service/engine.ts`): Lightweight native Node.js WhatsApp Web client using [Baileys](https://github.com/WhiskeySockets/Baileys) (no Chrome/Puppeteer overhead), an AES-256-GCM + Windows DPAPI encrypted `node:sqlite` FTS5 database (`whatsapp.db.enc`) with full chat media format support (images, videos, GIFs, video notes, voice notes, audio, documents/PDFs, stickers, locations, contacts, polls, events, albums, interactive), and a CSP-hardened Aux Pane UI (`sidecars/whatsapp-web/ui/`) with live FTS5 search and on-demand media previews.
- **Local MCP Server** (`mcp/server.ts`, 0 runtime deps): Exposes 5 structured tools (`whatsapp_status`, `whatsapp_list_contacts`, `whatsapp_pull_events` with FTS5 `query` and `type` filters, `whatsapp_get_media`, and `whatsapp_send_message`).
- **Deterministic PreToolUse Guard** (`hooks.json` + `hooks/pre_tool_guard.cmd` -> `hooks/pre_tool_guard.ts`, 0 runtime deps): Hard-enforces all 1:1 contact, anti-bypass, and approval policies via `GUARD_FSM` before any tool runs. When the plugin is disabled in Antigravity (`config.json` / `plugin.json`), defers plugin/workspace edits and shell commands to Antigravity's permission config (such as Turbo mode) while still hard-blocking direct access to live `sidecar_data`.
- **Deterministic Architecture, Formatting & FSM Verifier** (`tools/verify.ts` + `architecture.manifest.json`): Enforces pure default Prettier formatting (`FMT-001`), strict layer DAGs, capability/sink allowlists, post-format modularity caps, zero DOM XSS sinks, and exhaustive BFS proofs over `CONNECTION_FSM`, `GUARD_FSM`, and `CONTACT_LIFECYCLE_FSM`.
- **Skill & Policy Rules** (`skills/whatsapp-web/SKILL.md`, `rules/AGENTS.md`): Teaches the agent the guarded workflow.

## Security Model (3-Layer Defense in Depth)

1. **PreToolUse Guard (`hooks/pre_tool_guard.ts`, `hooks/guard_fsm.ts`)**:
   - **Pull events**: Hard-denies (`decision: "deny"`) any request targeting a group (`@g.us`), broadcast, channel, wildcard, unlisted contact, or contact without `allowPull: true`, as well as any unfiltered pull when no contacts have `allowPull: true`.
   - **Send messages**: Hard-denies (`decision: "deny"`) any recipient not in the allowlist, any group/broadcast/channel, or any contact without `allowSend: true`. For permitted 1:1 recipients, **always** returns `decision: "force_ask"` (bypassing Turbo mode and cached "Always Allow" grants) with the exact recipient and message text.
   - **Anti-bypass**: Hard-denies direct file-tool, non-WhatsApp MCP, and shell access to `~/.gemini/antigravity/sidecar_data/whatsapp-web/` (`allowlist.json`, `bridge.json`, `whatsapp.db.enc`, `events.jsonl`, `audit.jsonl`, `store.key`, `auth/`) and direct calls to the sidecar's internal loopback bridge. Requires `force_ask` before modifying plugin security/guard source files when enabled; defers to Antigravity's permission config (e.g. Turbo mode) when the plugin is disabled.
   - **Fail-closed**: Malformed inputs, corrupt `allowlist.json`, or unknown WhatsApp tools always resolve to `decision: "deny"`.
2. **MCP Server (`mcp/server.ts`, `mcp/tool_handler.ts`)**:
   - Re-evaluates `shared/policy_eval.ts` before forwarding any call to the sidecar bridge, and has zero transitive import path to allowlist-mutation functions.
3. **Sidecar Engine (`sidecars/whatsapp-web/service/engine.ts`, `sidecars/whatsapp-web/infra/baileys_socket.ts`)**:
   - Drops all group/broadcast/channel traffic and unselected 1:1 stanzas before decryption (`shouldIgnoreJid`) and never stores unselected message bodies on disk.
   - Enforces a strict 14-day event TTL and immediately purges cached events and encrypted `event_media` BLOBs (`ON DELETE CASCADE`) upon Pull revocation, contact removal, or session logout (plus DPAPI master key rotation for crypto-shredding).
   - Separates the Antigravity UI server (`SidecarApp`, fail-closed on `ANTIGRAVITY_SIDECAR_UI_TOKEN` / `X-Sidecar-Token`) from the loopback MCP bridge (`127.0.0.1`, constant-time `X-Bridge-Token`), so allowlist edits can only be performed by the human user in the UI.

## Setup

1. Clone or copy this repository to `~/.gemini/config/plugins/whatsapp-web/`, then install dependencies in both the root directory (`npm install`) and `sidecars/whatsapp-web/` (`npm install`). Update `mcp_config.json` with absolute paths to `node` and `mcp/server.ts` if your environment requires them.
2. Open **Customizations** in Antigravity and make sure the **whatsapp-web** plugin and its **WhatsApp Web** sidecar are enabled.
3. Open the **WhatsApp Web** Aux Pane view and scan the QR code from your phone (**WhatsApp -> Linked Devices -> Link a Device**).
4. Add 1:1 contacts in E.164 format (e.g., `+5511999998888`) and toggle **Pull** and/or **Send** independently for each contact.

## Formatting, Verification & Testing

```powershell
$env:PATH = "C:\Program Files\nodejs;$env:PATH"
& "C:\Program Files\nodejs\npm.cmd" run format
& "C:\Program Files\nodejs\npm.cmd" run verify
& "C:\Program Files\nodejs\node.exe" --test tests
```

See `AGENTS.md` and `architecture.manifest.json` for full architecture rules, formatting policy (`FMT-001`), budgets, and layer boundaries.
