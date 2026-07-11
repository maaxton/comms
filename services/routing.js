/**
 * comms routing/normalization (Wave 6.3, spec §7.2 / D8) — PURE, no I/O.
 *
 * Two responsibilities:
 *  1. The NOTABLE allowlist: which globalEventBus events the hub subscribes to and
 *     how each maps to an inbox message {source, level, title, body, coalesceKey}.
 *     An event NOT on the allowlist normalizes to `null` (the hub ignores it) — the
 *     hub only ever subscribes to NOTABLE_EVENTS, but normalizeEvent stays defensive.
 *  2. Level routing (D8): a per-source DEFAULT level, overridable by a small config
 *     of per-source OR per-event overrides (per-event wins). This is "routing v1":
 *     level defaults + per-source overrides, with coalescing handled by coalesceKey.
 *
 * coalesceKey folds a burst of the SAME logical event (same subject) into one inbox
 * row with a count — a flapping extension yields one folding entry, not a storm.
 */

// Ordered level tiers — used for threshold comparison in the ChannelDispatcher.
export const LEVELS = Object.freeze({ info: 0, warning: 1, error: 2 });

const first = (...vals) => vals.find((v) => v !== undefined && v !== null);
const subj = (data) => String(first(data.name, data.extension, data.deviceId, data.device_id, data.id, ''));

// Curated allowlist. Each spec: { source, level, title(data), body(data), key(data) }.
// key() derives the coalesceKey — a stable identity for folding repeats.
export const NOTABLE = Object.freeze({
  'backup:completed': {
    source: 'backups',
    level: 'info',
    title: (d) => `Backup completed${d.name ? `: ${d.name}` : ''}`,
    body: (d) => `Backup "${d.name || 'backup'}" completed successfully.`,
    key: (d) => `backup:completed:${d.name || ''}`,
  },
  'backup:failed': {
    source: 'backups',
    level: 'error',
    title: (d) => `Backup failed${d.name ? `: ${d.name}` : ''}`,
    body: (d) => `Backup "${d.name || 'backup'}" failed: ${d.error_message || d.error || 'unknown error'}`,
    key: (d) => `backup:failed:${d.name || ''}`,
  },
  'extension:update_available': {
    source: 'marketplace',
    level: 'info',
    title: (d) => `Update available: ${d.displayName || subj(d)}`,
    body: (d) => `v${d.fromVersion || '?'} → v${d.toVersion} — open Extensions to apply it.`,
    key: (d) => `update-available:${subj(d)}`,
  },
  'extension:breaker_tripped': {
    source: 'system',
    level: 'error',
    title: (d) => `Extension circuit breaker tripped: ${d.extension || 'unknown'}`,
    body: (d) => `The health circuit breaker tripped for "${d.extension || 'unknown'}"`
      + `${d.reason ? ` (${d.reason})` : ''}. Repeated failures were detected.`,
    key: (d) => `extension:breaker_tripped:${d.extension || ''}`,
  },
  'extension:installed': {
    source: 'marketplace',
    level: 'info',
    title: (d) => `Extension installed: ${subj(d)}`,
    body: (d) => `Extension "${subj(d)}" was installed.`,
    key: (d) => `extension:installed:${subj(d)}`,
  },
  'device:offline': {
    source: 'device-discovery',
    level: 'warning',
    title: (d) => `Device offline: ${subj(d) || 'device'}`,
    body: (d) => `Device "${subj(d) || 'unknown'}" went offline.`,
    key: (d) => `device:offline:${subj(d)}`,
  },
});

export const NOTABLE_EVENTS = Object.freeze(Object.keys(NOTABLE));

/**
 * Resolve the effective level for an event (D8 routing v1).
 * @param {string} source     originating source (spec's `source` attribution)
 * @param {string} eventType  the raw event name
 * @param {string} defaultLevel  the allowlist default
 * @param {object} overrides   { [eventType|source]: 'info'|'warning'|'error' } — per-event wins
 */
export function resolveLevel(source, eventType, defaultLevel, overrides = {}) {
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, eventType)) return overrides[eventType];
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, source)) return overrides[source];
  return defaultLevel;
}

/**
 * Normalize a globalEventBus event into an inbox message, or null if not notable.
 * @param {string} eventType
 * @param {object} data      the event payload
 * @param {object} overrides D8 level overrides (per-source or per-event)
 */
export function normalizeEvent(eventType, data = {}, overrides = {}) {
  const spec = NOTABLE[eventType];
  if (!spec) return null;
  const d = data || {};
  return {
    source: spec.source,
    level: resolveLevel(spec.source, eventType, spec.level, overrides),
    title: spec.title(d),
    body: spec.body(d),
    eventType,
    coalesceKey: spec.key(d),
    payload: d,
  };
}
