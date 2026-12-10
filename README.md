<div align="center">
  <img src="assets/logo.svg" alt="WhatsApp Web (Guarded) Logo" width="84" height="84" />
  <h1>WhatsApp Web (Guarded) for Antigravity</h1>
  <p>
    <strong>Let Antigravity read and draft WhatsApp messages without giving it access to your whole account.</strong><br />
    You choose the exact 1-on-1 contacts it can see, control read and send permissions separately, and approve every outgoing message before it goes out.
  </p>

  <p>
    <a href="#why-this-plugin">Why This Plugin</a> &bull;
    <a href="#screenshots">Screenshots</a> &bull;
    <a href="#quick-start">Quick Start</a>
  </p>
</div>

---

## Why This Plugin?

Most messaging integrations open up your entire inbox to an AI agent. **WhatsApp Web (Guarded)** locks everything down by default and only exposes what you explicitly allow:

- **Only the 1-on-1 contacts you pick** — Group chats, broadcasts, channels, and everyone not on your list are completely ignored.
- **Separate Read and Send toggles** — Let Antigravity read messages from someone without allowing it to send, or turn each permission on and off anytime from the side panel.
- **You approve every outgoing message** — Antigravity can draft replies for you, but it will always show you the exact recipient and text and wait for your confirmation before sending.
- **Lightweight and private** — Runs in the background without opening a heavy hidden browser. Recent messages and attachments are encrypted on your computer, auto-deleted after 14 days, and wiped immediately if you remove a contact or disconnect.
- **Full media & fast search** — Works with text, photos, voice notes, audio, videos, PDFs, documents, stickers, locations, and polls, with instant search and built-in media previews.
- **Clear activity log** — See every allowed, prompted, and blocked action right inside the side panel.

---

## Screenshots

> *All screenshots below use sample contacts and messages.*

### 1. Manage Allowed Contacts (Dark Mode)

Add individual contacts by phone number, toggle **Pull** (read) and **Send** independently, sync the last 14 days of messages, or add recently seen 1-on-1 contacts in one click.

<p align="center">
  <img src="assets/screenshots/aux-pane-allowlist.png" alt="WhatsApp Web side panel showing Connected status, allowed 1-on-1 contacts with separate Pull and Send toggles, and recently discovered contacts" width="760" />
</p>

### 2. Browse Messages, Media Previews & Activity Log

Read recent chats grouped by contact, search across messages and attachments, load photo, voice note, and PDF previews on demand, and review every allowed, prompted, or blocked action in the activity log.

<p align="center">
  <img src="assets/screenshots/captured-events-media.png" alt="Captured messages grouped by contact with inline image preview, voice note and PDF attachments, and Guard and Activity Audit Log" width="760" />
</p>

### 3. Quick QR Code Pairing (Light Mode)

Link your phone in seconds from **WhatsApp -> Linked Devices -> Link a Device**. The panel automatically matches Antigravity's light or dark theme.

<p align="center">
  <img src="assets/screenshots/qr-pairing-light.png" alt="WhatsApp Web side panel in Light Mode showing the QR code pairing screen and empty default contact list" width="760" />
</p>

---

## Quick Start

The easiest way to install this plugin is to ask **Antigravity** to set it up for you. Paste this prompt into Antigravity:

```text
Install the WhatsApp Web (Guarded) plugin from https://github.com/diegodantasf/whatsapp-web-antigravity-plugin into my Antigravity plugins folder, install its dependencies, and configure mcp_config.json for my machine.
```

### Once installed

1. Open **Customizations -> Plugins** in Antigravity and make sure **WhatsApp Web (Guarded)** and its **WhatsApp Web** sidecar are enabled.
2. Open the **WhatsApp Web** side panel and scan the QR code from your phone (**WhatsApp -> Linked Devices -> Link a Device**).
3. Add the 1-on-1 contacts you want Antigravity to access and toggle **Pull** and/or **Send** for each one.

### Try asking Antigravity

- *"Check my WhatsApp connection status and list my allowed contacts."*
- *"Summarize the recent messages and attachments from Alex."*
- *"Draft a WhatsApp reply to Alex confirming the schedule and ask for my approval before sending."*
