import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';

/**
 * High-Performance In-Memory Cached & Debounced Turso Auth Adapter for Baileys
 * 
 * Features:
 * - 100% In-Memory Reads: Keys are retrieved at 0ms RAM speed.
 * - Instant Creds Persistence: Credentials write immediately to Turso so pairing is reliable.
 * - Clean teardown & cleanup on session resets.
 * - Serialized Background Flush Queue: Never overwhelms Turso with parallel HTTPS requests.
 * - Prevents event-loop starvation and WhatsApp 428 (connectionLost) disconnects.
 * - Completely persists session across restarts to Turso.
 */
export async function useTursoAuthState(client, sessionId = 'main_wa_session') {
  const memoryCache = new Map();
  const pendingKeyWrites = new Map();
  let credsDirty = false;
  let isFlushing = false;
  let isCleanedUp = false;
  let flushTimer = null;
  let flushRequested = false;

  // 1. Fetch credentials from Turso on startup
  const credsRes = await client.execute({
    sql: 'SELECT value FROM wa_auth_sessions WHERE session_id = ? AND key_id = ? LIMIT 1',
    args: [sessionId, 'creds']
  });

  let creds;
  if (credsRes.rows.length > 0) {
    creds = JSON.parse(credsRes.rows[0].value, BufferJSON.reviver);
    // Presence-only diagnostic (never log key material). If this says
    // registered: false while a QR keeps appearing, the stored row is empty or
    // was reset, not a network problem.
    console.log(`🔐 Loaded stored WhatsApp session from Turso (registered: ${creds?.registered === true}).`);
  } else {
    creds = initAuthCreds();
    console.log('🔐 No stored WhatsApp session found in Turso; a pairing QR will be generated.');
  }

  // Coalesce writes: flush shortly after a change instead of waiting for the
  // periodic sweep. This shrinks the window where an abrupt Render restart can
  // lose the newest keys and leave a partially persisted (broken) session.
  let flushToTurso;
  const scheduleFlush = (delay = 50) => {
    if (isCleanedUp || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      Promise.resolve(flushToTurso()).catch(() => {});
    }, delay);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  };

  // Wait for an in-flight flush to finish (used during shutdown/cleanup so we
  // never clear the pending queue while a batch is still being written).
  const waitForFlushIdle = async (maxMs = 8000) => {
    const startedAt = Date.now();
    while (isFlushing && Date.now() - startedAt < maxMs) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };

  // Serialized background flush worker
  flushToTurso = async (force = false) => {
    if (isFlushing) {
      // A flush is already in flight; make sure the worker runs again so this
      // newly queued change is not skipped.
      flushRequested = true;
      return;
    }
    if (isCleanedUp && !force) return;
    if (!credsDirty && pendingKeyWrites.size === 0) return;

    isFlushing = true;
    try {
      // 1. Flush creds if dirty. Keep the dirty flag set until the write
      // succeeds, otherwise a transient Turso error would drop the update.
      if (credsDirty) {
        const serializedCreds = JSON.stringify(creds, BufferJSON.replacer);
        await client.execute({
          sql: `INSERT INTO wa_auth_sessions (session_id, key_id, value, updated_at)
                VALUES (?, 'creds', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(session_id, key_id) 
                DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
          args: [sessionId, serializedCreds]
        });
        credsDirty = false;
      }

      // 2. Flush pending keys in batches of up to 150 statements
      if (pendingKeyWrites.size > 0) {
        const batchKeys = Array.from(pendingKeyWrites.keys()).slice(0, 150);
        const statements = [];

        for (const keyId of batchKeys) {
          const val = pendingKeyWrites.get(keyId);

          if (val) {
            statements.push({
              sql: `INSERT INTO wa_auth_sessions (session_id, key_id, value, updated_at)
                    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
                    ON CONFLICT(session_id, key_id) 
                    DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
              args: [sessionId, keyId, val]
            });
          } else {
            statements.push({
              sql: 'DELETE FROM wa_auth_sessions WHERE session_id = ? AND key_id = ?',
              args: [sessionId, keyId]
            });
          }
        }

        if (statements.length > 0) {
          await client.batch(statements, 'write');
        }

        // Successfully written; remove flushed keys from pending queue
        for (const keyId of batchKeys) {
          pendingKeyWrites.delete(keyId);
        }
      }
    } catch (err) {
      if (!isCleanedUp) {
        console.warn('⚠️ Turso background sync warning:', err.message);
      }
    } finally {
      isFlushing = false;
      if (flushRequested && !isCleanedUp) {
        flushRequested = false;
        scheduleFlush(25);
      }
    }
  };

  // Safety-net sweep in case a scheduled flush was suppressed or failed.
  const flushInterval = setInterval(() => flushToTurso(), 1000);
  flushInterval.unref();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!ids || ids.length === 0) return data;

          const missingIds = [];

          // 1. Instant RAM lookup
          for (const id of ids) {
            const cacheKey = `${type}-${id}`;
            if (memoryCache.has(cacheKey)) {
              let val = memoryCache.get(cacheKey);
              if (val !== null && val !== undefined) {
                if (type === 'app-state-sync-key' && val) {
                  val = proto.Message.AppStateSyncKeyData.fromObject(val);
                }
                data[id] = val;
              }
            } else if (pendingKeyWrites.has(cacheKey) && pendingKeyWrites.get(cacheKey) === null) {
              // Tombstoned for deletion in pending writes, don't resurrect from DB
              memoryCache.set(cacheKey, null);
            } else {
              missingIds.push(id);
            }
          }

          // 2. Fetch missing keys from Turso only if not in RAM
          if (missingIds.length > 0 && !isCleanedUp) {
            try {
              const placeholders = missingIds.map(() => '?').join(',');
              const keyIds = missingIds.map(id => `${type}-${id}`);

              const res = await client.execute({
                sql: `SELECT key_id, value FROM wa_auth_sessions WHERE session_id = ? AND key_id IN (${placeholders})`,
                args: [sessionId, ...keyIds]
              });

              const foundKeys = new Set();
              for (const row of res.rows) {
                foundKeys.add(row.key_id);
                const rawId = row.key_id.substring(type.length + 1);
                let parsed = JSON.parse(row.value, BufferJSON.reviver);
                if (type === 'app-state-sync-key' && parsed) {
                  parsed = proto.Message.AppStateSyncKeyData.fromObject(parsed);
                }
                memoryCache.set(row.key_id, parsed);
                data[rawId] = parsed;
              }

              // Cache negative lookups so missing keys don't trigger repeated DB queries
              for (const id of missingIds) {
                const kId = `${type}-${id}`;
                if (!foundKeys.has(kId)) {
                  memoryCache.set(kId, null);
                }
              }
            } catch (err) {
              console.warn(`Failed to fetch keys ${type} from Turso:`, err.message);
            }
          }

          return data;
        },
        set: async (data) => {
          if (isCleanedUp) return;
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const keyId = `${category}-${id}`;

              if (value) {
                // Update RAM cache immediately (0ms)
                memoryCache.set(keyId, value);
                const serialized = JSON.stringify(value, BufferJSON.replacer);
                pendingKeyWrites.set(keyId, serialized);
              } else {
                // Tombstone in RAM cache so get() does not resurrect from DB before flush
                memoryCache.set(keyId, null);
                pendingKeyWrites.set(keyId, null);
              }
            }
          }
          // Flush almost immediately; the periodic sweep remains a safety net.
          scheduleFlush(50);
        }
      }
    },
    saveCreds: async () => {
      if (isCleanedUp) return;
      credsDirty = true;
      try {
        const serializedCreds = JSON.stringify(creds, BufferJSON.replacer);
        await client.execute({
          sql: `INSERT INTO wa_auth_sessions (session_id, key_id, value, updated_at)
                VALUES (?, 'creds', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(session_id, key_id) 
                DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
          args: [sessionId, serializedCreds]
        });
        credsDirty = false;
      } catch (err) {
        console.warn('Immediate creds flush warning:', err.message);
      }
    },
    flushRemaining: async () => {
      let loops = 0;
      while ((pendingKeyWrites.size > 0 || credsDirty) && loops < 20) {
        loops++;
        await flushToTurso(true);
        await waitForFlushIdle();
      }
    },
    cleanup: async () => {
      clearInterval(flushInterval);
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      try {
        let loops = 0;
        while ((pendingKeyWrites.size > 0 || credsDirty) && loops < 20) {
          loops++;
          await flushToTurso(true);
          await waitForFlushIdle();
        }
      } catch (_) {}
      isCleanedUp = true;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      memoryCache.clear();
      pendingKeyWrites.clear();
      credsDirty = false;
    }
  };
}
