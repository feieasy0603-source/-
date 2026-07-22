# DNS Domain Selection And Legacy Asset Removal Design

## Goal

Allow administrators to manage DNS records for every domain imported from a connected Aliyun account, regardless of whether the domain is available, assigned, or currently marked with a DNS or sync error. Also allow obsolete domains from disabled legacy manual sources to be removed from the local domain pool when they have no business or DNS dependencies.

Neither action may delete or modify an Aliyun domain, an external DNS zone, or a remote DNS record except for the existing explicit DNS record create, update, and delete operations on a connected Aliyun source.

## Observed State

The current DNS selector filters `state.domains` to `status === 'assigned'`. Newly selected Aliyun zones are imported as `available`, so they are absent from the selector even when their source is connected and credentials are usable.

Existing seed-era domains use a disabled `manual` source. They cannot resolve DNS through the account-aware provider and are rejected by the existing pool-removal rule before dependency checks. Some have no remaining local references and are safe to remove from the platform only.

## DNS Selection

The management DNS selector and the row-level "Open DNS" action use one shared eligibility rule:

- source provider is `aliyun`;
- source status is `connected`;
- domain status may be `available`, `assigned`, or `error`.

This makes a newly imported zone available immediately and keeps DNS-error domains reachable for repair. Manual, disabled, and otherwise disconnected sources are not offered as DNS targets because the provider resolver cannot safely perform their writes.

When an administrator follows a DNS link for an ineligible domain, the asset table disables that action and exposes the exact reason rather than navigating to another domain silently. When no eligible domains exist, the DNS page renders an explicit empty state and does not open an invalid record editor.

## Local Pool Removal

Pool removal remains a local database operation protected by the source operation lock and the existing transaction and dependency checks. It still makes no provider call.

Removable source classes are:

- every Aliyun-imported domain, as before; and
- domains on a disabled `manual` legacy source.

Connected or future non-Aliyun sources remain non-removable. This narrowly permits cleanup of the current legacy data without opening deletion for an active provider that has not implemented equivalent source semantics.

The existing blockers remain unchanged: direct customer or subscription assignment, orders, subscriptions, namespaces, root grants, DNS requests, and local DNS records. A block returns the existing `409 DOMAIN_IN_USE` message. A source outside the two removable classes returns `409 DOMAIN_NOT_REMOVABLE`.

## Data Flow

1. Account import creates an `available` local domain attached to the chosen Aliyun source.
2. Bootstrap returns the source provider, source status, and domain status to the management client.
3. DNS eligibility derives from source provider and status, not saleability or assignment status.
4. Record operations continue to resolve credentials from the domain source on the server.
5. A removable legacy domain is deleted only after the locked database transaction finds no blockers; the remote-provider boundary is never entered.

## Testing And Acceptance

- Unit tests cover DNS eligibility for available, assigned, error, manual, and disabled-source domains, including preservation of a requested eligible domain.
- UI tests verify ineligible DNS actions communicate their reason and the empty DNS state blocks record creation.
- Domain removal service tests cover a disabled manual source that has no dependencies, plus non-removable connected manual sources and all existing dependency blockers.
- Frontend removal tests mirror the backend eligibility and surface the exact local blocker.
- Browser verification imports an Aliyun zone, opens its DNS workspace, adds or loads a record through the connected account, removes an unreferenced disabled legacy asset, and confirms dependent legacy assets remain blocked.
- Full validation runs the focused tests, full suite, typecheck, production build, diff check, and production dependency audit.
