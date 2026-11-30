import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { waitUntil as vercelWaitUntil } from '@vercel/functions';
import { classifyRequest } from './classifier.js';
import { deliverWebhook, isValidWebhookUrl } from './delivery.js';
import { resolveRequestData } from './request-data.js';
import { validateTrackingSecret } from './tracking-token.js';

const loggedRejectionCategories = new Set();
const recentEvents = new Map();
const REPLAY_SUPPRESSION_SECONDS = 10;
const MAX_RECENT_EVENTS = 10_000;

function boundedHeader(value, maxLength) {
  if (typeof value !== 'string') return 'unknown';
  return value.slice(0, maxLength).replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'unknown';
}

function requestIp(req) {
  const forwarded = req.headers?.['x-vercel-forwarded-for'] ?? req.headers?.['x-forwarded-for'];
  const candidate = typeof forwarded === 'string'
    ? forwarded.split(',')[0].trim()
    : req.connection?.remoteAddress;
  return isIP(candidate) ? candidate : 'unknown';
}

function booleanEnvironment(value) {
  return typeof value === 'string' && value.toLowerCase() === 'true';
}

function logRejectionOnce(logger, category) {
  if (loggedRejectionCategories.has(category)) return;
  loggedRejectionCategories.add(category);
  logger.warn('Tracking event rejected', { category });
}

// Same fingerprint and 10-second slot also produce the same ID on separate instances.
function eventUuid(key, now) {
  const bytes = createHash('sha256').update(`${key}:${Math.floor(now / REPLAY_SUPPRESSION_SECONDS)}`).digest();
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString('hex', 0, 16);
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

function shouldSuppressReplay(replayKey, now) {
  const previous = recentEvents.get(replayKey);
  if (previous !== undefined && now - previous < REPLAY_SUPPRESSION_SECONDS) return true;
  recentEvents.set(replayKey, now);
  if (recentEvents.size > MAX_RECENT_EVENTS) {
    const oldestKey = recentEvents.keys().next().value;
    recentEvents.delete(oldestKey);
  }
  return false;
}

export function createTrackingHandler(config) {
  return function handler(req, res, overrides = {}) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      res.status(405).end();
      return;
    }

    res.setHeader('Content-Type', config.contentType);
    res.setHeader('Content-Length', config.pixel.length);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.status(200).end(config.pixel);

    const environment = overrides.environment ?? process.env;
    const logger = overrides.logger ?? console;
    const projectToken = environment.POSTHOG_US_PROJECT_TOKEN;
    const webhookUrl = projectToken ? 'https://us.i.posthog.com/i/v0/e/' : (overrides.webhookUrl ?? environment.POSTHOG_WEBHOOK_URL);
    if (!isValidWebhookUrl(webhookUrl)) {
      logger.warn('Tracking delivery disabled: invalid POSTHOG_WEBHOOK_URL');
      return;
    }

    // A secret is needed only to read signed tokens. Without one, merge-tag
    // values are still accepted and signed tokens are refused.
    const configuredSecret = overrides.secret ?? environment.TRACKING_TOKEN_SECRET;
    const secret = validateTrackingSecret(configuredSecret) ? configuredSecret : undefined;
    if (configuredSecret !== undefined && configuredSecret !== '' && !secret) {
      logRejectionOnce(logger, 'invalid_tracking_token_secret');
    }
    const requireSigned = overrides.requireSigned
      ?? booleanEnvironment(environment.REQUIRE_SIGNED_TRACKING);

    const now = overrides.now ?? Math.floor(Date.now() / 1000);
    const resolved = resolveRequestData(req.query, config.audience, {
      secret,
      previousSecret: overrides.previousSecret ?? environment.TRACKING_TOKEN_SECRET_PREVIOUS,
      requireSigned,
      now,
    });
    if (!resolved.ok) {
      logRejectionOnce(logger, resolved.code);
      return;
    }

    const userAgent = boundedHeader(req.headers?.['user-agent'], 500);
    const ip = requestIp(req);
    const fingerprint = resolved.tracking_version === 'v1' ? [config.audience, req.query.t] : [
      config.audience, resolved.data.subscriber_id, resolved.data.post_id, ip, userAgent,
    ];
    const replayKey = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');
    if (!overrides.eventId && shouldSuppressReplay(replayKey, now)) return;
    const eventId = overrides.eventId ?? eventUuid(replayKey, now);
    const payload = {
      event_id: eventId,
      event_type: config.eventType,
      email: resolved.data.email,
      subscriber_id: resolved.data.subscriber_id,
      subscription_id: resolved.data.subscriber_id,
      distinct_id: resolved.data.subscriber_id,
      post_id: resolved.data.post_id,
      timestamp: new Date(now * 1000).toISOString(),
      user_agent: userAgent,
      ip_address: ip,
      ...(isIP(ip) && !/^(127\.|::1$|::ffff:127\.)/i.test(ip) ? { $ip: ip } : {}),
      tracking_version: resolved.tracking_version,
    };

    if (config.audience === 'pixel') {
      Object.assign(payload, classifyRequest(req.headers));
    } else {
      Object.assign(payload, {
        is_bot: true,
        bot_session_ip: payload.ip_address,
        bot_session_ua: userAgent,
      });
    }

    let body = payload;
    if (projectToken) {
      const { email, event_id, event_type, distinct_id, ...properties } = payload;
      body = {
        api_key: projectToken,
        event: `beehiiv.${event_type}`,
        distinct_id,
        uuid: event_id,
        // Keep PostHog's deduplication tuple identical across concurrent instances.
        timestamp: new Date((now - now % REPLAY_SUPPRESSION_SECONDS) * 1000).toISOString(),
        properties: {
          ...properties,
          email,
          $lib: 'newsletter-pixel',
          $insert_id: event_id,
          $set: { subscriber_id: distinct_id, subscription_id: distinct_id },
          ...(event_type === 'email_opened' ? { $set_once: {
            first_email_open: payload.timestamp,
            ...(payload.open_evidence === 'likely_reader' ? {
              first_confirmed_email_engagement_at: payload.timestamp,
              first_likely_email_open_at: payload.timestamp,
            } : {}),
          } } : {}),
          ...(!payload.$ip ? { $geoip_disable: true } : {}),
        },
      };
    }
    const deliveryPromise = deliverWebhook(webhookUrl, body, {
      fetchImpl: overrides.fetchImpl,
      logger,
      timeoutMs: overrides.timeoutMs,
      maxAttempts: overrides.maxAttempts,
      retryDelayMs: overrides.retryDelayMs,
      sleep: overrides.sleep,
    });
    const schedule = overrides.waitUntil ?? vercelWaitUntil;
    schedule(deliveryPromise);
  };
}
