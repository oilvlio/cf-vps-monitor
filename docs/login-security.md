# Login and stored credentials

## Administrator recovery

If you forget the administrator name or password, open the recovery entry on the
login page and enter the `SUPABASE_SECRET_KEY` used by the current deployment.
Use the project's Secret key, not its Publishable key or an account Access Token.
Follow the page to reset the sole administrator. The key is checked for this
request and is not saved. Recovery is available even when login Turnstile is
misconfigured. Implementation: [public.ts](../worker/src/routes/public.ts).

## Optional Turnstile

In **General settings → Login protection**, enter a Cloudflare Turnstile Site
Key and Secret Key, then enable Turnstile. Register every login hostname in the
Cloudflare widget configuration. The feature is disabled by default.

Login retains a source-IP limit (IPv6 addresses share a /64). There is no global
username lockout. Turnstile is checked on the server before password verification,
including the `login` action and the request hostname. Missing, expired, replayed,
invalid or unavailable verification fails closed. MFA remains a separate step.
The database-key administrator recovery flow remains available if the widget is
misconfigured; it is not an ordinary login bypass.

## Credential storage and deployment

Before deploying, generate a random `SETTINGS_ENCRYPTION_KEY` of at least 32
bytes and store it as a Cloudflare Worker secret. Keep it stable and retain it
in your secret manager: losing or changing it makes encrypted credentials
unreadable. Do not put it in Worker vars or source control. Workers Builds may
upload it from a secret build variable using Wrangler's temporary secrets file,
which the deploy script removes afterwards. Deploy matching Worker, frontend
and migrations together. The Agent credential
migration hashes legacy plaintext using SHA-256 and clears the plaintext column.
Existing agents keep their credentials. New and rotated credentials are returned
once; the install endpoint cannot retrieve them afterwards. Explicit rotation
requires updating the installed agent.

Notification credentials and the Turnstile Secret Key are AES-256-GCM encrypted
before settings writes, with randomized nonces and setting-name authenticated
data. Keys derive from `SETTINGS_ENCRYPTION_KEY` with a settings-specific HKDF
domain, separate from MFA and JWT signing.

Legacy notification plaintext is encrypted when read through the Worker, using
a compare-and-swap update so concurrent edits are not overwritten. Open the full
administrator settings after setting `SETTINGS_ENCRYPTION_KEY` to migrate
existing notification values. Without the key, reads remain available but
migration is deferred. Rows not yet read are not claimed to have been migrated.
Database migrations alone cannot encrypt these values because the database does
not hold the Worker encryption key. Decryption failures are rejected, never
used as transport values.
