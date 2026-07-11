/**
 * webhook channel provider (comms-channel@1, Wave 6.3, spec §7.2).
 *
 * Generalizes the backups NotificationService slack/discord/generic formatter
 * switch off its backup-coupled shape onto the normalized comms message
 * {source, level, title, body, count}. Discord/Twilio/mobile are LATER (D8) — the
 * provider interface { id, send(message, config, deps?) } is all that's needed to
 * add them; only email + webhook ship in v1.
 *
 * `fetch` is injected via deps so tests never make a real HTTP request.
 */

const LEVEL_COLOR = { info: '#2eb67d', warning: '#ffaa00', error: '#e01e5a' };

/**
 * Format the outbound payload for a webhook service type.
 * @param {string} serviceType  'slack' | 'discord' | 'generic' (default)
 * @param {object} message      normalized comms message
 */
export function formatWebhookPayload(serviceType, message) {
  const color = LEVEL_COLOR[message.level] || LEVEL_COLOR.info;
  const count = message.count && message.count > 1 ? ` (x${message.count})` : '';
  const text = `${message.title}${count}`;

  switch (String(serviceType || 'generic').toLowerCase()) {
    case 'slack':
      return {
        text,
        attachments: [{
          color,
          fields: [
            { title: 'Source', value: message.source || 'system', short: true },
            { title: 'Level', value: message.level, short: true },
            { title: 'Details', value: message.body || '', short: false },
          ],
        }],
      };

    case 'discord':
      return {
        content: text,
        embeds: [{
          title: message.title,
          description: message.body || '',
          color: parseInt(color.replace('#', ''), 16),
          fields: [
            { name: 'Source', value: message.source || 'system', inline: true },
            { name: 'Level', value: message.level, inline: true },
          ],
          timestamp: new Date().toISOString(),
        }],
      };

    default:
      return {
        source: message.source,
        level: message.level,
        title: message.title,
        body: message.body,
        count: message.count || 1,
      };
  }
}

export const webhookProvider = {
  id: 'webhook',
  /**
   * @param {object} message  normalized comms message
   * @param {object} config   { url, type?, headers? }
   * @param {object} deps     { fetchImpl }  (injected for tests)
   */
  async send(message, config = {}, deps = {}) {
    const fetchImpl = deps.fetchImpl || fetch;
    if (!config.url) throw new Error('webhook channel requires a url');
    const payload = formatWebhookPayload(config.type, message);
    const res = await fetchImpl(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(config.headers || {}) },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`webhook delivery failed: ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
    }
    return { ok: true };
  },
};

export default webhookProvider;
