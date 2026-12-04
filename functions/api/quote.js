// Cloudflare Pages Function: POST /api/quote
// Sends via Resend, reply-to set to the visitor's email so the business
// owner can just hit "Reply" in their inbox.
//
// FROM_EMAIL must be an address on a domain verified in Resend -- the
// shared onboarding@resend.dev sender can only deliver to the email
// address on the Resend account itself, never to TO_EMAIL below. See
// https://resend.com/domains to verify trl-spw.com.

import { sendLeadToCrm } from "../_shared/crm.js";
import { reportLead, pageOf } from "../_shared/dslead.js";
import { sendForm } from "../_shared/dsform.js";

const TO_EMAIL = "trlsoftpressurewashing@gmail.com";
const FROM_EMAIL = "TRL Website <quotes@trl-spw.com>";

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Lets a deploy be confirmed without sending anything.
export const onRequestGet = () => Response.json({ sender: "daystar", via: "api-mail" });

export async function onRequestPost(context) {
  const { request, env } = context;

  let data;
  try {
    data = await request.json();
  } catch {
    return Response.json({ error: "Invalid request body." }, { status: 400 });
  }

  // Honeypot -- bots fill every field, real visitors never see or fill this one.
  if (data.company) {
    return Response.json({ ok: true });
  }

  const name = (data.name || "").trim();
  const email = (data.email || "").trim();
  const phone = (data.phone || "").trim();
  const service = (data.service || "").trim();
  const city = (data.city || "").trim();
  const message = (data.message || "").trim();

  if (!name || (!email && !phone)) {
    return Response.json(
      { error: "Please provide your name and either an email or phone number." },
      { status: 400 }
    );
  }

  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return Response.json({ error: "Please provide a valid email address." }, { status: 400 });
  }

  await sendLeadToCrm(env, {
    name,
    email,
    phone,
    service,
    message: [city && `City: ${city}`, message].filter(Boolean).join("\n"),
    source: "Website Contact Form",
  });

  // DayStar form handler first (saved, then sent with Amazon SES, and counted as a lead there). Resend below is the backup if it cannot take it.
  const ds = await sendForm(env, request, "trl", "Quote form", { name, email, phone, city, service, message });
  if (ds.delivered) return Response.json({ ok: true, via: "daystar" });

  if (!env.RESEND_API_KEY) {
    return Response.json({ error: "Email service is not configured." }, { status: 500 });
  }

  const html = `
    <h2>New quote request from trl-spw.com</h2>
    <p><strong>Name:</strong> ${escapeHtml(name)}</p>
    ${email ? `<p><strong>Email:</strong> ${escapeHtml(email)}</p>` : ""}
    ${phone ? `<p><strong>Phone:</strong> ${escapeHtml(phone)}</p>` : ""}
    ${city ? `<p><strong>City:</strong> ${escapeHtml(city)}</p>` : ""}
    ${service ? `<p><strong>Service:</strong> ${escapeHtml(service)}</p>` : ""}
    ${message ? `<p><strong>Message:</strong><br>${escapeHtml(message).replace(/\n/g, "<br>")}</p>` : ""}
  `;

  const resendResponse = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: FROM_EMAIL,
      to: [TO_EMAIL],
      reply_to: email || undefined,
      subject: `New quote request from ${name}`,
      html,
    }),
  });

  if (!resendResponse.ok) {
    const errBody = await resendResponse.text();
    console.error("Resend error:", errBody);
    // 500, never 502/504/520-527: Cloudflare replaces those with its own error page and the visitor never sees this message.
    return Response.json({ error: "Failed to send. Please call or text us instead." }, { status: 500 });
  }

  // DayStar dashboard: confirm the lead was received (no-op until DS_LEAD_SECRET is set; never affects the visitor).
  context.waitUntil(reportLead(env, 4725, "Quote form", pageOf(request), { name, phone, email }));
  return Response.json({ ok: true });
}
