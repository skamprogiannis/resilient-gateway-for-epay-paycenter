const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test, expect } = require('@playwright/test');

const POS_ID = process.env.EPAY_TEST_POS_ID || '99999999';
const ACQUIRER_ID = process.env.EPAY_TEST_ACQUIRER_ID || '14';
const PRODUCT_ID = Number(process.env.EPAY_TEST_PRODUCT_ID || 0);
const CANONICAL_CALLBACK = '/wc-api/epay_paycenter/';
const LEGACY_CALLBACK = '/wc-api/WC_Piraeusbank_Gateway';

function decodeHtml(value) {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#039;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
}

function redirectFields(html) {
  const form = html.match(/<form[^>]+id=["']epay-paycenter-form["'][\s\S]*?<\/form>/i)?.[0] || '';
  const fields = {};
  for (const input of form.matchAll(/<input\b[^>]*>/gi)) {
    const name = input[0].match(/\bname=["']([^"']*)["']/i)?.[1];
    const value = input[0].match(/\bvalue=["']([^"']*)["']/i)?.[1] || '';
    if (name) fields[decodeHtml(name)] = decodeHtml(value);
  }
  return fields;
}

function fakeTicket(merchantReference) {
  return `TST${crypto.createHash('sha256').update(merchantReference).digest('hex').slice(0, 29)}`;
}

function callbackPayload(orderId, merchantReference, overrides = {}) {
  const payload = {
    ResultCode: '0',
    ResultDescription: 'Approved',
    MerchantReference: merchantReference,
    ResponseCode: '0',
    ResponseDescription: 'Approved',
    StatusFlag: 'Success',
    SupportReferenceID: `8${orderId}`,
    ApprovalCode: 'TST123',
    Parameters: `wc_order_id=${orderId}`,
    TransactionId: `9${orderId}`,
    AuthStatus: '',
    PackageNo: '1',
    PaymentMethod: 'Card',
    CardType: 'VISA',
    ...overrides,
  };
  const ticket = fakeTicket(merchantReference);
  const signed = [
    ticket,
    POS_ID,
    ACQUIRER_ID,
    payload.MerchantReference,
    payload.ApprovalCode,
    payload.Parameters,
    payload.ResponseCode,
    payload.SupportReferenceID,
    payload.AuthStatus,
    payload.PackageNo,
    payload.StatusFlag,
  ].join(';');
	payload.HashKey = Object.prototype.hasOwnProperty.call(overrides, 'HashKey')
	  ? overrides.HashKey
	  : crypto.createHmac('sha256', ticket).update(signed).digest('hex').toUpperCase();
  return payload;
}

async function setFixture(request, path, data) {
  const response = await request.post(`/wp-json/epay-test/v1/${path}`, { data });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function createOrder(request, { shippingMethod = 'flat_rate', ...extra } = {}) {
  const response = await request.post('/wp-json/epay-test/v1/create-order', {
    data: {
      product_id: PRODUCT_ID,
      shipping_method: shippingMethod,
      ...extra,
    },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function issueAttempt(request, order, headers = {}) {
  const response = await request.get(order.receipt_url, { headers });
  const html = await response.text();
  expect(response.ok(), html.slice(0, 500)).toBeTruthy();
  const fields = redirectFields(html);
  expect(fields.MerchantReference).toMatch(new RegExp(`^${order.order_id}-[A-Z0-9]{12}$`));
  expect(fields.ParamBackLink).toContain(`order_id=${order.order_id}`);
  expect(fields).not.toHaveProperty('TranTicket');
  return fields;
}

async function readOrder(request, orderId) {
  const response = await request.get(`/wp-json/epay-test/v1/order/${orderId}`);
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function queuedNotice(request, orderId) {
  const response = await request.get(`/wp-json/epay-test/v1/queued-notice/${orderId}`);
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

async function loginAsLocalAdmin(page) {
  // Use real WordPress authentication without racing the login page's delayed autofocus.
  await page.request.get('/wp-login.php');
  const response = await page.request.post('/wp-login.php', {
    form: { log: 'localadmin', pwd: 'localadmin123', testcookie: '1' }, maxRedirects: 0,
  });
  expect(response.status()).toBe(302);
  await page.goto('/wp-admin/profile.php');
  await expect(page).toHaveURL(/\/wp-admin\/profile\.php$/);
  await expect(page.locator('#user_login')).toHaveValue('localadmin');
}

async function sendCallback(request, path, payload) {
  return request.post(path, { form: payload, maxRedirects: 0 });
}

const GATEWAY_SETTINGS = '/wp-admin/admin.php?page=wc-settings&tab=checkout&section=epay_paycenter';
const REVIEW_PAGE = '/wp-admin/admin.php?page=epay-payment-reviews';

function checkpointHours(row) {
  return (Date.parse(row.next_check_at + 'Z') - Date.parse(row.created_at + 'Z')) / 3600000;
}

async function runWindowWorker(request, order) {
  await setFixture(request, 'follow-up/isolate-queue', { order_ids: [order.order_id] });
  await setFixture(request, `follow-up/prioritise/${order.order_id}`, {});
  await setFixture(request, 'follow-up/worker', {});
  return readOrder(request, order.order_id);
}

async function saveRecoveryWindow(page, value) {
  const field = page.locator('#woocommerce_epay_paycenter_follow_up_window_hours');
  const form = await field.evaluate(input => Object.fromEntries(new FormData(input.form)));
  form.woocommerce_epay_paycenter_follow_up_window_hours = value;
  form.save = 'Save changes';
  const response = await page.request.post(GATEWAY_SETTINGS, { form });
  expect(response.ok()).toBe(true);
  await page.goto(GATEWAY_SETTINGS);
  return response.text();
}

test('@admin-login prepared site requires authentication and skips WooCommerce onboarding', async ({ page }) => {
  const anonymous = await page.request.get('/wp-admin/profile.php', { maxRedirects: 0 });
  expect(anonymous.status()).toBe(302);
  expect(new URL(anonymous.headers().location).pathname).toBe('/wp-login.php');

  await loginAsLocalAdmin(page);
  await page.goto('/wp-admin/');
  await expect(page).toHaveURL(/\/wp-admin\/$/);
  await page.goto('/wp-admin/admin.php?page=wc-admin');
  await expect(page).toHaveURL(url => url.searchParams.get('page') === 'wc-admin' && !url.searchParams.has('path'));
  await expect(page.getByRole('heading', { name: 'Welcome to Woo!', exact: true })).toHaveCount(0);
});

test('@about settings identify the current maintainer and retain trademark notices', async ({ page }) => {
  await loginAsLocalAdmin(page);
  for (const [locale, attribution] of [
    ['en_US', 'Maintained by Stephanos Kamprogiannis. Licensed under GPL-2.0-or-later.'],
    ['el', 'Συντηρείται από τον Stephanos Kamprogiannis. Διατίθεται με άδεια GPL-2.0-or-later.'],
  ]) {
    await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Locale': locale });
    await page.goto(GATEWAY_SETTINGS);
    const about = page.getByRole('region', { name: locale === 'el' ? 'Σχετικά με το πρόσθετο' : 'About this plugin', exact: true });
    await expect(about).toContainText(attribution);
    await expect(about).not.toContainText('WebHosting4U');
    await expect(about).toContainText('Euronet Merchant Services');
    await expect(about).toContainText(locale === 'el' ? 'εμπορικά σήματα' : 'trademarks');
    for (const [name, width] of [['desktop', 1280], ['mobile', 390]]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await about.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      if (process.env.EPAY_TEST_CAPTURE_UI) await about.screenshot({ path: test.info().outputPath(`about-${name}-${locale}.png`) });
    }
  }
});

test('@recovery-settings verifies, configures and saves recovery in one card', async ({ page, request }) => {
  const order = await createOrder(request);
  await issueAttempt(request, order);
  await loginAsLocalAdmin(page);
  await page.goto(GATEWAY_SETTINGS);
  const card = page.locator('section.epay-card').filter({ has: page.getByRole('heading', { name: 'Missing payment results', exact: true }) });
  await expect(card).toHaveCount(1);
  await expect(card.locator('#epay-follow-up-order')).toBeVisible();
  const hours = card.locator('#woocommerce_epay_paycenter_follow_up_window_hours');
  await expect(hours).toHaveValue('48');
  await card.locator('#epay-follow-up-order').fill(String(order.order_id));
  await card.locator('#epay-follow-up-test').click();
  await expect(card.locator('#epay-follow-up-result')).toContainText('The test worked.');
  await card.locator('#woocommerce_epay_paycenter_follow_up_enabled').check();
  await saveRecoveryWindow(page, '84');
  await expect(hours).toHaveValue('84');
  await expect(card.locator('#epay-follow-up-status')).toHaveText('Active');
  await expect(card.locator('#woocommerce_epay_paycenter_follow_up_hold_minutes')).toHaveValue('240');
  for (const invalid of ['0', '169', '-1', '1.5', 'abc', '']) {
    const response = await saveRecoveryWindow(page, invalid);
    await expect(hours).toHaveValue('84');
    expect(response.includes('Enter a whole number of hours from 1 to 168.'), `Validation message for ${JSON.stringify(invalid)}`).toBe(true);
  }
  for (const valid of ['1', '168', '48']) {
    await saveRecoveryWindow(page, valid);
    await expect(hours).toHaveValue(valid);
  }
  expect((await readOrder(request, order.order_id)).status).toBe('pending');
  await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Locale': 'el' });
  await page.reload();
  const translated = page.locator('section.epay-card').filter({ has: page.locator('#epay-follow-up-order') });
  await expect(translated).toContainText('Διάρκεια ελέγχων πληρωμής (ώρες)');
  for (const [name, width] of [['desktop', 1280], ['mobile', 390]]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await translated.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    if (process.env.EPAY_TEST_CAPTURE_UI) await translated.screenshot({ path: test.info().outputPath(`recovery-${name}-el.png`) });
  }
  await page.goto('/wp-admin/plugins.php');
  await expect(page.locator('[data-slug="resilient-gateway-for-epay-paycenter"]')).toContainText('Stephanos Kamprogiannis');
});

test('@recovery-window uses bounded creation-relative checkpoints and preserves expired cases', async ({ page, request }) => {
  const verification = await createOrder(request);
  await issueAttempt(request, verification);
  await verifyAndEnableFollowUp(request, verification);
  await loginAsLocalAdmin(page);
  await page.goto(GATEWAY_SETTINGS);
  let expired;
  for (const [hours, age, expected] of [[48, 25, 48], [1, 0.5, 1], [168, 49, 72], [84, 73, 84], [84, 85, null]]) {
    await saveRecoveryWindow(page, String(hours));
    const order = await createOrder(request);
    const attempt = await issueAttempt(request, order);
    await setFixture(request, `follow-up/age-attempt/${order.order_id}`, { age_seconds: age * 3600 });
    await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
    const result = await runWindowWorker(request, order);
    const row = result.epay.follow_up[attempt.MerchantReference];
    expect(result.status).toBe('pending');
    expect(result.epay.stock_release_scheduled).toBe(true);
    if (expected === null) {
      expect(row.state).toBe('unresolved');
      expect(row.next_check_at).toBeNull();
      expired = { order, before: result };
    } else {
      expect(row.state).toBe('pending');
      expect(checkpointHours(row)).toBe(expected);
    }
  }
  await saveRecoveryWindow(page, '168');
  expect(await readOrder(request, expired.order.order_id)).toEqual(expired.before);
  await page.goto(`${REVIEW_PAGE}&review_group=historical`);
  const historical = page.locator('.epay-review-table');
  await expect(historical).toContainText(expired.before.epay.merchant_reference);
});

test('@recovery-window updates ongoing work without reopening reviewed attempts and retains bounded error retries', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
  await runWindowWorker(request, order);
  await setFixture(request, `follow-up/age-attempt/${order.order_id}`, { age_seconds: 49 * 3600 });
  await loginAsLocalAdmin(page);
  await page.goto(GATEWAY_SETTINGS);
  await saveRecoveryWindow(page, '168');
  const extended = await runWindowWorker(request, order);
  expect(checkpointHours(extended.epay.follow_up[attempt.MerchantReference])).toBe(72);
  await saveRecoveryWindow(page, '1');
  const expired = await runWindowWorker(request, order);
  expect(expired.epay.follow_up[attempt.MerchantReference].state).toBe('unresolved');
  expect(expired.status).toBe('pending');
  await page.goto(REVIEW_PAGE);
  const group = page.locator('.epay-review-row').filter({ hasText: attempt.MerchantReference });
  await group.getByRole('button', { name: 'Mark as checked' }).click();
  await expect(page.locator('.epay-paycenter-review')).not.toContainText(attempt.MerchantReference);
  await page.goto(GATEWAY_SETTINGS);
  await saveRecoveryWindow(page, '168');
  expect(await readOrder(request, order.order_id)).toEqual(expired);

  const errors = await createOrder(request);
  const errorAttempt = await issueAttempt(request, errors);
  await setFixture(request, `follow-up/age-attempt/${errors.order_id}`, { age_seconds: 169 * 3600 });
  await setFixture(request, 'fake-follow-up', { scenario: 'transport_error', channel: 'eCommerce' });
  for (let count = 1; count <= 3; count++) {
    const checked = await runWindowWorker(request, errors);
    const row = checked.epay.follow_up[errorAttempt.MerchantReference];
    expect(row.attempts).toBe(count);
    expect(checked.status).toBe('pending');
    if (count < 3) {
      expect(row.state).toBe('query_error');
      const delay = Date.parse(row.next_check_at + 'Z') - Date.now();
      expect(delay).toBeGreaterThan(3500000);
      expect(delay).toBeLessThanOrEqual(3605000);
    } else {
      expect(row.state).toBe('unresolved');
      expect(row.next_check_at).toBeNull();
    }
  }
});

test('@recovery-window accepts a verified approval after 48 hours once, within an extended window', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await loginAsLocalAdmin(page);
  await page.goto(GATEWAY_SETTINGS);
  await saveRecoveryWindow(page, '84');
  await setFixture(request, `follow-up/age-attempt/${order.order_id}`, { age_seconds: 49 * 3600 });
  const paid = await runWindowWorker(request, order);
  expect(paid.status).toBe('processing');
  expect(paid.epay.follow_up[attempt.MerchantReference].state).toBe('paid');
  await setFixture(request, 'follow-up/worker', {});
  expect(await readOrder(request, order.order_id)).toEqual(paid);
});

test.beforeEach(async ({ request }) => {
  await setFixture(request, 'legacy-plugin', { active: false });
  await setFixture(request, 'fake-epay-result', { result_code: '0' });
  await setFixture(request, 'fake-epay-barrier', { target: 0 });
  await setFixture(request, 'fake-waf-result', { scenario: 'passthrough' });
  await setFixture(request, 'follow-up/reset', {});
  await setFixture(request, 'callback-ip-policy', { allowed: [], trusted: [] });
});

test.afterEach(async ({ request }) => {
  await setFixture(request, 'legacy-plugin', { active: false });
  await setFixture(request, 'fake-epay-barrier', { target: 0 });
  await setFixture(request, 'fake-waf-result', { scenario: 'passthrough' });
  await setFixture(request, 'callback-ip-policy', { allowed: [], trusted: [] });
});

async function verifyAndEnableFollowUp(request, order, channel = 'eCommerce') {
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel });
  const verification = await setFixture(request, `follow-up/test-channel/${order.order_id}`, {});
  expect(verification.success).toBe(true);
  expect(verification.channel).toBe(channel);
  const enabled = await setFixture(request, 'follow-up/enable', {});
  expect(enabled.follow_up_enabled).toBe(true);
  expect(enabled.follow_up_channel).toBe(channel);
  return verification;
}

test('@callback @followup @payment-race recovery cannot fail an order paid by an overlapping callback', async ({ request }) => {
  const order = await createOrder(request);
  const first = await issueAttempt(request, order);
  const second = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  const run = await setFixture(request, `follow-up/overlap/${order.order_id}`, {
    reference: first.MerchantReference,
    callback: callbackPayload(order.order_id, second.MerchantReference),
  });
  expect(run.callback_delivered).toBe(true);
  const paid = await readOrder(request, order.order_id);
  expect(paid.status).toBe('processing');
  expect(paid.epay.payment_complete_count).toBe(1);
  expect(paid.epay.settled_reference).toBe(second.MerchantReference);
  expect(paid.epay.follow_up[second.MerchantReference].state).toBe('paid');
  await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect((await readOrder(request, order.order_id)).status).toBe('processing');
});

test('@followup @due-attempts a newer due approval is recovered behind ten deferred attempts', async ({ request }) => {
  const order = await createOrder(request);
  for (let index = 0; index < 10; index += 1) await issueAttempt(request, order);
  const latest = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, 'follow-up/isolate-queue', { order_ids: [order.order_id] });
  await setFixture(request, `follow-up/prioritise/${order.order_id}`, { reference: latest.MerchantReference });
  await setFixture(request, 'follow-up/worker', {});
  const paid = await readOrder(request, order.order_id);
  expect(paid.status).toBe('processing');
  expect(paid.epay.settled_reference).toBe(latest.MerchantReference);
  expect(paid.epay.payment_complete_count).toBe(1);
  expect(paid.epay.follow_up[latest.MerchantReference].state).toBe('paid');
});

test('@smoke downstream and local Paycenter boundary are active', async ({ request }) => {
  const response = await request.get('/wp-json/epay-test/v1/health');
  expect(response.ok(), await response.text()).toBeTruthy();
  const health = await response.json();

  expect(health).toMatchObject({
    local_only: true,
    fake_epay_available: true,
    epay_version: process.env.EPAY_TEST_PLUGIN_VERSION || '2.3.1',
    epay_enabled: true,
    epay_mode: 'test',
    epay_password_storage: 'md5-digest',
    legacy_papaki_active: false,
  });
});

test('@smoke @locale bundled Greek translations load for the selected request only', async ({ request }) => {
  const before = await request.get('/wp-json/epay-test/v1/locale');
  expect(before.ok(), await before.text()).toBeTruthy();
  const defaultLocale = await before.json();

  const translated = await request.get('/wp-json/epay-test/v1/locale', {
    headers: { 'X-Epay-Test-Locale': 'el' },
  });
  expect(translated.ok(), await translated.text()).toBeTruthy();
  expect(await translated.json()).toEqual({
    locale: 'el',
    not_verified: 'Δεν έχει δοκιμαστεί',
  });

  const after = await request.get('/wp-json/epay-test/v1/locale');
  expect(after.ok(), await after.text()).toBeTruthy();
  expect(await after.json()).toEqual(defaultLocale);
});

test('@smoke gateway is text-only unless a valid custom icon URL is supplied', async ({ request }) => {
  try {
    expect(await setFixture(request, 'gateway-icon', { action: 'clear' })).toEqual({ icon_html: '' });
    expect(
      await setFixture(request, 'gateway-icon', { action: 'set', url: 'javascript:alert(1)' }),
    ).toEqual({ icon_html: '' });

    const custom = await setFixture(request, 'gateway-icon', {
      action: 'set',
      url: 'https://example.com/custom-payment-icon.svg',
    });
    expect(custom.icon_html).toContain('src="https://example.com/custom-payment-icon.svg"');
  } finally {
    await setFixture(request, 'gateway-icon', { action: 'clear' });
  }
});

test('@callback canonical card success verifies and clears all one-time secrets', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);

  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference));

  const stored = await readOrder(request, order.order_id);
  expect(['processing', 'completed']).toContain(stored.status);
  expect(stored.epay).toMatchObject({
    ticket_rows: 1,
    open_ticket_count: 0,
    has_open_ticket_secrets: false,
    has_legacy_tran_ticket: false,
    has_legacy_cancel_token: false,
    has_transaction_id: true,
    has_callback_transaction_id: true,
    payment_method: 'Card',
  });
  expect(stored.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'succeeded',
  });
});

test('@diagnostic actual callback handler identifies its checkout redirect', async ({ request }) => {
  const response = await sendCallback(request, CANONICAL_CALLBACK, {
    MerchantReference: 'WAFTEST-NO-ORDER',
    ResultCode: '981',
    ResponseCode: '0',
    StatusFlag: 'Failure',
    Parameters: 'wc_order_id=0',
  });

  expect(response.status()).toBe(302);
  expect(response.headers()['x-epay-paycenter-handler']).toBe('1');
  expect(new URL(response.headers().location).pathname).toBe('/checkout/');
});

test('@diagnostic AJAX self-test requires the handler marker and exact checkout redirect', async ({ page, request }) => {
  await loginAsLocalAdmin(page);
  await page.goto('/wp-admin/admin.php?page=wc-settings&tab=checkout&section=epay_paycenter');
  const button = page.locator('#epay-waftest-run');
  const result = page.locator('#epay-waftest-result');

  for (const scenario of ['handler_redirect', 'html_200', 'missing_marker', 'wrong_location']) {
    await test.step(scenario, async () => {
      await setFixture(request, 'fake-waf-result', { scenario });
      const responsePromise = page.waitForResponse((response) =>
        response.url().includes('/wp-admin/admin-ajax.php') &&
        response.request().postData()?.includes('action=epay_paycenter_waf_test'),
      );
      await button.click();
      const response = await responsePromise;
      expect(response.ok(), await response.text()).toBeTruthy();
      const payload = await response.json();
      expect(payload.success).toBe(true);

      if (scenario === 'handler_redirect') {
        expect(payload.data).toMatchObject({ verdict: 'pass', status: 302 });
        await expect(result).toContainText('The test message arrived. This does not prove that messages from the bank also arrive.');
        await expect(result).toHaveClass(/--pass\b/);
      } else {
        expect(payload.data).toMatchObject({ verdict: 'unexpected_response' });
        expect(payload.data.status).toBe(scenario === 'html_200' ? 200 : 302);
        await expect(result).toContainText('The test could not confirm that the message arrived.');
        await expect(result).toHaveClass(/--error\b/);
        await expect(result).not.toHaveClass(/--pass\b/);
      }
      await expect(button).toBeEnabled();
    });
  }
});

for (const automaticRecovery of [false, true]) {
  test(`@callback @iris-pending signed IRIS09 gives accurate buyer guidance with recovery ${automaticRecovery ? 'enabled' : 'disabled'}`, async ({ page, request }) => {
    const order = await createOrder(request);
    const attempt = await issueAttempt(request, order);
    if (automaticRecovery) {
      await verifyAndEnableFollowUp(request, order);
    }

    const response = await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, {
      ResponseCode: '09',
      ResponseDescription: 'IRIS payment initiated but not completed',
      StatusFlag: 'Failure',
      PaymentMethod: 'IRIS',
      CardType: '15',
      ApprovalCode: '',
      PackageNo: '',
    }));

    expect(response.status()).toBe(302);
    expect(response.headers().location).toContain(`/order-received/${order.order_id}/`);
    const stored = await readOrder(request, order.order_id);
    expect(stored.status).toBe('on-hold');
    expect(stored.epay.has_open_ticket_secrets).toBe(true);
    expect(stored.epay.ticket_statuses).toEqual({ [attempt.MerchantReference]: 'pending' });

    await page.goto(response.headers().location);
    const expectedNotice = automaticRecovery
      ? 'Your payment is not yet confirmed. We will check its status automatically. Please do not pay again, or you may be charged twice. Contact us if you do not hear back.'
      : 'Your payment is not yet confirmed. Please contact us so we can check the payment with ePay. Do not pay again, or you may be charged twice.';
    await expect(page.getByText(expectedNotice, { exact: true })).toBeVisible();
    await expect(page.locator('#place_order')).toHaveCount(0);
    if (!automaticRecovery) {
      await expect(page.getByText('We will check its status automatically.', { exact: false })).toHaveCount(0);
    }
  });
}

test('@callback legacy Papaki URL forwards an authenticated IRIS success', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const payload = callbackPayload(order.order_id, attempt.MerchantReference, {
    PaymentMethod: 'IRIS',
    CardType: '15',
    PackageNo: '',
  });

  await sendCallback(request, LEGACY_CALLBACK, payload);

  const stored = await readOrder(request, order.order_id);
  expect(['processing', 'completed']).toContain(stored.status);
  expect(stored.epay.payment_method).toBe('IRIS');
  expect(stored.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'succeeded',
  });
});

test('@callback pre-upgrade open-ticket metadata remains verifiable', async ({ request }) => {
  for (const format of ['serialized', 'single']) {
    const order = await createOrder(request);
    const merchantReference = `${order.order_id}-${format === 'serialized' ? 'LEGACYMAP123' : 'LEGACYSINGLE'}`;
    const seeded = await setFixture(request, `legacy-open-ticket/${order.order_id}`, {
      format,
      reference: merchantReference,
      ticket: fakeTicket(merchantReference),
      cancel: `cancel-${format}`,
    });
    expect(seeded.order.epay.open_ticket_count).toBe(1);
    expect(seeded.order.epay.has_open_ticket_secrets).toBe(true);

    await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, merchantReference));

    const stored = await readOrder(request, order.order_id);
    expect(['processing', 'completed']).toContain(stored.status);
    expect(stored.epay.open_ticket_count).toBe(0);
    expect(stored.epay.has_open_ticket_secrets).toBe(false);
  }
});

test('@callback both mixed-case Papaki URL forms dispatch through the normalized hook', async ({ request }) => {
  const compatibility = await setFixture(request, 'legacy-callback-compatibility', {});
  expect(compatibility).toMatchObject({
    normalized_hook_registered: true,
    mixed_case_hook_registered: false,
    admin_notice: '',
  });

  for (const path of [LEGACY_CALLBACK, '/?wc-api=WC_Piraeusbank_Gateway']) {
    const response = await sendCallback(request, path, {});
    expect(response.status(), `${path} did not reach the callback handler`).toBe(302);
    expect(await response.text()).not.toBe('-1');
  }
});

test('@callback administrators are warned when Papaki owns its callback route', async ({ request }) => {
  await setFixture(request, 'legacy-plugin', { active: true });
  const compatibility = await setFixture(request, 'legacy-callback-compatibility', {});
  expect(compatibility.admin_notice).toContain(
    'The Papaki Piraeus Bank gateway is also active and receives payment results sent to the old address.',
  );
});

test('@callback legacy plaintext credentials migrate once without changing bank authentication', async ({ request }) => {
  const password = 'local-fake-password';
  const digest = crypto.createHash('md5').update(password).digest('hex');

  try {
    const seeded = await setFixture(request, 'credential-migration', { action: 'seed' });
    expect(seeded).toEqual({
      db_version: '2.0',
      stored_password: password,
      password_digest: digest,
    });

    const migrated = await setFixture(request, 'credential-migration', { action: 'upgrade' });
    expect(migrated).toEqual({
      db_version: '2.3',
      stored_password: `md5:${digest}`,
      password_digest: digest,
    });

    const repeated = await setFixture(request, 'credential-migration', { action: 'upgrade' });
    expect(repeated).toEqual(migrated);

    // Issuing a ticket exercises the gateway credential path. The local bank
    // fake rejects the request unless it receives the same MD5 digest.
    const order = await createOrder(request);
    const receipt = await setFixture(request, `render-epay-receipt/${order.order_id}`, {});
    expect(receipt.has_redirect_form).toBe(true);
    expect(receipt.merchant_reference).toMatch(new RegExp(`^${order.order_id}-[A-Z0-9]{12}$`));

    // Channel verification exercises the independently constructed FOLLOW_UP
    // credential path against the same strict local bank boundary.
    await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
    const verification = await setFixture(request, `follow-up/test-channel/${order.order_id}`, {});
    expect(verification).toMatchObject({ success: true, channel: 'eCommerce' });

    await setFixture(request, 'credential-migration', { action: 'seed-future-version' });
    const future = await setFixture(request, 'credential-migration', { action: 'upgrade' });
    expect(future.db_version).toBe('99.0');
  } finally {
    await setFixture(request, 'credential-migration', { action: 'restore' });
  }
});

test('@callback @signed-decisions unsigned ResultCode cannot turn a signed approval into a decline', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const payload = callbackPayload(order.order_id, attempt.MerchantReference, { ResponseCode: '00' });
  payload.ResultCode = '1';
  await sendCallback(request, CANONICAL_CALLBACK, payload);
  const paid = await readOrder(request, order.order_id);
  expect(paid.status).toBe('processing');
  expect(paid.epay.payment_complete_count).toBe(1);
  expect(paid.epay.follow_up[attempt.MerchantReference].state).toBe('paid');
});

for (const claimedMethod of ['Card', '']) {
  test(`@callback @signed-decisions unsigned ${claimedMethod || 'unknown'} method cannot close a signed pending transfer`, async ({ request }) => {
    const order = await createOrder(request);
    const attempt = await issueAttempt(request, order);
    await verifyAndEnableFollowUp(request, order);
    const payload = callbackPayload(order.order_id, attempt.MerchantReference, {
      StatusFlag: 'Failure', ResponseCode: '09', PaymentMethod: 'IRIS', CardType: '15',
    });
    payload.PaymentMethod = claimedMethod;
    payload.CardType = claimedMethod === 'Card' ? 'VISA' : '';
    payload.ResultCode = '1';
    const response = await sendCallback(request, CANONICAL_CALLBACK, payload);
    expect(response.headers().location).toContain(`/order-received/${order.order_id}/`);
    const pending = await readOrder(request, order.order_id);
    expect(pending.status).toBe('on-hold');
    expect(pending.epay.ticket_statuses[attempt.MerchantReference]).toBe('pending');
    expect(pending.epay.has_open_ticket_secrets).toBe(true);
    const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
    expect(recovered.order.status).toBe('processing');
    expect(recovered.order.epay.payment_complete_count).toBe(1);
  });
}

for (const route of [CANONICAL_CALLBACK, LEGACY_CALLBACK]) {
  for (const paid of [false, true]) {
    test(`@callback @callback-privacy unauthenticated ${route} callback cannot disclose an order key, paid ${paid}`, async ({ request, playwright }) => {
      const order = await createOrder(request);
      const attempt = await issueAttempt(request, order);
      if (paid) await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference));
      const before = await readOrder(request, order.order_id);
      const anonymous = await playwright.request.newContext({ baseURL: test.info().project.use.baseURL });
      try {
        const response = await sendCallback(anonymous, route, callbackPayload(order.order_id, attempt.MerchantReference, {
          StatusFlag: paid ? 'Success' : 'Failure', ResponseCode: paid ? '00' : '05', HashKey: '',
        }));
        expect(response.status()).toBe(302);
        const destination = new URL(response.headers().location);
        expect(destination.searchParams.has('key')).toBe(false);
        expect(destination.pathname).not.toMatch(/order-(received|pay)/);
        expect(await readOrder(request, order.order_id)).toEqual(before);
      } finally {
        await anonymous.dispose();
      }
    });
  }
}

test('@callback invalid success HashKey cannot mutate the order', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const payload = callbackPayload(order.order_id, attempt.MerchantReference, { HashKey: 'BAD_HASH' });

  await sendCallback(request, CANONICAL_CALLBACK, payload);

  const stored = await readOrder(request, order.order_id);
  expect(stored.status).toBe('pending');
  expect(stored.epay.has_transaction_id).toBe(false);
  expect(stored.epay.has_callback_transaction_id).toBe(false);
  expect(stored.epay.result_code).toBe('');
  expect(stored.epay.payment_method).toBe('');
  expect(stored.epay.has_open_ticket_secrets).toBe(true);
  expect(stored.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'pending',
  });
});

test('@callback unsigned decline cannot mutate the order', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const payload = callbackPayload(order.order_id, attempt.MerchantReference, {
    ResultCode: '100',
    ResultDescription: 'Declined',
    ResponseCode: '05',
    ResponseDescription: 'Do not honor',
    StatusFlag: 'Failure',
    HashKey: '',
  });

  await sendCallback(request, CANONICAL_CALLBACK, payload);

  const stored = await readOrder(request, order.order_id);
  expect(stored.status).toBe('pending');
  expect(stored.epay.result_code).toBe('');
  expect(stored.epay.payment_method).toBe('');
  expect(stored.epay.has_transaction_id).toBe(false);
  expect(stored.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'pending',
  });
});

for (const layout of ['classic', 'blocks']) {
  for (const lostSession of [false, true]) {
    test(`@callback @unsigned-failure ${layout} checkout explains an unconfirmed payment once, lost session ${lostSession}`, async ({ page, request, context }) => {
      const fixture = await setFixture(request, 'checkout-layout', { layout });
      try {
        await page.goto(fixture.add_to_cart_url);
        const order = await createOrder(request);
        const attempt = await issueAttempt(request, order);
        const before = await readOrder(request, order.order_id);
        const response = await sendCallback(page.request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, {
          ResultCode: '981', ResultDescription: 'Synthetic failure', ResponseCode: '', ResponseDescription: '', StatusFlag: '', HashKey: '',
        }));
        expect(response.status()).toBe(302);
        const destination = new URL(response.headers().location);
        expect([...destination.searchParams.entries()]).toEqual([['epay_unconfirmed', '1']]);
        if (lostSession) await context.clearCookies();
        await page.goto(destination.href);
        expect(page.url()).not.toContain('epay_unconfirmed');
        const notice = page.getByText(/We have not received confirmation of your payment, and your order is not complete\. If you see a charge, contact us before paying again\./);
        await expect(notice).toHaveCount(1);
        await expect(notice).toBeVisible();
        if (process.env.EPAY_TEST_CAPTURE_UI) await page.screenshot({ path: test.info().outputPath('unsigned-failure.png'), fullPage: true });
        await page.reload();
        await expect(notice).toHaveCount(0);
        expect(await readOrder(request, order.order_id)).toEqual(before);
      } finally {
        await setFixture(request, 'checkout-layout', { layout: 'restore' });
      }
    });
  }
}

for (const [language, prefix, cancelled] of [
  ['en_US', '/en', 'You cancelled the payment process.'],
  ['el', '', 'Ακυρώσατε'],
  [undefined, '', 'Ακυρώσατε'],
]) {
  test(`@callback @locale returns customers in the order language ${language || 'when none is stored'}`, async ({ request }) => {
    // Paycenter's return address has no language, so the site answers in Greek by default.
    const headers = { 'X-Epay-Test-Translation': 'translatepress', 'X-Epay-Test-Locale': 'el' };
    const start = async () => {
      const order = await createOrder(request, { language });
      return { order, attempt: await issueAttempt(request, order) };
    };
    const returned = async (order, attempt, overrides) => {
      const response = await request.post(CANONICAL_CALLBACK, {
        form: callbackPayload(order.order_id, attempt.MerchantReference, overrides), maxRedirects: 0, headers,
      });
      expect(response.status()).toBe(302);
      return new URL(response.headers().location);
    };
    const failure = { ResultCode: '981', ResponseCode: '', StatusFlag: '', HashKey: '' };

    const unsigned = await start();
    const unconfirmed = await returned(unsigned.order, unsigned.attempt, failure);
    expect(unconfirmed.pathname + unconfirmed.search).toBe(`${prefix}/checkout/?epay_unconfirmed=1`);

    const forged = await returned(unsigned.order, unsigned.attempt, { HashKey: 'F'.repeat(64) });
    expect(forged.pathname + forged.search).toBe(`${prefix}/checkout/`);

    const signed = await start();
    const declineUrl = await returned(signed.order, signed.attempt, { ResultCode: '0', ResponseCode: '05', StatusFlag: 'Failure' });
    expect(declineUrl.pathname).toBe(`${prefix}/checkout/order-pay/${signed.order.order_id}/`);
    const declineNotice = await queuedNotice(request, signed.order.order_id);
    if (prefix) expect(declineNotice).not.toMatch(/[Α-Ωα-ω]/);
    else expect(declineNotice).toMatch(/[Α-Ωα-ω]/);

    const paid = await start();
    const paidUrl = await returned(paid.order, paid.attempt, {});
    expect(paidUrl.pathname).toBe(`${prefix}/checkout/order-received/${paid.order.order_id}/`);
    expect((await readOrder(request, paid.order.order_id)).status).toBe('processing');

    const abandoned = await start();
    const cancel = new URLSearchParams(abandoned.attempt.ParamBackLink.replace(/^[^?]*\?/, ''));
    const response = await request.get(`/?${cancel}`, { maxRedirects: 0, headers });
    expect(response.status()).toBe(302);
    const cancelUrl = new URL(response.headers().location);
    expect(cancelUrl.pathname).toBe(`${prefix}/checkout/`);
    expect(cancelUrl.searchParams.get('epay_return')).toBe(String(abandoned.order.order_id));
    expect(await queuedNotice(request, abandoned.order.order_id)).toContain(cancelled);
    expect((await readOrder(request, abandoned.order.order_id)).status).toBe('cancelled');
  });
}

test('@callback @unsigned-failure @review the order panel keeps an unsigned reason apart from verified evidence', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const before = await readOrder(request, order.order_id);
  const failure = { ResultDescription: 'Synthetic <b>3D</b> failure 4111 1111 1111 1111', ResponseCode: '', ResponseDescription: '', StatusFlag: '', AuthStatus: '04' };
  await loginAsLocalAdmin(page);
  const panel = page.locator('#epay-order-payment');
  const field = label => panel.locator('dt').filter({ hasText: label }).locator('+ dd');

  // A wrong signature is tampering, not a missing HashKey; keep nothing from it.
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, { ...failure, ResultCode: '666', HashKey: 'F'.repeat(64) }));
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  await expect(field('Unconfirmed ePay message')).toHaveCount(0);

  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, { ...failure, ResultCode: '981', HashKey: '' }));
  // Only the first claim is kept, so repeats cannot keep rewriting the order.
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, { ...failure, ResultCode: '777', HashKey: '' }));
  expect(await readOrder(request, order.order_id)).toEqual(before);
  await page.reload();
  await expect(panel).toContainText('Payment not confirmed: failure reported');
  await expect(field('Confirmed ePay result')).toHaveText('Not recorded');
  await expect(field('Unconfirmed ePay message')).toHaveText('Synthetic 3D failure ***REDACTED*** · ResultCode 981 · AuthStatus 04');
  await expect(panel.getByRole('link', { name: 'View transaction' })).toHaveCount(0);

  if (process.env.EPAY_TEST_CAPTURE_UI) {
    for (const locale of ['el', 'en_US']) {
      await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Locale': locale });
      for (const [name, width] of [['desktop', 1280], ['mobile', 390]]) {
        await page.setViewportSize({ width, height: 900 });
        await page.reload();
        expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await panel.screenshot({ path: `.impeccable/review/order-panel-unsigned-${name}-${locale}.png` });
      }
    }
  }

  // A later signed approval decides the outcome; the earlier claim cannot.
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference));
  expect((await readOrder(request, order.order_id)).status).toBe('processing');
  await page.reload();
  await expect(panel).toContainText('Payment confirmed');
  await expect(panel).not.toContainText('Payment not confirmed');
  await expect(field('Confirmed ePay result')).toHaveText('Success / 0');
});

test('@callback @order-outcome @review signed results outrank a later unsigned message in the order panel', async ({ page, request }) => {
  await loginAsLocalAdmin(page);
  const outcome = page.locator('#epay-order-payment .epay-outcome');
  const unsigned = { StatusFlag: 'Failure', ResultCode: '981', ResponseCode: '', HashKey: '' };
  const open = order => page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);

  const pending = await createOrder(request);
  const transfer = await issueAttempt(request, pending);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(pending.order_id, transfer.MerchantReference, { StatusFlag: 'Failure', ResponseCode: '09', PaymentMethod: 'IRIS' }));
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(pending.order_id, transfer.MerchantReference, unsigned));
  expect((await readOrder(request, pending.order_id)).status).toBe('on-hold');
  await open(pending);
  await expect(outcome).not.toContainText('failure reported');
  await expect(outcome).not.toContainText('declined');

  const declined = await createOrder(request);
  const attempt = await issueAttempt(request, declined);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(declined.order_id, attempt.MerchantReference, { StatusFlag: 'Failure', ResponseCode: '05' }));
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(declined.order_id, attempt.MerchantReference, unsigned));
  await open(declined);
  await expect(outcome).toContainText('Payment declined');

  // An unsigned message without a failure must not be described as one.
  const unclear = await createOrder(request);
  const claim = await issueAttempt(request, unclear);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(unclear.order_id, claim.MerchantReference, { StatusFlag: 'Pending', ResultCode: '0', ResponseCode: '', HashKey: '' }));
  await open(unclear);
  await expect(outcome).toContainText('message could not be verified');
});

test('@callback invalid signed decline leaves order and ticket pending', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const payload = callbackPayload(order.order_id, attempt.MerchantReference, {
    ResultCode: '981',
    ResultDescription: 'Incorrect card details',
    ResponseCode: '05',
    ResponseDescription: 'Do not honor',
    StatusFlag: 'Failure',
    HashKey: 'F'.repeat(64),
  });

  await sendCallback(request, CANONICAL_CALLBACK, payload);

  const stored = await readOrder(request, order.order_id);
  expect(stored.status).toBe('pending');
  expect(stored.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'pending',
  });
});

test('@callback forwarded IP is trusted only from an explicitly configured proxy', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const forwardedIp = '203.0.113.42';

  const policy = await setFixture(request, 'callback-ip-policy', {
    allowed: [forwardedIp],
    trusted: [],
  });
  await request.post(CANONICAL_CALLBACK, {
    form: callbackPayload(order.order_id, attempt.MerchantReference),
    headers: { 'CF-Connecting-IP': forwardedIp },
    maxRedirects: 0,
  });
  expect((await readOrder(request, order.order_id)).status).toBe('pending');

  await setFixture(request, 'callback-ip-policy', {
    allowed: [forwardedIp],
    trusted: [policy.remote_addr],
  });
  await request.post(CANONICAL_CALLBACK, {
    form: callbackPayload(order.order_id, attempt.MerchantReference),
    headers: { 'CF-Connecting-IP': forwardedIp },
    maxRedirects: 0,
  });
  expect(['processing', 'completed']).toContain((await readOrder(request, order.order_id)).status);
});

test('@callback approved payment remains retryable when WooCommerce persistence fails', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'follow-up/fail-next-payment-complete', {});
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference));

  const pending = await readOrder(request, order.order_id);
  expect(pending.status).toBe('pending');
  expect(pending.epay.has_open_ticket_secrets).toBe(true);
  expect(pending.epay.ticket_statuses).toEqual({ [attempt.MerchantReference]: 'pending' });

  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(['processing', 'completed']).toContain(recovered.order.status);
  expect(recovered.order.epay.has_open_ticket_secrets).toBe(false);
  expect(recovered.order.epay.ticket_statuses).toEqual({ [attempt.MerchantReference]: 'succeeded' });
});

test('@callback @followup @settlement-retry persisted reference cannot prevent recovery of an unpaid order', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'follow-up/fail-next-payment-complete', { persist_reference: true });
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference));

  const pending = await readOrder(request, order.order_id);
  expect(pending.status).toBe('pending');
  expect(pending.epay).toMatchObject({
    settled_reference: attempt.MerchantReference,
    payment_complete_count: 0,
    has_open_ticket_secrets: true,
    ticket_statuses: { [attempt.MerchantReference]: 'pending' },
  });

  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(['processing', 'completed']).toContain(recovered.order.status);
  expect(recovered.order.epay).toMatchObject({
    has_transaction_id: true,
    has_open_ticket_secrets: false,
    payment_complete_count: 1,
    ticket_statuses: { [attempt.MerchantReference]: 'succeeded' },
    follow_up: { [attempt.MerchantReference]: { state: 'paid' } },
  });
  expect(recovered.result.unresolved).toBe(0);

  const repeated = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(repeated.order.status).toBe(recovered.order.status);
  expect(repeated.order.epay.payment_complete_count).toBe(1);
  expect(repeated.requests).toEqual(recovered.requests);
});

test('@callback callback replay and later failure cannot change a paid order', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const success = callbackPayload(order.order_id, attempt.MerchantReference);

  await sendCallback(request, CANONICAL_CALLBACK, success);
  const paid = await readOrder(request, order.order_id);
  await sendCallback(request, CANONICAL_CALLBACK, success);
  await sendCallback(request, CANONICAL_CALLBACK, { ...success, ResultCode: '1048', StatusFlag: 'Failure', HashKey: '' });

  const replayed = await readOrder(request, order.order_id);
  expect(replayed.status).toBe(paid.status);
  expect(replayed.epay.has_transaction_id).toBe(true);
  expect(replayed.epay.open_ticket_count).toBe(0);
  expect(replayed.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'succeeded',
  });
  expect(replayed.epay.has_recharge_attempt).toBe(false);
});

test('@callback canonical and legacy cancel require the issued one-time token', async ({ request }) => {
  const rejectedOrder = await createOrder(request);
  const rejectedAttempt = await issueAttempt(request, rejectedOrder);
  await sendCallback(request, LEGACY_CALLBACK, {
    peiraeus: 'cancel',
    order_id: String(rejectedOrder.order_id),
    token: 'wrong-token',
  });
  expect((await readOrder(request, rejectedOrder.order_id)).status).toBe('pending');

  const acceptedOrder = await createOrder(request);
  const acceptedAttempt = await issueAttempt(request, acceptedOrder);
  const backlink = new URLSearchParams(acceptedAttempt.ParamBackLink);
  await sendCallback(request, LEGACY_CALLBACK, {
    peiraeus: 'cancel',
    order_id: backlink.get('order_id'),
    token: backlink.get('token'),
  });
  const cancelled = await readOrder(request, acceptedOrder.order_id);
  expect(cancelled.status).toBe('cancelled');
  expect(cancelled.epay.ticket_statuses).toEqual({
    [acceptedAttempt.MerchantReference]: 'cancelled',
  });
  expect(rejectedAttempt.ParamBackLink).toContain('epp_action=cancel');
});

for (const layout of ['classic', 'blocks']) {
  for (const lostSession of [false, true]) {
    test(`@callback @cancel-return ${layout} cancellation returns once to a usable cart, lost session ${lostSession}`, async ({ page, request, context }) => {
      const fixture = await setFixture(request, 'checkout-layout', { layout });
      try {
        await page.goto(fixture.add_to_cart_url);
        const order = await createOrder(request);
        const attempt = await issueAttempt(request, order);
        const backlink = new URLSearchParams(attempt.ParamBackLink);
        const response = await sendCallback(page.request, LEGACY_CALLBACK, {
          peiraeus: 'cancel', order_id: String(order.order_id), token: backlink.get('token'),
        });
        expect(response.status()).toBe(302);
        const forgedReturn = new URL(response.headers().location);
        forgedReturn.searchParams.set('key', 'not-the-order-key');
        const forged = await request.get(forgedReturn.href);
        expect(await forged.text()).not.toContain('You cancelled the payment process.');
        if (lostSession) await context.clearCookies();
        await page.goto(response.headers().location);
        expect(page.url()).not.toContain('order-pay');
        await expect(page.getByText(/You cancelled the payment process\./)).toHaveCount(1);
        await expect(page.getByText(/it cannot be paid for/i)).toHaveCount(0);
        await expect(page.getByText(/If your bank shows a charge, contact us before paying again\./)).toBeVisible();
        if (!lostSession) {
          await expect(page.locator(layout === 'classic' ? 'form.checkout' : '.wp-block-woocommerce-checkout')).toBeVisible();
        }
        if (process.env.EPAY_TEST_CAPTURE_UI) await page.screenshot({ path: test.info().outputPath('cancel-return.png'), fullPage: true });
        await page.reload();
        await expect(page.getByText(/You cancelled the payment process\./)).toHaveCount(0);
        expect((await readOrder(request, order.order_id)).status).toBe('cancelled');
      } finally {
        await setFixture(request, 'checkout-layout', { layout: 'restore' });
      }
    });
  }
}

test('@locale Greek cancellation guidance is delivered once', async ({ page, request }) => {
  const fixture = await setFixture(request, 'checkout-layout', { layout: 'classic' });
  try {
    await page.goto(fixture.add_to_cart_url);
    const order = await createOrder(request);
    const attempt = await issueAttempt(request, order);
    const response = await page.request.post(LEGACY_CALLBACK, {
      form: { peiraeus: 'cancel', order_id: String(order.order_id), token: new URLSearchParams(attempt.ParamBackLink).get('token') },
      headers: { 'X-Epay-Test-Locale': 'el' }, maxRedirects: 0,
    });
    await page.goto(response.headers().location);
    await expect(page.getByText('Ακυρώσατε τη διαδικασία πληρωμής. Αν βλέπετε χρέωση στην τράπεζά σας, επικοινωνήστε μαζί μας πριν πληρώσετε ξανά.', { exact: true })).toHaveCount(1);
    await page.context().setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Locale': 'el' });
    await page.goto('/checkout/?epay_unconfirmed=1');
    await expect(page.getByText('Δεν έχουμε λάβει επιβεβαίωση της πληρωμής σας και η παραγγελία δεν έχει ολοκληρωθεί. Αν βλέπετε χρέωση, επικοινωνήστε μαζί μας πριν πληρώσετε ξανά.', { exact: true })).toHaveCount(1);
  } finally {
    await setFixture(request, 'checkout-layout', { layout: 'restore' });
  }
});

test('@callback cancelling an earlier attempt expires its remaining siblings', async ({ request }) => {
  const order = await createOrder(request);
  const earlier = await issueAttempt(request, order);
  const later = await issueAttempt(request, order);
  const backlink = new URLSearchParams(earlier.ParamBackLink);

  await sendCallback(request, CANONICAL_CALLBACK, {
    epp_action: 'cancel',
    order_id: backlink.get('order_id'),
    token: backlink.get('token'),
  });

  const cancelled = await readOrder(request, order.order_id);
  expect(cancelled.status).toBe('cancelled');
  expect(cancelled.epay.ticket_statuses).toEqual({
    [earlier.MerchantReference]: 'cancelled',
    [later.MerchantReference]: 'expired',
  });
});

test('@callback legacy endpoint yields while the Papaki plugin is active', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const payload = callbackPayload(order.order_id, attempt.MerchantReference);
  await setFixture(request, 'legacy-plugin', { active: true });

  await sendCallback(request, `${LEGACY_CALLBACK}?epay-test-owner-check=1`, payload);

  expect((await readOrder(request, order.order_id)).status).toBe('pending');
});

test('@attempt concurrent receipt renders preserve both attempts and accept the earlier callback', async ({ request }) => {
  const order = await createOrder(request);
  await setFixture(request, 'fake-epay-barrier', { target: 2 });

  const [earlier, later] = await Promise.all([
    issueAttempt(request, order, { 'X-Epay-Test-Barrier-Role': 'earlier' }),
    issueAttempt(request, order, { 'X-Epay-Test-Barrier-Role': 'retained' }),
  ]);
  await setFixture(request, 'fake-epay-barrier', { target: 0 });

  expect(earlier.MerchantReference).not.toBe(later.MerchantReference);
  const issued = await readOrder(request, order.order_id);
  expect(issued.epay.ticket_rows).toBe(2);
  expect(issued.epay.open_ticket_count).toBe(2);

  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, earlier.MerchantReference));
  const stored = await readOrder(request, order.order_id);
  expect(['processing', 'completed']).toContain(stored.status);
  expect(stored.epay.open_ticket_count).toBe(0);
  expect(stored.epay.has_open_ticket_secrets).toBe(false);
  expect(stored.epay.ticket_statuses).toEqual({
    [earlier.MerchantReference]: 'succeeded',
    [later.MerchantReference]: 'superseded',
  });
});

test('@attempt an earlier signed decline remains auditable before a later attempt succeeds', async ({ request }) => {
  const order = await createOrder(request);
  const earlier = await issueAttempt(request, order);
  const later = await issueAttempt(request, order);
  const decline = callbackPayload(order.order_id, earlier.MerchantReference, {
    ResultCode: '981',
    ResultDescription: 'Incorrect card details',
    ResponseCode: '05',
    ResponseDescription: 'Do not honor',
    StatusFlag: 'Failure',
  });

  await sendCallback(request, CANONICAL_CALLBACK, decline);
  const declined = await readOrder(request, order.order_id);
  expect(declined.status).toBe('failed');
  expect(declined.epay.ticket_statuses).toEqual({
    [earlier.MerchantReference]: 'failed',
    [later.MerchantReference]: 'pending',
  });

  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, later.MerchantReference));
  const paid = await readOrder(request, order.order_id);
  expect(['processing', 'completed']).toContain(paid.status);
  expect(paid.epay.ticket_statuses).toEqual({
    [earlier.MerchantReference]: 'failed',
    [later.MerchantReference]: 'succeeded',
  });
});

test('@attempt open secrets stay bounded while every issued ticket remains auditable', async ({ request }) => {
  const order = await createOrder(request);
  for (let index = 0; index < 6; index += 1) {
    await issueAttempt(request, order);
  }

  const stored = await readOrder(request, order.order_id);
  expect(stored.epay.ticket_rows).toBe(6);
  expect(stored.epay.open_ticket_count).toBe(5);
  expect(Object.values(stored.epay.ticket_statuses)).toEqual(Array(6).fill('pending'));
});

test('@attempt @durable-ticket database failure prevents an untracked payment handoff without losing earlier attempts', async ({ request }) => {
  const order = await createOrder(request);
  const earlier = await issueAttempt(request, order);
  const receipt = await request.get(order.receipt_url, { headers: { 'X-Epay-Test-Recovery-Scenario': 'ticket-insert-error' } });
  expect(receipt.ok()).toBe(true);
  const html = await receipt.text();
  expect(html.includes('id="epay-paycenter-form"')).toBe(false);
  expect(html).toContain('Payment could not be started. Please refresh this page to try again.');
  const unchanged = await readOrder(request, order.order_id);
  expect(unchanged.status).toBe('pending');
  expect(unchanged.epay.ticket_rows).toBe(1);
  expect(unchanged.epay.open_ticket_count).toBe(1);
  const latest = await issueAttempt(request, order);
  expect(latest.MerchantReference).not.toBe(earlier.MerchantReference);
  const retried = await readOrder(request, order.order_id);
  expect(retried.epay.ticket_rows).toBe(2);
  expect(retried.epay.open_ticket_count).toBe(2);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, earlier.MerchantReference));
  expect((await readOrder(request, order.order_id)).status).toBe('processing');
});

test('@attempt ticket issuance failure creates no misleading audit row', async ({ request }) => {
	for (const resultCode of ['999', 'MALFORMED', 'OVERSIZED', 'THROW']) {
	  await setFixture(request, 'fake-epay-result', { result_code: resultCode });
	  try {
	    const order = await createOrder(request);
	    const receipt = await request.get(order.receipt_url);
	    expect(receipt.ok(), await receipt.text()).toBeTruthy();

    const stored = await readOrder(request, order.order_id);
    expect(stored.status).toBe('failed');
    expect(stored.epay.ticket_rows).toBe(0);
    expect(stored.epay.ticket_statuses).toEqual({});
    expect(stored.epay.has_open_ticket_secrets).toBe(false);
	  } finally {
	    await setFixture(request, 'fake-epay-result', { result_code: '0' });
	  }
	}
});

test('@attempt credential outage warning is raised by code 100 and cleared by a valid ticket', async ({ request }) => {
  try {
    await setFixture(request, 'fake-epay-result', { result_code: '100' });
    const rejectedOrder = await createOrder(request);
    const rejected = await setFixture(request, `render-epay-receipt/${rejectedOrder.order_id}`, {});
    expect(rejected.has_redirect_form).toBe(false);

    const raised = await setFixture(request, 'credential-notice', {});
    expect(raised.active).toBe(true);
    expect(raised.notice).toContain('ePay Paycenter: payments are failing');
    expect(raised.notice).toContain('code 100');

    await setFixture(request, 'fake-epay-result', { result_code: '0' });
    const recoveredOrder = await createOrder(request);
    await issueAttempt(request, recoveredOrder);
    expect(await setFixture(request, 'credential-notice', {})).toEqual({ active: false, notice: '' });
  } finally {
    await setFixture(request, 'fake-epay-result', { result_code: '0' });
    await setFixture(request, 'credential-notice', { action: 'clear' });
  }
});

test('@attempt an aged unpaid order is cancelled by WooCommerce', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const earlyResponse = await request.post(`/wp-json/epay-test/v1/cancel-unpaid/${order.order_id}`, {
    data: { age_minutes: 90 },
  });
  expect(earlyResponse.ok(), await earlyResponse.text()).toBeTruthy();
  const early = await earlyResponse.json();
  expect(early.order.status).toBe('pending');

  const response = await request.post(`/wp-json/epay-test/v1/cancel-unpaid/${order.order_id}`, {
    data: { age_minutes: 245 },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const body = await response.json();
  expect(body.order.status).toBe('cancelled');
  expect(body.order.payment_method).toBe('epay_paycenter');
  expect(body.order.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'expired',
  });
});

for (const recoveryEnabled of [false, true]) {
  test(`@callback @native-cancel-race the unpaid-order timer preserves an overlapping approval, recovery ${recoveryEnabled}`, async ({ request }) => {
    const order = await createOrder(request);
    const attempt = await issueAttempt(request, order);
    if (recoveryEnabled) await verifyAndEnableFollowUp(request, order);
    const result = await setFixture(request, `cancel-unpaid/${order.order_id}`, {
      age_minutes: recoveryEnabled ? 245 : 90,
      callback: callbackPayload(order.order_id, attempt.MerchantReference),
    });
    expect(result.callback_delivered).toBe(true);
    const paid = await readOrder(request, order.order_id);
    expect(paid.status).toBe('processing');
    expect(paid.epay.payment_complete_count).toBe(1);
    expect(paid.epay.ticket_statuses[attempt.MerchantReference]).toBe('succeeded');
  });
}

for (const useStockRelease of [false, true]) {
  test(`@attempt @cancellation-email an automatic cancellation emails only a recent customer who has not paid, stock release ${useStockRelease}`, async ({ request }) => {
    const verificationOrder = await createOrder(request);
    await issueAttempt(request, verificationOrder);
    await verifyAndEnableFollowUp(request, verificationOrder);
    await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
    const cancel = async (options, paidRetry = false) => {
      const email = `buyer-${crypto.randomUUID()}@example.test`;
      const order = await createOrder(request, { billing_email: email });
      await issueAttempt(request, order);
      if (paidRetry) {
        const retry = await createOrder(request, { billing_email: email });
        const attempt = await issueAttempt(request, retry);
        await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(retry.order_id, attempt.MerchantReference));
      }
      const result = await setFixture(request, `cancel-unpaid/${order.order_id}`, { age_minutes: 245, email_enabled: true, use_stock_release: useStockRelease, ...options });
      expect(result.order.status).toBe('cancelled');
      return { email, sent: result.emails.filter(message => [message.to].flat().join() === email) };
    };

    const recent = await cancel({});
    expect(recent.sent).toHaveLength(1);
    expect(recent.sent[0].subject).toContain('cancelled');
    expect((await cancel({ email_enabled: false })).sent).toHaveLength(0);
    expect((await cancel({ age_minutes: 8 * 24 * 60 })).sent).toHaveLength(0);
    expect((await cancel({}, true)).sent).toHaveLength(0);
  });
}

test('@attempt recovery remains opt-in and does not extend stock hold while disabled', async ({ request }) => {
  const order = await createOrder(request);
  await issueAttempt(request, order);
  const response = await request.post(`/wp-json/epay-test/v1/cancel-unpaid/${order.order_id}`, {
    data: { age_minutes: 90 },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  expect((await response.json()).order.status).toBe('cancelled');
});

test('@followup channel detector tries eCommerce then 3DSecure without changing the order', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: '3DSecure' });

  const verification = await setFixture(request, `follow-up/test-channel/${order.order_id}`, {});
  expect(verification).toMatchObject({
    success: true,
    channel: '3DSecure',
    tested_channels: ['eCommerce', '3DSecure'],
  });

  const untouched = await readOrder(request, order.order_id);
  expect(untouched.status).toBe('pending');
  expect(untouched.epay.has_open_ticket_secrets).toBe(true);
  expect(untouched.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'pending',
  });

  const health = await request.get('/wp-json/epay-test/v1/health');
  const state = await health.json();
  expect(state.follow_up_enabled).toBe(false);
  expect(state.follow_up_channel).toBe('3DSecure');
});

test('@followup successful channel verification updates the settings card status immediately', async ({ page, request }) => {
  const order = await createOrder(request);
  await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  await loginAsLocalAdmin(page);
  await page.goto('/wp-admin/admin.php?page=wc-settings&tab=checkout&section=epay_paycenter');

  const card = page.locator('section[aria-labelledby="epay-follow-up-title"]');
  const status = card.locator('.epay-card__subtitle');
  await expect(status).not.toContainText('eCommerce');
  await card.locator('#epay-follow-up-order').fill(String(order.order_id));
  await card.locator('#epay-follow-up-test').click();

  await expect(card.locator('#epay-follow-up-result')).toContainText('eCommerce');
  await expect(status).toContainText('eCommerce');
});

test('@followup enabling backfills old ticket rows and the scheduled worker recovers them', async ({ request }) => {
  const oldOrder = await createOrder(request);
  const oldAttempt = await issueAttempt(request, oldOrder);
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);

  await verifyAndEnableFollowUp(request, verificationOrder);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  await setFixture(request, `follow-up/prioritise/${oldOrder.order_id}`, {});
  const worker = await setFixture(request, 'follow-up/worker', {});
  expect(worker.result.paid).toBeGreaterThanOrEqual(1);

  const recovered = await readOrder(request, oldOrder.order_id);
  expect(['processing', 'completed']).toContain(recovered.status);
  expect(recovered.epay.ticket_statuses).toEqual({
    [oldAttempt.MerchantReference]: 'succeeded',
  });
});

test('@followup a late authorised IRIS transaction settles once and clears secrets', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });

  const first = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(first.result).toMatchObject({ paid: 1, query_errors: 0 });
  expect(['processing', 'completed']).toContain(first.order.status);
  expect(first.order.epay).toMatchObject({
    has_open_ticket_secrets: false,
    has_transaction_id: true,
    has_callback_transaction_id: true,
    payment_method: 'IRIS',
  });
  expect(first.order.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'succeeded',
  });
  expect(first.order.epay.follow_up[attempt.MerchantReference]).toMatchObject({
    state: 'paid',
    attempts: 1,
    result_code: '0',
    response_code: '00',
    status_flag: 'Success',
    payment_method: 'IRIS',
  });

  const replay = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(replay.result.paid).toBe(0);
  expect(replay.requests).toEqual(first.requests);
});

test('@followup rejects a mismatched bank identity without changing payment state', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'identity_mismatch', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result).toMatchObject({ paid: 0, query_errors: 1 });
  expect(checked.order.status).toBe('pending');
  expect(checked.order.epay.has_open_ticket_secrets).toBe(true);
  expect(checked.order.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'pending',
  });
  expect(checked.order.epay.follow_up[attempt.MerchantReference].state).toBe('query_error');
});

test('@followup can recover an order after the four-hour stock hold released it', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const cancelled = await request.post(`/wp-json/epay-test/v1/cancel-unpaid/${order.order_id}`, {
    data: { age_minutes: 245 },
  });
  expect(cancelled.ok(), await cancelled.text()).toBeTruthy();
  expect((await cancelled.json()).order.status).toBe('cancelled');

  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(['processing', 'completed']).toContain(recovered.order.status);
  expect(recovered.order.epay.follow_up_late_payment).toBe(true);
  expect(recovered.order.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'succeeded',
  });
});

test('@followup checks sibling attempts and flags more than one bank success', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const firstAttempt = await issueAttempt(request, order);
  const secondAttempt = await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result.paid).toBe(2);
  expect(checked.requests).toHaveLength(2);
  expect(checked.order.epay.follow_up_multiple_payments).toBe(true);
  expect(checked.order.epay.ticket_statuses).toEqual({
    [firstAttempt.MerchantReference]: 'succeeded',
    [secondAttempt.MerchantReference]: 'succeeded',
  });
});

test('@followup keeps checking siblings after a normal callback exposes a second success', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const firstAttempt = await issueAttempt(request, order);
  const secondAttempt = await issueAttempt(request, order);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, firstAttempt.MerchantReference));
  expect(['processing', 'completed']).toContain((await readOrder(request, order.order_id)).status);

  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result.paid).toBe(1);
  expect(checked.requests).toMatchObject([
    { reference: secondAttempt.MerchantReference },
  ]);
  expect(checked.order.epay.follow_up_multiple_payments).toBe(true);
  expect(checked.order.epay.merchant_reference).toBe(firstAttempt.MerchantReference);
  expect(checked.order.epay.ticket_statuses).toEqual({
    [firstAttempt.MerchantReference]: 'succeeded',
    [secondAttempt.MerchantReference]: 'succeeded',
  });
});

test('@followup @sibling-retry persisted sibling approval preserves the canonical payment', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const firstAttempt = await issueAttempt(request, order);
  const secondAttempt = await issueAttempt(request, order);
  const firstPayment = callbackPayload(order.order_id, firstAttempt.MerchantReference);
  await sendCallback(request, CANONICAL_CALLBACK, firstPayment);
  const canonical = await readOrder(request, order.order_id);
  expect(canonical.epay).toMatchObject({
    merchant_reference: firstAttempt.MerchantReference,
    settled_reference: firstAttempt.MerchantReference,
    transaction_id: firstPayment.TransactionId,
    callback_transaction_id: firstPayment.TransactionId,
    payment_complete_count: 1,
  });

  const interrupted = await setFixture(request, `follow-up/persist-paid-sibling/${order.order_id}`, {
    reference: secondAttempt.MerchantReference,
  });
  expect(interrupted.epay.follow_up[secondAttempt.MerchantReference].state).toBe('paid_unsettled');
  await setFixture(request, 'fake-follow-up', { scenario: 'transport_error', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result).toMatchObject({ paid: 1, double_payments: 1, settlement_errors: 0 });
  expect(checked.requests).toEqual([]);
  expect(checked.order.status).toBe(canonical.status);
  expect(checked.order.epay).toMatchObject({
    merchant_reference: firstAttempt.MerchantReference,
    settled_reference: firstAttempt.MerchantReference,
    transaction_id: firstPayment.TransactionId,
    callback_transaction_id: firstPayment.TransactionId,
    payment_complete_count: 1,
    follow_up_multiple_payments: true,
    ticket_statuses: {
      [firstAttempt.MerchantReference]: 'succeeded',
      [secondAttempt.MerchantReference]: 'succeeded',
    },
    follow_up: { [secondAttempt.MerchantReference]: { state: 'paid' } },
  });

  const repeated = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(repeated.requests).toEqual([]);
  expect(repeated.result.paid).toBe(0);
  expect(repeated.order.epay).toEqual(checked.order.epay);
});

test('@followup treats result 1010 as inconclusive and can recover on a later check', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
  const waiting = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(waiting.result).toMatchObject({ paid: 0, pending: 1, query_errors: 0 });
  expect(waiting.order.status).toBe('pending');
  expect(waiting.order.epay.follow_up[attempt.MerchantReference]).toMatchObject({
    state: 'pending',
    result_code: '1010',
  });

  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(['processing', 'completed']).toContain(recovered.order.status);
  expect(recovered.order.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'succeeded',
  });
});

for (const scenario of ['failure_empty', 'failure_missing', 'failure_whitespace', 'failure_empty_card']) {
  test(`@followup @incomplete-failure ${scenario} keeps the second attempt retryable until bank approval`, async ({ request }) => {
    const order = await createOrder(request);
    const first = await issueAttempt(request, order);
    await verifyAndEnableFollowUp(request, order);
    await setFixture(request, 'fake-follow-up', { scenario: 'declined' });
    expect((await setFixture(request, `follow-up/run/${order.order_id}`, {})).order.status).toBe('failed');

    expect((await setFixture(request, `resume-payment/${order.order_id}`, {})).result).toBe('success');
    const second = await issueAttempt(request, order);
    await setFixture(request, 'fake-follow-up', { scenario });
    const waiting = await setFixture(request, `follow-up/run/${order.order_id}`, {});
    expect(waiting.order.status).toBe('pending');
    expect(waiting.result).toMatchObject({ paid: 0, declined: 0, query_errors: 1 });
    expect(waiting.order.epay.follow_up[second.MerchantReference]).toMatchObject({
      state: 'query_error', status_flag: 'Failure', response_code: '', attempts: 1, resolved_at: null,
    });
    expect(waiting.order.epay.follow_up[second.MerchantReference].next_check_at).not.toBeNull();
    expect(waiting.order.epay.follow_up[first.MerchantReference].state).toBe('declined');

    await setFixture(request, 'fake-follow-up', { scenario: 'paid' });
    const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
    expect(recovered.order.order_id).toBe(order.order_id);
    expect(recovered.order.epay.ticket_rows).toBe(2);
    expect(['processing', 'completed']).toContain(recovered.order.status);
    expect(recovered.order.epay.follow_up[second.MerchantReference].state).toBe('paid');
    expect(recovered.order.epay.payment_complete_count).toBe(1);
    expect((await setFixture(request, `follow-up/run/${order.order_id}`, {})).order.epay.payment_complete_count).toBe(1);
  });
}

test('@followup @incomplete-failure retains independent checking through transport and local settlement failures', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  for (const scenario of ['failure_empty', 'transport_error']) {
    await setFixture(request, 'fake-follow-up', { scenario });
    const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
    expect(checked.order.status).toBe('pending');
    expect(checked.order.epay.follow_up[attempt.MerchantReference]).toMatchObject({
      state: 'query_error', source: 'follow_up_recheck', resolved_at: null,
    });
  }
  await setFixture(request, 'fake-follow-up', { scenario: 'paid' });
  await setFixture(request, 'follow-up/fail-next-payment-complete', {});
  const interrupted = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(interrupted.order.epay.follow_up[attempt.MerchantReference]).toMatchObject({
    state: 'paid_unsettled', source: 'follow_up_recheck',
  });
  await setFixture(request, 'fake-follow-up', { scenario: 'transport_error' });
  const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(recovered.requests).toEqual([]);
  expect(recovered.order.epay.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'paid', source: 'follow_up' });
  expect(recovered.order.epay.payment_complete_count).toBe(1);
});

for (const status of ['processing', 'completed']) {
  for (const sameReference of [false, true]) {
    test(`@followup @incomplete-failure rechecks a ${status} order with ${sameReference ? 'the same' : 'another'} legacy paid reference`, async ({ request }) => {
      const order = await createOrder(request);
      const first = await issueAttempt(request, order);
      const second = await issueAttempt(request, order);
      await issueAttempt(request, order); // Ordinary backfill still uses local provenance.
      await verifyAndEnableFollowUp(request, order);
      if (status === 'completed') {
        await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, first.MerchantReference));
      }
      const paid = (await setFixture(request, `mark-local-paid/${order.order_id}`, {
        status, legacy_callback: status === 'completed',
      })).order;
      const target = sameReference ? first : second;
      await setFixture(request, `follow-up/seed-closed-failure/${order.order_id}`, { reference: target.MerchantReference });
      await setFixture(request, 'follow-up/recovery-upgrade', { version: '2.2' });
      await setFixture(request, 'fake-follow-up', { scenario: 'transport_error' });
      const waiting = await setFixture(request, `follow-up/run/${order.order_id}`, {});
      expect(waiting.requests).toMatchObject([{ reference: target.MerchantReference }]);
      expect(waiting.requests).toHaveLength(1);
      expect(waiting.order.epay.follow_up[target.MerchantReference]).toMatchObject({ state: 'query_error', source: 'follow_up_recheck' });

      await setFixture(request, 'fake-follow-up', { scenario: 'paid' });
      const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
      expect(checked.requests).toHaveLength(1);
      expect(checked.order.status).toBe(status);
      expect(checked.order.effects).toEqual(paid.effects);
      expect(checked.order.epay).toMatchObject({
        merchant_reference: paid.epay.merchant_reference,
        settled_reference: paid.epay.settled_reference,
        transaction_id: paid.epay.transaction_id,
        callback_transaction_id: paid.epay.callback_transaction_id,
        response_code: paid.epay.response_code,
        payment_complete_count: paid.epay.payment_complete_count,
        follow_up_multiple_payments: !sameReference,
      });
      expect(checked.order.epay.follow_up[target.MerchantReference]).toMatchObject({ state: 'paid', source: 'follow_up' });
      const repeated = await setFixture(request, `follow-up/run/${order.order_id}`, {});
      expect(repeated.result.paid).toBe(0);
      expect(repeated.order.epay).toEqual(checked.order.epay);
    });
  }
}

test('@followup @incomplete-failure upgrade requeues only incomplete follow-up declines and preserves their history', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  const before = await setFixture(request, `follow-up/seed-closed-failure/${order.order_id}`, {
    order_status: 'failed', age_seconds: 7 * 86400,
  });
  const controls = [];
  for (const params of [{ code: '05' }, { code: '', source: 'callback' }]) {
    const control = await createOrder(request);
    await issueAttempt(request, control);
    controls.push(await setFixture(request, `follow-up/seed-closed-failure/${control.order_id}`, params));
  }
  const upgraded = await setFixture(request, 'follow-up/recovery-upgrade', { version: '2.2' });
  expect(upgraded.db_version).toBe('2.3');
  const queued = await readOrder(request, order.order_id);
  const row = queued.epay.follow_up[attempt.MerchantReference];
  expect(queued.status).toBe('failed');
  expect(queued.epay.ticket_statuses).toEqual(before.epay.ticket_statuses);
  expect(row).toMatchObject({
    state: 'pending', source: 'follow_up_recheck', resolved_at: null, attempts: 1,
    status_flag: 'Failure', response_code: '',
    created_at: before.epay.follow_up[attempt.MerchantReference].created_at,
    last_checked_at: before.epay.follow_up[attempt.MerchantReference].last_checked_at,
  });
  expect(row.next_check_at).not.toBeNull();
  await setFixture(request, 'follow-up/recovery-upgrade', { version: '2.2' });
  expect((await readOrder(request, order.order_id)).epay).toEqual(queued.epay);
  for (const control of controls) expect(await readOrder(request, control.order_id)).toEqual(control);

  await setFixture(request, 'fake-follow-up', { scenario: 'paid' });
  const recovered = await runWindowWorker(request, order);
  expect(recovered.epay.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'paid', source: 'follow_up', attempts: 2 });
  expect(recovered.epay.follow_up_late_payment).toBe(true);
});

test('@followup @incomplete-failure migration failure is retried and skipped-version upgrades accept whitespace failures', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, `follow-up/seed-closed-failure/${order.order_id}`, { code: ' \t\n ', order_status: 'cancelled' });
  const response = await request.post('/wp-json/epay-test/v1/follow-up/recovery-upgrade', {
    data: { version: '2.0' }, headers: { 'X-Epay-Test-Recovery-Scenario': 'recheck-migration-error' },
  });
  expect(response.ok()).toBe(true);
  expect((await response.json()).db_version).toBe('2.0');
  expect((await setFixture(request, 'follow-up/recovery-upgrade', {})).db_version).toBe('2.3');
  const queued = await readOrder(request, order.order_id);
  expect(queued.status).toBe('cancelled');
  expect(queued.epay.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'pending', source: 'follow_up_recheck', response_code: ' \t\n ' });
  // An upgrade never enables recovery or bypasses channel verification.
  await setFixture(request, 'follow-up/reset', {});
  await setFixture(request, 'follow-up/isolate-queue', { order_ids: [order.order_id] });
  const before = await readOrder(request, order.order_id);
  await setFixture(request, 'follow-up/worker', {});
  expect(await readOrder(request, order.order_id)).toEqual(before);
});

test('@followup @incomplete-failure manually processing an order does not repeat payment effects on verified recovery', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, `follow-up/seed-closed-failure/${order.order_id}`, { order_status: 'failed' });
  await setFixture(request, `mark-processing/${order.order_id}`, {});
  const before = await readOrder(request, order.order_id);
  expect(before.epay.has_transaction_id).toBe(false);
  await setFixture(request, 'follow-up/recovery-upgrade', { version: '2.2' });
  await setFixture(request, 'fake-follow-up', { scenario: 'paid' });
  const checked = await runWindowWorker(request, order);
  expect(checked.status).toBe('processing');
  expect(checked.effects).toEqual(before.effects);
  expect(checked.epay.payment_complete_count).toBe(0);
  expect(checked.epay.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'paid', source: 'follow_up' });
  expect(checked.epay.settled_reference).toBe(attempt.MerchantReference);
  expect(checked.epay.has_transaction_id).toBe(true);
});

test('@followup @incomplete-failure @payment-race a callback resolving a queued recheck wins over the in-flight lookup', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, `follow-up/seed-closed-failure/${order.order_id}`, {});
  await setFixture(request, 'follow-up/recovery-upgrade', { version: '2.2' });
  const payment = callbackPayload(order.order_id, attempt.MerchantReference);
  const checked = await setFixture(request, `follow-up/overlap/${order.order_id}`, {
    reference: attempt.MerchantReference, callback: payment,
  });
  expect(checked.callback_delivered).toBe(true);
  const paid = await readOrder(request, order.order_id);
  expect(paid.epay.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'paid', source: 'callback' });
  expect(paid.epay.transaction_id).toBe(payment.TransactionId);
  expect(paid.epay.payment_complete_count).toBe(1);
});

test('@followup @incomplete-failure @review incomplete results exhaust bounded checks visibly and preserve staff acknowledgements', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'failure_empty' });
  await setFixture(request, `follow-up/run/${order.order_id}`, {});
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  await expect(panel).toContainText('The check did not work');
  await expect(panel).not.toContainText('Payment declined');
  await setFixture(request, `follow-up/age-attempt/${order.order_id}`, { age_seconds: 49 * 3600 });
  const retry = await runWindowWorker(request, order);
  expect(retry.epay.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'query_error', attempts: 2, resolved_at: null });
  const exhausted = await runWindowWorker(request, order);
  expect(exhausted.epay.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'unresolved', attempts: 3, source: 'timeout', next_check_at: null });
  expect(exhausted.status).not.toBe('failed');
  await page.goto(REVIEW_PAGE);
  const row = page.locator('.epay-review-row').filter({ hasText: attempt.MerchantReference });
  await expect(row).toContainText('No result from the bank');
  await row.getByRole('button', { name: 'Mark as checked', exact: true }).click();
  await expect(row).toHaveCount(0);
  const report = await (await request.get('/wp-json/epay-test/v1/review-cases')).json();
  const acknowledgement = Object.values(report.items).find(item => item.reference === attempt.MerchantReference);
  expect(acknowledgement.reviewed_at).not.toBe('');

  // A pre-existing acknowledgement survives a historical recheck of this case.
  await setFixture(request, `follow-up/seed-closed-failure/${order.order_id}`, { attempts: 3, age_seconds: 7 * 86400 });
  await setFixture(request, 'follow-up/recovery-upgrade', { version: '2.2' });
  const historical = await runWindowWorker(request, order);
  expect(historical.epay.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'unresolved', attempts: 4, source: 'timeout' });
  const after = await (await request.get('/wp-json/epay-test/v1/review-cases')).json();
  expect(Object.values(after.items).find(item => item.reference === attempt.MerchantReference)).toEqual(acknowledgement);
  await page.goto(`${REVIEW_PAGE}&review_group=reviewed`);
  await expect(row).toContainText('Checked (UTC)');
});

test('@followup @incomplete-failure @payment-race a sibling callback preserves the marked target and canonical payment', async ({ request }) => {
  const order = await createOrder(request);
  const first = await issueAttempt(request, order);
  const target = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, `follow-up/seed-closed-failure/${order.order_id}`, { reference: target.MerchantReference });
  await setFixture(request, 'follow-up/recovery-upgrade', { version: '2.2' });
  const payment = callbackPayload(order.order_id, first.MerchantReference);
  const overlap = await setFixture(request, `follow-up/overlap/${order.order_id}`, {
    reference: target.MerchantReference, callback: payment, scenario: 'failure_empty',
  });
  expect(overlap.callback_delivered).toBe(true);
  const waiting = await readOrder(request, order.order_id);
  expect(waiting.epay.follow_up[target.MerchantReference]).toMatchObject({ state: 'query_error', source: 'follow_up_recheck' });
  expect(waiting.epay.transaction_id).toBe(payment.TransactionId);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid' });
  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.order.epay).toMatchObject({
    merchant_reference: first.MerchantReference, settled_reference: first.MerchantReference,
    transaction_id: payment.TransactionId, callback_transaction_id: payment.TransactionId,
    follow_up_multiple_payments: true, payment_complete_count: 1,
  });
  expect(checked.order.effects).toEqual(waiting.effects);
});

for (const method of ['iris', 'unknown', 'card']) {
  test(`@followup Failure/09 ${method} only ends checking for an identified card decline`, async ({ request }) => {
    const order = await createOrder(request);
    const attempt = await issueAttempt(request, order);
    await verifyAndEnableFollowUp(request, order);
    await setFixture(request, 'fake-follow-up', { scenario: `failure_09_${method}`, channel: 'eCommerce' });
    const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
    expect(checked.order.status).toBe(method === 'card' ? 'failed' : 'pending');
    expect(checked.order.epay.follow_up[attempt.MerchantReference]).toMatchObject({
      state: method === 'card' ? 'declined' : 'pending', response_code: '09',
    });
    expect(checked.result.paid).toBe(0);
    if (method !== 'card') {
      await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
      const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
      expect(['processing', 'completed']).toContain(recovered.order.status);
      expect(recovered.result.paid).toBe(1);
    }
  });
}

test('@followup upgrade resumes an ambiguous closed 09 without reopening a card decline', async ({ request }) => {
  const card = await createOrder(request);
  await issueAttempt(request, card);
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, `follow-up/seed-closed-09/${card.order_id}`, { method: 'card' });
  await setFixture(request, `follow-up/seed-closed-09/${order.order_id}`, { method: 'unknown' });
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  await setFixture(request, `follow-up/prioritise/${order.order_id}`, {});
  await setFixture(request, 'follow-up/worker', {});
  const recovered = await readOrder(request, order.order_id);
  expect(['processing', 'completed']).toContain(recovered.status);
  expect(recovered.epay.follow_up[attempt.MerchantReference].state).toBe('paid');
  expect((await readOrder(request, card.order_id)).status).toBe('failed');
});

test('@followup an unpaid order regains its stock-release timer after package deactivation', async ({ request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, {
    ResponseCode: '09', StatusFlag: 'Failure', PaymentMethod: 'IRIS', CardType: '15',
  }));
  await setFixture(request, `follow-up/drop-stock-event/${order.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'pending', channel: 'eCommerce' });
  await setFixture(request, `follow-up/prioritise/${order.order_id}`, {});
  await setFixture(request, 'follow-up/worker', {});
  const waiting = await readOrder(request, order.order_id);
  expect(waiting.status).toBe('on-hold');
  expect(waiting.epay.stock_release_scheduled).toBe(true);
});

test('@followup rejects an incomplete approved response without changing payment state', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'incomplete_paid', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result).toMatchObject({ paid: 0, query_errors: 1 });
  expect(checked.order.status).toBe('pending');
  expect(checked.order.epay.has_open_ticket_secrets).toBe(true);
  expect(checked.order.epay.follow_up[attempt.MerchantReference].state).toBe('query_error');
});

test('@followup keeps a transport failure retryable and later recovers the payment', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'transport_error', channel: 'eCommerce' });

  const failedCheck = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(failedCheck.result).toMatchObject({ paid: 0, query_errors: 1 });
  expect(failedCheck.order.status).toBe('pending');
  expect(failedCheck.order.epay.has_open_ticket_secrets).toBe(true);
  expect(failedCheck.order.epay.follow_up[attempt.MerchantReference].state).toBe('query_error');

  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(['processing', 'completed']).toContain(recovered.order.status);
  expect(recovered.order.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'succeeded',
  });
});

test('@followup @order-outcome retries when WooCommerce cannot persist the paid transition', async ({ page, request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  await setFixture(request, 'follow-up/fail-next-payment-complete', {});

  const failedSettlement = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(failedSettlement.result).toMatchObject({ paid: 1, settlement_errors: 1 });
  expect(failedSettlement.order.status).toBe('pending');
  expect(failedSettlement.order.epay.has_open_ticket_secrets).toBe(true);
  expect(failedSettlement.order.epay.follow_up[attempt.MerchantReference].state).toBe('paid_unsettled');

  // Verified approval outranks an unsigned failure in the order panel.
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, { StatusFlag: 'Failure', ResponseCode: '', HashKey: '' }));
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  await expect(page.locator('#epay-order-payment .epay-outcome')).toContainText('Payment confirmed, order not updated');

  const recovered = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(recovered.result).toMatchObject({ paid: 1, settlement_errors: 0 });
  expect(recovered.requests).toEqual(failedSettlement.requests);
  expect(['processing', 'completed']).toContain(recovered.order.status);
  expect(recovered.order.epay.has_open_ticket_secrets).toBe(false);
  expect(recovered.order.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'succeeded',
  });
});

for (const terminalAction of ['refund', 'trash', 'delete']) {
  test(`@followup @durable-approval a ${terminalAction} cannot erase an approval awaiting local settlement`, async ({ request }) => {
    const order = await createOrder(request);
    const attempt = await issueAttempt(request, order);
    await verifyAndEnableFollowUp(request, order);
    await setFixture(request, 'follow-up/fail-next-payment-complete', {});
    const unsettled = await setFixture(request, `follow-up/run/${order.order_id}`, {});
    expect(unsettled.result.settlement_errors).toBe(1);
    expect(unsettled.follow_up[attempt.MerchantReference].state).toBe('paid_unsettled');
    await setFixture(request, `${terminalAction}-order/${order.order_id}`, {});
    await setFixture(request, 'fake-follow-up', { scenario: 'transport_error', channel: 'eCommerce' });

    const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
    expect(checked.result).toMatchObject({ paid: 1, query_errors: 0 });
    expect(checked.follow_up[attempt.MerchantReference]).toMatchObject({ state: 'paid', response_code: '00', status_flag: 'Success' });
    expect(checked.requests).toHaveLength(0);
    expect(checked.order === null || ['refunded', 'trash'].includes(checked.order.status)).toBe(true);
    const report = await request.get('/wp-json/epay-test/v1/review-cases');
    expect(Object.values((await report.json()).items)).toEqual(expect.arrayContaining([
      expect.objectContaining({ reference: attempt.MerchantReference, type: terminalAction === 'trash' ? 'trash_paid' : 'missing_paid' }),
    ]));
  });
}

test('@followup fails an unpaid order only after every attempt is definitively declined', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'declined', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result).toMatchObject({ paid: 0, declined: 1, query_errors: 0 });
  expect(checked.order.status).toBe('failed');
  expect(checked.order.epay.ticket_statuses).toEqual({
    [attempt.MerchantReference]: 'failed',
  });
  expect(checked.order.epay.follow_up[attempt.MerchantReference]).toMatchObject({
    state: 'declined',
    result_code: '0',
    response_code: '05',
    status_flag: 'Failure',
  });
});

test('@followup reports a paid trashed order without restoring it', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, `trash-order/${order.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result.paid).toBe(1);
  expect(checked.order === null || checked.order.status === 'trash').toBe(true);
  expect(checked.ticket_statuses).toEqual({ [attempt.MerchantReference]: 'succeeded' });
});

test('@followup reports a paid refunded order without reviving it', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, `refund-order/${order.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result.paid).toBe(1);
  expect(checked.order.status).toBe('refunded');
  expect(checked.ticket_statuses).toEqual({ [attempt.MerchantReference]: 'succeeded' });
});

test('@followup classifies an already-paid historical order locally without querying the bank', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, `mark-local-paid/${order.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'transport_error', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result).toMatchObject({ local_paid: 1, paid: 0, query_errors: 0 });
  expect(checked.requests).toEqual([]);
  expect(['processing', 'completed']).toContain(checked.order.status);
  expect(checked.order.epay.has_open_ticket_secrets).toBe(false);
  expect(checked.order.epay.ticket_statuses).toEqual({ [attempt.MerchantReference]: 'succeeded' });
  expect(checked.order.epay.follow_up[attempt.MerchantReference].state).toBe('local_paid');
});

test('@followup @manual-processing does not treat a manually-set Processing status as payment provenance', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await setFixture(request, `mark-processing/${order.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result).toMatchObject({ local_paid: 0, paid: 1, query_errors: 0 });
  expect(checked.requests).toHaveLength(1);
  expect(['processing', 'completed']).toContain(checked.order.status);
  expect(checked.order.epay.has_transaction_id).toBe(true);
  expect(checked.order.epay.payment_complete_count).toBe(0);
  expect(checked.order.epay.ticket_statuses).toEqual({ [attempt.MerchantReference]: 'succeeded' });
  expect(checked.order.epay.follow_up[attempt.MerchantReference].state).toBe('paid');
});

test('@followup reports a paid permanently deleted order without recreating it', async ({ request }) => {
  const verificationOrder = await createOrder(request);
  await issueAttempt(request, verificationOrder);
  await verifyAndEnableFollowUp(request, verificationOrder);

  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const deleted = await setFixture(request, `delete-order/${order.order_id}`, {});
  expect(deleted.deleted).toBe(true);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });

  const checked = await setFixture(request, `follow-up/run/${order.order_id}`, {});
  expect(checked.result.paid).toBe(1);
  expect(checked.order).toBeNull();
  expect(checked.ticket_statuses).toEqual({ [attempt.MerchantReference]: 'succeeded' });
});

test('@review @order-evidence @attempt-evidence a retry never inherits another attempt callback', async ({ page, request }) => {
  const order = await createOrder(request);
  const earlier = await issueAttempt(request, order);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, earlier.MerchantReference, { StatusFlag: 'Failure', ResponseCode: '05' }));
  const latest = await issueAttempt(request, order);
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  const pending = panel.locator('.epay-attempt').filter({ hasText: latest.MerchantReference });
  const declined = panel.locator('.epay-attempt').filter({ hasText: earlier.MerchantReference });
  await expect(pending.locator('dt').filter({ hasText: 'Confirmed ePay result' }).locator('+ dd')).toHaveText('Not recorded');
  await expect(pending.getByRole('link', { name: 'View transaction' })).toHaveCount(0);
  await panel.getByText('Earlier attempts', { exact: false }).click();
  await expect(declined).toContainText('Failure / 05');
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, latest.MerchantReference, { ResponseCode: '00' }));
  await page.reload();
  await expect(pending).toContainText('Success / 00');
  await panel.getByText('Earlier attempts', { exact: false }).click();
  await expect(declined).toContainText('Failure / 05');
});

test('@review @order-evidence @legacy-evidence the first post-upgrade retry retains bound callback history', async ({ page, request }) => {
  const order = await createOrder(request);
  const earlier = await issueAttempt(request, order);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, earlier.MerchantReference, { StatusFlag: 'Failure', ResponseCode: '05' }));
  await setFixture(request, `legacy-callback-evidence/${order.order_id}`, {});
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  await expect(panel).toContainText('Failure / 05');
  const latest = await issueAttempt(request, order);
  await page.reload();
  const pending = panel.locator('.epay-attempt').filter({ hasText: latest.MerchantReference });
  await expect(pending.locator('dt').filter({ hasText: 'Confirmed ePay result' }).locator('+ dd')).toHaveText('Not recorded');
  await panel.getByText('Earlier attempts', { exact: false }).click();
  const declined = panel.locator('.epay-attempt').filter({ hasText: earlier.MerchantReference });
  await expect(declined).toContainText('Failure / 05');
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, latest.MerchantReference, { ResponseCode: '00' }));
  await page.reload();
  await expect(pending).toContainText('Success / 00');
  await panel.getByText('Earlier attempts', { exact: false }).click();
  await expect(declined).toContainText('Failure / 05');
});

test('@review @legacy-evidence @legacy-write-error a failed history save cannot replace its reference', async ({ page, request }) => {
  const order = await createOrder(request);
  const earlier = await issueAttempt(request, order);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, earlier.MerchantReference, { StatusFlag: 'Failure', ResponseCode: '05' }));
  await setFixture(request, `legacy-callback-evidence/${order.order_id}`, {});
  const before = await readOrder(request, order.order_id);
  const response = await request.get(order.receipt_url, { headers: { 'X-Epay-Test-Recovery-Scenario': 'legacy-snapshot-error' } });
  const html = await response.text();
  expect(html.includes('id="epay-paycenter-form"')).toBe(false);
  expect(html).toContain('Payment could not be started. Please refresh this page to try again.');
  expect(await readOrder(request, order.order_id)).toEqual(before);
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  await expect(panel).toContainText('Failure / 05');
  await issueAttempt(request, order);
  await page.reload();
  await panel.getByText('Earlier attempts', { exact: false }).click();
  await expect(panel.locator('.epay-attempt').filter({ hasText: earlier.MerchantReference })).toContainText('Failure / 05');
});

test('@review @order-evidence order panel preserves retry references and links only a known card transaction', async ({ page, request }) => {
  const order = await createOrder(request);
  const earlier = await issueAttempt(request, order);
  const latest = await issueAttempt(request, order);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, earlier.MerchantReference));
  const before = await readOrder(request, order.order_id);
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.epay-attempt').first()).toContainText(latest.MerchantReference);
  await expect(panel.locator('.epay-attempt').first().getByRole('link', { name: 'View transaction' })).toHaveCount(0);
  // A newer attempt without a result must not make the paid order look unpaid.
  await expect(panel.locator('.epay-attempt').first()).toContainText('Order marked as paid');
  const paid = panel.locator('.epay-attempt').filter({ hasText: earlier.MerchantReference });
  await expect(paid).toContainText('This is the payment recorded for this order.');
  await expect(paid.getByRole('link', { name: 'View transaction', exact: true })).toHaveAttribute('href', `https://paycenter.piraeusbank.gr/AdminTool/AdminToolDetails.aspx?id=2&mid=-1&ias=1&tid=9${order.order_id}&aa=1`);
  await expect(panel.locator('form, button[type="submit"]')).toHaveCount(0);
  await expect(panel).not.toContainText(fakeTicket(earlier.MerchantReference));
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await paid.getByRole('button', { name: 'Copy reference', exact: true }).click();
  await expect(paid).toContainText('Reference copied.');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(earlier.MerchantReference);
  expect(await readOrder(request, order.order_id)).toEqual(before);
});

test('@activation inactive-plugin activation reports a scheduler failure without missing dependencies', async ({ request }) => {
  const order = await createOrder(request);
  await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  const { stdout } = await promisify(execFile)('docker', [
    'compose', '-f', 'compose.test.yml', 'run', '--rm', 'wpcli', 'wp',
    '--skip-plugins=resilient-gateway-for-epay-paycenter', 'eval-file',
    'wp-content/plugins/resilient-gateway-for-epay-paycenter/tests/fixtures/activation.php',
  ], { timeout: 45000 });
  expect(JSON.parse(stdout.trim())).toEqual({
    activation_completed: true, schedule_attempted: true, error_logged: true, active_plugins_unchanged: true,
  });
});

test('@review @order-evidence @final-evidence a signed approval supersedes a prior pending lookup in the panel', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'failure_09_iris', channel: 'eCommerce' });
  await setFixture(request, `follow-up/run/${order.order_id}`, {});
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  await expect(panel).toContainText('Failure / 09');
  const detailUrl = await panel.getByRole('link', { name: 'View transaction', exact: true }).getAttribute('href');
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, {
    StatusFlag: 'Success', ResponseCode: '00', PaymentMethod: 'IRIS', CardType: '15', TransactionId: '202001020000000000001234567890',
  }));
  expect((await readOrder(request, order.order_id)).status).toBe('processing');
  await page.reload();
  await expect(panel).toContainText('Success / 00');
  await expect(panel).not.toContainText('Failure / 09');
  await expect(panel.getByRole('link', { name: 'View transaction', exact: true })).toHaveAttribute('href', detailUrl);
  expect(detailUrl).not.toContain('202001020000000000001234567890');
});

test('@review @order-evidence IRIS links need a FOLLOW_UP ID and a recorded method', async ({ page, request }) => {
  const callbackOrder = await createOrder(request);
  const callback = await issueAttempt(request, callbackOrder);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(callbackOrder.order_id, callback.MerchantReference, { PaymentMethod: 'IRIS', TransactionId: '202001020000000000001234567890', ResponseCode: '00' }));
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${callbackOrder.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  await expect(panel.getByRole('link', { name: 'View transaction' })).toHaveCount(0);
  await expect(panel.getByRole('link', { name: 'Open AdminTool' })).toHaveAttribute('href', 'https://paycenter.piraeusbank.gr/AdminTool/IRISAdminTool.aspx?id=6');
  for (const scenario of ['paid', 'paid_unknown']) {
    const order = await createOrder(request);
    await issueAttempt(request, order);
    await verifyAndEnableFollowUp(request, order);
    await setFixture(request, 'fake-follow-up', { scenario, channel: 'eCommerce' });
    await setFixture(request, `follow-up/run/${order.order_id}`, {});
    const before = await readOrder(request, order.order_id);
    await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
    if (scenario === 'paid') {
      await expect(panel.getByRole('link', { name: 'View transaction' })).toHaveAttribute('href', `https://paycenter.piraeusbank.gr/AdminTool/IRISAdminToolDetails.aspx?id=8&mid=&ias=1&tid=${before.epay.transaction_id}&aa=1`);
    } else {
      await expect(panel.getByRole('link', { name: 'View transaction' })).toHaveCount(0);
      await expect(panel).toContainText('Not recorded');
    }
    expect(await readOrder(request, order.order_id)).toEqual(before);
  }
});

test('@review @review-bulk enforces routine-only selection, partial saves, idempotency and concurrent merges', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const cases = ['unresolved', 'unresolved', 'double_paid', 'reconciliation_error'].map((type, index) => ({
    type, order_id: order.order_id, reference: `${order.order_id}-TSTCASE00000${index}`, historical: index === 1,
  }));
  const seeded = await setFixture(request, 'review-cases', { cases });
  const keys = Object.keys(seeded.items);
  const before = await readOrder(request, order.order_id);
  await loginAsLocalAdmin(page);
  await page.goto(REVIEW_PAGE);
  const rows = page.locator('.epay-review-row');
  await expect(rows).toHaveCount(4);
  await expect(page.locator('input[name="review_keys[]"]')).toHaveCount(2);
  const nonce = await page.locator('.epay-review-form [name="_wpnonce"]').inputValue();
  const post = (selected, extra = {}) => page.request.post('/wp-admin/admin-ajax.php', {
    form: { action: 'epay_paycenter_review', _wpnonce: nonce, bulk_action: 'review', ...Object.fromEntries(selected.map((key, index) => [`review_keys[${index}]`, key])) }, ...extra,
  });
  const forged = await post(keys.slice(2));
  const forbidden = (await forged.json()).data;
  expect(forbidden.saved).toEqual([]);
  expect(Object.keys(forbidden.errors)).toEqual(keys.slice(2));
  const unauthenticated = await request.post('/wp-admin/admin-ajax.php', { form: { action: 'epay_paycenter_review', review_key: keys[0], _wpnonce: nonce } });
  expect(unauthenticated.ok()).toBe(false);
  const badNonce = await page.request.post('/wp-admin/admin-ajax.php', { form: { action: 'epay_paycenter_review', review_key: keys[0], _wpnonce: 'invalid' } });
  expect(badNonce.status()).toBe(403);
  await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Recovery-Scenario': 'review-partial-error' });
  await page.locator('.epay-review-select-all').check();
  await page.locator('[name="bulk_action"]').selectOption('review');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(rows).toHaveCount(3);
  await expect(page.locator('.epay-review-error').filter({ hasText: 'This could not be saved.' })).toHaveCount(1);
  await expect(page.locator('[data-epay-count="all"]')).toHaveText('3');
  await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification' });
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(rows).toHaveCount(2);
  const acknowledged = await (await request.get('/wp-json/epay-test/v1/review-cases')).json();
  const again = await post(keys.slice(0, 2));
  expect((await again.json()).data.saved).toEqual(keys.slice(0, 2));
  const repeated = await (await request.get('/wp-json/epay-test/v1/review-cases')).json();
  expect(repeated.items).toEqual(acknowledged.items);
  await Promise.all(keys.slice(2).map(key => page.request.post('/wp-admin/admin-ajax.php', { form: { action: 'epay_paycenter_review', review_key: key, _wpnonce: nonce } })));
  const final = await (await request.get('/wp-json/epay-test/v1/review-cases')).json();
  expect(Object.values(final.items).every(item => item.reviewed_at && item.reviewed_by > 0)).toBe(true);
  expect(await readOrder(request, order.order_id)).toEqual(before);
  expect(before.epay.ticket_statuses[attempt.MerchantReference]).toBe('pending');
});

test('@review @review-errors order-panel failures preserve rows, focus and unsaved order edits', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  const unrelated = await createOrder(request);
  await setFixture(request, 'review-cases', { cases: [
    { type: 'unresolved', order_id: order.order_id, reference: attempt.MerchantReference },
    { type: 'reconciliation_error', order_id: unrelated.order_id, reference: `${unrelated.order_id}-TSTOTHER0001` },
  ] });
  const before = await readOrder(request, order.order_id);
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  await expect(panel.locator('.epay-review-row')).toHaveCount(1);
  await expect(panel).not.toContainText('TSTOTHER0001');
  const notes = page.locator('#add_order_note');
  await notes.fill('Unsaved synthetic staff note');
  const reviewButton = panel.getByRole('button', { name: 'Mark as checked', exact: true });
  for (const failure of ['network', 'http', 'malformed']) {
    await page.route('**/admin-ajax.php', route => {
      if (!route.request().postData()?.includes('action=epay_paycenter_review')) return route.continue();
      return failure === 'network' ? route.abort('failed') : route.fulfill({ status: failure === 'http' ? 503 : 200, contentType: 'application/json', body: '{"success":true,"data":{"saved":"invalid"}}' });
    });
    await reviewButton.focus();
    await reviewButton.press('Enter');
    await expect(panel.locator('.epay-review-error')).toContainText('This could not be saved.');
    await expect(panel.locator('.epay-review-row')).toHaveCount(1);
    await expect(reviewButton).toBeEnabled();
    await expect(reviewButton).toBeFocused();
    await expect(notes).toHaveValue('Unsaved synthetic staff note');
    await page.unroute('**/admin-ajax.php');
  }
  await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Recovery-Scenario': 'review-save-error' });
  await panel.getByRole('button', { name: 'Mark as checked', exact: true }).click();
  await expect(panel.locator('.epay-review-error')).toContainText('This could not be saved.');
  await expect(panel.locator('.epay-review-row')).toHaveCount(1);
  await expect(reviewButton).toBeFocused();
  await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification' });
  await panel.getByRole('button', { name: 'Mark as checked', exact: true }).click();
  await expect(panel.locator('.epay-review-row')).toHaveCount(0);
  await expect(panel.locator('.epay-review-feedback')).toBeFocused();
  await expect(notes).toHaveValue('Unsaved synthetic staff note');
  expect(await readOrder(request, order.order_id)).toEqual(before);
});

test('@review @order-outcome a checked payment stops asking staff to check it again', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
  await setFixture(request, `follow-up/age-attempt/${order.order_id}`, { age_seconds: 49 * 3600 });
  await setFixture(request, `follow-up/run/${order.order_id}`, {});
  const before = await readOrder(request, order.order_id);
  await loginAsLocalAdmin(page);
  await page.goto(`/wp-admin/post.php?post=${order.order_id}&action=edit`);
  const panel = page.locator('#epay-order-payment');
  const outcome = panel.locator('.epay-outcome');
  await expect(panel).toContainText(attempt.MerchantReference);
  await expect(outcome).toContainText('Check AdminTool before treating the order as paid or unpaid.');
  await panel.getByRole('button', { name: 'Mark as checked', exact: true }).click();
  await expect(panel.locator('.epay-review-feedback')).toHaveText('Done. There is nothing left to check on this order.');
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(outcome).toContainText('Payment not confirmed');
    await expect(outcome).toContainText('Staff marked this payment as checked. The result is not saved here. If you are not sure, look in AdminTool before you change the order.');
    await expect(outcome).not.toContainText('Check AdminTool');
    await expect(outcome).toHaveClass(/notice-info/);
  }
  await expect(panel.locator('.epay-order-reviews')).toHaveCount(0);
  expect(await readOrder(request, order.order_id)).toEqual(before);
});

test('@review @review-pagination search, pagination and no-JavaScript review preserve unselected evidence', async ({ browser, request }) => {
  const order = await createOrder(request);
  const other = await createOrder(request);
  const cases = Array.from({ length: 23 }, (_, index) => ({ type: 'unresolved', order_id: index === 22 ? other.order_id : order.order_id, reference: `${index === 22 ? other.order_id : order.order_id}-TST${String(index).padStart(9, '0')}` }));
  await setFixture(request, 'review-cases', { cases });
  const context = await browser.newContext({ baseURL: 'http://localhost:8081', javaScriptEnabled: false, extraHTTPHeaders: { 'X-Epay-Test': 'epay-qualification' } });
  const page = await context.newPage();
  await loginAsLocalAdmin(page);
  await page.goto(REVIEW_PAGE);
  await expect(page.locator('.epay-review-row')).toHaveCount(20);
  await page.getByRole('link', { name: 'Next page', exact: true }).click();
  await expect(page.locator('.epay-review-row')).toHaveCount(3);
  const row = page.locator('.epay-review-row').first();
  const reference = await row.locator('code').innerText();
  await row.getByRole('button', { name: 'Mark as checked', exact: true }).click();
  await expect(page).toHaveURL(/paged=2/);
  await expect(page.locator('.epay-review-row')).toHaveCount(2);
  await expect(page.locator('.epay-review-row').filter({ hasText: reference })).toHaveCount(0);
  await page.getByLabel('Order number or ePay reference', { exact: true }).fill(String(other.order_id));
  await page.getByRole('button', { name: 'Search payments', exact: true }).click();
  await expect(page.locator('.epay-review-row')).toHaveCount(1);
  await page.getByLabel('Order number or ePay reference', { exact: true }).fill(cases[3].reference);
  await page.getByRole('button', { name: 'Search payments', exact: true }).click();
  await expect(page.locator('.epay-review-row')).toHaveCount(1);
  await context.close();
});

test('@review @native-reviews orders link to a dedicated review page without a global queue', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, `follow-up/age-attempt/${order.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
  await setFixture(request, `follow-up/run/${order.order_id}`, {});
  const before = await readOrder(request, order.order_id);
  await loginAsLocalAdmin(page);
  await page.goto('/wp-admin/edit.php?post_type=shop_order');
  await expect(page.locator('.notice.epay-paycenter-review')).toHaveCount(0);
  await page.locator('.subsubsub').getByRole('link', { name: /ePay checks \(1\)/ }).click();
  await expect(page.getByRole('heading', { name: 'ePay checks', exact: true })).toBeVisible();
  const row = page.locator('.epay-review-row').filter({ hasText: attempt.MerchantReference });
  await expect(row).toContainText('Historical checks');
  const documentId = await page.evaluate(() => { window.reviewDocumentId = Math.random(); return window.reviewDocumentId; });
  await row.getByRole('button', { name: 'Mark as checked', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(await page.evaluate(() => window.reviewDocumentId)).toBe(documentId);
  await page.reload();
  await expect(row).toHaveCount(0);
  await page.getByRole('link', { name: 'Already checked (1)', exact: true }).click();
  await expect(row).toContainText('Checked (UTC):');
  expect(await readOrder(request, order.order_id)).toEqual(before);
});

test('@review staff can individually acknowledge a missing paid order without changing evidence', async ({ page, request }) => {
  const historical = await createOrder(request);
  const oldAttempt = await issueAttempt(request, historical);
  await verifyAndEnableFollowUp(request, historical);
  await setFixture(request, `follow-up/age-attempt/${historical.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
  await setFixture(request, `follow-up/run/${historical.order_id}`, {});
  const monitored = await createOrder(request);
  const monitoredAttempt = await issueAttempt(request, monitored);
  await setFixture(request, `follow-up/run/${monitored.order_id}`, {});
  await setFixture(request, `follow-up/age-attempt/${monitored.order_id}`, {});
  await setFixture(request, `follow-up/run/${monitored.order_id}`, {});
  await setFixture(request, `mark-processing/${monitored.order_id}`, {});
  const missing = await createOrder(request);
  const paidAttempt = await issueAttempt(request, missing);
  await setFixture(request, `follow-up/age-attempt/${missing.order_id}`, {});
  await setFixture(request, `delete-order/${missing.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  await setFixture(request, `follow-up/run/${missing.order_id}`, {});
  await loginAsLocalAdmin(page);
  await page.goto('/wp-admin/');
  await expect(page.getByText(paidAttempt.MerchantReference, { exact: false })).toHaveCount(0);
  await page.goto(REVIEW_PAGE);
  const review = page.locator('.epay-paycenter-review');
  await expect(review).toContainText('Payments to check: 3');
  await expect(page.locator('.epay-review-row').filter({ hasText: monitoredAttempt.MerchantReference })).toContainText('No result from the bank');
  await expect(page.locator('.epay-review-row').filter({ hasText: oldAttempt.MerchantReference })).toContainText('Historical checks');
  const paidRow = review.locator('.epay-review-row').filter({ hasText: paidAttempt.MerchantReference });
  await expect(paidRow).toContainText('The bank confirmed this payment, but the order is missing');
  await expect(paidRow.locator('input[type="checkbox"]')).toHaveCount(0);
  const reviewKey = await paidRow.locator('[name="review_key"]').getAttribute('value');
  const nonce = await page.locator('.epay-review-form [name="_wpnonce"]').inputValue();
  const unprivileged = await request.post('/wp-admin/admin-post.php', {
    form: { action: 'epay_paycenter_review', review_key: reviewKey, _wpnonce: nonce }, maxRedirects: 0,
  });
  expect(unprivileged.ok()).toBe(false);
  const forged = await page.request.post('/wp-admin/admin-post.php', {
    form: { action: 'epay_paycenter_review', review_key: reviewKey, _wpnonce: 'invalid' }, maxRedirects: 0,
  });
  expect(forged.status()).toBe(403);
  await paidRow.getByRole('button', { name: 'Mark as checked', exact: true }).click();
  await expect(paidRow).toHaveCount(0);
  await page.reload();
  await expect(paidRow).toHaveCount(0);
  expect((await readOrder(request, historical.order_id)).epay.follow_up[oldAttempt.MerchantReference].state).toBe('unresolved');
  const missingState = await setFixture(request, `follow-up/run/${missing.order_id}`, {});
  expect(missingState.order).toBeNull();
  expect(missingState.ticket_statuses).toEqual({ [paidAttempt.MerchantReference]: 'succeeded' });
  await page.goto(`${REVIEW_PAGE}&review_group=reviewed`);
  await expect(paidRow).toContainText('Checked (UTC)');
  await page.goto(GATEWAY_SETTINGS);
  await expect(review).toContainText('No automatic check has finished yet.');
  await expect(review.locator('.epay-review-row')).toHaveCount(0);
});

test('@review @recovery-status distinguishes queued attempts and channel verification from a completed worker run', async ({ page, request }) => {
  const verification = await createOrder(request);
  await issueAttempt(request, verification);
  await verifyAndEnableFollowUp(request, verification);
  const order = await createOrder(request);
  await issueAttempt(request, order);
  await issueAttempt(request, order);
  await setFixture(request, 'follow-up/isolate-queue', { order_ids: [order.order_id] });
  const before = await readOrder(request, order.order_id);
  await loginAsLocalAdmin(page);
  await page.goto(REVIEW_PAGE);
  const review = page.locator('.epay-paycenter-review');
  await expect(review).toContainText('Automatic checks: On');
  await expect(review).toContainText('Waiting for the bank: 2 payment attempts');
  await expect(review).toContainText('No payments need checking.');
  await expect(review).toContainText('No automatic check has finished yet.');
  await setFixture(request, 'follow-up/worker', {});
  await page.reload();
  await expect(review).toContainText('Last automatic check:');
  await expect(review).toContainText('Finished with no reported errors.');
  await expect(review).not.toContainText('No automatic check has finished yet.');
  expect(await readOrder(request, order.order_id)).toEqual(before);
});

test('@review @recovery-faults reports delayed and failed checks without a false all-clear', async ({ page, request }) => {
  const order = await createOrder(request);
  await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, 'follow-up/isolate-queue', { order_ids: [order.order_id] });
  await setFixture(request, `follow-up/prioritise/${order.order_id}`, {});
  await loginAsLocalAdmin(page);
  await page.goto(REVIEW_PAGE);
  const review = page.locator('.epay-paycenter-review');
  await expect(review).toContainText('Automatic checks are more than 15 minutes late.');
  await setFixture(request, 'fake-follow-up', { scenario: 'transport_error', channel: 'eCommerce' });
  await setFixture(request, 'follow-up/worker', {});
  await page.reload();
  await expect(review).toContainText('Finished with errors.');
  await expect(review).toContainText('Waiting for the bank: 1 payment attempt');
  for (const [scenario, expected] of [
    ['missing-schedule', 'No automatic check is planned.'],
    ['disabled', 'Automatic checks: Off'],
    ['changed-credentials', 'Automatic checks: Test needed'],
    ['queue-error', 'The payments waiting for a result could not be loaded.'],
    ['report-error', 'The payments to check could not be loaded.'],
    ['worker-status-error', 'The payments to check could not be loaded.'],
  ]) {
    await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Recovery-Scenario': scenario });
    await page.reload();
    await expect(review).toContainText(expected);
    if (scenario === 'changed-credentials') await expect(review).toContainText('No automatic check has finished yet.');
    if (scenario === 'queue-error') await expect(review).not.toContainText('Waiting for the bank: 0');
    if (scenario === 'report-error') await expect(review).not.toContainText('No payments need checking.');
  }
});

test('@review @review-technical a failed attempt read becomes a technical check problem, not a clean worker run', async ({ page, request }) => {
  const order = await createOrder(request);
  await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, 'follow-up/isolate-queue', { order_ids: [order.order_id] });
  await setFixture(request, `follow-up/prioritise/${order.order_id}`, {});
  const before = await readOrder(request, order.order_id);
  const run = await request.post('/wp-json/epay-test/v1/follow-up/worker', {
    headers: { 'X-Epay-Test-Recovery-Scenario': 'attempt-error' }, data: {},
  });
  expect(run.ok()).toBe(true);
  await loginAsLocalAdmin(page);
  await page.goto(REVIEW_PAGE);
  const review = page.locator('.epay-paycenter-review');
  await expect(review).toContainText('Technical problems (1)');
  await expect(review).toContainText('Finished with errors.');
  await expect(review).toContainText('Paid, but needs attention (0)');
  expect(await readOrder(request, order.order_id)).toEqual(before);
});

test('@review @review-locale Greek review labels and historical disclosure fit order screens', async ({ page, request }) => {
  const historical = await createOrder(request);
  const attempt = await issueAttempt(request, historical);
  await verifyAndEnableFollowUp(request, historical);
  await setFixture(request, `follow-up/age-attempt/${historical.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
  await setFixture(request, `follow-up/run/${historical.order_id}`, {});
  const missing = await createOrder(request);
  await issueAttempt(request, missing);
  await setFixture(request, `delete-order/${missing.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  await setFixture(request, `follow-up/run/${missing.order_id}`, {});
  await setFixture(request, 'follow-up/isolate-queue', { order_ids: [] });
  await loginAsLocalAdmin(page);
  await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Locale': 'el' });
  await page.goto(REVIEW_PAGE);
  const review = page.locator('.epay-paycenter-review');
  await expect(review).toContainText('Αυτόματοι έλεγχοι: Ενεργοί');
  await expect(review).toContainText('Πληρωμές προς έλεγχο: 2');
  for (const [name, width] of [['desktop', 1280], ['mobile', 390]]) {
    await page.setViewportSize({ width, height: 900 });
    const box = await review.boundingBox();
    expect(box.width).toBeLessThanOrEqual(width);
    const overflow = await review.evaluate(element => {
      const right = element.getBoundingClientRect().right;
      return [...element.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > right + 1).map(child => `${child.tagName}.${child.className}: ${child.getBoundingClientRect().width}`);
    });
    expect(overflow).toEqual([]);
    if (process.env.EPAY_TEST_CAPTURE_UI) await page.screenshot({ path: test.info().outputPath(`review-${name}-el.png`), fullPage: true });
    if (process.env.EPAY_TEST_CAPTURE_UI) await page.screenshot({ path: `.impeccable/review/reviews-${name}-el.png`, fullPage: true });
  }
  await page.getByLabel('Εμφάνιση', { exact: true }).selectOption('historical');
  await expect(review.locator('.epay-review-row')).toHaveCount(1);
  await expect(review.locator('.epay-review-row')).toContainText(attempt.MerchantReference);
  await page.goto(`/wp-admin/post.php?post=${historical.order_id}&action=edit`);
  await expect(page.locator('#epay-order-payment')).toBeVisible();
  if (process.env.EPAY_TEST_CAPTURE_UI) {
    for (const locale of ['el', 'en_US']) {
      await page.setExtraHTTPHeaders({ 'X-Epay-Test': 'epay-qualification', 'X-Epay-Test-Locale': locale });
      for (const [name, width] of [['desktop', 1280], ['mobile', 390]]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`/wp-admin/post.php?post=${historical.order_id}&action=edit`);
        const panel = page.locator('#epay-order-payment');
        await expect(panel).toBeVisible();
        expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: `.impeccable/review/order-${name}-${locale}.png`, fullPage: true });
        const panelBox = await panel.boundingBox();
        await page.screenshot({ path: `.impeccable/review/order-panel-${name}-${locale}.png`, clip: panelBox, fullPage: true });
        if (locale === 'en_US') {
          await page.goto(REVIEW_PAGE);
          await page.screenshot({ path: `.impeccable/review/reviews-${name}-en_US.png`, fullPage: true });
        }
      }
    }
  }
});

test('@review @review-resolved final bank evidence retires unconfirmed and settlement-error cases', async ({ page, request }) => {
  const order = await createOrder(request);
  const attempt = await issueAttempt(request, order);
  await verifyAndEnableFollowUp(request, order);
  await setFixture(request, `follow-up/age-attempt/${order.order_id}`, {});
  await setFixture(request, 'fake-follow-up', { scenario: 'not_found', channel: 'eCommerce' });
  await setFixture(request, `follow-up/run/${order.order_id}`, {});
  await loginAsLocalAdmin(page);
  await page.goto(REVIEW_PAGE);
  const review = page.locator('.epay-paycenter-review');
  await expect(review).toContainText(attempt.MerchantReference);
  await sendCallback(request, CANONICAL_CALLBACK, callbackPayload(order.order_id, attempt.MerchantReference, {
    StatusFlag: 'Failure', ResponseCode: '05', ResultDescription: 'Declined',
  }));
  expect((await readOrder(request, order.order_id)).epay.follow_up[attempt.MerchantReference].state).toBe('declined');
  await page.reload();
  await expect(review).not.toContainText(attempt.MerchantReference);

  const retry = await createOrder(request);
  const retryAttempt = await issueAttempt(request, retry);
  await setFixture(request, 'fake-follow-up', { scenario: 'paid', channel: 'eCommerce' });
  await setFixture(request, 'follow-up/fail-next-payment-complete', {});
  await setFixture(request, `follow-up/run/${retry.order_id}`, {});
  await page.reload();
  await expect(review).toContainText('The bank confirmed this payment, but the order was not updated.');
  await setFixture(request, `follow-up/run/${retry.order_id}`, {});
  await page.reload();
  await expect(review).not.toContainText(retryAttempt.MerchantReference);
  await expect(review).toContainText('No payments need checking.');
});

test('@matrix payment handoff renders with supported shipping methods', async ({ page, request }) => {
  for (const shippingMethod of ['local_pickup', 'flat_rate']) {
    const order = await createOrder(request, { shippingMethod });
    let handoff = null;
    await page.route('https://paycenter.piraeusbank.gr/**', async (route) => {
      handoff = Object.fromEntries(new URLSearchParams(route.request().postData() || ''));
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Fake Paycenter</h1>' });
    });

    await page.goto(order.receipt_url);
    await expect.poll(() => handoff, { timeout: 20_000 }).not.toBeNull();
    expect(handoff.MerchantReference).toMatch(new RegExp(`^${order.order_id}-`));
    expect(handoff.User).toBe('epay-test-local-test');
    expect(handoff).not.toHaveProperty('TranTicket');
    await page.unroute('https://paycenter.piraeusbank.gr/**');
  }
});

module.exports = { callbackPayload, createOrder, issueAttempt, readOrder, sendCallback, setFixture, verifyAndEnableFollowUp, CANONICAL_CALLBACK };
