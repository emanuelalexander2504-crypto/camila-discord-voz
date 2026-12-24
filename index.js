// Camila - host delgado de llamada Discord (Angel, 2026-12-24).
// Esto NO es otra Camila: solo es su oido y su boca en el canal de voz.
// Entra al canal (gateway + UDP, que la compu de Mole no puede), escucha,
// manda el audio firmado por relay a la Camila de verdad (memoria unica,
// Whisper, cerebro y voz Piper mexicana alla) y reproduce su respuesta.
//
// Secretos SOLO por variables de entorno del host, nunca en codigo:
//   DISCORD_TOKEN          token del bot Camila, SOLO el token, sin "Bot "
//   CAMILA_RELAY_SECRET    secreto compartido que te da Mole
// Opcionales: CAMILA_SUPABASE_URL, CAMILA_SUPABASE_PUBLISHABLE_KEY
// (la clave publicable es publica, va por defecto).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Client, GatewayIntentBits, Partials, ActivityType, AttachmentBuilder } from 'discord.js';
import {
  joinVoiceChannel, createAudioPlayer, createAudioResource, StreamType,
  VoiceConnectionStatus, AudioPlayerStatus, EndBehaviorType, entersState,
  generateDependencyReport,
} from '@discordjs/voice';
import prism from 'prism-media';
import WebSocket from 'ws';

const TOKEN = (process.env.DISCORD_TOKEN || process.env.DISCORD_BOT_TOKEN || '')
  .replace(/^Bot\s+/i, '').trim();
const RELAY_SECRET = process.env.CAMILA_RELAY_SECRET || '';
const SUPABASE_URL = process.env.CAMILA_SUPABASE_URL
  || 'https://ejkchpnbpyuczuhgflhc.supabase.co';
const PUBLISHABLE_KEY = process.env.CAMILA_SUPABASE_PUBLISHABLE_KEY
  || 'sb_publishable_E2BDLHMdQGyNdKdxNfgNXw_1WoS7hHT';
const RELAY_CHANNEL = 'camila-discord-voz-v1';
const CHUNK_BYTES = 48 * 1024;
const ANGEL_ID = (process.env.DISCORD_ANGEL_ID || '1585768741348839527').replace(/\D/g, '');
const BRANDON_ID = (process.env.DISCORD_BRANDON_ID || '').replace(/\D/g, '');

const norm = (s = '') => String(s).toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').trim();

export function detectVoiceCommand(text = '', { addressed = false } = {}) {
  const t = norm(text).replace(/[¿?¡!.,;:()"']/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const named = /\b(camila|cami|camilita|vexa)\b/.test(t);
  const toHer = addressed || named;
  const voiceContext = /\b(llamada|voz|canal|discord|general)\b/.test(t);

  // Salir / no entrar, dicho como sea. Esto tambien frena la entrada
  // automatica hasta que la persona salga de voz y vuelva a entrar.
  if (/\b(no entres|no vengas|no te metas|no quiero llamada|no quiero hablar por voz)\b/.test(t)) return 'leave';
  if (/\b(cuelga|desconectate|salte|vete de la llamada|sal de la llamada|sal del canal|termina la llamada|deja la llamada)\b/.test(t)) return 'leave';
  if (toHer && /\b(sal|vete|fuera|adios|chao)\b/.test(t)
    && (voiceContext || /\b(de aqui|de aca|ya)\b/.test(t) || t.split(' ').length <= 4)) return 'leave';

  if (!toHer && !voiceContext) return null;
  // "ven a ver esto" no es invitacion a llamada.
  if (/\bven(?:te)? a (ver|mirar|checar|revisar)\b/.test(t) && !voiceContext) return null;

  const invitation = [
    /\b(metete|unete|conectate|pasate|jalate|acompaname|sigueme)\b/,
    /\bentra\b(?=.*\b(llamada|voz|canal|conmigo|aca|aqui)\b)/,
    /^(camila|cami|camilita|vexa)?\s*entra$/,
    /\b(ven|vente|venite)\b/,
    /\b(puedes|quieres|te animas a|te metes|te unes|te vienes)\b.*\b(entrar|venir|meterte|unirte|hablar|platicar)\b/,
    /\b(quiero|vamos a|podemos)\b.*\b(hablar|platicar|conversar|llamada|voz)\b/,
    /\b(hablamos|platicamos|conversamos)\b/,
    /\b(quiero hablar contigo|hablame|escuchame|habla conmigo|platica conmigo)\b/,
    /\b(estoy|ando|ya estoy|te espero|estamos)\b.*\b(llamada|voz|canal|general|solo|sola|aca|aqui)\b/,
    /\b(llamame|llamada conmigo|habla conmigo en voz|vente conmigo|entra conmigo|metete conmigo|pasate conmigo)\b/,
    /\b(vente|ven|pasate|jalate|metete|entra)\b.*\b(aca|aqui|conmigo|pa aca|para aca)\b/,
  ].some((re) => re.test(t));
  if (!invitation) return null;
  // Sin nombre ni mencion, una frase suelta solo cuenta si trae contexto
  // de voz claro; asi "ven" entre otros no la mete a cualquier platica.
  if (!toHer && !/\b(llamada|voz|canal de voz)\b/.test(t)) return null;
  return 'join';
}

// PCM 48 kHz estereo s16le -> WAV 16 kHz mono s16le, sin ffmpeg.
export function pcm48StereoToWav16Mono(pcm) {
  const frames = Math.floor(pcm.length / 4);
  const outFrames = Math.floor(frames / 3);
  const data = Buffer.alloc(outFrames * 2);
  for (let i = 0; i < outFrames; i++) {
    let sum = 0;
    for (let j = 0; j < 3; j++) {
      const off = (i * 3 + j) * 4;
      sum += pcm.readInt16LE(off) + pcm.readInt16LE(off + 2);
    }
    const v = Math.max(-32768, Math.min(32767, Math.round(sum / 6)));
    data.writeInt16LE(v, i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

export function pcm16MonoToWav(pcm) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

// VAD real por energia sobre PCM 16 kHz mono. Discord puede disparar
// "speaking" y mandar silencio/ruido; Whisper alucina "Gracias." con eso.
// Solo pasa voz con frames sonoros suficientes y nivel claro.
export function analyzePcm16Mono(pcm) {
  const samples = Math.floor(pcm.length / 2);
  const frameSamples = 320; // 20 ms a 16 kHz
  let peak = 0;
  let sumSquares = 0;
  let voicedFrames = 0;
  let frames = 0;
  for (let off = 0; off + frameSamples <= samples; off += frameSamples) {
    let frameSquares = 0;
    for (let i = 0; i < frameSamples; i++) {
      const v = pcm.readInt16LE((off + i) * 2) / 32768;
      const a = Math.abs(v);
      if (a > peak) peak = a;
      frameSquares += v * v;
      sumSquares += v * v;
    }
    frames++;
    const frameRms = Math.sqrt(frameSquares / frameSamples);
    if (frameRms >= 0.012) voicedFrames++;
  }
  const rms = samples ? Math.sqrt(sumSquares / samples) : 0;
  const voicedMs = voicedFrames * 20;
  const durationMs = Math.round(samples / 16);
  const clear = voicedMs >= 240 && peak >= 0.035 && rms >= 0.006;
  return { peak, rms, voicedMs, durationMs, frames, voicedFrames, clear };
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter(k => k !== 'sig').sort()
      .map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function signRelay(payload, secret) {
  const body = { ...payload };
  delete body.sig;
  body.sig = createHmac('sha256', secret).update(canonical(body)).digest('hex');
  return body;
}

export function verifyRelay(payload, secret, seen) {
  if (!payload || typeof payload !== 'object' || !secret) return false;
  const sig = String(payload.sig || '');
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;
  if (Math.abs(Date.now() - Number(payload.at || 0)) > 5 * 60_000) return false;
  const expected = createHmac('sha256', secret).update(canonical(payload)).digest('hex');
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  if (seen) {
    const nonce = String(payload.nonce || '');
    if (!nonce || seen.has(nonce)) return false;
    seen.add(nonce);
    if (seen.size > 4000) for (const old of [...seen].slice(0, 2000)) seen.delete(old);
  }
  return true;
}


export class VoiceHost {
  constructor() {
    this.client = null;
    this.sessions = new Map(); // guildId -> sesion
    this.ws = null;
    this.ref = 0;
    this.joined = false;
    this.backoffMs = 1000;
    this.seen = new Set();
    this.pending = new Map(); // turn -> {chunks,total,resolve,timer}
    this.pendingInvites = new Map(); // guild:user -> {expires,textChannelId}
    this.suppressedAuto = new Map(); // guild:user -> hasta que salga de voz
    this.autoJoining = new Set();
    this.identityCache = new Map(); // userId -> {isAngel,isBrandon,expires}
  }

  // ---------- relay con la Camila de verdad ----------
  connectRelay() {
    const url = SUPABASE_URL.replace(/^https:/, 'wss:')
      + `/realtime/v1/websocket?apikey=${PUBLISHABLE_KEY}&vsn=1.0.0`;
    const ws = new WebSocket(url, { handshakeTimeout: 15_000 });
    this.ws = ws;
    ws.on('open', () => {
      this.backoffMs = 1000;
      ws.send(JSON.stringify({
        topic: 'realtime:' + RELAY_CHANNEL, event: 'phx_join',
        payload: { config: { broadcast: { self: false, ack: false }, presence: { key: '' }, private: false } },
        ref: String(++this.ref),
      }));
      this.joined = true;
      this.send({ kind: 'hello', inVoice: this.sessions.size > 0 });
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++this.ref) }));
          this.send({ kind: 'heartbeat', inVoice: this.sessions.size > 0 });
        }
      }, 20_000);
      console.log('Camila voz host: relay conectado con Camila.');
    });
    ws.on('message', (data) => this.onWire(data));
    ws.on('error', (e) => console.log('relay error:', e?.message || e));
    ws.on('close', () => {
      clearInterval(this.heartbeatTimer);
      this.joined = false;
      setTimeout(() => this.connectRelay(), this.backoffMs);
      this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    });
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.joined) return false;
    const signed = signRelay({
      v: 1, at: Date.now(), nonce: randomBytes(12).toString('base64url'),
      from: 'host', ...payload,
    }, RELAY_SECRET);
    this.ws.send(JSON.stringify({
      topic: 'realtime:' + RELAY_CHANNEL, event: 'broadcast',
      payload: { type: 'broadcast', event: 'dv', payload: signed },
      ref: String(++this.ref),
    }));
    return true;
  }

  onWire(data) {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    if (msg.event !== 'broadcast') return;
    if (String(msg.topic || '') !== 'realtime:' + RELAY_CHANNEL) return;
    const p = msg.payload?.payload || {};
    if (p.from !== 'camila' || !verifyRelay(p, RELAY_SECRET, this.seen)) return;
    const entry = this.pending.get(String(p.turn || ''));
    if (!entry) return;
    if (p.kind === 'reply-chunk') {
      entry.chunks.set(Number(p.seq) || 0, Buffer.from(String(p.data || ''), 'base64'));
      entry.total = Number(p.total) || entry.total;
    } else if (p.kind === 'reply-end') {
      this.pending.delete(String(p.turn));
      clearTimeout(entry.timer);
      const audio = entry.total && entry.chunks.size >= entry.total
        ? Buffer.concat(Array.from({ length: entry.total },
          (_, i) => entry.chunks.get(i) || Buffer.alloc(0)))
        : null;
      entry.resolve({ text: p.text || '', action: p.action || '', audio,
        isAngel: Boolean(p.isAngel), isBrandon: Boolean(p.isBrandon) });
    }
  }

  askCamila(payload, audioWav = null, timeoutMs = 90_000) {
    const turn = randomBytes(9).toString('base64url');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(turn);
        resolve({ text: '', action: 'ignore', audio: null, timeout: true });
      }, timeoutMs);
      this.pending.set(turn, { chunks: new Map(), total: 0, resolve, timer });
      if (audioWav?.length) {
        const total = Math.max(1, Math.ceil(audioWav.length / CHUNK_BYTES));
        for (let seq = 0; seq < total; seq++) {
          this.send({
            kind: 'utterance-chunk', turn, seq, total,
            data: audioWav.subarray(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES).toString('base64'),
          });
        }
        this.send({ ...payload, kind: 'utterance-end', turn });
      } else {
        this.send({ ...payload, turn });
      }
    });
  }

  userOf(member, user) {
    return {
      id: String(user.id),
      username: user.username || '',
      globalName: user.globalName || '',
      displayName: member?.displayName || '',
    };
  }

  // ---------- Discord ----------
  async start() {
    if (!TOKEN) throw new Error('Falta DISCORD_TOKEN en las variables del host');
    if (!RELAY_SECRET) throw new Error('Falta CAMILA_RELAY_SECRET en las variables del host');
    this.connectRelay();
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel, Partials.Message],
    });
    this.client.once('ready', async () => {
      this.client.user.setPresence({
        status: 'online',
        activities: [{ name: 'con Angel y Brandon', type: ActivityType.Playing }],
      });
      // Sin comandos slash de llamada: Angel no quiere comando. Se
      // limpian los que hubiera y Camila entra sola/natural.
      for (const guild of this.client.guilds.cache.values()) {
        await guild.commands.set([]).catch(() => {});
        void this.scanVoiceOnReady(guild).catch(() => {});
      }
      console.log(`Camila voz host listo como ${this.client.user.tag}.`);
      try {
        const report = generateDependencyReport();
        const opus = /@discordjs\/opus: (\S+)|opusscript: (\S+)/.exec(report);
        console.log('Camila voz host audio:', report.includes('@snazzah/davey')
          ? 'DAVE disponible' : 'sin DAVE', opus ? 'opus disponible' : 'opus dudoso');
      } catch {}
    });
    this.client.on('guildCreate', (guild) => {
      guild.commands.set([]).catch(() => {});
    });
    this.client.on('messageCreate', (m) => void this.onMessage(m).catch(() => {}));
    this.client.on('voiceStateUpdate', (oldState, newState) => {
      void this.onVoiceState(oldState, newState).catch((e) =>
        console.log('voz estado error:', e?.message || e));
    });
    this.client.on('error', (e) => console.log('Discord error:', e?.message || e));
    await this.client.login(TOKEN);
  }

  // Sin comando ni frase exacta: cualquier invitacion natural a Camila
  // (o de Angel) la mete; si todavia no esta en voz, queda invitada y
  // entra en cuanto esa persona entre a un canal.
  async onMessage(message) {
    if (message.author?.bot) return;
    const dm = !message.guild;
    const mentioned = Boolean(this.client?.user
      && message.mentions?.users?.has?.(this.client.user.id));
    const isAngel = String(message.author.id) === ANGEL_ID;
    // Chat instantaneo por gateway: Camila decide identidad/memoria y
    // si responde; aqui solo se publica su respuesta. Sin polling y
    // sin depender del token del conector seguro (401 tras el reset).
    void this.forwardChat(message, { dm, mentioned }).catch(() => {});
    if (dm) return;
    const cmd = detectVoiceCommand(message.content || '',
      { addressed: mentioned || isAngel });
    if (!cmd) return;
    const key = `${message.guild.id}:${message.author.id}`;
    if (cmd === 'leave') {
      this.suppressedAuto.set(key, Date.now() + 30 * 60_000);
      this.pendingInvites.delete(key);
      await this.leave(message.guild.id);
      return;
    }
    this.suppressedAuto.delete(key);
    if (message.member?.voice?.channel) {
      await this.join(message.member, message.channel, { reason: 'invite' });
    } else {
      this.pendingInvites.set(key, {
        expires: Date.now() + 15 * 60_000,
        textChannelId: message.channel?.id || '',
      });
    }
  }

  async forwardChat(message, { dm = false, mentioned = false } = {}) {
    const named = /\b(camila|cami|camilita|vexa)\b/i.test(norm(message.content || ''));
    if (dm || mentioned || named) {
      message.channel?.sendTyping?.().catch(() => {});
    }
    const attachments = [...(message.attachments?.values?.() || [])]
      .slice(0, 4)
      .map((a) => ({
        url: a.url, content_type: a.contentType || '', size: a.size || 0,
        name: a.name || '',
      }));
    const reply = await this.askCamila({
      kind: 'chat',
      guildId: message.guild?.id || '',
      channelId: message.channel?.id || '',
      channelName: message.channel?.name || '',
      dm, mentionedBot: mentioned,
      messageId: message.id,
      content: String(message.content || '').slice(0, 2000),
      attachments,
      user: this.userOf(message.member, message.author),
    }, null, 45_000);
    if (!reply.text && !reply.audio) return; // ignore: no era para ella
    const files = reply.audio
      ? [new AttachmentBuilder(reply.audio, { name: 'camila.ogg' })] : [];
    await message.reply({
      content: String(reply.text || '').slice(0, 1900) || undefined,
      files,
      allowedMentions: { repliedUser: false },
    }).catch(() => message.channel?.send({
      content: String(reply.text || '').slice(0, 1900) || undefined, files,
    }).catch(() => {}));
  }

  textChannelFor(guild, preferredId = '') {
    if (preferredId) {
      const preferred = guild.channels.cache.get(preferredId);
      if (preferred?.isTextBased?.()) return preferred;
    }
    return guild.channels.cache.find((c) => c?.isTextBased?.()
      && norm(c.name) === 'general')
      || guild.channels.cache.find((c) => c?.isTextBased?.()) || null;
  }

  async identityFor(member) {
    const id = String(member?.user?.id || member?.id || '');
    if (!id) return { isAngel: false, isBrandon: false };
    if (id === ANGEL_ID) return { isAngel: true, isBrandon: false };
    if (BRANDON_ID && id === BRANDON_ID) return { isAngel: false, isBrandon: true };
    const cached = this.identityCache.get(id);
    if (cached && cached.expires > Date.now()) return cached;
    // Brandon puede estar vinculado solo en la memoria de la Camila real;
    // ella confirma por relay firmado, el host no adivina por el nombre.
    const reply = await this.askCamila({
      kind: 'auto-join-check',
      guildId: member.guild?.id || '',
      user: this.userOf(member, member.user),
    }, null, 8_000);
    const ident = {
      isAngel: Boolean(reply.isAngel),
      isBrandon: Boolean(reply.isBrandon),
      canJoin: reply.action === 'join',
      expires: Date.now() + (reply.timeout ? 60_000
        : ((reply.isAngel || reply.isBrandon) ? 60 : 10) * 60_000),
    };
    this.identityCache.set(id, ident);
    return ident;
  }

  async scanVoiceOnReady(guild) {
    // Si Angel/Brandon ya estaba en voz cuando el host arranco/reinicio,
    // Camila entra sola sin esperar a que salgan y vuelvan.
    for (const state of guild.voiceStates.cache.values()) {
      if (!state.channel || state.member?.user?.bot) continue;
      await this.onVoiceState(
        { guild, channel: null, channelId: null, member: state.member, id: state.id },
        state,
      );
      if (this.sessions.has(guild.id)) break;
    }
  }

  async onVoiceState(oldState, newState) {
    const guild = newState.guild || oldState.guild;
    const userId = String(newState.id || oldState.id || '');
    if (!guild || !userId || userId === this.client?.user?.id) return;
    const key = `${guild.id}:${userId}`;
    const session = this.sessions.get(guild.id);

    if (!newState.channel) {
      // Al salir de voz se limpia el "no entres" y la invitacion pendiente:
      // la proxima vez que entre, Camila vuelve sola.
      this.suppressedAuto.delete(key);
      this.pendingInvites.delete(key);
    }
    if (session) {
      const channel = guild.channels.cache.get(session.channelId);
      const humans = channel?.members?.filter(m => !m.user.bot).size || 0;
      clearTimeout(session.aloneTimer);
      if (humans === 0) {
        session.aloneTimer = setTimeout(() => void this.leave(guild.id), 30_000);
      }
    }
    if (!newState.channel || oldState.channelId === newState.channelId) return;
    const member = newState.member
      || await guild.members.fetch(userId).catch(() => null);
    if (!member || member.user.bot) return;

    const invite = this.pendingInvites.get(key);
    const invited = Boolean(invite && invite.expires > Date.now());
    if (invite && !invited) this.pendingInvites.delete(key);
    const suppressed = (this.suppressedAuto.get(key) || 0) > Date.now();
    if (suppressed && !invited) return;

    const ident = invited
      ? { isAngel: userId === ANGEL_ID, isBrandon: Boolean(BRANDON_ID && userId === BRANDON_ID) }
      : await this.identityFor(member);
    const special = ident.isAngel || ident.isBrandon;
    // Entra con cualquiera en su servidor; Camila confirma dormida e
    // identidad por relay. Suprimida solo si le dijeron que saliera.
    if (!invited && ident.canJoin === false) return; // dormida: no entra

    const joinKey = `${guild.id}:${userId}:${newState.channelId}`;
    if (this.autoJoining.has(joinKey)) return;
    this.autoJoining.add(joinKey);
    try {
      const textChannel = this.textChannelFor(guild, invite?.textChannelId || '');
      if (session && session.channelId === newState.channelId) {
        // Ya estaba en llamada y llego alguien: lo saluda ahi mismo.
        await this.greetArrival(session, member);
      } else if (session && special && !invited
        && [...(guild.channels.cache.get(session.channelId)?.members?.values() || [])]
          .some((m) => !m.user.bot && (String(m.user.id) === ANGEL_ID
            || (BRANDON_ID && String(m.user.id) === BRANDON_ID)
            || this.identityCache.get(String(m.user.id))?.isBrandon))) {
        // Ya esta en llamada con Angel/Brandon: no lo abandona por otro canal.
        return;
      } else {
        // Entra sola (o lo sigue si cambio de canal) y saluda hablando.
        await this.join(member, textChannel,
          { reason: invited && !special ? 'invite' : 'auto' });
      }
      this.pendingInvites.delete(key);
    } finally {
      this.autoJoining.delete(joinKey);
    }
  }

  async greetArrival(session, member) {
    const userId = String(member.user.id);
    const last = session.greetedAt?.get(userId) || 0;
    if (Date.now() - last < 10 * 60_000) return;
    session.greetedAt?.set(userId, Date.now());
    session.queue.push({ greetMember: member });
    void this.drain(session);
  }

  async join(member, textChannel, { reason = 'invite' } = {}) {
    const channel = member?.voice?.channel;
    if (!channel) return false;
    const guild = channel.guild;
    const existing = this.sessions.get(guild.id);
    if (existing && existing.channelId === channel.id) {
      existing.textChannel = textChannel || existing.textChannel;
      if (reason === 'auto') await this.greetArrival(existing, member);
      return true;
    }
    if (existing) await this.leave(guild.id);
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    const player = createAudioPlayer();
    const session = {
      guild, channelId: channel.id, connection, player,
      textChannel, queue: [], busy: false, listening: new Set(), aloneTimer: null,
      greetedAt: new Map([[String(member.user.id), Date.now()]]),
      generation: 0, generations: new Map(), speakingUsers: new Set(),
    };
    connection.subscribe(player);
    this.sessions.set(guild.id, session);
    connection.on('stateChange', async (_old, next) => {
      if (next.status === VoiceConnectionStatus.Disconnected) {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch { await this.leave(guild.id); }
      }
    });
    connection.on('error', (e) => console.log('voz error:', e?.message || e));
    player.on('error', (e) => console.log('audio error:', e?.message || e));
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch {
      await this.leave(guild.id);
      return false;
    }
    this.listen(session);
    this.send({ kind: 'heartbeat', inVoice: true });
    const reply = await this.askCamila({
      kind: 'greet', reason, guildId: guild.id, channelId: channel.id,
      textChannelId: textChannel?.id || '',
      user: this.userOf(member, member.user),
    });
    if (reply.action === 'leave') { await this.leave(guild.id); return true; }
    if (reply.audio) await this.play(session, reply.audio);
    return true;
  }

  async leave(guildId) {
    const session = this.sessions.get(guildId);
    if (!session) return false;
    this.sessions.delete(guildId);
    clearTimeout(session.aloneTimer);
    try { session.player.stop(true); } catch {}
    try { session.connection.destroy(); } catch {}
    this.send({ kind: 'heartbeat', inVoice: this.sessions.size > 0 });
    return true;
  }

  listen(session) {
    const receiver = session.connection.receiver;
    receiver.speaking.on('start', (userId) => {
      if (userId === this.client?.user?.id || session.listening.has(userId)) return;
      session.listening.add(userId);
      session.speakingUsers.add(userId);
      // Solo queda vieja la respuesta pendiente de ESTA persona; con
      // varios en llamada, que hable otro no cancela a los demas.
      session.generations.set(userId, (session.generations.get(userId) || 0) + 1);
      // Interrupcion inmediata: en cuanto le hablan, se calla.
      try { session.player.stop(true); } catch {}
      const startedAt = Date.now();
      let opusPackets = 0;
      let opusBytes = 0;
      const opusStream = receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: 550 },
      });
      // libopus baja directo a 16 kHz mono: mucho mas claro para Whisper
      // que promediar PCM 48 kHz estereo a mano (eso sonaba tapado).
      const decoder = new prism.opus.Decoder({ rate: 16000, channels: 1, frameSize: 320 });
      const chunks = [];
      let bytes = 0;
      let finished = false;
      const finish = (why = 'end') => {
        if (finished) return;
        finished = true;
        session.listening.delete(userId);
        session.speakingUsers.delete(userId);
        const pcm = Buffer.concat(chunks);
        const stats = analyzePcm16Mono(pcm);
        console.log('Camila voz host escucha:', JSON.stringify({
          userId, why, opusPackets, opusBytes, pcmBytes: bytes,
          ms: Date.now() - startedAt, ...stats,
          peak: Number(stats.peak.toFixed(4)), rms: Number(stats.rms.toFixed(4)),
        }));
        if (!stats.clear) return; // silencio/ruido: no inventar turno
        // Cola por persona: su turno nuevo reemplaza solo el suyo
        // pendiente; los de los demas se quedan y se responden.
        session.queue = session.queue.filter(
          (item) => item.greetMember || item.userId !== userId);
        session.queue.push({
          userId, wav: pcm16MonoToWav(pcm), stats,
          generation: session.generations.get(userId) || 0,
        });
        if (session.queue.length > 8) {
          session.queue.splice(0, session.queue.length - 8);
        }
        void this.drain(session);
      };
      opusStream.on('data', (d) => { opusPackets++; opusBytes += d.length; });
      opusStream.pipe(decoder);
      decoder.on('data', (d) => {
        bytes += d.length;
        if (bytes <= 2_000_000) chunks.push(d); // tope ~62 s a 16 kHz mono
      });
      decoder.on('end', () => finish('end'));
      decoder.on('error', (e) => {
        console.log('Camila voz host decoder error:', e?.message || e);
        finish('decoder-error');
      });
      opusStream.on('error', (e) => {
        console.log('Camila voz host opus error:', e?.message || e);
        finish('opus-error');
      });
    });
  }

  async drain(session) {
    if (session.busy) return;
    session.busy = true;
    // Pipeline multiusuario: mientras Camila reproduce una respuesta,
    // ya se pide la siguiente al cerebro; nadie espera en fila muda.
    let playing = Promise.resolve();
    try {
      while (session.queue.length && this.sessions.get(session.guild.id) === session) {
        const item = session.queue.shift();
        if (item.greetMember) {
          const reply = await this.askCamila({
            kind: 'greet', reason: 'arrival',
            guildId: session.guild.id, channelId: session.channelId,
            textChannelId: session.textChannel?.id || '',
            user: this.userOf(item.greetMember, item.greetMember.user),
          });
          if (reply.action === 'leave') {
            await this.leave(session.guild.id);
            break;
          }
          if (reply.audio) {
            await playing;
            playing = this.play(session, reply.audio).catch(() => {});
          }
          continue;
        }
        const { userId, wav, stats, generation } = item;
        const member = session.guild.members.cache.get(userId)
          || await session.guild.members.fetch(userId).catch(() => null);
        const user = member?.user || { id: userId, username: 'wey' };
        const humans = session.guild.channels.cache.get(session.channelId)
          ?.members?.filter(m => !m.user.bot).size || 1;
        const askedAt = Date.now();
        const reply = await this.askCamila({
          guildId: session.guild.id, channelId: session.channelId,
          textChannelId: session.textChannel?.id || '', humans, stats,
          user: this.userOf(member, user),
        }, wav, 35_000);
        const stale = generation !== (session.generations.get(userId) || 0);
        console.log('Camila voz host respuesta:', JSON.stringify({
          ms: Date.now() - askedAt, action: reply.action || '',
          audioBytes: reply.audio?.length || 0, textChars: reply.text?.length || 0,
          stale,
        }));
        if (stale) continue; // esta persona ya dijo otra cosa
        if (reply.audio) {
          await playing;
          playing = this.play(session, reply.audio).catch(() => {});
        }
        if (reply.action === 'leave') {
          await playing;
          this.suppressedAuto.set(`${session.guild.id}:${userId}`,
            Date.now() + 30 * 60_000);
          await this.leave(session.guild.id);
          break;
        }
      }
      await playing;
    } catch (e) {
      console.log('llamada error:', e?.message || e);
    } finally {
      session.busy = false;
      if (session.queue.length && this.sessions.get(session.guild.id) === session) {
        void this.drain(session);
      }
    }
  }

  async play(session, wav) {
    const resource = createAudioResource(Readable.from(wav), {
      inputType: StreamType.Arbitrary,
    });
    session.player.play(resource);
    await entersState(session.player, AudioPlayerStatus.Idle, 90_000).catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  new VoiceHost().start().catch((e) => {
    console.error('Camila voz host no arranco:', e?.message || e);
    process.exit(1);
  });
}
