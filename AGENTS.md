# WhatsApp Web Plugin — Developer Agent Map

> Runtime chat policy lives in `rules/AGENTS.md` (keep `<= 20` lines).
> Single source of truth for layers, capabilities, sinks, and file ownership: `architecture.manifest.json`.

## Golden Commands (Windows PowerShell 5.1 + Node.js v26.14.0)

Prepend `C:\Program Files\nodejs` to `$env:PATH`; do not use POSIX `&&` or `||` in PowerShell 5.1.

```powershell
$env:PATH = "C:\Program Files\nodejs;$env:PATH"
& "C:\Program Files\nodejs\npm.cmd" run format
& "C:\Program Files\nodejs\npm.cmd" run format:check
& "C:\Program Files\nodejs\npm.cmd" run typecheck
& "C:\Program Files\nodejs\npm.cmd" run typecheck:ui
& "C:\Program Files\nodejs\npm.cmd" run verify
& "C:\Program Files\nodejs\npm.cmd" run verify:json
& "C:\Program Files\nodejs\node.exe" --test tests
```

## Hard Data-Isolation Rule

- **NEVER** read, list, or mutate live `~/.gemini/antigravity/sidecar_data/whatsapp-web/` or `~/.gemini/config/config.json`.
- **NEVER** put real phone numbers, LIDs, personal names, message contents, or real user home paths in tests or source code (`SEC-006` enforces synthetic-only fixtures like `+5511999991111` and `100000000001@lid` at `npm run verify` and `.git/hooks/pre-commit`).
- Always pass an isolated temp directory via `WHATSAPP_WEB_DATA_DIR` in tests and smoke runs.

## Formatting & Runtime Constraints (`FMT-001`)

- **Pure default Prettier (`FMT-001`):** Every `.ts`, `.js`, and `.css` file MUST pass `npm run format:check` using 100% built-in Prettier defaults (80-char width, zero custom `.prettierrc`). Never line-golf; split by SRP if default formatting pushes a file over 350/500 LOC.
- **Node 26 native `.ts` execution** (`tsconfig.json`): `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `strict: true`, zero build step.
- Relative `.ts` imports must end in `.ts` with exact on-disk casing; UI `.js` imports (`tsconfig.ui.json`) must end in `.js`.
- Node built-in imports must use explicit `node:*` specifiers; zero runtime dependencies in `hooks/` and `mcp/`; `sidecars/whatsapp-web/` keeps only `baileys`, `pino`, `qrcode`.

## Forward-Only Layer DAG

```text
contracts -> domain -> fsm -> infra -> service -> entrypoint
tooling   -> contracts, domain, fsm, tooling
ui        -> ui (isolated browser ESM program)
test      -> contracts, domain, fsm, infra, service, entrypoint, tooling, test
```

## Entrypoints & Key Modules

- **PreToolUse Guard:** `hooks/pre_tool_guard.cmd` -> `hooks/pre_tool_guard.ts` -> `hooks/pre_tool_evaluator.ts` (`evaluatePreToolUse()`, respects `shared/plugin_state.ts` disabled deferral)
- **MCP Stdio Server:** `mcp_config.json` -> `mcp/server.ts` -> `mcp/tool_handler.ts` (`handleToolCall()`)
- **Sidecar Host & Engine:** `sidecars/whatsapp-web/sidecar.json` -> `sidecars/whatsapp-web/main.ts` -> `sidecars/whatsapp-web/service/engine.ts` (`createSidecarEngine()`)
- **Encrypted SQLite & FTS5 Store:** `sidecars/whatsapp-web/infra/sqlite_store.ts` (`createEncryptedSqliteStore()`) + `sidecars/whatsapp-web/infra/dpapi_key_store.ts` (whole-DB AES-256-GCM + DPAPI `whatsapp.db.enc` with `events_fts` and `event_media` BLOBs)
- **Browser Native ESM UI:** `sidecars/whatsapp-web/ui/index.html` + `sidecars/whatsapp-web/ui/app.js` (preloaded by `sidecars/whatsapp-web/infra/ui_assets.ts`)
- **Deterministic Verifier:** `tools/verify.ts` (`runVerification()`), `tools/check_format.ts` (`FMT-001`), `tools/verify_fsms.ts` (`verifyAllFsms()`)
- **Git Commit Gate:** `.git/hooks/pre-commit` auto-formats staged `.ts`/`.js`/`.css` files with pure default Prettier, re-stages them, and gates commits on `tools/verify.ts`.

## Declarative Security FSMs

- `CONNECTION_FSM` (`sidecars/whatsapp-web/fsm/connection_fsm.ts`) — WhatsApp socket / QR / logout lifecycle.
- `GUARD_FSM` (`hooks/guard_fsm.ts`) — Fail-closed PreToolUse decision matrix.
- `CONTACT_LIFECYCLE_FSM` (`shared/contact_lifecycle_fsm.ts`) — 1:1 allowlist, pull/send, and 14-day TTL lifecycle.

## Non-Negotiable Mechanical Boundaries

- `shared/json.ts` (`parseJsonUnknown()`): sole `JSON.parse` boundary outside tests.
- `shared/paths.ts` & `sidecars/whatsapp-web/infra/sidecar_config.ts`: sole `process.env` readers outside tests.
- `shared/jid.ts` & `shared/policy_eval.ts`: sole modules permitted to cast branded trust types (`CanonicalIndividualJid`, `CanonicalLidJid`, `SanitizedLabel`, `ValidatedOutgoingText`).
- `shared/allowlist_write.ts` (`saveAllowlist()`): restricted sink; `hooks/` and `mcp/` have zero transitive import path to allowlist writes.
- `shared/types.ts` (`assertNever()`): must unconditionally throw; required in `default:` of FSM union switches.
- `sidecars/whatsapp-web/infra/sqlite_store.ts`: sole `node:sqlite` boundary; stores events, FTS5 indexes, discovered contacts, and media BLOBs encrypted in `whatsapp.db.enc`.
- `sidecars/whatsapp-web/infra/baileys_socket.ts`: sole `baileys` / `pino` adapter and `sendMessage` sink.
- Modularity budgets (measured AFTER default Prettier): `<= 500` LOC hard (`<= 350` warn), `<= 80` LOC/fn, CC `<= 15`, zero barrels/`export *`, zero `export default`, zero cycles, zero `any`/`as unknown as`/empty `catch {}`/UI XSS sinks.
