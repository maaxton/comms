/**
 * email channel provider (comms-channel@1, Wave 6.3, spec §7.2).
 *
 * Ports the backups NotificationService email path (nodemailer) onto the normalized
 * comms message. Credentials come from comms-OWNED system secrets (resolved by the
 * ChannelDispatcher and merged into `config` before send) — never stored plaintext
 * in comms config. `nodemailer.createTransport` is injectable via deps so tests
 * never build a real SMTP connection or send mail.
 */
import nodemailer from 'nodemailer';

function formatHtml(message) {
  const count = message.count && message.count > 1 ? ` (x${message.count})` : '';
  return `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#222;">
  <h2 style="margin:0 0 8px;">${message.title}${count}</h2>
  <p style="margin:0 0 12px;white-space:pre-wrap;">${message.body || ''}</p>
  <p style="font-size:12px;color:#888;">Source: ${message.source || 'system'} &middot; Level: ${message.level}</p>
  </body></html>`;
}

export const emailProvider = {
  id: 'email',
  /**
   * @param {object} message normalized comms message
   * @param {object} config  { host, port?, secure?, user?, pass?, from?, to:[] }
   * @param {object} deps    { createTransport }  (injected for tests)
   */
  async send(message, config = {}, deps = {}) {
    const createTransport = deps.createTransport || nodemailer.createTransport;
    const recipients = Array.isArray(config.to) ? config.to.filter(Boolean) : [];
    if (!config.host) throw new Error('email channel requires an SMTP host');
    if (recipients.length === 0) throw new Error('email channel requires at least one recipient');

    const transport = createTransport({
      host: config.host,
      port: config.port || 587,
      secure: !!config.secure,
      auth: config.user ? { user: config.user, pass: config.pass } : undefined,
    });

    const count = message.count && message.count > 1 ? ` (x${message.count})` : '';
    await transport.sendMail({
      from: config.from || 'noreply@waiveo.local',
      to: recipients.join(', '),
      subject: `[Waiveo] ${message.title}${count}`,
      text: `${message.body || message.title}\n\nSource: ${message.source || 'system'} · Level: ${message.level}`,
      html: formatHtml(message),
    });
    return { ok: true };
  },
};

export default emailProvider;
