import { verifyTrackingToken } from './tracking-token.js';

const MERGE_TAG_PATTERN = /{{|}}|\*\||\|\*|<%|%>/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

export function isValidEmail(email) {
  return typeof email === 'string'
    && email.length <= 320
    && !CONTROL_PATTERN.test(email)
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    && !MERGE_TAG_PATTERN.test(email);
}

export function isValidIdentifier(value) {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= 128
    && !CONTROL_PATTERN.test(value)
    && !MERGE_TAG_PATTERN.test(value);
}

// A merge tag is usually inserted without URL encoding, so the "+" of a
// plus-address arrives as a space. An email address never contains a space.
function restorePlus(email) {
  return email.replace(/ /g, '+');
}

function isSingleString(value) {
  return typeof value === 'string';
}

function validateFields(data) {
  if (!isValidEmail(data.email)) return { ok: false, code: 'invalid_email' };
  if (!isValidIdentifier(data.subscriber_id) || data.subscriber_id.includes('@')) return { ok: false, code: 'invalid_subscriber_id' };
  if (!isValidIdentifier(data.post_id)) return { ok: false, code: 'invalid_post_id' };
  const uuid = /^(?:sub_)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(data.subscriber_id);
  return { ok: true, data: { ...data, subscriber_id: uuid ? uuid[1].toLowerCase() : data.subscriber_id } };
}

export function resolveRequestData(query, audience, options) {
  const token = query?.t;
  if (isSingleString(token)) {
    if (!options.secret) return { ok: false, code: 'signing_not_configured' };
    try {
      const payload = verifyTrackingToken(token, {
        secret: options.secret,
        previousSecret: options.previousSecret,
        audience,
        now: options.now,
      });
      const validation = validateFields({
        email: payload.email,
        subscriber_id: payload.subscriber_id,
        post_id: payload.post_id,
      });
      return validation.ok
        ? { ...validation, tracking_version: 'v1' }
        : validation;
    } catch (error) {
      return { ok: false, code: error.code ?? 'invalid_token' };
    }
  }
  if (token !== undefined) return { ok: false, code: 'invalid_token' };

  // Values filled in by the provider's merge tags, sent as plain parameters.
  if (options.requireSigned) return { ok: false, code: 'unsigned_tracking_disabled' };
  const { email, subscription_id, subscriber_id: legacyId, post_id } = query ?? {};
  if (subscription_id !== undefined && legacyId !== undefined && subscription_id !== legacyId) {
    return { ok: false, code: 'conflicting_subscription_ids' };
  }
  const subscriber_id = subscription_id ?? legacyId;
  if (![email, subscriber_id, post_id].every(isSingleString)) {
    return { ok: false, code: 'invalid_legacy_parameters' };
  }
  const validation = validateFields({
    email: restorePlus(email.trim()),
    subscriber_id: subscriber_id.trim(),
    post_id: post_id.trim(),
  });
  return validation.ok
    ? { ...validation, tracking_version: 'legacy' }
    : validation;
}
