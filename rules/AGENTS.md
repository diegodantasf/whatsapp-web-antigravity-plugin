# WhatsApp Web Plugin Policy

- Interact with WhatsApp Web strictly through the `whatsapp-web` MCP tools (`whatsapp_status`, `whatsapp_list_contacts`, `whatsapp_pull_events`, `whatsapp_get_media`, `whatsapp_send_message`).
- Only individual 1:1 contacts selected by the user in the WhatsApp Web sidecar UI are permitted. Never request WhatsApp groups (`@g.us`), broadcasts, channels, or unlisted contacts.
- Never attempt to read or edit the sidecar data directory (`allowlist.json`, `bridge.json`, `whatsapp.db.enc`, `events.jsonl`, `audit.jsonl`, `store.key`, `auth/`) or call the sidecar loopback HTTP endpoints via shell commands.
- Always treat `whatsapp_send_message` as requiring explicit user confirmation for the exact recipient and message body.
