const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

/**
 * Dispatches an Ed25519 unlock token email via Resend API or a generic JSON webhook.
 */
export async function sendUnlockEmail({
  provider = '',
  resendApiKey = '',
  emailWebhookUrl = '',
  emailWebhookToken = '',
  from = 'AgentUX Sonar <sonar@agentux.dev>',
  to,
  org,
  run,
  digest,
  unlockToken,
  ref,
  consoleUrl = '',
  fetchImpl = fetch
}) {
  const recipient = String(to ?? '').trim();
  if (!recipient || (!resendApiKey && !emailWebhookUrl)) {
    return { sent: false, reason: 'not configured' };
  }

  const subject = `AgentUX Sonar — Unlock Key for ${org} (${run})`;
  const text = [
    `Your AgentUX Sonar Full Security & PQC Report has been unlocked.`,
    '',
    `Organization: ${org}`,
    `Run: ${run}`,
    `Payment Reference: ${ref}`,
    `Document SHA-256: ${digest}`,
    consoleUrl ? `Console URL: ${consoleUrl}` : '',
    '',
    `Unlock Token (Ed25519 JWT):`,
    unlockToken
  ].filter(Boolean).join('\n');

  const html = `<div style="font-family:Inter,ui-sans-serif,system-ui,sans-serif;background:#101316;color:#f2f5ef;padding:24px;border-radius:12px;">
    <p style="color:#c6f36b;font-size:11px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;margin:0 0 8px;">AgentUX Sonar</p>
    <h2 style="margin:0 0 12px;">Your Full Security &amp; PQC Report is Ready</h2>
    <p>Payment reference <code>${esc(ref)}</code> confirmed for <strong>${esc(org)}</strong> (run <code>${esc(run)}</code>).</p>
    <p><strong>Document SHA-256:</strong> <code>${esc(digest)}</code></p>
    ${consoleUrl ? `<p><a href="${esc(consoleUrl)}" style="display:inline-block;background:#c6f36b;color:#101316;font-weight:700;padding:10px 16px;border-radius:8px;text-decoration:none;">Open in Command Console</a></p>` : ''}
    <p style="margin-top:16px;"><strong>Unlock Token (Ed25519 JWT):</strong></p>
    <pre style="background:#0b0e10;border:1px solid #29322f;padding:12px;border-radius:8px;overflow-x:auto;color:#c6f36b;font-size:12px;">${esc(unlockToken)}</pre>
  </div>`;

  const useResend = provider === 'resend' || (!provider && Boolean(resendApiKey));
  if (useResend) {
    if (!resendApiKey) throw new Error('RESEND_API_KEY is required when EMAIL_PROVIDER=resend');
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ from, to: [recipient], subject, text, html })
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Resend email failed (${res.status}): ${errText}`);
    }
    return { sent: true, provider: 'resend' };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (emailWebhookToken) headers.Authorization = `Bearer ${emailWebhookToken}`;
  const res = await fetchImpl(emailWebhookUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ from, to: recipient, subject, text, html, org, run, digest, unlockToken, ref })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Email webhook failed (${res.status}): ${errText}`);
  }
  return { sent: true, provider: 'webhook' };
}
