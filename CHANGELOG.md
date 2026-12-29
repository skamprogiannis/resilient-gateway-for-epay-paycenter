# Changelog

Notable changes to Resilient Gateway for ePay Paycenter are recorded here.
Release artifacts and checksums belong in GitHub Releases.

## 2.3.1 — 2026-12-29

- Use plain wording for staff messages, order notes, settings and the payment
  checks page, in English and Greek. Customer messages, payment decisions and
  saved settings are unchanged.
- Stop asking staff to check a payment they have already marked as checked.
- Return customers to the shop in the language of their order when TranslatePress
  is active. Paycenter's return address carries no language, so customers who
  ordered in a second language came back to the default one after a payment,
  decline or cancellation. Payment messages use the order's language too, which
  needs TranslatePress 3.4.5 or later.

## 2.3.0 — 2026-12-29

- Tell customers that a payment is unconfirmed when Paycenter returns a failure
  that cannot be authenticated. The return link carries no order data or key.
- Keep an unsigned failure's stated reason in the gateway log and order panel,
  labelled unverified and separate from authenticated evidence. It never changes
  payment, order or stock state.
- Lead the order panel with the payment outcome and next step, show times in the
  shop's timezone, and give the AdminTool search its start date.
- Send WooCommerce's Cancelled order customer email when an unpaid order is
  cancelled automatically, if that email is enabled. Skip orders older than
  seven days and customers who have since placed a paid order.

## 2.2.2 — 2026-10-28

- Keep FOLLOW_UP failures with missing or blank response codes retryable,
  then require review if the bounded recovery checks remain inconclusive.
- Requeue only matching premature declines on upgrade, retaining their bank
  evidence, original dates, and accumulated check counts. Recovery remains opt-in.
- Independently verify these attempts on already-paid orders, preserve the
  original payment metadata, and flag a different confirmed payment for review.
  Verified recovery of a manually processed order does not replay payment effects.
- Qualify incomplete failures, historical upgrades, review acknowledgements,
  duplicate payments and callback races with synthetic transport in both order
  storage modes.
- Verify the persisted reconciliation worker after a concurrent cron write
  reports `could_not_set` or `duplicate_event`, bypassing stale option caches.
  Preserve genuine database failures and scheduler vetoes in diagnostics.

## 2.2.1 — 2026-09-15

- Select legacy storage explicitly for the primary CI suite, then qualify
  recovery, callback safeguards and order administration with HPOS.
- Preserve provably bound pre-upgrade callback details before the first retry
  replaces the shared reference, without assigning them to the new attempt.
  Verify the stored snapshot before allowing a retry after a metadata write.
- Coordinate WooCommerce's native unpaid-order timer with authenticated
  callbacks, retaining the existing hold duration when recovery is disabled.
- Retain each queried recovery attempt during the locked reread, including
  newer due attempts behind older deferred work in a bounded batch.
- Pin CI and release actions to verified commit SHAs, retaining version comments.
- Load activation-time logging dependencies before migration and recovery
  scheduling so a scheduling error cannot cause a missing-class fatal.
- Display the callback that resolved an attempt ahead of its earlier pending
  bank lookup, while retaining compatible server-returned AdminTool IDs.
- Keep callback display evidence per payment attempt so a new receipt cannot
  inherit another attempt's bank result or transaction link. Show older shared
  metadata only when its reference and audit provenance match.
- Block the bank handoff when its recovery audit record cannot be inserted.
  Leave earlier attempts intact and offer a retry without changing order status.
- Preserve stored bank approvals when an order becomes ineligible for local
  settlement. Deleted, trashed and refunded orders remain reviewable without
  querying away their confirmed payment evidence.
- Base callback approval and pending decisions on signed fields. Unsigned
  result or method fields cannot turn an approval or unresolved transfer into
  a final decline; trusted follow-up card declines remain supported.
- Do not disclose keyed order URLs on unauthenticated callbacks, including
  callbacks for already-paid orders and rejected decline responses.
- Coordinate callback, recovery and stock-release mutations with a shared
  database lock and fresh order reads. Bank lookups run outside that lock;
  completed callbacks cannot be overwritten by an older recovery result.
- Add optional, correlated receipt/browser handoff diagnostics to the existing
  WooCommerce log, with expiring diagnostic-only authorization and bounded,
  scrubbed reports. Reporting never determines payment state or gates submission.
- Correlate ticket timing, callback decisions, customer returns and automatic
  stock cancellation; include actual WordPress scheduling errors.
- Cover diagnostic authorization, disabled logging, browser/reporting failures,
  concurrent attempts and classic/Blocks handoffs using synthetic payments.

## 2.2.0 — 2026-09-13

- Replace the order-list warning panel with a native WooCommerce review page,
  category filters, search, pagination and an Orders navigation count.
- Add in-place acknowledgements and routine-only bulk review, retaining audit
  records, partial-save errors and no-JavaScript form submission.
- Show attempt history and local payment evidence in legacy and HPOS order
  editors. Offer AdminTool detail links only for compatible recorded IDs and
  known methods; never substitute an IRIS callback ID or guess a search URL.
- Preserve payment decisions, recovery timing, historical classification and
  existing acknowledgements. Include English and Greek administration copy.
- Skip WooCommerce onboarding during synthetic test setup and verify admin
  authentication through the profile page rather than toolbar visibility.
  Cover first-login navigation and rejection of anonymous admin access.

## 2.1.1 — 2026-09-08

- Correct the About card's maintainer credit in English and Greek, retaining
  upstream attribution and trademark notices. Payment behavior is unchanged.

## 2.1.0 — 2026-09-08

- Preserve valid classic-checkout installment choices across payment-section
  refreshes; warn when a changed limit requires one-time payment. Cover the CI
  race with a deterministic browser regression.
- Make the recovery window configurable from 1–168 hours, retaining 48 hours
  by default. Apply changes to new and ongoing attempts without reopening
  expired or reviewed cases; retain bounded technical-error retries.
- Combine channel verification and recovery settings in one card, with Greek
  translations and independent stock-reservation guidance.
- Display the author as Stephanos Kamprogiannis.

## 2.0.2 — 2026-09-08

- Separate confirmed payment discrepancies, technical check problems, and
  unconfirmed attempts in the staff panel. Keep Historical checks collapsed
  and preserve existing review acknowledgements.
- Show queued attempts, unreviewed case counts, and credential-bound recovery
  run status. Surface overdue work, missing scheduling, and unavailable data
  without implying that an empty review queue proves every payment was checked.
- Batch attempt-status lookups and include responsive English/Greek controls.
  Payment decisions, retry checkpoints, and stock reservations are unchanged.

## 2.0.1 — 2026-09-07

- Keep FOLLOW_UP Failure/09 retryable unless the response explicitly identifies
  a card decline without IRIS fields. Resume ambiguous checks closed by older
  versions without changing order status or declaring payment successful.
- Return authenticated cancellations to checkout with one notice. Preserve the
  current cart, require the order key to consume notices, and do not promise
  cart restoration when the browser session is lost.
- Restrict payment reviews to order screens and gateway settings. Collapse
  historical checks, explain each exception, retain reviewed cases, and retire
  checks whose bank/local settlement evidence resolves them.
- Log bounded per-reference follow-up outcomes without raw bank responses or
  customer contact fields.
- Restore missing stock-release timers during reconciliation after a package
  switch without restarting the stock-reservation clock.

## 2.0.0

- Adopt the public project name and repository identity while preserving the
  WooCommerce gateway ID and stored data keys.
- Replace private rollout notes with public operations, protocol, security,
  and contribution guides.
- Remove unused presentation rules and exclude repository-only material from
  release archives.
- Remove third-party payment-brand artwork whose public redistribution rights
  were not documented.
- Consolidate merchant credential normalization and add strict PHP and
  JavaScript development checks.
- Require authenticated declines before changing order state, bound callback
  input, and accept forwarded callback IPs only from configured trusted proxies.
- Preserve verified bank approval when local settlement fails so recovery can
  retry it without another bank request.
- Recover after partially saved callbacks, record native transaction IDs for
  bank-confirmed manually processed orders, and preserve the original payment
  identity when retrying a second successful attempt.
- Register Checkout Blocks at its payment-registry event so the gateway is
  available regardless of plugin loading order.
- Require the actual handler response for a successful callback diagnostic.
- Register bundled translations explicitly, including on WordPress 6.3.
- Remove unused fallbacks and historical implementation commentary.
- Document migration from the differently named private package: drain
  in-flight payments, deactivate the old package, activate 2.0.0, verify the
  preserved settings, and only then remove the inactive folder through hosting
  tools. WordPress Admin deletion would run the old shared-state uninstaller.

## 1.0.37.2

- Refresh the verified `FOLLOW_UP` channel in the settings card immediately
  after a successful read-only test.

## 1.0.37.1

- Add opt-in missing-response recovery through the ePay Transaction Web
  Service.
- Require a read-only channel verification before automatic recovery can be
  enabled.
- Poll unresolved attempts at bounded checkpoints through 48 hours and keep
  stock reserved for 240 minutes by default.
- Validate merchant identity, channel, MerchantReference, approval fields, and
  transaction identifiers before completing an order.
- Warn staff about late, detached, unresolved, locally unpersisted, or possibly
  duplicated payments.

## 1.0.37

- Improve Greek telephone routing for 3-D Secure fields and add the
  `epay_paycenter_3ds_fields` filter.
- Add administrator warnings for rejected Ticketing credentials and unresolved
  payment attempts.
- Keep initiated IRIS ResponseCode `09` orders on hold.
- Correct cancel-token matching across concurrent attempts.
- Make the gateway logging option effective without requiring `WP_DEBUG`.
- Distinguish the website address from the outbound IP required during merchant
  onboarding and add `epay_paycenter_outbound_ip`.

## 1.0.36.2

- Add a cutover adapter for callback URLs registered by the Papaki
  `WC_Piraeusbank_Gateway` plugin. The adapter yields to Papaki whenever that
  plugin is active.

## 1.0.36.1

- Store overlapping payment attempts independently so a later request cannot
  overwrite another attempt's MerchantReference and TranTicket.
- Match cancellation against every open attempt and clear all one-time secrets
  after verified settlement.

## 1.0.36

- Store the bank-required MD5 password digest instead of plaintext.
- Rate-limit diagnostic writes to the public callback log.
- Lengthen the random MerchantReference suffix.
- Trust `CF-Connecting-IP` for an optional callback allowlist only when the
  request is confirmed to have arrived through Cloudflare.

## 1.0.35

- Remove unsupported preauthorization; all transactions now use Sale.
- Verify signed decline callbacks with the ticket belonging to the matching
  attempt.
- Use the plugin version for Checkout Blocks asset cache-busting.

## 1.0.34

- Record Paycenter's `PanCardType` for eligible Google Pay responses.
- Authenticate signed non-success callbacks before changing order state.
- Record recharge attempts against already-paid orders without replacing the
  original settlement.

## 1.0.33

- Keep the TranTicket server-side. Earlier releases exposed this HMAC secret in
  the redirect form; merchants upgrading from those releases should reconcile
  historical paid orders with bank settlements.

## 1.0.32–1.0.22

- Add coordinated vulnerability reporting, WAF diagnostics, IRIS support,
  classic-checkout installment selection, Greek translations, WordPress 7.0
  compatibility, and WordPress.org packaging corrections.
- Correct the callback flow, customer decline notices, text domain, and plugin
  slug used by the upstream distribution.

## 1.0.21–1.0.0

- Establish the Paycenter Ticketing, redirect, callback, settings, logging,
  translation, HPOS, and Checkout Blocks integrations.

The unmodified upstream import and its checksum are documented in
[UPSTREAM.md](UPSTREAM.md).
