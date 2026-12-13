# PixelWarden — Production Deployment & Release Verification Guide ($0, No Credit Card)

> **Runtime Requirement:** PixelWarden is a dynamic Next.js 15 App Router server application using Node.js 22 runtime features (`node:crypto`, `node:dns`, and `node:sqlite` in local preview). Deploy it on a **full Node.js 22 runtime host** — do **not** push directly to plain static/edge-only Cloudflare Pages without an OpenNext (`@opennextjs/cloudflare`) build adapter.

## Step 1: Supabase Cloud Postgres, Storage & Strict RLS ($0, No Card)
1. Create a free project at `https://supabase.com` (no credit card required).
2. Open **SQL Editor** and run `supabase/schema.sql` (for fresh deployments) OR `supabase/migrations/20261212_002_security_billing_hardening.sql` (idempotent additive migration for existing deployments).
3. Copy `Project URL`, `anon public` key, and `service_role` key into your deployment environment variables (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`).
4. **Verify PostgREST RLS isolation** before launch:
   - Anon `GET /rest/v1/scans` returns `[]` (never leaks `requester_ip`, `user_id`, or `store_id`).
   - Anon/authenticated `POST /rest/v1/scans` is rejected by RLS (writes are `service_role`-only).

## Step 2: Enable "Continue with Google" & Password Recovery ($0, No Card)
1. In **Supabase Dashboard > Authentication > URL Configuration**, set **Site URL** to your live HTTPS URL and add `https://<your-live-url>/auth/callback` to Redirect URLs.
2. Password recovery emails automatically redirect through `/auth/callback?next=/reset-password` to the dedicated `/reset-password` screen.
3. Optional Google OAuth: create an OAuth Web Client ID in Google Cloud Console (no card needed) with callback `https://<your-project>.supabase.co/auth/v1/callback`, and enable Google in Supabase Auth Providers.

## Step 3: Brevo Transactional Emails ($0, 300/day, No Card)
1. Sign up free at `https://brevo.com`, verify your sender email, and create an API key.
2. Set `BREVO_API_KEY` and `MAIL_SENDER_EMAIL` in production env vars.
3. Alert deduplication commits only after Brevo returns HTTP 2xx — missing/failed email delivery never silently suppresses incidents.

## Step 4: Razorpay International USD Billing & Webhooks
1. Set `NEXT_PUBLIC_RAZORPAY_STARTER_LINK` ($49/mo), `NEXT_PUBLIC_RAZORPAY_AGENCY_LINK` ($99/mo founding rate), and `NEXT_PUBLIC_RAZORPAY_SCALE_LINK` ($299/mo).
2. In Razorpay Dashboard > **Webhooks**, subscribe to `payment.captured`, `subscription.charged`, `payment_link.paid`, `subscription.cancelled`, `subscription.halted`, `payment.failed`, and `refund.processed` pointing to `https://<your-live-url>/api/webhooks/razorpay` with `RAZORPAY_WEBHOOK_SECRET`.
3. Server-owned `billing_checkouts` + `billing_events` enforce exact `USD` currency, exact minimum tier pricing, transactional replay idempotency, and automatic cancellation/refund revocation.

## Step 5: Deploy on a Full Node.js 22 Commercial-Legal Host ($0, No Card)
Pick any real Node.js 22 container/web host (commercial-legal at `$0` pre-revenue):
- **Option A — Render Free Web Service ($0, no credit card, commercial-legal on Hobby workspace):** Connect your private GitHub repo, set Root Directory `app`, Build Command `npm ci && npm run build`, Start Command `npm run start`, Node `>=22.13` (`NODE_VERSION=22.14.0`). *(Free tier spins down after 15 min idle; upgrade to `$7/mo` Starter after Customer #1 for always-on.)*
- **Option B — Azure for Students ($100 free credit, no card required with `.edu` email):** Deploy `app/` via Azure App Service (Linux, Node 22 LTS) with `npm ci && npm run build` and start command `npm run start`.
- **Option C — Self-hosted / VPS ($5/mo Hetzner / DigitalOcean after Customer #1):** Run `npm run start` behind Caddy HTTPS.
- *(If targeting Cloudflare Workers specifically, install and configure `@opennextjs/cloudflare` first and verify a clean `opennextjs-cloudflare build` before going live.)*

Set `NEXT_PUBLIC_APP_URL=https://<your-live-url>` in all environments.

## Step 6: Activate Hourly Batched Remote Chromium Monitoring ($0, GitHub Actions)
1. Generate a 64-char hex secret for `SCANNER_WEBHOOK_SECRET` and set it in BOTH your app env vars AND GitHub Repo **Settings > Secrets and variables > Actions**.
2. Add `PIXELWARDEN_APP_URL` (`https://<your-live-url>`) to GitHub Actions Secrets.
3. Add `GITHUB_REPO` (`owner/repo`) and `GITHUB_ACTIONS_TOKEN` (fine-grained PAT with `Actions: Read and write`) to your app env vars.
4. Root `.github/workflows/pixelwarden-scanner.yml` runs every hour (`0 * * * *`), calls `/api/cron/due-stores`, scans due stores in 3-store concurrent Chromium mini-batches (`6h` Scale · `12h` Agency · `24h` Starter + 1h automatic failure retries), streams signed results + Proof Card PNGs to Supabase Storage (`pixelwarden-proofs`), and exits nonzero if any scan fails.
