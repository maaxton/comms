/**
 * comms extension — notification hub + inbox + coalescing + channel providers
 * (Wave 6.3, spec §7.2 / D8). REQUIRED + baked. `requires: ['system']` so it loads
 * AFTER system and can own its channel secrets there.
 *
 * HUB: subscribes ctx.platform.globalEventBus to a curated allowlist of NOTABLE
 * events (routing.js), normalizes each to an inbox message, and persists to the
 * extension-owned `comms_messages` table. Listeners are removed on ctx.onDestroy so
 * a hot-reload never leaks a duplicate subscription.
 *
 * COALESCING (D8): a burst of the same coalesceKey within a window folds into ONE
 * row with a count; only the first occurrence fans out to channels (no storm).
 *
 * CHANNELS (comms-channel@1): email (nodemailer) + webhook (slack/discord/generic).
 * Routed by level>=threshold. Credentials are comms-OWNED system secrets (set via
 * ctx.services.system.setSecret → owner 'comms' → readable back by comms). Delivery
 * failures are surfaced as visible comms messages, never silently swallowed.
 *
 * Sub-modules are token-busted (loader cache-bust) so a hot-reload/catalog update
 * gets fresh copies; module singletons are (re)built on every init().
 */
const RELOAD_TOKEN = new URL(import.meta.url).searchParams.get('t') ?? Date.now();
const subModule = (rel) => `${new URL(rel, import.meta.url).href}?t=${RELOAD_TOKEN}`;

const [
  { CommsHub },
  { ChannelDispatcher },
  { NOTABLE_EVENTS, LEVELS },
  { emailProvider },
  { webhookProvider },
] = await Promise.all([
  import(subModule('./services/CommsHub.js')),
  import(subModule('./services/ChannelDispatcher.js')),
  import(subModule('./services/routing.js')),
  import(subModule('./services/channels/emailProvider.js')),
  import(subModule('./services/channels/webhookProvider.js')),
]);

const DEFAULT_WINDOW_MS = 5 * 60 * 1000;
const CHANNELS_KEY = 'channels';
const OVERRIDES_KEY = 'routing.overrides';
const WINDOW_KEY = 'coalesce.windowMs';

// Channel config fields that are SECRETS — never stored in ctx.config; set/read via
// comms-owned system secrets. Maps an incoming PUT field → system secret key.
const SECRET_FIELDS = { smtpPass: 'comms.smtp_pass', webhookUrl: 'comms.webhook_url' };

// ============================================================
// Module-scoped singletons — (re)built in init(ctx). A fresh (token-busted) module
// instance per load starts these null, so a hot-reload never leaves a stale binding
// or a leaked event-bus subscription.
// ============================================================
let hub = null;
let dispatcher = null;
let commsServices = null; // init ctx.services (caller='comms') for system secret I/O

const ready = () => !!hub;
const notReady = () => ({ status: 503, success: false, error: 'comms extension not initialised' });

function requireAdmin(ctx) {
  if (!ctx.user || ctx.user.role !== 'admin') {
    return { status: 403, success: false, error: 'Admin role required' };
  }
  return null;
}

/** Non-secret channel config (safe to return over HTTP — never carries plaintext creds). */
function readChannelConfig(ctx) {
  return ctx.config.get(CHANNELS_KEY, {
    threshold: 'warning',
    email: {
      enabled: false, host: '', port: 587, secure: false, from: '', to: [], user: '',
    },
    webhook: { enabled: false, type: 'generic' },
  });
}

export default {
  name: 'comms',
  description: 'Notification hub + inbox + coalescing + channel providers.',
  provides: ['comms'],
  requires: ['system'],

  // === Data (extension-owned; prefixed → comms_messages) ===
  data: {
    messages: {
      table: 'comms_messages',
      fields: {
        source: 'string:default(system)',
        level: 'string:default(info)', // info | warning | error
        title: 'string:required',
        body: 'text',
        event_type: 'string',
        coalesce_key: 'string',
        payload: 'json',
        count: 'integer:default(1)',
        read: 'integer:default(0)',
        last_at: 'integer:default(0)', // epoch ms of latest occurrence (coalescing)
      },
      indexes: [
        { name: 'idx_comms_messages_coalesce', columns: ['coalesce_key'] },
        { name: 'idx_comms_messages_read', columns: ['read'] },
      ],
    },
  },

  // === Navigation (sidebar) — the inbox page at /ext/comms ===
  nav: [
    {
      label: 'Notifications',
      icon: 'M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9',
      path: '/ext/comms',
      order: 22,
    },
  ],

  // === UI contributions (Wave-5 slot) — a compact unread summary on the home page ===
  contributions: {
    homeCards: [
      {
        componentPath: 'inbox-card',
        label: 'Notifications',
        icon: 'M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9',
        order: 15,
      },
    ],
  },

  // === Cross-extension SERVICE — notify() (spec §7.2). Source is attributed from
  // the kernel-set caller; an HTTP caller must pass an explicit source. ===
  services: {
    notify: async (ctx, params = {}) => {
      if (!ready()) { const e = new Error('comms not initialised'); e.code = 'E_NOT_READY'; throw e; }
      const source = ctx.caller?.extension || params.source || 'system';
      const level = ['info', 'warning', 'error'].includes(params.level) ? params.level : 'info';
      if (!params.title) { const e = new Error('notify requires a title'); e.code = 'E_BAD_REQUEST'; throw e; }
      const { row } = await hub.ingest({
        source,
        level,
        title: params.title,
        body: params.body || '',
        eventType: 'comms:notify',
        coalesceKey: params.coalesceKey || `comms:notify:${source}:${params.title}`,
        payload: params.data || null,
      });
      return { id: row.id };
    },
  },

  // === HTTP routes (auto-prefixed /api/extensions/comms) ===
  routes: {
    'GET /ping': async () => ({ ok: true, comms: true }),

    // ---- Inbox — any authenticated session may read/consume it (spec 2026-07-10
    // Part B); channel config below stays admin-only. ----
    'GET /inbox': async (ctx) => {
      if (!ready()) return notReady();
      const unread = ctx.query.unread === '1' || ctx.query.unread === 'true';
      const level = ['info', 'warning', 'error'].includes(ctx.query.level) ? ctx.query.level : undefined;
      const limit = Math.min(parseInt(ctx.query.limit, 10) || 100, 500);
      try {
        const messages = await hub.list({ unread, level, limit });
        return { success: true, messages };
      } catch (err) {
        return { status: 500, success: false, error: err.message };
      }
    },

    'GET /inbox/unread-count': async () => {
      if (!ready()) return notReady();
      try {
        return { success: true, count: await hub.unreadCount() };
      } catch (err) {
        return { status: 500, success: false, error: err.message };
      }
    },

    'POST /inbox/read-all': async () => {
      if (!ready()) return notReady();
      try {
        const updated = await hub.markAllRead();
        return { success: true, updated };
      } catch (err) {
        return { status: 500, success: false, error: err.message };
      }
    },

    'POST /inbox/:id/read': async (ctx) => {
      if (!ready()) return notReady();
      try {
        const updated = await hub.markRead(ctx.params.id);
        return { success: true, updated };
      } catch (err) {
        return { status: 500, success: false, error: err.message };
      }
    },

    'DELETE /inbox/:id': async (ctx) => {
      if (!ready()) return notReady();
      try {
        const deleted = await hub.remove(ctx.params.id);
        return { success: true, deleted };
      } catch (err) {
        return { status: 500, success: false, error: err.message };
      }
    },

    // ---- Channels config (enable/disable + threshold). Secrets are set here but
    // written to system secrets, NEVER returned. ----
    'GET /channels': async (ctx) => {
      const denied = requireAdmin(ctx); if (denied) return denied;
      if (!ready()) return notReady();
      const config = readChannelConfig(ctx);
      // Report which secrets are set WITHOUT returning any value.
      const secretsSet = {};
      try {
        for (const [field, key] of Object.entries(SECRET_FIELDS)) {
          secretsSet[field] = !!(await commsServices.system.getSecret({ key }));
        }
      } catch { /* system unavailable → treat as unset */ }
      return { success: true, config, secretsSet };
    },

    'PUT /channels': async (ctx) => {
      const denied = requireAdmin(ctx); if (denied) return denied;
      if (!ready()) return notReady();
      const body = ctx.body || {};
      // Split secret fields out — they go to system secrets, never to ctx.config.
      const next = readChannelConfig(ctx);
      if (body.threshold && ['info', 'warning', 'error'].includes(body.threshold)) next.threshold = body.threshold;
      if (body.email && typeof body.email === 'object') {
        const { pass, ...safe } = body.email; // never persist the password in config
        next.email = { ...next.email, ...safe };
        if (pass) {
          try { await commsServices.system.setSecret({ key: SECRET_FIELDS.smtpPass, value: pass }); } catch (err) {
            return { status: err.statusCode || 500, success: false, error: `failed to store SMTP password: ${err.message}` };
          }
        }
      }
      if (body.webhook && typeof body.webhook === 'object') {
        const { url, ...safe } = body.webhook; // url may carry a token → store as secret
        next.webhook = { ...next.webhook, ...safe };
        if (url) {
          try { await commsServices.system.setSecret({ key: SECRET_FIELDS.webhookUrl, value: url }); } catch (err) {
            return { status: err.statusCode || 500, success: false, error: `failed to store webhook url: ${err.message}` };
          }
        }
      }
      ctx.config.set(CHANNELS_KEY, next);
      return { success: true, config: next };
    },
  },

  // === Lifecycle ===
  init: async (ctx) => {
    commsServices = ctx.services;
    const platform = ctx.platform || {};

    // Channel dispatcher — reads live channel config + resolves comms-owned secrets.
    dispatcher = new ChannelDispatcher({
      getConfig: async () => {
        const config = ctx.config.get(CHANNELS_KEY, { threshold: 'warning' });
        return config;
      },
      resolveSecret: async (key) => {
        try {
          return await ctx.services.system.getSecret({ key });
        } catch (err) {
          ctx.log(`comms: could not resolve channel secret '${key}': ${err.message}`, 'warn');
          return null;
        }
      },
      providers: { email: emailProvider, webhook: webhookProvider },
      log: (m, level) => ctx.log(m, level),
    });

    // The hub — persists to the extension-owned messages table.
    hub = new CommsHub({
      data: ctx.data.messages,
      dispatcher,
      getOverrides: () => ctx.config.get(OVERRIDES_KEY, {}),
      getWindowMs: () => ctx.config.get(WINDOW_KEY, DEFAULT_WINDOW_MS),
      // Raw (unprefixed) platform broadcaster — the hub emits fully-qualified event
      // names itself (comms:message, comms:unread_count), so ctx.broadcast's
      // auto-prefixing would double up the namespace.
      broadcast: platform.broadcast,
      log: (m, level) => ctx.log(m, level),
    });

    // Subscribe the hub to the curated allowlist on the SAME globalEventBus core.
    // The listener factory is defined OUTSIDE the loop (no per-iteration closure over
    // a mutable outer binding) and routes to the CURRENT hub singleton each fire.
    if (platform.globalEventBus) {
      const bus = platform.globalEventBus;
      const listeners = new Map();
      const makeListener = (eventType) => (data) => {
        if (!hub) return; // unsubscribed/reloading — ignore late events
        hub.handleEvent(eventType, data).catch((err) => ctx.log(`comms: ingest '${eventType}' failed: ${err.message}`, 'error'));
      };
      for (const eventType of NOTABLE_EVENTS) {
        const listener = makeListener(eventType);
        bus.on(eventType, listener);
        listeners.set(eventType, listener);
      }
      ctx.log(`comms hub subscribed to ${listeners.size} notable event types`);

      // Remove every listener on unload/hot-reload — ctx.onDestroy is the only
      // teardown hook the loader invokes; a leaked subscription would double-ingest.
      ctx.onDestroy(async () => {
        for (const [eventType, listener] of listeners) bus.off(eventType, listener);
        listeners.clear();
        hub = null;
        dispatcher = null;
        commsServices = null;
      });
    } else {
      ctx.log('comms loaded WITHOUT ctx.platform.globalEventBus — the hub will not receive events', 'warn');
      ctx.onDestroy(async () => { hub = null; dispatcher = null; commsServices = null; });
    }

    ctx.log('comms extension loaded (notification hub + inbox + coalescing + channels)');
  },
};

// Named re-exports for unit tests (the loader only reads the default export).
export { LEVELS };
