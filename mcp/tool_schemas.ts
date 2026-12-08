interface McpToolSchema {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const MCP_SERVER_INFO = {
  name: "whatsapp-web",
  version: "1.0.0",
} as const;

export const MCP_TOOLS: readonly McpToolSchema[] = [
  {
    name: "whatsapp_status",
    description:
      "Check the WhatsApp Web sidecar connection state, linked account info, and counts of selected 1:1 contacts. Never exposes unselected contacts or message bodies.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "whatsapp_list_contacts",
    description:
      "List ONLY the user-selected 1:1 WhatsApp contacts in the allowlist and their individual allowPull and allowSend flags. Unselected contacts and groups are never returned.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "whatsapp_pull_events",
    description:
      "Pull captured WhatsApp events ONLY from selected 1:1 contacts with allowPull enabled. Groups, broadcasts, and unselected contacts are deterministically denied.",
    inputSchema: {
      type: "object",
      properties: {
        contact: {
          type: "string",
          description:
            "Optional single selected 1:1 contact phone (E.164 like +5511999998888), @s.whatsapp.net JID, or exact allowlist label.",
        },
        contacts: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional array of selected 1:1 contacts. If both contact and contacts are omitted, pulls events across all allowPull-enabled 1:1 contacts.",
        },
        since: {
          type: "string",
          description:
            "Optional ISO-8601 timestamp to only return events at or after this time.",
        },
        before: {
          type: "string",
          description:
            "Optional ISO-8601 timestamp to only return events strictly before this time (for paging older retroactive messages within the 14-day TTL).",
        },
        direction: {
          type: "string",
          enum: ["incoming", "outgoing"],
          description: "Optional filter by message direction.",
        },
        type: {
          type: "string",
          description:
            'Optional filter by message format (e.g. "text", "media", "image", "video", "gif", "video_note", "audio", "voice_note", "document", "sticker", "location", "live_location", "contact", "contacts", "poll", "event", "album", "reaction", "interactive").',
        },
        query: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description:
            "Optional SQLite FTS5 full-text search query (accent-insensitive prefix matching across message text, captions, media file names, MIME types, contact label, and pushName) strictly scoped to allowPull-enabled 1:1 contacts.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 50,
          description:
            "Maximum number of events to return (default 50, max 200).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "whatsapp_get_media",
    description:
      "Retrieve the decrypted binary attachment (base64 + metadata, plus native MCP image block for image/* and native MCP audio block for audio/*) for a captured media event strictly owned by an allowPull-enabled 1:1 contact.",
    inputSchema: {
      type: "object",
      properties: {
        eventId: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description:
            "Captured event ID returned by whatsapp_pull_events (where media.hasBinary is true).",
        },
      },
      required: ["eventId"],
      additionalProperties: false,
    },
  },
  {
    name: "whatsapp_send_message",
    description:
      "Send a text message to a single selected 1:1 WhatsApp contact with allowSend enabled. Groups and unselected contacts are hard-blocked; allowed sends ALWAYS require explicit user approval via PreToolUse force_ask.",
    inputSchema: {
      type: "object",
      properties: {
        contact: {
          type: "string",
          description:
            "Selected 1:1 contact phone (E.164 like +5511999998888), @s.whatsapp.net JID, or exact allowlist label.",
        },
        message: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
          description: "Exact text message to send.",
        },
      },
      required: ["contact", "message"],
      additionalProperties: false,
    },
  },
];
