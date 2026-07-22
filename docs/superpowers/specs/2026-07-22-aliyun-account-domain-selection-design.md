# Aliyun Account And Domain Selection Design

## Goal

Replace free-text domain creation and account-wide automatic import with a multi-account Aliyun workflow:

1. An administrator adds and verifies one or more Aliyun AccessKey pairs in the management UI.
2. The platform fetches the zones visible to a selected account.
3. The administrator explicitly selects the zones to import.
4. Later synchronization updates only imported zones; newly discovered zones remain unimported until selected.

The design preserves existing domain IDs, orders, subscriptions, namespaces, grants, and DNS records.

## Product Decisions

- Multiple Aliyun accounts are supported.
- Credentials are encrypted at rest and never returned to the browser.
- The existing free-text manual-domain entry is removed.
- A source with imported domains cannot be deleted. It can be disabled and re-enabled.
- Disabling an account retains all domain and DNS data but blocks provider mutations until the account is re-enabled and passes a connection test.
- Importing the same zone twice is not allowed, including through different Aliyun accounts.
- Sync never auto-imports newly discovered zones and never deletes a local domain.

## Management Experience

The existing Domain Assets page gains two tabs.

### Domain Pool

The domain table remains the primary operational view. It adds an Account column so each imported zone can be traced to its Aliyun source. The current global `Sync Aliyun` and free-text `Add Domain` actions are removed.

Each active Aliyun account exposes an `Import Domains` command. Per-account sync can be run from the account view. Domain search, status filters, DNS navigation, responsive table behavior, and existing status badges remain unchanged.

### Aliyun Accounts

The account view is a compact table with:

- account label;
- masked AccessKey ID;
- connection status;
- imported domain count;
- last successful test or sync time;
- actions for test, import, edit, disable or enable, and delete.

Adding or editing an account uses a modal with account label, AccessKey ID, and AccessKey Secret. The server tests the credentials before persisting them. Editing the label does not require re-entering the secret; changing either credential requires both credential fields and another successful test.

Delete is enabled only when the account has no imported domains. Accounts with imported domains expose Disable instead. The UI explains that disabling keeps data but pauses synchronization and DNS writes.

### Selective Import

`Import Domains` opens a large modal containing a searchable, paginated checkbox table fetched from Aliyun. Each row shows the domain name and remote zone ID.

- Unimported zones are selectable.
- Zones already imported through this account show `Imported` and are disabled.
- Zones already managed through another Aliyun account show the owning account and are disabled.
- A matching legacy manual domain shows `Will connect existing domain`; importing it reuses the current domain row and relationships.
- The header checkbox selects only eligible rows on the current filtered result.
- The footer shows the total selected count and keeps Confirm disabled until at least one eligible row is selected.

On confirmation, the server refetches the account snapshot and resolves selected remote IDs from that trusted snapshot. Client-supplied names are never accepted as authoritative.

## Data Model

`domain_sources` remains the public account/source record. Every Aliyun account receives a unique public ID rather than the current hard-coded `source-aliyun` ID. Existing fields continue to store the label, provider, status, last sync time, and last error. `config_summary` contains only non-secret display metadata such as the masked AccessKey ID.

A new one-to-one `domain_source_credentials` table isolates encrypted material from ordinary source queries:

- `source_id` primary and foreign key;
- `key_id` identifying the encryption key;
- `ciphertext` containing an encrypted JSON payload with AccessKey ID and Secret;
- `iv` and `auth_tag` for AES-256-GCM;
- timestamps.

Encryption keys are supplied only through server environment variables:

- `CREDENTIAL_ENCRYPTION_KEYS`: JSON object mapping key IDs to base64-encoded 32-byte keys;
- `CREDENTIAL_ENCRYPTION_ACTIVE_KEY_ID`: key ID used for new writes.

The stored key ID permits safe rotation: retain the prior key in the key ring while credentials are rewritten with the active key. Startup rejects a missing active key, malformed key material, or an encrypted row whose key is unavailable. Logs, API errors, activities, and `config_summary` must not contain a full AccessKey ID, secret, ciphertext, IV, or authentication tag.

Existing manual sources and domains are not deleted by migration. They become legacy read-only sources and are excluded from new sales until connected to an Aliyun account. Importing an Aliyun zone whose normalized name matches a legacy manual domain reassigns that existing domain row to the Aliyun source and stores the real remote ID, preserving all foreign-key relationships. A name already attached to another Aliyun source is a conflict.

## Server Architecture

### Credential Service

A small credential service owns validation, AES-256-GCM encryption and decryption, masking, and key lookup. Route handlers and platform-state serializers never handle plaintext credentials beyond the provider construction boundary.

Credential updates follow this order:

1. Validate label and credential shape.
2. construct a temporary Aliyun provider;
3. call a bounded provider request to verify permissions;
4. encrypt the credential payload;
5. write source, encrypted credentials, and audit activity in one transaction.

An invalid or unauthorized key is never persisted.

### Provider Resolution

The current single global `DnsProvider` is replaced in production routes by a provider resolver. Given a domain or source ID, it:

1. loads the source and encrypted credential envelope;
2. rejects disabled, missing, manual, or malformed sources;
3. decrypts credentials only in server memory;
4. constructs an `AliyunDnsProvider` for that operation.

Injected test providers remain supported so unit and MySQL end-to-end tests do not contact Aliyun. Admin, namespace, and root-grant DNS routes all resolve the provider from the target domain before performing the existing locked compensation workflow.

### Account And Import API

Authenticated administrator endpoints:

- `GET /api/domain-sources/aliyun`: list accounts with masked metadata and counts.
- `POST /api/domain-sources/aliyun`: test and create an account.
- `PATCH /api/domain-sources/aliyun/:sourceId`: rename, replace credentials, disable, or enable.
- `DELETE /api/domain-sources/aliyun/:sourceId`: delete only when no domain references the source.
- `POST /api/domain-sources/aliyun/:sourceId/test`: test stored credentials.
- `GET /api/domain-sources/aliyun/:sourceId/zones`: fetch the complete remote zone list and annotate import eligibility.
- `POST /api/domain-sources/aliyun/:sourceId/import`: refetch and import selected remote IDs.
- `POST /api/domain-sources/aliyun/:sourceId/sync`: reconcile only domains already imported from this source.

The existing global `POST /api/domains/sync` and manual `POST /api/domains/manual` endpoints are removed after frontend migration. Unknown clients receive `404`; no compatibility alias performs an account-wide import.

### Import And Sync Consistency

Import uses a transaction plus a stable MySQL advisory lock per normalized domain name. For each selected remote ID it rechecks whether the name is already managed:

- same source and same remote ID: report `alreadyImported`;
- legacy manual source: reassign the existing domain row;
- different Aliyun source: report a conflict without modifying the row;
- absent locally: insert an available domain.

The response reports imported, reconnected, already imported, and conflicted items. Eligible items are not silently skipped.

Per-account sync fetches a complete snapshot but reconciles only rows already attached to that source. Imported zones missing from the snapshot receive `status='error'` and `error_source='sync'`. Reappearing zones clear only sync errors. DNS inconsistency errors remain protected by the existing error-source rules.

## Security And Authorization

- All account, preview, import, test, sync, status, and delete endpoints require an administrator session.
- Credential fields use password inputs and are cleared when a modal closes.
- Responses return only a short AccessKey ID mask.
- Secrets are never placed in React state longer than the open form lifecycle and are never persisted in browser storage.
- Provider errors are normalized through the existing `PROVIDER_ERROR` boundary.
- Source deletion and credential replacement use row locks.
- Domain-name advisory locks prevent two account imports from claiming the same zone concurrently.
- Disabling a source immediately blocks synchronization and DNS writes without deleting local data.

## Error Handling

- Invalid form input: `400 INVALID_INPUT`.
- Duplicate label: `409 SOURCE_NAME_TAKEN`.
- Zone managed by another account: item-level `DOMAIN_SOURCE_CONFLICT` in the import result.
- Delete with imported domains: `409 SOURCE_HAS_DOMAINS`.
- Disabled source operation: `409 SOURCE_DISABLED`.
- Missing encryption key or undecryptable envelope: `503 CREDENTIALS_UNAVAILABLE` without secret detail.
- Aliyun authentication, permission, transport, timeout, and malformed-response failures retain normalized provider errors.

Partial import is explicit. Valid selected zones may commit while conflicts are returned in the same result. A database or provider failure before the trusted snapshot is obtained fails the whole request. No remote DNS mutation occurs during zone import.

## Testing

### Unit Tests

- AES-256-GCM round trip, wrong key, tampered ciphertext, masking, and active-key selection.
- Account input validation and secret-free API serialization.
- Provider resolver chooses credentials by source and rejects disabled or manual sources.
- Import classification for new, existing, legacy, duplicate, and conflicting zones.

### Route And MySQL Tests

- Create, test, edit, disable, enable, and guarded delete for multiple accounts.
- Invalid credentials are not persisted.
- Full provider pagination is visible in the selectable list.
- Selected remote IDs are resolved from a fresh provider snapshot.
- Two accounts cannot concurrently claim the same domain name.
- Legacy manual-domain reassignment preserves domain ID, orders, namespaces, grants, subscriptions, and records.
- Per-account sync never imports an unselected zone and only clears sync-origin errors.
- DNS writes use the credential source belonging to the target domain.
- API responses, activity rows, and logs do not expose credentials.

### Frontend Tests And Browser Acceptance

- Account and Domain Pool tabs retain their selected state without changing page routing.
- Add/edit forms clear secret values on close and show connection failures inline.
- Search, current-page select-all, disabled imported rows, conflict labels, and selected count work correctly.
- Import results refresh both account counts and the domain pool.
- The account table and import modal remain usable at 320, 390, 768, and desktop widths.
- Keyboard focus enters and returns from dialogs; checkbox labels and connection statuses are announced.

Full acceptance requires `npm test -- --run`, `npm run typecheck`, `npm run build`, `npm audit --omit=dev`, migration on a fresh database, migration with legacy manual domains, and browser verification through the running local stack.

## Deployment

Before applying the migration, operators generate a 32-byte key, assign a key ID, and configure both encryption environment variables. The migration does not require plaintext credentials and does not copy current environment-based Aliyun credentials into the database.

After deployment, an administrator adds accounts through the UI and connects legacy domains by selecting matching Aliyun zones. Existing `ALIYUN_ACCESS_KEY_ID` and `ALIYUN_ACCESS_KEY_SECRET` variables are deprecated and ignored by the new account-aware resolver after migration.

## Deferred Work

- Automatic import of newly discovered zones is intentionally excluded.
- Cascading deletion of imported domains is intentionally excluded.
- A cloud secret manager integration is deferred; the encrypted database envelope preserves a future replacement boundary.
- Fine-grained administrator roles are deferred; all current administrators retain source-management permission.
