# NET / IAM deployment candidate

UI → public HTTP API → DCAM contract/fabric → IAM/NET capability → provider adapter.
Identity storage is authoritative in DB02; no provider or database credentials belong to the UI.
Google is the only OAuth adapter and Cloudflare Worker the only edge entry in this release.
The Cases use real OIDC authorization code + PKCE/nonce/state and verified Google issuer/sub;
no access or refresh token is persisted. Static Pages offer a clearly unavailable sign-in
preview, not a simulated user. Visitor tickets are opaque HttpOnly cookies; visitor registration,
explicit activity at the visitor endpoint and guest login retain the same ID until expiry.
A user logout revokes the account session and returns to the existing visitor when valid.

## Deploy
1. Apply `migrations/001-iam.sql` then `migrations/002-task-checkpoint.sql` to the independent ClusterCode DB02 only, using a migration role.
   Verify grants for an application role restricted to the IAM tables. Do not change the Cluster New-o2 database.
2. Build with `python build.py`; configure the independent Worker in `wrangler.toml`.
   Install project dependencies with `npm ci`. Use Wrangler deployment tooling from a configured
   Cloudflare account. Set `DATABASE_URL_2` and `GOOGLE_CLIENT_SECRET` as Worker secrets;
   set `GOOGLE_CLIENT_ID` and `CLUSTER_ORIGIN` to the independent OAuth client and canonical HTTPS origin.
3. Register the exact redirect URI `CLUSTER_ORIGIN/api/auth/google/callback` in Google Cloud.
   Deploy only after configuration and verify the full Google callback, cancellation, repeated visitor
   login, logout, expiry, and user-indexed audit. Do not share secrets with GitHub Pages.
4. For the separate Node administrator host, pass a password via a hidden-input tool to
   `node scripts/admin-password.mjs` (stdin). Store its output as `CLUSTER_ADMIN_PASSWORD_HASH`.
   Run `node backend/admin.mjs` or `node backend/admin.mjs --web 8766`. For remote access
   terminate TLS at a trusted reverse proxy and set the matching HTTPS `CLUSTER_ADMIN_ORIGIN`;
   bind the service to the intended private interface. Use `/admin` and the password prompt.
   Set `DATABASE_URL_2` for management IAM commands.

## Management CLI
- `diagnosis iam policy get`
- `diagnosis iam policy configure -Revision 0 -VisitorDays 7 -Confirm`
- `diagnosis iam audit -User <principal UUID> -Hours 24 -Limit 20`
- The IAM policy revision controls expiry, touch coalescing and provider timeout. The database
  schema and platform resource ceilings remain deployment configuration.

## UI provenance
The login layout, favicon and Portal V2 geometry/animation intentionally reuse the same owner's
Cluster-New-o2 source: `ui/v13-reference.html` (c3d8c8871d7ff7e56e773357cc10311ba30a50fc),
`ui/favicon.svg` (ec9e8a9b8283783e50e241b07ac2beeaef01f2dc),
`ui/portal.js` (ba03f6a21250531afff6515c9bb6f0d053e68642),
and workspace global-loader style (766bdf48bcfd5e11e35bb00f43f167eb236869fa).
The UI adapts to ClusterCode's palette and existing settings and modal dispatch. The loading window
uses actual work completion or an indeterminate progress state, and respects reduced motion.

## Known scope boundaries
The code is not a cloud deployment. DB02 is a single authoritative identity store; existing DB03
KV backups do not cover the new IAM tables. Admin sessions are in-memory on one Node host and not
yet integrated into the public Worker. Identity audit is indexed in DB02; other system audit remains
in the existing local audit stream, and all business data is not yet partitioned by principal.
Visitor touch writes are coalesced and occur at the explicit visitor endpoint; passive browsing
does not extend expiry without that call. Static Pages cannot issue actual visitor or admin sessions.

See [R01–R09 optimization](ARCHITECTURE_REVIEW_V2.md) for newer runtime parameters, cleanup task and telemetry scope.
