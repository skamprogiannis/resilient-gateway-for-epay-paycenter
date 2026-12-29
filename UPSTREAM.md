# Upstream Provenance

- Project: WebHosting4U Secure Card Gateway for ePay Paycenter (Piraeus Bank)
- WordPress.org slug: `secure-card-gateway-for-epay-paycenter-piraeus-bank`
- Imported version: `1.0.37`
- Archive: `https://downloads.wordpress.org/plugin/secure-card-gateway-for-epay-paycenter-piraeus-bank.1.0.37.zip`
- SHA-256: `ddc388d1e5c07ad619e91dad087055b3bdad7257b8baa7a3cc15416b4b1b855e`
- Import tag: `upstream-1.0.37`
- Imported: `2026-09-04`

## Previous Import

- Imported version: `1.0.36`
- Archive: `https://downloads.wordpress.org/plugin/secure-card-gateway-for-epay-paycenter-piraeus-bank.1.0.36.zip`
- SHA-256: `c3dfb651ce343df7671df4e8b84b8cb40f0b632a3e0a70abe4106d40d509ffc7`
- Imported: `2026-08-01`

The public history begins with the unmodified 1.0.37 archive. Earlier imports
are documented by their archive checksums; the private development history is
not redistributed. Maintained work is on `main`. Import future upstream
releases as separate commits and tags, then run the payment qualification
suite after integrating their changes.

Maintenance release 2.0.1 (2026-09-07) changes follow-up classification,
cancellation returns, and staff review handling. The upstream import remains
unchanged; these fixes belong to the maintained fork.

Maintenance release 2.0.2 (2026-09-08) adds grouped exceptions and a read-only
recovery-status summary. These are maintained-fork changes; the upstream
payment protocol and import remain unchanged.

Release 2.1.0 (2026-09-08) preserves installment choices across checkout
refreshes, makes the recovery window configurable, and combines recovery
settings and verification. The upstream import remains unchanged.

Release 2.1.1 (2026-09-08) corrects the About card's maintainer credit in English
and Greek. Upstream attribution and the imported source remain unchanged.

Release 2.2.0 (2026-09-13) adds native WooCommerce review and order-evidence
interfaces. This is maintained-fork administration work; the upstream import,
callback processing and bank recovery decisions remain unchanged.

Release 2.2.1 (2026-09-15) adds optional handoff diagnostics and audit-driven
callback privacy, signed-decision, concurrent-settlement and durable-recovery
fixes. It preserves per-attempt order evidence, handles activation scheduling
errors and pins CI dependencies. These are maintained-fork changes; the
immutable upstream import remains unchanged.

Maintenance included in release 2.2.2 (implemented 2026-10-05) confirms persisted
recovery workers after concurrent scheduling errors, bypassing stale caches
while preserving genuine failures. This correction belongs to the maintained fork.

Release 2.2.2 (2026-10-28) corrects premature closure of incomplete
FOLLOW_UP failures and rechecks matching historical attempts. It preserves
existing canonical payments while independently verifying those references,
with bounded retries and staff review. These are maintained-fork changes.

Release 2.3.1 (2026-12-29) simplifies staff wording, stops the order panel from
asking for a check that staff have already completed, and returns customers in the
language TranslatePress stored on their order.

Release 2.3.0 (2026-12-29) explains unauthenticated payment failures to
customers, retains their stated reason as unverified staff evidence, restructures
the order panel and emails customers whose unpaid orders are cancelled
automatically. These are maintained-fork changes.
