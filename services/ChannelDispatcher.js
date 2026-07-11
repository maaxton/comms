/**
 * ChannelDispatcher (comms-channel@1 router, Wave 6.3, spec §7.2 / D8).
 *
 * Routes a normalized comms message to the ENABLED channels whose delivery makes
 * sense at the message's level: dispatch only when level >= the configured
 * threshold. Per spec, external channels receive COALESCED notifications only — the
 * hub calls dispatch() on the FIRST occurrence of a coalesce group, never on the
 * silent folds, so a flapping source is one delivery, not a storm.
 *
 * NOT silent-failure: a channel throwing does not crash the hub or abort sibling
 * channels, but each failure is logged AND returned as { channel, ok:false, error }
 * so the hub can surface it as a visible comms message. A missing channel config or
 * below-threshold level is a deliberate no-op (returns {skipped:true} / empty).
 *
 * Channel SECRETS (SMTP pass, sensitive webhook url) live in comms-owned system
 * secrets — resolveSecret() fetches them and they are merged into channel config at
 * dispatch time, never persisted in comms config as plaintext.
 */
import { LEVELS } from './routing.js';

// Which system-secret key backs each channel's sensitive field.
const CHANNEL_SECRETS = {
  email: { pass: 'comms.smtp_pass' },
  webhook: { url: 'comms.webhook_url' },
};

export class ChannelDispatcher {
  /**
   * @param {object} deps
   * @param {() => Promise<object>} deps.getConfig  resolves the channel config
   *   { threshold, email:{enabled,...}, webhook:{enabled,...} }
   * @param {(key:string)=>Promise<string|null>} [deps.resolveSecret]  system-secret reader
   * @param {object} deps.providers  { email, webhook } provider instances
   * @param {(msg:string, level?:string)=>void} [deps.log]
   */
  constructor({
    getConfig, resolveSecret, providers, log,
  }) {
    this.getConfig = getConfig;
    this.resolveSecret = resolveSecret || (async () => null);
    this.providers = providers || {};
    this.log = log || (() => {});
  }

  /**
   * Merge any comms-owned secret into a channel's config (secret wins only when the
   * config field is empty, so an explicit non-secret value is still honoured).
   */
  async _resolveChannelConfig(channel, config) {
    const secretMap = CHANNEL_SECRETS[channel];
    if (!secretMap) return config;
    const resolved = { ...config };
    for (const [field, secretKey] of Object.entries(secretMap)) {
      if (resolved[field]) continue;
      try {
        const val = await this.resolveSecret(secretKey);
        if (val != null) resolved[field] = val;
      } catch (err) {
        this.log(`comms: failed to resolve secret '${secretKey}' for channel '${channel}': ${err.message}`, 'warn');
      }
    }
    return resolved;
  }

  /**
   * Dispatch a message to enabled channels.
   * @returns {Promise<{skipped?:boolean, results?:Array}>}
   */
  async dispatch(message) {
    let cfg;
    try {
      cfg = (await this.getConfig()) || {};
    } catch (err) {
      this.log(`comms: failed to read channel config: ${err.message}`, 'error');
      return { skipped: true, error: err.message };
    }

    const threshold = LEVELS[cfg.threshold] ?? LEVELS.warning;
    const level = LEVELS[message.level] ?? LEVELS.info;
    if (level < threshold) return { skipped: true };

    const results = [];
    for (const channel of ['email', 'webhook']) {
      const chanCfg = cfg[channel];
      if (!chanCfg || !chanCfg.enabled) continue;
      const provider = this.providers[channel];
      if (!provider) {
        this.log(`comms: no provider registered for channel '${channel}'`, 'error');
        results.push({ channel, ok: false, error: 'provider not registered' });
        continue;
      }
      try {
        const resolved = await this._resolveChannelConfig(channel, chanCfg);
        await provider.send(message, resolved);
        results.push({ channel, ok: true });
      } catch (err) {
        // Deliberate visibility — never swallowed.
        this.log(`comms channel '${channel}' delivery failed: ${err.message}`, 'error');
        results.push({ channel, ok: false, error: err.message });
      }
    }
    return { results };
  }
}

export default ChannelDispatcher;
