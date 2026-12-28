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
import { scanDomain } from "./scan.mjs";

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

test("Enterprise Real-Chromium E2E Audit: 7 production & planted-fault storefront fixtures", { timeout: 180_000 }, async (t) => {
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
            <h1>Checkout</h1>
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
  } finally {
    await browser.close();
  }
});
