# Production Hardening Design

## Goal

Remove the production-blocking tenant-isolation flaw and harden synchronization, authentication, validation, accessibility, responsive interaction, and avoidable rendering work without adding infrastructure dependencies.

## Scope And Constraints

- Preserve the existing React, Express, MySQL, Vitest, and Aliyun provider architecture.
- Keep the single-process deployment model documented in `README.deploy.md`.
- Add no runtime dependencies.
- Keep existing API response shapes unless a new error code is required.
- Treat the existing product specification as authoritative: a root-domain grant is exclusive and cannot coexist with a customer namespace on the same domain.
- Use test-first changes for every behavioral fix.

## Tenant Isolation

Root-domain grants and customer namespaces are mutually exclusive for a domain.

- The customer marketplace lists only domains that are available and have no requested, approved, active, or suspended root grant.
- Namespace availability checks and namespace order creation reject domains with a conflicting root grant. The order transaction locks the domain before checking the grant so a grant request and namespace reservation cannot both succeed concurrently.
- Root-grant requests accept only available domains and reject domains with reserved, active, or suspended namespaces. Admin approval repeats the namespace check inside its transaction to protect against stale requests.
- Root-grant record reads and mutations include `namespace_id IS NULL`, even after mutual exclusion is enforced, so legacy conflicting rows cannot expose one customer's records to another.
- An active root grant is considered unusable while a legacy conflicting namespace exists. The API returns a conflict error until an administrator resolves the data.

## Aliyun Synchronization

The Aliyun provider reads every page of zones and records. Requests use a bounded timeout so an upstream stall cannot hold an Express request indefinitely.

Each domain synchronization is a complete snapshot for the Aliyun source:

1. Read every remote zone page.
2. Lock and upsert all returned zones.
3. Restore a returned zone to `available` when unassigned or `assigned` when it has a customer.
4. Mark source domains absent from the snapshot as `error`, preventing further sale.
5. Commit the snapshot and activity entry together.

No domain or DNS record is automatically deleted during reconciliation.

## DNS Write Recovery

Aliyun remains the first system changed because the local database must store the provider's remote record identifier. Each create, update, and delete operation uses a shared compensating workflow:

- Create: if the local insert fails, delete the newly created remote record.
- Update: load the prior record first; if the local update fails, restore the prior remote value.
- Delete: if the local delete fails, recreate the prior remote record and update its remote identifier locally.
- If compensation also fails, mark the domain `error` and retain both failures in the server log. The domain is then unavailable for sale and clearly requires operator reconciliation.

The workflow is shared by admin, namespace, and root-grant routes. Tests inject provider and database failures to verify compensation and error marking.

## Authentication And Deployment

- The server binds to `127.0.0.1` by default, matching the deployment guide. `HOST` may explicitly override it.
- `TRUST_PROXY` defaults to `loopback`, allowing Express to honor Nginx forwarding only from loopback proxies.
- Login rate limits use normalized email plus client IP. Verification-code issuance has a stricter independent limiter and covers registration and forgot-password flows.
- The in-memory limiter removes expired entries and has a fixed maximum key count. This is sufficient for the documented single-process deployment; a shared store is deferred until multiple application replicas exist.
- Password reset updates the password and revokes all user sessions in one database transaction. Existing cookies must receive `401` afterward.

## Input Validation

- Prices must be finite, non-negative numbers.
- DNS hostnames and record values are validated on the server.
- A and AAAA values must be valid IP addresses.
- CNAME, MX, and NS values must be valid DNS names.
- MX records require an integer priority from 0 through 65535; non-MX records do not retain a priority.
- CAA flags must be 0 through 255 and the value must contain a tag and target.
- TXT values remain free text within the database length limit.

## Frontend Accessibility And Responsiveness

Shared dialogs use the native modal dialog API. Opening a dialog moves focus inside it, makes the background inert, supports `Escape`, and restores focus to the invoking control. The mobile navigation uses the same native modal behavior.

- Current navigation exposes `aria-current="page"`.
- Segmented cycle and payment controls expose `aria-pressed`.
- The subtle text token meets WCAG 2.2 AA contrast for small text.
- Coarse-pointer media rules increase buttons, icon buttons, segmented controls, and toast dismissal controls to at least 44 by 44 CSS pixels while retaining compact desktop density.
- Existing mobile table reflow and reduced-motion behavior remain unchanged.

## Rendering Performance

The order countdown interval runs only while at least one pending order has a reservation expiry. It is removed as soon as no countdown is visible.

## Error Handling

New business conflicts return stable `409` API errors. Validation failures return `400`. Provider timeout and provider failures remain `502`; provider misconfiguration remains `503`. Compensated DNS failures return the original server error, while failed compensation additionally marks the domain as erroneous.

## Testing And Acceptance

- A customer with a root grant cannot read, update, or delete namespace-owned records.
- A root grant and namespace reservation cannot be created on the same domain in either order.
- Provider pagination returns more than one page and synchronization marks missing zones as errors.
- DNS create, update, and delete compensate remote changes after local failure.
- Password reset invalidates an existing session.
- Verification email endpoints and logins enforce independent limits using the proxy-resolved client IP.
- Invalid prices and DNS payloads are rejected before provider calls.
- Dialog and mobile navigation focus, `Escape`, selected-state semantics, contrast, touch targets, and 320px/390px layouts are verified in the browser.
- `npm test -- --run`, `npm run typecheck`, `npm run build`, and `npm audit --omit=dev` pass.

## Deferred Work

- A durable outbox and shared rate-limit store are deferred until the service runs multiple replicas.
- Automatic destructive reconciliation of remote DNS records is intentionally excluded; operator review remains required after uncompensated failures.
