# Newsletter Tracking Pixel

A small Vercel service that returns an email tracking pixel immediately and forwards open events to PostHog or another webhook.

## How a pixel identifies the reader

Two kinds of tracking URL are accepted:

- **Merge tags (the default).** The URL carries `email`, `subscriber_id` and `post_id`, filled in by the email provider's merge tags at send time, such as Beehiiv's `{{email}}`, `{{subscriber_id}}` and `{{resource_id}}` (Beehiiv's tag for the post's own id, sent as `post_id`). IDs are accepted as the provider sends them, with or without a prefix such as `post_`. A value the provider left unfilled (still containing `{{`) produces no event. A space in the email is read as the `+` of a plus-address, because merge tags are inserted without URL encoding. Anyone who knows the URL format can send a fake open; set `REQUIRE_SIGNED_TRACKING=true` to refuse these URLs.
- **Signed tokens (optional).** The URL carries `t`, an encrypted, authenticated token bound to either the pixel or bot-trap endpoint, with an expiry time. These need `TRACKING_TOKEN_SECRET`. Modified, expired, malformed or endpoint-swapped tokens still receive the transparent image but do not generate analytics events.

Webhook delivery runs through Vercel `waitUntil()`, checks HTTP status codes, times out slow requests, and retries bounded transient failures.

## Deploy

1. Deploy this repository to Vercel.
2. Configure these environment variables for the target environment:

   | Variable | Required | Description |
   |---|---:|---|
   | `POSTHOG_US_PROJECT_TOKEN` | For US PostHog direct capture | Project ingestion token, **not** a personal API key. When present, sends to the US Capture API only; no webhook call. |
   | `POSTHOG_WEBHOOK_URL` | Otherwise | HTTPS destination for webhook payloads |
   | `TRACKING_TOKEN_SECRET` | For signed tokens | At least 32 random bytes used to encrypt and authenticate tokens |
   | `TRACKING_TOKEN_SECRET_PREVIOUS` | No | Previous secret during a controlled rotation |
   | `REQUIRE_SIGNED_TRACKING` | No | `true` refuses merge-tag URLs and accepts only signed tokens |

3. Generate a secret without committing or printing it in logs:

   ```bash
   openssl rand -base64 32
   ```

4. Store the secret in Vercel-managed environment variables and redeploy.

Never reuse a secret that has appeared in source control.

## Generate tracking tokens

For a single token during local testing:

```bash
npm run token -- pixel alice@example.com subscriber-123 campaign-456 90
```

Arguments are:

```text
<pixel|bot> <email> <subscriber_id> <post_id> [ttl_days]
```

The token generator accepts provider identifiers as bounded opaque strings. Beehiiv UUIDs, Mailchimp identifiers, and ConvertKit numeric IDs are supported.

For newsletters, generate tokens upstream and populate provider custom fields such as `tracking_token` and `bot_tracking_token`. Newsletter templates must not attempt to calculate the token in the email client.

For a batch export, provide newline-delimited JSON records:

```bash
npm run token:batch -- 90 < recipients.ndjson > tokens.ndjson
```

Each input record requires `email`, `subscriber_id`, and `post_id`. Each output record preserves those fields and adds `tracking_token` and `bot_tracking_token` for import into provider custom fields. The command stops at the first invalid record and reports only its line number.

## Email integration

With merge tags (Beehiiv shown), placed last in the email and shown in email only:

```html
<img src="https://YOUR-DEPLOYMENT.vercel.app/api/pixel?email={{email}}&subscriber_id={{subscriber_id}}&post_id={{resource_id}}" width="1" height="1" alt="" style="display:block;border:0;opacity:0;" />
```

With signed tokens, pixel:

```html
<img src="https://YOUR-DEPLOYMENT.vercel.app/api/pixel?t={{tracking_token}}" width="1" height="1" alt="" style="display:block;border:0;opacity:0;" />
```

Bot-trap link:

```html
<a href="https://YOUR-DEPLOYMENT.vercel.app/api/bot-trap?t={{bot_tracking_token}}" style="display:none;visibility:hidden;width:0;height:0;overflow:hidden;position:absolute;">Verify subscription</a>
```

Generate pixel and bot tokens separately. A pixel token cannot be used on the bot endpoint.

### Provider contract

Before sending a campaign:

1. Export or obtain each recipient's email and provider subscriber ID.
2. Generate one `pixel` token and, if used, one `bot` token for the campaign/post ID.
3. Store the values in provider custom fields.
4. Reference the custom fields in the provider's HTML template syntax.
5. Send a provider test message and confirm one event in a nonproduction webhook destination.

The exact custom-field import and merge-tag syntax varies by provider. Token values use base64url and therefore do not contain query-string `+`, `&`, or `=` characters.

## Event payloads

For direct PostHog capture, `distinct_id` is the provider's subscription ID. `subscriber_id` and `subscription_id` are aliases; merge-tag URLs may use either name. Conflicting values or email-shaped IDs are rejected. Valid UUIDs with or without `sub_` use one lowercase bare UUID. Other provider IDs remain unchanged. Direct capture sends `properties.email`; unsigned pixel URLs are not authoritative for profile email. Set person email from the publication's subscriber lifecycle webhooks. The image fetcher's IP (which can belong to a mail proxy) is sent as `$ip` when available and not loopback.

In webhook mode the payload contains:

```json
{
  "event_id": "uuid",
  "event_type": "email_opened",
  "email": "alice@example.com",
  "subscriber_id": "subscriber-123",
  "post_id": "campaign-456",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "user_agent": "mail client user agent",
  "ip_address": "203.0.113.10",
  "tracking_version": "v1"
}
```

`tracking_version` is `v1` for a signed token and `legacy` for merge-tag values.

Pixel events also contain:

```json
{
  "client_family": "outlook_ios",
  "is_image_proxy": false,
  "image_proxy": null,
  "is_prefetch": false,
  "scanner_vendor": null,
  "suspicious_user_agent": false,
  "automation_confidence": "none",
  "known_proxy": null,
  "likely_spam_filter": false
}
```

Bot-trap events use `event_type: "bot_trap_triggered"` and include `is_bot`, `bot_session_ip`, and `bot_session_ua`.

### PostHog webhook mapping

Map all request properties that you intend to analyze. A complete mapping is:

```json
{
  "event": "{request.body.event_type}",
  "distinct_id": "{request.body.subscriber_id}",
  "$lib": "newsletter-pixel",
  "$set": {
    "email": "{request.body.email}",
    "subscriber_id": "{request.body.subscriber_id}"
  },
  "$insert_id": "{request.body.event_id}",
  "email": "{request.body.email}",
  "subscriber_id": "{request.body.subscriber_id}",
  "post_id": "{request.body.post_id}",
  "timestamp": "{request.body.timestamp}",
  "tracking_version": "{request.body.tracking_version}",
  "ip_address": "{request.body.ip_address}",
  "user_agent": "{request.body.user_agent}",
  "client_family": "{request.body.client_family}",
  "is_image_proxy": "{request.body.is_image_proxy}",
  "image_proxy": "{request.body.image_proxy}",
  "is_prefetch": "{request.body.is_prefetch}",
  "scanner_vendor": "{request.body.scanner_vendor}",
  "suspicious_user_agent": "{request.body.suspicious_user_agent}",
  "automation_confidence": "{request.body.automation_confidence}",
  "known_proxy": "{request.body.known_proxy}",
  "likely_spam_filter": "{request.body.likely_spam_filter}",
  "is_bot": "{request.body.is_bot}",
  "bot_session_ip": "{request.body.bot_session_ip}",
  "bot_session_ua": "{request.body.bot_session_ua}"
}
```

`open_evidence` distinguishes `automated`, `proxy`, `likely_reader` (a recognized direct mail client), and `unverified` (including generic WebKit and possible Apple privacy loads). None proves an open. `first_email_open` is the first raw fetch. PostHog sets `first_confirmed_email_engagement_at` once, on the first received `beehiiv.email_opened` with `open_evidence = 'likely_reader'`. It uses the unrounded UTC ISO 8601 timestamp, comparable to `signed_up_at`; no poll or click is required. `first_likely_email_open_at` remains a compatibility name for the same signal. For historical event-time analysis, take the minimum qualifying timestamp at or after signup rather than relying on arrival order.

`is_image_proxy` does not mean spam. Gmail and Yahoo proxy legitimate opens. `automation_confidence` is evidence, not certainty. Use explicit scanner or prefetch signals alongside campaign timing before suppressing engagement.

Within one warm instance the service suppresses repeated requests for 10 seconds: by token for signed links, or by endpoint, subscriber, post, IP and user agent for merge tags. Direct capture also assigns the same top-level event UUID and timestamp for matches in the same 10-second slot across instances. The unrounded time remains in `properties.timestamp`. Requests split across instances and a slot boundary can still produce two events. A generic webhook receiver must implement its own idempotency.

## Local development

```bash
npm install
cp .env.example .env.local
vercel dev
```

Create a token, then request:

```text
http://localhost:3000/api/pixel?t=TOKEN
```

Token commands automatically load the ignored `.env.local` file when it exists. You can instead export `TRACKING_TOKEN_SECRET` from an approved secret manager. Do not place the literal secret in a command that will be stored in shell history.

Run the complete local quality gate:

```bash
npm run check
npm audit --omit=dev
git diff --check
```

## Privacy and limitations

- The encrypted URL token prevents subscriber email addresses from appearing as plaintext in URLs.
- Both generic webhook and direct PostHog events contain subscriber email and fetcher IP address. Existing merge-tag links can still contain an email in the URL. Configure access, retention, consent, and deletion practices accordingly.
- Image proxies and privacy-focused mail clients limit the accuracy of open tracking.
- Do not treat a missing open as proof that a subscriber did not read an email.
- Do not permanently classify a subscriber as a bot based on one request.

## License

MIT. See [LICENSE](LICENSE).
