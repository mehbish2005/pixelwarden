import { NextResponse } from "next/server";
import {
  createSupportTicketRecord,
  getCurrentUser,
  listUserSupportTickets,
} from "@/lib/data";
import { sendTransactionalEmail } from "@/lib/mailer";
import { checkRateLimit, getClientIp } from "@/lib/security";
import { PLAN_LIMITS } from "@/lib/types";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const tickets = await listUserSupportTickets(user.id);
  return NextResponse.json({ tickets });
}

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const rl = checkRateLimit(`support:create:${ip}`, 6, 60 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many support requests submitted recently. Please wait before submitting another." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  try {
    const user = await getCurrentUser();
    const body = await req.json();

    const email = String(user?.email || body.email || "").trim().toLowerCase().slice(0, 180);
    const category = String(body.category || "General Support").trim().slice(0, 100);
    const storeDomain = body.storeDomain ? String(body.storeDomain).slice(0, 150) : undefined;
    const subject = String(body.subject || "").trim().slice(0, 160);
    const message = String(body.message || "").trim().slice(0, 4000);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "Enter a valid contact email." }, { status: 400 });
    }
    if (subject.length < 3 || message.length < 10) {
      return NextResponse.json(
        { error: "Please provide a clear subject and brief description (10+ characters)." },
        { status: 400 }
      );
    }

    const ticket = await createSupportTicketRecord({
      user,
      email,
      category,
      storeDomain,
      subject,
      message,
    });

    const sla = PLAN_LIMITS[ticket.plan_tier].slaLabel;
    const priorityTag =
      ticket.priority === "agency_priority"
        ? "[AGENCY PRIORITY]"
        : ticket.priority === "store_standard"
          ? "[STORE]"
          : "[GENERAL]";

    const founderEmail = process.env.FOUNDER_ALERT_EMAIL || "founder.pixelwarden@gmail.com";

    await Promise.all([
      sendTransactionalEmail({
        to: founderEmail,
        subject: `${priorityTag} Support Ticket ${ticket.ticket_code}: ${ticket.subject}`,
        text: [
          `Ticket: ${ticket.ticket_code}`,
          `From: ${ticket.email} (Plan: ${ticket.plan_tier})`,
          `Category: ${ticket.category}`,
          `Store: ${ticket.store_domain || "Not specified"}`,
          "",
          ticket.message,
        ].join("\n"),
      }),
      sendTransactionalEmail({
        to: ticket.email,
        subject: `Received: PixelWarden Support Ticket ${ticket.ticket_code}`,
        text: [
          `We received your support request (${ticket.ticket_code}): "${ticket.subject}".`,
          `Expected response time (${PLAN_LIMITS[ticket.plan_tier].name} plan): ${sla}.`,
          "",
          "Reply directly to this email if you need to attach screenshots or GTM container details.",
          "— PixelWarden Support",
        ].join("\n"),
      }),
    ]);

    return NextResponse.json({ ticket, sla }, { status: 201 });
  } catch {
    return NextResponse.json({ error: "Unable to submit support request." }, { status: 500 });
  }
}
