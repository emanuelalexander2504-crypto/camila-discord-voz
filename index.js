// Camila - host delgado de llamada Discord (Angel, 2026-12-24).
// Esto NO es otra Camila: solo es su oido y su boca en el canal de voz.
// Entra al canal (gateway + UDP, que la compu de Mole no puede), escucha,
// manda el audio firmado por relay a la Camila de verdad (memoria unica,
// Whisper, cerebro y voz Kokoro ef_dora alla) y reproduce su respuesta.
//
// Secretos SOLO por variables de entorno del host, nunca en codigo:
//   DISCORD_TOKEN          token del bot Camila, SOLO el token, sin "Bot "
//   CAMILA_RELAY_SECRET    secreto compartido que te da Mole
// Opcionales: CAMILA_SUPABASE_URL, CAMILA_SUPABASE_PUBLISHABLE_KEY
// (la clave publicable es publica, va por defecto).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Client, GatewayIntentBits, Partials, ActivityType } from 'discord.js';
import {
  joinVoiceChannel, createAudioPlayer, createAudioResource, StreamType,
  VoiceConnectionStatus, AudioPlayerStatus, EndBehaviorType, entersState,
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
const CHUNK_BYTES = 24 * 1024;
const ANGEL_ID = (process.env.DISCORD_ANGEL_ID || '1585768741348839527').replace(/\D/g, '');

const norm = (s = '') => String(s).toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').trim();

export function detectVoiceCommand(text = '') {
  const t = norm(text);
  if (/\b(sal|salte|vete|desconectate|cuelga)\b/.test(t)
    && /\b(llamada|voz|canal|discord|camila|cami)\b/.test(t)) return 'leave';
  if (/\b(entra|metete|unete|ven|conectate)\b/.test(t)
    && /\b(llamada|voz|canal|discord)\b/.test(t)) return 'join';
  if (/\b(llamame|llamada conmigo|habla conmigo en voz)\b/.test(t)) return 'join';
  return null;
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

const COMMANDS = [{
  name: 'camila',
  description: 'Habla con Camila y metela a llamada de voz',
  options: [
    { type: 1, name: 'entrar', description: 'Camila entra a tu canal de voz' },
    { type: 1, name: 'salir', description: 'Camila sale del canal de voz' },
  ],
}];

class VoiceHost {
  constructor() {
    this.client = null;
    this.sessions = new Map(); // guildId -> sesion
    this.ws = null;
    this.ref = 0;
    this.joined = false;
    this.backoffMs = 1000;
    this.seen = new Set();
    this.pending = new Map(); // turn -> {chunks,total,resolve,timer}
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
      entry.resolve({ text: p.text || '', action: p.action || '', audio });
    }
  }

  askCamila(payload, audioWav = null) {
    const turn = randomBytes(9).toString('base64url');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(turn);
        resolve({ text: '', action: 'ignore', audio: null, timeout: true });
      }, 90_000);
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
      ],
      partials: [Partials.Channel],
    });
    this.client.once('ready', async () => {
      this.client.user.setPresence({
        status: 'online',
        activities: [{ name: 'con Angel y Brandon', type: ActivityType.Playing }],
      });
      for (const guild of this.client.guilds.cache.values()) {
        await guild.commands.set(COMMANDS).catch(() => {});
      }
      console.log(`Camila voz host listo como ${this.client.user.tag}.`);
    });
    this.client.on('guildCreate', (guild) => {
      guild.commands.set(COMMANDS).catch(() => {});
    });
    this.client.on('messageCreate', (m) => void this.onMessage(m).catch(() => {}));
    this.client.on('interactionCreate', (i) => void this.onInteraction(i).catch(() => {}));
    this.client.on('voiceStateUpdate', (oldState) => {
      const session = this.sessions.get(oldState.guild.id);
      if (!session) return;
      const channel = oldState.guild.channels.cache.get(session.channelId);
      const humans = channel?.members?.filter(m => !m.user.bot).size || 0;
      clearTimeout(session.aloneTimer);
      if (humans === 0) {
        session.aloneTimer = setTimeout(() => void this.leave(oldState.guild.id), 30_000);
      }
    });
    this.client.on('error', (e) => console.log('Discord error:', e?.message || e));
    await this.client.login(TOKEN);
  }

  // Solo comandos de llamada: el chat de texto lo sigue contestando la
  // Camila de verdad por su conector, aqui no se duplica nada.
  async onMessage(message) {
    if (!message.guild || message.author?.bot) return;
    const cmd = detectVoiceCommand(message.content || '');
    if (!cmd) return;
    if (cmd === 'join') await this.join(message.member, message.channel);
    else await this.leave(message.guild.id);
  }

  async onInteraction(interaction) {
    if (!interaction.isChatInputCommand?.() || interaction.commandName !== 'camila') return;
    const sub = interaction.options.getSubcommand();
    if (sub === 'entrar') {
      await interaction.deferReply();
      const ok = await this.join(interaction.member, interaction.channel);
      await interaction.editReply(ok
        ? 'ya entré, háblame'
        : 'no pude entrar, hdpt. métete primero a un canal de voz').catch(() => {});
    } else if (sub === 'salir') {
      const ok = interaction.guild ? await this.leave(interaction.guild.id) : false;
      await interaction.reply(ok ? 'va, me salgo' : 'ni estaba en llamada, hdpt').catch(() => {});
    }
  }

  async join(member, textChannel) {
    const channel = member?.voice?.channel;
    if (!channel) return false;
    const guild = channel.guild;
    const existing = this.sessions.get(guild.id);
    if (existing && existing.channelId === channel.id) {
      existing.textChannel = textChannel || existing.textChannel;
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
      kind: 'greet', guildId: guild.id, channelId: channel.id,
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
      const opusStream = receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: 900 },
      });
      const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
      const chunks = [];
      let bytes = 0;
      const startedAt = Date.now();
      opusStream.pipe(decoder);
      decoder.on('data', (d) => {
        bytes += d.length;
        if (bytes <= 6_000_000) chunks.push(d); // tope ~31 s
      });
      const done = () => {
        session.listening.delete(userId);
        const seconds = (Date.now() - startedAt) / 1000;
        if (bytes < 48_000 * 4 * 0.35 || seconds < 0.3) return; // ruido/toque
        // Interrupcion natural: si le hablan, deja de hablar y escucha.
        try { session.player.stop(true); } catch {}
        session.queue.push({ userId, wav: pcm48StereoToWav16Mono(Buffer.concat(chunks)) });
        void this.drain(session);
      };
      decoder.on('end', done);
      decoder.on('error', () => session.listening.delete(userId));
      opusStream.on('error', () => session.listening.delete(userId));
    });
  }

  async drain(session) {
    if (session.busy) return;
    session.busy = true;
    try {
      while (session.queue.length && this.sessions.get(session.guild.id) === session) {
        const { userId, wav } = session.queue.shift();
        const member = session.guild.members.cache.get(userId)
          || await session.guild.members.fetch(userId).catch(() => null);
        const user = member?.user || { id: userId, username: 'wey' };
        const humans = session.guild.channels.cache.get(session.channelId)
          ?.members?.filter(m => !m.user.bot).size || 1;
        const reply = await this.askCamila({
          guildId: session.guild.id, channelId: session.channelId,
          textChannelId: session.textChannel?.id || '', humans,
          user: this.userOf(member, user),
        }, wav);
        if (reply.audio) await this.play(session, reply.audio);
        if (reply.action === 'leave') {
          await this.leave(session.guild.id);
          break;
        }
      }
    } catch (e) {
      console.log('llamada error:', e?.message || e);
    } finally {
      session.busy = false;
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
