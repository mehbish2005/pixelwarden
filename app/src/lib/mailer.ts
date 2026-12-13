/**
 * Production Transactional Email Adapter (Brevo Free API — 300 emails/day, $0, no card).
 *
 * Security & Reliability Guarantee:
 * - NEVER returns `{ sent: true }` unless Brevo actually accepted the HTTP request (2xx).
 * - When `BREVO_API_KEY` is missing, returns `{ sent: false, provider: "unconfigured" }`
 *   so alert deduplication does NOT suppress undelivered incidents.
 * - Retries transient network/5xx errors once with short backoff.
 */

export interface OutboundEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailDeliveryResult {
  sent: boolean;
  provider: "brevo" | "unconfigured";
  error?: string;
}

export async function sendTransactionalEmail(
  payload: OutboundEmail
): Promise<EmailDeliveryResult> {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  const senderEmail = process.env.MAIL_SENDER_EMAIL || "founder.pixelwarden@gmail.com";
  const senderName = process.env.MAIL_SENDER_NAME || "PixelWarden";

  if (!apiKey) {
    console.warn(
      `[PixelWarden Mailer — BREVO_API_KEY unconfigured] Did NOT deliver to ${payload.to} | Subject: ${payload.subject}`
    );
    return {
      sent: false,
      provider: "unconfigured",
      error: "BREVO_API_KEY is not configured.",
    };
  }

  const reqBody = JSON.stringify({
    sender: { name: senderName, email: senderEmail },
    to: [{ email: payload.to }],
    subject: payload.subject,
    textContent: payload.text,
    htmlContent:
      payload.html ||
      `<div style="font-family:Inter,Helvetica,Arial,sans-serif;color:#0A0A0A;line-height:1.6;max-width:560px;">${payload.text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/\n/g, "<br/>")}</div>`,
  });

  let lastError = "Email delivery failed.";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "api-key": apiKey,
        },
        body: reqBody,
      });

      if (res.ok) {
        return { sent: true, provider: "brevo" };
      }
      const errText = await res.text().catch(() => `HTTP ${res.status}`);
      lastError = `Brevo HTTP ${res.status}: ${errText.slice(0, 200)}`;
      console.error("[Brevo Mailer Error]", lastError);
      // Do not retry 4xx client/config errors
      if (res.status >= 400 && res.status < 500) {
        return { sent: false, provider: "brevo", error: lastError };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.error("[Brevo Mailer Exception]", lastError);
    }

    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 750));
    }
  }

  return { sent: false, provider: "brevo", error: lastError };
}
