/**
 * Outbound email: password resets, and the one alert that must not go
 * through Home Assistant (lib/hawatch). Uses the Resend API
 * when RESEND_API_KEY is set; otherwise reports "not configured" and the
 * caller falls back to admin-mediated reset links (Users screen).
 */

export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

export async function sendResetEmail(to: string, link: string): Promise<boolean> {
  return sendEmail(
    to,
    "Reset your Home password",
    `A password reset was requested for your Home account.\n\n` +
      `Reset it here (link expires in 1 hour):\n${link}\n\n` +
      `If you didn't request this, you can ignore this email.`,
  );
}

/** One plain-text email through Resend. False when unconfigured or refused;
 *  never throws — every caller is already on a path that must not. */
export async function sendEmail(to: string | string[], subject: string, text: string): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return false;
  const from = process.env.EMAIL_FROM || "Home <onboarding@resend.dev>";
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to, subject, text }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
