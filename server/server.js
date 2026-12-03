#!/usr/bin/env node
/*
 * ScareBooth — local horror photobooth server.
 * Zero npm dependencies: only Node.js built-ins (Node 18+).
 *
 *   /display     PC monitor (live camera, countdowns, scare, capture)
 *   /controller  iPad guest controller
 *   /admin       Operator console (PC only by default)
 */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const https = require('https');
const { Lights } = require('./lights');
const { Wiz } = require('./wiz');
const IS_WIN = process.platform === 'win32';
const PRINT_MOCK = process.env.SCAREBOOTH_PRINT_MOCK === '1'; // testing without a printer

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.SCAREBOOTH_DATA || path.join(ROOT, 'data'));
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const SCARES_DIR = path.join(DATA_DIR, 'scares');
const SOUNDS_DIR = path.join(DATA_DIR, 'sounds');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const PORT = parseInt(process.env.PORT || '8080', 10);
const ALLOW_REMOTE_ADMIN = process.env.SCAREBOOTH_ALLOW_REMOTE_ADMIN === '1';
const ADMIN_TOKEN = String(process.env.SCAREBOOTH_ADMIN_TOKEN || process.env.SCAREBOOTH_ADMIN_PIN || '').trim();
const REMOTE_ADMIN_ENABLED = ALLOW_REMOTE_ADMIN && ADMIN_TOKEN.length > 0;
const REMOTE_ADMIN_TUNNEL_ENABLED = REMOTE_ADMIN_ENABLED && ['1', 'true', 'yes', 'on'].includes(String(process.env.SCAREBOOTH_REMOTE_ADMIN_TUNNEL || '').trim().toLowerCase());
const adminTunnel = { status: REMOTE_ADMIN_TUNNEL_ENABLED ? 'starting' : 'off', url: null, message: '', proc: null, restarts: 0, timer: null };

for (const d of [DATA_DIR, SESSIONS_DIR, SCARES_DIR, SOUNDS_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
const LOG_FILE = path.join(DATA_DIR, 'scarebooth.log');
function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  console.log(line);
  fs.appendFile(LOG_FILE, line + '\n', () => {});
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
const BUILTIN_SCARES = [
  { id: 'builtin/pale-lady.svg', name: 'The Pale Lady (built-in, transparent image)', url: '/assets/scares/pale-lady.svg', kind: 'image', builtin: true },
  { id: 'builtin/pale-lady-greenscreen.mp4', name: 'Pale Lady lunge (built-in green-screen MP4 — chroma key test)', url: '/assets/scares/pale-lady-greenscreen.mp4', kind: 'video', builtin: true },
  { id: 'builtin/pale-lady-alpha.webm', name: 'Pale Lady lunge (built-in transparent WebM)', url: '/assets/scares/pale-lady-alpha.webm', kind: 'video', builtin: true },
  { id: 'builtin/till-death-scare.mp4', name: 'Till Death Do Us Part scare (the booth’s own clip)', url: '/assets/scares/till-death-scare.mp4', kind: 'video', builtin: true },
  { id: 'builtin/booth-scare.mp4', name: 'Booth scare (“Trythisone”, the event clip)', url: '/assets/scares/booth-scare.mp4', kind: 'video', builtin: true },
];

function defaultProfile(id) {
  const green = /greenscreen/i.test(id || '');
  return {
    placement: { x: 0.5, y: 0.56, scale: 0.95, flip: false },
    chroma: { enabled: green, color: '#00ff00', similarity: 0.30, smoothness: 0.10, spill: 0.55 },
    edgeFeather: 0.0,
    entrance: /\.(mp4|webm|m4v|mov)$/i.test(id || '') ? 'none' : 'lunge', // none | lunge | fade | rise
    holdSec: 2.6,           // images: how long the scare stays up
    fadeOutMs: 400,
    maxVideoSec: 8,         // videos: safety cap
  };
}

// Text that each theme brings with it. Switching theme swaps any of these the operator hasn't customised.
const THEME_PRESETS = {
  romance: {
    prompts: [
      'Who said “I love you” first? Tell us the story!',
      'What was your very first date?',
      'What’s one little thing your partner does that you adore?',
      'Do you promise to love each other… till death do you part?',
    ],
    title: 'Till Death Do Us Part',
    footer: 'Love you to death ♥',
    // five questions: the first is a warm-up with no photo, the next four each end in a photo (the last one: the scare)
    questions: {
      en: [
        'First, tell us your names — and how did you two meet?',
        'Who said “I love you” first? Tell us the story!',
        'What was your very first date?',
        'What’s one little thing your partner does that you adore?',
        'Do you promise to love each other… till death do you part?',
      ],
      zh: [
        '先来介绍一下你们的名字——你们是怎么认识的？',
        '谁先说“我爱你”的？跟我们说说当时的故事吧！',
        '你们第一次约会是去哪里？',
        '对方做的哪一件小事最让你心动？',
        '你们愿意相爱一生……直到死亡将你们分开吗？',
      ],
    },
    instructions: {
      en: '# Welcome to the Couple’s Photo Booth!\nTo get the best out of your session, follow these quick steps:\n1. You’ll see 5 relationship questions pop up on screen. Answer them out loud to test your chemistry and see who really knows who best!\n2. After each question, look up at the camera above. A 3-2-1 countdown will begin before each snap.\n3. Once your final photo is taken, head outside to the print table to pick up your complimentary photo strip!\n! ANSWER OUT LOUD!\n[ TAP THE IPAD TO START ]',
      zh: '# 欢迎来到情侣拍照亭！\n为了让你们玩得尽兴，请按照以下简单步骤：\n1. 屏幕上会出现 5 个关于你们感情的问题。请大声回答，测试你们的默契，看看谁才是最懂对方的人！\n2. 每个问题之后，请抬头看上方的相机。每次拍照前都会有 3-2-1 倒数。\n3. 拍完最后一张照片后，请到外面的打印台领取你们的免费照片条！\n! 大声回答！\n[ 点击 iPad 开始 ]',
    },
  },
  horror: {
    prompts: [
      'What is your biggest fear?',
      'Who would survive longer in a horror movie — and why?',
      'Who screams louder: you or your partner?',
      'Do you promise to stay together… no matter what happens next?',
    ],
    title: 'ScareBooth',
    footer: 'I survived the ScareBooth',
    questions: {
      en: [
        'Introduce yourselves — who are today’s brave souls?',
        'What is your biggest fear?',
        'Who would survive longer in a horror movie — and why?',
        'Who screams louder: you or your partner?',
        'Do you promise to stay together… no matter what happens next?',
      ],
      zh: [
        '先自我介绍一下——今天的勇士是谁？',
        '你最害怕的是什么？',
        '在恐怖片里，谁能活得更久？为什么？',
        '谁的尖叫声更大：你还是你的另一半？',
        '无论接下来发生什么，你们都愿意不离不弃吗？',
      ],
    },
    instructions: {
      en: 'Stand together in front of the screen and look at it.\nFive questions will appear at the top of the screen — answer each one out loud.\nAfter each question from the second one, a countdown starts: get ready to pose!\nWe take four photos in total. Your photo strip prints for you, and you can download it with the QR code.',
      zh: '一起站在屏幕前，看着大屏幕。\n屏幕上方会出现五个问题，请大声回答。\n从第二个问题开始，回答后会有倒数——准备好摆姿势！\n一共拍四张照片。照片条会自动打印，也可以扫描二维码下载。',
    },
  },
};
// Earlier versions used pose prompts; they're upgraded to the question presets if unchanged.
const OLD_POSE_PROMPTS = {
  romance: ['Look lovingly into each other’s eyes.', 'Make a heart together with your hands.', 'Steal a sweet kiss — a cheek kiss counts!', 'Final photo: hold each other close… forever and ever.'],
  horror: ['Strike your most elegant haunted-portrait pose.', 'Look terrified — something is right behind you.', 'Act completely unbothered. Nothing scares you.', 'Final shot: your bravest group pose. Stay very still…'],
};
function applyThemePresets(target, fromTheme, toTheme) {
  const from = THEME_PRESETS[fromTheme], to = THEME_PRESETS[toTheme];
  if (!from || !to || fromTheme === toTheme) return;
  target.prompts = (target.prompts || []).map((p, i) => (p === from.prompts[i] ? to.prompts[i] : p));
  if (target.questions) for (const lang of ['en', 'zh']) {
    if (Array.isArray(target.questions[lang])) target.questions[lang] = target.questions[lang].map((q, i) => (q === from.questions[lang][i] ? to.questions[lang][i] : q));
  }
  if (target.instructions) for (const lang of ['en', 'zh']) {
    if (target.instructions[lang] === from.instructions[lang]) target.instructions[lang] = to.instructions[lang];
  }
  if (target.strip.title === from.title) target.strip.title = to.title;
  if (target.strip.footer === from.footer) target.strip.footer = to.footer;
}

const DEFAULT_SETTINGS = {
  version: 1,
  camera: { deviceId: '', label: '', resolution: '1080p', mirrorPreview: true, mirrorSaved: false, demoMode: false, fit: 'cover', portraitLayout: 'window', rotation: 90 },
  sound: { volume: 0.85, useVideoAudio: true, sting: 'builtin', scareVolume: 1 }, // scareVolume: jump-scare sound, 1 = 100 %
  // background music: starts after Start, loops, stops the moment the scare hits
  music: { enabled: false, track: 'builtin', volume: 0.35, duckCountdown: true, duckLevel: 0,
    // % of the music volume at each stage: waiting, instructions, questions 1–5, after the scare (QR screen)
    levels: { idle: 100, intro: 15, q1: 15, q2: 10, q3: 10, q4: 5, q5: 0, after: 100 } },
  theme: { name: 'romance' },
  // the booth's own questions (saved from the event setup, v12)
  questions: {
    en: ["How long have you been together?", "When is your anniversary?", "What was your last argument about?", "Could you forgive your partner if they cheated?", "Will you always love the person standing beside you?"],
    zh: ["你们在一起多久了？", "你们的纪念日是几月几号？", "你们上一次吵架是因为什么？", "如果你的另一半出轨了，你会原谅他/她吗？", "你会一直爱着站在你身边的这个人吗？"],
  },
  instructions: { ...THEME_PRESETS.romance.instructions },
  timing: {
    answerSec: 6, countdownSec: 3, // fallbacks; each question has its own time below
    answerSecs: [15, 15, 30, 30, 30], countdownSecs: [3, 3, 3, 3, 3], // per question (5): time to answer, then countdown (none on question 1)
    introTimeoutSec: 90, // instructions screen: back to the start if nobody presses Start
    shotBurstCount: 8, preFlashMs: 250, flashMs: 700, postFlashMs: 300, // photos 1–3: frames before/during/after the screen flash
    scareAtMinSec: 1.2, scareAtMaxSec: 2.6, scareBlackoutMs: 0, // final photo: scare strikes this many seconds into its countdown (random in range)
    scareOnNumber: 2, scareIntoNumberMs: 300, // …or on a countdown number: 2 = while “2” shows (0 = use the random range)
    burstCount: 10, burstDurationSec: 3, burstStartMs: 300, chooseTimeoutSec: 45, // scare photos: start 0.3 s after the scare appears (reactions take a moment)
    shutterFlash: false, flashColor: 'black', doneTimeoutSec: 120, inactivityTimeoutSec: 180,
    recordAfterScanSec: 3, // the session video keeps going this long after the guests open the QR link
    preferReaction: 4,     // jump-scare photo: use this reaction shot (1–10) if it is sharp and shows everyone (0 = fully automatic)
  },
  flow: { chooseOnIpad: false, showWarning: false, linkFirstTwo: true, askQueueNo: true }, // askQueueNo: guests enter their queue # on the iPad before starting
  record: { enabled: true, audio: true, micId: '', micLabel: '', videoKbps: 4000, size: '720p', keepCandidates: true },
  lights: {
    enabled: true, port: 'auto', ledCount: 60, stripBrightness: 180, roomLevel: 255, flashLevel: 255, relayMode: 'room', relayInvert: true,
    idleColor: '#ff4f8b', sessionColor: '#ffb3c9', scareColor: '#ff0000',
    neonIdle: 'white', neonSession: 'white', neonScare: 'red', neonInvR: true, neonInvG: false, neonInvB: true, flashInvert: false, // RGB neon on relays (pins 7/4/8)
    flashMode: 'steady', flashOnPhotos: false, scareFlashExtraMs: 400, revertDelayMs: 300, scareFlashDelayMs: 1500,
    neonScareDelayMs: 500, scareHoldMs: 7000, // neon turns red this long after the scare; neon + bulb stay red this much longer
  },
  wiz: { enabled: true, bulbs: '', brightness: 80, idleColor: '#ff4f8b', sessionColor: '#ffc9a8', scareColor: '#ff0000',
    idleMode: 'white', idleTemp: 6500, sessionMode: 'white', sessionTemp: 6500, scareBrightness: 100, scareDelayMs: 500 }, // 'white' = the bulb's own white LEDs (no purple tint)
  share: { enabled: true, mode: 'auto', customUrl: '', host: '', wifiSsid: '', wifiPassword: '', wifiSecurity: 'WPA' },
  print: { enabled: true, askGuests: false, maxCopies: 4, layout: '4x6-double', stripsPerPrint: 2, timeoutCopies: 1, method: 'direct', printerName: '',
    offsetXmm: 0, offsetYmm: 0, scalePct: 100, safeMm: 2.5,
    leftXmm: 0, leftYmm: 0, leftScalePct: 100, rightXmm: 0, rightYmm: 0, rightScalePct: 100 }, // each strip on its own // print position fine-tuning: + moves right / down (mm); size in %
  scares: { active: 'builtin/booth-scare.mp4', profiles: { 'builtin/booth-scare.mp4': {"placement": {"x": 0.498, "y": 0.501, "scale": 1.013, "flip": false}, "chroma": {"enabled": false, "color": "#00ff00", "similarity": 0.3, "smoothness": 0.1, "spill": 0.55}, "edgeFeather": 0, "entrance": "none", "holdSec": 2.6, "fadeOutMs": 400, "maxVideoSec": 8}, 'builtin/till-death-scare.mp4': {"placement": {"x": 0.498, "y": 0.501, "scale": 1.022, "flip": false}, "chroma": {"enabled": false, "color": "#00ff00", "similarity": 0.3, "smoothness": 0.1, "spill": 0.55}, "edgeFeather": 0, "entrance": "none", "holdSec": 2.6, "fadeOutMs": 400, "maxVideoSec": 8} } },
  strip: { title: THEME_PRESETS.romance.title, footer: THEME_PRESETS.romance.footer, showDate: true, bottomLogo: true, style: 'template', jpegQuality: 0.92 },
  warning: {
    text: 'This booth contains sudden frightening images and loud sounds. It is not recommended for anyone with heart conditions, anxiety, or sensitivity to sudden noise or startling visuals. Photos are stored on this computer only.',
  },
};

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function deepMerge(base, over) {
  if (!isObj(base)) return over === undefined ? base : over;
  const out = { ...base };
  if (!isObj(over)) return out;
  for (const k of Object.keys(over)) {
    if (isObj(base[k]) && isObj(over[k])) out[k] = deepMerge(base[k], over[k]);
    else if (over[k] !== undefined) out[k] = over[k];
  }
  return out;
}
const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const str = (v, max, d = '') => (typeof v === 'string' ? v.slice(0, max) : d);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);

function sanitizeProfile(p, id) {
  const d = defaultProfile(id);
  p = deepMerge(d, p || {});
  return {
    placement: {
      x: clamp(p.placement.x, -0.5, 1.5, d.placement.x),
      y: clamp(p.placement.y, -0.5, 1.5, d.placement.y),
      scale: clamp(p.placement.scale, 0.05, 3, d.placement.scale),
      flip: bool(p.placement.flip, false),
    },
    chroma: {
      enabled: bool(p.chroma.enabled, d.chroma.enabled),
      color: /^#[0-9a-f]{6}$/i.test(p.chroma.color) ? p.chroma.color : d.chroma.color,
      similarity: clamp(p.chroma.similarity, 0, 1, d.chroma.similarity),
      smoothness: clamp(p.chroma.smoothness, 0, 1, d.chroma.smoothness),
      spill: clamp(p.chroma.spill, 0, 1, d.chroma.spill),
    },
    edgeFeather: clamp(p.edgeFeather, 0, 0.5, 0),
    entrance: ['none', 'lunge', 'fade', 'rise'].includes(p.entrance) ? p.entrance : d.entrance,
    holdSec: clamp(p.holdSec, 0.5, 15, d.holdSec),
    fadeOutMs: clamp(p.fadeOutMs, 0, 3000, d.fadeOutMs),
    maxVideoSec: clamp(p.maxVideoSec, 1, 30, d.maxVideoSec),
  };
}

function sanitizeSettings(s) {
  const m = deepMerge(DEFAULT_SETTINGS, s || {});
  const t = m.timing;
  const out = {
    version: 18,
    theme: { name: m.theme.name === 'horror' ? 'horror' : 'romance' },
    camera: {
      deviceId: str(m.camera.deviceId, 300), label: str(m.camera.label, 300),
      resolution: ['720p', '1080p', '4k'].includes(m.camera.resolution) ? m.camera.resolution : '1080p',
      mirrorPreview: bool(m.camera.mirrorPreview, true), mirrorSaved: bool(m.camera.mirrorSaved, false),
      demoMode: bool(m.camera.demoMode, false), fit: m.camera.fit === 'contain' ? 'contain' : 'cover',
      portraitLayout: m.camera.portraitLayout === 'fill' ? 'fill' : 'window',
      rotation: [0, 90, 180, 270].includes(+m.camera.rotation) ? +m.camera.rotation : 0,
    },
    sound: {
      volume: clamp(m.sound.volume, 0, 1, 0.85), useVideoAudio: bool(m.sound.useVideoAudio, true),
      sting: str(m.sound.sting, 300, 'builtin') || 'builtin',
      scareVolume: Math.round(clamp(m.sound.scareVolume, 0, 2, 1) * 100) / 100,
    },
    music: {
      enabled: bool((m.music || {}).enabled, false),
      track: str((m.music || {}).track, 300, 'builtin') || 'builtin',
      volume: clamp((m.music || {}).volume, 0, 1, 0.35),
      levels: Object.fromEntries(Object.entries({ idle: 100, intro: 15, q1: 15, q2: 10, q3: 10, q4: 5, q5: 0, after: 100 })
        .map(([k, d]) => [k, Math.round(clamp(((m.music || {}).levels || {})[k], 0, 100, d))])),
      duckCountdown: bool((m.music || {}).duckCountdown, true),
      duckLevel: clamp((m.music || {}).duckLevel, 0, 1, 0),
    },
    // five questions in English and Chinese; older settings had four English ones (now questions 2–5)
    questions: (() => {
      const q = m.questions || {}, old = Array.isArray(m.prompts) && !(s && s.questions) ? m.prompts : null;
      const en = old ? [DEFAULT_SETTINGS.questions.en[0], ...old] : q.en || [];
      return {
        en: [0, 1, 2, 3, 4].map(i => str(en[i], 240, DEFAULT_SETTINGS.questions.en[i])),
        zh: [0, 1, 2, 3, 4].map(i => str((q.zh || [])[i], 240, DEFAULT_SETTINGS.questions.zh[i])),
      };
    })(),
    instructions: {
      en: str((m.instructions || {}).en, 1200, DEFAULT_SETTINGS.instructions.en),
      zh: str((m.instructions || {}).zh, 1200, DEFAULT_SETTINGS.instructions.zh),
    },
    timing: {
      poseLeadSec: clamp(t.poseLeadSec, 0, 15, 3),
      answerSec: clamp(t.answerSec, 0, 60, 6),
      shotBurstCount: Math.round(clamp(t.shotBurstCount, 1, 20, 8)),
      preFlashMs: Math.round(clamp(t.preFlashMs, 0, 2000, 250)),
      flashMs: Math.round(clamp(t.flashMs, 100, 3000, 700)),
      postFlashMs: Math.round(clamp(t.postFlashMs, 0, 2000, 300)),
      countdownSec: Math.round(clamp(t.countdownSec, 1, 10, 3)),
      // per question; older settings without them take the single answer/countdown time for all four
      // per question (5). Older settings had 4 (the photo questions): they become questions 2–5.
      answerSecs: (() => { const a = t.answerSecs || []; const v = a.length === 4 ? [8, ...a] : a; return [0, 1, 2, 3, 4].map(i => clamp(v[i], 0, 60, i ? clamp(t.answerSec, 0, 60, 6) : 8)); })(),
      countdownSecs: (() => { const a = t.countdownSecs || []; const v = a.length === 4 ? [3, ...a] : a; return [0, 1, 2, 3, 4].map(i => Math.round(clamp(v[i], 1, 10, Math.round(clamp(t.countdownSec, 1, 10, 3))))); })(),
      introTimeoutSec: Math.round(clamp(t.introTimeoutSec, 15, 600, 90)),
      scareAtMinSec: clamp(t.scareAtMinSec, 0, 20, 1.2),
      scareAtMaxSec: clamp(t.scareAtMaxSec, 0, 20, 2.6),
      scareBlackoutMs: clamp(t.scareBlackoutMs, 0, 1500, 0),
      scareOnNumber: Math.round(clamp(t.scareOnNumber, 0, 10, 2)), scareIntoNumberMs: Math.round(clamp(t.scareIntoNumberMs, 0, 999, 300)),
      burstCount: Math.round(clamp(t.burstCount, 2, 40, 6)),
      chooseTimeoutSec: Math.round(clamp(t.chooseTimeoutSec, 10, 600, 45)),
      burstDurationSec: clamp(t.burstDurationSec, 0.5, 10, 3),
      burstStartMs: Math.round(clamp(t.burstStartMs, 0, 3000, 300)),
      recordAfterScanSec: Math.round(clamp(t.recordAfterScanSec, 0, 30, 3)),
      preferReaction: Math.round(clamp(t.preferReaction, 0, 20, 4)),
      shutterFlash: bool(t.shutterFlash, true),
      flashColor: t.flashColor === 'white' ? 'white' : 'black',
      doneTimeoutSec: Math.round(clamp(t.doneTimeoutSec, 5, 1800, 25)),
      inactivityTimeoutSec: Math.round(clamp(t.inactivityTimeoutSec, 30, 3600, 180)),
    },
    flow: { chooseOnIpad: bool(m.flow.chooseOnIpad, false), showWarning: bool(m.flow.showWarning, false), linkFirstTwo: bool(m.flow.linkFirstTwo, true), askQueueNo: bool(m.flow.askQueueNumber ?? m.flow.askQueueNo, true), askQueueNumber: bool(m.flow.askQueueNumber ?? m.flow.askQueueNo, true) },
    record: {
      enabled: bool(m.record.enabled, true), audio: bool(m.record.audio, true),
      micId: str(m.record.micId, 300), micLabel: str(m.record.micLabel, 300),
      videoKbps: Math.round(clamp(m.record.videoKbps, 500, 20000, 4000)), size: m.record.size === 'full' ? 'full' : '720p', keepCandidates: bool(m.record.keepCandidates, true),
    },
    lights: (() => {
      const L = m.lights, col = (v, d) => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : d);
      return {
        enabled: bool(L.enabled, false), port: /^(auto|simulator|COM\d{1,3})$/i.test(L.port || '') ? L.port : 'auto',
        ledCount: Math.round(clamp(L.ledCount, 1, 600, 60)), stripBrightness: Math.round(clamp(L.stripBrightness, 0, 255, 180)),
        roomLevel: Math.round(clamp(L.roomLevel, 0, 255, 255)), flashLevel: Math.round(clamp(L.flashLevel, 0, 255, 255)),
        relayMode: L.relayMode === 'scare' ? 'scare' : 'room', relayInvert: bool(L.relayInvert, false),
        idleColor: col(L.idleColor, '#ff4f8b'), sessionColor: col(L.sessionColor, '#ffb3c9'), scareColor: col(L.scareColor, '#ff0000'),
        ...(() => { const ok = ['off', 'red', 'green', 'blue', 'yellow', 'cyan', 'magenta', 'white']; const c = (v, d) => (ok.includes(v) ? v : d);
          return { neonIdle: c(L.neonIdle, 'white'), neonSession: c(L.neonSession, 'white'), neonScare: c(L.neonScare, 'red'),
            neonInvR: bool(L.neonInvR, true), neonInvG: bool(L.neonInvG, false), neonInvB: bool(L.neonInvB, true), flashInvert: bool(L.flashInvert, false) }; })(),
        flashMode: L.flashMode === 'flash' ? 'flash' : 'steady', flashOnPhotos: bool(L.flashOnPhotos, false), scareFlashExtraMs: Math.round(clamp(L.scareFlashExtraMs, 0, 5000, 400)), scareFlashDelayMs: Math.round(clamp(L.scareFlashDelayMs, 0, 5000, 1500)),
        neonScareDelayMs: Math.round(clamp(L.neonScareDelayMs, 0, 5000, 500)), scareHoldMs: Math.round(clamp(L.scareHoldMs, 0, 30000, 7000)),
        revertDelayMs: Math.round(clamp(L.revertDelayMs, 0, 10000, 300)),
      };
    })(),
    wiz: (() => {
      const W = m.wiz || {}, col = (v, d) => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : d);
      return {
        enabled: bool(W.enabled, false), bulbs: String(W.bulbs || '').replace(/[^\d., ]/g, '').slice(0, 200),
        brightness: Math.round(clamp(W.brightness, 10, 100, 80)),
        idleColor: col(W.idleColor, '#ff4f8b'), sessionColor: col(W.sessionColor, '#ffc9a8'), scareColor: col(W.scareColor, '#ff0000'),
        idleMode: W.idleMode === 'color' ? 'color' : 'white', sessionMode: W.sessionMode === 'color' ? 'color' : 'white',
        scareBrightness: Math.round(clamp(W.scareBrightness, 10, 100, 100)),
        scareDelayMs: Math.round(clamp(W.scareDelayMs, 0, 5000, 500)),
        idleTemp: Math.round(clamp(W.idleTemp, 2200, 6500, 3500) / 100) * 100, sessionTemp: Math.round(clamp(W.sessionTemp, 2200, 6500, 2700) / 100) * 100,
      };
    })(),
    share: {
      enabled: bool(m.share.enabled, true),
      mode: m.share.mode === 'wifi' ? 'wifi' : 'auto',
      customUrl: /^https:\/\/[\w.-]+(:\d+)?\/?$/i.test(m.share.customUrl || '') ? String(m.share.customUrl).replace(/\/$/, '') : '',
      host: /^[\w.:-]{0,100}$/.test(m.share.host || '') ? (m.share.host || '') : '',
      wifiSsid: str(m.share.wifiSsid, 64), wifiPassword: str(m.share.wifiPassword, 64),
      wifiSecurity: ['WPA', 'WEP', 'nopass'].includes(m.share.wifiSecurity) ? m.share.wifiSecurity : 'WPA',
    },
    print: {
      enabled: bool(m.print.enabled, false), maxCopies: Math.round(clamp(m.print.maxCopies, 1, 10, 4)),
      layout: ['4x6-double', '4x6-single', '2x6'].includes(m.print.layout) ? m.print.layout : '4x6-double',
      stripsPerPrint: Number(m.print.stripsPerPrint) === 1 ? 1 : 2,
      askGuests: bool(m.print.askGuests, false),
      timeoutCopies: Math.round(clamp(m.print.timeoutCopies, 0, 10, 1)),
      method: m.print.method === 'browser' ? 'browser' : 'direct',
      printerName: str(m.print.printerName, 200),
      offsetXmm: Math.round(clamp(m.print.offsetXmm, -15, 15, 0) * 2) / 2, offsetYmm: Math.round(clamp(m.print.offsetYmm, -15, 15, 0) * 2) / 2,
      scalePct: Math.round(clamp(m.print.scalePct, 85, 110, 100) * 2) / 2,
      safeMm: Math.round(clamp(m.print.safeMm, 0, 6, 2.5) * 2) / 2,
      ...Object.fromEntries(['left', 'right'].flatMap(k => [
        [k + 'Xmm', Math.round(clamp(m.print[k + 'Xmm'], -10, 10, 0) * 4) / 4],
        [k + 'Ymm', Math.round(clamp(m.print[k + 'Ymm'], -10, 10, 0) * 4) / 4],
        [k + 'ScalePct', Math.round(clamp(m.print[k + 'ScalePct'], 90, 105, 100) * 2) / 2]])),
    },
    scares: { active: str(m.scares.active, 300, 'builtin/booth-scare.mp4'), profiles: {} },
    strip: {
      title: str(m.strip.title, 40, 'Till Death Do Us Part'), footer: str(m.strip.footer, 80, ''),
      showDate: bool(m.strip.showDate, true), bottomLogo: bool(m.strip.bottomLogo, true), style: ['template', 'theme', 'romance', 'dark'].includes(m.strip.style) ? m.strip.style : 'template', jpegQuality: clamp(m.strip.jpegQuality, 0.6, 1, 0.92),
    },
    warning: { text: str(m.warning.text, 800, DEFAULT_SETTINGS.warning.text) },
  };
  if (out.print.timeoutCopies > out.print.maxCopies) out.print.timeoutCopies = out.print.maxCopies;
  if (out.timing.scareAtMaxSec < out.timing.scareAtMinSec) out.timing.scareAtMaxSec = out.timing.scareAtMinSec;
  const profiles = isObj(m.scares.profiles) ? m.scares.profiles : {};
  for (const id of Object.keys(profiles).slice(0, 200)) out.scares.profiles[id] = sanitizeProfile(profiles[id], id);
  return out;
}

let settings;
try {
  const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  if (!raw.version || raw.version < 2) {
    if (raw.scares && raw.scares.active === 'builtin/pale-lady.svg') raw.scares.active = 'builtin/pale-lady-alpha.webm';
    if (raw.timing && raw.timing.doneTimeoutSec === 120) raw.timing.doneTimeoutSec = 25;
  }
  if (!raw.version || raw.version < 4) {
    // Upgrading from the horror-only version: switch to the romance theme, keeping any custom text.
    raw.theme = { name: 'romance' };
    raw.strip = raw.strip || {}; raw.prompts = raw.prompts || THEME_PRESETS.horror.prompts.slice();
    if (raw.strip.title === undefined) raw.strip.title = THEME_PRESETS.horror.title;
    if (raw.strip.footer === undefined) raw.strip.footer = THEME_PRESETS.horror.footer;
    applyThemePresets(raw, 'horror', 'romance');
  }
  if (!raw.version || raw.version < 5) {
    // 6 reaction shots that guests pick from on the iPad
    raw.timing = raw.timing || {}; raw.flow = raw.flow || {};
    if (raw.timing.burstCount === undefined || raw.timing.burstCount === 15) raw.timing.burstCount = 6;
    raw.flow.chooseOnIpad = true;
  }
  if (!raw.version || raw.version < 6) {
    // Revision: questions with answer time, program picks the best photos, no warning screen
    raw.flow = raw.flow || {}; raw.flow.chooseOnIpad = false; raw.flow.showWarning = false;
    for (const th of ['romance', 'horror']) {
      if (Array.isArray(raw.prompts)) raw.prompts = raw.prompts.map((q, i) => (q === OLD_POSE_PROMPTS[th][i] ? THEME_PRESETS[th].prompts[i] : q));
    }
    if (raw.timing && raw.timing.poseLeadSec !== undefined && raw.timing.answerSec === undefined) raw.timing.answerSec = 6;
  }
  if (!raw.version || raw.version < 7) {
    // screen flash is a black blink by default (white is still available in the console)
    raw.timing = raw.timing || {}; raw.timing.flashColor = 'black';
  }
  if (!raw.version || raw.version < 8) {
    // the 毒爱 / Till Death Do Us Part logo goes across the bottom of the strip
    raw.strip = raw.strip || {}; raw.strip.bottomLogo = true;
  }
  if (!raw.version || raw.version < 9) {
    // dark strip frame that blends into the black logo band
    raw.strip = raw.strip || {}; raw.strip.style = 'dark';
  }
  if (!raw.version || raw.version < 10) {
    // the rose-stained "Till Death Do Us Part" strip design
    raw.strip = raw.strip || {}; raw.strip.style = 'template';
  }
  if ((raw.version || 0) < 18) {
    // Nov 27 tuning: music off for now; bulb red 1 s earlier; neon red 0.5 s after the scare; both stay red 7 s longer
    raw.music = raw.music || {}; raw.music.enabled = false;
    raw.wiz = raw.wiz || {}; raw.wiz.scareDelayMs = Math.max(0, (Number.isFinite(+raw.wiz.scareDelayMs) ? +raw.wiz.scareDelayMs : 1500) - 1000);
    raw.lights = raw.lights || {}; raw.lights.neonScareDelayMs = 500; raw.lights.scareHoldMs = 7000;
  }
  if ((raw.version || 0) < 17) {
    // the booth's 1-channel green relay switches on with HIGH (the 2-channel red/blue board with LOW)
    raw.lights = raw.lights || {}; raw.lights.neonInvG = false;
  }
  if ((raw.version || 0) < 16) {
    // the COB light is now a steady light (always on), not a flash
    raw.lights = raw.lights || {}; raw.lights.flashMode = 'steady';
  }
  if ((raw.version || 0) < 15) {
    // scare photos: 10 over 3 s, starting 0.3 s after the scare appears, so they catch the reaction
    raw.timing = raw.timing || {};
    if (!raw.timing.burstCount || raw.timing.burstCount <= 6) raw.timing.burstCount = 10;
    if (!raw.timing.burstDurationSec || raw.timing.burstDurationSec <= 2.5) raw.timing.burstDurationSec = 3;
    raw.timing.burstStartMs = 300;
  }
  if ((raw.version || 0) < 14 && raw.instructions) {
    // new instructions text, unless the operator had already written their own
    const oldEn = /^Stand together in front of the screen and look at it\./, oldZh = /^(两人)?一起站在屏幕前/;
    if (!raw.instructions.en || oldEn.test(raw.instructions.en)) raw.instructions.en = THEME_PRESETS.romance.instructions.en;
    if (!raw.instructions.zh || oldZh.test(raw.instructions.zh)) raw.instructions.zh = THEME_PRESETS.romance.instructions.zh;
  }
  if ((raw.version || 0) < 13) {
    // scare: no black screen, and it strikes while the countdown shows “2”
    raw.timing = raw.timing || {}; raw.timing.scareBlackoutMs = 0; raw.timing.scareOnNumber = 2;
  }
  if (raw.version === 11 || (raw.version || 0) < 12) {
    // idle: light warm white
    raw.wiz = raw.wiz || {}; raw.wiz.idleMode = 'white'; raw.wiz.idleTemp = 3500;
  }
  if (!raw.version || raw.version < 11) {
    // WiZ: warm white from the bulb's white LEDs while waiting and during photos (RGB white looked purple)
    raw.wiz = raw.wiz || {}; raw.wiz.idleMode = 'white'; raw.wiz.sessionMode = 'white';
  }
  settings = sanitizeSettings(raw);
  log('Loaded settings from', SETTINGS_FILE);
} catch (e) {
  settings = sanitizeSettings({});
  if (e.code !== 'ENOENT') log('WARNING: settings.json unreadable, using defaults:', e.message);
}
function saveSettings() {
  const tmp = SETTINGS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
  fs.renameSync(tmp, SETTINGS_FILE);
}
saveSettings();

// ---------------------------------------------------------------------------
// Scare / sound library
// ---------------------------------------------------------------------------
const IMAGE_EXT = ['.png', '.webp', '.gif', '.jpg', '.jpeg', '.svg', '.avif'];
const VIDEO_EXT = ['.mp4', '.webm', '.m4v', '.mov'];
const AUDIO_EXT = ['.mp3', '.wav', '.ogg', '.m4a', '.aac'];

function listScares() {
  const list = BUILTIN_SCARES.filter(s => fs.existsSync(path.join(PUBLIC_DIR, s.url)));
  for (const f of fs.readdirSync(SCARES_DIR).sort()) {
    const ext = path.extname(f).toLowerCase();
    const kind = IMAGE_EXT.includes(ext) ? 'image' : VIDEO_EXT.includes(ext) ? 'video' : null;
    if (!kind) continue;
    const st = fs.statSync(path.join(SCARES_DIR, f));
    list.push({ id: 'upload/' + f, name: f, url: '/media/scares/' + encodeURIComponent(f), kind, size: st.size, builtin: false });
  }
  return list;
}
function listSounds() {
  return fs.readdirSync(SOUNDS_DIR).filter(f => AUDIO_EXT.includes(path.extname(f).toLowerCase())).sort()
    .map(f => ({ id: f, name: f, url: '/media/sounds/' + encodeURIComponent(f) }));
}
function activeScare() {
  const lib = listScares();
  const s = lib.find(x => x.id === settings.scares.active) || lib[0];
  if (!s) return null;
  return { ...s, profile: sanitizeProfile(settings.scares.profiles[s.id], s.id) };
}
function safeName(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return base || 'file';
}
function uniqueName(dir, name) {
  const ext = path.extname(name); const stem = name.slice(0, name.length - ext.length);
  let n = name, i = 1;
  while (fs.existsSync(path.join(dir, n))) n = `${stem} (${i++})${ext}`;
  return n;
}

// ---------------------------------------------------------------------------
// SSE hub
// ---------------------------------------------------------------------------
const clients = new Map(); // id -> { res, role, ip, since }
let primaryDisplay = null;
let cameraStatus = { ok: false, message: 'Display not connected yet', label: '', width: 0, height: 0, demo: false, devices: [] };

function send(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {}
}
function broadcast(event, data, roleFilter) {
  for (const c of clients.values()) if (!roleFilter || roleFilter.includes(c.role)) send(c.res, event, data);
}
function displayOnline() { return !!(primaryDisplay && clients.has(primaryDisplay)); }
function sendToDisplay(cmd) {
  if (!displayOnline()) return false;
  send(clients.get(primaryDisplay).res, 'command', cmd);
  return true;
}
let lastScarePerf = null; // how smoothly the last scare played (console)
const MIC_REASONS = new Set(['idle', 'disabled', 'checking', 'ok', 'no_audio_track', 'track_ended', 'track_muted', 'silent_signal', 'context_suspended']);
function defaultMicHealth(reason = 'idle') {
  return {
    sessionId: null, active: false, micPresent: null, micMutedByTrack: false, micTrackEnded: false,
    micAudioDetected: null, micPeakRms: 0, micCurrentRms: 0, micStatusReason: reason, micDeviceLabel: '', updatedAt: null,
  };
}
let lastMicHealth = null;
function effectiveMicHealth() {
  if (!settings.record || !settings.record.enabled || !settings.record.audio) {
    return { ...defaultMicHealth('disabled'), updatedAt: state.micHealth.updatedAt };
  }
  return state.micHealth;
}
function statusPayload() {
  const counts = { display: 0, controller: 0, admin: 0 };
  for (const c of clients.values()) counts[c.role] = (counts[c.role] || 0) + 1;
  return { clients: counts, displayOnline: displayOnline(), camera: cameraStatus, micHealth: effectiveMicHealth(), lastMicHealth, remoteAdminEnabled: REMOTE_ADMIN_ENABLED, remoteAdminTunnel: { status: adminTunnel.status, url: adminTunnel.url ? adminTunnel.url + '/admin' : null, message: adminTunnel.message }, cloudUpload: cloudStatusPayload(), urls: lanUrls(), tunnel: tunnelInfo(), lights: lights.info(), wiz: wiz.info(), shareHost: shareHost(), prints: printCounter.total || 0, nextCouple: coupleCounter.next || 1, currentCouple: coupleNumOf(state.sessionId) || state.queueNo || null, phase: state.phase, sessionId: state.sessionId, lastScarePerf };
}
function broadcastStatus() { broadcast('status', statusPayload(), ['admin']); }
// A fingerprint of the web pages' code: open pages reload themselves when the program is updated.
const BUILD_ID = (() => {
  let h = 0;
  const walk = (dir) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) { if (!['vendor', 'fonts', 'assets'].includes(f.name)) walk(p); }
    else if (/\.(js|html|css)$/.test(f.name)) { const st = fs.statSync(p); for (const c of `${f.name}:${st.size}:${Math.round(st.mtimeMs)}`) h = (h * 31 + c.charCodeAt(0)) | 0; }
  } };
  try { walk(path.join(ROOT, 'public')); } catch (_) {}
  return (h >>> 0).toString(36);
})();

function settingsPayload() {
  return { settings, scare: activeScare(), scares: listScares(), sounds: listSounds() };
}
function broadcastSettings() {
  broadcast('settings', settingsPayload());
  broadcastStatus();
  if (typeof lights !== 'undefined') { lights.configure(settings); wiz.configure(settings); }
}

setInterval(() => { for (const c of clients.values()) { try { c.res.write(': ping\n\n'); } catch (_) {} } }, 15000);

// ---------------------------------------------------------------------------
// Session state machine
// ---------------------------------------------------------------------------
const state = {
  phase: 'idle',          // idle | intro | warning | shooting | choose | composing | done
  sessionId: null, shot: 0, prompt: '', message: '',
  lang: 'both',           // guest-facing language: 'both' (English + Chinese together, the default) | 'en' | 'zh'
  question: 0,            // 1–5 on screen; question 1 has no photo, questions 2–5 are photos 1–4
  reactions: [], previewIndex: -1, selected: -1, stripUrl: null, photos: [],
  shareToken: null, printStatus: 'off', printCopies: 0, printAuto: false,
  queueNo: null, pendingCmd: null, micHealth: defaultMicHealth('idle'), updatedAt: Date.now(),
};

// ---- share links (QR download) & last session mic health ----------------------
const shareTokens = new Map(); // token -> sessionId
function loadShareTokens() {
  let latestT = 0;
  for (const id of fs.readdirSync(SESSIONS_DIR)) {
    const dir = path.join(SESSIONS_DIR, id);
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
      if (m.shareToken) shareTokens.set(m.shareToken, id);
      if (m.micAudioDetected !== undefined || m.micStatusReason) {
        const st = fs.statSync(dir);
        if (st.mtimeMs >= latestT) {
          latestT = st.mtimeMs;
          lastMicHealth = {
            sessionId: id,
            coupleNo: m.coupleNo || (/^couple_(\d+)_/.exec(id) ? parseInt(RegExp.$1, 10) : null),
            micPresent: m.micPresent ?? null,
            micMutedByTrack: !!m.micMutedByTrack,
            micTrackEnded: !!m.micTrackEnded,
            micAudioDetected: typeof m.micAudioDetected === 'boolean' ? m.micAudioDetected : null,
            micPeakRms: Number(m.micPeakRms) || 0,
            micCurrentRms: 0,
            micStatusReason: m.micStatusReason || 'idle',
            micDeviceLabel: m.micDeviceLabel || '',
            updatedAt: m.updatedAt || null,
          };
        }
      }
    } catch (_) {}
  }
}
loadShareTokens();
function newShareToken() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.randomBytes(10); let t = '';
  for (const x of b) t += abc[x % abc.length];
  return t;
}
function shareHost() {
  const urls = lanUrls();
  if (settings.share.host && urls.some(u => u.ip === settings.share.host)) return settings.share.host;
  return urls.length ? urls[0].ip : 'localhost';
}
function shareOnline() { return settings.share.mode !== 'wifi' && tunnel.status === 'online' && !!tunnel.url; }
function shareUrlFor(token) {
  if (!token) return null;
  return shareOnline() ? `${tunnel.url}/d/${token}` : `http://${shareHost()}:${PORT}/d/${token}`;
}

// ---- print & couple counters -----------------------------------------------------
const PRINTS_FILE = path.join(DATA_DIR, 'prints.json');
let printCounter = { total: 0 };
try { printCounter = JSON.parse(fs.readFileSync(PRINTS_FILE, 'utf8')); } catch (_) {}
function addPrints(n) { printCounter.total = (printCounter.total || 0) + n; try { fs.writeFileSync(PRINTS_FILE, JSON.stringify(printCounter)); } catch (_) {} }

const COUPLES_FILE = path.join(DATA_DIR, 'couples.json');
let coupleCounter = { next: 1, lastSid: null, lastCouple: null };
try {
  const c = JSON.parse(fs.readFileSync(COUPLES_FILE, 'utf8'));
  if (c && Number.isInteger(c.next) && c.next >= 1) coupleCounter = { next: c.next, lastSid: c.lastSid || null, lastCouple: c.lastCouple || null };
} catch (_) {}
function saveCouples() { try { fs.writeFileSync(COUPLES_FILE, JSON.stringify(coupleCounter)); } catch (_) {} }
function coupleNumOf(sid) { const m = /^couple_(\d+)_/.exec(sid || ''); return m ? parseInt(m[1], 10) : null; }
function couplePrefix(sid) { const m = /^couple_\d+_/.exec(sid || ''); return m ? m[0] : ''; }
function stripFileOf(sid) {
  const p = couplePrefix(sid), dir = sessionDir(sid);
  if (p && fs.existsSync(path.join(dir, p + 'strip.jpg'))) return p + 'strip.jpg';
  if (fs.existsSync(path.join(dir, 'strip.jpg'))) return 'strip.jpg';
  return p + 'strip.jpg';
}
function rewindCoupleFor(sid) {
  if (!sid) return;
  if (fs.existsSync(sessionDir(sid))) updateMetaFor(sid, { cancelled: true, cancelledAt: new Date().toISOString() });
  const c = coupleNumOf(sid);
  if (c && coupleCounter.next === c + 1) {
    coupleCounter.next = c;
    saveCouples();
    log('Couple counter rewound to Couple', c, 'after cancelling', sid);
  }
}
let cmdCounter = 0;
const videoSeq = new Map();
const videoLastAt = new Map();
const GDRIVE_CFG = {
  clientId: String(process.env.GDRIVE_CLIENT_ID || '').trim(),
  clientSecret: String(process.env.GDRIVE_CLIENT_SECRET || '').trim(),
  refreshToken: String(process.env.GDRIVE_REFRESH_TOKEN || '').trim(),
  folderId: String(process.env.GDRIVE_FOLDER_ID || '').trim(),
  dateSubfolder: process.env.GDRIVE_DATE_SUBFOLDER !== '0',
  rcloneRemote: String(process.env.GDRIVE_RCLONE_REMOTE || '').trim(),
  rcloneBin: String(process.env.GDRIVE_RCLONE_BIN || '').trim(),
  mockDir: String(process.env.GDRIVE_MOCK_DIR || '').trim(),
  mockDelayMs: Math.max(0, parseInt(process.env.GDRIVE_MOCK_DELAY_MS || '0', 10) || 0),
  mockFailOnce: process.env.GDRIVE_MOCK_FAIL_ONCE === '1',
  backlogLimit: Math.max(1, Math.min(500, parseInt(process.env.GDRIVE_BACKLOG_LIMIT || '50', 10) || 50)),
};
const GDRIVE_MODE = GDRIVE_CFG.mockDir
  ? 'mock'
  : (GDRIVE_CFG.clientId && GDRIVE_CFG.clientSecret && GDRIVE_CFG.refreshToken)
    ? 'oauth'
    : GDRIVE_CFG.rcloneRemote
      ? 'rclone'
      : 'disabled';
const cloudState = {
  configured: GDRIVE_MODE !== 'disabled',
  mode: GDRIVE_MODE,
  operatorPaused: false,
  busy: false,
  orderSeq: 0,
  sessions: new Map(), // sid -> { sid, coupleNo, orderKey, stripFile, videoFile, stripDone, videoDone, status, error }
  uploadedBaseCount: 0,
  activeItem: null,
  lastError: '',
  folderUrl: GDRIVE_CFG.folderId ? `https://drive.google.com/drive/folders/${GDRIVE_CFG.folderId}` : null,
  oauthToken: null,
  oauthExpMs: 0,
  dateFolders: new Map(),
  mockFailedOnce: false,
  pumpTimer: null,
};
const lights = new Lights({ log, scriptsDir: path.join(ROOT, 'scripts') });
let lightsBroadcastTimer = null;
lights.on('change', () => { if (!lightsBroadcastTimer) lightsBroadcastTimer = setTimeout(() => { lightsBroadcastTimer = null; broadcastStatus(); }, 120); });
lights.on('connected', () => lights.cue(state.phase === 'idle' ? 'idle' : 'session'));
setTimeout(() => lights.configure(settings), 200);
// WiZ bulbs on the Wi-Fi (optional, alongside or instead of the USB lights box)
const wiz = new Wiz({ log });
let wizBroadcastTimer = null;
wiz.on('change', () => { if (!wizBroadcastTimer) wizBroadcastTimer = setTimeout(() => { wizBroadcastTimer = null; broadcastStatus(); }, 150); });
setTimeout(() => { wiz.configure(settings); wiz.cue(state.phase === 'idle' ? 'idle' : 'session'); }, 300);
/** One light moment for everything: the USB lights box and the WiZ bulbs. */
function lightCue(name, opts) { lights.cue(name, opts); wiz.cue(name); }
let watchdog = null, inactivityTimer = null, doneTimer = null, nextShotTimer = null, retryCount = 0;

function publicState() {
  return {
    phase: state.phase, sessionId: state.sessionId, queueNo: state.queueNo || null, shot: state.shot, totalShots: 4, prompt: state.prompt,
    lang: state.lang, question: state.question, totalQuestions: 5, promptZh: state.promptZh || '',
    message: state.message, reactions: state.reactions, previewIndex: state.previewIndex, selected: state.selected,
    stripUrl: state.stripUrl, photos: state.photos, displayOnline: displayOnline(), cameraOk: cameraStatus.ok,
    shareUrl: settings.share.enabled && state.stripUrl ? shareUrlFor(state.shareToken) : null,
    shareOnline: shareOnline(),
    printStatus: state.printStatus, printCopies: state.printCopies, printMax: settings.print.maxCopies, printAuto: state.printAuto,
    printDefault: settings.print.timeoutCopies, printFixed: settings.print.enabled && !settings.print.askGuests, stripsPerPrint: settings.print.layout === '4x6-double' ? settings.print.stripsPerPrint : 1, doneTimeoutSec: settings.timing.doneTimeoutSec, chooseTimeoutSec: settings.timing.chooseTimeoutSec,
    updatedAt: state.updatedAt,
  };
}
let lastLightPhase = null;
function setState(patch) {
  Object.assign(state, patch, { updatedAt: Date.now() });
  if (state.phase !== lastLightPhase) {
    if (state.phase === 'idle') lightCue('idle');
    else if (lastLightPhase === 'idle' || lastLightPhase === 'warning' || lastLightPhase === null) lightCue('session');
    lastLightPhase = state.phase;
  }
  broadcast('state', publicState());
  broadcastStatus();
  armTimers();
  onCloudSessionTransition();
}
function sessionDir(id) { return path.join(SESSIONS_DIR, id); }
function sessionUrl(id, file) { return `/sessions/${encodeURIComponent(id)}/${file}`; }

function syncMetaJson(dir, meta) {
  try {
    const summary = {
      id: meta.id,
      coupleNo: meta.coupleNo ?? coupleNumOf(meta.id) ?? null,
      startedAt: meta.startedAt || null,
      completedAt: meta.completedAt || null,
      endedAt: meta.endedAt || null,
      cancelled: !!meta.cancelled,
      micPresent: meta.micPresent ?? null,
      micMutedByTrack: !!meta.micMutedByTrack,
      micTrackEnded: !!meta.micTrackEnded,
      micAudioDetected: typeof meta.micAudioDetected === 'boolean' ? meta.micAudioDetected : null,
      micStatusReason: meta.micStatusReason || null,
      micPeakRms: Number(meta.micPeakRms) || 0,
      micDeviceLabel: meta.micDeviceLabel || '',
      cloudUploadStatus: meta.cloudUploadStatus || null,
      cloudUploadedAt: meta.cloudUploadedAt || null,
      cloudFileIds: meta.cloudFileIds || null,
      cloudViewLinks: meta.cloudViewLinks || null,
      cloudFolderUrl: meta.cloudFolderUrl || null,
      cloudUploadedFiles: meta.cloudUploadedFiles || null,
      cloudUploadError: meta.cloudUploadError || null,
      updatedAt: meta.updatedAt || new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(summary, null, 2));
  } catch (_) {}
}

function writeSessionMeta(extra = {}) {
  if (!state.sessionId) return;
  const dir = sessionDir(state.sessionId);
  const file = path.join(dir, 'session.json');
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  const nowIso = new Date().toISOString();
  meta = { ...meta, id: state.sessionId, photos: state.photos, reactions: state.reactions, selected: state.selected, strip: state.stripUrl, ...extra, updatedAt: nowIso };
  try { fs.writeFileSync(file, JSON.stringify(meta, null, 2)); } catch (e) { log('Could not write session.json:', e.message); }
  syncMetaJson(dir, meta);
}

function newSessionId(coupleNo) {
  const d = new Date(); const p = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}_${crypto.randomBytes(2).toString('hex')}`;
  return coupleNo ? `couple_${coupleNo}_${ts}` : ts;
}

function clearTimer(t) { if (t) clearTimeout(t); return null; }
function armTimers() {
  inactivityTimer = clearTimer(inactivityTimer);
  doneTimer = clearTimer(doneTimer);
  if (state.phase === 'choose') {
    inactivityTimer = setTimeout(() => {
      if (state.phase !== 'choose' || !state.reactions.length) return;
      const i = state.autoPick >= 0 && state.autoPick < state.reactions.length ? state.autoPick : 0;
      log('No reaction chosen in time — auto-picking', state.reactions[i].file);
      state.selected = i; state.previewIndex = i;
      writeSessionMeta({ autoSelectedReaction: state.reactions[i].file, chooseTimedOut: true });
      startCompose();
    }, settings.timing.chooseTimeoutSec * 1000);
  }
  if (state.phase === 'intro') {
    inactivityTimer = setTimeout(() => {
      if (state.phase !== 'intro') return;
      log('Nobody pressed Start on the instructions screen — back to the start');
      resetToIdle('');
    }, settings.timing.introTimeoutSec * 1000);
  }
  if (state.phase === 'warning') {
    inactivityTimer = setTimeout(() => {
      log('Session', state.sessionId || '-', 'timed out from inactivity in phase', state.phase);
      resetToIdle('Session ended after inactivity.');
    }, settings.timing.inactivityTimeoutSec * 1000);
  }
  if (state.phase === 'done' && state.printStatus !== 'printing') {
    doneTimer = setTimeout(() => {
      if (state.printStatus === 'ask' && settings.print.timeoutCopies > 0) {
        log('No print choice made — printing the default', settings.print.timeoutCopies);
        const r = startPrint(settings.print.timeoutCopies, true);
        if (r.ok) return;
      }
      resetToIdle('');
    }, settings.timing.doneTimeoutSec * 1000);
  }
}

function resetToIdle(message = '') {
  const endingSid = state.sessionId;
  watchdog = clearTimer(watchdog);
  nextShotTimer = clearTimer(nextShotTimer);
  if (state.pendingCmd) sendToDisplay({ cmd: 'abort', cmdId: state.pendingCmd.cmdId });
  if (endingSid) writeSessionMeta({ endedAt: new Date().toISOString(), completed: !!state.stripUrl });
  setState({ phase: 'idle', sessionId: null, queueNo: null, shot: 0, question: 0, prompt: '', promptZh: '', message, reactions: [], previewIndex: -1, selected: -1, stripUrl: null, photos: [], shareToken: null, printStatus: 'off', printCopies: 0, printAuto: false, pendingCmd: null });
  if (endingSid) {
    setTimeout(() => {
      let cleaned = false;
      for (const ext of ['mp4', 'webm']) {
        const k = endingSid + '.' + ext;
        if (videoSeq.has(k) && Date.now() - (videoLastAt.get(k) || 0) > 3000) {
          videoSeq.delete(k);
          videoLastAt.delete(k);
          cleaned = true;
        }
      }
      if (cleaned) enqueueCloudSession(endingSid, { bumpNewest: true });
      else pumpCloudQueue();
    }, 3500);
  }
}

function issueCommand(cmd, timeoutMs, onTimeout) {
  const cmdId = ++cmdCounter;
  const full = { ...cmd, cmdId, sessionId: state.sessionId };
  state.pendingCmd = { cmdId, type: cmd.cmd, timeoutMs, onTimeout, started: Date.now() };
  if (!sendToDisplay(full)) { state.pendingCmd = null; return null; }
  armWatchdog(cmdId, cmd, timeoutMs, onTimeout);
  return cmdId;
}
function armWatchdog(cmdId, cmd, timeoutMs, onTimeout) {
  watchdog = clearTimer(watchdog);
  watchdog = setTimeout(() => {
    if (state.pendingCmd && state.pendingCmd.cmdId === cmdId) {
      log('Watchdog: display did not finish', cmd.cmd, 'cmd', cmdId);
      sendToDisplay({ cmd: 'abort', cmdId });
      state.pendingCmd = null;
      onTimeout();
    }
  }, timeoutMs);
}

function failSession(msg) {
  log('Session ended:', msg);
  if (state.sessionId && !state.stripUrl) rewindCoupleFor(state.sessionId);
  resetToIdle(msg);
}

/** A photo failed: retry it automatically (guests never need to touch the iPad), then give up. */
function shotFailed(reason) {
  if (state.phase !== 'shooting') return;
  if (!displayOnline()) return failSession('The booth screen disconnected. Please ask a staff member for help.');
  if (retryCount < 2) {
    retryCount++;
    log(`Retrying photo ${state.shot} (attempt ${retryCount + 1}) after:`, reason);
    nextShotTimer = clearTimer(nextShotTimer);
    nextShotTimer = setTimeout(() => startShot(state.shot), 2500);
  } else {
    failSession('The camera isn’t working right now. Please ask a staff member for help.');
  }
}

/**
 * Sessions run automatically on the main display. Five questions: question 1 (shot 0) is answered with no photo;
 * questions 2–5 each end with a countdown and a photo (shots 1–4), and the scare strikes on shot 4.
 */
function startShot(shot) {
  nextShotTimer = clearTimer(nextShotTimer);
  const t = settings.timing;
  const final = shot === 4, noPhoto = shot === 0, question = shot + 1;
  // English, with the Chinese shown underneath (or one language if a session asked for just one)
  const prompt = (settings.questions[state.lang === 'zh' ? 'zh' : 'en'] || settings.questions.en)[question - 1];
  const promptZh = state.lang === 'both' ? settings.questions.zh[question - 1] : '';
  const answerSec = t.answerSecs[question - 1], countdownSec = t.countdownSecs[question - 1];
  const timeout = (1 + answerSec + (noPhoto ? 0 : Math.max(countdownSec, final ? t.scareAtMaxSec : 0) + 4 + (t.preFlashMs + t.flashMs + t.postFlashMs) / 1000) + (final ? t.burstDurationSec + 40 : 0) + 20) * 1000;
  setState({ phase: 'shooting', shot, question, prompt, promptZh, message: '' });
  const cmdId = issueCommand({ cmd: 'shoot', shot, question, totalQuestions: 5, noPhoto, final, prompt, promptZh, lang: state.lang, totalShots: 4, answerSec, countdownSec }, timeout, () => shotFailed('display did not respond in time'));
  if (!cmdId) failSession('The booth screen isn’t connected. Please ask a staff member for help.');
}

function startCompose() {
  const reaction = state.reactions[state.selected];
  const onFail = (msg) => settings.flow.chooseOnIpad
    ? setState({ phase: 'choose', message: msg + ' Please confirm your favourite again.' })
    : failSession('Your photos are saved, but the strip couldn’t be created. Please ask a staff member.');
  const cmdId = issueCommand({
    cmd: 'compose', photos: state.photos.slice(0, 3), reaction: reaction.url, strip: { ...settings.strip, theme: settings.theme.name },
  }, 45000, () => onFail('Creating the strip took too long.'));
  if (!cmdId) { onFail('The booth screen isn’t connected.'); return; }
  setState({ phase: 'composing', message: '' });
}
startCompose.fail = (msg) => settings.flow.chooseOnIpad
  ? setState({ phase: 'choose', message: 'Couldn’t build the strip: ' + msg + ' Please try again.' })
  : failSession('Your photos are saved, but the strip couldn’t be created. Please ask a staff member.');

function startPrint(copies, auto) {
  if (settings.print.method === 'direct') {
    const sid = state.sessionId;
    log('Printing', copies, 'copies for', sid, auto ? '(automatic default)' : '', '(direct)');
    writeSessionMeta({ printAuto: !!auto });
    setState({ printStatus: 'printing', printCopies: copies, printAuto: !!auto });
    directPrint(path.join(sessionDir(sid), stripFileOf(sid)), copies, settings.print.layout, `ScareBooth ${sid}`).then(sheets => {
      addPrints(sheets);
      updateMetaFor(sid, { prints: copies, printedSheets: sheets });
      if (state.sessionId === sid) setState({ printStatus: 'printed' });
      broadcastStatus();
    }).catch(e => {
      log('Print failed:', e.message);
      printNotice(false, 'Printing failed: ' + e.message);
      if (state.sessionId === sid) setState({ printStatus: 'error' });
    });
    return { ok: true };
  }
  const cmdId = issueCommand({ cmd: 'print', copies, stripUrl: state.stripUrl, layout: settings.print.layout }, 30000 + copies * 15000,
    () => setState({ printStatus: 'error' }));
  if (!cmdId) { setState({ printStatus: 'error' }); return { ok: false, error: 'The booth screen isn’t connected.' }; }
  log('Printing', copies, 'copies for', state.sessionId, auto ? '(automatic default)' : '');
  writeSessionMeta({ printAuto: !!auto });
  setState({ printStatus: 'printing', printCopies: copies, printAuto: !!auto });
  return { ok: true };
}

// ---- direct printing: the PC sends the strip straight to a Windows printer -----------------
const SCRIPTS_DIR = path.join(ROOT, 'scripts');
let printChain = Promise.resolve();
function runPowerShell(script, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (PRINT_MOCK) {
      if (script === 'list-printers.ps1') return resolve('{"default":"Mock Photo Printer","printers":["Mock Photo Printer","Microsoft Print to PDF"]}');
      return setTimeout(() => resolve('OK Mock Photo Printer'), 400);
    }
    if (!IS_WIN) return reject(new Error('Direct printing works on Windows only. Switch “Print method” to “Through the display browser”.'));
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(SCRIPTS_DIR, script), ...args],
      { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
        const out = String(stdout || '').trim();
        if (err && !out) return reject(new Error(err.killed ? 'The printer didn’t respond in time.' : (String(stderr || '').trim() || err.message)));
        resolve(out);
      });
  });
}
// 4x6-double: two strips side by side on one 4R sheet; the printer's 2-inch cut splits them.
// stripsPerPrint 2 → each print is a whole sheet (2 strips); 1 → strips are counted singly (3 prints = 2 sheets).
function perSheet(layout) { return layout === '4x6-double' && settings.print.stripsPerPrint === 1 ? 2 : 1; }
/** Queue a direct print job; resolves with the number of sheets printed. */
function directPrint(imagePath, copies, layout, jobName, opts = {}) {
  const sheets = Math.ceil(copies / perSheet(layout));
  const job = async () => {
    const P = settings.print;
    const out = await runPowerShell('print-strip.ps1', ['-Image', imagePath, '-Printer', P.printerName || '', '-Layout', layout, '-Sheets', String(sheets), '-JobName', jobName || 'ScareBooth',
      '-OffsetXmm', String(P.offsetXmm || 0), '-OffsetYmm', String(P.offsetYmm || 0), '-ScalePct', String(P.scalePct || 100),
      '-SafeMm', String(opts.noSafe ? 0 : P.safeMm || 0),
      '-LeftXmm', String(P.leftXmm || 0), '-LeftYmm', String(P.leftYmm || 0), '-LeftScalePct', String(P.leftScalePct || 100),
      '-RightXmm', String(P.rightXmm || 0), '-RightYmm', String(P.rightYmm || 0), '-RightScalePct', String(P.rightScalePct || 100)], 60000 + sheets * 20000);
    if (!/^OK/m.test(out)) throw new Error((out.match(/ERROR: (.*)/) || [])[1] || out || 'Printing failed');
    log('Printed', sheets, 'sheet(s) on', out.replace(/^OK\s*/, ''));
    return sheets;
  };
  const p = printChain.then(job, job);
  printChain = p.catch(() => {});
  return p;
}
function num(v) { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 10) / 10 : 0; }
function printNotice(ok, message) { broadcast('testResult', { kind: 'print', ok, message, error: ok ? '' : message }, ['admin']); }

// ---- reprints from the gallery (any past session) -----------------------------------
let reprintCounter = 0;
const reprintJobs = new Map(); // jobId -> sessionId
function updateMetaFor(sid, extra) {
  const dir = sessionDir(sid);
  const file = path.join(dir, 'session.json');
  let meta = {}; try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  const merged = { id: sid, ...meta, ...(typeof extra === 'function' ? extra(meta) : extra), updatedAt: new Date().toISOString() };
  try { fs.writeFileSync(file, JSON.stringify(merged, null, 2)); } catch (_) {}
  syncMetaJson(dir, merged);
}

function handleControl(body) {
  const a = body.action;
  switch (a) {
    case 'begin': {
      // the guests entered their queue number (if enabled) and tapped Start: show the instructions, then wait for Start
      if (state.phase === 'done') resetToIdle('');
      if (state.phase === 'intro') { broadcast('state', publicState()); return { ok: true }; } // pressed twice: already on the instructions
      if (state.phase !== 'idle') return { ok: false, error: 'A session is already in progress.' };
      if (!displayOnline()) return { ok: false, error: 'The booth screen isn’t connected yet. Please ask a staff member.' };
      const rawQ = body.queueNo != null && body.queueNo !== '' ? parseInt(body.queueNo, 10) : null;
      const validQ = Number.isInteger(rawQ) && rawQ >= 1 && rawQ <= 9999 ? rawQ : null;
      if (settings.flow.askQueueNo && !validQ) return { ok: false, error: 'Please key in your queue number first · 请先输入您的排队号码' };
      setState({ phase: 'intro', queueNo: validQ, lang: ['en', 'zh'].includes(body.lang) ? body.lang : 'both', message: '' });
      return { ok: true };
    }
    case 'back':
      if (state.phase !== 'intro') return { ok: false, error: 'Not on the instructions screen.' };
      resetToIdle('');
      return { ok: true };
    case 'start':
      if (state.phase !== 'intro') return { ok: false, error: 'Not on the instructions screen.' };
      if (!displayOnline()) return { ok: false, error: 'The booth screen isn’t connected yet. Please ask a staff member.' };
      if (settings.flow.showWarning) { setState({ phase: 'warning', message: '' }); return { ok: true }; }
      state.phase = 'warning'; // straight through to the first question, no warning screen
      return handleControl({ action: 'accept' });
    case 'decline':
      if (state.phase !== 'warning') return { ok: false, error: 'Not on the warning screen.' };
      resetToIdle('');
      return { ok: true };
    case 'accept': {
      if (state.phase !== 'warning') return { ok: false, error: 'Not on the warning screen.' };
      if (!displayOnline()) { resetToIdle('The booth screen isn’t connected. Please ask a staff member for help.'); return { ok: false, error: 'Display offline' }; }
      const coupleNo = state.queueNo || Math.max(1, coupleCounter.next || 1);
      const id = newSessionId(coupleNo);
      coupleCounter.next = coupleNo + 1;
      coupleCounter.lastCouple = coupleNo;
      coupleCounter.lastSid = id;
      saveCouples();
      fs.mkdirSync(path.join(sessionDir(id), 'thumbs'), { recursive: true });
      state.sessionId = id; state.photos = []; state.reactions = []; state.stripUrl = null; state.selected = -1;
      state.shareToken = newShareToken(); state.printStatus = 'off'; state.printCopies = 0;
      shareTokens.set(state.shareToken, id);
      retryCount = 0;
      const recAudioOn = !!(settings.record && settings.record.enabled && settings.record.audio);
      const noMicsConnected = recAudioOn && cameraStatus.ok && !cameraStatus.demo && Array.isArray(cameraStatus.mics) && cameraStatus.mics.length === 0;
      state.micHealth = !recAudioOn
        ? { ...defaultMicHealth('disabled'), sessionId: id, updatedAt: new Date().toISOString() }
        : noMicsConnected
          ? { ...defaultMicHealth('no_audio_track'), sessionId: id, micPresent: false, micAudioDetected: false, updatedAt: new Date().toISOString() }
          : { ...defaultMicHealth('checking'), sessionId: id, active: true, micDeviceLabel: str(settings.record.micLabel, 200), updatedAt: new Date().toISOString() };
      writeSessionMeta({
        coupleNo, queueNo: state.queueNo || null, startedAt: new Date().toISOString(), lang: state.lang,
        questions: state.lang === 'both' ? settings.questions : settings.questions[state.lang], warningAccepted: true, shareToken: state.shareToken,
        micPresent: state.micHealth.micPresent, micMutedByTrack: state.micHealth.micMutedByTrack, micTrackEnded: state.micHealth.micTrackEnded,
        micAudioDetected: state.micHealth.micAudioDetected, micStatusReason: state.micHealth.micStatusReason,
        micPeakRms: state.micHealth.micPeakRms, micDeviceLabel: state.micHealth.micDeviceLabel,
      });
      log('Session started', id, 'language', state.lang);
      startShot(0);
      return { ok: true };
    }
    case 'preview': {
      if (state.phase !== 'choose') return { ok: false, error: 'Not choosing.' };
      const i = Number(body.index);
      if (!Number.isInteger(i) || i < 0 || i >= state.reactions.length) return { ok: false, error: 'Bad index' };
      setState({ previewIndex: i });
      return { ok: true };
    }
    case 'confirm': {
      if (state.phase !== 'choose') return { ok: false, error: 'Not choosing.' };
      const i = Number(body.index);
      if (!Number.isInteger(i) || i < 0 || i >= state.reactions.length) return { ok: false, error: 'Bad index' };
      state.selected = i; state.previewIndex = i;
      writeSessionMeta();
      startCompose();
      return { ok: true };
    }
    case 'print': {
      if (state.phase !== 'done' || state.printStatus !== 'ask') return { ok: false, error: 'Printing isn’t available right now.' };
      const copies = Number(body.copies);
      if (!Number.isInteger(copies) || copies < 0 || copies > settings.print.maxCopies) return { ok: false, error: 'Choose between 0 and ' + settings.print.maxCopies + ' prints.' };
      if (copies === 0) { setState({ printStatus: 'skipped', printCopies: 0 }); writeSessionMeta({ prints: 0 }); return { ok: true }; }
      return startPrint(copies, false);
    }
    case 'finish':
      if (state.phase !== 'done') return { ok: false, error: 'Not finished yet.' };
      resetToIdle('');
      return { ok: true };
    case 'cancel':
      log('Session cancelled', state.sessionId || '-');
      if (state.sessionId) rewindCoupleFor(state.sessionId);
      resetToIdle('');
      return { ok: true };
    case 'ping':
      armTimers();
      return { ok: true };
    default:
      return { ok: false, error: 'Unknown action' };
  }
}

function handleDisplayReport(body) {
  const r = body || {};
  if (r.type === 'camera') {
    cameraStatus = {
      ok: !!r.ok, message: str(r.message, 500), label: str(r.label, 300), width: r.width | 0, height: r.height | 0,
      demo: !!r.demo, scareMessage: str(r.scareMessage, 500), audio: !!r.audio,
      mics: Array.isArray(r.mics) ? r.mics.slice(0, 30).map(d => ({ deviceId: str(d.deviceId, 300), label: str(d.label, 300) })) : (cameraStatus.mics || []),
      devices: Array.isArray(r.devices) ? r.devices.slice(0, 30).map(d => ({ deviceId: str(d.deviceId, 300), label: str(d.label, 300) })) : cameraStatus.devices,
    };
    const recAudioOn = !!(settings.record && settings.record.enabled && settings.record.audio);
    if (state.phase === 'idle' && recAudioOn && cameraStatus.ok && !cameraStatus.demo && Array.isArray(cameraStatus.mics)) {
      if (cameraStatus.mics.length === 0) {
        state.micHealth = { ...defaultMicHealth('no_audio_track'), micPresent: false, micAudioDetected: false, updatedAt: new Date().toISOString() };
      } else if (['no_audio_track', 'track_ended'].includes(state.micHealth.micStatusReason)) {
        state.micHealth = { ...defaultMicHealth('idle'), micPresent: true, micDeviceLabel: cameraStatus.mics[0].label || '', updatedAt: new Date().toISOString() };
      }
    }
    broadcastStatus();
    broadcast('state', publicState(), ['controller']);
    return { ok: true };
  }
  if (r.type === 'micHealth') {
    const sid = /^[\w-]+$/.test(r.sessionId || '') ? r.sessionId : state.sessionId;
    const nowIso = new Date().toISOString();
    const mh = {
      sessionId: sid || null,
      active: !!r.active,
      micPresent: typeof r.micPresent === 'boolean' ? r.micPresent : null,
      micMutedByTrack: !!r.micMutedByTrack,
      micTrackEnded: !!r.micTrackEnded,
      micAudioDetected: typeof r.micAudioDetected === 'boolean' ? r.micAudioDetected : null,
      micPeakRms: Math.round(clamp(r.micPeakRms, 0, 1, 0) * 10000) / 10000,
      micCurrentRms: Math.round(clamp(r.micCurrentRms, 0, 1, 0) * 10000) / 10000,
      micStatusReason: MIC_REASONS.has(r.micStatusReason) ? r.micStatusReason : 'checking',
      micDeviceLabel: str(r.micDeviceLabel, 200),
      updatedAt: nowIso,
    };
    if (sid && fs.existsSync(sessionDir(sid))) {
      updateMetaFor(sid, (prev) => ({
        micPresent: mh.micPresent,
        micMutedByTrack: mh.micMutedByTrack,
        micTrackEnded: mh.micTrackEnded,
        micAudioDetected: mh.micAudioDetected,
        micStatusReason: mh.micStatusReason,
        micPeakRms: Math.max(Number(prev && prev.micPeakRms) || 0, mh.micPeakRms),
        micDeviceLabel: mh.micDeviceLabel || (prev && prev.micDeviceLabel) || '',
      }));
    }
    if (r.final || mh.micAudioDetected !== null) {
      lastMicHealth = { ...mh, coupleNo: coupleNumOf(sid) || null };
    }
    if (!state.sessionId || !sid || sid === state.sessionId) {
      if (state.micHealth.micStatusReason !== mh.micStatusReason || state.micHealth.micAudioDetected !== mh.micAudioDetected) {
        log('[mic]', sid || '-', mh.micStatusReason, 'detected=' + mh.micAudioDetected, 'peakRms=' + mh.micPeakRms, mh.micDeviceLabel || '');
      }
      state.micHealth = mh;
      broadcastStatus();
    }
    return { ok: true };
  }
  if (r.type === 'log') { log('[display]', str(r.message, 1000)); return { ok: true }; }
  if (r.type === 'reprinted' || r.type === 'reprintFailed') {
    const sid = reprintJobs.get(r.jobId); reprintJobs.delete(r.jobId);
    if (r.type === 'reprinted') {
      addPrints(r.sheets | 0);
      if (sid) updateMetaFor(sid, m => ({ reprints: (m.reprints || 0) + (r.copies | 0) }));
      log('Reprint done for', sid, r.copies, 'copies');
    } else log('Reprint failed for', sid, str(r.error, 300));
    broadcast('testResult', { kind: 'print', ok: r.type === 'reprinted', message: r.type === 'reprinted' ? `Reprinted ${r.copies} for ${sid}` : 'Reprint failed: ' + str(r.error, 200), error: str(r.error, 200) }, ['admin']);
    broadcastStatus();
    return { ok: true };
  }
  if (r.type === 'alive') {
    const pc = state.pendingCmd;
    // the display is still working: give it more time (up to 5 minutes per command)
    if (pc && r.cmdId === pc.cmdId && Date.now() - pc.started < 300000) armWatchdog(pc.cmdId, { cmd: pc.type }, Math.max(20000, pc.timeoutMs / 2), pc.onTimeout);
    return { ok: true };
  }
  if (r.type === 'shotChosen') {
    const sid = /^[\w-]+$/.test(r.sessionId || '') ? r.sessionId : null;
    if (sid && fs.existsSync(sessionDir(sid))) {
      updateMetaFor(sid, m => ({ bestShots: { ...(m.bestShots || {}), ['photo' + (r.shot | 0)]: { chosen: (r.best | 0) + 1, faceAnalysis: !!r.faceAnalysis, offsetsMs: r.offsets, candidates: r.details } } }));
      const d = (r.details || [])[r.best] || {};
      log(`Best shot for photo ${r.shot}: frame ${(r.best | 0) + 1}/${(r.details || []).length} (score ${d.score}, eyes ${d.eyes}, exposure ${d.exposure}, faces ${d.faces})`);
    }
    return { ok: true };
  }
  if (r.type === 'testResult') { broadcast('testResult', r, ['admin']); log('[display] test result', r); return { ok: true }; }
  if (r.type === 'scarePerf') {
    // how smoothly the last scare played on the booth screen (shown in the console)
    lastScarePerf = { at: Date.now(), test: !!r.test, fps: num(r.fps), videoFps: num(r.videoFps), worstMs: num(r.worstMs), stalls: num(r.stalls), dropped: num(r.dropped),
      clip: str(r.clip, 40), gpu: str(r.gpu, 160), software: !!r.software, recording: !!r.recording };
    broadcast('scarePerf', lastScarePerf, ['admin']); log('[display] scare playback', lastScarePerf); return { ok: true };
  }

  if (!state.pendingCmd || r.cmdId !== state.pendingCmd.cmdId) return { ok: false, error: 'stale command' };
  watchdog = clearTimer(watchdog);
  state.pendingCmd = null;

  if (r.type === 'shotDone' && state.shot === 0) {
    // question 1 answered (no photo): on to question 2 and the first photo
    retryCount = 0;
    nextShotTimer = setTimeout(() => startShot(1), 600);
    return { ok: true };
  }
  if (r.type === 'shotDone') {
    const shot = state.shot, pfx = couplePrefix(state.sessionId);
    const photos = state.photos.slice(); photos[shot - 1] = sessionUrl(state.sessionId, `${pfx}photo${shot}.jpg`);
    retryCount = 0;
    setState({ photos });
    writeSessionMeta();
    // short breath, then the next question + countdown appear on the main display
    if (shot < 4) nextShotTimer = setTimeout(() => startShot(shot + 1), 1200);
    return { ok: true };
  }
  if (r.type === 'reactionsDone') {
    const n = Math.max(0, Math.min(40, r.count | 0)), pfx = couplePrefix(state.sessionId);
    const reactions = [];
    for (let i = 1; i <= n; i++) {
      const f = `${pfx}reaction_${String(i).padStart(2, '0')}.jpg`;
      reactions.push({ url: sessionUrl(state.sessionId, f), thumb: sessionUrl(state.sessionId, 'thumbs/' + f), file: f, t: (r.offsets || [])[i - 1] ?? null });
    }
    const photos = state.photos.slice(); photos[3] = null;
    writeSessionMeta({ scareTiming: r.timing || null });
    log('Reaction burst saved:', n, 'frames', r.timing || '');
    if (!n) { shotFailed('no reaction photos captured'); return { ok: true }; }
    // The biggest jump: the frame that changed most from the moment the scare appeared.
    const scores = Array.isArray(r.scores) ? r.scores.map(Number) : [];
    let best = Math.min(n - 1, Math.round(n * 0.35));
    if (scores.length === n && scores.some(v => v > 0)) {
      best = n > 1 ? 1 : 0;
      for (let i = 1; i < n; i++) if (scores[i] > scores[best]) best = i;
    }
    if (Number.isInteger(r.best) && r.best >= 0 && r.best < n) best = r.best; // the display's best-shot pick (quality + reaction)
    writeSessionMeta({ reactionScores: scores, finalPick: { chosen: best + 1, faceAnalysis: !!r.faceAnalysis, candidates: r.details || null } });
    if (settings.flow.chooseOnIpad) {
      // guests pick on the iPad; the preview starts on the biggest reaction, and it's used if nobody picks in time
      setState({ phase: 'choose', reactions, previewIndex: best, autoPick: best, selected: -1, photos, message: '' });
      return { ok: true };
    }
    Object.assign(state, { reactions, photos, selected: best, previewIndex: best });
    writeSessionMeta({ autoSelectedReaction: reactions[best].file, reactionScores: scores });
    log('Auto-selected reaction', reactions[best].file, r.preferred ? `(preferred reaction ${settings.timing.preferReaction}: ${r.preferred})` : '');
    startCompose();
    return { ok: true };
  }
  if (r.type === 'stripDone') {
    const finSid = state.sessionId;
    const stripUrl = sessionUrl(finSid, stripFileOf(finSid));
    const photos = state.photos.slice(); photos[3] = state.reactions[state.selected].url;
    const ask = settings.print.enabled && settings.print.askGuests;
    setState({ phase: 'done', stripUrl, photos, message: '', printStatus: ask ? 'ask' : 'off', printCopies: 0, printAuto: false });
    writeSessionMeta({ completedAt: new Date().toISOString() });
    log('Strip complete for', finSid);
    enqueueCloudSession(finSid, { bumpNewest: true });
    // No question: every session gets one print (one 4R sheet = 2 strips with the DNP 2-inch cut).
    if (settings.print.enabled && !settings.print.askGuests) startPrint(1, false);
    return { ok: true };
  }
  if (r.type === 'printed') {
    const sheets = r.sheets | 0;
    addPrints(sheets); writeSessionMeta({ prints: state.printCopies, printedSheets: sheets });
    setState({ printStatus: 'printed' });
    broadcastStatus();
    return { ok: true };
  }
  if (r.type === 'printFailed') {
    log('Print failed:', str(r.error, 300));
    setState({ printStatus: 'error' });
    return { ok: true };
  }
  if (r.type === 'failed') {
    const msg = str(r.error, 300) || 'Something went wrong.';
    log('Display reported failure:', msg);
    if (state.phase === 'composing') startCompose.fail(msg);
    else shotFailed(msg);
    return { ok: true };
  }
  return { ok: false, error: 'unknown report' };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.mp4': 'video/mp4', '.m4v': 'video/mp4',
  '.mov': 'video/quicktime', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function isDirectSocketLocal(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function hasProxyHeaders(req) {
  return !!(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
}
function isLocal(req) {
  return isDirectSocketLocal(req) && !hasProxyHeaders(req);
}
function clientIp(req) {
  if (isDirectSocketLocal(req) && hasProxyHeaders(req)) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return cf.slice(0, 80);
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff.slice(0, 80);
    const xri = String(req.headers['x-real-ip'] || '').trim();
    if (xri) return xri.slice(0, 80);
  }
  return String(req.socket.remoteAddress || 'unknown').slice(0, 80);
}

// ---- Remote Admin Token / PIN Authentication & Rate Limiting ---------------
const ADMIN_COOKIE_NAME = 'sb_admin_sess';
const ADMIN_COOKIE_SECRET = crypto.randomBytes(32);
const ADMIN_SESSION_TTL_MS = 12 * 3600 * 1000; // 12 hours
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map(); // ip -> number[] timestamps

function sha256Buf(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest();
}
function safeTokenEqual(candidate, expected) {
  if (!candidate || !expected) return false;
  try { return crypto.timingSafeEqual(sha256Buf(candidate), sha256Buf(expected)); } catch (_) { return false; }
}
function signAdminSession(expMs) {
  return crypto.createHmac('sha256', ADMIN_COOKIE_SECRET)
    .update(`${expMs}:${sha256Buf(ADMIN_TOKEN).toString('hex')}`)
    .digest('hex');
}
function parseCookies(req) {
  const out = {};
  const raw = String(req.headers.cookie || '');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      try { out[k] = decodeURIComponent(part.slice(idx + 1).trim()); } catch (_) { out[k] = part.slice(idx + 1).trim(); }
    }
  }
  return out;
}
function hasValidAdminToken(req) {
  if (!REMOTE_ADMIN_ENABLED) return false;
  try {
    const auth = String(req.headers.authorization || '');
    if (/^Bearer\s+/i.test(auth)) {
      const bearer = auth.replace(/^Bearer\s+/i, '').trim();
      if (safeTokenEqual(bearer, ADMIN_TOKEN)) return true;
    }
    const rawCookie = parseCookies(req)[ADMIN_COOKIE_NAME] || '';
    const dot = rawCookie.indexOf('.');
    if (dot > 0) {
      const expMs = Number(rawCookie.slice(0, dot));
      const sigHex = rawCookie.slice(dot + 1);
      if (Number.isFinite(expMs) && expMs > Date.now() && /^[0-9a-f]{64}$/.test(sigHex)) {
        const expectedBuf = Buffer.from(signAdminSession(expMs), 'hex');
        const actualBuf = Buffer.from(sigHex, 'hex');
        if (expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf)) return true;
      }
    }
  } catch (_) {}
  return false;
}
function checkLoginRateLimit(ip) {
  const now = Date.now();
  if (loginAttempts.size > 500) {
    for (const [k, arr] of loginAttempts) {
      const kept = arr.filter(t => now - t < LOGIN_WINDOW_MS);
      if (kept.length) loginAttempts.set(k, kept); else loginAttempts.delete(k);
    }
  }
  const recent = (loginAttempts.get(ip) || []).filter(t => now - t < LOGIN_WINDOW_MS);
  if (recent.length >= LOGIN_MAX_ATTEMPTS) {
    const retryAfterSec = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - recent[0])) / 1000));
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true, recent };
}
function recordLoginFailure(ip) {
  const now = Date.now();
  const recent = (loginAttempts.get(ip) || []).filter(t => now - t < LOGIN_WINDOW_MS);
  recent.push(now);
  loginAttempts.set(ip, recent);
}
function adminAllowed(req) {
  return isLocal(req) || (REMOTE_ADMIN_ENABLED && hasValidAdminToken(req));
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Upload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const b = await readBody(req, 1024 * 1024);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); } catch (_) { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

async function serveFile(req, res, filePath, opts = {}) {
  let st;
  try { st = await fsp.stat(filePath); } catch (_) { return notFound(res); }
  if (!st.isFile()) return notFound(res);
  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': opts.cache || 'no-cache',
    'Last-Modified': st.mtime.toUTCString(),
  };
  if (opts.download) {
    const safeDl = String(opts.download).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'scarebooth-strip.jpg';
    headers['Content-Disposition'] = `attachment; filename="${safeDl}"`;
    headers['X-Content-Type-Options'] = 'nosniff';
  }
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range)) {
    let [s, e] = range.slice(6).split('-');
    let start = s === '' ? Math.max(0, st.size - parseInt(e, 10)) : parseInt(s, 10);
    let end = s === '' || e === '' ? st.size - 1 : Math.min(parseInt(e, 10), st.size - 1);
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
}
function notFound(res) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); }
function forbidden(res) {
  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  const msg = ALLOW_REMOTE_ADMIN && !ADMIN_TOKEN
    ? 'Remote admin was enabled (<code>SCAREBOOTH_ALLOW_REMOTE_ADMIN=1</code>), but <code>SCAREBOOTH_ADMIN_TOKEN</code> (or <code>SCAREBOOTH_ADMIN_PIN</code>) is not set. Refusing remote connections for safety.'
    : 'Open this page on the PC at <b>http://localhost:' + PORT + '/admin</b>, or start the server with <code>SCAREBOOTH_ALLOW_REMOTE_ADMIN=1</code> and <code>SCAREBOOTH_ADMIN_TOKEN</code> set.';
  res.end('<body style="background:#0b0606;color:#eee;font-family:sans-serif;padding:40px"><h1>Operator pages are restricted.</h1><p>' + msg + '</p></body>');
}
function denyAdminApi(req, res) {
  if (REMOTE_ADMIN_ENABLED) {
    return json(res, 401, { ok: false, authRequired: true, error: 'Admin authentication required. Please sign in at /admin.' });
  }
  const reason = ALLOW_REMOTE_ADMIN && !ADMIN_TOKEN
    ? 'Remote admin refused: SCAREBOOTH_ADMIN_TOKEN (or SCAREBOOTH_ADMIN_PIN) is not configured.'
    : 'Operator API is only available on the booth PC.';
  return json(res, 403, { ok: false, error: reason });
}
function adminLoginPage(res, targetPath = '/admin') {
  const romance = settings && settings.theme && settings.theme.name === 'romance';
  const title = htmlEsc((settings && settings.strip && settings.strip.title) || 'ScareBooth');
  const nextSafe = targetPath === '/gallery' ? '/gallery' : '/admin';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title} — Staff Sign In</title><link rel="icon" href="/assets/favicon.svg">
  <style>
    *{box-sizing:border-box}html,body{margin:0;min-height:100%;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
    body{display:grid;place-items:center;padding:24px;background:${romance ? 'linear-gradient(180deg,#ffe9f0,#f8c8d8)' : 'radial-gradient(ellipse at 50% 0%,#2a0a0e,#070405 65%)'};color:${romance ? '#4a152b' : '#efe7da'}}
    .card{width:min(92vw,400px);padding:28px 24px;border-radius:16px;background:${romance ? 'rgba(255,255,255,.94)' : 'rgba(18,9,10,.95)'};border:1px solid ${romance ? 'rgba(214,58,110,.3)' : 'rgba(224,36,47,.4)'};box-shadow:0 24px 60px rgba(0,0,0,.35);text-align:center}
    h1{margin:0 0 6px;font-size:24px;color:${romance ? '#b51d4e' : '#ff6b75'}}
    p{margin:0 0 18px;font-size:14px;opacity:.82;line-height:1.45}
    input{width:100%;padding:14px 16px;font-size:18px;border-radius:10px;border:1px solid ${romance ? 'rgba(214,58,110,.38)' : '#3a2a2b'};background:${romance ? '#fff' : '#070405'};color:inherit;text-align:center;letter-spacing:.08em}
    input:focus{outline:none;border-color:${romance ? '#d63a6e' : '#e0242f'}}
    button{width:100%;margin-top:14px;padding:14px 20px;font-size:17px;font-weight:700;border-radius:10px;border:none;cursor:pointer;background:${romance ? 'linear-gradient(180deg,#ef6f98,#d63a6e)' : 'linear-gradient(180deg,#b3121b,#6e0910)'};color:#fff}
    button:disabled{opacity:.55;cursor:default}
    .err{margin-top:12px;font-size:14px;color:${romance ? '#c2185b' : '#ff8a93'};min-height:1.3em}
  </style></head><body>
  <form class="card" id="loginForm" method="POST" action="/api/admin/login">
    <h1>🔒 Staff Console</h1>
    <p>${title}<br>Enter the operator PIN or token to continue.</p>
    <input type="password" id="pinInput" name="token" placeholder="PIN / Token" autocomplete="current-password" autofocus required>
    <input type="hidden" name="next" value="${nextSafe}">
    <button type="submit" id="subBtn">Unlock Console</button>
    <div class="err" id="errBox" role="alert"></div>
  </form>
  <script>(function(){
    var f=document.getElementById('loginForm'),inp=document.getElementById('pinInput'),btn=document.getElementById('subBtn'),err=document.getElementById('errBox');
    f.addEventListener('submit',function(e){
      e.preventDefault();err.textContent='';btn.disabled=true;
      fetch('/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:inp.value})})
        .then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d};});})
        .then(function(x){
          if(x.ok&&x.d&&x.d.ok){window.location.href='${nextSafe}';return;}
          err.textContent=(x.d&&x.d.error)||'Sign-in failed.';btn.disabled=false;inp.select();
        })
        .catch(function(){err.textContent='Network error — check connection to booth.';btn.disabled=false;});
    });
  })();</script></body></html>`;
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}
function safeJoin(base, rel) {
  const p = path.resolve(base, '.' + path.sep + rel);
  return p.startsWith(base + path.sep) || p === base ? p : null;
}
function lanUrls() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const virtual = /vEthernet|VirtualBox|VMware|Hyper-V|WSL|docker|Loopback|Bluetooth|tailscale|ZeroTier|vpn/i.test(name);
      const rank = (virtual ? 10 : 0) + (a.address.startsWith('192.168.') ? 0 : a.address.startsWith('10.') ? 1 : 2);
      out.push({ iface: name, ip: a.address, rank, url: `http://${a.address}:${PORT}/controller` });
    }
  }
  return out.sort((x, y) => x.rank - y.rank);
}

// ---- Staff Quick Recovery helpers & cooldowns -----------------------------
const recoveryCooldowns = { reprint: 0, reset: 0, test: 0 };
function checkRecoveryCooldown(key, ms) {
  const elapsed = Date.now() - (recoveryCooldowns[key] || 0);
  if (elapsed < ms) return Math.max(1, Math.ceil((ms - elapsed) / 1000));
  return 0;
}
async function findLatestCompletedSession() {
  const candidates = [];
  if (state.sessionId) candidates.push(state.sessionId);
  if (coupleCounter.lastSid && !candidates.includes(coupleCounter.lastSid)) candidates.push(coupleCounter.lastSid);
  for (const id of candidates) {
    if (/^[\w-]+$/.test(id) && fs.existsSync(sessionDir(id))) {
      const sf = stripFileOf(id);
      if (fs.existsSync(path.join(sessionDir(id), sf))) return { id, stripFile: sf };
    }
  }
  try {
    const rawIds = (await fsp.readdir(SESSIONS_DIR)).filter(f => /^[\w-]+$/.test(f));
    const withTime = await Promise.all(rawIds.map(async id => {
      try { const st = await fsp.stat(sessionDir(id)); return st.isDirectory() ? { id, t: st.mtimeMs } : null; } catch (_) { return null; }
    }));
    for (const item of withTime.filter(Boolean).sort((a, b) => b.t - a.t)) {
      const sf = stripFileOf(item.id);
      if (fs.existsSync(path.join(sessionDir(item.id), sf))) return { id: item.id, stripFile: sf };
    }
  } catch (_) {}
  return null;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
const PAGES = { '/': 'index.html', '/display': 'display.html', '/controller': 'controller.html', '/ipad': 'controller.html', '/admin': 'admin.html', '/gallery': 'gallery.html' };
const ADMIN_PAGES = new Set(['/admin', '/gallery', '/display']);

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);

  if (req.method === 'GET' && PAGES[p]) {
    if (ADMIN_PAGES.has(p) && !adminAllowed(req)) {
      if ((p === '/admin' || p === '/gallery') && REMOTE_ADMIN_ENABLED) return adminLoginPage(res, p);
      return forbidden(res);
    }
    return serveFile(req, res, path.join(PUBLIC_DIR, PAGES[p]));
  }

  // ---- Server-Sent Events --------------------------------------------------
  if (p === '/events' && req.method === 'GET') {
    const role = ['display', 'controller', 'admin'].includes(url.searchParams.get('role')) ? url.searchParams.get('role') : 'controller';
    if ((role === 'display' || role === 'admin') && !adminAllowed(req)) return denyAdminApi(req, res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate, no-transform',
      'Content-Encoding': 'identity',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (req.socket.setNoDelay) req.socket.setNoDelay(true);
    res.write('retry: 1500\n:' + ' '.repeat(2048) + '\n\n');
    const id = crypto.randomUUID();
    clients.set(id, { res, role, ip: req.socket.remoteAddress, since: Date.now() });
    req.socket.setKeepAlive(true);
    if (role === 'display') {
      if (primaryDisplay && clients.has(primaryDisplay) && primaryDisplay !== id) send(clients.get(primaryDisplay).res, 'command', { cmd: 'demoted' });
      primaryDisplay = id;
      log('Display connected', req.socket.remoteAddress);
    } else log(role, 'connected', req.socket.remoteAddress);
    send(res, 'hello', { id, role, build: BUILD_ID });
    send(res, 'settings', settingsPayload());
    send(res, 'state', publicState());
    if (role === 'admin') send(res, 'status', statusPayload());
    broadcast('state', publicState(), ['controller']);
    broadcastStatus();
    req.on('close', () => {
      clients.delete(id);
      log(role, 'disconnected', req.socket.remoteAddress);
      if (id === primaryDisplay) {
        primaryDisplay = null;
        // promote another display if one is still connected
        for (const [cid, c] of clients) if (c.role === 'display') primaryDisplay = cid;
        if (state.pendingCmd && !displayOnline()) {
          watchdog = clearTimer(watchdog);
          state.pendingCmd = null;
          if (state.phase === 'composing') startCompose.fail('The display disconnected.');
          else if (state.phase === 'shooting') failSession('The booth screen disconnected. Please ask a staff member for help.');
        }
        cameraStatus = { ...cameraStatus, ok: displayOnline() && cameraStatus.ok, message: displayOnline() ? cameraStatus.message : 'Display not connected' };
      }
      broadcast('state', publicState(), ['controller']);
      broadcastStatus();
    });
    return;
  }

  // ---- Guest controller ----------------------------------------------------
  if (p === '/api/control' && req.method === 'POST') {
    const body = await readJson(req);
    const r = handleControl(body);
    return json(res, r.ok ? 200 : 409, { ...r, state: publicState() });
  }
  if (p === '/api/state' && req.method === 'GET') return json(res, 200, publicState());

  // ---- Display reports & uploads ------------------------------------------
  if (p === '/api/display/report' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    return json(res, 200, handleDisplayReport(await readJson(req)));
  }
  if (p === '/api/upload' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    const sid = url.searchParams.get('session') || '';
    const name = url.searchParams.get('name') || '';
    if (!/^[\w-]+$/.test(sid) || !fs.existsSync(sessionDir(sid))) return json(res, 400, { ok: false, error: 'Unknown session' });
    if (!/^((thumbs\/)?((couple_\d+_)?(photo[1-4]|reaction_\d{2}|strip))|candidates\/(couple_\d+_)?photo[1-3]_\d{2})\.jpg$/.test(name)) return json(res, 400, { ok: false, error: 'Bad file name' });
    const buf = await readBody(req, 40 * 1024 * 1024);
    if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) return json(res, 400, { ok: false, error: 'Not a JPEG' });
    const dest = path.join(sessionDir(sid), name);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const wasEditedStrip = /^(couple_\d+_)?strip\.jpg$/.test(name) && url.searchParams.get('edited') === '1';
    if (wasEditedStrip) {
      const orig = path.join(sessionDir(sid), `${couplePrefix(sid)}strip_original.jpg`);
      if (!fs.existsSync(orig) && fs.existsSync(dest)) await fsp.copyFile(dest, orig);
      let picks = []; try { picks = JSON.parse(url.searchParams.get('picks') || '[]').map(v => str(v, 80)).slice(0, 4); } catch (_) {}
      updateMetaFor(sid, m => ({ stripEdited: { at: new Date().toISOString(), photos: picks } }));
      log('Strip edited for', sid, picks.join(', '));
    }
    await fsp.writeFile(dest, buf);
    if (wasEditedStrip) enqueueCloudSession(sid, { bumpNewest: true, forceStrip: true });
    return json(res, 200, { ok: true, url: sessionUrl(sid, name) });
  }
  // ---- session video (saved on this PC only; never served to other devices) ----
  if (p === '/api/video' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    const sid = url.searchParams.get('session') || '', seq = parseInt(url.searchParams.get('seq'), 10), ext = url.searchParams.get('ext') === 'mp4' ? 'mp4' : 'webm';
    if (!/^[\w-]+$/.test(sid) || !fs.existsSync(sessionDir(sid)) || !(seq >= 0)) return json(res, 400, { ok: false, error: 'Bad video upload' });
    const key = sid + '.' + ext, expected = videoSeq.get(key) || 0;
    if (seq !== expected) return json(res, 409, { ok: false, error: `Video piece ${seq} arrived out of order (expected ${expected})` });
    const buf = await readBody(req, 200 * 1024 * 1024);
    const pfx = couplePrefix(sid), vfile = pfx ? `${pfx}video.${ext}` : `interaction.${ext}`;
    await fsp[seq === 0 ? 'writeFile' : 'appendFile'](path.join(sessionDir(sid), vfile), buf);
    videoSeq.set(key, seq + 1);
    videoLastAt.set(key, Date.now());
    return json(res, 200, { ok: true });
  }
  if (p === '/api/video/end' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    const sid = url.searchParams.get('session') || '', ext = url.searchParams.get('ext') === 'mp4' ? 'mp4' : 'webm';
    if (!/^[\w-]+$/.test(sid)) return json(res, 400, { ok: false, error: 'Bad session' });
    const pfx = couplePrefix(sid), vfile = pfx ? `${pfx}video.${ext}` : `interaction.${ext}`;
    const f = path.join(sessionDir(sid), vfile);
    let bytes = 0; try { bytes = (await fsp.stat(f)).size; } catch (_) {}
    videoSeq.delete(sid + '.' + ext);
    videoLastAt.delete(sid + '.' + ext);
    if (bytes) {
      updateMetaFor(sid, { video: { file: vfile, bytes } });
      log('Session video saved:', sid, vfile, Math.round(bytes / 1024 / 1024 * 10) / 10, 'MB');
      enqueueCloudSession(sid, { bumpNewest: true });
    } else {
      pumpCloudQueue();
    }
    return json(res, 200, { ok: true, bytes });
  }
  // ---- lights ----
  if (p === '/api/lights/cue' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    const body = await readJson(req);
    if (!['idle', 'session', 'flash', 'scare', 'off'].includes(body.cue)) return json(res, 400, { ok: false, error: 'Unknown light cue' });
    if (!settings.lights.enabled && !settings.wiz.enabled) return json(res, 200, { ok: true, skipped: 'lights off' });
    if (settings.lights.enabled) lights.cue(body.cue, { ms: Number(body.ms) || undefined });
    wiz.cue(body.cue);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/wiz/discover' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    return json(res, 200, { ok: true, bulbs: await wiz.discover() });
  }
  if (p === '/api/lights/raw' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    const body = await readJson(req);
    const line = String(body.line || '').trim();
    if (!/^(ROOM|FLASH|PULSE|STRIP|BREATHE|OFF|PING|LEDS|NEON|NEONINV|FLASHINV)( \d{1,5}){0,5}$/.test(line)) return json(res, 400, { ok: false, error: 'Not a lights command' });
    if (!lights.status.connected) return json(res, 409, { ok: false, error: 'The lights aren’t connected.' });
    lights.send(line);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/lights/ports' && req.method === 'GET') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    return json(res, 200, { ok: true, ports: await lights.listPorts() });
  }
  if (p === '/api/lights/reconnect' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    if (settings.lights.enabled) lights.connect();
    return json(res, 200, { ok: true });
  }
  if (p === '/api/test-upload' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    const name = (url.searchParams.get('name') || '').replace(/[^\w.-]/g, '');
    const dir = path.join(DATA_DIR, 'tests', (url.searchParams.get('run') || 'run').replace(/[^\w-]/g, ''));
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, name || 'test.jpg'), await readBody(req, 40 * 1024 * 1024));
    return json(res, 200, { ok: true });
  }

  // ---- Remote Admin Login / Logout -----------------------------------------
  if (p === '/api/admin/login' && req.method === 'POST') {
    try {
      if (!REMOTE_ADMIN_ENABLED && !isLocal(req)) return denyAdminApi(req, res);
      const ip = clientIp(req);
      const rl = checkLoginRateLimit(ip);
      if (!rl.allowed) {
        res.setHeader('Retry-After', String(rl.retryAfterSec));
        return json(res, 429, { ok: false, retryAfterSec: rl.retryAfterSec, error: `Too many login attempts. Please wait ${rl.retryAfterSec}s and try again.` });
      }
      const ctype = String(req.headers['content-type'] || '');
      let candidate = '', nextPath = '/admin';
      if (ctype.includes('application/x-www-form-urlencoded')) {
        const raw = (await readBody(req, 16 * 1024)).toString('utf8');
        const params = new URLSearchParams(raw);
        candidate = String(params.get('token') || params.get('pin') || '').trim();
        if (params.get('next') === '/gallery') nextPath = '/gallery';
      } else {
        const body = await readJson(req);
        candidate = String(body.token ?? body.pin ?? '').trim();
      }
      if (!isLocal(req) && !safeTokenEqual(candidate, ADMIN_TOKEN)) {
        recordLoginFailure(ip);
        log('[auth] Failed remote admin login from', ip);
        return json(res, 401, { ok: false, error: 'Incorrect PIN or token.' });
      }
      loginAttempts.delete(ip);
      const expMs = Date.now() + ADMIN_SESSION_TTL_MS;
      const cookieVal = `${expMs}.${signAdminSession(expMs)}`;
      const isHttps = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
      const cookieHeader = `${ADMIN_COOKIE_NAME}=${cookieVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}${isHttps ? '; Secure' : ''}`;
      res.setHeader('Set-Cookie', cookieHeader);
      log('[auth] Remote admin authenticated from', ip);
      if (ctype.includes('application/x-www-form-urlencoded')) {
        res.writeHead(303, { Location: nextPath, 'Cache-Control': 'no-store' });
        return res.end();
      }
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 400, { ok: false, error: e.message || 'Invalid login request.' });
    }
  }
  if (p === '/api/admin/logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return json(res, 200, { ok: true });
  }

  // ---- Operator API --------------------------------------------------------
  if (p.startsWith('/api/') && !adminAllowed(req) && !['/api/control', '/api/state'].includes(p)) return denyAdminApi(req, res);

  if (p === '/api/settings' && req.method === 'GET') return json(res, 200, settingsPayload());
  if (p === '/api/settings' && req.method === 'POST') {
    const body = await readJson(req);
    const prevTheme = settings.theme.name;
    settings = sanitizeSettings(deepMerge(settings, body));
    if (settings.theme.name !== prevTheme && !body.questions && !body.instructions && !(body.strip && (body.strip.title || body.strip.footer))) {
      applyThemePresets(settings, prevTheme, settings.theme.name);
      settings = sanitizeSettings(settings);
    }
    if (body.scares && isObj(body.scares.profiles)) {
      for (const id of Object.keys(body.scares.profiles)) settings.scares.profiles[id] = sanitizeProfile(deepMerge(settings.scares.profiles[id] || defaultProfile(id), body.scares.profiles[id]), id);
    }
    saveSettings();
    broadcastSettings();
    return json(res, 200, { ok: true, ...settingsPayload() });
  }
  if (p === '/api/settings/reset' && req.method === 'POST') {
    settings = sanitizeSettings({}); saveSettings(); broadcastSettings();
    return json(res, 200, { ok: true, ...settingsPayload() });
  }
  if (p === '/api/scares' && req.method === 'POST') {
    const name = safeName(url.searchParams.get('name'));
    const ext = path.extname(name).toLowerCase();
    if (![...IMAGE_EXT, ...VIDEO_EXT].includes(ext)) return json(res, 400, { ok: false, error: `Unsupported file type “${ext}”. Use PNG/WebP/GIF/SVG images or MP4/WebM videos.` });
    const buf = await readBody(req, 300 * 1024 * 1024);
    if (!buf.length) return json(res, 400, { ok: false, error: 'Empty file' });
    const final = uniqueName(SCARES_DIR, name);
    await fsp.writeFile(path.join(SCARES_DIR, final), buf);
    const id = 'upload/' + final;
    if (!settings.scares.profiles[id]) settings.scares.profiles[id] = sanitizeProfile({}, id);
    if (url.searchParams.get('activate') !== '0') settings.scares.active = id;
    saveSettings(); broadcastSettings();
    log('Scare uploaded', final, buf.length, 'bytes');
    return json(res, 200, { ok: true, id, ...settingsPayload() });
  }
  if (p === '/api/scares' && req.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    if (!id.startsWith('upload/')) return json(res, 400, { ok: false, error: 'Built-in scares can’t be deleted' });
    const fp = safeJoin(SCARES_DIR, id.slice(7));
    if (!fp || !fs.existsSync(fp)) return json(res, 404, { ok: false, error: 'Not found' });
    await fsp.unlink(fp);
    delete settings.scares.profiles[id];
    if (settings.scares.active === id) settings.scares.active = BUILTIN_SCARES[0].id;
    saveSettings(); broadcastSettings();
    return json(res, 200, { ok: true, ...settingsPayload() });
  }
  if (p === '/api/sounds' && req.method === 'POST') {
    const name = safeName(url.searchParams.get('name'));
    if (!AUDIO_EXT.includes(path.extname(name).toLowerCase())) return json(res, 400, { ok: false, error: 'Use MP3, WAV, OGG or M4A audio.' });
    const final = uniqueName(SOUNDS_DIR, name);
    await fsp.writeFile(path.join(SOUNDS_DIR, final), await readBody(req, 50 * 1024 * 1024));
    if (url.searchParams.get('use') === 'music') settings.music.track = final; else settings.sound.sting = final;
    saveSettings(); broadcastSettings();
    return json(res, 200, { ok: true, ...settingsPayload() });
  }
  if (p === '/api/sounds' && req.method === 'DELETE') {
    const fp = safeJoin(SOUNDS_DIR, url.searchParams.get('id') || '');
    if (fp && fs.existsSync(fp)) await fsp.unlink(fp);
    if (settings.sound.sting === path.basename(fp || '')) settings.sound.sting = 'builtin';
    if (settings.music.track === path.basename(fp || '')) settings.music.track = 'builtin';
    saveSettings(); broadcastSettings();
    return json(res, 200, { ok: true, ...settingsPayload() });
  }
  if (p === '/api/admin/command' && req.method === 'POST') {
    const body = await readJson(req);
    const allowed = ['testScare', 'previewOverlay', 'testSound', 'testMusic', 'stopMusic', 'reloadCamera', 'reloadDisplay', 'testCapture', 'testPrint'];
    if (body.cmd === 'alignPrint') {
      // a strip with 1 mm frames on every edge, to measure how far the printer shifts / crops
      if (settings.print.method !== 'direct') return json(res, 200, { ok: false, error: 'The alignment print needs the “Print directly” method.' });
      directPrint(path.join(PUBLIC_DIR, 'assets', 'align-strip.jpg'), perSheet(settings.print.layout), settings.print.layout, 'ScareBooth alignment test', { noSafe: true })
        .then(() => printNotice(true, 'Alignment test sent. On each edge, note the first coloured frame you can see fully.'))
        .catch(e => printNotice(false, 'Alignment print failed: ' + e.message));
      return json(res, 200, { ok: true });
    }
    if (body.cmd === 'testPrint') {
      body.layout = settings.print.layout; body.copies = 1;
      if (settings.print.method === 'direct') {
        directPrint(path.join(PUBLIC_DIR, 'assets', 'test-strip.jpg'), perSheet(settings.print.layout), settings.print.layout, 'ScareBooth test print')
          .then(() => printNotice(true, `Test print sent to ${settings.print.printerName || 'the Windows default printer'}.`))
          .catch(e => printNotice(false, 'Test print failed: ' + e.message));
        return json(res, 200, { ok: true });
      }
    }
    if (!allowed.includes(body.cmd)) return json(res, 400, { ok: false, error: 'Unknown command' });
    if (body.cmd === 'testScare' && state.phase !== 'idle') return json(res, 409, { ok: false, error: 'Finish or cancel the current guest session before testing the scare.' });
    if (!sendToDisplay({ ...body })) return json(res, 409, { ok: false, error: 'The display page isn’t open. Open http://localhost:' + PORT + '/display on the booth monitor.' });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/printers' && req.method === 'GET') {
    try {
      const out = await runPowerShell('list-printers.ps1', [], 20000);
      const data = JSON.parse(out.slice(out.indexOf('{')));
      if (data.error) return json(res, 500, { ok: false, error: data.error });
      const printers = Array.isArray(data.printers) ? data.printers : (data.printers ? [data.printers] : []);
      return json(res, 200, { ok: true, default: data.default || '', printers });
    } catch (e) { return json(res, 200, { ok: false, error: e.message, printers: [] }); }
  }
  if (p === '/api/print-queue' && (req.method === 'GET' || req.method === 'POST')) {
    try {
      const body = req.method === 'POST' ? await readJson(req) : {};
      const action = req.method === 'POST' ? (body.action === 'clear' ? 'clear' : 'delete') : 'list';
      const args = ['-Action', action, '-Printer', String(body.printer ?? settings.print.printerName ?? '')];
      if (action === 'delete') args.push('-JobId', String(parseInt(body.jobId, 10) || 0));
      const out = await runPowerShell('print-queue.ps1', args, 15000);
      const data = JSON.parse(out.slice(out.indexOf('{')));
      if (data.error) return json(res, 500, { ok: false, error: data.error });
      if (req.method === 'POST') log('Print queue', action, action === 'delete' ? '#' + body.jobId : '(all)', 'on', data.printer || 'default printer');
      return json(res, 200, { ok: true, ...data });
    } catch (e) { return json(res, 200, { ok: false, error: e.message, jobs: [] }); }
  }
  if (p === '/api/admin/reprint' && req.method === 'POST') {
    const body = await readJson(req);
    const sid = String(body.sessionId || '');
    const copies = Number(body.copies);
    const sfile = /^[\w-]+$/.test(sid) && fs.existsSync(sessionDir(sid)) ? stripFileOf(sid) : 'strip.jpg';
    if (!/^[\w-]+$/.test(sid) || !fs.existsSync(path.join(sessionDir(sid), sfile))) return json(res, 404, { ok: false, error: 'That session has no strip.' });
    if (!Number.isInteger(copies) || copies < 1 || copies > 20) return json(res, 400, { ok: false, error: 'Choose 1–20 copies.' });
    if (settings.print.method === 'direct') {
      log('Reprint requested for', sid, copies, 'copies (direct)');
      directPrint(path.join(sessionDir(sid), sfile), copies, settings.print.layout, `ScareBooth reprint ${sid}`).then(sheets => {
        addPrints(sheets);
        updateMetaFor(sid, m => ({ reprints: (m.reprints || 0) + copies }));
        printNotice(true, `Reprinted ${copies} for ${sid}`); broadcastStatus();
      }).catch(e => { log('Reprint failed:', e.message); printNotice(false, 'Reprint failed: ' + e.message); });
      return json(res, 200, { ok: true });
    }
    if (state.phase === 'shooting' || state.phase === 'composing') return json(res, 409, { ok: false, error: 'A guest is taking photos right now — try again when they finish.' });
    const jobId = 'r' + (++reprintCounter);
    reprintJobs.set(jobId, sid);
    if (!sendToDisplay({ cmd: 'reprint', jobId, copies, stripUrl: sessionUrl(sid, sfile), layout: settings.print.layout })) {
      reprintJobs.delete(jobId);
      return json(res, 409, { ok: false, error: 'The booth display isn’t open, so nothing can print. Open the display first.' });
    }
    log('Reprint requested for', sid, copies, 'copies');
    return json(res, 200, { ok: true, jobId });
  }
  if (p === '/api/admin/restart-link' && req.method === 'POST') { tunnel.restarts = 0; startTunnel(); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/reset-prints' && req.method === 'POST') { printCounter = { total: 0 }; addPrints(0); broadcastStatus(); return json(res, 200, { ok: true }); }
  if (p === '/api/admin/cancel' && req.method === 'POST') {
    if (state.sessionId) rewindCoupleFor(state.sessionId);
    resetToIdle('Session cancelled by staff.');
    broadcastStatus();
    return json(res, 200, { ok: true, nextCouple: coupleCounter.next });
  }
  if (p === '/api/admin/couple' && req.method === 'POST') {
    const body = await readJson(req);
    if (body.action === 'cancelLast') {
      if (coupleCounter.lastSid && fs.existsSync(sessionDir(coupleCounter.lastSid))) {
        updateMetaFor(coupleCounter.lastSid, { cancelled: true, cancelledAt: new Date().toISOString() });
      }
      coupleCounter.next = Math.max(1, (coupleCounter.next || 1) - 1);
      saveCouples();
      log('Couple counter stepped back to Couple', coupleCounter.next, '(previous files kept)');
    } else if (body.next !== undefined) {
      const n = Math.round(clamp(body.next, 1, 99999, coupleCounter.next || 1));
      coupleCounter.next = n;
      saveCouples();
      log('Couple counter set to Couple', n);
    }
    broadcastStatus();
    return json(res, 200, { ok: true, nextCouple: coupleCounter.next });
  }
  if (p === '/api/admin/recovery/reprint-last' && req.method === 'POST') {
    try {
      if (!adminAllowed(req)) return denyAdminApi(req, res);
      if (!['idle', 'done'].includes(state.phase)) {
        return json(res, 409, { ok: false, active: true, phase: state.phase, error: `A guest session is actively in progress (${state.phase}). Wait until it finishes before reprinting.` });
      }
      const waitSec = checkRecoveryCooldown('reprint', 10000);
      if (waitSec > 0) {
        res.setHeader('Retry-After', String(waitSec));
        return json(res, 429, { ok: false, retryAfterSec: waitSec, error: `Reprint cooldown active — wait ${waitSec}s to prevent accidental double-prints.` });
      }
      const found = await findLatestCompletedSession();
      if (!found) return json(res, 404, { ok: false, error: 'No completed photo strip found to reprint yet.' });
      const { id: sid, stripFile: sfile } = found;
      const cNo = coupleNumOf(sid);
      const label = cNo ? `Couple ${cNo}` : sid;
      recoveryCooldowns.reprint = Date.now();
      if (settings.print.method === 'direct') {
        log('[recovery] Reprint last strip requested for', sid, '(direct)');
        directPrint(path.join(sessionDir(sid), sfile), 1, settings.print.layout, `ScareBooth recovery reprint ${sid}`).then(sheets => {
          addPrints(sheets);
          updateMetaFor(sid, m => ({ reprints: (m.reprints || 0) + 1 }));
          printNotice(true, `Reprinted last strip (${label})`);
          broadcastStatus();
        }).catch(e => {
          log('[recovery] Reprint failed:', e.message);
          printNotice(false, 'Recovery reprint failed: ' + e.message);
        });
        return json(res, 200, { ok: true, sessionId: sid, coupleNo: cNo, cooldownSec: 10, message: `Reprinting strip for ${label}…` });
      }
      const jobId = 'r' + (++reprintCounter);
      reprintJobs.set(jobId, sid);
      if (!sendToDisplay({ cmd: 'reprint', jobId, copies: 1, stripUrl: sessionUrl(sid, sfile), layout: settings.print.layout })) {
        reprintJobs.delete(jobId);
        recoveryCooldowns.reprint = 0;
        return json(res, 409, { ok: false, error: 'The booth display isn’t open, so browser printing cannot run.' });
      }
      log('[recovery] Reprint last strip requested for', sid, '(display)');
      return json(res, 200, { ok: true, sessionId: sid, coupleNo: cNo, jobId, cooldownSec: 10, message: `Reprinting strip for ${label}…` });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message || 'Recovery reprint failed.' });
    }
  }
  if (p === '/api/admin/recovery/reset-session' && req.method === 'POST') {
    try {
      if (!adminAllowed(req)) return denyAdminApi(req, res);
      const body = await readJson(req);
      const force = body && body.force === true;
      if (state.phase !== 'idle' && !force) {
        const cNo = coupleNumOf(state.sessionId) || state.queueNo || null;
        return json(res, 409, {
          ok: false,
          active: true,
          requiresForce: true,
          phase: state.phase,
          sessionId: state.sessionId,
          coupleNo: cNo,
          error: `Guest session${cNo ? ' (Couple ' + cNo + ')' : ''} is currently in "${state.phase}". Confirm Force Reset only if the booth is genuinely stuck.`,
        });
      }
      const waitSec = checkRecoveryCooldown('reset', 3000);
      if (waitSec > 0) {
        res.setHeader('Retry-After', String(waitSec));
        return json(res, 429, { ok: false, retryAfterSec: waitSec, error: `Please wait ${waitSec}s before resetting again.` });
      }
      recoveryCooldowns.reset = Date.now();
      const wasPhase = state.phase, wasSid = state.sessionId;
      watchdog = clearTimer(watchdog);
      inactivityTimer = clearTimer(inactivityTimer);
      doneTimer = clearTimer(doneTimer);
      nextShotTimer = clearTimer(nextShotTimer);
      if (wasPhase === 'idle') {
        state.pendingCmd = null;
        broadcastStatus();
        log('[recovery] Cleared idle timers');
        return json(res, 200, { ok: true, wasIdle: true, phase: 'idle', nextCouple: coupleCounter.next, message: 'Booth is already idle — cleared any hung timers.' });
      }
      if (wasSid && !state.stripUrl) rewindCoupleFor(wasSid);
      resetToIdle('Session reset by staff Quick Recovery.');
      broadcastStatus();
      log('[recovery] Force-reset stuck session from phase', wasPhase, wasSid || '-');
      return json(res, 200, { ok: true, forced: true, phase: 'idle', nextCouple: coupleCounter.next, message: `Session safely reset to idle (next: Couple ${coupleCounter.next}).` });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message || 'Session reset failed.' });
    }
  }
  if (p === '/api/admin/recovery/test-lights-mic' && req.method === 'POST') {
    try {
      if (!adminAllowed(req)) return denyAdminApi(req, res);
      if (state.phase !== 'idle') {
        return json(res, 409, { ok: false, active: true, phase: state.phase, error: `Cannot test lights & mic while a guest session is running (${state.phase}). Wait until the booth is idle.` });
      }
      const waitSec = checkRecoveryCooldown('test', 5000);
      if (waitSec > 0) {
        res.setHeader('Retry-After', String(waitSec));
        return json(res, 429, { ok: false, retryAfterSec: waitSec, error: `Please wait ${waitSec}s before running another hardware check.` });
      }
      recoveryCooldowns.test = Date.now();
      const usbOn = !!(settings.lights && settings.lights.enabled);
      const wizOn = !!(settings.wiz && settings.wiz.enabled);
      if (usbOn) {
        try { lights.cue('flash', { ms: 600 }); setTimeout(() => { if (state.phase === 'idle') lights.cue('idle'); }, 750); } catch (_) {}
      }
      if (wizOn) {
        try { wiz.cue('session'); setTimeout(() => { if (state.phase === 'idle') wiz.cue('idle'); }, 900); } catch (_) {}
      }
      const mh = effectiveMicHealth();
      const mics = Array.isArray(cameraStatus.mics) ? cameraStatus.mics : [];
      const lightSummary = (!usbOn && !wizOn)
        ? 'Lights off in settings'
        : [usbOn ? (lights.status && lights.status.connected ? `USB lights pulsed (${lights.status.port})` : 'USB lights disconnected') : null, wizOn ? 'WiZ pulse sent' : null].filter(Boolean).join(' + ');
      const micSummary = !settings.record || !settings.record.enabled || !settings.record.audio
        ? 'Mic recording disabled'
        : !displayOnline()
          ? 'Display offline (cannot inspect mics)'
          : mics.length === 0
            ? '⚠ 0 microphones detected!'
            : `${mics.length} mic(s) connected (${mh.micDeviceLabel || mics[0].label || 'Default'}) · status: ${mh.micStatusReason}` +
              (lastMicHealth ? ` · last session detected=${lastMicHealth.micAudioDetected} (peak ${(Number(lastMicHealth.micPeakRms) || 0).toFixed(4)})` : '');
      log('[recovery] Lights & Mic check —', lightSummary, '|', micSummary);
      return json(res, 200, {
        ok: true,
        cooldownSec: 5,
        lights: { usbEnabled: usbOn, usbConnected: !!(lights.status && lights.status.connected), wizEnabled: wizOn, summary: lightSummary },
        mic: { ...mh, connectedCount: mics.length, devices: mics.map(d => d.label), lastSession: lastMicHealth, summary: micSummary },
        message: `${lightSummary} · ${micSummary}`,
      });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message || 'Hardware test failed.' });
    }
  }
  if (p === '/api/admin/cloud/pause' && req.method === 'POST') {
    try {
      if (!adminAllowed(req)) return denyAdminApi(req, res);
      const body = await readJson(req);
      const pause = body && body.paused !== undefined ? !!body.paused : !cloudState.operatorPaused;
      setCloudOperatorPaused(pause);
      return json(res, 200, { ok: true, cloudUpload: cloudStatusPayload() });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message || 'Could not toggle upload queue.' });
    }
  }
  if (p === '/api/admin/cloud/retry' && req.method === 'POST') {
    try {
      if (!adminAllowed(req)) return denyAdminApi(req, res);
      const retried = await retryFailedCloudUploads();
      return json(res, 200, { ok: true, retried, cloudUpload: cloudStatusPayload() });
    } catch (e) {
      return json(res, 500, { ok: false, error: e.message || 'Could not retry failed uploads.' });
    }
  }
  if (p === '/api/status' && req.method === 'GET') return json(res, 200, statusPayload());
  if (p === '/api/admin/session-photos' && req.method === 'GET') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    const sid = url.searchParams.get('id') || '';
    if (!/^[\w-]+$/.test(sid) || !fs.existsSync(sessionDir(sid))) return json(res, 404, { ok: false, error: 'Unknown session' });
    const dir = sessionDir(sid), pfx = couplePrefix(sid);
    const ls = async d => { try { return (await fsp.readdir(path.join(dir, d))).sort(); } catch (_) { return []; } };
    const top = await ls(''), cands = await ls('candidates');
    let meta = {}; try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'session.json'), 'utf8')); } catch (_) {}
    const base = u => (u ? String(u).split('?')[0].split('/').pop() : null);
    const slots = [1, 2, 3].map(n => {
      const mainPhoto = top.find(f => f === `${pfx}photo${n}.jpg` || f === `photo${n}.jpg`);
      const files = [...(mainPhoto ? [mainPhoto] : []), ...cands.filter(f => new RegExp(`^(couple_\\d+_)?photo${n}_\\d{2}\\.jpg$`).test(f)).map(f => 'candidates/' + f)];
      const edited = meta.stripEdited && meta.stripEdited.photos && meta.stripEdited.photos[n - 1];
      return { files, current: files.includes(edited) ? edited : files[0] || null };
    });
    const reactions = top.filter(f => /^(couple_\d+_)?reaction_\d{2}\.jpg$/.test(f));
    const editedR = meta.stripEdited && meta.stripEdited.photos && meta.stripEdited.photos[3];
    const metaR = base(meta.photos && meta.photos[3]) || (meta.selected >= 0 && meta.reactions && meta.reactions[meta.selected] ? base(meta.reactions[meta.selected].url) : null) || meta.autoSelectedReaction;
    slots.push({ files: reactions, current: reactions.includes(editedR) ? editedR : reactions.includes(metaR) ? metaR : reactions[0] || null });
    const origName = top.includes(`${pfx}strip_original.jpg`) ? `${pfx}strip_original.jpg` : 'strip_original.jpg';
    return json(res, 200, { ok: true, id: sid, base: sessionUrl(sid, ''), stripFile: stripFileOf(sid), slots, hasOriginal: top.includes(origName) });
  }
  if (p === '/api/admin/restore-strip' && req.method === 'POST') {
    if (!adminAllowed(req)) return denyAdminApi(req, res);
    const sid = String((await readJson(req)).sessionId || '');
    if (!/^[\w-]+$/.test(sid) || !fs.existsSync(sessionDir(sid))) return json(res, 404, { ok: false, error: 'Unknown session.' });
    const pfx = couplePrefix(sid);
    const orig = fs.existsSync(path.join(sessionDir(sid), `${pfx}strip_original.jpg`)) ? path.join(sessionDir(sid), `${pfx}strip_original.jpg`) : path.join(sessionDir(sid), 'strip_original.jpg');
    if (!fs.existsSync(orig)) return json(res, 404, { ok: false, error: 'No original strip saved for that session.' });
    await fsp.copyFile(orig, path.join(sessionDir(sid), stripFileOf(sid)));
    updateMetaFor(sid, m => ({ stripEdited: null }));
    log('Strip restored to the original for', sid);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/sessions' && req.method === 'GET') {
    const rawIds = (await fsp.readdir(SESSIONS_DIR)).filter(f => /^[\w-]+$/.test(f));
    const withTime = await Promise.all(rawIds.map(async id => {
      try { const st = await fsp.stat(sessionDir(id)); return st.isDirectory() ? { id, t: st.mtimeMs } : null; } catch (_) { return null; }
    }));
    const ids = withTime.filter(Boolean).sort((a, b) => b.t - a.t).slice(0, 300).map(x => x.id);
    const out = [];
    for (const id of ids) {
      const dir = sessionDir(id);
      let files = []; try { files = await fsp.readdir(dir); } catch (_) { continue; }
      const sfile = files.find(f => /^(couple_\d+_)?strip\.jpg$/.test(f));
      const vfile = files.find(f => /^(couple_\d+_video|interaction)\.(mp4|webm)$/.test(f));
      let meta = {}; try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')); } catch (_) {}
      out.push({
        id, coupleNo: meta.coupleNo || coupleNumOf(id) || null, cancelled: !!meta.cancelled,
        strip: sfile ? sessionUrl(id, sfile) : null,
        photos: files.filter(f => /^(couple_\d+_)?photo\d\.jpg$/.test(f)).length,
        reactions: files.filter(f => /^(couple_\d+_)?reaction_\d+\.jpg$/.test(f)).length,
        video: vfile ? sessionUrl(id, vfile) : null,
        folder: dir, prints: (meta.prints || 0) + (meta.reprints || 0),
        micAudioDetected: typeof meta.micAudioDetected === 'boolean' ? meta.micAudioDetected : null,
        micStatusReason: meta.micStatusReason || null,
        micPeakRms: meta.micPeakRms ?? null,
      });
    }
    return json(res, 200, { ok: true, dataDir: DATA_DIR, sessionsDir: SESSIONS_DIR, nextCouple: coupleCounter.next || 1, sessions: out });
  }

  // ---- Media ---------------------------------------------------------------
  if (p.startsWith('/d/') && (req.method === 'GET' || req.method === 'HEAD')) return serveShare(req, res, url, p);
  if (p.startsWith('/sessions/') && (req.method === 'GET' || req.method === 'HEAD')) {
    // Other devices may only see the session in progress (the iPad's reaction picker); everything else is PC-only.
    const sidReq = p.split('/')[2];
    const rel = p.split('/').slice(3).join('/');
    if (!adminAllowed(req) && (sidReq !== state.sessionId || !/^((thumbs\/)?(couple_\d+_)?(photo[1-4]|reaction_\d{2})|(couple_\d+_)?strip)\.jpg$/.test(rel))) return forbidden(res);
    const fp = safeJoin(SESSIONS_DIR, p.slice('/sessions/'.length));
    if (!fp) return notFound(res);
    const fname = path.basename(fp);
    const dl = url.searchParams.get('download') ? (/^couple_\d+_/.test(fname) ? fname : `ScareBooth_${path.basename(path.dirname(fp))}_${fname}`) : null;
    return serveFile(req, res, fp, { download: dl, cache: 'private, max-age=3600' });
  }
  if (p.startsWith('/media/scares/')) { const fp = safeJoin(SCARES_DIR, p.slice(14)); return fp ? serveFile(req, res, fp) : notFound(res); }
  if (p.startsWith('/media/sounds/')) { const fp = safeJoin(SOUNDS_DIR, p.slice(14)); return fp ? serveFile(req, res, fp) : notFound(res); }

  if (req.method === 'GET' || req.method === 'HEAD') {
    const fp = safeJoin(PUBLIC_DIR, p);
    if (fp) return serveFile(req, res, fp, { cache: /\.woff2$/.test(fp) ? 'public, max-age=86400' : 'no-cache' });
  }
  notFound(res);
}

const qrScannedFor = new Set();
function findSharedStrip(dir) {
  try {
    return fs.readdirSync(dir).find(f => /^(couple_\d+_)?strip\.(jpg|jpeg|png)$/i.test(f)) || null;
  } catch (_) { return null; }
}
function serveShare(req, res, url, p) {
  const parts = p.split('/');
  if (parts.length > 4) return notFound(res);
  const [, , token, file] = parts;
  const sid = shareTokens.get(token || '');
  if (!sid || !settings.share.enabled) return sharePage(res, null);
  const dir = sessionDir(sid);
  if (file === 'download' || (!file && url.searchParams.get('download'))) {
    const sfile = findSharedStrip(dir);
    if (!sfile) return notFound(res);
    const ext = path.extname(sfile).toLowerCase() === '.png' ? '.png' : '.jpg';
    return serveFile(req, res, path.join(dir, sfile), { download: `scarebooth-strip${ext}`, cache: 'no-store' });
  }
  if (!file) {
    // the guests scanned the QR code: the session video can finish (a few seconds later, for their reaction)
    if (!qrScannedFor.has(sid)) {
      qrScannedFor.add(sid); log('QR code scanned for', sid);
      if (state.sessionId === sid) sendToDisplay({ cmd: 'qrScanned', sessionId: sid });
    }
    return sharePage(res, sid, token);
  }
  if (!/^(couple_\d+_)?(strip|photo[1-3]|reaction_\d{2})\.(jpg|jpeg|png)$/i.test(file)) return notFound(res);
  const isStrip = /^(couple_\d+_)?strip\./i.test(file);
  const ext = path.extname(file).toLowerCase() === '.png' ? '.png' : '.jpg';
  const wantDl = !!url.searchParams.get('download');
  const dl = wantDl ? (isStrip ? `scarebooth-strip${ext}` : `scarebooth-${file.replace(/[^\w.-]+/g, '-')}`) : null;
  return serveFile(req, res, path.join(dir, file), { download: dl, cache: wantDl ? 'no-store' : (isStrip ? 'no-cache' : 'private, max-age=3600') });
}

function htmlEsc(v) { return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
/**
 * Hybrid best-of-both download enhancement:
 * - Android Chrome & Android built-in Camera QR scanners: NEVER hijacked — the native <a href="/d/<token>/download" download="scarebooth-strip.jpg">
 *   HTTP attachment download runs directly (zero double-fetch on Android, zero navigator.share hang in Android WebViews).
 * - iPhone / iPad Safari (HTTPS): opens the native iOS Share Sheet ("Save Image" -> Apple Photos Camera Roll instead of the Files app).
 * - Social chat apps (WeChat, Instagram, XiaoHongShu, WhatsApp, etc.) & iOS fallback: opens a full-screen press-and-hold viewer.
 */
function saveEnhancer(token, T, file, dlName, mime) {
  const src = `/d/${token}/${file}`;
  return `<div id="viewer" role="dialog"><img src="${src}" alt=""><p>${T.hold}</p><button type="button" id="vclose">${T.close}</button></div>
<script>(function(){
  var btn=document.getElementById('dl'),viewer=document.getElementById('viewer'),iosFile=null,ua=navigator.userAgent||'';
  var socialInApp=/MicroMessenger|WeChat|Instagram|FBAN|FBAV|FB_IAB|Line\\/|WhatsApp|TikTok|musical_ly|Snapchat|Twitter|XiaoHongShu|Weibo|QQ\\//i.test(ua);
  var ios=/iPhone|iPad|iPod/i.test(ua)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
  if(ios&&!socialInApp&&window.isSecureContext&&navigator.canShare&&window.File){
    fetch('${src}').then(function(r){return r.blob();}).then(function(b){
      var f=new File([b],'${dlName}',{type:'${mime}'});
      if(navigator.canShare({files:[f]}))iosFile=f;
    }).catch(function(){});
  }
  function show(){viewer.classList.add('on');}
  document.getElementById('vclose').onclick=function(){viewer.classList.remove('on');};
  btn.addEventListener('click',function(e){
    if(ios&&iosFile){e.preventDefault();navigator.share({files:[iosFile]}).catch(function(err){if(err&&err.name!=='AbortError')show();});return;}
    if(socialInApp||ios){e.preventDefault();show();}
  });
})();</script>`;
}
function sharePage(res, sid, token) {
  const theme = settings.theme.name, title = htmlEsc(settings.strip.title || 'ScareBooth');
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — your photos</title><link rel="icon" href="/assets/favicon.svg"><link rel="stylesheet" href="/css/theme.css"><link rel="stylesheet" href="/css/romance.css"><style>
    html,body{height:auto;min-height:100%;overflow-x:hidden;overflow-y:auto;-webkit-overflow-scrolling:touch}
    body{background:radial-gradient(ellipse at 50% 0%,#2a0a0e,#070405 60%);text-align:center;padding:28px 18px 60px}
    body.theme-romance{background:linear-gradient(180deg,#ffe9f0,#fbd3e0)}
    .logo{font-size:clamp(34px,11vw,56px);margin:6px 0 4px}.strip{width:min(78vw,340px);margin:18px auto;display:block;box-shadow:0 20px 50px #000,0 0 40px rgba(179,18,27,.35)}
    .strip,.grid img,#viewer img{-webkit-touch-callout:default;-webkit-user-select:auto;user-select:auto;pointer-events:auto}
    .btn{text-decoration:none;display:inline-flex;align-items:center;justify-content:center;width:min(90vw,420px)}
    p{color:var(--ash);font-size:16px;line-height:1.5;max-width:520px;margin:14px auto}
    .scanner-note{font-size:14px;line-height:1.45;margin:12px auto 6px;padding:10px 14px;max-width:420px;border-radius:12px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.14);color:var(--bone)}
    body.theme-romance .scanner-note{background:rgba(255,255,255,.72);border-color:rgba(214,58,110,.26);color:#5b1a35}
    #viewer{position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.92);display:none;flex-direction:column;align-items:center;justify-content:center;padding:16px}#viewer.on{display:flex}#viewer img{max-width:92vw;max-height:78vh}#viewer p{color:#fff;margin:14px auto 8px}#viewer button{background:none;border:1px solid #fff8;color:#fff;border-radius:999px;padding:8px 22px;font-size:16px}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;max-width:520px;margin:18px auto}
    .grid img{width:100%;display:block;border:2px solid #2a1c1d}
    body.theme-romance.share .grid img{border:4px solid #fff;border-radius:6px;box-shadow:0 6px 18px rgba(122,24,56,.15)}
    h2{font-family:var(--font-type);font-weight:normal;color:var(--bone);margin-top:34px}</style></head><body class="${theme === 'horror' ? 'grain theme-horror' : 'theme-romance share'}">`;
  let body;
  if (!sid) body = `<div class="logo">${title}</div><p>This photo link isn’t available (it may have been removed, or sharing is switched off).</p>`;
  else {
    const dir = sessionDir(sid);
    const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    let meta = {}; try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')); } catch (_) {}
    const pick = meta.autoSelectedReaction || (Array.isArray(meta.reactions) && meta.selected >= 0 && meta.reactions[meta.selected] ? meta.reactions[meta.selected].file : null);
    const sfile = files.find(f => /^(couple_\d+_)?strip\.(jpg|jpeg|png)$/i.test(f));
    const isPng = sfile && path.extname(sfile).toLowerCase() === '.png';
    const dlName = isPng ? 'scarebooth-strip.png' : 'scarebooth-strip.jpg';
    const dlMime = isPng ? 'image/png' : 'image/jpeg';
    const singles = [1, 2, 3].map(n => files.find(f => new RegExp(`^(couple_\\d+_)?photo${n}\\.(jpg|jpeg|png)$`, 'i').test(f))).concat([pick]).filter(f => f && files.includes(f));
    // in the language the guests chose at the booth
    const zh = meta.lang === 'zh', both = !meta.lang || meta.lang === 'both';
    const TZ = {
      eyebrow: theme === 'horror' ? '你活下来了' : '从此幸福快乐', alt: '你们的照片条', dl: '下载照片条',
      howto: '<b>iPhone：</b>点“下载照片条”选择<b>存储图像</b>，或长按照片存储。<b>安卓：</b>点“下载照片条”，或长按图片保存。',
      making: '照片条还在制作中——请稍后刷新。', singles: '单张照片', hold: '长按照片，选择“存储到照片”或“保存图片”。', close: '关闭',
    };
    const TE = {
      eyebrow: theme === 'horror' ? 'You survived' : 'Happily ever after', alt: 'Your photo strip', dl: 'Download strip',
      howto: '<b>iPhone:</b> tap Download strip → <b>Save Image</b> (or press and hold the strip). <b>Android:</b> tap Download strip, or long-press the image.',
      making: 'Your strip is still being made — refresh in a moment.', singles: 'Single photos', hold: 'Press and hold the picture, then choose Save.', close: 'Close',
    };
    const T = zh ? TZ : !both ? TE : Object.fromEntries(Object.keys(TE).map(k => [k, k === 'howto' || k === 'making' || k === 'hold' ? `${TE[k]}<br>${TZ[k]}` : `${TE[k]} · ${TZ[k]}`]));
    const scannerZh = (zh || both) ? `<span class="l-zh">使用内置扫码器？请长按上方照片保存，或在 Chrome 浏览器中打开。</span>` : '';
    body = `<div class="eyebrow">${T.eyebrow}</div><div class="logo">${title}</div>` +
      (sfile ? `<img class="strip" src="/d/${token}/${sfile}" alt="${T.alt}">
      <a class="btn" id="dl" href="/d/${token}/download" download="${dlName}">${T.dl}</a>
      <p class="scanner-note">Using an in-app QR scanner? Long-press the photo above to save, or open in Chrome.${scannerZh}</p>
      <p>${T.howto}</p>` + saveEnhancer(token, T, sfile, dlName, dlMime) : `<p>${T.making}</p>`) +
      (singles.length ? `<h2>${T.singles}</h2><div class="grid">${singles.map(f => `<img src="/d/${token}/${f}" alt="">`).join('')}</div>` : '');
  }
  res.writeHead(sid ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(head + body + '</body></html>');
}

const server = http.createServer((req, res) => {
  route(req, res).catch(err => {
    log('Request error', req.method, req.url, err.message);
    if (!res.headersSent) json(res, err.status || 500, { ok: false, error: err.message || 'Server error' });
    else try { res.end(); } catch (_) {}
  });
});
server.keepAliveTimeout = 65000;
server.requestTimeout = 0; // allow long SSE streams and big uploads

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ERROR: Port ${PORT} is already in use.\n  Is ScareBooth already running in another window? Close it, or set a different port:\n     set PORT=8090 && start-scarebooth.bat\n`);
  } else console.error('Server error:', err);
  process.exit(1);
});

server.listen(PORT, '0.0.0.0', () => {
  const lines = [
    '',
    '  ╔══════════════════════════════════════════════════════╗',
    '  ║                  S C A R E B O O T H                 ║',
    '  ╚══════════════════════════════════════════════════════╝',
    '',
    `  Display (booth monitor):  http://localhost:${PORT}/display`,
    `  Operator console:         http://localhost:${PORT}/admin`,
    '  iPad controller (same Wi-Fi):',
    ...(() => {
      // hide VirtualBox / VMware / Hyper-V adapters: the iPad can never reach those
      const all = lanUrls(), real = all.filter(u => u.rank < 10), list = real.length ? real : all;
      return list.length ? list.map(u => `     ${u.url}    (${u.iface})`) : ['     (no network adapter found — connect the PC to Wi-Fi/LAN)'];
    })(),
    ...(REMOTE_ADMIN_ENABLED ? [
      '  Remote operator console (PIN/token protected):',
      ...(() => {
        const all = lanUrls(), real = all.filter(u => u.rank < 10), list = real.length ? real : all;
        return list.map(u => `     http://${u.ip}:${PORT}/admin    (${u.iface})`);
      })(),
    ] : []),
    ...(ALLOW_REMOTE_ADMIN && !ADMIN_TOKEN ? [
      '  ⚠ WARNING: SCAREBOOTH_ALLOW_REMOTE_ADMIN=1 is set WITHOUT SCAREBOOTH_ADMIN_TOKEN!',
      '    Remote /admin access is REFUSED (fail-closed) until SCAREBOOTH_ADMIN_TOKEN is set.',
    ] : []),
    '',
    `  Photos are saved in: ${SESSIONS_DIR}`,
    '  Keep this window open while the booth is running. Press Ctrl+C to stop.',
    '',
  ];
  console.log(lines.join('\n'));
  log('Server listening on port', PORT);
  if (ALLOW_REMOTE_ADMIN && !ADMIN_TOKEN) {
    log('WARNING: SCAREBOOTH_ALLOW_REMOTE_ADMIN=1 set without SCAREBOOTH_ADMIN_TOKEN / SCAREBOOTH_ADMIN_PIN — refusing all remote /admin connections (fail-closed).');
  } else if (REMOTE_ADMIN_ENABLED) {
    log('Remote /admin authentication enabled (token/PIN required for non-localhost requests).');
  }
});

// ===========================================================================
// Internet download links (Option A): a Cloudflare quick tunnel to a PUBLIC-ONLY server.
// The public server listens on 127.0.0.1 only and serves nothing but the download pages,
// so the console, display and settings are never reachable from the internet.
// ===========================================================================
const PUBLIC_PORT = parseInt(process.env.SCAREBOOTH_PUBLIC_PORT || String(PORT + 1), 10);
const PUBLIC_FILES = new Set(['/css/theme.css', '/css/romance.css', '/assets/favicon.svg', '/assets/florals-corner.svg']);
const tunnel = { status: 'off', url: null, message: '', nonce: crypto.randomBytes(12).toString('hex'), proc: null, restarts: 0, fails: 0, timer: null, healthTimer: null };

const publicServer = http.createServer((req, res) => {
  (async () => {
    const url = new URL(req.url, 'http://x');
    let p; try { p = decodeURIComponent(url.pathname); } catch (_) { return notFound(res); }
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res);
    if (p === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end('scarebooth-ok ' + tunnel.nonce); }
    if (p.startsWith('/d/')) return serveShare(req, res, url, p);
    if (PUBLIC_FILES.has(p) || /^\/fonts\/[\w.-]+\.woff2$/.test(p)) return serveFile(req, res, path.join(PUBLIC_DIR, p), { cache: p.startsWith('/fonts/') ? 'public, max-age=86400' : 'no-cache' });
    return notFound(res);
  })().catch(() => { if (!res.headersSent) notFound(res); });
});
publicServer.on('error', e => log('Public download server error:', e.message));
publicServer.listen(PUBLIC_PORT, '127.0.0.1', () => log('Public download server on 127.0.0.1:' + PUBLIC_PORT));

function tunnelInfo() { return { status: tunnel.status, url: tunnel.url, message: tunnel.message, mode: settings.share.mode }; }
function setTunnel(patch) {
  const before = JSON.stringify(tunnelInfo());
  Object.assign(tunnel, patch);
  if (JSON.stringify(tunnelInfo()) !== before) {
    if (patch.status) log('Internet sharing:', tunnel.status, tunnel.url || '', tunnel.message || '');
    broadcastStatus();
    broadcast('state', publicState());
  }
}
function findCloudflared() {
  const exe = IS_WIN ? 'cloudflared.exe' : 'cloudflared';
  const candidates = [process.env.SCAREBOOTH_CLOUDFLARED, path.join(ROOT, 'tools', exe)];
  if (IS_WIN) candidates.push(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', exe), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', exe));
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) { const c = path.join(dir, exe); if (dir && fs.existsSync(c)) return c; }
  return null;
}
function stopTunnel() {
  clearTimeout(tunnel.timer); clearInterval(tunnel.healthTimer);
  if (tunnel.proc) { const pr = tunnel.proc; tunnel.proc = null; try { pr.kill(); } catch (_) {} }
}
function checkHealth() {
  if (!tunnel.url) return;
  const target = (process.env.SCAREBOOTH_TUNNEL_HEALTH_BASE || tunnel.url) + '/healthz';
  const mod = target.startsWith('https:') ? https : http;
  const req = mod.get(target, { timeout: 8000, headers: { 'Cache-Control': 'no-cache' } }, res => {
    let body = ''; res.on('data', d => { body += d; if (body.length > 200) res.destroy(); });
    res.on('end', () => {
      if (res.statusCode === 200 && body.includes(tunnel.nonce)) { tunnel.fails = 0; tunnel.restarts = 0; setTunnel({ status: 'online', message: '' }); }
      else onHealthFail('the link answered, but not from this booth');
    });
  });
  req.on('timeout', () => req.destroy(new Error('timed out')));
  req.on('error', e => onHealthFail(e.message));
}
function onHealthFail(why) {
  tunnel.fails++;
  // a brand-new quick tunnel can take a little while before its address works
  if (tunnel.status === 'starting' && tunnel.fails < 8) return;
  if (tunnel.fails >= 2) setTunnel({ status: 'offline', message: 'Internet link not reachable (' + why + '). Using booth Wi-Fi QR codes for now.' });
  if (tunnel.fails >= 6 && !settings.share.customUrl && !process.env.SCAREBOOTH_TUNNEL_MOCK_URL) restartTunnel('link stopped responding');
}
function restartTunnel(why) {
  stopTunnel();
  const delay = Math.min(60000, 5000 * Math.pow(2, tunnel.restarts++));
  setTunnel({ status: 'offline', url: null, message: `Reconnecting (${why})…` });
  tunnel.timer = setTimeout(startTunnel, delay);
}
function startTunnel() {
  stopTunnel();
  tunnel.fails = 0;
  if (!settings.share.enabled || settings.share.mode === 'wifi') { setTunnel({ status: 'off', url: null, message: '' }); return; }
  const startHealth = () => { clearInterval(tunnel.healthTimer); checkHealth(); tunnel.healthTimer = setInterval(checkHealth, 15000); };
  const fixed = settings.share.customUrl || process.env.SCAREBOOTH_TUNNEL_MOCK_URL;
  if (fixed) { setTunnel({ status: 'starting', url: fixed.replace(/\/$/, ''), message: 'Checking your fixed address…' }); startHealth(); return; }
  const bin = findCloudflared();
  if (!bin) { setTunnel({ status: 'missing', url: null, message: 'The free Cloudflare tunnel tool isn’t installed. Run install-online-sharing.bat once (needs internet), then restart ScareBooth.' }); return; }
  setTunnel({ status: 'starting', url: null, message: 'Opening a secure internet link…' });
  let proc;
  try { proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PUBLIC_PORT}`], { windowsHide: true }); }
  catch (e) { setTunnel({ status: 'offline', message: 'Couldn’t start the tunnel tool: ' + e.message }); return; }
  tunnel.proc = proc;
  let lastLine = '';
  const onData = (buf) => {
    for (const line of String(buf).split(/\r?\n/)) {
      if (!line.trim()) continue;
      lastLine = line.replace(/^\S+\s+\w{3}\s+/, '').slice(0, 200);
      const m = line.match(/https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/i); // e.g. https://word-word-word.trycloudflare.com (never api.trycloudflare.com)
      if (m && tunnel.url !== m[0]) { setTunnel({ url: m[0], status: 'starting', message: 'Link created — waiting for it to come online…' }); startHealth(); }
    }
  };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  proc.on('error', e => { if (tunnel.proc === proc) { tunnel.proc = null; restartTunnel(e.message); } });
  proc.on('exit', code => {
    if (tunnel.proc !== proc) return; // stopped on purpose
    tunnel.proc = null; clearInterval(tunnel.healthTimer);
    restartTunnel(/no such host|dial tcp|connection refused|failed to request/i.test(lastLine) ? 'no internet connection' : (lastLine || 'tunnel closed, code ' + code));
  });
}
startTunnel();
let lastShareKey = JSON.stringify([settings.share.enabled, settings.share.mode, settings.share.customUrl]);
setInterval(() => { // react to console changes
  const k = JSON.stringify([settings.share.enabled, settings.share.mode, settings.share.customUrl]);
  if (k !== lastShareKey) { lastShareKey = k; tunnel.restarts = 0; startTunnel(); }
}, 1000);

// ---- Optional built-in Cloudflare tunnel for Remote /admin (SCAREBOOTH_REMOTE_ADMIN_TUNNEL=1) ----
function stopAdminTunnel() {
  clearTimeout(adminTunnel.timer);
  if (adminTunnel.proc) { const pr = adminTunnel.proc; adminTunnel.proc = null; try { pr.kill(); } catch (_) {} }
}
function startAdminTunnel() {
  stopAdminTunnel();
  if (!REMOTE_ADMIN_TUNNEL_ENABLED) return;
  const bin = findCloudflared();
  if (!bin) {
    adminTunnel.status = 'missing';
    adminTunnel.url = null;
    adminTunnel.message = 'cloudflared.exe not found in tools\\ or PATH';
    broadcastStatus();
    return;
  }
  adminTunnel.status = 'starting';
  adminTunnel.url = null;
  adminTunnel.message = 'Creating Remote Admin internet link…';
  broadcastStatus();
  let proc;
  try { proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PORT}`], { windowsHide: true }); }
  catch (e) { adminTunnel.status = 'offline'; adminTunnel.message = e.message; broadcastStatus(); return; }
  adminTunnel.proc = proc;
  const onData = (buf) => {
    for (const line of String(buf).split(/\r?\n/)) {
      const m = line.match(/https:\/\/[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/i);
      if (m && adminTunnel.url !== m[0]) {
        adminTunnel.url = m[0];
        adminTunnel.status = 'online';
        adminTunnel.message = '';
        adminTunnel.restarts = 0;
        const fullUrl = `${m[0]}/admin`;
        try { fs.writeFileSync(path.join(DATA_DIR, 'remote-admin-url.txt'), fullUrl + '\r\n', 'utf8'); } catch (_) {}
        console.log('\n  ╔══════════════════════════════════════════════════════════════════════╗');
        console.log('  ║  REMOTE ADMIN LINK (copy & paste on your phone + enter your PIN):   ║');
        console.log(`  ║  ${fullUrl.padEnd(68, ' ')}║`);
        console.log('  ╚══════════════════════════════════════════════════════════════════════╝\n');
        log('Remote Admin internet link ready:', fullUrl);
        broadcastStatus();
      }
    }
  };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  proc.on('exit', () => {
    if (adminTunnel.proc !== proc) return;
    adminTunnel.proc = null;
    adminTunnel.status = 'offline';
    adminTunnel.url = null;
    adminTunnel.message = 'Reconnecting Remote Admin link…';
    broadcastStatus();
    const delay = Math.min(60000, 5000 * Math.pow(2, adminTunnel.restarts++));
    adminTunnel.timer = setTimeout(startAdminTunnel, delay);
  });
}
if (REMOTE_ADMIN_TUNNEL_ENABLED) startAdminTunnel();

// ===========================================================================
// Post-Session Google Drive Upload Queue (Sequential, Session-Aware, LIFO)
// ===========================================================================
function isSessionVideoOpen(sid) {
  return !!(sid && (videoSeq.has(sid + '.mp4') || videoSeq.has(sid + '.webm')));
}
function isCloudBlockedBySession() {
  return !['idle', 'done'].includes(state.phase) || !!state.pendingCmd || videoSeq.size > 0;
}
function cloudCounts() {
  let uploaded = cloudState.uploadedBaseCount, pending = 0, failed = 0;
  for (const e of cloudState.sessions.values()) {
    if (e.status === 'uploaded') uploaded++;
    else if (e.status === 'failed') failed++;
    else if (e.status === 'pending' || e.status === 'uploading' || e.status === 'paused') pending++;
  }
  return { uploaded, pending, failed };
}
function cloudStatusPayload() {
  const counts = cloudCounts();
  const blockedBySession = isCloudBlockedBySession();
  let stateLabel = 'Unconfigured';
  if (cloudState.configured) {
    if (cloudState.busy && cloudState.activeItem) {
      const a = cloudState.activeItem;
      const who = a.coupleNo ? `Couple ${a.coupleNo}` : a.sessionId;
      stateLabel = `Uploading ${a.kind} (${who})`;
    } else if (cloudState.operatorPaused) {
      stateLabel = 'Paused by Operator';
    } else if (blockedBySession) {
      stateLabel = videoSeq.size > 0 && state.phase === 'done' ? 'Paused — Closing Session Video' : 'Paused — Session Active';
    } else if (counts.pending > 0) {
      stateLabel = 'Queued';
    } else if (counts.failed > 0) {
      stateLabel = 'Attention — Retry Needed';
    } else {
      stateLabel = 'Idle — Up to Date';
    }
  }
  return {
    configured: cloudState.configured,
    mode: cloudState.mode,
    pausedByOperator: cloudState.operatorPaused,
    pausedBySession: blockedBySession,
    uploading: cloudState.busy,
    stateLabel,
    counts,
    activeItem: cloudState.activeItem,
    lastError: cloudState.lastError || '',
    folderUrl: cloudState.folderUrl || null,
  };
}
function onCloudSessionTransition() {
  if (!cloudState.configured) return;
  if (!isCloudBlockedBySession() && !cloudState.operatorPaused) scheduleCloudPump(200);
}
function scheduleCloudPump(delayMs = 150) {
  if (!cloudState.configured) return;
  clearTimeout(cloudState.pumpTimer);
  cloudState.pumpTimer = setTimeout(() => { cloudState.pumpTimer = null; pumpCloudQueue(); }, delayMs);
}
function inspectSessionFilesForCloud(sid) {
  const dir = sessionDir(sid);
  if (!fs.existsSync(dir)) return null;
  let files = [];
  try { files = fs.readdirSync(dir); } catch (_) { return null; }
  const stripFile = files.find(f => /^(couple_\d+_)?strip\.(jpg|jpeg|png)$/i.test(f)) || null;
  const rawVideo = files.find(f => /^(couple_\d+_video|interaction)\.(mp4|webm)$/i.test(f)) || null;
  const videoOpen = isSessionVideoOpen(sid);
  let videoFile = null;
  if (rawVideo && !videoOpen) {
    try { if (fs.statSync(path.join(dir, rawVideo)).size > 0) videoFile = rawVideo; } catch (_) {}
  }
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8')); } catch (_) {}
  return { dir, stripFile, videoFile, videoOpen, meta };
}
function enqueueCloudSession(sid, opts = {}) {
  try {
    if (!sid || !/^[\w-]+$/.test(sid)) return false;
    const info = inspectSessionFilesForCloud(sid);
    if (!info) return false;
    const { stripFile, videoFile, videoOpen, meta } = info;
    if (!stripFile && !videoFile) return false;
    if (!cloudState.configured) return false;

    const uploadedFiles = (meta && isObj(meta.cloudUploadedFiles)) ? { ...meta.cloudUploadedFiles } : {};
    if (opts.forceStrip) delete uploadedFiles.strip;
    if (opts.forceAll) { delete uploadedFiles.strip; delete uploadedFiles.video; }

    const stripDone = !stripFile || uploadedFiles.strip === stripFile;
    const videoDone = !videoFile || uploadedFiles.video === videoFile;

    const existing = cloudState.sessions.get(sid);
    if (stripDone && videoDone && !videoOpen) {
      if (existing) {
        existing.stripFile = stripFile;
        existing.videoFile = videoFile;
        existing.stripDone = true;
        existing.videoDone = true;
        existing.status = 'uploaded';
      }
      if (meta.cloudUploadStatus !== 'uploaded') {
        updateMetaFor(sid, { cloudUploadStatus: 'uploaded', cloudUploadedFiles: uploadedFiles, cloudUploadError: null });
      }
      broadcastStatus();
      return false;
    }

    // If this session was previously counted in uploadedBaseCount (e.g. strip uploaded earlier, now video closed), move it into active map cleanly
    if (!existing && meta.cloudUploadStatus === 'uploaded' && cloudState.uploadedBaseCount > 0) {
      cloudState.uploadedBaseCount--;
    }

    const nextStatus = cloudState.operatorPaused ? 'paused' : 'pending';
    const entry = existing || {
      sid,
      coupleNo: meta.coupleNo || coupleNumOf(sid) || null,
      orderKey: 0,
      stripFile: null,
      videoFile: null,
      stripDone: false,
      videoDone: false,
      status: nextStatus,
      error: '',
    };
    entry.stripFile = stripFile;
    entry.videoFile = videoFile;
    entry.stripDone = stripDone;
    entry.videoDone = videoDone;
    if (entry.status !== 'uploading') entry.status = nextStatus;
    entry.error = '';
    if (opts.bumpNewest || !entry.orderKey) entry.orderKey = ++cloudState.orderSeq;
    cloudState.sessions.set(sid, entry);

    updateMetaFor(sid, {
      cloudUploadStatus: nextStatus,
      cloudUploadedFiles: uploadedFiles,
      cloudUploadError: null,
    });
    broadcastStatus();
    scheduleCloudPump(150);
    return true;
  } catch (e) {
    log('[gdrive] Queue enqueue warning:', e.message);
    return false;
  }
}
function setCloudOperatorPaused(paused) {
  cloudState.operatorPaused = !!paused;
  for (const e of cloudState.sessions.values()) {
    if (paused && e.status === 'pending') {
      e.status = 'paused';
      updateMetaFor(e.sid, { cloudUploadStatus: 'paused' });
    } else if (!paused && e.status === 'paused') {
      e.status = 'pending';
      updateMetaFor(e.sid, { cloudUploadStatus: 'pending' });
    }
  }
  log('[gdrive] Queue', cloudState.operatorPaused ? 'paused by operator' : 'resumed by operator');
  broadcastStatus();
  if (!cloudState.operatorPaused) scheduleCloudPump(100);
}
async function retryFailedCloudUploads() {
  let count = 0;
  cloudState.lastError = '';
  for (const e of cloudState.sessions.values()) {
    if (e.status === 'failed') {
      e.status = cloudState.operatorPaused ? 'paused' : 'pending';
      e.error = '';
      e.orderKey = ++cloudState.orderSeq;
      updateMetaFor(e.sid, { cloudUploadStatus: e.status, cloudUploadError: null });
      count++;
    }
  }
  broadcastStatus();
  if (count > 0 && !cloudState.operatorPaused) scheduleCloudPump(100);
  log('[gdrive] Retrying', count, 'failed session upload(s)');
  return count;
}

// ---- Zero-dependency HTTPS JSON & Resumable Upload helpers for Google Drive REST v3
function httpsJsonRequest(urlStr, opts = {}, bodyBuf = null, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const headers = { ...(opts.headers || {}) };
    if (bodyBuf && headers['Content-Length'] === undefined) headers['Content-Length'] = bodyBuf.length;
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = text ? JSON.parse(text) : {}; } catch (_) {}
        resolve({ status: res.statusCode || 0, headers: res.headers, text, data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Google Drive request timed out')));
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}
async function getGdriveAccessToken() {
  if (cloudState.oauthToken && Date.now() < cloudState.oauthExpMs) return cloudState.oauthToken;
  const form = new URLSearchParams({
    client_id: GDRIVE_CFG.clientId,
    client_secret: GDRIVE_CFG.clientSecret,
    refresh_token: GDRIVE_CFG.refreshToken,
    grant_type: 'refresh_token',
  }).toString();
  const res = await httpsJsonRequest('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  }, Buffer.from(form, 'utf8'), 20000);
  if (res.status < 200 || res.status >= 300 || !res.data || !res.data.access_token) {
    throw new Error('Google OAuth token refresh failed (' + res.status + '): ' + ((res.data && (res.data.error_description || res.data.error)) || res.text.slice(0, 140)));
  }
  cloudState.oauthToken = res.data.access_token;
  const ttlSec = Math.max(60, (Number(res.data.expires_in) || 3600) - 90);
  cloudState.oauthExpMs = Date.now() + ttlSec * 1000;
  return cloudState.oauthToken;
}
async function ensureGdriveDateFolder(token, dateStr) {
  const rootId = GDRIVE_CFG.folderId || 'root';
  if (!GDRIVE_CFG.dateSubfolder || !dateStr) return rootId;
  if (cloudState.dateFolders.has(dateStr)) return cloudState.dateFolders.get(dateStr);
  const safeDate = dateStr.replace(/[^0-9-]/g, '');
  const q = `mimeType='application/vnd.google-apps.folder' and name='${safeDate}' and '${rootId.replace(/'/g, "\\'")}' in parents and trashed=false`;
  const searchUrl = 'https://www.googleapis.com/drive/v3/files?spaces=drive&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name)&q=' + encodeURIComponent(q);
  const found = await httpsJsonRequest(searchUrl, { headers: { Authorization: `Bearer ${token}` } }, null, 20000);
  if (found.status >= 200 && found.status < 300 && found.data && Array.isArray(found.data.files) && found.data.files.length > 0) {
    const id = found.data.files[0].id;
    cloudState.dateFolders.set(dateStr, id);
    return id;
  }
  const metaBuf = Buffer.from(JSON.stringify({ name: safeDate, mimeType: 'application/vnd.google-apps.folder', parents: [rootId] }), 'utf8');
  const created = await httpsJsonRequest('https://www.googleapis.com/drive/v3/files?fields=id&supportsAllDrives=true', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8' },
  }, metaBuf, 20000);
  if (created.status < 200 || created.status >= 300 || !created.data || !created.data.id) {
    throw new Error('Could not create Drive date folder (' + created.status + ')');
  }
  cloudState.dateFolders.set(dateStr, created.data.id);
  return created.data.id;
}
async function gdriveRestUpload(localPath, remoteName, mimeType, dateStr) {
  const st = await fsp.stat(localPath);
  const token = await getGdriveAccessToken();
  const parentId = await ensureGdriveDateFolder(token, dateStr);
  const initMeta = Buffer.from(JSON.stringify({ name: remoteName, parents: parentId ? [parentId] : undefined }), 'utf8');
  const initRes = await httpsJsonRequest('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink&supportsAllDrives=true', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(st.size),
    },
  }, initMeta, 25000);
  const uploadUri = initRes.headers && initRes.headers.location;
  if (initRes.status < 200 || initRes.status >= 300 || !uploadUri) {
    throw new Error('Drive resumable init failed (' + initRes.status + '): ' + ((initRes.data && initRes.data.error && initRes.data.error.message) || initRes.text.slice(0, 160)));
  }
  const uploaded = await new Promise((resolve, reject) => {
    const u = new URL(uploadUri);
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'PUT',
      headers: { 'Content-Type': mimeType, 'Content-Length': st.size },
      timeout: 180000,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null; try { data = text ? JSON.parse(text) : {}; } catch (_) {}
        if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300 && data && data.id) resolve(data);
        else reject(new Error('Drive file transfer failed (' + res.statusCode + '): ' + ((data && data.error && data.error.message) || text.slice(0, 160))));
      });
    });
    req.on('timeout', () => req.destroy(new Error('Drive file transfer timed out')));
    req.on('error', reject);
    const rs = fs.createReadStream(localPath);
    rs.on('error', err => { req.destroy(err); reject(err); });
    rs.pipe(req);
  });
  const folderUrl = parentId && parentId !== 'root' ? `https://drive.google.com/drive/folders/${parentId}` : 'https://drive.google.com/drive/my-drive';
  cloudState.folderUrl = folderUrl;
  return {
    id: uploaded.id,
    webViewLink: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
    folderUrl,
  };
}
function findRcloneBin() {
  if (GDRIVE_CFG.rcloneBin && fs.existsSync(GDRIVE_CFG.rcloneBin)) return GDRIVE_CFG.rcloneBin;
  const exe = IS_WIN ? 'rclone.exe' : 'rclone';
  const localTool = path.join(ROOT, 'tools', exe);
  if (fs.existsSync(localTool)) return localTool;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, exe))) return path.join(dir, exe);
  }
  return exe;
}
function rcloneUpload(localPath, remoteName, dateStr) {
  return new Promise((resolve, reject) => {
    const bin = findRcloneBin();
    const base = GDRIVE_CFG.rcloneRemote.replace(/\/+$/, '');
    const sub = GDRIVE_CFG.dateSubfolder && dateStr ? `${dateStr}/` : '';
    const dest = `${base}/${sub}${remoteName}`;
    execFile(bin, ['copyto', localPath, dest, '--quiet'], { windowsHide: true, timeout: 180000 }, (err, _stdout, stderr) => {
      if (err) return reject(new Error((String(stderr || '').trim() || err.message || 'rclone failed').slice(0, 220)));
      resolve({ id: dest, webViewLink: null, folderUrl: null });
    });
  });
}
async function mockDriveUpload(localPath, remoteName, dateStr) {
  if (GDRIVE_CFG.mockDelayMs > 0) await new Promise(r => setTimeout(r, GDRIVE_CFG.mockDelayMs));
  if (GDRIVE_CFG.mockFailOnce && !cloudState.mockFailedOnce) {
    cloudState.mockFailedOnce = true;
    throw new Error('Simulated transient Drive error');
  }
  const subDir = GDRIVE_CFG.dateSubfolder && dateStr ? path.join(GDRIVE_CFG.mockDir, dateStr) : GDRIVE_CFG.mockDir;
  await fsp.mkdir(subDir, { recursive: true });
  const dest = path.join(subDir, remoteName);
  await fsp.copyFile(localPath, dest);
  await fsp.appendFile(path.join(GDRIVE_CFG.mockDir, 'upload-order.log'), `${new Date().toISOString()}\t${remoteName}\n`);
  return { id: 'mock:' + remoteName, webViewLink: 'https://drive.google.com/mock/' + encodeURIComponent(remoteName), folderUrl: 'https://drive.google.com/mock/folder' };
}
function sessionDateFolder(sid) {
  const m = /(\d{4}-\d{2}-\d{2})/.exec(sid || '');
  return m ? m[1] : new Date().toISOString().slice(0, 10);
}
function remoteFileNameFor(sid, fileName) {
  if (/^couple_\d+_/i.test(fileName)) {
    const dm = /(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})/.exec(sid || '');
    const ext = path.extname(fileName);
    const stem = path.basename(fileName, ext);
    return dm ? `${stem}_${dm[1]}${ext}` : fileName;
  }
  return `${sid}_${fileName}`;
}
async function uploadSingleCloudFile(localPath, remoteName, mimeType, dateStr) {
  if (cloudState.mode === 'mock') return mockDriveUpload(localPath, remoteName, dateStr);
  if (cloudState.mode === 'oauth') return gdriveRestUpload(localPath, remoteName, mimeType, dateStr);
  if (cloudState.mode === 'rclone') return rcloneUpload(localPath, remoteName, dateStr);
  throw new Error('Google Drive upload is not configured.');
}

// Strictly sequential worker (concurrency = 1, LIFO newest-session-first, strip-before-video)
async function pumpCloudQueue() {
  if (!cloudState.configured || cloudState.busy || cloudState.operatorPaused || isCloudBlockedBySession()) {
    broadcastStatus();
    return;
  }
  // Pick newest pending session first (LIFO: highest orderKey)
  let chosen = null;
  for (const e of cloudState.sessions.values()) {
    if (e.status !== 'pending') continue;
    // Refresh file availability (e.g. if video finished after strip was queued)
    const fresh = inspectSessionFilesForCloud(e.sid);
    if (!fresh) { cloudState.sessions.delete(e.sid); continue; }
    const up = (fresh.meta && isObj(fresh.meta.cloudUploadedFiles)) ? fresh.meta.cloudUploadedFiles : {};
    e.stripFile = fresh.stripFile;
    e.videoFile = fresh.videoFile;
    e.stripDone = !e.stripFile || up.strip === e.stripFile;
    e.videoDone = !e.videoFile || up.video === e.videoFile;
    if (e.stripDone && e.videoDone) {
      if (!fresh.videoOpen) {
        e.status = 'uploaded';
        updateMetaFor(e.sid, { cloudUploadStatus: 'uploaded', cloudUploadError: null });
      }
      continue;
    }
    if (!chosen || e.orderKey > chosen.orderKey) chosen = e;
  }
  if (!chosen) {
    broadcastStatus();
    return;
  }

  // Strip-first, video-second
  const kind = !chosen.stripDone && chosen.stripFile ? 'strip' : (!chosen.videoDone && chosen.videoFile ? 'video' : null);
  if (!kind) {
    broadcastStatus();
    return;
  }
  const fileName = kind === 'strip' ? chosen.stripFile : chosen.videoFile;
  const localPath = path.join(sessionDir(chosen.sid), fileName);
  if (!fs.existsSync(localPath)) {
    if (kind === 'strip') chosen.stripDone = true; else chosen.videoDone = true;
    scheduleCloudPump(50);
    return;
  }

  const ext = path.extname(fileName).toLowerCase();
  const mimeType = MIME[ext] || (kind === 'strip' ? 'image/jpeg' : 'video/mp4');
  const remoteName = remoteFileNameFor(chosen.sid, fileName);
  const dateStr = sessionDateFolder(chosen.sid);

  cloudState.busy = true;
  chosen.status = 'uploading';
  cloudState.activeItem = { sessionId: chosen.sid, coupleNo: chosen.coupleNo, kind, fileName, remoteName, startedAt: Date.now() };
  updateMetaFor(chosen.sid, { cloudUploadStatus: 'uploading' });
  broadcastStatus();

  try {
    const res = await uploadSingleCloudFile(localPath, remoteName, mimeType, dateStr);
    // Re-inspect after upload in case video closed while strip was uploading
    const after = inspectSessionFilesForCloud(chosen.sid);
    const prevMeta = (after && after.meta) || {};
    const uploadedFiles = { ...(isObj(prevMeta.cloudUploadedFiles) ? prevMeta.cloudUploadedFiles : {}), [kind]: fileName };
    const fileIds = { ...(isObj(prevMeta.cloudFileIds) ? prevMeta.cloudFileIds : {}), [kind]: res.id || remoteName };
    const viewLinks = { ...(isObj(prevMeta.cloudViewLinks) ? prevMeta.cloudViewLinks : {}) };
    if (res.webViewLink) viewLinks[kind] = res.webViewLink;
    const folderUrl = res.folderUrl || prevMeta.cloudFolderUrl || cloudState.folderUrl || null;

    if (after) {
      chosen.stripFile = after.stripFile;
      chosen.videoFile = after.videoFile;
    }
    chosen.stripDone = !chosen.stripFile || uploadedFiles.strip === chosen.stripFile;
    chosen.videoDone = !chosen.videoFile || uploadedFiles.video === chosen.videoFile;
    const allDone = chosen.stripDone && chosen.videoDone && !(after && after.videoOpen);

    chosen.status = allDone ? 'uploaded' : (cloudState.operatorPaused ? 'paused' : 'pending');
    chosen.error = '';
    updateMetaFor(chosen.sid, {
      cloudUploadStatus: chosen.status,
      cloudUploadedAt: allDone ? new Date().toISOString() : (prevMeta.cloudUploadedAt || null),
      cloudUploadedFiles: uploadedFiles,
      cloudFileIds: fileIds,
      cloudViewLinks: Object.keys(viewLinks).length ? viewLinks : null,
      cloudFolderUrl: folderUrl,
      cloudUploadError: null,
    });
    log('[gdrive] Uploaded', kind, remoteName, 'for', chosen.sid);
  } catch (err) {
    const msg = str(err && err.message ? err.message : String(err), 260);
    chosen.status = 'failed';
    chosen.error = msg;
    cloudState.lastError = `${chosen.coupleNo ? 'Couple ' + chosen.coupleNo : chosen.sid} (${kind}): ${msg}`;
    updateMetaFor(chosen.sid, { cloudUploadStatus: 'failed', cloudUploadError: msg });
    log('[gdrive] Upload failed for', chosen.sid, kind + ':', msg);
  } finally {
    cloudState.busy = false;
    cloudState.activeItem = null;
    broadcastStatus();
    if (!cloudState.operatorPaused && !isCloudBlockedBySession()) scheduleCloudPump(250);
  }
}

async function scanCloudBacklogOnStartup() {
  try {
    const rawIds = (await fsp.readdir(SESSIONS_DIR)).filter(f => /^[\w-]+$/.test(f));
    const withTime = await Promise.all(rawIds.map(async id => {
      try { const st = await fsp.stat(sessionDir(id)); return st.isDirectory() ? { id, t: st.mtimeMs } : null; } catch (_) { return null; }
    }));
    const newestFirst = withTime.filter(Boolean).sort((a, b) => b.t - a.t);
    let alreadyUploaded = 0;
    const backlogCandidates = [];
    for (const item of newestFirst) {
      const info = inspectSessionFilesForCloud(item.id);
      if (!info) continue;
      const { stripFile, videoFile, meta } = info;
      if (!stripFile && !videoFile) continue;
      if (meta.cancelled && !stripFile) continue;
      const up = isObj(meta.cloudUploadedFiles) ? meta.cloudUploadedFiles : {};
      const sDone = !stripFile || up.strip === stripFile;
      const vDone = !videoFile || up.video === videoFile;
      if (sDone && vDone && meta.cloudUploadStatus === 'uploaded') {
        alreadyUploaded++;
      } else if (cloudState.configured && backlogCandidates.length < GDRIVE_CFG.backlogLimit) {
        backlogCandidates.push(item.id);
      }
    }
    cloudState.uploadedBaseCount = alreadyUploaded;
    if (cloudState.configured && backlogCandidates.length > 0) {
      // Enqueue oldest-to-newest so the newest completed session gets the highest orderKey (LIFO)
      for (const sid of backlogCandidates.reverse()) {
        enqueueCloudSession(sid, { bumpNewest: true });
      }
      log('[gdrive] Startup scan queued', backlogCandidates.length, 'session(s) in newest-first LIFO order (mode:', cloudState.mode + ')');
    } else if (cloudState.configured) {
      log('[gdrive] Cloud upload ready (mode:', cloudState.mode + ', 0 backlog sessions pending)');
    }
    broadcastStatus();
  } catch (e) {
    log('[gdrive] Startup scan warning:', e.message);
  }
}
setTimeout(scanCloudBacklogOnStartup, 900);

function shutdown() { log('Shutting down'); clearTimeout(cloudState.pumpTimer); stopTunnel(); stopAdminTunnel(); try { lights.disconnect(); } catch (_) {} try { wiz.close(); } catch (_) {} try { saveSettings(); } catch (_) {} process.exit(0); }
process.on('exit', () => { try { tunnel.proc && tunnel.proc.kill(); } catch (_) {} try { adminTunnel.proc && adminTunnel.proc.kill(); } catch (_) {} });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
