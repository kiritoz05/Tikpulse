require('dotenv').config();
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const tiktokConnector = require('tiktok-live-connector');
const { TikTokLiveConnection, WebcastEvent, ControlEvent, SignConfig } = tiktokConnector;

if (process.env.EULER_API_KEY && SignConfig) {
  SignConfig.apiKey = process.env.EULER_API_KEY.trim();
}

const app = express();
const {createHash}=require('node:crypto');
const scriptHashes=['login.html','panel.html','public/overlay.html','public/barras-nivel.html'].flatMap(file=>{
  const html=fs.readFileSync(path.join(__dirname,file),'utf8').replace(/\r\n?/g,'\n');
  return Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g),m=>"'sha256-"+createHash('sha256').update(m[1]).digest('base64')+"'");
}).join(' ');
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || '').trim();
const MAX_ACTIVE_ROOMS = Math.max(1, Number(process.env.MAX_ACTIVE_ROOMS) || 5);
const USERNAME_RE = /^[a-zA-Z0-9._]{2,32}$/;
const TOKEN_RE = /^[a-zA-Z0-9_-]{4,64}$/;

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-XSS-Protection', '0');
  if (!req.path.startsWith('/overlay') && !req.path.startsWith('/widget') && !req.path.startsWith('/barras-nivel')) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  next();
});

app.disable('x-powered-by');
const HOST = ALLOWED_ORIGIN ? '0.0.0.0' : '127.0.0.1';
function allowed(req) {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (!ALLOWED_ORIGIN && !/^(localhost|127[.]0[.]0[.]1)(:[0-9]+)?$/i.test(host)) return false;
  if (!origin) return true;
  if (ALLOWED_ORIGIN) return origin === ALLOWED_ORIGIN;
  return origin === 'https://' + host || origin === 'http://' + host;
}
app.use((req,res,next) => {
  if (!allowed(req)) return res.status(403).json({error:'Origen no permitido'});
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',"object-src 'none'; base-uri 'none'; form-action 'self'; script-src 'self' "+scriptHashes);
  next();
});
app.use(cors({origin:true}));
const access=require('./access')(app,ALLOWED_ORIGIN);
const PANEL_SECRET=access.enabled;
app.use(['/api/tts', '/api/earnings', '/api/sounds/upload'], (req,res,next) => {
  res.setHeader('Cache-Control','no-store');
  next();
});
app.use('/api/sounds/upload',express.json({limit:'8mb'}));
app.use(express.json({limit:'64kb'}));
app.use((err,req,res,next) => res.status(err.status === 413 ? 413 : 400).json({error:'Solicitud no válida'}));
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  }
  next();
});
app.get(['/', '/index.html'],(req,res)=>res.sendFile(path.join(__dirname,'panel.html')));
app.use(express.static(path.join(__dirname, 'public')));

const rateBuckets = new Map();
setInterval(()=>{for(const [key,times] of rateBuckets)if(times.at(-1)<Date.now()-60000)rateBuckets.delete(key)},60000).unref();
function allowRequest(ip, maxPerMin = 40) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || [];
  const fresh = bucket.filter((ts) => now - ts < 60000);
  if (fresh.length >= maxPerMin) return false;
  fresh.push(now);
  rateBuckets.set(ip, fresh);
  return true;
}

async function cappedBarFetch(url,max){
  const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(5500)});
  if(!r.ok||Number(r.headers.get('content-length'))>max)throw Error();
  const parts=[];let size=0;
  for await(const part of r.body){size+=part.length;if(size>max)throw Error();parts.push(part)}
  return Buffer.concat(parts);
}
app.get('/api/bar-profile',async(req,res)=>{
  res.set('Cache-Control','no-store');
  const handle=String(req.query.handle||'');
  if(!/^[a-zA-Z0-9_][a-zA-Z0-9_.]{0,23}$/.test(handle))return res.sendStatus(400);
  if(!allowRequest('profile:'+req.ip,12))return res.sendStatus(429);
  try{
    const html=(await cappedBarFetch('https://www.tiktok.com/@'+handle,3500000)).toString();
    const raw=html.match(/<script[^>]*id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
    const u=JSON.parse(raw).__DEFAULT_SCOPE__['webapp.user-detail'].userInfo.user;
    if(u.uniqueId.toLowerCase()!==handle.toLowerCase())throw Error();
    res.json({nickname:String(u.nickname||handle).slice(0,100),avatar:giftArt(u.avatarMedium,u.avatarThumb)});
  }catch{res.status(404).json({unavailable:true})}
});
app.post('/api/bar-image',async(req,res)=>{
  const url=giftArt(req.body?.url);
  if(!url||!/(^|\.)(tiktokcdn(-us|-eu)?\.com|byteimg\.com|ibytedtos\.com|muscdn\.com|byteoversea\.com)$/.test(new URL(url).hostname))return res.sendStatus(400);
  if(!allowRequest('art:'+req.ip,60))return res.sendStatus(429);
  try{
    const buf=await cappedBarFetch(url,4194304);
    const type=buf.readUInt32BE(0)===0x89504e47?'png':buf.readUInt16BE(0)===0xffd8?'jpeg':buf.toString('ascii',8,12)==='WEBP'?'webp':buf.toString('ascii',0,3)==='GIF'?'gif':'';
    if(!type)throw Error();
    res.set({'Content-Type':'image/'+type,'Cache-Control':'no-store'}).send(buf);
  }catch{res.sendStatus(404)}
});
function barPerson(d){
 const u=d.user||d;
 return {handle:String(u.uniqueId||u.displayId||'').slice(0,32),nickname:String(u.nickname||u.nickName||'').slice(0,100),avatar:giftArt(u.avatarThumb,u.avatarMedium,u.profilePictureUrl,u.avatar_thumb)};
}

app.get('/api/health', (_req, res) => res.json({
  ok: true
}));
app.get('/api/config', (_req, res) => res.json({
  requiresSecret: Boolean(PANEL_SECRET),
  hasEulerKey: Boolean(process.env.EULER_API_KEY)
}));


let ttsVoicesConfig = { fishVoices: [], elevenLabsVoices: [] };
try { ttsVoicesConfig = require('./tts-voices'); } catch (_) {}


const SE_TO_EDGE_VOICE = {
  Mia: 'es-MX-DaliaNeural',
  Lupe: 'es-US-PalomaNeural',
  Miguel: 'es-MX-JorgeNeural',
  Penelope: 'es-US-PalomaNeural',
  Lucia: 'es-ES-ElviraNeural',
  Conchita: 'es-ES-ElviraNeural',
  Enrique: 'es-ES-AlvaroNeural',
  Vitoria: 'pt-BR-FranciscaNeural',
  Camila: 'pt-BR-ThalitaNeural',
  Ricardo: 'pt-BR-AntonioNeural',
  Brian: 'en-GB-RyanNeural',
  Joanna: 'en-US-JennyNeural',
  Matthew: 'en-US-GuyNeural',
  Ivy: 'en-US-AnaNeural'
};

async function synthesizeEdgeMp3(text, edgeVoice = 'es-MX-DaliaNeural') {
  const edgeMod = await import('edge-tts-universal');
  const EdgeTTS = edgeMod.EdgeTTS || edgeMod.UniversalEdgeTTS || edgeMod.default?.EdgeTTS;
  if (!EdgeTTS) throw new Error('EdgeTTS no disponible');
  const tts = new EdgeTTS(String(text || '').slice(0, 240), edgeVoice);
  const result = await Promise.race([
    tts.synthesize(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('Edge timeout')), 6000))
  ]);
  const arrBuf = await result.audio.arrayBuffer();
  const buf = Buffer.from(arrBuf);
  if (!buf.length) throw new Error('Edge audio vacío');
  return buf;
}

async function synthesizeGoogleMp3(text, lang = 'es-PE') {
  const cleanLang = String(lang || 'es-PE').replace(/[^a-zA-Z-]/g, '') || 'es-PE';
  const safeText = String(text || '').trim().slice(0, 190);
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(cleanLang)}&q=${encodeURIComponent(safeText)}`;
  const up = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Referer: 'https://translate.google.com/'
    },
    signal: AbortSignal.timeout(5000)
  });
  if (!up.ok) throw new Error('Google TTS ' + up.status);
  return Buffer.from(await up.arrayBuffer());
}

app.post('/api/tts/speak', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 60)) return res.status(429).send('Rate limit');
  const text = String(req.body?.text || '').trim().slice(0, 240);
  const engine = String(req.body?.engine || 'google').trim().toLowerCase();
  const voice = String(req.body?.voice || '').replace(/[^a-zA-Z0-9_ -]/g,'').slice(0,100);
  const model = String(req.body?.model || '').trim();
  if (!text) return res.status(400).send('Texto vacío');

  let audioBuf = null;
  let usedEngine = engine;
  let errNote = '';

  try {
    if (engine === 'fish') {
      if (!process.env.FISH_API_KEY) {
        errNote = 'Falta FISH_API_KEY en el servidor';
      } else {
        const allowedModels = new Set(['s3-pro','s3-pro-free','s2.1-pro-free', 's2.1-pro', 's2-pro', 's1', 'speech-1.6', 'speech-1.5']);
        const fishModel = allowedModels.has(model) ? model : 's3-pro-free';
        const refId = voice.replace(/[^a-zA-Z0-9_-]/g, '');
        const payload = { text, format:'mp3' };
        if (refId) payload.reference_id = refId;
        const up = await fetch('https://api.fish.audio/v1/tts', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.FISH_API_KEY.trim()}`,
            'Content-Type': 'application/json',
            model: fishModel
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(9000)
        });
        if (up.ok && !/json|text\//i.test(up.headers.get('content-type')||'')) {
          audioBuf = Buffer.from(await up.arrayBuffer());
          usedEngine = `fish(${fishModel})`;
        } else {
          const errBody = await up.text().catch(() => '');
          let detail = '';
          try {
            const j = JSON.parse(errBody);
            detail = j?.message || j?.detail?.message || j?.detail || '';
          } catch (_) {}
          errNote = `Fish ${up.status}${detail ? ': ' + String(detail).slice(0, 80) : ''}`;
          console.warn(`[TikShank TTS] ${errNote}`, errBody.slice(0, 200));
        }
      }
    } else if (engine === 'elevenlabs') {
      if (!process.env.ELEVENLABS_API_KEY) {
        errNote = 'Falta ELEVENLABS_API_KEY en el servidor';
      } else {
        const vid = (voice || 'EXAVITQu4vr4xnSDxMaL').replace(/[^a-zA-Z0-9]/g, '');
        const allowedElModels = new Set(['eleven_multilingual_v2', 'eleven_flash_v2_5', 'eleven_turbo_v2_5', 'eleven_v3']);
        const envElModel = String(process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2').trim();
        const elModel = allowedElModels.has(model) ? model : (allowedElModels.has(envElModel) ? envElModel : 'eleven_multilingual_v2');
        const voiceSettings = {
          stability: elModel==='eleven_v3'?0.5:0.45,
          similarity_boost: 0.78,
          use_speaker_boost: true
        };
        if (elModel === 'eleven_multilingual_v2') voiceSettings.style = 0.15;
        const up = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${vid}?output_format=mp3_44100_128`, {
          method: 'POST',
          headers: {
            'xi-api-key': process.env.ELEVENLABS_API_KEY.trim(),
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg'
          },
          body: JSON.stringify({
            text,
            model_id: elModel,
            voice_settings: elModel==='eleven_v3'?{stability:0.5}:voiceSettings
          }),
          signal: AbortSignal.timeout(12000)
        });
        if (up.ok && !/json|text\//i.test(up.headers.get('content-type')||'')) {
          audioBuf = Buffer.from(await up.arrayBuffer());
          usedEngine = `elevenlabs(${elModel})`;
        } else {
          const errBody = await up.text().catch(() => '');
          let detail = '';
          try {
            const j = JSON.parse(errBody);
            detail = j?.detail?.message || j?.detail?.status || j?.message || '';
          } catch (_) {}
          errNote = `ElevenLabs ${up.status}${detail ? ': ' + String(detail).slice(0, 80) : ''}`;
          console.warn(`[TikShank TTS] ${errNote}`, errBody.slice(0, 200));
        }
      }
    } else if (engine === 'streamelements') {
      const seVoice = (voice || 'Mia').replace(/[^a-zA-Z]/g, '') || 'Mia';
      // Try Edge Neural first when Streamlabs/SE fail, or try Streamlabs -> SE -> Edge Neural
      try {
        const sl = await fetch('https://streamlabs.com/polly/speak', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0', Referer: 'https://streamlabs.com/' },
          body: JSON.stringify({ voice: seVoice, text }),
          signal: AbortSignal.timeout(3500)
        });
        if (sl.ok) {
          const j = await sl.json().catch(() => null);
          if (j?.speak_url) {
            const a = await fetch(j.speak_url, { signal: AbortSignal.timeout(3500) });
            if (a.ok) {
              audioBuf = Buffer.from(await a.arrayBuffer());
              usedEngine = `polly(${seVoice})`;
            }
          }
        }
      } catch (_) {}
      if (!audioBuf || audioBuf.length < 100) {
        try {
          const se = await fetch(`https://api.streamelements.com/kappa/v2/speech?voice=${encodeURIComponent(seVoice)}&text=${encodeURIComponent(text)}`, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(3500)
          });
          if (se.ok) {
            audioBuf = Buffer.from(await se.arrayBuffer());
            usedEngine = `streamelements(${seVoice})`;
          }
        } catch (_) {}
      }
      if (!audioBuf || audioBuf.length < 100) {
        try {
          const edgeV = SE_TO_EDGE_VOICE[seVoice] || 'es-MX-DaliaNeural';
          audioBuf = await synthesizeEdgeMp3(text, edgeV);
          usedEngine = `edge-neural(${edgeV})`;
        } catch (e) {
          errNote = `Polly/Edge: ${e?.message || 'no disponible'}`;
        }
      }
    }
  } catch (e) {
    errNote = e?.message || 'Timeout';
  }

  if(['fish','elevenlabs'].includes(engine) && (!audioBuf||audioBuf.length<100)){
    return res.status(502).json({error:errNote.startsWith('Falta')?errNote:engine+' no disponible. Revisa clave, saldo, modelo e ID de voz. '+(errNote.match(/\b[45]\d\d\b/)?.[0]||'')});
  }
  // Fallback to Google TTS MP3 if primary failed
  if (!audioBuf || audioBuf.length < 100) {
    try {
      const lang = engine === 'google' ? (voice || 'es-PE') : 'es-PE';
      audioBuf = await synthesizeGoogleMp3(text, lang);
      usedEngine = engine === 'google' ? `google(${lang})` : `google-fallback`;
    } catch (_) {
      return res.status(502).send('TTS no disponible');
    }
  }

  const safeErrHeader = String(errNote || '').replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7E]/g, '').slice(0, 140);
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Length', String(audioBuf.length));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Expose-Headers', 'X-TTS-Used, X-TTS-Error');
  res.setHeader('X-TTS-Used', usedEngine);
  if (safeErrHeader) res.setHeader('X-TTS-Error', safeErrHeader);
  res.send(audioBuf);
});

let elVoicesCache = { ts: 0, voices: [] };

async function fetchElevenLabsClonedVoices(forceRefresh = false) {
  const apiKey = String(process.env.ELEVENLABS_API_KEY || '').trim();
  if (!apiKey) return [];
  if (!forceRefresh && (Date.now() - elVoicesCache.ts) < 60000 && elVoicesCache.voices.length) {
    return elVoicesCache.voices;
  }
  try {
    const up = await fetch('https://api.elevenlabs.io/v2/voices?page_size=100', {
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(6000)
    });
    if (!up.ok) {
      console.warn(`[TikShank TTS] No se pudieron listar voces de ElevenLabs (${up.status})`);
      return elVoicesCache.voices;
    }
    const data = await up.json().catch(() => null);
    const list = Array.isArray(data?.voices) ? data.voices : [];
    const custom = list
      .filter((v) => v && v.voice_id && String(v.category || '').toLowerCase() !== 'premade')
      .map((v) => {
        const cat = String(v.category || '').toLowerCase();
        const tag = cat === 'professional' ? 'PVC' : (cat === 'cloned' ? 'Clonada' : 'Personal');
        return {
          name: `🎙️ ${v.name} (${tag})`,
          id: v.voice_id,
          isCloned: true
        };
      });
    elVoicesCache = { ts: Date.now(), voices: custom };
    return custom;
  } catch (e) {
    console.warn('[TikShank TTS] Error consultando voces de ElevenLabs:', e?.message || e);
    return elVoicesCache.voices;
  }
}

let fishVoicesCache = { ts: 0, cloned: [], community: [] };

async function fetchFishAudioVoices(forceRefresh = false) {
  const apiKey = String(process.env.FISH_API_KEY || '').trim();
  if (!apiKey) return { cloned: [], community: [] };
  if (!forceRefresh && (Date.now() - fishVoicesCache.ts) < 60000 && (fishVoicesCache.cloned.length || fishVoicesCache.community.length)) {
    return { cloned: fishVoicesCache.cloned, community: fishVoicesCache.community };
  }
  const headers = { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };
  const parseItems = (data) => {
    if (Array.isArray(data?.items)) return data.items;
    if (Array.isArray(data?.data)) return data.data;
    if (Array.isArray(data)) return data;
    return [];
  };
  let cloned = fishVoicesCache.cloned;
  let community = fishVoicesCache.community;

  const [selfRes, esRes] = await Promise.allSettled([
    fetch('https://api.fish.audio/model?self=true&page_size=50&page_number=1', {
      headers,
      signal: AbortSignal.timeout(6500)
    }),
    fetch('https://api.fish.audio/model?page_size=15&page_number=1&language=es&sort_by=task_count', {
      headers,
      signal: AbortSignal.timeout(6500)
    })
  ]);

  if (selfRes.status === 'fulfilled') {
    if (selfRes.value.ok) {
      const data = await selfRes.value.json().catch(() => null);
      cloned = parseItems(data)
        .filter((m) => m && (m._id || m.id) && (!m.type || String(m.type).toLowerCase() === 'tts'))
        .map((m) => {
          const vis = String(m.visibility || '').toLowerCase();
          const tag = vis === 'private' ? 'Clonada · Privada' : 'Clonada';
          const title = String(m.title || m.name || 'Mi Voz Fish').trim();
          return {
            name: `🎙️ ${title} (${tag})`,
            id: String(m._id || m.id).trim(),
            isCloned: true
          };
        });
    } else {
      console.warn(`[TikShank TTS] No se pudieron listar voces clonadas de Fish Audio (${selfRes.value.status})`);
    }
  } else {
    console.warn('[TikShank TTS] Error consultando voces clonadas de Fish Audio:', selfRes.reason?.message || selfRes.reason);
  }

  if (esRes.status === 'fulfilled' && esRes.value.ok) {
    const data = await esRes.value.json().catch(() => null);
    community = parseItems(data)
      .filter((m) => m && (m._id || m.id) && (!m.type || String(m.type).toLowerCase() === 'tts'))
      .map((m) => {
        const title = String(m.title || m.name || 'Voz Español').trim();
        return {
          name: `🌎 ${title} (ES)`,
          id: String(m._id || m.id).trim(),
          isCloned: false
        };
      });
  }

  fishVoicesCache = { ts: Date.now(), cloned, community };
  return { cloned, community };
}

app.get('/api/tts/voices', async (req, res) => {
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const staticEl = Array.isArray(ttsVoicesConfig.elevenLabsVoices) ? ttsVoicesConfig.elevenLabsVoices : [];
  const staticFish = Array.isArray(ttsVoicesConfig.fishVoices) ? ttsVoicesConfig.fishVoices : [];

  const [autoEl, autoFish] = await Promise.all([
    fetchElevenLabsClonedVoices(forceRefresh),
    fetchFishAudioVoices(forceRefresh)
  ]);

  const seenEl = new Set(autoEl.map((v) => v.id));
  const mergedEl = [...autoEl, ...staticEl.filter((v) => !seenEl.has(v.id))];

  const staticFishNamed = staticFish.filter((v) => v && v.id);
  const staticFishDefault = staticFish.filter((v) => v && !v.id);
  const seenFish = new Set();
  const mergedFish = [];
  for (const v of [...autoFish.cloned, ...staticFishNamed, ...autoFish.community, ...staticFishDefault]) {
    const key = String(v.id || '');
    if (seenFish.has(key)) continue;
    seenFish.add(key);
    mergedFish.push(v);
  }
  if (!mergedFish.length) {
    mergedFish.push({ name: '🐟 Voz predeterminada de Fish Audio', id: '' });
  }

  res.json({
    hasFishKey: Boolean(process.env.FISH_API_KEY),
    hasElevenLabsKey: Boolean(process.env.ELEVENLABS_API_KEY),
    elevenLabsModelDefault: String(process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2').trim(),
    clonedCount: autoEl.length,
    fishClonedCount: autoFish.cloned.length,
    fishVoices: mergedFish,
    elevenLabsVoices: mergedEl
  });
});

app.post('/api/tts/elevenlabs', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 25)) return res.status(429).json({ error: 'Demasiadas peticiones' });
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'ELEVENLABS_API_KEY no configurada en el servidor' });

  const text = String(req.body?.text || '').trim().slice(0, 220);
  const voiceId = String(req.body?.voiceId || 'EXAVITQu4vr4xnSDxMaL').replace(/[^a-zA-Z0-9]/g, '');
  const allowedElModels = new Set(['eleven_flash_v2_5', 'eleven_turbo_v2_5', 'eleven_multilingual_v2', 'eleven_v3']);
  const reqElModel = String(req.body?.model || process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2').trim();
  const elModel = allowedElModels.has(reqElModel) ? reqElModel : 'eleven_multilingual_v2';
  if (!text || !voiceId) return res.status(400).json({ error: 'Texto o voiceId inválido' });

  try {
    const upstream = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey.trim(), 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({
        text,
        model_id: elModel,
        voice_settings: { stability: 0.45, similarity_boost: 0.78, use_speaker_boost: true }
      })
    });
    if (!upstream.ok) {
      const errTxt = await upstream.text().catch(() => '');
      return res.status(upstream.status).json({ error: `ElevenLabs (${upstream.status}): ${errTxt.slice(0, 120)}` });
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch (_) {
    res.status(502).json({ error: 'No se pudo conectar con ElevenLabs' });
  }
});


app.post('/api/tts/fish', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 30)) return res.status(429).json({ error: 'Demasiadas peticiones' });
  const apiKey = String(req.body?.apiKey || process.env.FISH_API_KEY || '').trim();
  if (!apiKey) return res.status(503).json({ error: 'Falta tu Fish Audio API Key (pégala en TTS o configúrala en FISH_API_KEY en Railway)' });

  const text = String(req.body?.text || '').trim().slice(0, 260);
  const referenceId = String(req.body?.referenceId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  const allowedModels = new Set(['s3-pro','s3-pro-free','s2.1-pro-free', 's2.1-pro', 's2-pro', 's1', 'speech-1.6', 'speech-1.5']);
  const reqModel = String(req.body?.model || 's2.1-pro-free').trim();
  const model = allowedModels.has(reqModel) ? reqModel : 's2.1-pro-free';
  if (!text) return res.status(400).json({ error: 'Texto vacío' });

  const payload = { text, format:'mp3' };
  if (referenceId) payload.reference_id = referenceId;

  try {
    const upstream = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        model
      },
      body: JSON.stringify(payload)
    });
    if (!upstream.ok) {
      const errTxt = await upstream.text().catch(() => '');
      return res.status(upstream.status).json({ error: `Fish Audio error (${upstream.status}): ${errTxt.slice(0, 120)}` });
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch (_) {
    res.status(502).json({ error: 'No se pudo conectar con Fish Audio' });
  }
});




app.post('/api/tts/tiktok', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 40)) return res.status(429).json({ error: 'Demasiadas peticiones' });
  const text = String(req.body?.text || '').trim().slice(0, 220);
  const voice = String(req.body?.voice || 'es_mx_002').replace(/[^a-zA-Z0-9_]/g, '') || 'es_mx_002';
  if (!text) return res.status(400).json({ error: 'Texto vacío' });

  const endpoints = [
    'https://tiktok-tts.weilnet.workers.dev/api/generation',
    'https://gesserit.co/api/tiktok-tts'
  ];
  for (const ep of endpoints) {
    try {
      const upstream = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        body: JSON.stringify({ text, voice }),
        signal: AbortSignal.timeout(4500)
      });
      if (!upstream.ok) continue;
      const data = await upstream.json().catch(() => null);
      const b64 = data?.data || data?.base64 || '';
      if (b64) {
        const buf = Buffer.from(b64, 'base64');
        if (buf.length > 200) {
          res.setHeader('Content-Type', 'audio/mpeg');
          return res.send(buf);
        }
      }
    } catch (_) {}
  }
  res.status(502).json({ error: 'TikTok TTS temporalmente no disponible' });
});

app.post('/api/tts/streamlabs', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 40)) return res.status(429).json({ error: 'Demasiadas peticiones' });
  const text = String(req.body?.text || '').trim().slice(0, 220);
  const voice = String(req.body?.voice || 'Mia').replace(/[^a-zA-Z]/g, '') || 'Mia';
  if (!text) return res.status(400).json({ error: 'Texto vacío' });
  try {
    const upstream = await fetch('https://streamlabs.com/polly/speak', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
        Referer: 'https://streamlabs.com/'
      },
      body: JSON.stringify({ voice, text }),
      signal: AbortSignal.timeout(4500)
    });
    if (!upstream.ok) return res.status(upstream.status).json({ error: 'Streamlabs Polly no disponible' });
    const data = await upstream.json().catch(() => null);
    if (!data?.speak_url) return res.status(502).json({ error: 'Sin audio de Streamlabs' });
    const audioRes = await fetch(data.speak_url, { signal: AbortSignal.timeout(4500) });
    if (!audioRes.ok) return res.status(502).json({ error: 'No se pudo descargar audio Polly' });
    const buf = Buffer.from(await audioRes.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch (_) {
    res.status(502).json({ error: 'Streamlabs Polly no disponible' });
  }
});

app.post('/api/tts/streamelements', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 40)) return res.status(429).json({ error: 'Demasiadas peticiones' });
  const text = String(req.body?.text || '').trim().slice(0, 240);
  const voice = String(req.body?.voice || 'Mia').replace(/[^a-zA-Z]/g, '') || 'Mia';
  if (!text) return res.status(400).json({ error: 'Texto vacío' });
  try {
    const url = `https://api.streamelements.com/kappa/v2/speech?voice=${encodeURIComponent(voice)}&text=${encodeURIComponent(text)}`;
    const upstream = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(4500)
    });
    if (!upstream.ok) return res.status(upstream.status).json({ error: 'StreamElements TTS no disponible' });
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch (_) {
    res.status(502).json({ error: 'Error conectando con StreamElements TTS' });
  }
});

app.post('/api/tts/google', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 40)) return res.status(429).json({ error: 'Demasiadas peticiones' });
  const text = String(req.body?.text || '').trim().slice(0, 200);
  const lang = String(req.body?.lang || 'es-US').replace(/[^a-zA-Z-]/g, '') || 'es-US';
  if (!text) return res.status(400).json({ error: 'Texto vacío' });
  try {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(lang)}&q=${encodeURIComponent(text)}`;
    const upstream = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Referer: 'https://translate.google.com/'
      },
      signal: AbortSignal.timeout(4500)
    });
    if (!upstream.ok) return res.status(upstream.status).json({ error: 'Google TTS no disponible' });
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch (_) {
    res.status(502).json({ error: 'Error conectando con Google TTS' });
  }
});

app.post('/api/tts/edge', async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 40)) return res.status(429).json({ error: 'Demasiadas peticiones' });
  const text = String(req.body?.text || '').trim().slice(0, 240);
  const voice = String(req.body?.voice || 'es-PE-CamilaNeural').replace(/[^a-zA-Z0-9-]/g, '') || 'es-PE-CamilaNeural';
  const rateNum = Math.min(2, Math.max(0.5, Number(req.body?.rate || 1)));
  const ratePct = Math.round((rateNum - 1) * 100);
  const rateStr = `${ratePct >= 0 ? '+' : ''}${ratePct}%`;
  if (!text) return res.status(400).json({ error: 'Texto vacío' });

  try {
    const edgeMod = await import('edge-tts-universal');
    const EdgeTTS = edgeMod.EdgeTTS || edgeMod.UniversalEdgeTTS || edgeMod.default?.EdgeTTS;
    const tts = new EdgeTTS(text, voice, { rate: rateStr });
    const result = await Promise.race([tts.synthesize(), new Promise((_, rej) => setTimeout(() => rej(new Error('Edge timeout')), 4500))]);
    const arrBuf = await result.audio.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    if (!buf.length) throw new Error('Audio vacío');
    res.setHeader('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch (err) {
    // Automatic fallback to Google TTS so free neural TTS never goes silent
    try {
      const lang = voice.split('-').slice(0, 2).join('-') || 'es-US';
      const url = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(lang)}&q=${encodeURIComponent(text)}`;
      const upstream = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://translate.google.com/' }
      });
      if (!upstream.ok) throw new Error('Fallback failed');
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Type', 'audio/mpeg');
      res.send(buf);
    } catch (_) {
      res.status(502).json({ error: 'Edge TTS temporalmente no disponible' });
    }
  }
});


const SOUNDS_DIR = path.join(__dirname, 'public', 'sounds');
try { fs.mkdirSync(SOUNDS_DIR, { recursive: true }); } catch (_) {}

function listSoundLibrary() {
  try {
    const files = fs.readdirSync(SOUNDS_DIR);
    return files
      .filter((fn) => /\.(mp3|wav|ogg|m4a)$/i.test(fn))
      .sort((a, b) => a.localeCompare(b))
      .map((fn) => ({
        name: fn.replace(/\.[^.]+$/, ''),
        filename: fn,
        url: '/sounds/' + encodeURIComponent(fn)
      }));
  } catch (_) {
    return [];
  }
}

app.get('/api/sounds', (_req, res) => {
  res.json({ sounds: listSoundLibrary() });
});

app.post('/api/sounds/upload', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (!allowRequest(ip, 15)) return res.status(429).json({ error: 'Demasiadas peticiones' });
  const rawName = String(req.body?.filename || '').trim();
  const b64 = String(req.body?.dataBase64 || '').trim();
  const extMatch = rawName.match(/\.(mp3|wav|ogg|m4a)$/i);
  if (!extMatch || !b64) return res.status(400).json({ error: 'Solo se permiten archivos .mp3, .wav, .ogg o .m4a' });
  const ext = extMatch[0].toLowerCase();
  const stem = rawName.slice(0, -ext.length).replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 48) || ('sonido_' + Date.now());
  const safeName = stem + ext;
  try {
    const cleanB64 = b64.includes(',') ? b64.split(',').pop() : b64;
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length > 5.2 * 1024 * 1024) return res.status(413).json({ error: 'El archivo supera los 5 MB' });
    const signature = buf.toString('latin1',0,12);
    const valid = {'.mp3':signature.startsWith('ID3') || (buf[0]===255 && (buf[1]&224)===224),
      '.ogg':signature.startsWith('OggS'), '.wav':signature.startsWith('RIFF') && signature.endsWith('WAVE'),
      '.m4a':signature.slice(4,8)==='ftyp'};
    if (buf.length < 12 || !valid[ext] || buf.toString('base64') !== cleanB64)
      return res.status(400).json({error:'El contenido no coincide con el formato de audio'});
    fs.mkdirSync(SOUNDS_DIR, { recursive: true });
    fs.writeFileSync(path.join(SOUNDS_DIR, safeName), buf, {flag:'wx'});
    res.json({ ok: true, file: { name: stem, filename: safeName, url: '/sounds/' + encodeURIComponent(safeName) }, sounds: listSoundLibrary() });
  } catch (err) {
    if (err.code === 'EEXIST') return res.status(409).json({error:'Ya existe este sonido. Cambia el nombre.'});
    res.status(500).json({ error: 'No se pudo guardar el audio' });
  }
});

app.get('/overlay', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/overlay-likes.html', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/widget/:type', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/barras-nivel', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'barras-nivel.html')));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: ALLOWED_ORIGIN || true },
  allowRequest: (req, done) => done(null, allowed(req)), maxHttpBufferSize: 262144
});

const activeConnections = new Map();
const roomSyncTimers = new Map();
const roomStates = new Map();
// Temporarily retain received gift links only. Never accept URLs from a browser.
const giftLimit=32*1024*1024;
const clipTTL=30*60*1000;
let clipJobs=0;
function liveCatalog(rs,raw){
  const data=raw?.data?.gifts??raw?.gifts??raw?.data??raw;
  const map=new Map();
  for(const g of Array.isArray(data)?data:[]){
    if(!g?.name)continue;
    const id=String(g.id??g.giftId??g.gift_id??''),name=String(g.name);
    const key=id||name,coins=Number(g.diamond_count??g.diamondCount??0);
    const img=giftArt(g.image,g.icon,g.giftImage,g.gift_image,g.imageUrl,g.image_url)||map.get(key)?.img||'';
    if(id&&coins)rs.giftPriceById.set(id,coins);
    if(coins)rs.giftPriceByName.set(name.toLowerCase(),coins);
    map.set(key,{id,name,coins,img});
  }
  return [...map.values()];
}
async function loadCatalog(token,rs,conn){
  if(rs.loadingCatalog)return rs.loadingCatalog;
  rs.loadingCatalog=(async()=>{
    let gifts=[];
    try{gifts=liveCatalog(rs,await conn.fetchAvailableGifts())}catch{}
    if(activeConnections.get(token)!==conn||!rs.connected)return [];
    if(!gifts.length)gifts=liveCatalog(rs,conn.availableGifts);
    if(!gifts.length)return rs.giftsCatalog;
    const incoming=new Map(gifts.map(g=>[g.id||g.name,g]));
    for(const seen of rs.giftsCatalog){
      const match=incoming.get(seen.id||seen.name);
      if(match&&!match.img)match.img=seen.img;
      if(!match&&seen.fromEvent)gifts.push(seen);
    }
    rs.giftsCatalog=gifts;
    io.to(token).emit('tiktok:gifts_catalog',gifts);
    return gifts;
  })();
  try{return await rs.loadingCatalog}finally{delete rs.loadingCatalog}
}
app.post('/api/bar-catalog',async(req,res)=>{
  res.set('Cache-Control','no-store');
  const token=String(req.body?.token||''),rs=roomStates.get(token),conn=activeConnections.get(token);
  if(!conn||!rs?.connected)return res.status(409).json([]);
  if(!allowRequest('catalog:'+req.ip,30))return res.status(429).json([]);
  try{
    if(req.body.refresh===true&&Date.now()-(rs.lastBarRefresh||0)>10000){
      rs.lastBarRefresh=Date.now();return res.json(await loadCatalog(token,rs,conn))
    }
    res.json(rs.giftsCatalog);
  }catch{res.status(503).json([])}
});
function giftArt(...sources){
  for(const src of sources){
    const urls=Array.isArray(src)?src:typeof src==='string'?[src]:src?.urlList||src?.url_list||[];
    if(!Array.isArray(urls))continue;
    for(const link of urls.slice(0,5)){
      if(typeof link!=='string'||link.length>4096)continue;
      try{
        const url=new URL(link);
        if(url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&/(^|[.])(tiktokcdn[.]com|tiktokcdn-us[.]com|tiktokcdn-eu[.]com|tiktok[.]com|byteimg[.]com|ibytedtos[.]com|muscdn[.]com|byteoversea[.]com)$/i.test(url.hostname))return url.href;
      }catch{}
    }
  }
  return '';
}
function clipLinks(event){
  const sources=new Map();
  const list=v=>Array.isArray(v)?v.slice(0,12):[];
  function add(resource,label){
    const urls=[];
    for(const raw of list(resource?.urlList??resource?.url_list)){
      if(typeof raw!=='string'||raw.length>4096)continue;
      try{
        const u=new URL(raw);
        if(u.protocol!=='https:'||u.port||u.username||u.password||!/(^|\.)(tiktokcdn\.com|tiktokcdn-us\.com|tiktokcdn-eu\.com|tiktokv\.com|byteoversea\.com|ibytedtos\.com|byteimg\.com|muscdn\.com)$/i.test(u.hostname))continue;
        if(/\.(?:png|jpe?g|gif|webp|zip|json|mp3|aac|m3u8)$/i.test(u.pathname))continue;
        urls.push(u.href);
      }catch{}
    }
    if(urls.length && sources.size<8 && !sources.has(urls[0]))sources.set(urls[0],{label:String(label).slice(0,48),urls:urls.slice(0,3)});
  }
  const assets=[event.asset,...list(event.giftEffect?.assets),...list(event.assetBundle?.assets),event.gift?.asset,event.extendedGiftInfo?.asset].filter(Boolean);
  for(const asset of assets){
    for(const v of list(asset.videoResourceList??asset.video_resource_list))add(v.videoUrl??v.video_url,v.videoTypeName||'Video');
  }
  for(const asset of assets){
    add(asset.resourceUrl??asset.resource_url,'Recurso principal');
    add(asset.resourceBytevc1Url,'Variante ByteVC1');
  }
  return [...sources.values()];
}
function noteClip(rs,event,name,id,coins){
  const sources=clipLinks(event);
  const clips=rs.clips ||= new Map();
  const key=[id||name,event.giftVariantId||0,event.asset?.id||event.gift?.primaryEffectId||0].join(':');
  const old=clips.get(key);
  if(old?.sources.length && !sources.length && Date.now()-old.time<clipTTL)return;
  clips.delete(key);
  clips.set(key,{id:old?.id||require('node:crypto').randomUUID(),name:String(name).slice(0,100),giftId:String(id),coins,time:Date.now(),sources});
  if(clips.size>60)clips.delete(clips.keys().next().value);
}
function pruneClips(rs){
  if(rs?.clips)for(const [key,c] of rs.clips)if(Date.now()-c.time>clipTTL)rs.clips.delete(key);
}
setInterval(()=>{for(const rs of roomStates.values())pruneClips(rs)},60000).unref();
app.post('/api/gift-media',async(req,res)=>{
  res.set('Cache-Control','private, no-store');
  const {token,id,index}=req.body||{};
  if(typeof token!=='string'||!TOKEN_RE.test(token))return res.sendStatus(400);
  const rs=roomStates.get(token);
  pruneClips(rs);
  const records=[...(rs?.clips?.values()||[])].reverse();
  if(!id)return res.json(records.map(({sources,...row})=>({...row,variants:sources.map(x=>x.label)})));
  const source=records.find(c=>c.id===id)?.sources?.[index];
  if(!Number.isInteger(index)||!source?.urls)return res.status(410).json({error:'El enlace venció. Espera otro envío.'});
  if(clipJobs>=2||!allowRequest('clips:'+req.ip,12))return res.status(429).json({error:'Espera unos segundos y vuelve a intentar.'});
  clipJobs++;
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),30000);
  res.once('close',()=>controller.abort());
  let error='No se obtuvo un video directo. Prueba otra variante o espera un nuevo envío.';
  try{
    for(const url of source.urls){
      if(controller.signal.aborted)break;
      try{
        const up=await fetch(url,{redirect:'error',signal:controller.signal});
        if(!up.ok||!up.body){await up.body?.cancel();continue}
        if(Number(up.headers.get('content-length'))>giftLimit){await up.body.cancel();error='El recurso supera 32 MB.';break}
        const chunks=[];let size=0;
        for await(const chunk of up.body){
          size+=chunk.length;
          if(size>giftLimit){error='El recurso supera 32 MB.';break}
          chunks.push(chunk);
        }
        if(size>giftLimit)break;
        if(size<32)continue;
        const data=Buffer.concat(chunks);
        const mp4=data.toString('ascii',4,8)==='ftyp' && data.includes('moov') && data.includes('mdat');
        const webm=data.readUInt32BE(0)===0x1a45dfa3 && data.subarray(0,512).includes('webm');
        if(!mp4&&!webm){error='El recurso no es un MP4 o WebM independiente.';continue}
        res.set('Content-Disposition','attachment; filename="TikShank.'+(mp4?'mp4':'webm')+'"');
        return res.type(mp4?'video/mp4':'video/webm').send(data);
      }catch{}
    }
    if(!res.destroyed)res.status(422).json({error:controller.signal.aborted?'Tiempo de espera agotado.':error});
  }finally{clearTimeout(timer);clipJobs--}
});

const liveSessionArchive = new Map();
const dailyCoinsByUser = new Map(); // lowerUsername -> { dateKey, coins } // lowerUsername -> { roomId, stats, topLikes, topCoins, knownUsers, activeViewers, topViewers, updatedAt }

function createInitialRoomState(username) {
  return {
    username: '@' + username,
    ownerDisplayName: '@' + username,
    connected: false,
    roomId: '',
    ownerUserId: '',
    knownUsers: new Map(),
    discoveredCoHosts: new Map(), // uid -> { uid, uniqueId, name }
    autoCoHostConns: new Map(),   // cleanUniqueId -> { tiktok, uid }
    giftPriceById: new Map(),
    giftPriceByName: new Map(),
    giftStreaks: new Map(), // streakKey -> { count, ts }
    recentSocial: new Map(), // dedupe SHARE/FOLLOW vs SOCIAL
    lastRoomRefreshTs: 0,
    stats: { likes: 0, viewers: 0, follows: 0, coins: 0, shares: 0, subs: 0 },
    rankInfo: { ownerRank: 0, rankLabel: '', updates: [] },
    topLikes: new Map(),
    topCoins: new Map(),
    topViewers: [], // ranked viewers from ROOM_USER (ranksList / topViewers)
    activeViewers: new Map(),
    giftsCatalog: [],
    battle: {
      active: false,
      status: 0,
      battleId: '',
      mode: '',
      hostMap: {},
      players: [],
      individualHosts: new Map(), // userId -> { id, name, score, rank, baseFanTicket }
      fanTicketBaselines: new Map(), // userId -> starting fanTicket when battle started
      matchGifters: new Map(),
      throws: []
    }
  };
}

function safeId(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'bigint') return val.toString();
  if (typeof val === 'object') {
    if (typeof val.low === 'number' && typeof val.high === 'number') {
      try {
        const low = BigInt(val.low >>> 0);
        const high = BigInt(val.high >>> 0);
        return ((high << 32n) | low).toString();
      } catch (_) {}
    }
    if (typeof val.toString === 'function') {
      const s = String(val.toString()).trim();
      if (s && s !== '[object Object]') return s;
    }
    return '';
  }
  const s = String(val).trim();
  return (s && s !== '[object Object]' && s !== 'undefined' && s !== 'null') ? s : '';
}

function deepHarvestUsers(rs, obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length && i < 60; i++) {
      deepHarvestUsers(rs, obj[i], depth + 1);
    }
    return;
  }
  const uid = safeId(obj.userId || obj.UserId || obj.user_id || obj.id_str || obj.id || obj.Id || obj.uid || obj.hostUserId || obj.HostUserId || obj.host_user_id || obj.anchorId || obj.anchor_id);
  const label = parseUserLabel(obj, '');
  const rawUnique = String(obj.uniqueId || obj.UniqueId || obj.displayId || obj.DisplayId || obj.display_id || obj.unique_id || obj.user?.uniqueId || obj.user?.displayId || '').replace(/^@/, '').trim();
  if (uid && label && !label.startsWith('Anfitrión #') && !label.startsWith('Equipo #')) {
    rs.knownUsers.set(uid, label);
    if (rawUnique && USERNAME_RE.test(rawUnique) && rawUnique.toLowerCase() !== rs.username.replace(/^@/, '').toLowerCase()) {
      if (rs.discoveredCoHosts && rs.discoveredCoHosts.size < 12) {
        rs.discoveredCoHosts.set(uid, { uid, uniqueId: rawUnique, name: label });
      }
    }
    if (rs.battle.hostMap[uid] && (rs.battle.hostMap[uid].name.startsWith('Anfitrión #') || rs.battle.hostMap[uid].name.startsWith('Equipo #'))) {
      rs.battle.hostMap[uid].name = label;
    }
    if (rs.battle.individualHosts && rs.battle.individualHosts.has(uid)) {
      const ih = rs.battle.individualHosts.get(uid);
      if (!ih.name || ih.name.startsWith('Anfitrión #')) ih.name = label;
    }
  }
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length && i < 40; i++) {
    const k = keys[i];
    const v = obj[k];
    if (v && typeof v === 'object') {
      // If key itself looks like a numeric TikTok userId, pass it as explicitId
      if (/^\d{6,}$/.test(k)) rememberUser(rs, v, k);
      deepHarvestUsers(rs, v, depth + 1);
    }
  }
}

function parseUserLabel(u, fallback = 'Usuario') {
  if (!u || typeof u !== 'object') return fallback;
  const src = u.user || u.User || u.anchorInfo?.user || u;
  const nick = src.nickname || src.nickName || src.NickName || src.Nickname || '';
  const uid = src.uniqueId || src.UniqueId || src.displayId || src.DisplayId || src.display_id || src.unique_id || '';
  if (nick && uid && nick.toLowerCase() !== String(uid).toLowerCase()) {
    return `${nick} (@${String(uid).replace(/^@/, '')})`;
  }
  if (nick) return String(nick);
  if (uid) return '@' + String(uid).replace(/^@/, '');
  return fallback;
}

function rememberUser(rs, u, explicitId = '') {
  if (!u || typeof u !== 'object') return;
  const src = u.user || u;
  const uid = safeId(explicitId || src.userId || src.id_str || src.id || src.uid || src.hostUserId);
  const label = parseUserLabel(src, '');
  if (uid && label && !label.startsWith('Anfitrión #')) {
    rs.knownUsers.set(uid, label);
    // Also immediately update any existing battle hostMap entry that had a placeholder!
    if (rs.battle.hostMap[uid] && rs.battle.hostMap[uid].name.startsWith('Anfitrión #')) {
      rs.battle.hostMap[uid].name = label;
    }
  }
}

function trackActiveViewer(rs, label, role = 'Espectador') {
  if (!label) return;
  const prev = rs.activeViewers.get(label);
  if (!prev || role !== 'Espectador') rs.activeViewers.set(label, role);
  if (rs.activeViewers.size > 60) {
    const firstKey = rs.activeViewers.keys().next().value;
    if (firstKey) rs.activeViewers.delete(firstKey);
  }
}

function getTodayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function addDailyCoins(username, delta, floorCoins = 0) {
  const key = String(username || '').replace(/^@/, '').toLowerCase();
  if (!key) return 0;
  const today = getTodayKey();
  let rec = dailyCoinsByUser.get(key);
  if (!rec || rec.dateKey !== today) rec = { dateKey: today, coins: 0 };
  if (delta > 0) rec.coins += delta;
  if (floorCoins > rec.coins) rec.coins = floorCoins;
  dailyCoinsByUser.set(key, rec);
  return rec.coins;
}

function buildTopViewersList(rs) {
  if (Array.isArray(rs.topViewers) && rs.topViewers.length) {
    return rs.topViewers.slice(0, 25);
  }
  // Fallback ranking from live coins + likes + active viewers when TikTok hasn't sent ranksList yet
  const scoreMap = new Map();
  for (const [user, coins] of rs.topCoins.entries()) {
    scoreMap.set(user, { user, coins, likes: rs.topLikes.get(user) || 0, role: 'Donador 🎁' });
  }
  for (const [user, likes] of rs.topLikes.entries()) {
    if (!scoreMap.has(user)) scoreMap.set(user, { user, coins: 0, likes, role: 'Tap Tap ❤️' });
  }
  for (const [user, role] of rs.activeViewers.entries()) {
    if (!scoreMap.has(user)) scoreMap.set(user, { user, coins: 0, likes: 0, role });
  }
  return Array.from(scoreMap.values())
    .sort((a, b) => (b.coins - a.coins) || (b.likes - a.likes))
    .slice(0, 25)
    .map((v, idx) => ({ rank: idx + 1, user: v.user, coins: v.coins, likes: v.likes, role: v.role }));
}

function serializeRoomStats(rs) {
  return {
    username: rs.username,
    ownerDisplayName: rs.ownerDisplayName,
    connected: rs.connected,
    roomId: rs.roomId,
    stats: rs.stats,
    dailyCoins: addDailyCoins(rs.username, 0, rs.stats.coins),
    rankInfo: rs.rankInfo || { ownerRank: 0, rankLabel: '' },
    topLikes: Array.from(rs.topLikes.entries()).map(([user, val]) => ({ user, val })).sort((a, b) => b.val - a.val).slice(0, 15),
    topCoins: Array.from(rs.topCoins.entries()).map(([user, val]) => ({ user, val })).sort((a, b) => b.val - a.val).slice(0, 15),
    topViewers: buildTopViewersList(rs),
    activeViewers: Array.from(rs.activeViewers.entries()).slice(-25).reverse().map(([user, role]) => ({ user, role }))
  };
}

// v3 uses keyed armies, teamUser scores and anchor wrappers.
// Keep a snapshot by TikTok id, never by display name or by gift price.
function updatePK(rs,d,start){
  const id=safeId(d.battleId || d.battleSettings?.battleId || rs.battle.battleId);
  const action=Number(d.action);
  if(start && [1,2,3,7,8,9].includes(action)) return;
  const finish=start && [5,6].includes(action);
  if(finish && id && rs.battle.battleId && rs.battle.battleId!==id)return;
  if((id && rs.battle.battleId!==id) || (action===4 && !rs.battle.active)){
    parseBattleStart(rs,{battleId:id});
  }
  const b=rs.battle;
  const pk=b.official ||= new Map();
  const tick=Number(d.updateBattleScoreTime||0);
  if(!start && tick>0 && b.lastTick>tick)return;
  if(tick>0)b.lastTick=tick;
  if(!start && b.status===2)return;
  b.hasLiveArmies=true;
  const entries=x=>x instanceof Map?[...x]:Array.isArray(x)?x.map(v=>[v.key,v.value??v]):Object.entries(x||{});
  const members=b.memberIds ||= new Set();
  const anchors=b.anchorIds ||= new Set();
  const groups=b.groupIds ||= new Set();
  const validId=(...ids)=>ids.map(safeId).find(id=>id && id!=='0');
  function put(raw,score,team,user,kind){
    const uid=safeId(raw);
    if(!uid||uid==='0')return;
    if(kind==='anchor')anchors.add(uid);
    if(kind==='member')members.add(uid);
    if(team!=null && String(team)!=='0')groups.add(String(team));
    if(kind==='army' && (groups.has(uid) && !members.has(uid)))return;
    const h=pk.get(uid)||{id:uid,score:null};
    if(user){
      rememberUser(rs,user,uid);
      h.name=parseUserLabel(user,'')||h.name;
      h.handle=user.displayId||user.uniqueId||h.handle;
      if(user.displayId && uid!==rs.ownerUserId) rs.discoveredCoHosts.set(uid,{uid,name:h.name,uniqueId:user.displayId.replace(/^@/,'')});
    }
    if(team!=null)h.team=String(team);
    if(score!=null && score!=='' && Number.isFinite(+score) && +score>=0)h.score=+score;
    pk.set(uid,h);
    b.individualHosts.set(uid,{...h,hasMatchTotalScore:h.score!==null});
  }
  for(const [k,v] of entries(d.anchorsInfo))put(validId(v?.user?.userIdStr,v?.user?.userId,k),null,null,v?.user,'anchor');
  for(const t of d.teamMember||[])for(const uid of t.userId||[])put(uid,null,t.teamId,null,'member');
  for(const [k,v] of entries(d.armies)){
    const uid=validId(v.anchorIdStr,v.hostUserId,k);
    put(uid,v.hostscore??v.hostScore??v.score??v.points,null,v.hostUser,'army');
  }
  for(const [k,v] of entries(d.battleResult)) put(v.userId||k,v.score);
  for(const t of [...(d.teamArmies||[]),...(d.teamBattleResult||[])]){
    for(const u of t.teamUser||[])put(validId(u.userIdStr,u.userId),u.score,t.teamId,null,'member');
  }
  if(finish){b.active=false;b.status=2;stopAutoCoHostListeners(rs)}
  else if(b.status!==2 || action===4){b.active=true;b.status=1}
}
function officialBoard(rs,pk){
  const {memberIds,anchorIds,groupIds}=rs.battle;
  const roster=memberIds.size===4?memberIds:anchorIds.size===4?anchorIds:null;
  const all=Array.from(pk.values());
  let hosts=all.filter(h=>roster?roster.has(h.id):!groupIds.has(h.id)||memberIds.has(h.id)||anchorIds.has(h.id));
  const known=hosts.filter(h=>h.name||rs.knownUsers?.has(h.id));
  if(hosts.length===6 && known.length===4)hosts=known;
  const norm=x=>String(x||'').trim().replace(/^@/,'').toLowerCase();
  const handle=norm(rs.username);
  const owner=hosts.find(h=>h.id===String(rs.ownerUserId))||hosts.find(h=>{
    const label=h.name||rs.knownUsers?.get(h.id)||'';
    return handle && norm(h.handle||label.match(/@([\w.]+)\)?$/)?.[1]||label)===handle;
  });
  const players=hosts.map((h,i)=>{
    const alt=rs.battle.individualHosts.get(h.id);
    return {...h,isOwner:h===owner,name:h.name||rs.knownUsers?.get(h.id)||(h===owner && (rs.ownerDisplayName||rs.username))||resolveHostName(rs,h.id,null,i),
      score:h.score??(alt?.hasMatchTotalScore?alt.score:null)};
  }).sort((a,b)=>Number(b.isOwner)-Number(a.isOwner));
  const teams=[...new Set(players.map(h=>h.team))];
  const pairs=players.length===4 && teams.length===2 && teams.every(t=>t && players.filter(p=>p.team===t).length===2);
  if(pairs){
    players.forEach(h=>h.team=teams.indexOf(h.team)+1);

  }else players.forEach(h=>delete h.team);
  return {players,individualHosts:players,pairs,mode:pairs?'2 vs 2':players.length===2?'1 vs 1':players.length+' individuales',
    active:rs.battle.active,battleId:rs.battle.battleId,scoreSource:'individual_tiktok'};
}

function serializeBattle(rs) {
  const matchTopUsers = Array.from(rs.battle.matchGifters.values())
    .filter((u) => Number(u.coins || 0) > 0)
    .sort((a, b) => b.coins - a.coins)
    .slice(0, 20);
  if(rs.battle.official?.size) return {...officialBoard(rs,rs.battle.official),matchTopUsers,throws:rs.battle.throws.slice(0,35)};
  const ownerId = safeId(rs.ownerUserId);
  const ownerName = rs.ownerDisplayName || rs.username;
  const ownerCleanUser = String(rs.username || '').replace(/^@/, '').toLowerCase();
  const isOwnerMatch = (id, nameStr) => {
    if (ownerId && safeId(id) === ownerId) return true;
    const low = String(nameStr || '').toLowerCase();
    if (ownerCleanUser && (low === ownerCleanUser || low === '@' + ownerCleanUser || low.includes('(@' + ownerCleanUser + ')'))) return true;
    if (ownerName && low === String(ownerName).toLowerCase()) return true;
    return false;
  };

  // Build unified host list (prefer individualHosts when available, merge with hostMap so no host is lost)
  const rawIndiv = Array.from((rs.battle.individualHosts || new Map()).values()).map((h, i) => {
    const isOwner = isOwnerMatch(h.id, h.name);
    const resolved = isOwner ? ownerName : resolveHostName(rs, h.id, null, i);
    const name = (resolved && !resolved.startsWith('Anfitrión #')) ? resolved : (h.name || `Rival #${i + 1}`);
    return {
      id: safeId(h.id) || `host_${i}`,
      name,
      score: Number(h.score || 0),
      hasMatchTotalScore: Boolean(h.hasMatchTotalScore),
      fanTicketDelta: Number(h.fanTicketDelta || 0),
      isOwner
    };
  });

  // Also resolve top-bar hostMap entries (used when individualHosts is empty)
  const rawPlayers = Object.values(rs.battle.hostMap)
    .filter((p) => p && (p.score > 0 || !p.isGhost))
    .map((p, idx) => {
      const isOwner = isOwnerMatch(p.id, p.name);
      let name = isOwner ? ownerName : p.name;
      if (!isOwner && p.id && name.startsWith('Anfitrión #')) {
        const resolved = resolveHostName(rs, p.id, null, idx);
        if (resolved && !resolved.startsWith('Anfitrión #')) name = resolved;
      }
      if (name.startsWith('Anfitrión #') && rawIndiv.length) {
        const match = rawIndiv.find((h) => h.score === Number(p.score || 0) && !h.name.startsWith('Anfitrión #') && !h.name.startsWith('Rival #'));
        if (match) name = match.name;
      }
      return {
        id: safeId(p.id) || `slot_${idx}`,
        name: name.startsWith('Anfitrión #') ? `Rival #${idx + 1}` : name,
        score: Number(p.score || 0),
        isOwner: isOwner || (ownerName && name === ownerName)
      };
    });

  // Choose authoritative host list: when LINK_MIC_ARMIES is live, anchor on real battle participants
  const mergedById = new Map();
  const hasLiveArmies = Boolean(rs.battle.hasLiveArmies && rawPlayers.length >= 2);
  if (hasLiveArmies) {
    rawPlayers.forEach((p) => mergedById.set(p.id, { ...p, fromArmies: true }));
    rawIndiv.forEach((h) => {
      const existing = mergedById.get(h.id);
      if (existing) {
        if (h.hasMatchTotalScore && h.score > 0) existing.score = Number(h.score);
        if (h.name && !h.name.startsWith('Rival') && !h.name.startsWith('Anfitrión #') && (existing.name.startsWith('Rival') || existing.name.startsWith('Anfitrión #'))) {
          existing.name = h.name;
        }
        if (h.isOwner) existing.isOwner = true;
      } else if (h.hasMatchTotalScore && h.score > 0) {
        mergedById.set(h.id, { ...h });
      }
    });
  } else {
    rawIndiv.forEach((h) => mergedById.set(h.id, { ...h }));
    rawPlayers.forEach((p) => {
      const existing = mergedById.get(p.id);
      if (existing) {
        if (!existing.hasMatchTotalScore) existing.score = Number(p.score || 0);
        if (p.name && !p.name.startsWith('Rival') && !p.name.startsWith('Anfitrión #')) existing.name = p.name;
        if (p.isOwner) existing.isOwner = true;
      } else if (/^\d{5,}$/.test(p.id) || mergedById.size === 0 || rawPlayers.length > mergedById.size) {
        mergedById.set(p.id, { ...p });
      }
    });
  }

  // Deduplicate hosts that share the same normalized display name or @handle (prevents 7 rows when 4 hosts are in PK!)
  const normNameKey = (raw) => {
    const s = String(raw || '').trim();
    if (!s || s.startsWith('Rival') || s.startsWith('Anfitrión #')) return '';
    return s.replace(/\s*\(@[^)]+\)\s*$/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  };
  const dedupedList = [];
  const byNameIdx = new Map();
  for (const h of (mergedById.size ? Array.from(mergedById.values()) : rawPlayers)) {
    const nk = normNameKey(h.name);
    if (nk && byNameIdx.has(nk)) {
      const prev = dedupedList[byNameIdx.get(nk)];
      const keepNewScore = (h.hasMatchTotalScore && h.score > 0) || (!prev.hasMatchTotalScore && h.score > prev.score) || (h.fromArmies && !prev.fromArmies && h.score >= 0);
      if (keepNewScore) prev.score = Number(h.score || 0);
      if (h.hasMatchTotalScore) prev.hasMatchTotalScore = true;
      if (h.fromArmies) prev.fromArmies = true;
      if (h.isOwner) prev.isOwner = true;
      if (/^\d{5,}$/.test(h.id) && !/^\d{5,}$/.test(prev.id)) prev.id = h.id;
      if (h.name && h.name.length > prev.name.length) prev.name = h.name;
    } else {
      if (nk) byNameIdx.set(nk, dedupedList.length);
      dedupedList.push({ ...h });
    }
  }
  const unified = dedupedList;
  let scoreSource = 'pk_bar';
  if (unified.length >= 3) {
    const giftMap = rs.battle.indivGiftScores || new Map();
    const hasAnyIndivGifts = Array.from(giftMap.values()).some((v) => Number(v || 0) > 0);
    const hasAnyMatchScore = unified.some((h) => h.hasMatchTotalScore && Number(h.score || 0) > 0);
    const hasAnyFanDelta = unified.some((h) => Number(h.fanTicketDelta || 0) > 0);
    if (hasAnyMatchScore) {
      scoreSource = 'individual_tiktok';
    } else if (hasAnyIndivGifts && (rs.autoCoHostConns?.size || 0) > 0) {
      scoreSource = 'individual_rooms';
      unified.forEach((h) => {
        const g = Number(giftMap.get(h.id) || 0);
        h.score = g;
      });
    } else if (hasAnyFanDelta) {
      scoreSource = 'individual_fanticket';
      unified.forEach((h) => {
        if (Number(h.fanTicketDelta || 0) > 0) h.score = Number(h.fanTicketDelta);
      });
    }
  }

  // FIXED ORDER: Connected streamer (isOwner) ALWAYS index 0, rivals keep stable insertion order (never jump/swap!)
  const orderedHosts = [
    ...unified.filter((h) => h.isOwner),
    ...unified.filter((h) => !h.isOwner)
  ];

  // Clean & stabilize labels: slot 0 is ALWAYS connected streamer; in 2-entry view lock rival name so 2v2 teammate gifts don't flicker names!
  let rivalCounter = 1;
  orderedHosts.forEach((h, idx) => {
    if (idx === 0 && h.isOwner && ownerName) {
      h.name = ownerName;
    } else if (orderedHosts.length === 2 && idx === 1) {
      const isGoodName = h.name && !h.name.startsWith('Anfitrión #') && !h.name.startsWith('Rival');
      if (isGoodName && !rs.battle.lockedRivalName) rs.battle.lockedRivalName = h.name;
      h.name = rs.battle.lockedRivalName || (isGoodName ? h.name : 'Rival en batalla');
    } else if (!h.name || h.name.startsWith('Anfitrión #') || h.name.startsWith('Rival #')) {
      h.name = orderedHosts.length === 2 ? 'Rival en batalla' : `Rival #${rivalCounter}`;
      rivalCounter += 1;
    }
  });

  const players = orderedHosts;
  const individualHosts = orderedHosts;
  const mode = orderedHosts.length === 3 ? '3 Individuales' : (orderedHosts.length === 4 ? '4 Individuales / 2 vs 2' : (orderedHosts.length === 2 ? '1 vs 1' : (orderedHosts.length > 2 ? `Grupal (${orderedHosts.length})` : '')));

  return {
    active: rs.battle.active,
    status: rs.battle.status,
    battleId: rs.battle.battleId || '',
    hasEulerKey: Boolean(process.env.EULER_API_KEY),
    autoCoHostsCount: rs.autoCoHostConns ? rs.autoCoHostConns.size : 0,
    scoreSource,
    mode,
    players,
    individualHosts,
    matchTopUsers,
    throws: rs.battle.throws.slice(0, 35)
  };
}

function archiveRoomState(rs) {
  if (!rs || !rs.username) return;
  const key = rs.username.replace(/^@/, '').toLowerCase();
  if (!key) return;
  liveSessionArchive.set(key, {
    roomId: rs.roomId || '',
    stats: { ...rs.stats },
    topLikes: new Map(rs.topLikes),likeNames:new Map(rs.likeNames),likeIds:new Set(rs.likeIds),
    topCoins: new Map(rs.topCoins),
    knownUsers: new Map(rs.knownUsers),
    activeViewers: new Map(rs.activeViewers),
    topViewers: [...(rs.topViewers || [])],
    updatedAt: Date.now()
  });
  if (liveSessionArchive.size > 30) {
    const oldestKey = liveSessionArchive.keys().next().value;
    if (oldestKey) liveSessionArchive.delete(oldestKey);
  }
}

function disconnectRoom(token) {
  const t = roomSyncTimers.get(token);
  if (t) { clearInterval(t); roomSyncTimers.delete(token); }
  const existing = activeConnections.get(token);
  if (existing) {
    try { existing.disconnect(); } catch (_) {}
    activeConnections.delete(token);
  }
  const rs = roomStates.get(token);
  if (rs) {
    stopAutoCoHostListeners(rs);
    rs.connected = false;
    archiveRoomState(rs);
  }
}

function resolveHostName(rs, hid, fallbackObj, idx) {
  const cleanId = safeId(hid);
  if (cleanId && rs.ownerUserId && cleanId === rs.ownerUserId) {
    return rs.ownerDisplayName || rs.username;
  }
  if (cleanId && rs.knownUsers.has(cleanId)) {
    return rs.knownUsers.get(cleanId);
  }
  const parsed = parseUserLabel(fallbackObj, '');
  if (parsed) {
    if (cleanId) rs.knownUsers.set(cleanId, parsed);
    return parsed;
  }
  const existing = rs.battle.hostMap[cleanId];
  if (existing && existing.name && !existing.name.startsWith('Anfitrión #')) {
    return existing.name;
  }
  return `Anfitrión #${idx + 1}`;
}

function hydrateFromRoomInfo(rs, rawInfo) {
  const rInfo = rawInfo?.data || rawInfo;
  if (!rInfo || typeof rInfo !== 'object') return;

  const owner = rInfo.owner || {};
  const ownerId = safeId(rInfo.owner_user_id_str || owner.id_str || owner.idStr || rInfo.ownerUserId || rInfo.owner_user_id || owner.id);
  if (ownerId) {
    rs.ownerUserId = ownerId;
    rememberUser(rs, owner, ownerId);
    rs.ownerDisplayName = parseUserLabel(owner, rs.username);
  }

  // Deep-harvest all linked / co-host / rival host names from roomInfo.link_mic
  const lm = rInfo.link_mic || {};
  const candidateLists = [
    lm.linked_user_list,
    lm.user_list,
    lm.rival_anchor_list,
    lm.audience_list,
    lm.multi_live_user_list,
    lm.channel_info?.linked_user_list,
    rInfo.top_fans,
    rInfo.battle_info?.battle_users,
    rInfo.battle_info?.anchor_info
  ];
  candidateLists.forEach((list) => {
    if (Array.isArray(list)) list.forEach((u) => rememberUser(rs, u));
    else if (list && typeof list === 'object') Object.entries(list).forEach(([k, u]) => rememberUser(rs, u, k));
  });

  // Also check link_mic.battle_settings / rival_anchor_id
  if (lm.rival_anchor_info) rememberUser(rs, lm.rival_anchor_info);

  const likes = Number(rInfo.likeCount || rInfo.totalLikeCount || rInfo.stats?.likeCount || rInfo.like_count || rInfo.stats?.like_count || rInfo.stats?.total_like_count || rInfo.total_like_count || 0);
  const viewers = Number(rInfo.user_count || rInfo.userCount || 0);
  const shares = Number(rInfo.stats?.share_count || rInfo.share_count || 0);
  const follows = Number(rInfo.stats?.follow_count || rInfo.follow_count || 0);
  const initCoins = Number(rInfo.stats?.fan_ticket || rInfo.stats?.diamond_count || rInfo.room_ticket || rInfo.fan_ticket || 0);

  if (likes > rs.stats.likes) rs.stats.likes = likes;
  if (viewers > 0) rs.stats.viewers = viewers;
  if (shares > rs.stats.shares) rs.stats.shares = shares;
  if (follows > rs.stats.follows) rs.stats.follows = follows;
  if (initCoins > rs.stats.coins) rs.stats.coins = initCoins;
  if (rs.stats.coins > 0) {
    addDailyCoins(rs.username, 0, rs.stats.coins);
    if (typeof syncEarningsDailyFloor === 'function') syncEarningsDailyFloor(rs.username, rs.stats.coins);
  }

  // Deep-harvest all nested userId -> nickname mappings from roomInfo
  deepHarvestUsers(rs, rInfo.link_mic || {}, 0);
  deepHarvestUsers(rs, rInfo.battle_info || {}, 0);

  if (Array.isArray(rInfo.top_fans) && rInfo.top_fans.length && !rs.topViewers.length) {
    rs.topViewers = rInfo.top_fans.slice(0, 25).map((tf, i) => {
      const uObj = tf.user || tf;
      rememberUser(rs, uObj);
      return {
        rank: i + 1,
        user: parseUserLabel(uObj, 'Espectador'),
        coins: Number(tf.fan_ticket || tf.coin_count || tf.score || 0),
        role: i < 3 ? `Top #${i + 1} 👑` : 'Top Espectador'
      };
    });
  }

  // Harvest individual linked hosts from roomInfo.link_mic for 2v2 / multi-host display
  const linkedList = lm.linked_user_list || lm.multi_live_user_list || lm.channel_info?.linked_user_list || [];
  if (Array.isArray(linkedList)) {
    linkedList.forEach((u, idx) => {
      const uid = safeId(u?.user?.id_str || u?.user?.userId || u?.user?.id || u?.userId || u?.hostUserId || u?.anchorId || u?.id_str || u?.id);
      if (!uid) return;
      rememberUser(rs, u, uid);
      const prev = rs.battle.individualHosts.get(uid) || { id: uid, name: resolveHostName(rs, uid, u, idx), score: 0, rank: 0 };
      const betterName = resolveHostName(rs, uid, u, idx);
      if (!betterName.startsWith('Anfitrión #')) prev.name = betterName;
      rs.battle.individualHosts.set(uid, prev);
    });
  }

  // Only seed battle_scores from roomInfo if we don't already have live LINK_MIC_ARMIES scores
  const bScores = lm.battle_scores || rInfo.battle_info?.battle_scores || [];
  if (Array.isArray(bScores) && !rs.battle.hasLiveArmies) {
    bScores.forEach((bs, idx) => {
      const hid = safeId(bs.user_id || bs.host_user_id || bs.id);
      if (!hid) return;
      rememberUser(rs, bs, hid);
      const prev = rs.battle.individualHosts.get(hid) || { id: hid, name: resolveHostName(rs, hid, bs, idx), score: 0, rank: 0 };
      const sc = Number(bs.score || bs.points || 0);
      if (sc > prev.score) prev.score = sc;
      const betterName = resolveHostName(rs, hid, bs, idx);
      if (!betterName.startsWith('Anfitrión #')) prev.name = betterName;
      rs.battle.individualHosts.set(hid, prev);
    });
  }
  if (!rs.battle.official && Array.isArray(bScores) && bScores.length && !Object.keys(rs.battle.hostMap).length) {
    rs.battle.active = true;
    rs.battle.status = 1;
    const nextMap = {};
    bScores.forEach((bs, idx) => {
      const hid = safeId(bs.user_id || bs.host_user_id || bs.id);
      if (!hid) return;
      rememberUser(rs, bs, hid);
      nextMap[hid] = {
        id: hid,
        name: resolveHostName(rs, hid, bs, idx),
        score: Number(bs.score || bs.points || 0),
        contributors: []
      };
    });
    if (Object.keys(nextMap).length) {
      rs.battle.hostMap = nextMap;
      rs.battle.players = Object.values(nextMap);
    }
  }
}

function parseBattleStart(rs, d) {
  deepHarvestUsers(rs, d, 0);
  const incomingStatus = Number(d?.battleStatus ?? d?.battleSetting?.status ?? 1);
  const action = Number(d?.action ?? 0);
  // TikTok también emite LINK_MIC_BATTLE al finalizar (status 2/3 o action 4): no reiniciar puntajes a 0
  if (incomingStatus === 2 || incomingStatus === 3 || action === 4) {
    rs.battle.active = false;
    rs.battle.status = 2;
    stopAutoCoHostListeners(rs);
    return;
  }
  const newBattleId = safeId(d?.battleId || d?.battleSetting?.battleId || '');
  const hostMap = {};
  const anchors = d?.anchorInfo || d?.anchors;
  if (anchors instanceof Map) {
    let idx = 0;
    for (const [k, info] of anchors.entries()) {
      const hid = safeId(info?.user?.userId || info?.userId || info?.anchorId || k);
      if (hid) {
        rememberUser(rs, info?.user || info, hid);
        hostMap[hid] = { id: hid, name: resolveHostName(rs, hid, info?.user || info, idx), score: 0, contributors: [] };
      }
      idx++;
    }
  } else if (Array.isArray(anchors)) {
    anchors.forEach((info, idx) => {
      const hid = safeId(info?.user?.userId || info?.userId || info?.anchorId);
      if (!hid) return;
      rememberUser(rs, info?.user || info, hid);
      hostMap[hid] = {
        id: hid,
        name: resolveHostName(rs, hid, info?.user || info, idx),
        score: 0,
        contributors: []
      };
    });
  } else if (anchors && typeof anchors === 'object') {
    Object.entries(anchors).forEach(([k, info], idx) => {
      const hid = safeId(info?.user?.userId || info?.userId || info?.anchorId || k);
      if (!hid) return;
      rememberUser(rs, info?.user || info, hid);
      hostMap[hid] = {
        id: hid,
        name: resolveHostName(rs, hid, info?.user || info, idx),
        score: 0,
        contributors: []
      };
    });
  }
  if (Array.isArray(d?.battleUsers)) {
    d.battleUsers.forEach((u, idx) => {
      const hid = safeId(u?.userId || u?.id);
      if (!hid) return;
      rememberUser(rs, u, hid);
      hostMap[hid] = {
        id: hid,
        name: resolveHostName(rs, hid, u, idx),
        score: 0,
        contributors: []
      };
    });
  }
  const indiv = new Map();
  Object.values(hostMap).forEach((h) => {
    indiv.set(h.id, { id: h.id, name: h.name, score: 0, rank: 0 });
  });
  stopAutoCoHostListeners(rs);
  rs.battle = {
    active: true,
    status: 1,
    hasLiveArmies: false,
    battleId: newBattleId,
    mode: '',
    lockedRivalName: '',
    hostMap,
    players: Object.values(hostMap),
    individualHosts: indiv,
    indivGiftScores: new Map(),
    fanTicketBaselines: new Map(),
    matchGifters: new Map(),
    throws: []
  };
}

function parseBattleArmies(rs, d) {
  deepHarvestUsers(rs, d, 0);
  const status = Number(d?.battleStatus ?? 1);
  const incomingBattleId = safeId(d?.battleId || d?.battleSetting?.battleId || '');

  // If a new battle started, reset stale gifters & hosts cleanly
  if (incomingBattleId && rs.battle.battleId && incomingBattleId !== rs.battle.battleId) {
    stopAutoCoHostListeners(rs);
    rs.battle.hostMap = {};
    rs.battle.individualHosts = new Map();
    rs.battle.lockedRivalName = '';
    rs.battle.hasLiveArmies = false;
    rs.battle.indivGiftScores = new Map();
    rs.battle.fanTicketBaselines = new Map();
    rs.battle.matchGifters = new Map();
    rs.battle.throws = [];
  }
  if (incomingBattleId) rs.battle.battleId = incomingBattleId;

  let rawEntries = [];
  if (d?.battleItems instanceof Map && d.battleItems.size) {
    rawEntries = Array.from(d.battleItems.entries()).map(([k, it], i) => [safeId(it?.hostUserId || it?.userId || k) || `slot_${i}`, it]);
  } else if (Array.isArray(d?.battleItems) && d.battleItems.length) {
    rawEntries = d.battleItems.map((it, i) => [safeId(it?.hostUserId || it?.userId || it?.anchorId || it?.id) || `slot_${i}`, it]);
  } else if (d?.battleItems && typeof d.battleItems === 'object' && Object.keys(d.battleItems).length) {
    rawEntries = Object.entries(d.battleItems).map(([k, it], i) => [safeId(it?.hostUserId || it?.userId || k) || `slot_${i}`, it]);
  } else if (Array.isArray(d?.battleArmies) && d.battleArmies.length) {
    rawEntries = d.battleArmies.map((it, i) => [safeId(it?.hostUserId || it?.userId) || `slot_${i}`, it]);
  } else if (d?.armies instanceof Map && d.armies.size) {
    rawEntries = Array.from(d.armies.entries()).map(([k, it], i) => [safeId(it?.hostUserId || it?.userId || k) || `slot_${i}`, it]);
  } else if (d?.armies && typeof d.armies === 'object' && Object.keys(d.armies).length) {
    rawEntries = Object.entries(d.armies).map(([k, it], i) => [safeId(it?.hostUserId || it?.userId || k) || `slot_${i}`, it]);
  }

  if (!rawEntries.length) return false;

  rs.battle.active = (status === 1);
  rs.battle.status = status;
  rs.battle.hasLiveArmies = true;
  if (status !== 1) stopAutoCoHostListeners(rs);

  // CRITICAL FIX: Build a CLEAN snapshot from the current LINK_MIC_ARMIES packet
  // instead of piling up old/ghost/mismatched-ID hosts (which caused 8 duplicate hosts!)
  const nextHostMap = {};
  let hasUnknownHost = false;

  rawEntries.forEach(([hid, item], idx) => {
    const cleanHid = safeId(hid) || `slot_${idx}`;
    rememberUser(rs, item?.hostUser || item?.user || item?.anchorInfo, cleanHid);
    const hostName = resolveHostName(rs, cleanHid, item?.hostUser || item?.user || item?.anchorInfo, idx);
    if (hostName.startsWith('Anfitrión #')) hasUnknownHost = true;

    const explicitHostScore = Number(item?.hostScore ?? -1);
    let score = explicitHostScore >= 0 ? explicitHostScore : Number(item?.points ?? item?.score ?? 0);
    const contributors = [];

    if (Array.isArray(item?.battleGroups) && item.battleGroups.length) {
      let groupMax = 0;
      item.battleGroups.forEach((grp) => {
        const gPts = Number(grp?.points || 0);
        if (gPts > groupMax) groupMax = gPts;
        if (Array.isArray(grp?.users)) {
          grp.users.forEach((u) => {
            rememberUser(rs, u);
            const uname = parseUserLabel(u, 'Espectador');
            const uPts = Number(u?.score || u?.points || 0);
            contributors.push({ user: uname, points: uPts });
            if (uPts > 0 && uPts !== gPts) {
              const prev = rs.battle.matchGifters.get(uname) || { user: uname, coins: 0, giftsCount: 0, lastGift: 'Batalla PK' };
              if (uPts > prev.coins) prev.coins = uPts;
              rs.battle.matchGifters.set(uname, prev);
            }
          });
        }
      });
      // Only fall back to groupMax when TikTok didn't send an explicit individual hostScore
      if (explicitHostScore < 0 && groupMax > score) score = groupMax;
    }

    const extraLists = [item?.participants, item?.userArmies, item?.users, item?.armyUsers];
    extraLists.forEach((arr) => {
      if (Array.isArray(arr)) {
        arr.forEach((u) => {
          rememberUser(rs, u);
          const uname = parseUserLabel(u, 'Espectador');
          const uPts = Number(u?.score || u?.points || u?.giftCount || 0);
          if (!contributors.some((c) => c.user === uname)) {
            contributors.push({ user: uname, points: uPts });
          }
          if (uPts > 0 && uPts !== score) {
            const prev = rs.battle.matchGifters.get(uname) || { user: uname, coins: 0, giftsCount: 0, lastGift: 'Batalla PK' };
            if (uPts > prev.coins) prev.coins = uPts;
            rs.battle.matchGifters.set(uname, prev);
          }
        });
      }
    });

    contributors.sort((a, b) => b.points - a.points);

    // Deduplicate if the same hostId appears twice in the same packet (keep higher score & real name)
    const prevInSnap = nextHostMap[cleanHid];
    if (prevInSnap) {
      nextHostMap[cleanHid] = {
        id: cleanHid,
        name: (!hostName.startsWith('Anfitrión #')) ? hostName : prevInSnap.name,
        score: Math.max(prevInSnap.score, score),
        contributors: contributors.length ? contributors.slice(0, 10) : prevInSnap.contributors
      };
    } else {
      nextHostMap[cleanHid] = {
        id: cleanHid,
        name: hostName,
        score,
        contributors: contributors.slice(0, 10)
      };
    }
  });

  // Merge into hostMap for the CURRENT battleId (preserving 3rd/4th hosts who still have 0 pts, without phantom slot_* duplicates!)
  const hasRealNumericIds = Object.keys(nextHostMap).some((k) => /^\d{5,}$/.test(k));
  const mergedMap = {};
  if (hasRealNumericIds) {
    Object.entries(rs.battle.hostMap || {}).forEach(([k, v]) => {
      if (/^\d{5,}$/.test(k)) mergedMap[k] = v;
    });
  }
  Object.entries(nextHostMap).forEach(([k, v]) => {
    const prev = mergedMap[k];
    mergedMap[k] = {
      id: k,
      name: (!v.name.startsWith('Anfitrión #')) ? v.name : (prev?.name || v.name),
      score: Number(v.score || 0),
      contributors: v.contributors?.length ? v.contributors : (prev?.contributors || [])
    };
  });
  rs.battle.hostMap = mergedMap;
  rs.battle.players = Object.values(mergedMap);

  // Sync live LINK_MIC_ARMIES scores into individualHosts by real userId (preserving true MatchTotalScore if present)
  Object.values(mergedMap).forEach((h) => {
    if (!/^\d{5,}$/.test(h.id)) return;
    const prev = rs.battle.individualHosts.get(h.id);
    rs.battle.individualHosts.set(h.id, {
      id: h.id,
      name: (!h.name.startsWith('Anfitrión #')) ? h.name : (prev?.name || h.name),
      score: (prev?.hasMatchTotalScore && prev.score > 0) ? prev.score : Number(h.score || 0),
      hasMatchTotalScore: Boolean(prev?.hasMatchTotalScore),
      rank: prev?.rank || 0
    });
  });
  return { updated: true, hasUnknownHost };
}

function recordSocialOnce(rs, kind, user) {
  const key = `${kind}:${user}`;
  const now = Date.now();
  const prevTs = rs.recentSocial.get(key) || 0;
  if (now - prevTs < 1500) return false;
  rs.recentSocial.set(key, now);
  if (rs.recentSocial.size > 200) {
    const first = rs.recentSocial.keys().next().value;
    if (first) rs.recentSocial.delete(first);
  }
  return true;
}

function stopAutoCoHostListeners(rs) {
  if (!rs || !rs.autoCoHostConns) return;
  for (const entry of rs.autoCoHostConns.values()) {
    if (entry && entry.tiktok) {
      try { entry.tiktok.disconnect(); } catch (_) {}
    }
  }
  rs.autoCoHostConns.clear();
}

function ensureAutoCoHostListeners(rs, emitToRoom) {
  if (!rs || !rs.connected || !rs.battle?.active) return;
  if (!rs.discoveredCoHosts || !rs.discoveredCoHosts.size) return;

  // Candidate co-hosts: prioritize those already in battle.individualHosts or battle.hostMap, max 3 background listeners (4 hosts total!)
  const candidates = [];
  for (const co of rs.discoveredCoHosts.values()) {
    if (!co.uniqueId || !USERNAME_RE.test(co.uniqueId)) continue;
    const low = co.uniqueId.toLowerCase();
    if (low === rs.username.replace(/^@/, '').toLowerCase()) continue;
    if (rs.autoCoHostConns.has(low)) continue;
    const inBattle = rs.battle.individualHosts?.has(co.uid) || Boolean(rs.battle.hostMap?.[co.uid]);
    if (inBattle || (!rs.battle.official?.size && rs.discoveredCoHosts.size <= 3)) {
      candidates.push(co);
    }
  }

  for (const co of candidates) {
    if (rs.autoCoHostConns.size >= 3) break;
    const low = co.uniqueId.toLowerCase();
    const options = { enableExtendedGiftInfo: true, fetchRoomInfoOnConnect: true };
    if (process.env.EULER_API_KEY) options.signApiKey = process.env.EULER_API_KEY.trim();
    const conn = new TikTokLiveConnection(co.uniqueId, options);
    const giftPriceById = new Map();
    const giftPriceByName = new Map();
    const giftStreaks = new Map();
    rs.autoCoHostConns.set(low, { tiktok: conn, uid: co.uid });

    conn.on('error',()=>{});
    conn.on(WebcastEvent.CHAT, (d) => {
      if (!rs.connected || manualRivalConns.has(rs.token) || rs.autoCoHostConns.get(low)?.tiktok!==conn) return;
      const chatUser = parseUserLabel(d.user || d, '@user');
      const text = String(d.content || d.comment || d.text || '').trim().slice(0, 240);
      if (!text) return;
      emitToRoom('tiktok:rival_chat', {
        user: chatUser,
        text,
        rivalName: co.name || ('@' + co.uniqueId),
        rivalUsername: co.uniqueId,
        time: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      });
    });

    conn.on(WebcastEvent.GIFT, (d) => {
      if (!rs.connected || !rs.battle.active) return;
      const sender = parseUserLabel(d.user || d, '@user');
      const giftId = safeId(d.giftId || d.gift?.id || d.giftDetails?.id || '');
      const giftName = d.giftDetails?.giftName || d.gift?.name || d.giftName || d.extendedGiftInfo?.name || 'Regalo';
      let unitCoins = Number(d.giftDetails?.diamondCount ?? d.gift?.diamond_count ?? d.diamondCount ?? d.extendedGiftInfo?.diamond_count ?? 0);
      if (!unitCoins && giftId && giftPriceById.has(giftId)) unitCoins = giftPriceById.get(giftId);
      if (!unitCoins && giftPriceByName.has(giftName.toLowerCase())) unitCoins = giftPriceByName.get(giftName.toLowerCase());
      if (!unitCoins) unitCoins = 1;

      const repeatCount = Math.max(1, Number(d.repeatCount || 1));
      const repeatEnd = Boolean(d.repeatEnd);
      const giftType = Number(d.giftDetails?.giftType ?? d.gift?.type ?? d.giftType ?? 0);
      const groupId = safeId(d.groupId || (giftType===1 ? '' : d.common?.msgId) || '');
      const streakKey = `${sender}:${giftId || giftName}:${groupId || 's'}`;
      const prevStreak = giftStreaks.get(streakKey);
      let deltaCount = repeatCount;
      if (prevStreak && repeatCount >= prevStreak.count && (Date.now() - prevStreak.ts) < 20000) {
        deltaCount = repeatCount - prevStreak.count;
      }
      giftStreaks.set(streakKey, { count: repeatCount, ts: Date.now() });
      if (repeatEnd || giftType !== 1) giftStreaks.delete(streakKey);

      if (deltaCount > 0) {
        const deltaCoins = unitCoins * deltaCount;
        const targetUid = co.uid || low;
        if (!rs.battle.indivGiftScores) rs.battle.indivGiftScores = new Map();
        rs.battle.indivGiftScores.set(targetUid, (rs.battle.indivGiftScores.get(targetUid) || 0) + deltaCoins);
        if (!rs.battle.hasLiveArmies) {
          const prevH = rs.battle.individualHosts.get(targetUid) || { id: targetUid, name: co.name || ('@' + co.uniqueId), score: 0, rank: 0 };
          prevH.score = Number(prevH.score || 0) + deltaCoins;
          rs.battle.individualHosts.set(targetUid, prevH);
        }
        emitToRoom('tiktok:battle_update', serializeBattle(rs));
      }
      if (false) {
        const deltaCoins = 0;
        const targetUid = co.uid || low;
        const prevH = rs.battle.individualHosts.get(targetUid) || { id: targetUid, name: co.name || ('@' + co.uniqueId), score: 0, rank: 0 };
        prevH.score = Number(prevH.score || 0) + deltaCoins;
        if (co.name && (!prevH.name || prevH.name.startsWith('Anfitrión #') || prevH.name.startsWith('Rival'))) {
          prevH.name = co.name;
        }
        rs.battle.individualHosts.set(targetUid, prevH);
        recordEarningsHistory(rs.username, 0, false);
    emitToRoom('tiktok:earnings_update', serializeEarnings(rs));
    emitToRoom('tiktok:battle_update', serializeBattle(rs));
      }
    });

    conn.connect().then(async (st) => {
      const rInfo = st?.roomInfo?.data || st?.roomInfo || conn.roomInfo?.data || conn.roomInfo;
      if (rInfo?.owner) {
        const realUid = safeId(rInfo.owner_user_id || rInfo.owner.id_str || rInfo.owner.id) || co.uid;
        const realName = rInfo.owner.nickname || rInfo.owner.nickName || co.name;
        if (realUid && realName) {
          co.uid = realUid;
          co.name = realName;
          rs.knownUsers.set(realUid, realName);
          const prevH = rs.battle.individualHosts.get(realUid) || { id: realUid, name: realName, score: 0, rank: 0 };
          prevH.name = realName;
          rs.battle.individualHosts.set(realUid, prevH);
          emitToRoom('tiktok:battle_update', serializeBattle(rs));
        }
      }
      if(!manualRivalConns.has(rs.token))emitToRoom('tiktok:rival_status', {
        connected: true,
        auto: true,
        username: '@' + co.uniqueId,
        displayName: co.name || ('@' + co.uniqueId)
      });
      try {
        const rawGifts = await conn.fetchAvailableGifts();
        (Array.isArray(rawGifts) ? rawGifts : []).forEach((g) => {
          const c = Number(g.diamond_count || 1);
          if (g.id) giftPriceById.set(safeId(g.id), c);
          if (g.name) giftPriceByName.set(String(g.name).toLowerCase(), c);
        });
      } catch (_) {}
    }).catch(() => {
      // Silent fallback if co-host room is private or rate-limited
      rs.autoCoHostConns.delete(low);
    });
  }
}

async function startTikTokConnection(socket, cleanUser, cleanToken) {
  socket.join(cleanToken);
  disconnectRoom(cleanToken);

  const prevRs = roomStates.get(cleanToken);
  const archived = liveSessionArchive.get(cleanUser.toLowerCase());
  const sourceState = (prevRs && prevRs.username.toLowerCase() === ('@' + cleanUser).toLowerCase())
    ? prevRs
    : (archived && (Date.now() - archived.updatedAt) < 6 * 60 * 60 * 1000 ? archived : null);
  const rs = createInitialRoomState(cleanUser);
  if (sourceState) {
    rs.roomId = sourceState.roomId || '';
    rs.stats = { ...sourceState.stats };
    rs.topLikes = new Map(sourceState.topLikes);rs.likeNames=new Map(sourceState.likeNames);rs.likeIds=new Set(sourceState.likeIds);
    rs.topCoins = new Map(sourceState.topCoins);
    rs.knownUsers = new Map(sourceState.knownUsers);
    rs.activeViewers = new Map(sourceState.activeViewers);
    rs.topViewers = [...(sourceState.topViewers || [])];
  }
  rs.token=cleanToken;roomStates.set(cleanToken, rs);

  const options = { enableExtendedGiftInfo: true, fetchRoomInfoOnConnect: true };
  if (process.env.EULER_API_KEY) options.signApiKey = process.env.EULER_API_KEY.trim();

  console.log(`[TikShank] Conectando a @${cleanUser}`);
  const tiktok = new TikTokLiveConnection(cleanUser, options);
  rs.giftsCatalog=[];delete rs.loadingCatalog;activeConnections.set(cleanToken, tiktok);
  const emitToRoom = (ev, data) => io.to(cleanToken).emit(ev, data);

  tiktok.on(ControlEvent.CONNECTED, (st) => {
    rs.connected = true;
    const newRoomId = safeId(st?.roomId || st?.roomInfo?.id_str || st?.roomInfo?.data?.id_str || '');
    if (newRoomId && rs.roomId && newRoomId !== rs.roomId) {
      rs.stats = { likes: 0, viewers: 0, follows: 0, coins: 0, shares: 0, subs: 0 };
      rs.topLikes = new Map();rs.likeNames=new Map();rs.likeIds=new Set();
      rs.topCoins = new Map();
      rs.topViewers = [];
    }
    if (newRoomId) rs.roomId = newRoomId;
    hydrateFromRoomInfo(rs, st?.roomInfo || tiktok.roomInfo);
    archiveRoomState(rs);
    emitToRoom('tiktok:status', { connected: true, username: rs.username, roomId: rs.roomId });
    emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
    emitToRoom('tiktok:earnings_update', serializeEarnings(rs));
    emitToRoom('tiktok:battle_update', serializeBattle(rs));

    // Periodic 35s sync of roomInfo to keep real coins/shares/follows & battle host names up to date
    const prevTimer = roomSyncTimers.get(cleanToken);
    if (prevTimer) clearInterval(prevTimer);
    roomSyncTimers.set(cleanToken, setInterval(async () => {
      if (!rs.connected) return;
      try {
        const fresh = await tiktok.fetchRoomInfo();
        hydrateFromRoomInfo(rs, fresh);
        emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
        emitToRoom('tiktok:earnings_update', serializeEarnings(rs));
        if (rs.battle.active) emitToRoom('tiktok:battle_update', serializeBattle(rs));
      } catch (_) {}
    }, 35000));
  });

  tiktok.on(ControlEvent.DISCONNECTED, () => {
    rs.connected = false;
    emitToRoom('tiktok:status', { connected: false, username: rs.username });
  });

  if (WebcastEvent.STREAM_END) {
    tiktok.on(WebcastEvent.STREAM_END, () => {
      const key = rs.username.replace(/^@/, '').toLowerCase();
      liveSessionArchive.delete(key);
      stopAutoCoHostListeners(rs);
      rs.connected = false;
      rs.roomId = '';
      rs.stats = { likes: 0, viewers: 0, follows: 0, coins: 0, shares: 0, subs: 0 };
      rs.topLikes = new Map();rs.likeNames=new Map();rs.likeIds=new Set();
      rs.topCoins = new Map();
      rs.topViewers = [];
      emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
      emitToRoom('tiktok:status', { connected: false, username: rs.username, streamEnded: true });
    });
  }

  function pushRankUpdate(rs, entry) {
    if (!rs.rankInfo) rs.rankInfo = { ownerRank: 0, rankLabel: '', updates: [] };
    if (!Array.isArray(rs.rankInfo.updates)) rs.rankInfo.updates = [];
    if (entry.ownerRank > 0) rs.rankInfo.ownerRank = entry.ownerRank;
    if (entry.label) rs.rankInfo.rankLabel = entry.label;
    rs.rankInfo.updates.unshift({
      source: entry.source || 'TikTok',
      ownerRank: entry.ownerRank || 0,
      label: String(entry.label || '').slice(0, 140),
      time: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    });
    if (rs.rankInfo.updates.length > 15) rs.rankInfo.updates.pop();
    emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
  }

  if (WebcastEvent.RANK_UPDATE) {
    tiktok.on(WebcastEvent.RANK_UPDATE, (d) => {
      const list = Array.isArray(d?.updatesList) ? d.updatesList : (Array.isArray(d?.updates) ? d.updates : []);
      list.forEach((u) => {
        const rk = Number(u?.ownerRank ?? u?.rank ?? 0);
        const lbl = u?.defaultContent || u?.rankName || u?.defaultPattern || (rk > 0 ? `Puesto #${rk} en Ranking TikTok` : '');
        if (rk > 0 || lbl) pushRankUpdate(rs, { source: 'RANK_UPDATE', ownerRank: rk, label: lbl });
      });
    });
  }

  if (WebcastEvent.RANK_TEXT) {
    tiktok.on(WebcastEvent.RANK_TEXT, (d) => {
      const rk = Number(d?.ownerIdxAfterUpdate ?? d?.ownerIdxBeforeUpdate ?? 0);
      const lbl = d?.selfGetBadgeMsg?.defaultPattern || d?.otherGetBadgeMsg?.defaultPattern || (rk > 0 ? `Subió al puesto #${rk}` : '');
      if (rk > 0 || lbl) pushRankUpdate(rs, { source: 'RANK_TEXT', ownerRank: rk, label: lbl });
    });
  }

  if (WebcastEvent.HOURLY_RANK) {
    tiktok.on(WebcastEvent.HOURLY_RANK, (d) => {
      const rk = Number(d?.ownerRank ?? d?.rank ?? 0);
      const lbl = d?.defaultContent || d?.title || (rk > 0 ? `Ranking Diario/Horario #${rk}` : 'Actualización de Ranking Horario');
      pushRankUpdate(rs, { source: 'HOURLY_RANK', ownerRank: rk, label: lbl });
    });
  }

  tiktok.on(ControlEvent.ERROR, (err) => {
    console.error(`[TikShank] Error en @${cleanUser}:`, err?.info || err?.message || err);
  });

  tiktok.on(WebcastEvent.CHAT, (d) => {
    rememberUser(rs, d.user || d);
    const user = parseUserLabel(d.user || d, '@user');
    trackActiveViewer(rs, user, d.user?.isModerator ? 'Moderador' : (d.user?.isSubscriber ? 'Suscriptor' : 'Espectador'));
    emitToRoom('tiktok:chat', { ...barPerson(d),user, text: String(d.content || d.comment || d.text || '').trim().slice(0, 240) });
  });

  tiktok.on(WebcastEvent.GIFT, (d) => {
    rememberUser(rs, d.user || d);
    const user = parseUserLabel(d.user || d, '@user');
    trackActiveViewer(rs, user, 'Donador 🎁');

    const giftId = safeId(d.giftId || d.gift?.id || d.giftDetails?.id || '');
    const giftName = d.giftDetails?.giftName || d.gift?.name || d.giftName || d.extendedGiftInfo?.name || 'Regalo';
    let unitCoins = Number(
      d.giftDetails?.diamondCount ??
      d.gift?.diamondCount ?? d.gift?.diamond_count ??
      d.diamondCount ??
      d.extendedGiftInfo?.diamond_count ??
      0
    );
    if (!unitCoins && giftId && rs.giftPriceById.has(giftId)) unitCoins = rs.giftPriceById.get(giftId);
    if (!unitCoins && rs.giftPriceByName.has(giftName.toLowerCase())) unitCoins = rs.giftPriceByName.get(giftName.toLowerCase());
    if (!unitCoins) unitCoins = 1;

    const repeatCount = Math.max(1, Number(d.repeatCount || 1));
    const repeatEnd = Boolean(d.repeatEnd);
    const giftType = Number(d.giftDetails?.giftType ?? d.gift?.type ?? d.giftType ?? 0);
    const groupId = safeId(d.groupId || (giftType===1 ? '' : d.common?.msgId) || '');

    // Real-time delta coin tracker: counts every coin IMMEDIATELY without double-counting combos!
    const streakKey = `${user}:${giftId || giftName}:${groupId || 's'}`;
    const prevStreak = rs.giftStreaks.get(streakKey);
    let deltaCount = repeatCount;
    if (prevStreak && repeatCount >= prevStreak.count && (Date.now() - prevStreak.ts) < 20000) {
      deltaCount = repeatCount - prevStreak.count;
    }
    rs.giftStreaks.set(streakKey, { count: repeatCount, ts: Date.now() });
    if (repeatEnd || giftType !== 1) rs.giftStreaks.delete(streakKey);

    if (deltaCount > 0) {
      const deltaCoins = unitCoins * deltaCount;
      // Only add deltaCoins to rs.stats.coins if roomInfo hasn't already jumped ahead, preventing double-count!
      rs.stats.coins = Number(rs.stats.coins || 0) + deltaCoins;
      const isEnigmaGift = Boolean(d.user?.enigmaInfo?.isEnigmaMaskOn || d.user?.isEnigma || /^enigma\b/i.test(String(user || '')));
      if (!rs.earnings) rs.earnings = { startedAt: Date.now(), sessionDiamonds: 0, enigmaDiamonds: 0, publicDiamonds: 0, giftEvents: 0, giftsLog: [] };
      rs.earnings.sessionDiamonds += deltaCoins;
      if (isEnigmaGift) rs.earnings.enigmaDiamonds += deltaCoins;
      else rs.earnings.publicDiamonds += deltaCoins;
      rs.earnings.giftEvents += 1;
      rs.earnings.giftsLog.unshift({
        user: isEnigmaGift ? 'Enigma (Anónimo)' : user,
        isEnigma: isEnigmaGift,
        giftName,
        repeatCount: deltaCount,
        diamonds: deltaCoins,
        usd: Number((deltaCoins * USD_PER_DIAMOND).toFixed(3)),
        time: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      });
      if (rs.earnings.giftsLog.length > 200) rs.earnings.giftsLog.pop();
      recordEarningsHistory(rs.username, deltaCoins, isEnigmaGift);
      addDailyCoins(rs.username, 0, Math.max(rs.stats.coins, getSavedTodayDiamonds(rs.username)));
      emitToRoom('tiktok:earnings_update', serializeEarnings(rs));
      rs.topCoins.set(user, (rs.topCoins.get(user) || 0) + deltaCoins);

      if (rs.battle.active && rs.ownerUserId) {
        if (!rs.battle.indivGiftScores) rs.battle.indivGiftScores = new Map();
        rs.battle.indivGiftScores.set(rs.ownerUserId, (rs.battle.indivGiftScores.get(rs.ownerUserId) || 0) + deltaCoins);
        if (!rs.battle.hasLiveArmies && rs.battle.individualHosts.has(rs.ownerUserId)) {
          const oh = rs.battle.individualHosts.get(rs.ownerUserId);
          oh.score = Number(oh.score || 0) + deltaCoins;
        }
      }
      const prev = rs.battle.matchGifters.get(user) || { user, coins: 0, giftsCount: 0, lastGift: '' };
      prev.coins += deltaCoins;
      prev.giftsCount += deltaCount;
      prev.lastGift = `${giftName} ×${repeatCount}`;
      rs.battle.matchGifters.set(user, prev);

      emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
      emitToRoom('tiktok:battle_update', serializeBattle(rs));
    }

    if (giftType !== 1 || repeatEnd) {
      const total = unitCoins * repeatCount;
      rs.battle.throws.unshift({
        user,
        giftName,
        coins: unitCoins,
        repeatCount,
        total,
        time: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      });
      if (rs.battle.throws.length > 40) rs.battle.throws.pop();
      emitToRoom('tiktok:battle_update', serializeBattle(rs));
    }

    noteClip(rs,d,giftName,giftId,unitCoins);
    const giftIcon=giftArt(d.gift?.image,d.gift?.icon,d.giftDetails?.giftImage,d.extendedGiftInfo?.image,
      rs.giftsCatalog?.find(g=>String(g.id)===giftId)?.img);
    if(giftIcon&&giftName&&giftName!=='Regalo'){
      const previous=rs.giftsCatalog.find(g=>giftId&&giftId!=='0'?g.id===giftId:g.name===giftName);
      if(!previous||!previous.img){
        if(previous)previous.img=giftIcon;
        else rs.giftsCatalog.push({id:giftId,name:giftName,coins:unitCoins,img:giftIcon,fromEvent:true});
        emitToRoom('tiktok:gifts_catalog',rs.giftsCatalog);
      }
    }
    const nickname=String(d.user?.nickname||d.user?.nickName||user).slice(0,100);
    const comboKey=giftType===1?streakKey:'';
    const avatar=giftArt(d.user?.avatarThumb,d.user?.avatarMedium,d.user?.avatarLarger,d.user?.profilePictureUrl,d.profilePictureUrl,d.user?.avatar_thumb);
    emitToRoom('tiktok:gift',{...barPerson(d),user,nickname,avatar,giftName,giftId,giftIcon,comboKey,coins:unitCoins,repeatCount,repeatEnd,giftType});
  });

  tiktok.on(WebcastEvent.LIKE, (d) => {
    rememberUser(rs, d.user || d);
    const user = parseUserLabel(d.user || d, '@user');
    const msgId=safeId(d.common?.msgId || d.event?.msgId);
    const ids=rs.likeIds ||= new Set();
    if(msgId && msgId!=='0'){
      if(ids.has(msgId))return;
      ids.add(msgId);
      if(ids.size>4096)ids.delete(ids.values().next().value);
    }
    const likeCount=Math.max(0,Number(d.count??d.likeCount??0)||0);
    const total=Number(d.total||d.totalLikeCount||0);
    rs.stats.likes=total>0?Math.max(rs.stats.likes,total):rs.stats.likes+likeCount;
    const uid=safeId(d.user?.idStr||d.user?.id||d.user?.userId);
    const key=uid && uid!=='0'?uid:(d.user?.displayId||d.user?.uniqueId||user);
    const names=rs.likeNames ||= new Map();
    const old=names.get(key);
    if(old && old!==user){
      rs.topLikes.set(user,(rs.topLikes.get(user)||0)+(rs.topLikes.get(old)||0));
      rs.topLikes.delete(old);
    }
    names.set(key,user);
    if(likeCount && user!=='@user')rs.topLikes.set(user,(rs.topLikes.get(user)||0)+likeCount);
    emitToRoom('tiktok:like',{user,likeCount,totalLikeCount:rs.stats.likes,userLikes:rs.topLikes.get(user)||0});
    if(!rs.likesPending){
      rs.likesPending=setTimeout(()=>{rs.likesPending=null;if(rs.connected)emitToRoom('tiktok:stats_sync',serializeRoomStats(rs))},350);
    }
  });

  function handleFollow(d) {
    rememberUser(rs, d.user || d);
    const user = parseUserLabel(d.user || d, '@user');
    if (!recordSocialOnce(rs, 'follow', user)) return;
    trackActiveViewer(rs, user, 'Seguidor ⭐');
    rs.stats.follows += 1;
    emitToRoom('tiktok:follow', { user });
    emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
  }

  function handleShare(d) {
    rememberUser(rs, d.user || d);
    const user = parseUserLabel(d.user || d, '@user');
    if (!recordSocialOnce(rs, 'share', user)) return;
    const totalShare = Number(d.totalShareCount || d.shareCount || d.common?.shareCount || 0);
    if (totalShare > rs.stats.shares) rs.stats.shares = totalShare;
    else rs.stats.shares += 1;
    emitToRoom('tiktok:share', { user, totalShares: rs.stats.shares });
    emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
  }

  tiktok.on(WebcastEvent.FOLLOW, handleFollow);
  tiktok.on(WebcastEvent.SHARE, handleShare);
  if (WebcastEvent.SOCIAL) {
    tiktok.on(WebcastEvent.SOCIAL, (d) => {
      const dt = String(d.displayType || d.common?.displayText?.key || '').toLowerCase();
      const act = Number(d.action || 0);
      if (dt.includes('share') || act === 3) handleShare(d);
      else if (dt.includes('follow') || act === 1) handleFollow(d);
    });
  }

  tiktok.on(WebcastEvent.MEMBER, (d) => {
    rememberUser(rs, d.user || d);
    const user = parseUserLabel(d.user || d, '@user');
    trackActiveViewer(rs, user, 'Espectador');
    emitToRoom('tiktok:join', { user });
  });

  tiktok.on(WebcastEvent.SUBSCRIBE, (d) => {
    rememberUser(rs, d.user || d);
    const user = parseUserLabel(d.user || d, '@user');
    trackActiveViewer(rs, user, 'Suscriptor 👑');
    rs.stats.subs += 1;
    emitToRoom('tiktok:sub', { user });
    emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
  });

  tiktok.on(WebcastEvent.ROOM_USER, (d) => {
    rs.stats.viewers = Number(d.viewerCount || d.total || d.viewer_count || 0);
    const rawRanks = d.ranks?.length ? d.ranks : Array.isArray(d.ranksList) && d.ranksList.length
      ? d.ranksList
      : (Array.isArray(d.topViewers) ? d.topViewers : []);
    if (rawRanks.length) {
      rs.topViewers = rawRanks.slice(0, 25).map((r, idx) => {
        const uObj = r.user || r;
        rememberUser(rs, uObj);
        const label = parseUserLabel(uObj, 'Espectador');
        const coins = Number(r.coinCount ?? r.coin_count ?? r.score ?? r.fanTicket ?? 0);
        const role = idx === 0 ? 'Top #1 👑' : (idx === 1 ? 'Top #2 🥈' : (idx === 2 ? 'Top #3 🥉' : (coins > 0 ? 'Donador 🎁' : 'En sala')));
        trackActiveViewer(rs, label, role);
        if (coins > 0) {
          const prevC = rs.topCoins.get(label) || 0;
          if (coins > prevC) rs.topCoins.set(label, coins);
        }
        return { rank: Number(r.rank || (idx + 1)), user: label, coins, role };
      });
    }
    emitToRoom('tiktok:viewers', {
      viewerCount: rs.stats.viewers,
      topViewers: buildTopViewersList(rs),
      topCoins: Array.from(rs.topCoins.entries()).map(([user, val]) => ({ user, val })).sort((a, b) => b.val - a.val).slice(0, 15),
      activeViewers: Array.from(rs.activeViewers.entries()).slice(-25).reverse().map(([user, role]) => ({ user, role }))
    });
  });

  function harvestFanTicketEntries(obj, out, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 5) return;
    if (Array.isArray(obj)) {
      obj.forEach((el) => harvestFanTicketEntries(el, out, depth + 1));
      return;
    }
    const uid = safeId(obj.UserId || obj.userId || obj.user_id || obj.anchorId || obj.anchor_id || obj.user?.userId || obj.user?.id || obj.User?.UserId);
    const hasScoreKey = ('MatchTotalScore' in obj) || ('matchTotalScore' in obj) || ('FanTicket' in obj) || ('fanTicket' in obj) || ('fan_ticket' in obj) || ('battleScore' in obj);
    if (uid && hasScoreKey) {
      out.push({ uid, obj });
    }
    Object.values(obj).forEach((v) => {
      if (v && typeof v === 'object') harvestFanTicketEntries(v, out, depth + 1);
    });
  }

  if (WebcastEvent.LINK_MIC_FAN_TICKET_METHOD) {
    tiktok.on(WebcastEvent.LINK_MIC_FAN_TICKET_METHOD, async (d) => {
      deepHarvestUsers(rs, d, 0);
      const found = [];
      harvestFanTicketEntries(d, found, 0);
      if (found.length) {
        let missingName = false;
        found.forEach(({ uid, obj: item }, idx) => {
          rememberUser(rs, item?.user || item?.User || item, uid);
          const hasExplicitMatch = (item?.MatchTotalScore !== undefined || item?.matchTotalScore !== undefined || item?.battleScore !== undefined);
          const matchScore = Number(item?.MatchTotalScore ?? item?.matchTotalScore ?? item?.battleScore ?? 0);
          const rawFanTicket = Number(item?.FanTicket ?? item?.fanTicket ?? item?.fan_ticket ?? item?.score ?? 0);
          const hostCount = Math.max(Object.keys(rs.battle.hostMap || {}).length, rs.battle.individualHosts ? rs.battle.individualHosts.size : 0);
          // In 1v1, LINK_MIC_ARMIES is already individual; only use FanTicket delta in 3+ host (2v2) battles
          if (!hasExplicitMatch && rs.battle.hasLiveArmies && hostCount < 3) return;
          let score = matchScore;
          if (!hasExplicitMatch && score <= 0 && rawFanTicket > 0) {
            if (!rs.battle.fanTicketBaselines) rs.battle.fanTicketBaselines = new Map();
            if (!rs.battle.fanTicketBaselines.has(uid)) {
              rs.battle.fanTicketBaselines.set(uid, rawFanTicket);
            }
            const delta = rawFanTicket - (rs.battle.fanTicketBaselines.get(uid) || 0);
            score = delta >= 0 ? delta : 0;
          }
          const rank = Number(item?.MatchRank ?? item?.matchRank ?? 0);
          const name = resolveHostName(rs, uid, item?.user || item?.User || item, idx);
          if (name.startsWith('Anfitrión #')) missingName = true;
          const prev = rs.battle.individualHosts.get(uid);
          rs.battle.individualHosts.set(uid, {
            id: uid,
            name: (!name.startsWith('Anfitrión #')) ? name : (prev?.name || name),
            score: hasExplicitMatch ? matchScore : Math.max(score, prev?.score || 0),
            hasMatchTotalScore: hasExplicitMatch ? true : Boolean(prev?.hasMatchTotalScore),
            fanTicketDelta: (!hasExplicitMatch && score > 0) ? score : Number(prev?.fanTicketDelta || 0),
            rank: rank || prev?.rank || 0
          });
        });
        if (missingName && (Date.now() - rs.lastRoomRefreshTs) > 15000) {
          rs.lastRoomRefreshTs = Date.now();
          try {
            const fresh = await tiktok.fetchRoomInfo();
            hydrateFromRoomInfo(rs, fresh);
          } catch (_) {}
        }
        emitToRoom('tiktok:battle_update', serializeBattle(rs));
      }
    });
  }

  ['LINK_MESSAGE', 'LINK_LAYER', 'LINK_MIC_METHOD', 'LINK_STATE'].forEach((evName) => {
    if (WebcastEvent[evName]) {
      tiktok.on(WebcastEvent[evName], (d) => {
        deepHarvestUsers(rs, d, 0);
        const found = [];
        harvestFanTicketEntries(d, found, 0);
        if (found.length >= 2) {
          found.forEach(({ uid, obj: item }, idx) => {
            const name = resolveHostName(rs, uid, item?.user || item?.User || item, idx);
            const prev = rs.battle.individualHosts.get(uid);
            const sc = Number(item?.MatchTotalScore ?? item?.matchTotalScore ?? item?.battleScore ?? prev?.score ?? 0);
            rs.battle.individualHosts.set(uid, {
              id: uid,
              name: (!name.startsWith('Anfitrión #')) ? name : (prev?.name || name),
              score: Math.max(sc, prev?.score || 0),
              rank: prev?.rank || 0
            });
          });
          if (rs.battle.active) emitToRoom('tiktok:battle_update', serializeBattle(rs));
        }
      });
    }
  });

  tiktok.on(WebcastEvent.LINK_MIC_BATTLE, (d) => {
    if(d.anchorsInfo || d.teamArmies || d.battleSettings || d.action===4 || d.action===5 || rs.battle.official)updatePK(rs,d,true);
    else parseBattleStart(rs,d);
    ensureAutoCoHostListeners(rs, emitToRoom);
    emitToRoom('tiktok:battle_update', serializeBattle(rs));
  });

  tiktok.on(WebcastEvent.LINK_MIC_ARMIES, async (d) => {
    if(d.armies || d.teamArmies){
      updatePK(rs,d,false);
      emitToRoom('tiktok:battle_update',serializeBattle(rs));
      ensureAutoCoHostListeners(rs,emitToRoom);
      return;
    }
    const res = parseBattleArmies(rs, d);
    if (res && res.updated) {
      if (res.hasUnknownHost && (Date.now() - rs.lastRoomRefreshTs) > 15000) {
        rs.lastRoomRefreshTs = Date.now();
        try {
          const fresh = await tiktok.fetchRoomInfo();
          hydrateFromRoomInfo(rs, fresh);
        } catch (_) {}
      }
      ensureAutoCoHostListeners(rs, emitToRoom);
      emitToRoom('tiktok:battle_update', serializeBattle(rs));
    }
  });

  if (WebcastEvent.LINK_MIC_BATTLE_PUNISH_FINISH) {
    tiktok.on(WebcastEvent.LINK_MIC_BATTLE_PUNISH_FINISH, () => {
      rs.battle.active = false;
      rs.battle.status = 2;
      stopAutoCoHostListeners(rs);
      emitToRoom('tiktok:battle_update', serializeBattle(rs));
    });
  }

  try {
    const st = await tiktok.connect();
    rs.connected = true;
    rs.roomId = st?.roomId || rs.roomId;
    hydrateFromRoomInfo(rs, st?.roomInfo || tiktok.roomInfo);
    try {
      const freshInfo = await tiktok.fetchRoomInfo();
      hydrateFromRoomInfo(rs, freshInfo);
    } catch (_) {}

    emitToRoom('tiktok:status', { connected: true, username: rs.username, roomId: rs.roomId });
    emitToRoom('tiktok:stats_sync', serializeRoomStats(rs));
    emitToRoom('tiktok:battle_update', serializeBattle(rs));

    await loadCatalog(cleanToken,rs,tiktok).catch(()=>{});
  } catch (err) {
    const rawMsg = err?.message || String(err || '');
    console.error(`[TikShank] Falló conexión a @${cleanUser}:`, rawMsg);
    let friendly = rawMsg || 'No se pudo conectar. Verifica que el usuario esté EN VIVO ahora mismo.';
    if (/offline|not live|roomId/i.test(rawMsg)) {
      friendly = `El usuario @${cleanUser} no está EN VIVO en este momento (o su cuenta es privada).`;
    } else if (/sign|euler|401|403|api key/i.test(rawMsg)) {
      friendly = `Error de conexión con TikTok (${rawMsg}).`;
    }
    socket.emit('tiktok:error', { message: friendly });
    disconnectRoom(cleanToken);
  }
}


// ==================== MULTI-SALA 2 vs 2 (HASTA 4 ANFITRIONES INDIVIDUALES) ====================
const EARNINGS_DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const EARNINGS_HISTORY_FILE = path.join(EARNINGS_DATA_DIR, 'earnings-history.json');
const USD_PER_DIAMOND = 0.005;
try { fs.mkdirSync(EARNINGS_DATA_DIR, { recursive: true }); } catch (_) {}

function loadEarningsHistory() {
  try {
    if (!fs.existsSync(EARNINGS_HISTORY_FILE)) return {};
    return JSON.parse(fs.readFileSync(EARNINGS_HISTORY_FILE, 'utf8'));
  } catch (_) {
    return {};
  }
}

let earningsHistory = loadEarningsHistory();
let earningsSaveTimer = null;

function scheduleSaveEarningsHistory() {
  if (earningsSaveTimer) return;
  earningsSaveTimer = setTimeout(() => {
    earningsSaveTimer = null;
    try {
      const tmp = `${EARNINGS_HISTORY_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(earningsHistory, null, 2), 'utf8');
      if(fs.existsSync(EARNINGS_HISTORY_FILE)) fs.copyFileSync(EARNINGS_HISTORY_FILE,EARNINGS_HISTORY_FILE+'.bak');
      fs.renameSync(tmp, EARNINGS_HISTORY_FILE);
    } catch (err) { console.error('Error guardando historial',err.code); }
  }, 1500);
}

function syncEarningsDailyFloor(rawUsername, floorDiamonds) {
  const clean = String(rawUsername || '').replace(/^@+/, '').trim().toLowerCase();
  const floor = Math.max(0, Number(floorDiamonds || 0));
  if (!clean || floor <= 0) return;
  const today = getTodayKey();
  if (!earningsHistory[clean]) {
    earningsHistory[clean] = {
      username: clean,
      totalDiamonds: 0,
      enigmaDiamonds: 0,
      publicDiamonds: 0,
      lastSeen: new Date().toISOString(),
      daily: {}
    };
  }
  const e = earningsHistory[clean];
  if (!e.daily) e.daily = {};
  const prevToday = Number(e.daily[today] || 0);
  if (floor > prevToday) {
    const diff = floor - prevToday;
    e.daily[today] = floor;
    e.totalDiamonds = Math.max(Number(e.totalDiamonds || 0) + diff, floor);
    e.lastSeen = new Date().toISOString();
    scheduleSaveEarningsHistory();
  }
}

function getSavedTodayDiamonds(rawUsername) {
  const clean = String(rawUsername || '').replace(/^@+/, '').trim().toLowerCase();
  if (!clean || !earningsHistory[clean] || !earningsHistory[clean].daily) return 0;
  return Number(earningsHistory[clean].daily[getTodayKey()] || 0);
}

function recordEarningsHistory(rawUsername, diamonds, isEnigma) {
  const clean = String(rawUsername || '').replace(/^@+/, '').trim().toLowerCase();
  if (!clean) return;
  const today = getTodayKey();
  if (!earningsHistory[clean]) {
    earningsHistory[clean] = {
      username: clean,
      totalDiamonds: 0,
      enigmaDiamonds: 0,
      publicDiamonds: 0,
      lastSeen: new Date().toISOString(),
      daily: {}
    };
  }
  const e = earningsHistory[clean];
  if (!e.daily) e.daily = {};
  e.totalDiamonds += diamonds;
  if (isEnigma) e.enigmaDiamonds += diamonds;
  else e.publicDiamonds += diamonds;
  e.lastSeen = new Date().toISOString();
  e.daily[today] = Number(e.daily[today] || 0) + diamonds;
  scheduleSaveEarningsHistory();
}

function serializeEarnings(rs) {
  if (!rs.earnings) {
    rs.earnings = { startedAt: Date.now(), sessionDiamonds: 0, enigmaDiamonds: 0, publicDiamonds: 0, giftEvents: 0, giftsLog: [] };
  }
  const liveDiamonds = Number(rs.stats?.coins || 0);
  const dailyMem = addDailyCoins(rs.username, 0, liveDiamonds);
  const savedToday = getSavedTodayDiamonds(rs.username);
  const todayDiamonds = Math.max(liveDiamonds, dailyMem, savedToday, Number(rs.earnings.sessionDiamonds || 0));
  return {
    username: rs.username,
    startedAt: rs.earnings.startedAt,
    todayDiamonds,
    todayUsd: Number((todayDiamonds * USD_PER_DIAMOND).toFixed(2)),
    liveDiamonds,
    sessionDiamonds: rs.earnings.sessionDiamonds,
    enigmaDiamonds: rs.earnings.enigmaDiamonds,
    publicDiamonds: rs.earnings.publicDiamonds,
    sessionUsd: Number((rs.earnings.sessionDiamonds * USD_PER_DIAMOND).toFixed(2)),
    ownerRank: Number(rs.rankInfo?.ownerRank || 0),
    rankLabel: String(rs.rankInfo?.rankLabel || ''),
    giftEvents: rs.earnings.giftEvents,
    giftsLog: rs.earnings.giftsLog.slice(0, 80)
  };
}

app.get('/api/earnings/history', (_req, res) => {
  const today = getTodayKey();
  const list = Object.values(earningsHistory)
    .map((x) => {
      const todayDiamonds = Number((x.daily && x.daily[today]) || 0);
      return {
        ...x,
        todayDiamonds,
        todayUsd: Number((todayDiamonds * USD_PER_DIAMOND).toFixed(2)),
        totalUsd: Number((Number(x.totalDiamonds || 0) * USD_PER_DIAMOND).toFixed(2))
      };
    })
    .sort((a, b) => new Date(b.lastSeen) - new Date(a.lastSeen));
  res.json(list);
});

app.delete('/api/earnings/history/:username', (req, res) => {
  const clean = String(req.params.username || '').replace(/^@+/, '').trim().toLowerCase();
  if (earningsHistory[clean]) {
    delete earningsHistory[clean];
    scheduleSaveEarningsHistory();
  }
  res.json({ ok: true });
});


const manualRivalConns = new Map(); // token -> { tiktok, username, displayName, connected }

function disconnectManualRival(token) {
  const entry = manualRivalConns.get(token);
  if (!entry) return;
  if (entry.tiktok) {
    try { entry.tiktok.disconnect(); } catch (_) {}
  }
  manualRivalConns.delete(token);
}

io.on('connection', (socket) => {
  const ip = socket.handshake.address || 'unknown';
  let intervalStart=Date.now(),eventCount=0;

  socket.use(([event, data], next) => {
    if(Date.now()-intervalStart>=10000){intervalStart=Date.now();eventCount=0}
    if(++eventCount>150){socket.disconnect(true);return}
    if (!data || typeof data.token !== 'string' || !TOKEN_RE.test(data.token)) return;
    if(event==='room:join' && (!/^tp_[a-z0-9]{9,32}$/i.test(data.token) || (!socket.rooms.has(data.token) && socket.rooms.size>=4))) return;
    if (event !== 'room:join' && !access.valid(socket.request))
      return socket.emit('tiktok:error',{message:'Sesión vencida. Vuelve a entrar.'});
    next();
  });
  socket.on('room:join', ({ token }) => {
    if (TOKEN_RE.test(String(token || ''))) {
      socket.join(String(token));
    }
  });

  socket.on('room:resume', async ({ token, username, secret }) => {
    const cleanToken = TOKEN_RE.test(String(token || '')) ? String(token) : '';
    if (!cleanToken) return;

    socket.join(cleanToken);
    const rs = roomStates.get(cleanToken);
    if (activeConnections.has(cleanToken) && rs && rs.connected) {
      socket.emit('tiktok:status', { connected: true, username: rs.username, roomId: rs.roomId });
      socket.emit('tiktok:stats_sync', serializeRoomStats(rs));
      socket.emit('tiktok:battle_update', serializeBattle(rs));
      if (rs.giftsCatalog.length) socket.emit('tiktok:gifts_catalog', rs.giftsCatalog);
      return;
    }
    const cleanUser = String(username || '').replace(/^@/, '').trim();
    if (USERNAME_RE.test(cleanUser) && allowRequest(ip, 20)) {
      await startTikTokConnection(socket, cleanUser, cleanToken);
    }
  });

  socket.on('overlay:emit', ({ token, secret, payload }) => {
    if (!TOKEN_RE.test(String(token || '')) || !payload) return;
    io.to(token).emit('overlay:event', payload);
  });

  socket.on('tiktok:connect', async ({ username, token, secret }) => {
    if (!allowRequest(ip, 25)) {
      return socket.emit('tiktok:error', { message: 'Límite de intentos alcanzado. Espera 1 minuto.' });
    }
    const cleanUser = String(username || '').replace(/^@/, '').trim();
    const cleanToken = TOKEN_RE.test(String(token || '')) ? String(token) : 'tp_default';
    if (!USERNAME_RE.test(cleanUser)) {
      return socket.emit('tiktok:error', { message: 'Usuario inválido. Escribe tu @usuario de TikTok sin espacios.' });
    }
    if (!activeConnections.has(cleanToken) && activeConnections.size >= MAX_ACTIVE_ROOMS) {
      return socket.emit('tiktok:error', { message: 'Límite máximo de salas activas alcanzado.' });
    }
    await startTikTokConnection(socket, cleanUser, cleanToken);
  });


  socket.on('rival:connect', async ({ username, token, secret }) => {
    if (!allowRequest(ip, 25)) {
      return socket.emit('tiktok:rival_status', { connected: false, error: 'Demasiados intentos. Espera un momento.' });
    }
    const cleanUser = String(username || '').replace(/^@/, '').trim();
    const cleanToken = TOKEN_RE.test(String(token || '')) ? String(token) : 'tp_default';
    if (!USERNAME_RE.test(cleanUser)) {
      return socket.emit('tiktok:rival_status', { connected: false, error: 'Usuario del rival inválido.' });
    }
    socket.join(cleanToken);
    const existing=manualRivalConns.get(cleanToken);
    if(existing?.connected && existing.username.toLowerCase()==='@'+cleanUser.toLowerCase()){
      socket.emit('tiktok:rival_status',{connected:true,username:existing.username,displayName:existing.displayName});return;
    }
    disconnectManualRival(cleanToken);

    const options = { enableExtendedGiftInfo: false, fetchRoomInfoOnConnect: true };
    if (process.env.EULER_API_KEY) options.signApiKey = process.env.EULER_API_KEY.trim();
    let conn;
    try{conn=new TikTokLiveConnection(cleanUser,options)}
    catch{return socket.emit('tiktok:rival_status',{error:'Revisa el usuario del rival'})}
    const entry = { tiktok: conn, username: '@' + cleanUser, displayName: '@' + cleanUser, connected: false };
    manualRivalConns.set(cleanToken, entry);
    conn.on('error',()=>{if(manualRivalConns.get(cleanToken)===entry)socket.emit('tiktok:rival_status',{error:'No se pudo leer el LIVE del rival. Revisa su usuario y vuelve a conectar.'})});

    io.to(cleanToken).emit('tiktok:rival_status', { connected: false, connecting: true, username: '@' + cleanUser, displayName: '@' + cleanUser });

    conn.on(WebcastEvent.CHAT, (d) => {
      if(manualRivalConns.get(cleanToken)!==entry)return;
      const chatUser = parseUserLabel(d.user || d, '@user');
      const text = String(d.content || d.comment || d.text || '').trim().slice(0, 240);
      if (!text) return;
      io.to(cleanToken).emit('tiktok:rival_chat', {
        user: chatUser,
        text,
        rivalName: entry.displayName,
        rivalUsername: cleanUser,
        time: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      });
    });

    conn.on(ControlEvent.DISCONNECTED, () => {
      if(manualRivalConns.get(cleanToken)!==entry)return;
      entry.connected = false;
      io.to(cleanToken).emit('tiktok:rival_status', { connected: false, username: entry.username, displayName: entry.displayName });
    });

    try {
      const st = await conn.connect();
      if(manualRivalConns.get(cleanToken)!==entry){conn.disconnect();return}
      entry.connected = true;
      const rInfo = st?.roomInfo?.data || st?.roomInfo || conn.roomInfo?.data || conn.roomInfo;
      if (rInfo?.owner) {
        entry.displayName = rInfo.owner.nickname || rInfo.owner.nickName || entry.username;
      }
      io.to(cleanToken).emit('tiktok:rival_status', { connected: true, auto: false, username: entry.username, displayName: entry.displayName });
    } catch (err) {
      if(manualRivalConns.get(cleanToken)!==entry)return;
      disconnectManualRival(cleanToken);
      const msg = `No se pudo conectar al chat de @${cleanUser}. Comprueba que su LIVE esté activo y sea público.`;
      io.to(cleanToken).emit('tiktok:rival_status', { connected: false, username: '@' + cleanUser, error: msg });
    }
  });

  socket.on('rival:disconnect', ({ token, secret }) => {
    const cleanToken = String(token || '');
    if (TOKEN_RE.test(cleanToken)) {
      disconnectManualRival(cleanToken);
      io.to(cleanToken).emit('tiktok:rival_status', { connected: false, username: '' });
    }
  });

  socket.on('tiktok:disconnect', ({ token, secret }) => {
    const cleanToken = String(token || '');
    if (TOKEN_RE.test(cleanToken)) {
      disconnectRoom(cleanToken);
      disconnectManualRival(cleanToken);
      roomStates.delete(cleanToken);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, HOST, () => {
  console.log(`TikShank LIVE corriendo en http://${HOST}:${PORT} | EulerKey: ${Boolean(process.env.EULER_API_KEY)} | PanelSecret: ${Boolean(PANEL_SECRET)}`);
});
