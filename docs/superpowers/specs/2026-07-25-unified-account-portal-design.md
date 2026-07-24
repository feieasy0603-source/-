# Unified Account Portal Design

## Goal

Merge the customer portal and administration interface into one application host. An administrator first receives the same customer capabilities as a normal customer, then can switch to the administration interface from the account settings control in the upper-right corner. Normal customers never receive an administration switch or administration API access.

## Scope

- A normal customer can update a display name, email address, and password from account settings.
- An administrator has a one-to-one customer identity and can buy domains, manage orders, and manage DNS through the normal portal APIs.
- An administrator can switch between portal and administration views without another login.
- Avatar upload, avatar selection, and avatar persistence are out of scope. The existing account mark is the first character of the display name and is not editable.
- Existing customer ownership rules and administrator-only API guards remain in force.

## Approaches Considered

1. Move every administrator and customer into a new common account table. This is structurally clean, but would require a high-risk migration of existing sessions, foreign keys, and authentication code.
2. Keep the existing tables and bind each administrator to one customer user record. This preserves all current portal ownership queries, lets the portal use a normal `customerId`, and keeps administrator privileges behind the existing administrator session. This is the selected approach.
3. Only switch front-end views. This cannot give an administrator real portal purchases or DNS resources because the existing portal API requires a customer identity.

## Data Model

Add migration `009_unified_account_portal.sql`.

- Add nullable, unique `users.admin_id`, with a foreign key to `admins(id)`. A non-null value means that portal user is the administrator's customer identity.
- Add `email_change_requests` with `user_id`, `new_email`, `code_hash`, `expires_at`, `attempts`, `consumed_at`, and timestamps. It records a requested email independently from the active email so a new address is never used until its code is verified.
- Add indexes for active email-change lookup and `users.admin_id`.

The linked portal user uses its existing `customer_id`; the customer row remains the source of the display name and customer-facing email. The linked user and administrator keep matching email and password hashes. A normal user has `admin_id = NULL` and is never promoted by client input.

## Session And Identity Flow

### Administrator provisioning

`ensureAdminPortalUser(admin)` runs in a transaction whenever an administrator successfully logs in or requests a portal switch.

1. Load the user linked by `admin_id`.
2. If it exists, synchronise any stale customer email and use its customer identity.
3. If it does not exist, reject an unrelated portal user with the same email, then create a customer row and an active, verified user linked to the administrator. The new user receives the administrator's password hash and email.
4. Issue a portal session in addition to the administrator session.

Registration rejects an email already owned by an administrator. Administrator email changes reject an email owned by a different portal user. These application checks prevent ambiguous account selection across the two tables.

### Login, switching, and logout

- `POST /api/portal/auth/login` issues both session cookies whenever the authenticated portal user is linked to an active administrator. If no portal user matches, it also recognizes valid active administrator credentials, provisions or loads the linked portal user, and issues both cookies.
- `POST /api/auth/login` continues to authenticate administrators and also provisions or refreshes their portal session.
- A new authenticated session endpoint returns profile data, whether the actor has administrator capability, and the current portal customer identity. The unified front end uses it instead of treating `/api/me` and `/api/portal/me` as mutually exclusive.
- A unified logout endpoint revokes and clears both cookies. Legacy logout endpoints remain available for compatibility and also clear the matching side.
- Switching view changes only React application state. It never changes the authenticated principal or sends administrator privileges through customer routes.

`requireUser` continues to authorize portal routes from `chengyu_portal_session` and `customerId`. For a linked administrator it also verifies that the associated administrator is still active. `requireAdmin` continues to authorize administration routes from `chengyu_session`. No portal handler receives `adminId` as a substitute for `customerId`.

## Account Settings

The upper-right settings icon opens an account settings modal or settings page in both views.

- **Display name:** update `customers.name`; allow a trimmed 2-120 character value. The first visible character is used as the non-configurable account mark.
- **Email:** require the current password and a syntactically valid, unused new email. Send a six-digit code to the new email. Only a valid, unused code within ten minutes updates `users.email` and `customers.email`; for a linked administrator the same transaction also updates `admins.email`. Revoke both sides' sessions after a successful email change and return the user to login.
- **Password:** require the current password and a new password that meets the existing password policy. Update the linked `users` and `admins` password hashes in one transaction when applicable, revoke both session types, and return the user to login.
- **Administrator view switch:** only profiles with a valid administrator session show `切换到管理端` in portal settings. The administration setting surface shows `返回用户端`.

Email-code errors use the current validation semantics: invalid or used code, expiry, excessive attempts, duplicate email, disabled account, and database failures all return structured API errors without partially changing identity data.

## Front-End Architecture

Create one unified root application that owns session discovery, the active view (`portal` or `admin`), account profile, settings state, and unified logout.

- The default view is the customer portal for every authenticated identity, including administrators.
- `PortalApp` and `AdminApp` remain focused view components and receive authenticated profile/capability data plus a mode-switch callback; they no longer independently decide that the opposite session means unauthenticated.
- `AppShell` gains a right-aligned account-settings icon and optional mode-switch action. It uses the existing native dialog/modal pattern, icon tooltips, and mobile navigation behavior.
- `index.html`, `portal.html`, and `admin.html` mount the same unified root. The legacy `admin.html` can request the administration view as an initial preference, but it still requires a valid administrator session and otherwise falls back to the portal login flow.
- The account settings UI is shared. It contains only display name, email, and password controls; no avatar controls or file uploads are introduced.

## API Surface

Add a dedicated authenticated account route group rather than mixing profile mutations with domain routes.

- `GET /api/session`: authenticated profile, portal customer identity, and `canManagePlatform` capability.
- `POST /api/session/logout`: revoke both applicable session types and clear both cookies.
- `GET /api/account/profile`: display name, email, and capability information for the current portal identity.
- `PATCH /api/account/profile`: update display name.
- `POST /api/account/email-change`: validate current password, store a request, and send a code to the new email.
- `POST /api/account/email-change/confirm`: validate the code and atomically apply the email change.
- `POST /api/account/password`: validate current password and atomically apply the new password.
- `POST /api/account/switch-to-portal`: administrator-only fallback that provisions a linked customer identity and portal session when an older administrator session lacks one.

The API client exposes typed methods for these routes. It does not expose customer resources through administrator calls or administration resources through portal calls.

## Testing And Acceptance

Automated tests cover:

- Migration shape and linkage uniqueness.
- Administrator first login creates one active linked customer user and both sessions; repeat login does not create another customer.
- A linked administrator can complete the standard portal purchase, order, and DNS flow with its own `customerId`.
- Ordinary portal users cannot access administrator routes or render a mode switch.
- A disabled administrator cannot continue using a linked portal session.
- Display-name change updates only the caller's customer profile.
- Email-change requests do not change the active email before verification; duplicate, expired, reused, and invalid codes fail; a confirmed linked administrator email is synchronised across `admins`, `users`, and `customers`.
- Password changes validate the current password, synchronise linked credentials, revoke both session types, and require fresh login.
- Server-rendered portal/admin view tests show the settings control in both views, show the management switch only for administrators, and omit avatar controls.
- Build, typecheck, unit suite, and browser checks verify the initial portal view, portal-to-admin switch, admin-to-portal switch, settings validation, and mobile layout.

## Compatibility And Deployment

Existing separate cookies remain HttpOnly and SameSite=Lax. Existing administrator and customer endpoints stay available during the UI migration. Operators run the normal migration command before deployment; the migration creates no customer identity until an administrator first logs in. Existing customer rows, orders, namespaces, DNS records, and administrator sessions remain unchanged.
