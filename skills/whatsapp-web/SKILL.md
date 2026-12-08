---
name: whatsapp-web
description: >-
  Interact with WhatsApp Web through the guarded local Baileys sidecar and MCP
  server. Use when the user asks to check WhatsApp connection status, list
  selected contacts, pull recent WhatsApp messages/events from selected 1:1
  contacts, or draft and send a WhatsApp message to an allowed 1:1 contact with
  explicit user approval.
---

# WhatsApp Web (Guarded)

Use the local `whatsapp-web` MCP tools backed by the `whatsapp-web/whatsapp-web`
sidecar. All access is deterministically enforced by the plugin's `PreToolUse`
guard (`hooks.json`), MCP server, and sidecar engine.

## Security Invariants (Deterministically Enforced)

1. **1:1 individual contacts only**: All WhatsApp groups (`@g.us`), broadcasts
   (`@broadcast`), newsletters/channels (`@newsletter`), and wildcards are
   hard-blocked at every layer.
2. **Pull events ONLY from selected contacts (14-day TTL)**: Groups, broadcasts,
   channels, and unselected incoming 1:1 stanzas are dropped before decryption at
   the Baileys socket layer; only 1:1 contacts with **Pull** enabled are stored
   (and automatically purged after 14 days or upon revoking Pull).
3. **Send ONLY to selected contacts after explicit approval**: Only 1:1 contacts
   explicitly enabled with **Send** in the sidecar UI can be messaged, and the
   `PreToolUse` hook deterministically returns `force_ask` on every
   `whatsapp_send_message` call (ignoring Turbo / Always-Allow cache).
4. **No direct bypasses**: Never read or edit `allowlist.json`, `bridge.json`,
   `whatsapp.db.enc`, `events.jsonl`, `audit.jsonl`, `store.key`, or `auth/`
   directly via file tools or `run_command`; the `PreToolUse` hook hard-denies
   those operations even if the plugin is disabled.

## Workflow

### 1. Check Status & Selected Contacts

Always start by calling:

- `whatsapp_status` — verify the sidecar is running and WhatsApp Web is linked.
- `whatsapp_list_contacts` — inspect which 1:1 contacts are selected and their
  separate `allowPull` and `allowSend` permissions.

If `sidecarRunning` is `false` or `status` is `qr` / `disconnected` / `logged_out`:
- Ask the user to enable/open the **WhatsApp Web** sidecar panel in Antigravity
  to scan the QR code and manage their selected contacts.

### 2. Pull Events from Selected Contacts

Call `whatsapp_pull_events` with:
- `contact`: single selected 1:1 contact (E.164 phone like `+5511999998888`,
  `<digits>@s.whatsapp.net`, or exact allowlist label), OR
- `contacts`: array of selected 1:1 contacts, OR
- omit both to pull across all currently `allowPull`-enabled 1:1 contacts.
- Optional filters: `since` (ISO-8601), `before` (ISO-8601 cursor for paging older
  retroactive history within the 14-day TTL), `direction` (`"incoming"` or
  `"outgoing"`), `type` (e.g. `"text"`, `"media"`, `"image"`, `"video"` (matches
  video/gif/video_note), `"gif"`, `"video_note"`, `"audio"` (matches
  audio/voice_note), `"voice_note"`, `"document"`, `"sticker"`, `"location"`,
  `"poll"`), `query` (fast accent-insensitive SQLite FTS5 search across text,
  captions, filenames, MIME types, and contact labels), and `limit` (1–200,
  default 50).
- For any returned media event where `media.hasBinary` is `true`, call
  `whatsapp_get_media` with `{ "eventId": "<id>" }` to retrieve the decrypted
  attachment metadata + base64 payload (plus native MCP `image` block for
  `image/*` and native MCP `audio` block for `audio/*`).

If a requested contact is unlisted, a group, or does not have `allowPull: true`,
`PreToolUse` deterministically denies the call. Tell the user to enable **Pull**
for that 1:1 contact in the WhatsApp Web sidecar panel rather than attempting
workarounds.

### 3. Draft and Send Messages (Explicit Approval Required)

1. Verify the recipient is in `whatsapp_list_contacts` with `allowSend: true`.
   If not, stop and inform the user they must enable **Send** for that 1:1
   contact in the WhatsApp Web sidecar UI.
2. Show the user the proposed recipient (label + phone number) and exact message
   text before or when invoking `whatsapp_send_message`.
3. Call `whatsapp_send_message` using the contact's immutable E.164 phone or
   `@s.whatsapp.net` JID from `whatsapp_list_contacts` (preferred over mutable
   labels): `{ "contact": "+5511999998888", "message": "<text>" }`.
4. Antigravity's `PreToolUse` guard will deterministically prompt the user with
   `force_ask` showing the exact recipient and message body. Never attempt to
   retry silently if the user rejects the approval prompt.

## Verification

To run the deterministic architecture verifier and full 1:1 policy/guard test suite:

```powershell
$env:PATH = "C:\Program Files\nodejs;$env:PATH"
& "C:\Program Files\nodejs\npm.cmd" run verify
& "C:\Program Files\nodejs\node.exe" --test "$env:USERPROFILE\.gemini\config\plugins\whatsapp-web\tests"
```
