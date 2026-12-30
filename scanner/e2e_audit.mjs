/**
 * PixelWarden Enterprise Real-Chromium E2E Fixture Audit
 * Spins up an isolated local HTTP fixture server simulating 7 real-world & planted-fault
 * storefront scenarios and executes `scanDomain()` in real headless Chromium against every one.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { buildProofCardHtml, scanDomain } from "./scan.mjs";
import { evaluateResultCoverage } from "./parsers.mjs";

const CHROME_PATH =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
  (existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : undefined);

function startFixtureServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, port });
    });
  });
}

async function launchBrowser() {
  try {
    return await chromium.launch({
      headless: true,
      ...(CHROME_PATH ? { executablePath: CHROME_PATH } : {}),
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
  } catch {
    return await chromium.launch({
      headless: true,
      args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"],
    });
  }
}

test("Enterprise Real-Chromium E2E Audit: 34 production & planted-fault storefront fixtures", { timeout: 540_000 }, async (t) => {
  const browser = await launchBrowser();

  try {
    // -------------------------------------------------------------------------
    // FIXTURE 1: Shopify /cart/add.js 200 + Delayed 5.8s GA4 batch + Custom /pw-metrics collector + Checkout
    // -------------------------------------------------------------------------
    await t.test("1. Shopify /cart/add.js 200 + delayed 5.8s GA4 add_to_cart + custom collector path + checkout reached", async () => {
      let cartCount = 0;
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/pw-metrics") {
          res.writeHead(204, { "Access-Control-Allow-Origin": "*" });
          res.end();
          return;
        }
        if (u.pathname === "/cart.js") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ item_count: cartCount, items: cartCount ? [{ id: 1, quantity: cartCount }] : [] }));
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          cartCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 99123, variant_id: 99123, quantity: 1, title: "Espresso Kettle" }));
          return;
        }
        if (u.pathname === "/checkouts/cn/test-session") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <form action="/checkouts/cn/test-session">
                <input type="email" autocomplete="email" name="checkout[email]" />
                <input type="text" autocomplete="shipping street-address" name="checkout[shipping_address][address1]" />
                <button type="submit">Continue to shipping</button>
              </form>
            </main>
            <script>
              fetch('/pw-metrics?v=2&tid=G-SHOPOK1234&en=begin_checkout&epn.value=195.00&cu=USD&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/espresso-kettle") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Espresso Kettle</title></head><body>
            <script>window.Shopify = { shop: 'demo.myshopify.com' }; window.dataLayer = [];</script>
            <main>
              <h1>Espresso Kettle — $195.00</h1>
              <form action="/cart/add" id="atc-form">
                <button type="submit" name="add">Add to Cart</button>
              </form>
              <div id="drawer" style="display:none;">
                <a href="/checkouts/cn/test-session">Proceed to Checkout</a>
              </div>
            </main>
            <script>
              fetch('/pw-metrics?v=2&tid=G-SHOPOK1234&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/pw-metrics?v=2&tid=G-SHOPOK1234&en=view_item&epn.value=195.00&cu=USD&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('atc-form').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ id: 99123, quantity: 1 }) });
                document.getElementById('drawer').style.display = 'block';
                window.dataLayer.push({ event: 'add_to_cart', ecommerce: { value: 195, currency: 'USD' } });
                // Simulate delayed 5.8s GA4 batch flush timer
                setTimeout(() => {
                  fetch('/pw-metrics?v=2&tid=G-SHOPOK1234&en=add_to_cart&epn.value=195.00&cu=USD&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
                }, 5800);
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><head><title>Demo Shopify Store</title></head><body>
          <script>window.Shopify = { shop: 'demo.myshopify.com' };</script>
          <main><a href="/products/espresso-kettle">Espresso Kettle $195.00</a></main>
          <script>
            fetch('/pw-metrics?v=2&tid=G-SHOPOK1234&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
          </script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture1", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.status, "OK");
        assert.equal(res.detectedPlatform, "Shopify");
        assert.equal(res.productFound, true);
        assert.equal(res.atcConfirmed, true, `Expected /cart/add.js confirmed, got ${res.atcMethod}`);
        assert.ok(res.atcMethod.includes("/cart/add.js") || res.atcMethod.includes("cart_delta"));
        assert.equal(res.checkoutConfirmed, true);
        assert.equal(res.criticalBugCount, 0, `Expected 0 critical bugs, got: ${JSON.stringify(res.criticalBugs)}`);
        assert.ok(res.ga4Ids.includes("G-SHOPOK1234"));
        assert.ok(res.eventMatrix.some((r) => r.stage === "add_to_cart" && r.expectedEvent === "add_to_cart" && r.status === "verified"));
        assert.ok(res.eventMatrix.some((r) => r.stage === "checkout" && r.expectedEvent === "begin_checkout" && r.status === "verified"));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 2: GraphQL 200 with userErrors ("Out of stock") and cart: null -> MUST REJECT cart confirmation!
    // -------------------------------------------------------------------------
    await t.test("2. GraphQL HTTP 200 with userErrors & cart:null is REJECTED and never falsely confirms cart", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/api/2024-07/graphql.json" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            data: {
              cartLinesAdd: {
                cart: null,
                userErrors: [{ field: ["lines"], message: "Out of stock" }],
              },
            },
          }));
          return;
        }
        if (u.pathname === "/products/limited-drop") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'headless.myshopify.com' };</script>
            <main>
              <h1>Limited Drop — $88.00</h1>
              <button id="btn-atc" class="add-to-cart">Add to Cart</button>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-GQLERR1234&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('btn-atc').addEventListener('click', () => {
                fetch('/api/2024-07/graphql.json', {
                  method: 'POST',
                  headers: {'Content-Type': 'application/json'},
                  body: JSON.stringify({ query: 'mutation cartLinesAdd($cartId: ID!) { cartLinesAdd(cartId: $cartId) { cart { id } userErrors { message } } }' })
                });
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'headless.myshopify.com' };</script>
          <main><a href="/products/limited-drop">Limited Drop $88.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-GQLERR1234&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture2", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, false, "GraphQL userErrors out-of-stock MUST NOT confirm cart");
        assert.match(res.atcMethod, /rejected:.*Out of stock/i);
        assert.equal(res.checkoutConfirmed, false);
        assert.ok(res.eventMatrix.some((r) => r.stage === "add_to_cart" && r.status === "not_tested"));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 3: First-party sGTM Collector returning HTTP 502 for every GA4 event
    // -------------------------------------------------------------------------
    await t.test("3. First-party collector returning HTTP 502 flags COLLECTOR_HTTP_ERROR and reports 0 accepted GA4 hits", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("Bad Gateway");
          return;
        }
        if (u.pathname === "/pricing") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body><h1>Pricing</h1>
            <script>fetch('/g/collect?v=2&tid=G-SGTM502999&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body><nav><a href="/pricing">Pricing</a></nav>
          <script>fetch('/g/collect?v=2&tid=G-SGTM502999&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture3", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.ga4HitCount, 0, "HTTP 502 beacons must NOT count as accepted GA4 hits");
        assert.ok(res.failedCollectorHitCount >= 2, "Expected failedCollectorHitCount >= 2");
        assert.ok(res.criticalBugs.some((b) => b.code === "COLLECTOR_HTTP_ERROR" && b.pixelId === "G-SGTM502999"));
        assert.ok(res.eventMatrix.some((r) => r.pixelId === "G-SGTM502999" && r.status === "failed" && r.httpStatus === 502));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 4: German EU Store — 2 GA4 Properties (Prop A grants & replays, Prop B stuck denied) + CMP
    // -------------------------------------------------------------------------
    await t.test("4. German EU Consent Mode v2: Prop A denied->granted replay NOT duplicated; Prop B stuck denied CAUGHT", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/about") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body><h1>Über uns</h1>
            <script>fetch('/g/collect?v=2&tid=G-PROPA11111&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <nav><a href="/about">Über uns</a></nav>
          <div id="cmp"><button id="accept-de">Alle akzeptieren</button></div>
          <script>
            // Pre-consent denied pings for both properties
            fetch('/g/collect?v=2&tid=G-PROPA11111&en=page_view&gcd=13p3p3p3p5&dl=' + encodeURIComponent(location.href));
            fetch('/g/collect?v=2&tid=G-PROPB22222&en=page_view&gcd=13p3p3p3p5&dl=' + encodeURIComponent(location.href));
            document.getElementById('accept-de').addEventListener('click', () => {
              document.getElementById('cmp').style.display = 'none';
              // Prop A properly flips to granted (r) and replays page_view
              fetch('/g/collect?v=2&tid=G-PROPA11111&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              // Prop B remains STUCK in denied (p)
              fetch('/g/collect?v=2&tid=G-PROPB22222&en=page_view&gcd=13p3p3p3p5&dl=' + encodeURIComponent(location.href));
            });
          </script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture4", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.ok(res.consentAccepted.includes("Alle akzeptieren"));
        assert.ok(
          res.criticalBugs.some((b) => b.code === "GA4_CONSENT_STUCK_DENIED" && b.pixelId === "G-PROPB22222"),
          "Prop B stuck denied MUST be caught even though Prop A granted consent"
        );
        assert.ok(
          !res.criticalBugs.some((b) => b.code === "GA4_DUPLICATE_PAGEVIEW" && b.pixelId === "G-PROPA11111"),
          "Prop A denied->granted replay MUST NOT be flagged as duplicate page_view"
        );
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 5: Shopify Draft Theme Preview URL preserves ?preview_theme_id=... across funnel
    // -------------------------------------------------------------------------
    await t.test("5. Shopify Draft Theme Preview URL preserves preview_theme_id across product navigation", async () => {
      const seenPreviewIds = [];
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.searchParams.get("preview_theme_id")) {
          seenPreviewIds.push(`${u.pathname}:${u.searchParams.get("preview_theme_id")}`);
        }
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 55, quantity: 1 }));
          return;
        }
        if (u.pathname === "/products/draft-hoodie") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'draft.myshopify.com' };</script>
            <main><button class="add-to-cart" id="atc">Add to Cart</button></main>
            <script>
              fetch('/g/collect?v=2&tid=G-DRAFT12345&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('atc').addEventListener('click', () => {
                fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-DRAFT12345&en=add_to_cart&epn.value=65&cu=USD&gcd=13r3r3r3r5');
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'draft.myshopify.com' };</script>
          <main><a href="/products/draft-hoodie">Draft Hoodie $65.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-DRAFT12345&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/?preview_theme_id=987654321`, notes: "fixture5", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.isPreviewUrl, true);
        assert.ok(res.previewCoverageNote.includes("expire after 2 days"));
        assert.ok(res.productUrl.includes("preview_theme_id=987654321"));
        assert.ok(seenPreviewIds.includes("/products/draft-hoodie:987654321"));
        assert.equal(res.atcConfirmed, true);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 6: Non-Ecommerce SaaS / Website Mode (clean multi-page audit)
    // -------------------------------------------------------------------------
    await t.test("6. Non-ecommerce SaaS site runs clean Website multi-page audit with 0 false ecommerce defects", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/pricing") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body><h1>Enterprise Plans</h1>
            <script>fetch('/g/collect?v=2&tid=G-SAAS123456&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <header><nav><a href="/pricing">Pricing</a></nav></header>
          <main><h1>B2B Analytics Platform</h1><p>Book a demo today.</p></main>
          <script>fetch('/g/collect?v=2&tid=G-SAAS123456&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture6", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.siteType, "website");
        assert.equal(res.secondaryPageVerified, true);
        assert.equal(res.criticalBugCount, 0);
        assert.equal(res.ga4HitCount, 2);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 7: Multi-Property GA4 Masking Prevention (Prop B fires add_to_cart, Prop A stays silent)
    // -------------------------------------------------------------------------
    await t.test("7. Multi-property GA4 funnel check: Property B firing add_to_cart does NOT mask Property A missing it", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 77, quantity: 1 }));
          return;
        }
        if (u.pathname === "/products/mug") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'multi.myshopify.com' };</script>
            <main><button class="add-to-cart" id="atc">Add to Cart</button></main>
            <script>
              fetch('/g/collect?v=2&tid=G-PROPA11111&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-PROPB22222&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('atc').addEventListener('click', () => {
                fetch('/cart/add.js', { method: 'POST', body: '{}' });
                // Only Prop B emits add_to_cart; Prop A stays silent!
                fetch('/g/collect?v=2&tid=G-PROPB22222&en=add_to_cart&epn.value=28&cu=USD&gcd=13r3r3r3r5');
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'multi.myshopify.com' };</script>
          <main><a href="/products/mug">Ceramic Mug $28.00</a></main>
          <script>
            fetch('/g/collect?v=2&tid=G-PROPA11111&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
            fetch('/g/collect?v=2&tid=G-PROPB22222&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
          </script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture7", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.ok(
          res.warnings.some((w) => w.code === "GA4_ADD_TO_CART_NOT_FIRING" && w.pixelId === "G-PROPA11111"),
          "Prop A missing add_to_cart MUST be flagged individually"
        );
        assert.ok(
          !res.warnings.some((w) => w.code === "GA4_ADD_TO_CART_NOT_FIRING" && w.pixelId === "G-PROPB22222"),
          "Prop B fired add_to_cart cleanly and MUST NOT be flagged"
        );
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 8: False Checkout Confirmation Fault (begin_checkout fires on product page, browser NEVER navigates to checkout!)
    // -------------------------------------------------------------------------
    await t.test("8. Seeded fault: begin_checkout fired on product page WITHOUT checkout load MUST NOT confirm checkout", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 88, quantity: 1 }));
          return;
        }
        if (u.pathname === "/products/stalled-checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'stall.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <button id="co-btn" name="checkout" style="display:none;">Checkout</button>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-STALL1234&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-STALL1234&en=add_to_cart&epn.value=55&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-btn').style.display = 'inline-block';
              });
              document.getElementById('co-btn').addEventListener('click', () => {
                // Fires begin_checkout tag on click, but checkout NEVER opens (stays on product page!)
                fetch('/g/collect?v=2&tid=G-STALL1234&en=begin_checkout&epn.value=55&cu=USD&gcd=13r3r3r3r5');
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'stall.myshopify.com' };</script>
          <main><a href="/products/stalled-checkout">Stalled Product $55.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-STALL1234&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture8", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "Checkout MUST stay false when browser remained on product page!");
        assert.equal(res.checkoutBeaconObserved, true);
        assert.ok(res.eventMatrix.some((r) => r.stage === "checkout" && r.status === "not_tested"));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 9: Delayed Duplicate Catch (+2.5s second add_to_cart hit) + Fast Clean Timing Benchmark
    // -------------------------------------------------------------------------
    await t.test("9. Seeded fault: fast cart wakeup STILL catches a +2.5s delayed duplicate add_to_cart hit", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 91, quantity: 1 }));
          return;
        }
        if (u.pathname === "/products/delayed-dup") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'dup.myshopify.com' };</script>
            <main><form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form></main>
            <script>
              fetch('/g/collect?v=2&tid=G-DUP250000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-DUP250000&en=add_to_cart&epn.value=42&cu=USD&gcd=13r3r3r3r5');
                // Second duplicate fires 2,500ms after the first hit!
                setTimeout(() => {
                  fetch('/g/collect?v=2&tid=G-DUP250000&en=add_to_cart&epn.value=42&cu=USD&gcd=13r3r3r3r5');
                }, 2500);
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'dup.myshopify.com' };</script>
          <main><a href="/products/delayed-dup">Delayed Dup $42.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-DUP250000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture9", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.ok(
          res.criticalBugs.some((b) => b.code === "GA4_DUPLICATE_ADD_TO_CART" && b.pixelId === "G-DUP250000"),
          "Fast wakeup MUST still catch a duplicate add_to_cart firing +2.5s after the first hit!"
        );
        assert.ok(res.timingMs && typeof res.timingMs.totalBrowserMs === "number");
        assert.ok(res.timingMs.firstEvidenceMs !== null);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 10 (P0): /checkout returns HTTP 404 -> MUST NOT confirm checkout!
    // -------------------------------------------------------------------------
    await t.test("10. Seeded P0 fault: /checkout returning HTTP 404 MUST keep checkoutConfirmed=false and record checkoutHttpStatus=404", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 101, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(404, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>404 Not Found</title></head><body><h1>404 Page Not Found</h1></body></html>`);
          return;
        }
        if (u.pathname === "/products/broken-checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'co404.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-CO4040000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-CO4040000&en=add_to_cart&epn.value=75&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'co404.myshopify.com' };</script>
          <main><a href="/products/broken-checkout">Broken Checkout $75.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-CO4040000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture10", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "/checkout HTTP 404 MUST NEVER confirm checkout");
        assert.equal(res.checkoutHttpStatus, 404);
        assert.match(res.checkoutMethod, /HTTP 404/i);
        assert.ok(res.eventMatrix.some((r) => r.stage === "checkout" && r.status === "not_tested" && r.httpStatus === 404));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 11 (P0): Collector HTTP 302 redirect (without terminal 2xx vs with terminal 204)
    // -------------------------------------------------------------------------
    await t.test("11. Seeded P0 fault: Collector HTTP 302 stays attempted without terminal 2xx, and becomes verified on 302->204 without double counting", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          const tid = u.searchParams.get("tid");
          if (tid === "G-REDIR302A") {
            // Bare HTTP 302 with NO Location (browser cannot reach a terminal 2xx)
            res.writeHead(302);
            res.end();
            return;
          }
          if (tid === "G-REDIR204B") {
            // HTTP 302 redirecting to terminal HTTP 204
            res.writeHead(302, { Location: "/collect-terminal-ok" });
            res.end();
            return;
          }
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/collect-terminal-ok") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/about") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body><h1>About</h1></body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <nav><a href="/about">About</a></nav>
          <script>
            fetch('/g/collect?v=2&tid=G-REDIR302A&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
            fetch('/g/collect?v=2&tid=G-REDIR204B&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
          </script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture11", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        const row302 = res.eventMatrix.find((r) => r.stage === "homepage" && r.pixelId === "G-REDIR302A");
        const row204 = res.eventMatrix.find((r) => r.stage === "homepage" && r.pixelId === "G-REDIR204B");
        assert.equal(row302?.status, "attempted", "Bare 302 redirect MUST stay attempted (never verified)");
        assert.equal(row302?.httpStatus, 302);
        assert.equal(row204?.status, "verified", "302->204 redirect MUST resolve to verified");
        assert.equal(row204?.httpStatus, 204);
        assert.equal(res.ga4HitCount, 1, "Only the terminal 204 hit should count as accepted (and never double-counted)");
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 12 (P0): Product-page page_view MUST NOT verify missing Homepage page_view
    // -------------------------------------------------------------------------
    await t.test("12. Seeded P0 fault: Product-page page_view MUST NOT satisfy Homepage page_view row when homepage fired 0 hits", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/products/scoped-sku") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'scope.myshopify.com' };</script>
            <main><h1>Scoped SKU $50</h1></main>
            <script>
              fetch('/g/collect?v=2&tid=G-HOME00000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-HOME00000&en=view_item&epn.value=50&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        // Homepage fires ZERO page_view beacons!
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'scope.myshopify.com' };</script>
          <main><a href="/products/scoped-sku">Scoped SKU $50.00</a></main>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture12", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        const homeRow = res.eventMatrix.find((r) => r.stage === "homepage" && r.pixelId === "G-HOME00000");
        const prodRow = res.eventMatrix.find((r) => r.stage === "product_page" && r.pixelId === "G-HOME00000");
        assert.equal(homeRow?.status, "missing", "Homepage row MUST stay missing when page_view only fired on product page");
        assert.equal(prodRow?.status, "verified");
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 13 (P1): +4.0s delayed duplicate add_to_cart hit MUST be caught
    // -------------------------------------------------------------------------
    await t.test("13. Seeded P1 fault: Cart duplicate hold catches a +4.0s delayed duplicate add_to_cart hit", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 131, quantity: 1 }));
          return;
        }
        if (u.pathname === "/products/dup-4s") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'dup4s.myshopify.com' };</script>
            <main><form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form></main>
            <script>
              fetch('/g/collect?v=2&tid=G-DUP400000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-DUP400000&en=add_to_cart&epn.value=42&cu=USD&gcd=13r3r3r3r5');
                setTimeout(() => {
                  fetch('/g/collect?v=2&tid=G-DUP400000&en=add_to_cart&epn.value=42&cu=USD&gcd=13r3r3r3r5');
                }, 4000);
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'dup4s.myshopify.com' };</script>
          <main><a href="/products/dup-4s">Dup 4s $42.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-DUP400000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture13", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.ok(
          res.criticalBugs.some((b) => b.code === "GA4_DUPLICATE_ADD_TO_CART" && b.pixelId === "G-DUP400000"),
          "Scanner MUST catch +4.0s delayed duplicate add_to_cart hit"
        );
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 14 (P1): +3.0s delayed checkout begin_checkout hit MUST be caught
    // -------------------------------------------------------------------------
    await t.test("14. Seeded P1 timing: Checkout observation window catches a +3.0s delayed begin_checkout hit cleanly", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 141, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkouts/c/delayed-3s") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <form action="/checkouts/c/delayed-3s"><input type="email" autocomplete="email" name="checkout[email]" /><input autocomplete="shipping street-address" /></form>
            </main>
            <script>
              setTimeout(() => {
                fetch('/g/collect?v=2&tid=G-CO3000000&en=begin_checkout&epn.value=120&cu=USD&gcd=13r3r3r3r5');
              }, 3000);
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/co-3s") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'co3s.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkouts/c/delayed-3s" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-CO3000000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-CO3000000&en=add_to_cart&epn.value=120&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'co3s.myshopify.com' };</script>
          <main><a href="/products/co-3s">Delayed Checkout $120.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-CO3000000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture14", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.checkoutConfirmed, true);
        const coRow = res.eventMatrix.find((r) => r.stage === "checkout" && r.pixelId === "G-CO3000000");
        assert.equal(coRow?.status, "verified", "+3.0s delayed begin_checkout hit MUST be captured and verified");
        assert.equal(res.warnings.some((w) => w.code === "GA4_BEGIN_CHECKOUT_NOT_FIRING"), false);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 15 (P1): 1.4s delayed post-accept consent update on 2nd GA4 property
    // -------------------------------------------------------------------------
    await t.test("15. Seeded P1 timing: Post-CMP wait captures 1.4s delayed consent update on second GA4 property with 0 false positives", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/about") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body><h1>About</h1>
            <script>
              fetch('/g/collect?v=2&tid=G-CMPFAST111&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-CMPSLOW222&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <nav><a href="/about">About</a></nav>
          <div id="cmp"><button id="accept-all">Accept All</button></div>
          <script>
            fetch('/g/collect?v=2&tid=G-CMPFAST111&en=page_view&gcd=13p3p3p3p5&dl=' + encodeURIComponent(location.href));
            fetch('/g/collect?v=2&tid=G-CMPSLOW222&en=page_view&gcd=13p3p3p3p5&dl=' + encodeURIComponent(location.href));
            document.getElementById('accept-all').addEventListener('click', () => {
              document.getElementById('cmp').style.display = 'none';
              // Prop 1 updates immediately (80ms)
              setTimeout(() => {
                fetch('/g/collect?v=2&tid=G-CMPFAST111&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              }, 80);
              // Prop 2 updates 1,400ms after accept!
              setTimeout(() => {
                fetch('/g/collect?v=2&tid=G-CMPSLOW222&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              }, 1400);
            });
          </script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture15", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.ok(res.consentAccepted.includes("Accept All"));
        assert.equal(
          res.criticalBugs.some((b) => b.code === "GA4_CONSENT_NO_POST_ACCEPT_UPDATE"),
          false,
          `1.4s delayed post-accept update on Prop 2 MUST NOT trigger GA4_CONSENT_NO_POST_ACCEPT_UPDATE; got: ${JSON.stringify(res.criticalBugs)}`
        );
        assert.equal(res.criticalBugCount, 0);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 16 (P1): GA4 view_item arriving +2.2s after product load MUST stay attributed to product_page (verified!)
    // -------------------------------------------------------------------------
    await t.test("16. Seeded P1 timing: Delayed +2.2s GA4 view_item stays attributed to product_page and verifies cleanly", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 161, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkouts/c/prod2200") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <main id="checkout-main"><h1>Checkout</h1><form><input type="email" name="checkout[email]" /><input autocomplete="shipping street-address" /></form></main>
            <script>fetch('/g/collect?v=2&tid=G-PROD22000&en=begin_checkout&epn.value=99&cu=USD&gcd=13r3r3r3r5');</script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/delayed-view") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'prod2200.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkouts/c/prod2200" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              // Immediate page_view, then delayed +2.2s view_item!
              fetch('/g/collect?v=2&tid=G-PROD22000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              setTimeout(() => {
                fetch('/g/collect?v=2&tid=G-PROD22000&en=view_item&epn.value=99&cu=USD&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              }, 2200);
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-PROD22000&en=add_to_cart&epn.value=99&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'prod2200.myshopify.com' };</script>
          <main><a href="/products/delayed-view">Delayed View $99.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-PROD22000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture16", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        const prodRow = res.eventMatrix.find((r) => r.stage === "product_page" && r.pixelId === "G-PROD22000");
        assert.equal(prodRow?.status, "verified", "+2.2s delayed view_item MUST be attributed to product_page and verified");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "pass");
        assert.match(cov.headline, /FULL FUNNEL VERIFIED/i);
        const pngHtml = buildProofCardHtml(res);
        assert.ok(pngHtml.includes('<div class="pass-box">') && pngHtml.includes("FULL FUNNEL VERIFIED"));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 17 (P0): Proof PNG parity on unanswered checkout request (NEVER green VERIFIED PASS!)
    // -------------------------------------------------------------------------
    await t.test("17. Seeded P0 parity: Unanswered checkout hit keeps verdict partial on BOTH coverage evaluator and Proof PNG", async () => {
      const openHangingResponses = [];
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          if (u.searchParams.get("en") === "begin_checkout") {
            // Deliberately hold response open so checkout request stays unanswered (`attempted`)
            openHangingResponses.push(res);
            return;
          }
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 171, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkouts/c/hang-co") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <main id="checkout-main"><h1>Checkout</h1><form><input type="email" name="checkout[email]" /><input autocomplete="shipping street-address" /></form></main>
            <script>fetch('/g/collect?v=2&tid=G-HANGCO123&en=begin_checkout&epn.value=80&cu=USD&gcd=13r3r3r3r5');</script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/hang-sku") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'hangco.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkouts/c/hang-co" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-HANGCO123&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-HANGCO123&en=view_item&epn.value=80&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-HANGCO123&en=add_to_cart&epn.value=80&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'hangco.myshopify.com' };</script>
          <main><a href="/products/hang-sku">Hang SKU $80.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-HANGCO123&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture17", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        const coRow = res.eventMatrix.find((r) => r.stage === "checkout" && r.pixelId === "G-HANGCO123");
        assert.equal(coRow?.status, "attempted", "Unanswered checkout hit MUST stay attempted");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.match(cov.headline, /CHECKOUT SIGNAL UNCONFIRMED/i);
        const pngHtml = buildProofCardHtml(res);
        assert.ok(
          pngHtml.includes('<div class="warn-box">') && !pngHtml.includes('<div class="pass-box">'),
          "Proof PNG MUST NOT render green pass-box when checkout is attempted"
        );
        assert.ok(!pngHtml.includes("VERIFIED PASS"));
        assert.ok(pngHtml.includes("CHECKOUT SIGNAL UNCONFIRMED"));
      } finally {
        for (const r of openHangingResponses) {
          try { r.destroy(); } catch {}
        }
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 18 (P0): Empty cart after HTTP 204 on /cart/add.js MUST NOT confirm cart!
    // -------------------------------------------------------------------------
    await t.test("18. Seeded P0 fault: Empty cart after HTTP 204 /cart/add.js MUST keep atcConfirmed=false", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart.js") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ item_count: 0, items: [] }));
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          // Returns 204 No Content without actually adding anything to cart!
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/products/empty-204") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'empty204.myshopify.com' };</script>
            <main><form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form></main>
            <script>
              fetch('/g/collect?v=2&tid=G-EMPTY2040&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-EMPTY2040&en=view_item&epn.value=50&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-EMPTY2040&en=add_to_cart&epn.value=50&cu=USD&gcd=13r3r3r3r5');
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'empty204.myshopify.com' };</script>
          <main><a href="/products/empty-204">Empty 204 $50.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-EMPTY2040&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture18", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, false, "Empty cart after HTTP 204 MUST NOT confirm cart");
        assert.equal(evaluateResultCoverage(res).verdict, "partial");
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 19 (P0): GraphQL cart with totalQuantity=0 MUST NOT confirm cart!
    // -------------------------------------------------------------------------
    await t.test("19. Seeded P0 fault: GraphQL HTTP 200 cart with totalQuantity=0 MUST keep atcConfirmed=false", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/api/2024-07/graphql.json" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              data: {
                cartLinesAdd: {
                  cart: { id: "gid://shopify/Cart/zero99", totalQuantity: 0, lines: { edges: [] } },
                  userErrors: [],
                },
              },
            })
          );
          return;
        }
        if (u.pathname === "/products/gql-zero") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'gqlzero.myshopify.com' };</script>
            <main><button id="atc" class="add-to-cart">Add to Cart</button></main>
            <script>
              fetch('/g/collect?v=2&tid=G-GQLZERO00&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              document.getElementById('atc').addEventListener('click', () => {
                fetch('/api/2024-07/graphql.json', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ query: 'mutation cartLinesAdd { cartLinesAdd { cart { id totalQuantity } } }' })
                });
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'gqlzero.myshopify.com' };</script>
          <main><a href="/products/gql-zero">GQL Zero $60.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-GQLZERO00&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture19", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, false, "GraphQL cart with 0 items MUST NOT confirm cart");
        assert.match(res.atcMethod, /totalQuantity 0|0 line items|0 items/i);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 20 (P0): URL change to /checkout leaving product page visibly on screen MUST NOT confirm checkout!
    // -------------------------------------------------------------------------
    await t.test("20. Seeded P0 fault: pushState('/checkout') leaving product page on screen MUST keep checkoutConfirmed=false", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 201, quantity: 1 }));
          return;
        }
        if (u.pathname === "/products/fake-co-url") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'fakeco.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <button id="co-btn" name="checkout" style="display:none;">Proceed to Checkout</button>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-FAKECO000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-FAKECO000&en=view_item&epn.value=45&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-FAKECO000&en=add_to_cart&epn.value=45&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-btn').style.display = 'inline-block';
              });
              document.getElementById('co-btn').addEventListener('click', () => {
                // Changes URL to /checkout via pushState WITHOUT leaving the product page!
                history.pushState({}, '', '/checkout');
                fetch('/g/collect?v=2&tid=G-FAKECO000&en=begin_checkout&epn.value=45&cu=USD&gcd=13r3r3r3r5');
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'fakeco.myshopify.com' };</script>
          <main><a href="/products/fake-co-url">Fake Checkout URL $45.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-FAKECO000&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture20", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "pushState('/checkout') leaving product page on screen MUST NOT confirm checkout");
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 21 (P0): HTTP 200 /checkout displaying a Login Gate MUST NOT confirm checkout!
    // -------------------------------------------------------------------------
    await t.test("21. Seeded P0 fault: HTTP 200 /checkout displaying a login gate MUST keep checkoutConfirmed=false", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 211, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          // Returns HTTP 200 OK, but renders a customer login wall instead of checkout!
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Sign in to checkout</title></head><body>
            <h1>Sign in to continue</h1>
            <form><input type="email" name="email"/><input type="password" name="password"/><button type="submit">Log in</button></form>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/login-gate-co") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'logingate.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-LOGINGATE&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-LOGINGATE&en=view_item&epn.value=70&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-LOGINGATE&en=add_to_cart&epn.value=70&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'logingate.myshopify.com' };</script>
          <main><a href="/products/login-gate-co">Login Gate $70.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-LOGINGATE&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture21", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "HTTP 200 /checkout with login wall MUST NOT confirm checkout");
        assert.equal(res.checkoutAttempted, true);
        assert.equal(res.checkoutState, "blocked");
        assert.equal(res.checkoutGate, "otp_login_required");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.match(cov.headline, /CHECKOUT BLOCKED BY LOGIN GATE/i);
        assert.ok(!/wasn't tested automatically/i.test(cov.explanation), "Login-walled checkout MUST report blocked, NEVER 'wasn't tested automatically'");
        assert.ok(!cov.missingSteps.some((s) => /wasn't tested automatically/i.test(s)));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 22 (P0): HTTP 200 "Checkout temporarily unavailable" firing begin_checkout MUST NEVER earn Full Funnel Verified!
    // -------------------------------------------------------------------------
    await t.test("22. Seeded P0 fault: HTTP 200 'Checkout temporarily unavailable' firing begin_checkout MUST stay checkoutConfirmed=false & verdict=partial", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 221, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main>
              <h1>Checkout temporarily unavailable</h1>
              <p>Please try again in a few minutes.</p>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-UNAVAIL22&en=begin_checkout&epn.value=95&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/outage-co") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'outage.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-UNAVAIL22&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-UNAVAIL22&en=view_item&epn.value=95&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-UNAVAIL22&en=add_to_cart&epn.value=95&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'outage.myshopify.com' };</script>
          <main><a href="/products/outage-co">Outage Checkout $95.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-UNAVAIL22&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture22", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutAttempted, true);
        assert.equal(res.checkoutConfirmed, false, "HTTP 200 'Checkout temporarily unavailable' MUST NOT confirm checkout even when begin_checkout fires");
        assert.equal(res.checkoutState, "failed");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.match(cov.headline, /CHECKOUT FAILED TO LOAD/i);
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
        const pngHtml = buildProofCardHtml(res);
        assert.ok(pngHtml.includes('<div class="warn-box">') && !pngHtml.includes('<div class="pass-box">'));
        assert.ok(pngHtml.includes("Failed / Unavailable"));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 23 (P0): Retained #checkout-main LOADING SHELL firing begin_checkout MUST NEVER earn Full Funnel Verified!
    // -------------------------------------------------------------------------
    await t.test("23. Seeded P0 fault: Retained #checkout-main loading shell firing begin_checkout MUST stay partial (NEVER Full Funnel Verified)", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 231, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main" aria-busy="true">
              <div role="progressbar" class="loading-spinner">Loading checkout...</div>
              <form action="/checkout"><input type="email" name="checkout[email]" disabled /></form>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-LOADSHELL&en=begin_checkout&epn.value=110&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/loading-co") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'loadshell.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-LOADSHELL&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-LOADSHELL&en=view_item&epn.value=110&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-LOADSHELL&en=add_to_cart&epn.value=110&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'loadshell.myshopify.com' };</script>
          <main><a href="/products/loading-co">Loading Shell $110.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-LOADSHELL&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture23", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutAttempted, true);
        assert.equal(res.checkoutConfirmed, false, "Loading shell inside #checkout-main MUST NOT confirm checkout");
        assert.equal(res.checkoutState, "timed_out", "Loading shell still hydrating past timeout MUST report distinct timed_out state");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.match(cov.headline, /CHECKOUT TIMED OUT LOADING/i);
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
        const pngHtml = buildProofCardHtml(res);
        assert.ok(pngHtml.includes('<div class="warn-box">') && !pngHtml.includes('<div class="pass-box">'));
        assert.ok(pngHtml.includes("Timed out loading"));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 24 (P0): Retained #checkout-main ENGLISH OUTAGE firing begin_checkout MUST NEVER earn Full Funnel Verified!
    // -------------------------------------------------------------------------
    await t.test("24. Seeded P0 fault: Retained #checkout-main English outage firing begin_checkout MUST stay partial (NEVER Full Funnel Verified)", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 241, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <div role="alert" class="checkout-error">Checkout temporarily unavailable. Something went wrong.</div>
              <form action="/checkout"><input type="email" name="checkout[email]" /></form>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-ENOUTAGE&en=begin_checkout&epn.value=120&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/en-outage") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'enoutage.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-ENOUTAGE&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-ENOUTAGE&en=view_item&epn.value=120&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-ENOUTAGE&en=add_to_cart&epn.value=120&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'enoutage.myshopify.com' };</script>
          <main><a href="/products/en-outage">English Outage $120.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-ENOUTAGE&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture24", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutAttempted, true);
        assert.equal(res.checkoutConfirmed, false, "Active English outage inside #checkout-main MUST override container & form inputs");
        assert.equal(res.checkoutState, "failed");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.match(cov.headline, /CHECKOUT FAILED TO LOAD/i);
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
        const pngHtml = buildProofCardHtml(res);
        assert.ok(pngHtml.includes('<div class="warn-box">') && !pngHtml.includes('<div class="pass-box">'));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 25 (P0): Retained #checkout-main GERMAN OUTAGE firing begin_checkout MUST NEVER earn Full Funnel Verified!
    // -------------------------------------------------------------------------
    await t.test("25. Seeded P0 fault: Retained #checkout-main German outage firing begin_checkout MUST stay partial (NEVER Full Funnel Verified)", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 251, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html lang="de"><head><meta charset="utf-8" /><title>Kasse</title></head><body>
            <main id="checkout-main">
              <div role="alert">Kasse vorübergehend nicht verfügbar. Bitte versuchen Sie es später erneut.</div>
              <form action="/checkout"><input type="email" name="checkout[email]" /></form>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-DEOUTAGE&en=begin_checkout&epn.value=89&cu=EUR&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/de-outage") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html lang="de"><body>
            <script>window.Shopify = { shop: 'deoutage.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-DEOUTAGE&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-DEOUTAGE&en=view_item&epn.value=89&cu=EUR&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-DEOUTAGE&en=add_to_cart&epn.value=89&cu=EUR&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html lang="de"><body>
          <script>window.Shopify = { shop: 'deoutage.myshopify.com' };</script>
          <main><a href="/products/de-outage">German Outage €89.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-DEOUTAGE&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture25", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutAttempted, true);
        assert.equal(res.checkoutConfirmed, false, "Active German outage inside #checkout-main MUST override container & form inputs");
        assert.equal(res.checkoutState, "failed");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.match(cov.headline, /CHECKOUT FAILED TO LOAD/i);
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
        const pngHtml = buildProofCardHtml(res);
        assert.ok(pngHtml.includes('<div class="warn-box">') && !pngHtml.includes('<div class="pass-box">'));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 26 (P0): Empty payment placeholder firing begin_checkout MUST NEVER earn Full Funnel Verified!
    // -------------------------------------------------------------------------
    await t.test("26. Seeded P0 fault: Empty payment placeholder firing begin_checkout MUST stay partial (NEVER Full Funnel Verified)", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 261, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <div data-shopify-buttoncontainer style="width:300px;height:60px;"></div>
              <iframe name="card-fields" src="about:blank" style="width:300px;height:50px;"></iframe>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-EMPTYPAY&en=begin_checkout&epn.value=130&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/empty-pay") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'emptypay.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-EMPTYPAY&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-EMPTYPAY&en=view_item&epn.value=130&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-EMPTYPAY&en=add_to_cart&epn.value=130&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'emptypay.myshopify.com' };</script>
          <main><a href="/products/empty-pay">Empty Pay $130.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-EMPTYPAY&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture26", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "Empty payment placeholder MUST NOT confirm checkout");
        assert.equal(res.checkoutState, "failed");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 27 (P0): Checkout covered by a blocking modal dialog MUST NOT earn Full Funnel Verified!
    // -------------------------------------------------------------------------
    await t.test("27. Seeded P0 fault: Checkout covered by a blocking modal dialog MUST report blocked (NEVER Full Funnel Verified)", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 271, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <form action="/checkout">
                <input type="email" autocomplete="email" name="checkout[email]" style="width:260px;height:36px;" />
                <input type="text" autocomplete="shipping street-address" name="checkout[shipping_address][address1]" style="width:260px;height:36px;" />
                <button type="submit">Continue to shipping</button>
              </form>
            </main>
            <div role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.85);color:#fff;display:flex;align-items:center;justify-content:center;">
              <div>Session expired — verify your store region to continue</div>
            </div>
            <script>
              fetch('/g/collect?v=2&tid=G-BLOCKDLG&en=begin_checkout&epn.value=140&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/blocked-dlg") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'blockdlg.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-BLOCKDLG&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-BLOCKDLG&en=view_item&epn.value=140&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-BLOCKDLG&en=add_to_cart&epn.value=140&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'blockdlg.myshopify.com' };</script>
          <main><a href="/products/blocked-dlg">Blocked Dialog $140.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-BLOCKDLG&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture27", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "Checkout covered by blocking dialog MUST NOT confirm");
        assert.equal(res.checkoutState, "blocked");
        assert.equal(res.checkoutGate, "blocking_dialog");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.match(cov.headline, /CHECKOUT BLOCKED BY MODAL DIALOG/i);
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 28 (P0 false-negative check): Healthy checkout + unrelated gift-wrap notice MUST PASS!
    // -------------------------------------------------------------------------
    await t.test("28. Healthy checkout with unrelated gift-wrap notice MUST pass as Full Funnel Verified", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 281, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <p class="notice">Gift wrap is temporarily unavailable for holiday orders.</p>
              <form action="/checkout">
                <input type="email" autocomplete="email" name="checkout[email]" style="width:260px;height:36px;" />
                <input type="text" autocomplete="shipping street-address" name="checkout[shipping_address][address1]" style="width:260px;height:36px;" />
                <button type="submit">Continue to shipping</button>
              </form>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-GIFTWRAP&en=begin_checkout&epn.value=85&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/giftwrap-ok") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'giftwrap.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-GIFTWRAP&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-GIFTWRAP&en=view_item&epn.value=85&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-GIFTWRAP&en=add_to_cart&epn.value=85&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'giftwrap.myshopify.com' };</script>
          <main><a href="/products/giftwrap-ok">Gift Wrap OK $85.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-GIFTWRAP&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture28", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.checkoutConfirmed, true, `Unrelated gift-wrap notice MUST NOT fail healthy checkout; got method=${res.checkoutMethod}`);
        assert.equal(res.checkoutState, "verified");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "pass");
        assert.match(cov.headline, /FULL FUNNEL VERIFIED/i);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 29 (P0 false-negative check): Healthy checkout + unrelated recommendations spinner MUST PASS!
    // -------------------------------------------------------------------------
    await t.test("29. Healthy checkout with unrelated recommendations spinner MUST pass as Full Funnel Verified", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 291, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <form action="/checkout">
                <input type="email" autocomplete="email" name="checkout[email]" style="width:260px;height:36px;" />
                <input type="text" autocomplete="shipping street-address" name="checkout[shipping_address][address1]" style="width:260px;height:36px;" />
                <button type="submit">Continue to shipping</button>
              </form>
            </main>
            <aside class="recommendations" aria-busy="true">
              <div role="progressbar" class="spinner">Loading recommendations...</div>
            </aside>
            <script>
              fetch('/g/collect?v=2&tid=G-RECSPIN&en=begin_checkout&epn.value=92&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/recspin-ok") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'recspin.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-RECSPIN&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-RECSPIN&en=view_item&epn.value=92&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-RECSPIN&en=add_to_cart&epn.value=92&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'recspin.myshopify.com' };</script>
          <main><a href="/products/recspin-ok">Rec Spinner OK $92.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-RECSPIN&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture29", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.checkoutConfirmed, true, `Unrelated recommendations spinner MUST NOT fail healthy checkout; got method=${res.checkoutMethod}`);
        assert.equal(res.checkoutState, "verified");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "pass");
        assert.match(cov.headline, /FULL FUNNEL VERIFIED/i);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 30 (P0 false-negative check): Healthy checkout hydrating after 2.1s MUST PASS!
    // -------------------------------------------------------------------------
    await t.test("30. Healthy checkout form hydrating after 2.1s MUST pass as Full Funnel Verified", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 301, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main" aria-busy="true">
              <div id="loader" role="progressbar">Loading checkout...</div>
            </main>
            <script>
              setTimeout(() => {
                const m = document.getElementById('checkout-main');
                m.removeAttribute('aria-busy');
                m.innerHTML = '<h1>Checkout</h1><form action="/checkout"><input type="email" autocomplete="email" name="checkout[email]" style="width:260px;height:36px;" /><input type="text" autocomplete="shipping street-address" name="checkout[shipping_address][address1]" style="width:260px;height:36px;" /><button type="submit">Continue to shipping</button></form>';
                fetch('/g/collect?v=2&tid=G-HYDR2100&en=begin_checkout&epn.value=105&cu=USD&gcd=13r3r3r3r5');
              }, 2100);
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/hydrate-2100") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'hydr2100.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-HYDR2100&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-HYDR2100&en=view_item&epn.value=105&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-HYDR2100&en=add_to_cart&epn.value=105&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'hydr2100.myshopify.com' };</script>
          <main><a href="/products/hydrate-2100">Hydrate 2.1s $105.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-HYDR2100&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture30", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.checkoutConfirmed, true, `Checkout hydrating at 2.1s MUST pass; got method=${res.checkoutMethod}`);
        assert.equal(res.checkoutState, "verified");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "pass");
        assert.match(cov.headline, /FULL FUNNEL VERIFIED/i);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 31 (P0): Lone postal-code estimator on /checkout MUST NOT earn Full Funnel Verified!
    // -------------------------------------------------------------------------
    await t.test("31. Lone postal-code estimator on /checkout MUST NOT earn Full Funnel Verified", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 311, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Shipping Estimator</h1>
              <form class="shipping-estimator" action="/estimate">
                <label for="zip">Postal code</label>
                <input id="zip" type="text" name="postal_code" autocomplete="shipping postal-code" style="width:200px;height:36px;" />
                <button type="submit">Estimate shipping</button>
              </form>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-POSTAL31&en=begin_checkout&epn.value=64&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/postal-only") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'postal31.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-POSTAL31&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-POSTAL31&en=view_item&epn.value=64&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-POSTAL31&en=add_to_cart&epn.value=64&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'postal31.myshopify.com' };</script>
          <main><a href="/products/postal-only">Postal Estimator $64.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-POSTAL31&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture31", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "Lone postal-code estimator MUST NOT verify checkout");
        assert.equal(res.checkoutState, "failed");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 32 (P0): Payment iframe returning HTTP 503 MUST NOT earn Full Funnel Verified!
    // -------------------------------------------------------------------------
    await t.test("32. Payment iframe returning HTTP 503 on /checkout MUST fail checkout verification", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 321, quantity: 1 }));
          return;
        }
        if (u.pathname === "/card-fields/number") {
          res.writeHead(503, { "Content-Type": "text/html" });
          res.end("<!doctype html><html><body>503 Service Unavailable</body></html>");
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <form action="/checkout">
                <input type="email" autocomplete="email" name="checkout[email]" style="width:260px;height:36px;" />
                <input type="text" autocomplete="shipping street-address" name="checkout[shipping_address][address1]" style="width:260px;height:36px;" />
                <iframe name="card-fields" src="/card-fields/number" title="Card number" style="width:320px;height:56px;border:1px solid #ccc;"></iframe>
                <button type="submit">Pay now</button>
              </form>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-PAY503&en=begin_checkout&epn.value=120&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/pay-503") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'pay503.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-PAY503&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-PAY503&en=view_item&epn.value=120&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-PAY503&en=add_to_cart&epn.value=120&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'pay503.myshopify.com' };</script>
          <main><a href="/products/pay-503">Pay Frame 503 $120.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-PAY503&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture32", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "Payment iframe returning HTTP 503 MUST fail checkout");
        assert.equal(res.checkoutState, "failed");
        assert.match(res.checkoutMethod, /Payment iframe failed.*503/i);
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 33 (P0): Blocking dialog containing its own postal input MUST return blocked, NEVER pass!
    // -------------------------------------------------------------------------
    await t.test("33. Blocking modal dialog containing its own postal input MUST return blocked", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 331, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <form action="/checkout">
                <input type="email" autocomplete="email" name="checkout[email]" style="width:260px;height:36px;" />
                <input type="text" autocomplete="shipping street-address" name="checkout[shipping_address][address1]" style="width:260px;height:36px;" />
                <button type="submit">Continue to shipping</button>
              </form>
            </main>
            <div style="position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:999;display:flex;align-items:center;justify-content:center;">
              <div role="dialog" aria-modal="true" style="width:420px;height:240px;background:#fff;padding:24px;">
                <h2>Confirm your delivery ZIP</h2>
                <input type="text" name="postal_code" style="width:220px;height:36px;" />
                <button type="button">Check ZIP</button>
              </div>
            </div>
            <script>
              fetch('/g/collect?v=2&tid=G-DLGPOSTAL&en=begin_checkout&epn.value=78&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/dlg-postal") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'dlgpostal.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-DLGPOSTAL&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-DLGPOSTAL&en=view_item&epn.value=78&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-DLGPOSTAL&en=add_to_cart&epn.value=78&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'dlgpostal.myshopify.com' };</script>
          <main><a href="/products/dlg-postal">Dialog Postal $78.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-DLGPOSTAL&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture33", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(res.atcConfirmed, true);
        assert.equal(res.checkoutConfirmed, false, "Blocking dialog with its own postal field MUST NOT confirm checkout");
        assert.equal(res.checkoutState, "blocked");
        assert.equal(res.checkoutGate, "blocking_dialog");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "partial");
        assert.match(cov.headline, /CHECKOUT BLOCKED BY MODAL DIALOG/i);
        assert.ok(!/FULL FUNNEL VERIFIED/i.test(cov.headline));
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // FIXTURE 34 (P0 false-negative check): Healthy checkout + optional "store pickup unavailable" notice MUST PASS!
    // -------------------------------------------------------------------------
    await t.test("34. Healthy checkout with optional store pickup unavailable notice MUST pass as Full Funnel Verified", async () => {
      const { server, baseUrl } = await startFixtureServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname === "/g/collect") {
          res.writeHead(204);
          res.end();
          return;
        }
        if (u.pathname === "/cart/add.js" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 341, quantity: 1 }));
          return;
        }
        if (u.pathname === "/checkout") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><head><title>Checkout</title></head><body>
            <main id="checkout-main">
              <h1>Checkout</h1>
              <section class="delivery-method">
                <h3>Store pickup</h3>
                <p role="alert" class="unavailable">Currently unavailable for items in your cart.</p>
              </section>
              <p role="alert">In-store pickup is temporarily unavailable at Downtown flagship.</p>
              <form action="/checkout">
                <input type="email" autocomplete="email" name="checkout[email]" style="width:260px;height:36px;" />
                <input type="text" autocomplete="shipping street-address" name="checkout[shipping_address][address1]" style="width:260px;height:36px;" />
                <button type="submit">Continue to shipping</button>
              </form>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-PICKUP34&en=begin_checkout&epn.value=99&cu=USD&gcd=13r3r3r3r5');
            </script>
          </body></html>`);
          return;
        }
        if (u.pathname === "/products/pickup-ok") {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end(`<!doctype html><html><body>
            <script>window.Shopify = { shop: 'pickup34.myshopify.com' };</script>
            <main>
              <form action="/cart/add" id="f"><button type="submit" name="add">Add to Cart</button></form>
              <a id="co-link" href="/checkout" style="display:none;">Proceed to Checkout</a>
            </main>
            <script>
              fetch('/g/collect?v=2&tid=G-PICKUP34&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));
              fetch('/g/collect?v=2&tid=G-PICKUP34&en=view_item&epn.value=99&cu=USD&gcd=13r3r3r3r5');
              document.getElementById('f').addEventListener('submit', async (ev) => {
                ev.preventDefault();
                await fetch('/cart/add.js', { method: 'POST', body: '{}' });
                fetch('/g/collect?v=2&tid=G-PICKUP34&en=add_to_cart&epn.value=99&cu=USD&gcd=13r3r3r3r5');
                document.getElementById('co-link').style.display = 'inline-block';
              });
            </script>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><body>
          <script>window.Shopify = { shop: 'pickup34.myshopify.com' };</script>
          <main><a href="/products/pickup-ok">Pickup Notice OK $99.00</a></main>
          <script>fetch('/g/collect?v=2&tid=G-PICKUP34&en=page_view&gcd=13r3r3r3r5&dl=' + encodeURIComponent(location.href));</script>
        </body></html>`);
      });

      try {
        const res = await scanDomain(
          browser,
          { domain: "127.0.0.1", targetUrl: `${baseUrl}/`, notes: "fixture34", pinnedProductUrl: "" },
          { allowLocalhost: true, skipProof: true }
        );
        assert.equal(
          res.checkoutConfirmed,
          true,
          `Optional store pickup unavailable notice MUST NOT fail healthy checkout; got method=${res.checkoutMethod}`
        );
        assert.equal(res.checkoutState, "verified");
        const cov = evaluateResultCoverage(res);
        assert.equal(cov.verdict, "pass");
        assert.match(cov.headline, /FULL FUNNEL VERIFIED/i);
      } finally {
        server.close();
      }
    });
  } finally {
    await browser.close();
  }
});
