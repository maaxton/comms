/**
 * CommsHub (Wave 6.3, spec §7.2 / D8) — the notification hub + inbox core.
 *
 * Owns the ingest path: a normalized message is either FOLDED into an existing
 * unread row that shares its coalesceKey within the coalesce window (count++, body +
 * last_at refreshed), or inserted as a new inbox row. Coalescing is what turns a
 * flapping source into ONE folding inbox entry instead of N rows — and only the
 * FIRST occurrence of a group fans out to external channels (the folds are silent),
 * so a flap is one delivery, not a storm.
 *
 * The hub is transport-agnostic: it takes an injected `data` table proxy
 * (ctx.data.messages), an optional `dispatcher` (channels), an optional `broadcast`
 * (WS unread/live), and pure `normalize` from routing.js. It NEVER imports globalEventBus
 * directly — the extension init wires the subscription and calls handleEvent().
 */
import { normalizeEvent, LEVELS } from './routing.js';

const DEFAULT_WINDOW_MS = 5 * 60 * 1000; // 5 min (spec §7.2 anti-fatigue window)

export class CommsHub {
  /**
   * @param {object} deps
   * @param {object} deps.data        ctx.data.messages table proxy (comms_messages)
   * @param {object} [deps.dispatcher] ChannelDispatcher (may be null → inbox only)
   * @param {() => object} [deps.getOverrides] D8 level overrides accessor
   * @param {() => number} [deps.getWindowMs] coalesce window accessor
   * @param {(event:string, data:object)=>void} [deps.broadcast] WS broadcaster
   * @param {(msg:string, level?:string)=>void} [deps.log]
   */
  constructor({
    data, dispatcher, getOverrides, getWindowMs, broadcast, log,
  }) {
    this.data = data;
    this.dispatcher = dispatcher || null;
    this.getOverrides = getOverrides || (() => ({}));
    this.getWindowMs = getWindowMs || (() => DEFAULT_WINDOW_MS);
    this.broadcast = broadcast || (() => {});
    this.log = log || (() => {});
    // Serialize ingest so coalescing is ATOMIC: a synchronous burst of bus emits
    // starts N concurrent async ingests, and without a mutex each would read
    // "no existing row" before any commits → N rows instead of one folded row.
    // A single promise chain makes the read-modify-write per message strictly
    // sequential (the flap test depends on this).
    this._chain = Promise.resolve();
  }

  /** Entry point from the globalEventBus subscription. Ignores non-notable events. */
  async handleEvent(eventType, data) {
    let normalized;
    try {
      normalized = normalizeEvent(eventType, data, this.getOverrides() || {});
    } catch (err) {
      this.log(`comms: normalize failed for '${eventType}': ${err.message}`, 'error');
      return null;
    }
    if (!normalized) return null;
    return this.ingest(normalized);
  }

  /**
   * Persist (coalescing) a normalized message, fan out on first occurrence, and push
   * the live unread count. Serialized through _chain so concurrent ingests coalesce
   * deterministically. Returns { row, coalesced }.
   */
  ingest(msg) {
    const run = () => this._ingest(msg);
    // Chain sequentially; a failure in one ingest must not break the chain for the next.
    const result = this._chain.then(run, run);
    this._chain = result.then(() => undefined, () => undefined);
    return result;
  }

  async _ingest(msg) {
    const { row, coalesced } = await this._coalesceOrInsert(msg);

    // Live surfacing of the new/updated message itself (best-effort; WS is optional).
    try {
      this.broadcast('comms:message', {
        id: row.id, source: row.source, level: row.level, title: row.title, count: row.count,
      });
    } catch (err) {
      this.log(`comms: broadcast failed: ${err.message}`, 'warn');
    }

    // External channels receive coalesced notifications ONLY (fan out once per group).
    if (!coalesced && this.dispatcher) {
      let out;
      try {
        out = await this.dispatcher.dispatch({ ...msg, count: row.count });
      } catch (err) {
        this.log(`comms: channel dispatch crashed: ${err.message}`, 'error');
      }
      if (out && Array.isArray(out.results)) {
        for (const r of out.results) {
          if (!r.ok) await this._recordChannelFailure(r.channel, r.error, msg);
        }
      }
    }

    // Live unread count — LAST step of the serialized ingest run (Task 2, spec Part B).
    await this._broadcastUnread();

    return { row, coalesced };
  }

  /** Best-effort: recompute unread and push it to connected clients. */
  async _broadcastUnread() {
    try {
      const count = await this.unreadCount();
      (this.broadcast || (() => {}))('comms:unread_count', { count });
    } catch { /* WS optional — never let a broadcast failure break a mutation */ }
  }

  /** Fold into a recent unread same-key row, else insert. */
  async _coalesceOrInsert(msg) {
    const configured = this.getWindowMs();
    const windowMs = (typeof configured === 'number' && configured >= 0) ? configured : DEFAULT_WINDOW_MS;
    const now = Date.now();

    let existing = null;
    if (msg.coalesceKey) {
      const rows = await this.data.findAll({
        where: { coalesce_key: msg.coalesceKey, read: 0 },
        orderBy: { id: 'DESC' },
        limit: 1,
      });
      const candidate = rows[0];
      if (candidate && now - (candidate.last_at || 0) <= windowMs) {
        existing = candidate;
      }
    }

    if (existing) {
      const count = (existing.count || 1) + 1;
      await this.data.update({ id: existing.id }, {
        count,
        title: msg.title,
        body: msg.body,
        level: msg.level,
        last_at: now,
      });
      return {
        row: {
          ...existing, count, level: msg.level, last_at: now,
        },
        coalesced: true,
      };
    }

    const row = await this.data.create({
      source: msg.source,
      level: msg.level,
      title: msg.title,
      body: msg.body,
      event_type: msg.eventType,
      coalesce_key: msg.coalesceKey || null,
      payload: msg.payload || null,
      count: 1,
      read: 0,
      last_at: now,
    });
    return { row, coalesced: false };
  }

  /**
   * A channel delivery failure is itself a visible comms message (deliberate — spec
   * §7.2 "NOT silent-failure"). Routed through the SAME coalescing path normal
   * messages use (`_coalesceOrInsert`, keyed on `channel_failure:<channel>`) so a
   * persistently-broken channel folds repeated failures into ONE row with a count
   * instead of flooding the inbox with one row per failed event (cross-wave
   * review). Deliberately calls `_coalesceOrInsert` directly rather than
   * `ingest()`/`_ingest()` — those broadcast + fan out to channels, and a channel
   * failure must NEVER re-dispatch or re-enter ingest (no-loop property: a broken
   * channel can't cause itself to be retried into another failure).
   */
  async _recordChannelFailure(channel, error, original) {
    try {
      await this._coalesceOrInsert({
        source: 'comms',
        level: 'error',
        title: `Notification channel "${channel}" failed`,
        body: `Failed to deliver "${original.title}" via ${channel}: ${error}`,
        eventType: 'comms:channel_failure',
        coalesceKey: `comms:channel_failure:${channel}`,
        payload: { channel, error, of: original.eventType },
      });
    } catch (err) {
      this.log(`comms: failed to record channel failure: ${err.message}`, 'error');
    }
  }

  // ---- Inbox queries (backing the admin routes + frontend) ----

  async list({ unread, level, limit = 100 } = {}) {
    const where = {};
    if (unread === true) where.read = 0;
    if (level && LEVELS[level] !== undefined) where.level = level;
    const rows = await this.data.findAll({
      where: Object.keys(where).length ? where : undefined,
      orderBy: { id: 'DESC' },
      limit,
    });
    return rows;
  }

  async unreadCount() {
    return this.data.count({ read: 0 });
  }

  async markRead(id) {
    const result = await this.data.update({ id }, { read: 1 });
    await this._broadcastUnread();
    return result;
  }

  async markAllRead() {
    // update() refuses an empty where; scope to the unread set.
    const result = await this.data.update({ read: 0 }, { read: 1 });
    await this._broadcastUnread();
    return result;
  }

  async remove(id) {
    const result = await this.data.delete({ id });
    await this._broadcastUnread();
    return result;
  }
}

export default CommsHub;
