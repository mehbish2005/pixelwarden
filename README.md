# PixelWarden

External zero-install headless Chromium pixel & analytics QA monitoring built for Shopify & ecommerce agencies (*Find it · Explain it · Prove the fix*).

## Repository Layout
- `app/` — Next.js 15 App Router web application (Node.js 22, Tailwind CSS v4, Supabase Auth/Postgres/Storage, Brevo email alerts, Razorpay International USD billing)
- `scanner/` — Playwright Chromium 4-stage funnel telemetry scanner (`ci-runner.mjs`, `scan.mjs`, `parsers.mjs`)
- `.github/workflows/pixelwarden-scanner.yml` — On-demand audit dispatch + hourly batched concurrent monitoring runner (`6h` Scale · `12h` Agency · `24h` Starter)

## Local Development
```bash
cd app
npm ci
npm run dev
```
Without cloud credentials configured in `app/.env.local`, PixelWarden runs in isolated local preview mode backed by SQLite (`app/.data/`) and local Playwright Chromium.

## Production Deployment
See [`app/DEPLOYMENT_GUIDE.md`](app/DEPLOYMENT_GUIDE.md) for Supabase schema/RLS setup, Brevo alerts, Razorpay USD webhooks, full Node.js 22 hosting, and GitHub Actions scanner secrets.
