import assert from 'node:assert/strict';
import test from 'node:test';
import botHandler from '../api/bot-trap.js';
import pixelHandler from '../api/pixel.js';
import { createTrackingToken } from '../api/_lib/tracking-token.js';
import {
  assertTransparentImageResponse,
  createHarness,
  createRequest,
  createResponse,
  TEST_NOW,
  TEST_SECRET,
} from './helpers.js';

function token(audience, overrides = {}) {
  return createTrackingToken({
    aud: audience,
    email: 'alice+newsletter@example.com',
    subscriber_id: 'subscriber-123',
    post_id: 'campaign-456',
    ...overrides,
  }, TEST_SECRET, { now: TEST_NOW, ttlSeconds: 60 });
}

test('returns the pixel immediately while scheduling valid delivery', async () => {
  let resolveFetch;
  const fetchImpl = async (url, init) => new Promise((resolve) => {
    resolveFetch = () => resolve({ ok: true, status: 200, url, init });
  });
  const harness = createHarness({ fetchImpl });
  const response = createResponse();
  pixelHandler(createRequest({ t: token('pixel') }), response, harness.overrides);

  assertTransparentImageResponse(response, 'image/png');
  assert.equal(harness.scheduled.length, 1);
  assert.equal(typeof resolveFetch, 'function');
  resolveFetch();
  await harness.settle();
});

test('delivers signed pixel payload with corrected classification fields', async () => {
  const harness = createHarness();
  const response = createResponse();
  pixelHandler(createRequest({ t: token('pixel') }, { userAgent: 'Outlook-iOS/723.2.0' }), response, harness.overrides);
  await harness.settle();

  assert.equal(harness.requests.length, 1);
  const { payload } = harness.requests[0];
  assert.equal(payload.email, 'alice+newsletter@example.com');
  assert.equal(payload.tracking_version, 'v1');
  assert.equal(payload.client_family, 'outlook_ios');
  assert.equal(payload.likely_spam_filter, false);
});

test('rejects tampered and wrong-endpoint tokens without delivery', async () => {
  const tokenParts = token('pixel').split('.');
  tokenParts[2] = `${tokenParts[2][0] === 'A' ? 'B' : 'A'}${tokenParts[2].slice(1)}`;
  for (const query of [
    { t: tokenParts.join('.') },
    { t: token('bot') },
    {},
  ]) {
    const harness = createHarness();
    const response = createResponse();
    pixelHandler(createRequest(query), response, harness.overrides);
    assertTransparentImageResponse(response, 'image/png');
    assert.equal(harness.scheduled.length, 0);
  }
});

test('bot endpoint emits an audience-bound bot event', async () => {
  const harness = createHarness();
  const response = createResponse();
  botHandler(createRequest({ t: token('bot') }), response, harness.overrides);
  await harness.settle();
  assertTransparentImageResponse(response, 'image/gif');
  assert.equal(harness.requests[0].payload.event_type, 'bot_trap_triggered');
  assert.equal(harness.requests[0].payload.is_bot, true);
});

test('accepts merge-tag values as sent, including Beehiiv-prefixed IDs', async () => {
  for (const [subscriberId, postId] of [
    ['123', '456'],
    ['0c2b2f7e-3f1a-4d0e-9a51-7c1f3b2a9e10', 'post_8d7e1b52-6a1f-4c3b-9f0e-2a4b6c8d0e12'],
    ['sub_0c2b2f7e-3f1a-4d0e-9a51-7c1f3b2a9e10', '8d7e1b52-6a1f-4c3b-9f0e-2a4b6c8d0e12'],
  ]) {
    const harness = createHarness();
    pixelHandler(createRequest({
      email: 'reader@example.com', subscriber_id: subscriberId, post_id: postId,
    }), createResponse(), harness.overrides);
    await harness.settle();
    assert.equal(harness.requests.length, 1);
    const { payload } = harness.requests[0];
    assert.equal(payload.tracking_version, 'legacy');
    assert.equal(payload.subscriber_id, subscriberId.replace(/^sub_/, ''));
    assert.equal(payload.post_id, postId);
  }
});

test('restores the plus of a plus-address that the query string turned into a space', async () => {
  const harness = createHarness();
  pixelHandler(createRequest({
    email: 'reader news@example.com', subscriber_id: '123', post_id: '456',
  }), createResponse(), harness.overrides);
  await harness.settle();
  assert.equal(harness.requests[0].payload.email, 'reader+news@example.com');
});

test('delivers merge-tag values without a token secret, and refuses them when signed tracking is required', async () => {
  const query = { email: 'reader@example.com', subscriber_id: '123', post_id: '456' };
  const noSecret = createHarness({ overrides: { secret: undefined, environment: {} } });
  pixelHandler(createRequest(query), createResponse(), noSecret.overrides);
  await noSecret.settle();
  assert.equal(noSecret.requests.length, 1);

  const required = createHarness({ overrides: { requireSigned: true } });
  pixelHandler(createRequest(query), createResponse(), required.overrides);
  assert.equal(required.scheduled.length, 0);

  const fromEnvironment = createHarness({
    overrides: { environment: { REQUIRE_SIGNED_TRACKING: 'true' } },
  });
  pixelHandler(createRequest(query), createResponse(), fromEnvironment.overrides);
  assert.equal(fromEnvironment.scheduled.length, 0);
});

test('suppresses immediate signed-token replays and uses a stable event ID bucket', async () => {
  const trackingToken = token('pixel');
  const first = createHarness({ overrides: { eventId: undefined } });
  pixelHandler(createRequest({ t: trackingToken }), createResponse(), first.overrides);
  await first.settle();
  assert.equal(first.requests.length, 1);

  const replay = createHarness({
    overrides: { eventId: undefined, now: TEST_NOW + 1 },
  });
  for (let index = 0; index < 100; index += 1) {
    pixelHandler(createRequest({ t: trackingToken }), createResponse(), replay.overrides);
  }
  assert.equal(replay.scheduled.length, 0);

  const later = createHarness({
    overrides: { eventId: undefined, now: TEST_NOW + 11 },
  });
  pixelHandler(createRequest({ t: trackingToken }), createResponse(), later.overrides);
  await later.settle();
  assert.equal(later.requests.length, 1);
  assert.notEqual(later.requests[0].payload.event_id, first.requests[0].payload.event_id);
});

test('merge-tag double loads emit once, without swallowing another post or a later open', async () => {
  const harness = createHarness({ overrides: { eventId: undefined } });
  const query = { email: 'reader@example.com', subscription_id: 'sub_repeat', post_id: 'post_1' };
  const hit = (q, now) => pixelHandler(createRequest(q), createResponse(), { ...harness.overrides, now });
  hit(query, TEST_NOW);
  hit(query, TEST_NOW + 1);
  hit({ ...query, post_id: 'post_2' }, TEST_NOW + 1);
  hit(query, TEST_NOW + 11);
  await harness.settle();
  assert.equal(harness.requests.length, 3);
  assert.equal(new Set(harness.requests.map(r => r.payload.event_id)).size, 3);
  const { payload } = harness.requests[0];
  assert.equal(payload.distinct_id, 'sub_repeat');
  assert.equal(payload.subscriber_id, payload.distinct_id);
  assert.equal(payload.$ip, '203.0.113.10');
});

test('never substitutes email for the subscription ID or guesses between conflicting IDs', () => {
  const harness = createHarness();
  for (const ids of [{ subscriber_id: 'other@example.com' }, { subscription_id: 'sub_a', subscriber_id: 'sub_b' }]) {
    pixelHandler(createRequest({ email: 'reader@example.com', ...ids, post_id: 'issue' }), createResponse(), harness.overrides);
  }
  assert.equal(harness.scheduled.length, 0);
});

test('direct capture uses one destination, subscription ID, request IP and stable retry identity', async () => {
  const harness = createHarness({ overrides: { environment: { POSTHOG_US_PROJECT_TOKEN: 'phc_fixture' }, eventId: undefined } });
  const query = { email: 'fixture@example.com', subscriber_id: 'sub_01234567-89ab-cdef-8123-456789abcdef', post_id: 'post_1' };
  pixelHandler(createRequest(query), createResponse(), harness.overrides);
  await harness.settle();
  assert.equal(harness.requests.length, 1);
  const { url, init, payload } = harness.requests[0];
  assert.equal(url, 'https://us.i.posthog.com/i/v0/e/');
  assert.equal(payload.event, 'beehiiv.email_opened');
  assert.equal(payload.distinct_id, '01234567-89ab-cdef-8123-456789abcdef');
  assert.equal(payload.properties.$ip, '203.0.113.10');
  assert.equal(payload.properties.subscription_id, payload.distinct_id);
  assert.equal(payload.uuid, init.headers['Idempotency-Key']);
  assert.match(payload.uuid, /^[a-f0-9-]{36}$/);
  assert.equal(payload.properties.email, query.email);
  assert.equal(payload.properties.$set.email, undefined); // public URL is not an authoritative profile update
  assert.equal(payload.properties.open_evidence, 'unverified');
  assert.equal(payload.properties.$set_once.first_likely_email_open_at, undefined);
  assert.equal(payload.properties.$set_once.first_human_email_open_at, undefined);
  assert.equal(payload.api_key, 'phc_fixture');
  assert.equal(payload.timestamp, new Date(TEST_NOW * 1000).toISOString());
});

test('only a recognized direct mail client can set the estimated first open', async () => {
  for (const [userAgent, headers, expected] of [
    ['Outlook-iOS/1', {}, 'likely_reader'],
    ['Outlook-iOS/1', { purpose: 'prefetch' }, 'automated'],
    ['GoogleImageProxy', {}, 'proxy'],
    ['Proofpoint', {}, 'automated'],
    ['Mozilla/5.0', {}, 'unverified'],
  ]) {
    const h = createHarness({ overrides: { environment: { POSTHOG_US_PROJECT_TOKEN: 'fixture' } } });
    pixelHandler(createRequest({ email: 'fixture@example.com', subscriber_id: '123', post_id: '456' }, { userAgent, headers }), createResponse(), h.overrides);
    await h.settle();
    const p = h.requests[0].payload.properties;
    assert.equal(p.open_evidence, expected);
    assert.equal(p.$set_once.first_likely_email_open_at, expected === 'likely_reader' ? p.timestamp : undefined);
    assert.equal(p.$set_once.first_confirmed_email_engagement_at, expected === 'likely_reader' ? p.timestamp : undefined);
    assert.equal(p.$set?.first_confirmed_email_engagement_at, undefined);
  }
});

test('bounds repeated invalid-request diagnostics per warm instance', () => {
  const harness = createHarness();
  const invalidQuery = {
    email: 'invalid@example.com',
    subscriber_id: 'valid-id',
    post_id: '{{post_id}}',
  };
  for (let index = 0; index < 100; index += 1) {
    pixelHandler(createRequest(invalidQuery), createResponse(), harness.overrides);
  }
  assert.equal(harness.scheduled.length, 0);
  assert.equal(harness.logs.filter((entry) => entry.message === 'Tracking event rejected').length, 1);
});

test('allows GET only and does not schedule delivery for invalid configuration', () => {
  const methodHarness = createHarness();
  const methodResponse = createResponse();
  pixelHandler(createRequest({}, { method: 'POST' }), methodResponse, methodHarness.overrides);
  assert.equal(methodResponse.statusCode, 405);
  assert.equal(methodResponse.getHeader('allow'), 'GET');

  const configHarness = createHarness({ overrides: { webhookUrl: 'not-a-url' } });
  pixelHandler(createRequest({ t: token('pixel') }), createResponse(), configHarness.overrides);
  assert.equal(configHarness.scheduled.length, 0);
  assert.equal(configHarness.logs[0].message, 'Tracking delivery disabled: invalid POSTHOG_WEBHOOK_URL');

  // A secret too short to use refuses signed tokens; it is never used to read one.
  const secretHarness = createHarness({ overrides: { secret: 'short' } });
  pixelHandler(createRequest({ t: token('pixel') }), createResponse(), secretHarness.overrides);
  assert.equal(secretHarness.scheduled.length, 0);
});
