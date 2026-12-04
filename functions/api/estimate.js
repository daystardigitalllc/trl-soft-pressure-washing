// Cloudflare Pages Function: POST /api/estimate
// Computes a low/high price range server-side so the per-sqft rate never
// ships to the browser, emails the lead (with the computed range) via
// Resend, and returns only the range.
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

// Per-sqft rate ranges. Kept server-side only, never sent to the client.
const RATES = {
  vinyl: { label: "Vinyl House Wash", low: 0.2, high: 0.25 },
  brick: { label: "Brick House Wash", low: 0.25, high: 0.35 },
  roof: { label: "Roof Cleaning (Metal or Shingle)", low: 0.35, high: 0.5 },
  concrete: { label: "Concrete / Driveway / Sidewalks", low: 0.25, high: 0.35 },
  wood: { label: "Wood Deck / Fence", low: 1.0, high: 1.5 },
};

// Every job carries at least this minimum service-call price.
const MIN_QUOTE = 200;

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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
    return Response.json({ ok: true, low: 0, high: 0 });
  }

  const name = (data.name || "").trim();
  const email = (data.email || "").trim();
  const phone = (data.phone || "").trim();
  const notes = (data.notes || "").trim();
  const serviceKey = (data.service || "").trim();
  const sqft = Number(data.sqft);

  if (!name || (!email && !phone)) {
    return Response.json(
      { error: "Please provide your name and either an email or phone number." },
      { status: 400 }
    );
  }

  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return Response.json({ error: "Please provide a valid email address." }, { status: 400 });
  }

  const rate = RATES[serviceKey];
  if (!rate) {
    return Response.json({ error: "Please select what needs to be washed." }, { status: 400 });
  }

  if (!Number.isFinite(sqft) || sqft <= 0) {
    return Response.json({ error: "Please enter a valid square footage." }, { status: 400 });
  }

  const rawLow = sqft * rate.low;
  const rawHigh = sqft * rate.high;
  const belowMinimum = rawHigh < MIN_QUOTE;
  const low = belowMinimum ? 0 : Math.max(MIN_QUOTE, Math.round(rawLow));
  const high = belowMinimum ? 0 : Math.max(low, Math.round(rawHigh));

  await sendLeadToCrm(env, {
    name,
    email,
    phone,
    service: rate.label,
    message: [
      `Instant estimate request: ${sqft} sq ft`,
      belowMinimum ? `Quote shown: below $${MIN_QUOTE} minimum` : `Quote shown: $${low} - $${high}`,
      notes,
    ]
      .filter(Boolean)
      .join("\n"),
    source: "Instant Estimate",
  });

  // DayStar form handler first (saved, then sent with Amazon SES, and counted as a lead there). Resend below is the backup if it cannot take it.
  const ds = await sendForm(env, request, "trl", "Instant estimate", { name, email, phone, service: rate.label, square_feet: String(sqft), quoted_range: belowMinimum ? "below the minimum" : "$" + low + " to $" + high, notes });

  if (!ds.delivered && env.RESEND_API_KEY) {
    const rangeLine = belowMinimum
      ? `<p><strong>Quoted range shown to customer:</strong> below our $${MIN_QUOTE} minimum, prompted to contact us</p>`
      : `<p><strong>Quoted range shown to customer:</strong> $${low} – $${high}</p>`;
    const html = `
      <h2>New instant-estimate lead from trl-spw.com</h2>
      <p><strong>Name:</strong> ${escapeHtml(name)}</p>
      ${email ? `<p><strong>Email:</strong> ${escapeHtml(email)}</p>` : ""}
      ${phone ? `<p><strong>Phone:</strong> ${escapeHtml(phone)}</p>` : ""}
      <p><strong>Service:</strong> ${escapeHtml(rate.label)}</p>
      <p><strong>Square footage:</strong> ${escapeHtml(String(sqft))}</p>
      ${rangeLine}
      ${notes ? `<p><strong>Notes:</strong><br>${escapeHtml(notes).replace(/\n/g, "<br>")}</p>` : ""}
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
        subject: `New instant estimate lead: ${name}`,
        html,
      }),
    });

    if (!resendResponse.ok) {
      const errBody = await resendResponse.text();
      console.error("Resend error:", errBody);
      // Still return the estimate to the customer even if the notification email fails.
    }
  }

  // DayStar dashboard: confirm the lead was received (no-op until DS_LEAD_SECRET is set; never affects the visitor).
  if (!ds.delivered) context.waitUntil(reportLead(env, 4725, "Instant estimate", pageOf(request), { name, phone, email }));

  if (belowMinimum) {
    return Response.json({ ok: true, belowMinimum: true, minimum: MIN_QUOTE });
  }

  return Response.json({ ok: true, low, high });
}
