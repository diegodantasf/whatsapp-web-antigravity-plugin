interface SidecarBridge {
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

interface Window {
  sidecar?: SidecarBridge;
}

type PublicConnectionStatus =
  "disconnected" | "connecting" | "qr" | "connected" | "logged_out" | "error";

interface UiAccountInfo {
  jid?: string;
  phone?: string;
  name?: string;
}

interface UiBackfillContactStatus {
  jid: string;
  label: string;
  state: string;
  ingestedCount: number;
  pagesFetched: number;
  lastSyncedAt?: string | null;
  note?: string | null;
}

interface UiBackfillSummary {
  running: boolean;
  lastRunAt?: string | null;
  totalHistoryIngested: number;
  contacts: UiBackfillContactStatus[];
}

interface UiStatusSummary {
  status?: PublicConnectionStatus | string;
  connected?: boolean;
  account?: UiAccountInfo | null;
  lastError?: string | null;
  policyMode?: string;
  groupsBlocked?: boolean;
  preDecryptionDrop?: boolean;
  eventTtlDays?: number;
  selectedContactsCount?: number;
  pullEnabledCount?: number;
  sendEnabledCount?: number;
  bufferedEventsCount?: number;
  hasQr?: boolean;
  qrUpdatedAt?: string | null;
  backfill?: UiBackfillSummary;
}

interface UiContactEntry {
  jid: string;
  phone: string;
  label: string;
  allowPull: boolean;
  allowSend: boolean;
  addedAt?: string;
  updatedAt?: string;
  lid?: string;
}

interface UiDiscoveredContact {
  jid: string;
  phone: string;
  lid?: string;
  name?: string;
  pushName?: string;
  lastSeenAt?: string;
}

interface UiEventMedia {
  mimeType: string;
  fileName?: string;
  fileSizeBytes?: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  pageCount?: number;
  caption?: string;
  isVoiceNote?: boolean;
  isGif?: boolean;
  isAnimated?: boolean;
  isViewOnce?: boolean;
  hasBinary: boolean;
  sha256?: string;
}

interface UiEventItem {
  id: string;
  timestamp: string;
  unixTs?: number;
  ingestedAt?: string;
  expiresAt?: string;
  contactJid: string;
  contactPhone?: string;
  contactLabel?: string;
  direction: "incoming" | "outgoing" | string;
  type: string;
  text: string;
  pushName?: string;
  source?: string;
  media?: UiEventMedia;
}

interface UiAuditItem {
  ts?: string;
  source: string;
  action: string;
  decision: string;
  code?: string;
  target?: string | string[] | null;
  reason?: string;
  count?: number;
  messageId?: string;
  messageLength?: number;
  allowPull?: boolean;
  allowSend?: boolean;
  resolvedFrom?: string;
}

interface UiStatePayload {
  summary?: UiStatusSummary;
  qrDataUrl?: string | null;
  allowlist?: UiContactEntry[];
  discoveredContacts?: UiDiscoveredContact[];
  recentEvents?: UiEventItem[];
  recentAudit?: UiAuditItem[];
}

interface ApiErrorPayload {
  ok?: boolean;
  error?: string;
}

interface UpsertContactResponse {
  ok?: boolean;
  error?: string;
  contact?: UiContactEntry;
  resolvedFrom?: string | null;
  verifiedOnWhatsApp?: boolean | null;
}

interface SearchEventsResponse {
  ok?: boolean;
  error?: string;
  query?: string;
  count?: number;
  events?: UiEventItem[];
}

interface GetMediaResponse {
  ok?: boolean;
  error?: string;
  eventId?: string;
  mimeType?: string;
  fileName?: string;
  sizeBytes?: number;
  base64Data?: string;
}

interface BackfillRunResponse {
  ok?: boolean;
  error?: string;
  ingestedCount?: number;
  contacts?: UiBackfillContactStatus[];
}

type DomChild = Node | string | number | null | undefined | false;

interface DomElementOptions {
  className?: string;
  text?: string;
  attrs?: Record<string, string>;
}

interface UiStatusElements {
  statusBadge: HTMLElement;
  accountInfo: HTMLElement;
  errorBanner: HTMLElement;
  qrContainer: HTMLElement;
  qrImage: HTMLImageElement;
  allowlistCounts: HTMLElement;
  ttlBadge: HTMLElement;
  backfillStatus: HTMLElement;
  btnSyncHistory: HTMLButtonElement;
  btnClearEvents: HTMLButtonElement;
}

interface UiElements extends UiStatusElements {
  allowlistList: HTMLElement;
  discoveredCount: HTMLElement;
  discoveredList: HTMLElement;
  eventsCount: HTMLElement;
  eventsFilter: HTMLInputElement;
  eventsFeedback: HTMLElement;
  btnToggleClusters: HTMLButtonElement;
  eventsList: HTMLElement;
  auditList: HTMLElement;
  form: HTMLFormElement;
  inputPhone: HTMLInputElement;
  inputLabel: HTMLInputElement;
  inputPull: HTMLInputElement;
  inputSend: HTMLInputElement;
  formError: HTMLElement;
  formInfo: HTMLElement;
  btnConnect: HTMLButtonElement;
  btnDisconnect: HTMLButtonElement;
  btnLogout: HTMLButtonElement;
  logoutConfirm: HTMLElement;
  btnLogoutConfirm: HTMLButtonElement;
  btnLogoutCancel: HTMLButtonElement;
}

interface UiStoreOptions {
  onState: (state: UiStatePayload, store: UiStore) => void;
  onError: (message: string) => void;
}

interface UiStore {
  readonly clusterOpenState: Map<string, boolean>;
  readonly clusterScrollState: Map<string, number>;
  getEventsFilter(): string;
  setEventsFilter(query: string): void;
  getLastState(): UiStatePayload | null;
  isMutating(): boolean;
  shouldRenderAllowlist(signature: string): boolean;
  shouldRenderEvents(signature: string): boolean;
  resetEventsSignature(): void;
  runMutation<T>(fn: () => Promise<T>): Promise<T>;
  refresh(force?: boolean): Promise<void>;
}

interface UiEventsRenderElements {
  container: HTMLElement;
  countEl: HTMLElement;
  toggleBtn: HTMLButtonElement;
  clearBtn: HTMLButtonElement;
}

interface ContactCluster {
  key: string;
  label: string;
  phone: string;
  latestTs: string;
  latestUnix: number;
  events: UiEventItem[];
}
