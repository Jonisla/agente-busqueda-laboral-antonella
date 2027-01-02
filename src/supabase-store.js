const fs = require('fs');
const path = require('path');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const ENABLED = !!(SUPABASE_URL && SUPABASE_KEY);

const SENT_CONTACTS_PATH = path.join(__dirname, '..', 'data', 'sent-contacts.json');
const SEEN_PORTAL_IDS_PATH = path.join(__dirname, '..', 'data', 'seen-portal-offers.json');
const HISTORY_PATH = path.join(__dirname, '..', 'data', 'offers-history.json');

const HISTORY_LIMIT = 100;

const sentCache = { phones: {}, emails: {} };
const seenCache = new Set();
const pushedSeen = new Set();

// Historial de ofertas: se mantiene en memoria y se replica a Supabase
// (el disco de Render es efímero y se borra en cada deploy).
let historyCache = null;
const historyPushed = new Map(); // id -> firma de la última fila subida
let historySync = ENABLED; // se apaga si la tabla todavía no existe

function readLocal(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {}
  return fallback;
}

function writeLocal(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  } catch (e) {}
}

async function supabaseRequest(method, table, { query = '', body, prefer } = {}) {
  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json'
  };
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal:
      typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined
  });
  if (!res.ok) {
    throw new Error(`Supabase ${method} ${table}: HTTP ${res.status} ${await res.text()}`);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

async function init() {
  const localSent = readLocal(SENT_CONTACTS_PATH, { phones: {}, emails: {} });
  Object.assign(sentCache.phones, localSent.phones || {});
  Object.assign(sentCache.emails, localSent.emails || {});
  readLocal(SEEN_PORTAL_IDS_PATH, []).forEach((id) => seenCache.add(id));

  if (!ENABLED) {
    console.log('[STORE] Supabase no configurado, usando archivos locales');
    historyCache = readHistoryLocal();
    return;
  }

  try {
    const rows = await supabaseRequest('GET', 'sent_contacts', { query: '?select=kind,value,sent_at' });
    for (const row of rows) {
      const bucket = row.kind === 'phone' ? sentCache.phones : sentCache.emails;
      bucket[row.value] = { sentAt: row.sent_at };
    }
    const seenRows = await supabaseRequest('GET', 'seen_offers', { query: '?select=id' });
    for (const row of seenRows) {
      seenCache.add(row.id);
      pushedSeen.add(row.id);
    }
    console.log(`[STORE] Cargados ${rows.length} contactos y ${seenRows.length} ofertas desde Supabase`);
  } catch (err) {
    console.error('[STORE] Error cargando desde Supabase:', err.message);
  }

  await initHistory();
}

/** Carga el historial de ofertas desde Supabase (con fallback al archivo local). */
async function initHistory() {
  const local = readHistoryLocal();
  try {
    const rows = await supabaseRequest('GET', 'offer_history', {
      query: `?select=data&order=created_at.desc&limit=${HISTORY_LIMIT}`
    });
    const remote = rows.map((r) => r.data).filter((d) => d && d.id);
    const merged = mergeHistories(remote, local);
    historyCache = merged;
    for (const record of remote) historyPushed.set(record.id, historySignature(record));
    if (remote.length) {
      console.log(`[STORE] Cargados ${remote.length} registro(s) de historial desde Supabase`);
    }
    // Sube lo que exista solo en el disco local (por si el guardado anterior falló)
    saveOfferHistory(merged);
  } catch (err) {
    historyCache = local;
    if (isMissingTable(err)) {
      historySync = false;
      console.error(
        '[STORE] La tabla offer_history no existe en Supabase. Ejecutá supabase/schema.sql en el SQL Editor. ' +
        'Mientras tanto el historial se guarda solo en el disco local (se pierde en cada deploy).'
      );
    } else {
      console.error('[STORE] No se pudo cargar el historial desde Supabase:', err.message);
    }
  }
}

function readHistoryLocal() {
  const data = readLocal(HISTORY_PATH, []);
  return Array.isArray(data) ? data : [];
}

function isMissingTable(err) {
  const msg = String(err && err.message ? err.message : err);
  return /PGRST205|42P01|does not exist|schema cache/i.test(msg);
}

/**
 * Fila que se guarda en Supabase. No incluye la copia del perfil de Antonella
 * (se recarga desde data/antonella-profile.json cuando hace falta) para que
 * cada oferta ocupe ~2 KB en lugar de ~6 KB.
 */
function historyRow(record) {
  const { profile, ...data } = record;
  return {
    id: record.id,
    created_at: record.createdAt || new Date().toISOString(),
    source: record.source || null,
    applied: Boolean(record.applied),
    match_score: Number(record.analysis?.matchScore || 0),
    title: record.analysis?.jobDetails?.title || null,
    data
  };
}

function historySignature(record) {
  return JSON.stringify(historyRow(record));
}

function mergeHistories(remote, local) {
  const byId = new Map();
  // Supabase es la fuente de verdad: pisa cualquier copia local vieja
  // (el archivo del repo puede venir desactualizado tras un deploy).
  for (const record of local) byId.set(record.id, record);
  for (const record of remote) byId.set(record.id, record);
  return Array.from(byId.values())
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .slice(0, HISTORY_LIMIT);
}

/** Historial de ofertas en memoria (copia del array). */
function loadOfferHistory() {
  if (historyCache === null) historyCache = readHistoryLocal();
  return [...historyCache];
}

/**
 * Guarda el historial: escribe el espejo local y sube a Supabase solo los
 * registros nuevos o modificados (upsert por id).
 */
function saveOfferHistory(list) {
  const trimmed = (Array.isArray(list) ? list : []).slice(0, HISTORY_LIMIT).filter((r) => r && r.id);
  historyCache = trimmed;
  writeLocal(HISTORY_PATH, trimmed);

  if (!ENABLED || !historySync) return;

  const rows = [];
  for (const record of trimmed) {
    const signature = historySignature(record);
    if (historyPushed.get(record.id) === signature) continue;
    historyPushed.set(record.id, signature);
    rows.push(historyRow(record));
  }
  if (!rows.length) return;

  supabaseRequest('POST', 'offer_history', {
    body: rows,
    prefer: 'resolution=merge-duplicates'
  }).then(() => {
    console.log(`[STORE] Historial sincronizado con Supabase (${rows.length} registro(s))`);
  }).catch((err) => {
    // Si falló, se reintenta en el próximo guardado
    rows.forEach((r) => historyPushed.delete(r.id));
    if (isMissingTable(err)) {
      historySync = false;
      console.error('[STORE] Falta la tabla offer_history en Supabase. Ejecutá supabase/schema.sql en el SQL Editor.');
    } else {
      console.error('[STORE] Error guardando historial en Supabase:', err.message);
    }
  });
}

/** Actualiza un registro del historial (applied, pdf regenerado, etc.). */
function updateOfferHistoryRecord(recordId, patch = {}) {
  const history = loadOfferHistory();
  const idx = history.findIndex((h) => h.id === recordId);
  if (idx === -1) return false;
  history[idx] = { ...history[idx], ...patch };
  saveOfferHistory(history);
  return true;
}

function deleteOfferHistoryRecord(recordId) {
  const history = loadOfferHistory().filter((h) => h.id !== recordId);
  saveOfferHistory(history);
  historyPushed.delete(recordId);
  if (ENABLED && historySync) {
    supabaseRequest('DELETE', 'offer_history', { query: `?id=eq.${encodeURIComponent(recordId)}` })
      .catch((err) => console.error('[STORE] Error borrando oferta del historial:', err.message));
  }
  return true;
}

function loadSentContacts() {
  // Devolver copia para no modificar sentCache antes de saveSentContacts
  return {
    phones: { ...sentCache.phones },
    emails: { ...sentCache.emails }
  };
}

function saveSentContacts(data) {
  const newRows = [];
  for (const kind of ['emails', 'phones']) {
    const bucket = data[kind] || {};
    for (const value of Object.keys(bucket)) {
      if (!sentCache[kind][value]) {
        sentCache[kind][value] = bucket[value];
        newRows.push({
          kind: kind === 'emails' ? 'email' : 'phone',
          value,
          sent_at: bucket[value].sentAt || new Date().toISOString()
        });
      }
    }
  }

  writeLocal(SENT_CONTACTS_PATH, sentCache);

  if (ENABLED && newRows.length) {
    console.log(`[STORE] Guardando ${newRows.length} contacto(s) nuevo(s) en Supabase: ${newRows.map(r => r.value).join(', ')}`);
    supabaseRequest('POST', 'sent_contacts', {
      body: newRows,
      prefer: 'resolution=merge-duplicates'
    }).then(() => console.log('[STORE] Contactos guardados en Supabase OK'))
      .catch((err) => console.error('[STORE] Error guardando contactos:', err.message));
  } else {
    console.log(`[STORE] saveSentContacts: ${newRows.length} nuevos, ENABLED=${ENABLED}`);
  }
}

function loadSeenPortalIds() {
  return new Set(seenCache);
}

function saveSeenPortalIds(set) {
  const newIds = [];
  for (const id of set) {
    seenCache.add(id);
    if (!pushedSeen.has(id)) {
      pushedSeen.add(id);
      newIds.push({ id });
    }
  }

  writeLocal(SEEN_PORTAL_IDS_PATH, Array.from(seenCache).slice(-1000));

  if (ENABLED && newIds.length) {
    supabaseRequest('POST', 'seen_offers', {
      body: newIds,
      prefer: 'resolution=merge-duplicates'
    }).catch((err) => console.error('[STORE] Error guardando ofertas vistas:', err.message));
  }
}

module.exports = {
  init,
  loadSentContacts,
  saveSentContacts,
  loadSeenPortalIds,
  saveSeenPortalIds,
  loadOfferHistory,
  saveOfferHistory,
  updateOfferHistoryRecord,
  deleteOfferHistoryRecord
};
