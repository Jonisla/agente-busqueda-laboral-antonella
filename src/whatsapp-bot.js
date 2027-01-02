const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  Browsers,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  getBinaryNodeChild,
  getBinaryNodeChildren,
  proto
} = require('@whiskeysockets/baileys');

const {
  sendEmailApplication,
  loadSentContacts,
  saveSentContacts,
  BLOCKED_PHONES,
  alreadyContactedInHistory
} = require('./auto-applicant');

const {
  restoreAuthDir,
  trackFile,
  trackDelete,
  flushNow,
  clearRemoteAuth,
  downloadBotConfig,
  uploadBotConfig
} = require('./wa-auth-sync');

const { generateTailoredPDF } = require('./cv-generator');
const { MIN_REPORT_SCORE, MIN_AUTOAPPLY_SCORE } = require('./offer-dedupe');
const { updateOfferHistoryRecord } = require('./supabase-store');

const PROFILE_PATH = path.join(__dirname, '..', 'data', 'antonella-profile.json');

/** Actualiza un registro del historial (id, applied, pdf regenerado, etc.). */
function updateHistoryRecord(recordId, patch = {}) {
  try {
    return updateOfferHistoryRecord(recordId, patch);
  } catch (e) {
    console.error('[HISTORY] Error actualizando registro:', e.message);
    return false;
  }
}

/**
 * Garantiza que el PDF del CV exista en disco antes de enviarlo.
 * Si el archivo se perdió (deploy/reinicio en Render), lo regenera desde el CV adaptado.
 */
async function ensureRecordPdf(record) {
  if (!record) return null;

  const current = record.pdf;
  if (current?.filePath && fs.existsSync(current.filePath)) return current;

  const tailored = record.analysis?.tailoredCV;
  if (!tailored) {
    console.warn(`[PDF] ${record.id}: no hay PDF ni CV adaptado para regenerar`);
    return null;
  }

  try {
    const profile = record.profile || JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'));
    const generated = await generateTailoredPDF(
      profile,
      tailored,
      record.analysis?.jobDetails?.title || 'Recepcionista_Administrativa',
      { includePhoto: true }
    );
    record.pdf = {
      fileName: generated.fileName,
      filePath: generated.filePath,
      publicUrl: generated.publicUrl
    };
    updateHistoryRecord(record.id, { pdf: record.pdf });
    console.log(`[PDF] CV regenerado para ${record.id}: ${generated.fileName}`);
    return record.pdf;
  } catch (e) {
    console.error(`[PDF] No se pudo regenerar el CV para ${record.id}:`, e.message);
    return null;
  }
}

// Baileys guarda cada llave como "<tipo>-<id>.json" saneando "/" y ":"
const fixFileName = (file) => String(file || '').replace(/\//g, '__').replace(/:/g, '-');

const DEFAULT_BA_CHANNELS = [
  {
    name: 'EMPLEOS ARGENTINA (CABA, Ciudadela y GBA)',
    code: '0029VbBm7Ab5a24BnFW9rw3b',
    url: 'https://whatsapp.com/channel/0029VbBm7Ab5a24BnFW9rw3b'
  },
  {
    name: 'C.A.O.L. Empleos AMBA Oeste BsAs',
    code: '0029Vb7F3kE7tkjFV8DMI92a',
    url: 'https://whatsapp.com/channel/0029Vb7F3kE7tkjFV8DMI92a'
  },
  {
    name: 'Café y RRHH (Empleos Zona Oeste y GBA)',
    code: '0029Vb6Jl6JKrWQrPOC1VD2D',
    url: 'https://whatsapp.com/channel/0029Vb6Jl6JKrWQrPOC1VD2D'
  },
  {
    name: 'Empleos CABA - GBA (Contacto Directo)',
    code: '0029Vb83szT545v4nDoM973u',
    url: 'https://whatsapp.com/channel/0029Vb83szT545v4nDoM973u'
  },
  {
    name: 'Busca y Encontrá — Empleos CABA y GBA',
    code: '0029Vb4PJWwAzNbzehTAaJ1L',
    url: 'https://whatsapp.com/channel/0029Vb4PJWwAzNbzehTAaJ1L'
  },
  {
    name: 'Atención al Cliente y Empleos CABA',
    code: '0029Vb63wuI4CrfoPU9Kl61n',
    url: 'https://whatsapp.com/channel/0029Vb63wuI4CrfoPU9Kl61n'
  },
  {
    name: 'Búsquedas Laborales CABA y PBA',
    code: '0029VbA6KUn0lwgwbmehUA2g',
    url: 'https://whatsapp.com/channel/0029VbA6KUn0lwgwbmehUA2g'
  },
  {
    name: 'Laburo y Estudio — Vacantes GBA y CABA',
    code: '0029Vasef0J2ZjCnWbWLYb1T',
    url: 'https://whatsapp.com/channel/0029Vasef0J2ZjCnWbWLYb1T'
  },
  {
    name: 'Recursos Humanos en Argentina (Vacantes)',
    code: '0029Vb7k5tWH5JLpEfTVui2j',
    url: 'https://whatsapp.com/channel/0029Vb7k5tWH5JLpEfTVui2j'
  },
  {
    name: 'Bolsa de Trabajo de Argentina (AMBA / CABA)',
    code: '0029VaKrYMRFsn0hi3yTds1Z',
    url: 'https://whatsapp.com/channel/0029VaKrYMRFsn0hi3yTds1Z'
  },
  {
    name: 'Avisos de Empleo CABA',
    code: '0029VbCr3VUJENy0DD6sk01K',
    url: 'https://whatsapp.com/channel/0029VbCr3VUJENy0DD6sk01K'
  },
  {
    name: 'CV By Sol | Empleos Argentina (AMBA)',
    code: '0029VbCpYbg1Hspteu34Yf1C',
    url: 'https://whatsapp.com/channel/0029VbCpYbg1Hspteu34Yf1C'
  },
  {
    name: 'Empleos de Hoy (Argentina)',
    code: '0029VaFOyZz002T7tDo1va1M',
    url: 'https://whatsapp.com/channel/0029VaFOyZz002T7tDo1va1M'
  },
  {
    name: 'Argentina Jobs (Difusión Laboral)',
    code: '0029VaoTd6DFsn0Zy5b9R00w',
    url: 'https://whatsapp.com/channel/0029VaoTd6DFsn0Zy5b9R00w'
  },
  {
    name: 'Búsquedas HR - Argentina',
    code: '0029Vb3VL71C1FuHz2YnV02F',
    url: 'https://whatsapp.com/channel/0029Vb3VL71C1FuHz2YnV02F'
  }
];

// Canales extra que Antonella ya sigue en su WhatsApp (agregados antes de
// persistir la config en Supabase). Se recuperan una sola vez si no hay config remota.
const RECOVER_CHANNEL_IDS = [
  '120363186767774428@newsletter',
  '120363213670558963@newsletter',
  '120363233517400208@newsletter',
  '120363244804735294@newsletter',
  '120363282535197910@newsletter',
  '120363312119005560@newsletter',
  '120363317478266117@newsletter',
  '120363357112212866@newsletter',
  '120363359816337935@newsletter',
  '120363377339906065@newsletter',
  '120363390929252617@newsletter',
  '120363394399525143@newsletter',
  '120363402966598113@newsletter',
  '120363406795862923@newsletter',
  '120363408296010768@newsletter',
  '120363409052550273@newsletter',
  '120363413360470390@newsletter',
  '120363420186567686@newsletter',
  '120363424383398151@newsletter',
  '120363425611002875@newsletter',
  '120363425919522224@newsletter',
  '120363428953359425@newsletter',
  '120363429284112734@newsletter',
  '120363430929675402@newsletter'
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function withTimeout(promise, ms, fallback = null) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
      if (timer.unref) timer.unref();
    })
  ]).finally(() => clearTimeout(timer));
}

class WhatsAppJobAssistant {
  constructor({ onOfferDetected }) {
    this.onOfferDetected = onOfferDetected;
    this.sock = null;
    this.status = 'disconnected'; // disconnected | qr | connected | connecting
    this.qrDataUrl = null;
    this.connectedUser = null;
    this.monitoredChats = new Map(); // id -> { id, name, type, enabled }
    this.sentMessageIds = new Set(); // IDs de mensajes enviados por el propio bot para jamás procesarlos
    this.lastProcessedText = '';
    this.lastProcessedTime = 0;
    this.authDir = path.join(__dirname, '..', 'data', 'wa-auth');
    this.configPath = path.join(__dirname, '..', 'data', 'wa-config.json');
    this.reconnectTimer = null;
    this.starting = null;
    this.watchdogTimer = null;
    this.channelLiveTimer = null;
    this.channelPollTimer = null;
    this.channelPollInFlight = false;
    this.channelSyncBusy = false;
    this.channelMsgSeen = new Set();
    this.incomingQueue = Promise.resolve();
    this.resolveQueue = Promise.resolve();
    this.resolveAttempts = new Map();
    this.saveConfigTimer = null;
    this.forceReconnecting = false;
    this._connectStartedAt = null;
    this._connectGeneration = 0;
    // Diagnóstico en vivo: se expone en /api/status (whatsapp.diag) para saber
    // si el socket está sano aunque el panel diga "conectado".
    this.diag = {
      startedAt: new Date().toISOString(),
      connectedAt: null,
      lastEventAt: null,
      lastIncomingAt: null,
      upserts: 0,
      messagesSeen: 0,
      decryptFailures: 0,
      lastDecryptFailureAt: null,
      statusReplies: 0,
      lastStatusReply: null,
      reconnects: 0,
      lastReconnectReason: null,
      lastPingAt: null,
      lastPingOk: null,
      lastConnectionUpdate: null,
      channelSync: {
        lastRunAt: null,
        followed: 0,
        liveUpdates: 0,
        lastPollAt: null,
        polledMessages: 0,
        processedPosts: 0,
        errors: []
      },
      remoteConfigLoaded: false,
      remoteConfigAt: null,
      recent: []
    };
    this.loadConfig();
  }

  loadConfig() {
    const defaults = () => {
      this.savedMonitoredIds = new Set(['120363415618148219@g.us']);
      this.autoMonitorKeywords = true;
      this.autoApplyEnabled = true;
      this.notifyNumber = '120363415618148219@g.us';
    };
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        if (Array.isArray(raw.monitoredIds)) {
          this.savedMonitoredIds = new Set(raw.monitoredIds);
        } else {
          this.savedMonitoredIds = new Set(['120363415618148219@g.us']);
        }
        this.autoMonitorKeywords = raw.autoMonitorKeywords !== false;
        this.autoApplyEnabled = raw.autoApplyEnabled !== false;
        this.notifyNumber = raw.notifyNumber || '120363415618148219@g.us';
        if (Array.isArray(raw.channels)) {
          for (const ch of raw.channels) {
            if (!ch || !ch.id || ch.type !== 'channel') continue;
            const prev = this.monitoredChats.get(ch.id) || {};
            this.monitoredChats.set(ch.id, {
              ...prev,
              id: ch.id,
              name: ch.name || prev.name || `Canal (${ch.id.slice(0, 10)})`,
              type: 'channel',
              url: ch.url || prev.url || '',
              enabled: ch.enabled !== false
            });
          }
        }
      } else {
        defaults();
      }
    } catch (e) {
      defaults();
    }
  }

  buildConfigPayload() {
    return {
      monitoredIds: Array.from(this.savedMonitoredIds),
      channels: Array.from(this.monitoredChats.values())
        .filter((c) => c.type === 'channel')
        .map((c) => ({
          id: c.id,
          name: c.name,
          url: c.url || '',
          enabled: c.enabled !== false
        })),
      autoMonitorKeywords: this.autoMonitorKeywords,
      autoApplyEnabled: this.autoApplyEnabled,
      notifyNumber: this.notifyNumber
    };
  }

  saveConfig() {
    const payload = this.buildConfigPayload();
    try {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(payload, null, 2));
    } catch (e) {
      console.error('Error guardando config WA:', e.message);
    }

    // Subir a Supabase Storage con un pequeño debounce para que sobreviva
    // deploys y reinicios de Render (el disco local es efímero).
    if (this.saveConfigTimer) clearTimeout(this.saveConfigTimer);
    this.saveConfigTimer = setTimeout(() => {
      this.saveConfigTimer = null;
      uploadBotConfig(this.buildConfigPayload()).catch(() => {});
    }, 1500);
    if (this.saveConfigTimer.unref) this.saveConfigTimer.unref();
  }

  /** Restaura la configuración guardada en Supabase Storage (canales, grupo, flags). */
  async restoreConfigFromRemote() {
    const remote = await downloadBotConfig();
    if (!remote || typeof remote !== 'object') return false;

    if (Array.isArray(remote.monitoredIds)) {
      this.savedMonitoredIds = new Set(remote.monitoredIds);
    }
    if (typeof remote.autoMonitorKeywords === 'boolean') this.autoMonitorKeywords = remote.autoMonitorKeywords;
    if (typeof remote.autoApplyEnabled === 'boolean') this.autoApplyEnabled = remote.autoApplyEnabled;
    if (typeof remote.notifyNumber === 'string') this.notifyNumber = remote.notifyNumber;

    if (Array.isArray(remote.channels)) {
      for (const ch of remote.channels) {
        if (!ch || !ch.id || !String(ch.id).endsWith('@newsletter')) continue;
        const prev = this.monitoredChats.get(ch.id) || {};
        this.monitoredChats.set(ch.id, {
          ...prev,
          id: ch.id,
          name: ch.name || prev.name || `Canal (${ch.id.slice(0, 10)})`,
          type: 'channel',
          url: ch.url || prev.url || '',
          enabled: ch.enabled !== false
        });
      }
    }

    this.diag.remoteConfigLoaded = true;
    this.diag.remoteConfigAt = new Date().toISOString();
    console.log(
      `[WA] Config restaurada desde Supabase: ${this.savedMonitoredIds.size} chats habilitados, ` +
        `${Array.from(this.monitoredChats.values()).filter((c) => c.type === 'channel').length} canales guardados`
    );
    return true;
  }

  /** Obtiene nombre/URL reales de un canal seguido usando su JID. */
  async resolveChannelMetadata(jid) {
    if (!this.sock || typeof this.sock.newsletterMetadata !== 'function') return null;
    try {
      const meta = await this.sock.newsletterMetadata('jid', jid);
      const name = meta?.thread_metadata?.name?.text || meta?.name || '';
      const invite = meta?.thread_metadata?.invite || meta?.invite || '';
      const url = typeof invite === 'string' && invite ? `https://whatsapp.com/channel/${invite}` : '';
      return { id: meta?.id || jid, name, url };
    } catch (e) {
      console.warn(`[WA] No se pudo obtener metadata del canal ${jid}: ${e.message}`);
      return null;
    }
  }

  /** Resuelve en segundo plano nombre/URL de un canal nuevo, sin frenar los mensajes. */
  resolveChannelLater(jid) {
    if (this.channelSyncBusy) return;
    const last = this.resolveAttempts.get(jid) || 0;
    if (Date.now() - last < 10 * 60 * 1000) return;
    this.resolveAttempts.set(jid, Date.now());
    this.resolveQueue = this.resolveQueue
      .then(async () => {
        if (!this.sock || this.status !== 'connected') return;
        const chat = this.monitoredChats.get(jid);
        if (!chat) return;
        const meta = await this.resolveChannelMetadata(jid);
        if (meta && meta.name) {
          chat.name = `📢 ${meta.name}`;
          if (meta.url) chat.url = meta.url;
        }
        chat.enabled = true;
        this.savedMonitoredIds.add(jid);
        this.monitoredChats.set(jid, chat);
        this.saveConfig();
        await sleep(1200);
      })
      .catch((e) => console.warn('[WA] Error resolviendo canal:', e.message));
  }

  /**
   * Serializa el procesamiento de mensajes (en vivo + polling de canales) para
   * evitar picos de memoria por descargas/IA en paralelo que reinician Render.
   */
  enqueueIncoming(task) {
    const run = this.incomingQueue.then(task, task);
    this.incomingQueue = run.catch(() => {});
    return run;
  }

  getState() {
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      connectedUser: this.connectedUser,
      notifyNumber: this.notifyNumber,
      autoMonitorKeywords: this.autoMonitorKeywords,
      autoApplyEnabled: this.autoApplyEnabled,
      monitoredChats: Array.from(this.monitoredChats.values()),
      diag: {
        ...this.diag,
        uptimeSec: Math.floor(process.uptime())
      }
    };
  }

  /**
   * Reporte de estado que se responde en el grupo al escribir "@verificar".
   * Los datos del radar los inyecta server.js con getRuntimeStats().
   */
  buildStatusReport() {
    const stats = (this.getRuntimeStats && this.getRuntimeStats()) || {};
    const seconds = Math.floor(process.uptime());
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const uptime = [days ? `${days}d` : null, hours ? `${hours}h` : null, `${minutes}m`]
      .filter(Boolean)
      .join(' ');

    let lastRadar = 'todavía sin ciclos';
    if (stats.radarLastRun) {
      lastRadar = new Date(stats.radarLastRun).toLocaleString('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    }

    const connected = this.status === 'connected';
    const number = this.connectedUser?.id ? this.connectedUser.id.split(':')[0] : '—';

    let lastIncoming = 'sin mensajes nuevos todavía';
    if (this.diag.lastIncomingAt) {
      lastIncoming = new Date(this.diag.lastIncomingAt).toLocaleString('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    }

    const lines = [
      '🟢 *¡Todo bien! Estoy funcionando correctamente* ✅',
      '',
      `⏱ Llevo encendido: *${uptime}*`,
      `${connected ? '📱' : '🔴'} WhatsApp: *${connected ? `conectado` : 'desconectado'}* ${connected ? `(${number})` : ''}`,
      `📥 Último mensaje recibido: *${lastIncoming}*`,
      `🛰 Última búsqueda automática: *${lastRadar}*`,
      '',
      '📊 *Resumen:*',
      `• Ofertas encontradas: *${stats.seenOffers ?? 0}*`,
      `• CVs preparados: *${stats.processedOffers ?? 0}*`,
      `• Postulaciones realizadas: *${stats.appliedOffers ?? 0}*`,
      `• Reclutadores contactados: *${stats.emailsSent ?? 0}* por mail · *${stats.phonesSent ?? 0}* por WhatsApp`,
      '',
      '_Los reclutadores contactados son el total acumulado; puede ser mayor que las postulaciones si un mismo reclutador recibió el CV por los dos canales._',
      '',
      '_Escribí "@verificar" cuando quieras volver a chequear._'
    ];

    return lines.join('\n');
  }

  /** Envía un texto plano al chat/grupo de reportes (sin CV). */
  async sendTextToNotify(text) {
    if (!this.sock || this.status !== 'connected') return false;

    const targets = String(this.notifyNumber || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    let delivered = false;

    for (const target of targets) {
      const jid = target.includes('@') ? target : `${target.replace(/\D/g, '')}@s.whatsapp.net`;
      try {
        const sent = await this.sock.sendMessage(jid, { text });
        if (sent?.key?.id) this.sentMessageIds.add(sent.key.id);
        delivered = true;
      } catch (e) {
        console.error(`Error enviando mensaje a ${jid}:`, e.message);
      }
    }

    // Si no se pudo entregar en el grupo, mandarlo al chat propio para no perder el aviso
    if (!delivered && this.sock.user?.id) {
      try {
        const sent = await this.sock.sendMessage(this.sock.user.id, { text });
        if (sent?.key?.id) this.sentMessageIds.add(sent.key.id);
        delivered = true;
      } catch (e) {
        console.error('No se pudo enviar el aviso al chat propio:', e.message);
      }
    }

    return delivered;
  }

  async start() {
    if (this.starting) return this.starting;
    if (
      this.status === 'connecting' ||
      this.status === 'connected' ||
      this.status === 'qr'
    ) {
      // Ya hay un socket activo (aunque esté esperando escaneo): no abrir otro
      return this.getState();
    }

    const run = this._start();
    this.starting = run;
    try {
      return await run;
    } catch (err) {
      // Si falló el arranque, no quedar colgado en "connecting" para siempre.
      if (this.status === 'connecting') {
        this.status = 'disconnected';
        this._connectStartedAt = null;
      }
      throw err;
    } finally {
      if (this.starting === run) this.starting = null;
    }
  }

  async _start() {
    const generation = (this._connectGeneration = (this._connectGeneration || 0) + 1);
    this.status = 'connecting';
    this._connectStartedAt = Date.now();
    fs.mkdirSync(this.authDir, { recursive: true });

    // Restaurar primero la configuración persistente (canales agregados, grupo, flags)
    const hadRemoteConfig = await this.restoreConfigFromRemote();
    if (generation !== this._connectGeneration) return this.getState();
    if (!hadRemoteConfig && RECOVER_CHANNEL_IDS.length) {
      for (const jid of RECOVER_CHANNEL_IDS) {
        if (!this.monitoredChats.has(jid)) {
          this.monitoredChats.set(jid, {
            id: jid,
            name: `Canal (${jid.slice(0, 10)})`,
            type: 'channel',
            url: '',
            enabled: true
          });
        }
        this.savedMonitoredIds.add(jid);
      }
      console.log(`[WA] Recuperando ${RECOVER_CHANNEL_IDS.length} canal(es) extra de WhatsApp`);
      this.saveConfig();
    }

    // Restaurar la sesión guardada en Supabase ANTES de leer credenciales locales
    try {
      await restoreAuthDir(this.authDir);
    } catch (e) {
      console.error('[WA-AUTH] No se pudo restaurar la sesión:', e.message);
    }
    if (generation !== this._connectGeneration) return this.getState();

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

    // Espejar a Supabase cada cambio de credenciales y de llaves
    const persistKey = (type, id, value) => {
      const name = fixFileName(`${type}-${id}.json`);
      if (value === null || value === undefined) trackDelete(name);
      else trackFile(this.authDir, name);
    };

    const originalKeysSet = state.keys.set.bind(state.keys);
    state.keys.set = async (data) => {
      await originalKeysSet(data);
      try {
        for (const type of Object.keys(data || {})) {
          const bucket = data[type] || {};
          for (const id of Object.keys(bucket)) persistKey(type, id, bucket[id]);
        }
      } catch (e) {
        console.error('[WA-AUTH] Error encolando llaves:', e.message);
      }
    };

    const originalSaveCreds = saveCreds;
    const persistCreds = async () => {
      try {
        await originalSaveCreds();
        trackFile(this.authDir, 'creds.json');
      } catch (e) {
        console.error('[WA-AUTH] Error guardando credenciales:', e.message);
      }
    };
    const baileysLogger = pino({ level: 'error' });
    let version = [2, 3000, 1023223821];
    try {
      const latest = await withTimeout(fetchLatestBaileysVersion(), 10000, null);
      if (latest?.version) version = latest.version;
    } catch (e) {}
    if (generation !== this._connectGeneration) return this.getState();

    this.sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger)
      },
      logger: baileysLogger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false
    });

    this.sock.ev.on('creds.update', persistCreds);

    this.sock.ev.on('connection.update', async (update) => {
      try {
      const { connection, lastDisconnect, qr } = update;
      this.diag.lastConnectionUpdate = {
        at: new Date().toISOString(),
        connection: connection || null,
        statusCode: lastDisconnect?.error?.output?.statusCode ?? null,
        reason: lastDisconnect?.error?.message || null
      };

      if (qr) {
        this.status = 'qr';
        this.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
      }

      if (connection === 'open') {
        this.status = 'connected';
        this._connectStartedAt = null;
        this.qrDataUrl = null;
        this.diag.connectedAt = new Date().toISOString();
        this.diag.lastEventAt = Date.now();
        this.connectedUser = {
          id: this.sock.user?.id,
          name: this.sock.user?.name || 'WhatsApp Conectado'
        };
        console.log('WhatsApp conectado como:', this.connectedUser.id);
        // Asegurar que la sesión quede guardada en Supabase cuanto antes
        flushNow().catch(() => {});
        await this.refreshGroups();
        this.subscribeDefaultChannels().catch((e) =>
          console.error('[WA] Error sincronizando canales:', e.message)
        );
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        this.status = 'disconnected';
        this._connectStartedAt = null;
        this.qrDataUrl = null;
        this.connectedUser = null;
        console.warn(
          `[WA] Conexión cerrada (code=${statusCode ?? 'n/a'}, ${lastDisconnect?.error?.message || 'sin detalle'}). ` +
            (shouldReconnect ? 'Reconectando en 4s...' : 'Dispositivo desvinculado: hay que escanear QR.')
        );

        if (statusCode === DisconnectReason.loggedOut) {
          try {
            fs.rmSync(this.authDir, { recursive: true, force: true });
          } catch (e) {}
          // El dispositivo fue desvinculado: borrar también la sesión remota
          clearRemoteAuth().catch(() => {});
          console.log('[WA] Sesión cerrada por WhatsApp (loggedOut). Se requiere escanear QR nuevamente.');
        } else if (shouldReconnect) {
          if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.start();
          }, 4000);
        }
      }
      } catch (e) {
        console.error('[WA] Error en connection.update:', e.message);
      }
    });

    this.sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;

      this.enqueueIncoming(async () => {
        for (const msg of messages) {
          try {
            if (msg.key?.remoteJid?.endsWith('@newsletter') && msg.key?.id) {
              this.markChannelMsgSeen(msg.key.id);
            }
            this.recordUpsert(msg, type);
            await this.handleIncomingMessage(msg);
          } catch (err) {
            console.error('Error procesando mensaje WA:', err.message);
          }
        }
      }).catch((err) => console.error('Error en cola de mensajes WA:', err.message));
    });

    return this.getState();
  }

  async refreshGroups() {
    if (!this.sock || this.status !== 'connected') return;
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      for (const [id, meta] of Object.entries(groups)) {
        const subject = meta.subject || id;
        this.monitoredChats.set(id, {
          id,
          name: subject,
          type: 'group',
          enabled: this.savedMonitoredIds.has(id)
        });

        // Auto-detectar el grupo de reportes si su nombre refiere a Antonella
        // (ej: "Empleos Anto", "Búsqueda laboral Anto", "Trabajo Anto")
        const looksLikeAntoGroup =
          /anto/i.test(subject) && /empleo|laburo|trabajo|cv|b[uú]squeda/i.test(subject);
        if (looksLikeAntoGroup && id !== this.notifyNumber) {
          this.notifyNumber = id;
          this.saveConfig();
          console.log(`🎯 Grupo exclusivo detectado automáticamente: "${subject}" (${id})`);
        }
      }
    } catch (e) {
      console.error('No se pudieron listar grupos:', e.message);
    }

    // Aviso si el grupo de reportes configurado no está entre los grupos de esta cuenta
    if (
      this.notifyNumber &&
      this.notifyNumber.endsWith('@g.us') &&
      !this.monitoredChats.has(this.notifyNumber)
    ) {
      console.warn(
        `[WA] El grupo de reportes (${this.notifyNumber}) no está en esta cuenta. ` +
          'Agregá este número al grupo "Empleos Anto" o configurá otro desde el panel.'
      );
    }
  }

  /**
   * Se suscribe automáticamente a los Canales de WhatsApp de Bolsas de Trabajo de Buenos Aires (AMBA Oeste / CABA)
   */
  async subscribeDefaultChannels() {
    if (!this.sock || this.status !== 'connected') return;
    this.channelSyncBusy = true;

    const prev = this.diag.channelSync || {};
    const sync = {
      ...prev,
      lastRunAt: new Date().toISOString(),
      followed: 0,
      liveUpdates: 0,
      errors: []
    };

    const listChannels = () =>
      Array.from(this.monitoredChats.values()).filter(
        (c) => c.type === 'channel' && String(c.id || '').endsWith('@newsletter')
      );
    const counted = new Set();

    // 1) Canales default: si ya estaban guardados, no volver a hacer follow
    //    (evita rate-overlimit de WhatsApp al reiniciar).
    for (const ch of DEFAULT_BA_CHANNELS) {
      const existing = listChannels().find(
        (c) => c.url && c.url.includes(`/channel/${ch.code}`)
      );
      if (existing) {
        existing.enabled = true;
        this.savedMonitoredIds.add(existing.id);
        counted.add(existing.id);
        sync.followed += 1;
        continue;
      }
      try {
        const res = await this.followChannelByCodeOrUrl(ch.code, ch.name);
        if (res?.id) {
          counted.add(res.id);
          sync.followed += 1;
          if (res.liveUpdate) sync.liveUpdates += 1;
          if (res.error) sync.errors.push(`${res.name}: ${res.error}`);
        }
      } catch (e) {
        sync.errors.push(`${ch.name}: ${e.message}`);
        console.warn(`No se pudo vincular canal ${ch.name}:`, e.message);
      }
      await sleep(4000);
    }

    // 2) Canales agregados manualmente (persistidos o recuperados): resolver
    //    nombre/URL reales y habilitarlos sin volver a seguir los ya conocidos.
    const pendingJids = listChannels().map((c) => c.id);
    for (const jid of pendingJids) {
      if (counted.has(jid)) continue;
      const chat = this.monitoredChats.get(jid);
      if (!chat) continue;
      if (chat.url && !/^Canal \(/.test(chat.name)) {
        chat.enabled = true;
        this.savedMonitoredIds.add(jid);
        counted.add(jid);
        sync.followed += 1;
        continue;
      }
      const meta = await this.resolveChannelMetadata(jid);
      if (meta && meta.name) chat.name = `📢 ${meta.name}`;
      if (meta && meta.url) chat.url = meta.url;
      chat.enabled = true;
      this.savedMonitoredIds.add(jid);
      this.monitoredChats.set(jid, chat);
      counted.add(jid);
      sync.followed += 1;
      await sleep(1200);
    }

    this.channelSyncBusy = false;
    if (counted.size) this.saveConfig();

    sync.errors = sync.errors.slice(0, 10);
    this.diag.channelSync = sync;
    console.log(
      `[WA] Canales sincronizados: ${sync.followed} seguidos, ${sync.liveUpdates} con updates en vivo` +
        (sync.errors.length ? ` · errores: ${sync.errors.slice(0, 3).join(' | ')}` : '')
    );

    // WhatsApp entrega los mensajes de canales en vivo por ventanas cortas:
    // renovamos la suscripción cada 4 minutos para no perder publicaciones.
    if (this.channelLiveTimer) clearInterval(this.channelLiveTimer);
    this.channelLiveTimer = setInterval(() => {
      this.refreshChannelLiveUpdates().catch((e) => console.warn('[WA] Error refrescando canales:', e.message));
    }, 4 * 60 * 1000);
    if (this.channelLiveTimer.unref) this.channelLiveTimer.unref();

    // Además, sondeamos las publicaciones recientes de cada canal por si WhatsApp
    // no empuja la notificación en vivo a este dispositivo vinculado.
    if (this.channelPollTimer) clearInterval(this.channelPollTimer);
    this.channelPollTimer = setInterval(() => {
      this.pollChannelMessages().catch((e) => console.warn('[WA] Error leyendo canales:', e.message));
    }, 2 * 60 * 1000);
    if (this.channelPollTimer.unref) this.channelPollTimer.unref();

    this.pollChannelMessages({ initial: true }).catch((e) =>
      console.warn('[WA] Error en primera lectura de canales:', e.message)
    );
  }

  markChannelMsgSeen(id) {
    if (!id) return;
    this.channelMsgSeen.add(id);
    if (this.channelMsgSeen.size > 3000) {
      const first = this.channelMsgSeen.values().next().value;
      this.channelMsgSeen.delete(first);
    }
  }

  /**
   * Pide a WhatsApp las últimas publicaciones de un canal (consulta que usa
   * WhatsApp Web). Devuelve objetos compatibles con handleIncomingMessage.
   */
  async fetchChannelMessages(jid, count = 5) {
    if (!this.sock || typeof this.sock.query !== 'function') return [];
    const id = 'nf_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const result = await this.sock.query({
      tag: 'iq',
      attrs: { id, type: 'get', to: '@s.whatsapp.net', xmlns: 'newsletter' },
      content: [{ tag: 'messages', attrs: { type: 'jid', jid, count: String(count) } }]
    });
    const messagesNode = getBinaryNodeChild(result, 'messages');
    if (!messagesNode) return [];
    const nodes = getBinaryNodeChildren(messagesNode, 'message');
    const out = [];
    for (const node of nodes) {
      const plaintext = getBinaryNodeChild(node, 'plaintext');
      const content = plaintext?.content;
      if (!content) continue;
      try {
        const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
        const message = proto.Message.decode(buf);
        const ts = parseInt(node.attrs?.t || '0', 10) || 0;
        out.push({
          key: { remoteJid: jid, fromMe: false, id: node.attrs?.id || `ch_${ts}` },
          message,
          messageTimestamp: ts
        });
      } catch (e) {}
    }
    return out;
  }

  /** Lee publicaciones nuevas de los canales y las procesa como si llegaran en vivo. */
  async pollChannelMessages({ initial = false } = {}) {
    if (!this.sock || this.status !== 'connected' || this.channelPollInFlight) return;
    this.channelPollInFlight = true;
    try {
      const windowMs = initial ? 3 * 60 * 60 * 1000 : 20 * 60 * 1000;
      let polled = 0;
      let processed = 0;
      let budget = initial ? 4 : 5;
      const errors = [];

      for (const [jid, chat] of this.monitoredChats.entries()) {
        if (chat.type !== 'channel' || !jid.endsWith('@newsletter')) continue;
        if (chat.enabled === false) continue;
        try {
          const msgs = await this.fetchChannelMessages(jid, initial ? 5 : 8);
          polled += msgs.length;
          msgs.sort((a, b) => (a.messageTimestamp || 0) - (b.messageTimestamp || 0));
          for (const m of msgs) {
            const msgId = m.key?.id;
            if (!msgId || this.channelMsgSeen.has(msgId)) continue;
            const tsMs = Number(m.messageTimestamp || 0) * 1000;
            if (!tsMs || Date.now() - tsMs > windowMs) {
              this.markChannelMsgSeen(msgId);
              continue;
            }
            if (budget <= 0) break;
            this.markChannelMsgSeen(msgId);
            budget -= 1;
            try {
              await this.enqueueIncoming(async () => {
                this.recordUpsert(m, 'append');
                await this.handleIncomingMessage(m);
              });
              processed += 1;
            } catch (e) {
              errors.push(`${chat.name}: ${e.message}`);
            }
          }
        } catch (e) {
          errors.push(`${chat.name}: ${e.message}`);
        }
      }

      this.diag.channelSync = {
        ...(this.diag.channelSync || {}),
        lastPollAt: new Date().toISOString(),
        polledMessages: polled,
        processedPosts: ((this.diag.channelSync || {}).processedPosts || 0) + processed,
        pollErrors: errors.slice(0, 5)
      };
      if (processed) console.log(`[WA] Canales: ${processed} publicación(es) nueva(s) procesada(s) de ${polled} leídas`);
    } finally {
      this.channelPollInFlight = false;
    }
  }

  /** Renueva las suscripciones "live updates" de los canales monitoreados. */
  async refreshChannelLiveUpdates() {
    if (!this.sock || this.status !== 'connected') return;
    const sync = this.diag.channelSync || {};
    let live = 0;
    const errors = [];
    for (const [jid, chat] of this.monitoredChats.entries()) {
      if (chat.type !== 'channel' || !jid.endsWith('@newsletter')) continue;
      if (chat.enabled === false) continue;
      try {
        if (typeof this.sock.subscribeNewsletterUpdates === 'function') {
          let res = null;
          try {
            res = await this.sock.subscribeNewsletterUpdates(jid);
          } catch (e) {
            // Si ya no estamos suscriptos al canal, lo volvemos a seguir y reintentamos
            try {
              await this.rawMexFollow(jid);
            } catch (e2) {}
            res = await this.sock.subscribeNewsletterUpdates(jid);
          }
          if (res) live += 1;
        }
      } catch (e) {
        errors.push(`${chat.name}: ${e.message}`);
      }
      await sleep(400);
    }
    this.diag.channelSync = {
      ...sync,
      lastRunAt: new Date().toISOString(),
      liveUpdates: live,
      errors: errors.slice(0, 5)
    };
  }

  /**
   * Llama directo a la query MEX de follow y devuelve el texto crudo de la respuesta.
   * (Baileys 6.x busca la respuesta en xwa2_newsletter_follow, pero WhatsApp ahora
   * responde en xwa2_newsletter_join_v2: por eso hacemos la consulta nosotros.)
   */
  async rawMexFollow(jid) {
    const id = 'mex_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const result = await this.sock.query({
      tag: 'iq',
      attrs: { id, type: 'get', to: '@s.whatsapp.net', xmlns: 'w:mex' },
      content: [
        {
          tag: 'query',
          attrs: { query_id: '7871414976211147' },
          content: Buffer.from(JSON.stringify({ variables: { newsletter_id: jid } }), 'utf-8')
        }
      ]
    });
    const child = getBinaryNodeChild(result, 'result');
    if (child?.content) return child.content.toString('utf-8');
    return '';
  }

  async followChannelByCodeOrUrl(inputUrlOrCode, fallbackName = 'Canal Empleos BA') {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp no está conectado todavía.');
    }
    const raw = String(inputUrlOrCode || '').trim();
    const match = raw.match(/channel\/([A-Za-z0-9]+)/i);
    const code = match ? match[1] : raw.replace(/[^A-Za-z0-9]/g, '');
    if (!code) throw new Error('Código de canal inválido.');

    let jid = null;
    let name = fallbackName;

    if (typeof this.sock.newsletterMetadata === 'function') {
      const meta = await this.sock.newsletterMetadata('invite', code);
      jid = meta?.id;
      name = meta?.thread_metadata?.name?.text || meta?.name || fallbackName;
    }

    if (jid) {
      let followError = null;
      let liveUpdate = false;
      try {
        const rawFollow = await this.rawMexFollow(jid);
        const parsed = rawFollow ? JSON.parse(rawFollow) : null;
        const joined = parsed?.data?.xwa2_newsletter_join_v2 || parsed?.data?.xwa2_newsletter_follow;
        const state = joined?.state?.type || joined?.state || '';
        if (parsed?.errors?.length) {
          followError = parsed.errors.map((e) => e.message || 'error').join(', ');
        } else if (state && String(state).toUpperCase() !== 'ACTIVE') {
          followError = `estado ${state}`;
        } else if (!joined) {
          followError = 'respuesta de follow vacía';
        }
      } catch (e) {
        followError = e.message;
      }

      if (typeof this.sock.subscribeNewsletterUpdates === 'function') {
        try {
          const res = await this.sock.subscribeNewsletterUpdates(jid);
          liveUpdate = Boolean(res);
        } catch (e) {
          if (!followError) followError = `live updates: ${e.message}`;
        }
      }
      this.savedMonitoredIds.add(jid);
      this.monitoredChats.set(jid, {
        id: jid,
        name: `📢 ${name}`,
        type: 'channel',
        url: `https://whatsapp.com/channel/${code}`,
        enabled: true
      });
      this.saveConfig();
      if (followError) {
        console.warn(`⚠️ Canal ${name} (${jid}): ${followError}`);
      } else {
        console.log(`✅ Canal de WhatsApp activo: ${name} (${jid})${liveUpdate ? ' [live]' : ''}`);
      }
      return { id: jid, name, code, liveUpdate, error: followError };
    }
    return null;
  }

  toggleChatMonitor(chatId, enabled, name = '') {
    if (enabled) {
      this.savedMonitoredIds.add(chatId);
    } else {
      this.savedMonitoredIds.delete(chatId);
    }
    const existing = this.monitoredChats.get(chatId) || {
      id: chatId,
      name: name || chatId,
      type: chatId.endsWith('@newsletter') ? 'channel' : 'group'
    };
    existing.enabled = enabled;
    this.monitoredChats.set(chatId, existing);
    this.saveConfig();
    return this.getState();
  }

  /**
   * Guarda una foto de cada mensaje entrante (incluso los que fallan al descifrar).
   * Es clave para distinguir "no llegan mensajes" de "llegan pero no se descifran".
   */
  recordUpsert(msg, type) {
    this.diag.upserts += 1;
    this.diag.lastEventAt = Date.now();

    const content = normalizeMessageContent(msg.message) || null;
    const contentType = content
      ? Object.keys(content).find(
          (k) => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage'
        ) || 'vacio'
      : 'sin-contenido';
    const stub = msg.messageStubType ?? null;
    const isCiphertext = stub === proto.WebMessageInfo.StubType.CIPHERTEXT;

    if (!content || isCiphertext) {
      this.diag.decryptFailures += 1;
      this.diag.lastDecryptFailureAt = new Date().toISOString();
      if (this.diag.decryptFailures <= 5 || this.diag.decryptFailures % 25 === 0) {
        console.warn(
          `[WA] ⚠️ Mensaje recibido pero NO se pudo descifrar (total ${this.diag.decryptFailures}). ` +
            `stub=${stub ?? 'sin contenido'} params=${JSON.stringify(msg.messageStubParameters || [])}`
        );
      }
    } else {
      this.diag.messagesSeen += 1;
    }

    const entry = {
      at: new Date().toISOString(),
      type,
      chat: msg.key?.remoteJid || null,
      fromMe: Boolean(msg.key?.fromMe),
      contentType,
      stub
    };
    this.diag.recent.unshift(entry);
    if (this.diag.recent.length > 12) this.diag.recent.length = 12;
  }

  /** Ping real al servidor de WhatsApp (IQ con respuesta). Devuelve true si respondió. */
  async pingServer(timeoutMs = 15000) {
    if (!this.sock || this.status !== 'connected') return false;
    let timer = null;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout ${timeoutMs}ms`)), timeoutMs);
      });
      await Promise.race([this.sock.fetchBlocklist(), timeout]);
      return true;
    } catch (e) {
      console.warn('[WA] Ping al servidor falló:', e.message);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Vigila la conexión aunque el panel diga "conectado":
   * 1) hace ping al servidor cada 3 min y
   * 2) si pasan horas sin recibir ningún mensaje (con 15 canales activos es anómalo),
   *    fuerza un reinicio del socket.
   */
  startWatchdog(intervalMs = 3 * 60 * 1000, silenceMs = 4 * 60 * 60 * 1000) {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(async () => {
      try {
        await this.runWatchdog(silenceMs);
      } catch (e) {
        console.error('[WA] Error en watchdog:', e.message);
      }
    }, intervalMs);
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();
  }

  async runWatchdog(silenceMs) {
    if (this.forceReconnecting) return;

    // Conexión colgada en "connecting" (no llegó ni QR ni open/close).
    if (this.status === 'connecting') {
      const since = this._connectStartedAt || 0;
      if (since && Date.now() - since > 4 * 60 * 1000) {
        await this.forceReconnect('conexión colgada en estado connecting');
      }
      return;
    }

    // Quedó "disconnected" sin una reconexión programada.
    if (this.status === 'disconnected') {
      if (!this.reconnectTimer && !this.starting) {
        console.warn('[WA] Watchdog: estado disconnected sin reconexión programada, reintentando');
        try {
          await this.start();
        } catch (e) {
          console.error('[WA] Watchdog no pudo reconectar:', e.message);
        }
      }
      return;
    }

    if (this.status !== 'connected' || !this.sock) return;

    const ok = await this.pingServer();
    this.diag.lastPingAt = new Date().toISOString();
    this.diag.lastPingOk = ok;

    if (!ok) {
      await this.forceReconnect('el ping al servidor de WhatsApp falló');
      return;
    }

    const last = this.diag.lastEventAt || (this.diag.connectedAt ? Date.parse(this.diag.connectedAt) : null);
    if (last && Date.now() - last > silenceMs) {
      const mins = Math.round((Date.now() - last) / 60000);
      await this.forceReconnect(`sin mensajes entrantes hace ${mins} min`);
    }
  }

  /** Cierra el socket actual y abre uno nuevo conservando la sesión guardada. */
  async forceReconnect(reason = 'manual') {
    if (this.forceReconnecting) return this.getState();
    this.forceReconnecting = true;
    this.diag.reconnects += 1;
    this.diag.lastReconnectReason = reason;
    console.warn(`[WA] 🔄 Reiniciando conexión de WhatsApp: ${reason}`);

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const old = this.sock;
    // Invalidar cualquier _start en curso para que no cree un socket duplicado.
    this._connectGeneration = (this._connectGeneration || 0) + 1;
    this.starting = null;
    this._connectStartedAt = null;
    this.sock = null;
    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.connectedUser = null;

    try {
      // Desconectar listeners del socket viejo para que su evento "close"
      // no pise el estado del socket nuevo.
      if (old?.ev) {
        old.ev.removeAllListeners('connection.update');
        old.ev.removeAllListeners('messages.upsert');
      }
      if (old?.ws && typeof old.ws.close === 'function') old.ws.close();
    } catch (e) {}

    await new Promise((r) => setTimeout(r, 2000));

    try {
      await this.start();
    } catch (e) {
      console.error('[WA] No se pudo reconectar:', e.message);
      this.status = 'disconnected';
    } finally {
      this.forceReconnecting = false;
    }

    return this.getState();
  }

  async handleIncomingMessage(msg) {
    if (!msg.message) return;
    const msgId = msg.key?.id;
    if (msgId && this.sentMessageIds.has(msgId)) return;

    const remoteJid = msg.key.remoteJid || '';
    if (remoteJid === 'status@broadcast') return;

    // Desenvuelve mensajes "efímeros" (desaparecen), view-once, editados, etc.
    const content = normalizeMessageContent(msg.message) || {};

    // Ignorar siempre documentos (como los PDFs que envía el bot)
    if (content.documentMessage || content.documentWithCaptionMessage) return;

    // Extraer texto del mensaje o caption de imagen
    const text =
      content.conversation ||
      content.extendedTextMessage?.text ||
      content.imageMessage?.caption ||
      content.videoMessage?.caption ||
      '';

    if (text) this.diag.lastIncomingAt = new Date().toISOString();

    const hasImage = Boolean(content.imageMessage);

    // Registrar el canal o grupo si aparece en el tráfico.
    // Si es un canal de WhatsApp seguido por la cuenta, habilitarlo y resolver
    // su nombre/URL automáticamente (hay canales extra además de los default).
    const isNewsletter = remoteJid.endsWith('@newsletter');
    if (isNewsletter || remoteJid.endsWith('@g.us')) {
      if (!this.monitoredChats.has(remoteJid)) {
        this.monitoredChats.set(remoteJid, {
          id: remoteJid,
          name: msg.pushName || (isNewsletter ? `Canal (${remoteJid.slice(0, 10)})` : remoteJid),
          type: isNewsletter ? 'channel' : 'group',
          ...(isNewsletter ? { url: '' } : {}),
          enabled: isNewsletter ? true : this.savedMonitoredIds.has(remoteJid)
        });
        if (isNewsletter) {
          this.savedMonitoredIds.add(remoteJid);
          this.saveConfig();
          this.resolveChannelLater(remoteJid);
        }
      } else if (isNewsletter) {
        const existing = this.monitoredChats.get(remoteJid);
        if (existing && (!existing.enabled || !existing.url || /^Canal \(/.test(existing.name || ''))) {
          existing.enabled = true;
          existing.type = 'channel';
          if (!existing.url) existing.url = '';
          this.savedMonitoredIds.add(remoteJid);
          this.monitoredChats.set(remoteJid, existing);
          this.saveConfig();
          this.resolveChannelLater(remoteJid);
        }
      }
    }

    // Evitar cualquier mensaje generado por el propio bot
    if (
      text.includes('🎯 *MATCH LABORAL PARA ANTONELLA*') ||
      text.includes('CV adaptado para:') ||
      text.includes('POSTULAR POR WHATSAPP (1 CLIC)') ||
      text.includes('Abajo te adjunto el CV en PDF')
    ) {
      return;
    }

    // Si en el grupo Empleos Anto pegan un link de Canal de WhatsApp (https://whatsapp.com/channel/...), lo agregamos automáticamente
    const channelLinkMatch = text.match(/https?:\/\/(?:www\.)?whatsapp\.com\/channel\/([A-Za-z0-9]+)/i);
    if (channelLinkMatch && (remoteJid.endsWith('@g.us') || msg.key.fromMe)) {
      try {
        const added = await this.followChannelByCodeOrUrl(channelLinkMatch[1], 'Nuevo Canal de Empleos');
        if (added) {
          const confirmMsg = await this.sock.sendMessage(remoteJid, {
            text: `✅ *Canal de Bolsa de Trabajo agregado y monitoreado en vivo:*\n📢 *${added.name}*\nApenas publiquen una oferta para Antonella, les mando el CV adaptado acá.`
          });
          if (confirmMsg?.key?.id) this.sentMessageIds.add(confirmMsg.key.id);
        }
      } catch (e) {
        console.error('Error agregando canal por link:', e.message);
      }
      return;
    }

    // Comando de estado: "@verificar", "!estado", "#ping" → responde con el reporte del bot
    const isStatusCommand = /(^|\s)[@!#/](verificar|estado|status|ping)\b/i.test(text);
    const isGroup = remoteJid.endsWith('@g.us');
    const isDirect = remoteJid.endsWith('@s.whatsapp.net');
    if (isStatusCommand && (isGroup || msg.key.fromMe || isDirect)) {
      console.log(`[WA] Comando de estado recibido de ${remoteJid}: "${text.slice(0, 40)}"`);
      try {
        const report = this.buildStatusReport();
        const sent = await this.sock.sendMessage(remoteJid, { text: report });
        if (sent?.key?.id) this.sentMessageIds.add(sent.key.id);
        this.diag.statusReplies += 1;
        this.diag.lastStatusReply = {
          at: new Date().toISOString(),
          chat: remoteJid,
          ok: Boolean(sent?.key?.id)
        };
      } catch (e) {
        console.error('Error respondiendo @verificar:', e.message);
        this.diag.lastStatusReply = {
          at: new Date().toISOString(),
          chat: remoteJid,
          ok: false,
          error: e.message
        };
      }
      return;
    }

    // En chats personales, SOLO procesar si el usuario puso explícitamente #cv / #empleo
    // En el Grupo Exclusivo de Alertas (de Joni y Anto), procesar cualquier oferta o flyer que reenvíen ahí
    // En Canales/Grupos de bolsas de trabajo monitoreados, procesar cuando parece oferta laboral
    const isDedicatedAlertGroup =
      remoteJid.endsWith('@g.us') && String(this.notifyNumber || '').includes(remoteJid);
    const hasTriggerTag = /#cv|#empleo|#oferta/i.test(text);
    // Solo #cv fuerza el reporte de un aviso con match bajo (los hashtags #empleo/#oferta
    // los usan los canales en casi todos sus posts y generaban ruido).
    const forceReport = /#cv/i.test(text);
    const isMonitoredChannelOrGroup =
      this.savedMonitoredIds.has(remoteJid) ||
      (remoteJid.endsWith('@newsletter') && this.autoMonitorKeywords);

    const looksLikeJobOffer =
      /cv|curriculum|currículum|buscamos|búsqueda|busqueda|recepcionista|administrativ|secretaria|admisión|admision|atención al cliente|data entry|vacante|puesto|enviar mail|asunto|horario|remuneración|sueldo|zona/i.test(
        text
      ) ||
      ((isMonitoredChannelOrGroup || isDedicatedAlertGroup) && hasImage);

    const shouldProcess =
      hasTriggerTag ||
      (isDedicatedAlertGroup && looksLikeJobOffer) ||
      (isMonitoredChannelOrGroup && (remoteJid.endsWith('@newsletter') || remoteJid.endsWith('@g.us')) && looksLikeJobOffer);

    if (!shouldProcess) return;

    // Anti-duplicado si llega el mismo aviso dos veces seguidas en menos de 60 segundos
    const fingerprint = (text || 'img').slice(0, 120);
    if (fingerprint === this.lastProcessedText && Date.now() - this.lastProcessedTime < 60000) {
      return;
    }
    this.lastProcessedText = fingerprint;
    this.lastProcessedTime = Date.now();

    let imageBuffer = null;
    let imageMimeType = 'image/jpeg';

    if (hasImage) {
      try {
        imageBuffer = await downloadMediaMessage(
          msg,
          'buffer',
          {},
          {
            logger: pino({ level: 'silent' }),
            reuploadRequest: this.sock.updateMediaMessage
          }
        );
        imageMimeType = msg.message.imageMessage.mimetype || 'image/jpeg';
      } catch (e) {
        console.error('No se pudo descargar imagen del flyer WA:', e.message);
      }

      // Algunos flyers de canales vienen sin mediaKey (no encriptados): los bajamos directo de la URL.
      if (!imageBuffer && msg.message?.imageMessage?.url) {
        try {
          const imgRes = await fetch(msg.message.imageMessage.url);
          if (imgRes.ok) {
            const buf = Buffer.from(await imgRes.arrayBuffer());
            const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
            const isPng = buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50;
            const isWebp = buf.length > 12 && buf.toString('ascii', 8, 12) === 'WEBP';
            if (isJpeg || isPng || isWebp) {
              imageBuffer = buf;
              imageMimeType =
                msg.message.imageMessage?.mimetype ||
                (isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg');
            }
          }
        } catch (e2) {
          console.error('No se pudo descargar flyer directo:', e2.message);
        }
      }
    }

    const cleanText = text.replace(/#cv|#empleo|#oferta/gi, '').trim();
    const sourceLabel = remoteJid.endsWith('@newsletter')
      ? 'Canal de WhatsApp'
      : remoteJid.endsWith('@g.us')
      ? this.monitoredChats.get(remoteJid)?.name || 'Grupo de WhatsApp'
      : 'WhatsApp (Reenviado)';

    if (this.onOfferDetected) {
      const result = await this.onOfferDetected({
        text: cleanText,
        imageBuffer,
        imageMimeType,
        source: sourceLabel
      });

      // El reporte al grupo solo se manda si el match vale la pena.
      // Los avisos con match bajo se descartan en silencio (solo quedan en el log),
      // salvo que se pidan explícitamente reenviando el aviso con #cv.
      if (result && result.isJobOffer !== false) {
        const score = Number(result.analysis?.matchScore || 0);
        const job = result.analysis?.jobDetails || {};
        // Sin email, teléfono ni link no hay forma de postularse: el aviso no aporta nada
        const actionable = Boolean(job.contactEmail || job.contactPhone || job.applyUrl);

        if (!actionable && !forceReport) {
          console.log(`[WA] Aviso sin email/teléfono/link - se descarta: ${job.title || 'sin puesto'}`);
        } else if (score < MIN_REPORT_SCORE && !forceReport) {
          console.log(
            `[WA] Aviso descartado sin notificar (match ${score}% < ${MIN_REPORT_SCORE}%): ` +
            `${job.title || 'sin puesto'} · ${job.contactEmail || job.contactPhone || 'sin contacto'}`
          );
        } else {
          // Score bueno o pedido con #cv: enviamos el CV adaptado y el reporte completo
          if (forceReport) result.forceAutoApply = true;
          await this.sendReadyApplicationToUser(result);
        }
      }
    }
  }

  /**
   * Envía automáticamente el CV en PDF al WhatsApp del reclutador si el número es real y no fue contactado antes
   */
  async autoSendWhatsAppToRecruiter(record) {
    const job = record?.analysis?.jobDetails || {};
    const msgs = record?.analysis?.applicationMessages || {};
    const pdf = record?.pdf;
    const phone = String(job.contactPhone || '').replace(/\D/g, '');

    if (!phone || phone.length < 10) {
      return { sent: false, reason: 'El aviso no incluye número de WhatsApp' };
    }
    if (BLOCKED_PHONES.has(phone)) {
      return { sent: false, reason: 'Número de prueba o propio ignorado' };
    }
    if (!this.sock || this.status !== 'connected') {
      return { sent: false, reason: 'WhatsApp desconectado' };
    }

    const history = loadSentContacts();
    if (history.phones[phone]) {
      return {
        sent: false,
        alreadySent: true,
        reason: `Ya se había enviado CV al WhatsApp +${phone} el ${new Date(history.phones[phone].sentAt).toLocaleDateString('es-AR')}`
      };
    }

    // Doble verificación contra el historial de ofertas (persiste en Render)
    if (alreadyContactedInHistory(null, phone)) {
      return {
        sent: false,
        alreadySent: true,
        reason: `Ya se había enviado CV al WhatsApp +${phone} (verificado en historial de ofertas)`
      };
    }

    try {
      const check = await this.sock.onWhatsApp(phone);
      const exists = Array.isArray(check) && check[0]?.exists;
      const recruiterJid = exists ? check[0].jid : `${phone}@s.whatsapp.net`;

      if (!exists) {
        return { sent: false, reason: `El número +${phone} no tiene cuenta activa de WhatsApp` };
      }

      const introText =
        msgs.whatsappText ||
        `Hola! Qué tal? Mi nombre es Antonella Solange Fernández, vi la búsqueda de *${job.title || 'Recepcionista / Administrativa'}* y me interesa postularme. Cuento con experiencia comprobable desde 2021 en recepción, atención al público, admisión, turnos y sistemas informáticos (actualmente en UPA 4). Resido en Ciudadela (límite con CABA) con disponibilidad inmediata. Adjunto mi CV actualizado. Muchas gracias!`;

      const sent1 = await this.sock.sendMessage(recruiterJid, { text: introText });
      if (sent1?.key?.id) this.sentMessageIds.add(sent1.key.id);

      if (pdf?.filePath && fs.existsSync(pdf.filePath)) {
        const sent2 = await this.sock.sendMessage(recruiterJid, {
          document: fs.readFileSync(pdf.filePath),
          mimetype: 'application/pdf',
          fileName: `CV_Antonella_Solange_Fernandez.pdf`,
          caption: `CV - Antonella Solange Fernández (${job.title || 'Postulación'})`
        });
        if (sent2?.key?.id) this.sentMessageIds.add(sent2.key.id);
      } else {
        console.warn(`[WA] Aviso enviado a +${phone} SIN PDF adjunto (archivo no disponible)`);
      }

      history.phones[phone] = {
        sentAt: new Date().toISOString(),
        jobTitle: job.title
      };
      saveSentContacts(history);

      return {
        sent: true,
        recipient: `+${phone}`
      };
    } catch (err) {
      console.error(`Error auto-enviando WA al reclutador +${phone}:`, err.message);
      return { sent: false, reason: err.message };
    }
  }

  async sendReadyApplicationToUser(record, targetJidOverride = null) {
    if (!this.sock || this.status !== 'connected') return;

    // Asegurar que el perfil esté disponible (si no, cargarlo)
    if (!record.profile) {
      try {
        record.profile = JSON.parse(fs.readFileSync(PROFILE_PATH, 'utf8'));
      } catch (e) {
        console.error('Error cargando perfil:', e.message);
      }
    }

    // Asegurar que el PDF del CV exista (se regenera si el deploy borró el archivo)
    await ensureRecordPdf(record);

    // Soporta múltiples números separados por coma o el Grupo Exclusivo Empleos Anto (@g.us)
    const rawTargets = targetJidOverride
      ? [targetJidOverride]
      : String(this.notifyNumber || '120363415618148219@g.us')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);

    const targetJids = rawTargets.map((t) => {
      if (t.includes('@')) return t;
      return `${t.replace(/\D/g, '')}@s.whatsapp.net`;
    });

    const { analysis, pdf } = record;
    const job = analysis.jobDetails || {};
    const msgs = analysis.applicationMessages || {};

    // 1. Ejecutar auto-postulación si autoApplyEnabled está activo y el match >= MIN_AUTOAPPLY_SCORE
    let waAutoResult = null;
    let emailAutoResult = null;

    console.log(`[AUTO-APPLY] autoApplyEnabled=${this.autoApplyEnabled}, score=${analysis.matchScore}, contactEmail=${job.contactEmail}, contactPhone=${job.contactPhone}, hasProfile=${!!record.profile}, pdf=${!!pdf?.filePath}`);

    if (this.autoApplyEnabled && (analysis.matchScore >= MIN_AUTOAPPLY_SCORE || record.forceAutoApply)) {
      if (job.contactPhone) {
        console.log(`[AUTO-APPLY] Enviando WhatsApp al reclutador: ${job.contactPhone}`);
        waAutoResult = await this.autoSendWhatsAppToRecruiter(record);
        console.log(`[AUTO-APPLY] WhatsApp result:`, JSON.stringify(waAutoResult));
      }
      if (job.contactEmail && record.profile) {
        console.log(`[AUTO-APPLY] Enviando Email al reclutador: ${job.contactEmail}`);
        emailAutoResult = await sendEmailApplication({
          toEmail: job.contactEmail,
          subject: job.emailSubject || msgs.emailSubject || `CV - ${job.title} - Antonella Solange Fernández`,
          bodyText: msgs.emailBody,
          pdfPath: pdf?.filePath,
          pdfFileName: `CV_Antonella_Solange_Fernandez.pdf`,
          profile: record.profile
        });
        console.log(`[AUTO-APPLY] Email result:`, JSON.stringify(emailAutoResult));
      } else if (job.contactEmail && !record.profile) {
        console.log(`[AUTO-APPLY] No se pudo enviar email: falta perfil`);
        emailAutoResult = { sent: false, reason: 'Falta perfil de Antonella' };
      }
    } else {
      console.log(`[AUTO-APPLY] Auto-apply desactivado o score < ${MIN_AUTOAPPLY_SCORE}% (${analysis.matchScore})`);
    }

    // 2. Armar el reporte de envío para el grupo "Empleos Anto 🤪"
    const deliveryLines = [];
    if (waAutoResult?.sent) {
      deliveryLines.push(`✅ *CV ENVIADO AUTOMÁTICAMENTE POR WHATSAPP A:* ${waAutoResult.recipient}`);
      record.applied = true;
      record.appliedAt = record.appliedAt || new Date().toISOString();
    } else if (job.contactPhone) {
      const waLink = `https://wa.me/${job.contactPhone}?text=${encodeURIComponent(msgs.whatsappText || '')}`;
      deliveryLines.push(
        `📲 *WhatsApp del aviso (+${job.contactPhone}):* ${waAutoResult?.reason || 'Listo para enviar'}\n👉 ${waLink}`
      );
    }

    if (emailAutoResult?.sent) {
      deliveryLines.push(
        `✅ *CV ENVIADO AUTOMÁTICAMENTE POR EMAIL A:* ${emailAutoResult.recipient}\n   • *Asunto usado:* ${emailAutoResult.subject}`
      );
      record.applied = true;
      record.appliedAt = record.appliedAt || new Date().toISOString();
    } else if (job.contactEmail) {
      deliveryLines.push(
        `📧 *Email del aviso:* ${job.contactEmail} (Asunto: *${job.emailSubject || msgs.emailSubject}*)\n   _(${emailAutoResult?.reason || 'Listo para enviar'})_`
      );
    }

    if (job.applyUrl) {
      deliveryLines.push(`🔗 *Portal / Link de la oferta:* ${job.applyUrl}`);
    }

    if (deliveryLines.length === 0) {
      deliveryLines.push(`ℹ️ _El aviso no especificó teléfono ni email de texto (ver flyer o link)._`);
    }

    const headerBanner =
      waAutoResult?.sent || emailAutoResult?.sent
        ? `🚀 *POSTULACIÓN AUTOMÁTICA REALIZADA (${analysis.matchScore}% Match)*`
        : `🎯 *NUEVA OFERTA DETECTADA PARA ANTONELLA (${analysis.matchScore}% Match)*`;

    const summaryMsg =
      `${headerBanner}\n\n` +
      `📌 *Puesto:* ${job.title || 'Recepcionista / Administrativa'}\n` +
      `🏢 *Origen / Empresa:* ${record.source || job.company || 'Canal Bolsa de Trabajo BA'}\n` +
      `📍 *Zona:* ${job.location || 'CABA / GBA Oeste'}\n` +
      `💡 *Detalle:* ${analysis.matchReason || 'Perfil compatible'}\n\n` +
      `📬 *REPORTE DE ENVÍO DEL CV:*\n` +
      `${deliveryLines.join('\n\n')}\n\n` +
      (pdf?.filePath && fs.existsSync(pdf.filePath)
        ? `📄 *Abajo te dejo copia del CV en PDF que se preparó/envió para esta búsqueda:*`
        : `⚠️ _El PDF del CV no está disponible para adjuntar._`);

    const pdfBuffer = pdf?.filePath && fs.existsSync(pdf.filePath) ? fs.readFileSync(pdf.filePath) : null;

    for (const jid of targetJids) {
      try {
        const sent1 = await this.sock.sendMessage(jid, { text: summaryMsg });
        if (sent1?.key?.id) this.sentMessageIds.add(sent1.key.id);

        if (pdfBuffer) {
          const sent2 = await this.sock.sendMessage(jid, {
            document: pdfBuffer,
            mimetype: 'application/pdf',
            fileName: pdf.fileName,
            caption: `CV adaptado para: ${job.title}`
          });
          if (sent2?.key?.id) this.sentMessageIds.add(sent2.key.id);
        }
      } catch (e) {
        console.error(`Error enviando alerta WA a ${jid}:`, e.message);
      }
    }

    // Persistir el estado final en el historial (después de saber si se aplicó o no).
    // Solo se marca como aplicada cuando hubo envío real, para no borrar un estado previo.
    const historyPatch = {};
    if (record.pdf) historyPatch.pdf = record.pdf;
    if (record.applied) {
      historyPatch.applied = true;
      historyPatch.appliedAt = record.appliedAt || new Date().toISOString();
    }
    if (Object.keys(historyPatch).length) updateHistoryRecord(record.id, historyPatch);
  }

  async disconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      try {
        await this.sock.logout();
      } catch (e) {}
    }
    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.connectedUser = null;
    try {
      fs.rmSync(this.authDir, { recursive: true, force: true });
    } catch (e) {}
    // Borrar la sesión persistida para que el próximo inicio pida QR limpio
    await clearRemoteAuth().catch(() => {});
    return this.getState();
  }
}

module.exports = {
  WhatsAppJobAssistant,
  // Helpers exportados para pruebas / uso desde el panel
  ensureRecordPdf,
  updateHistoryRecord
};
