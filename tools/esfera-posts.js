// Posts de foto diarios para EsferaClick: pelota invernal (LIDOM) y "La pregunta del dia".
// Se programan en Meta temprano (scheduled_publish_time), asi salen aunque el PC se apague despues.
// Datos de LIDOM: API publica de MLB (statsapi.mlb.com, liga 131). Tarjetas: ffmpeg + libass (sin navegador).
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const TZ = 'America/Santo_Domingo';
const LIDOM_LEAGUE = 131;
const STATSAPI = 'https://statsapi.mlb.com/api/v1';

// Nombre corto y color de cada equipo (la API no trae tildes ni la ñ).
const TEAMS = [
  { match: /licey|tigres/i, short: 'Licey', full: 'Tigres del Licey', color: '#1d4fa8', tag: 'Licey' },
  { match: /escogido|leones/i, short: 'Escogido', full: 'Leones del Escogido', color: '#c8102e', tag: 'Escogido' },
  { match: /aguilas|águilas|cibae/i, short: 'Águilas', full: 'Águilas Cibaeñas', color: '#e0b100', tag: 'Aguilas' },
  { match: /estrellas/i, short: 'Estrellas', full: 'Estrellas Orientales', color: '#00843d', tag: 'Estrellas' },
  { match: /toros/i, short: 'Toros', full: 'Toros del Este', color: '#d4570f', tag: 'Toros' },
  { match: /gigantes/i, short: 'Gigantes', full: 'Gigantes del Cibao', color: '#7a1f2b', tag: 'Gigantes' },
];

function team(name) {
  return TEAMS.find((item) => item.match.test(name || '')) || { short: name, full: name, color: '#555555', tag: '' };
}

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`statsapi HTTP ${response.status}`);
  return response.json();
}

function seasonFor(dateKey) {
  const [year, month] = dateKey.split('-').map(Number);
  return month >= 9 ? year : year - 1;
}

async function lidomGames(dateKey) {
  const data = await getJson(`${STATSAPI}/schedule?sportId=17&leagueId=${LIDOM_LEAGUE}&date=${dateKey}&hydrate=decisions`);
  return (data.dates || []).flatMap((day) => day.games || []).map((game) => ({
    id: game.gamePk,
    state: game.status?.detailedState || '',
    final: game.status?.abstractGameState === 'Final' && !/postponed|cancel|suspend/i.test(game.status?.detailedState || ''),
    postponed: /postponed|cancel|suspend/i.test(game.status?.detailedState || ''),
    regular: game.gameType === 'R',
    series: game.gameType === 'R' ? '' : (game.seriesDescription || ''),
    time: new Date(game.gameDate).toLocaleTimeString('es-DO', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }),
    venue: (game.venue?.name || '').replace('Julian Javier', 'Julián Javier').replace('Tetelo Vargas', 'Tetelo Vargas'),
    away: { ...team(game.teams?.away?.team?.name), score: game.teams?.away?.score },
    home: { ...team(game.teams?.home?.team?.name), score: game.teams?.home?.score },
    winnerPitcher: game.decisions?.winner?.fullName || '',
  }));
}

async function lidomStandings(dateKey) {
  const data = await getJson(`${STATSAPI}/standings?leagueId=${LIDOM_LEAGUE}&season=${seasonFor(dateKey)}`);
  const rows = (data.records || []).flatMap((record) => record.teamRecords || [])
    .map((row) => ({ ...team(row.team?.name), wins: row.wins, losses: row.losses }))
    .sort((a, b) => (b.wins - b.losses) - (a.wins - a.losses));
  const leader = rows[0];
  return rows.map((row) => ({ ...row, back: leader ? ((leader.wins - row.wins) + (row.losses - leader.losses)) / 2 : 0 }));
}

// ---------- tarjetas (ASS sobre fondo de color) ----------
const W = 1080;
const H = 1350;

function assColor(hex) {
  const clean = hex.replace('#', '');
  return `&H${clean.slice(4, 6)}${clean.slice(2, 4)}${clean.slice(0, 2)}&`;
}

function assText(text) {
  return String(text || '').replace(/[{}]/g, '').replace(/\\/g, '').replace(/\n/g, '\\N');
}

function rect(x, y, w, h, color, alpha = '00') {
  return `{\\an7\\pos(${x},${y})\\p1\\bord0\\shad0\\1c${assColor(color)}\\1a&H${alpha}&}m 0 0 l ${w} 0 ${w} ${h} 0 ${h}{\\p0}`;
}

function text(x, y, value, { size = 40, color = '#ffffff', bold = false, align = 7 } = {}) {
  return `{\\an${align}\\pos(${x},${y})\\fs${size}\\b${bold ? 1 : 0}\\1c${assColor(color)}\\bord0\\shad0\\q2}${assText(value)}`;
}

function wrap(value, maxChars) {
  const lines = [];
  let line = '';
  for (const word of String(value).split(/\s+/).filter(Boolean)) {
    if (line && (line + ' ' + word).length > maxChars) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function renderCard(events, background, outPath, overlay = null) {
  const assPath = `${outPath}.ass`;
  const body = events.map((event) => `Dialogue: 0,0:00:00.00,0:00:05.00,Base,,0,0,0,,${event}`).join('\n');
  fs.writeFileSync(assPath, `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Base,DejaVu Sans,40,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${body}
`);
  const base = ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${background.replace('#', '0x')}:s=${W}x${H}:d=1`];
  if (overlay) {
    // Imagen encima del fondo (p. ej. la ilustracion de "¿Sabias que...?") y el texto ASS arriba de todo.
    execFileSync('ffmpeg', [...base, '-i', overlay.image, '-filter_complex',
      `[1:v]scale=${overlay.w}:${overlay.h}:force_original_aspect_ratio=increase,crop=${overlay.w}:${overlay.h}[img];[0:v][img]overlay=${overlay.x}:${overlay.y},ass=${assPath}`,
      '-frames:v', '1', outPath]);
  } else {
    execFileSync('ffmpeg', [...base, '-vf', `ass=${assPath}`, '-frames:v', '1', outPath]);
  }
  fs.rmSync(assPath, { force: true });
  return outPath;
}

function longDate(dateKey) {
  return new Date(`${dateKey}T16:00:00Z`).toLocaleDateString('es-DO', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
}

function standingsEvents(rows, top) {
  const events = [text(60, top, 'TABLA DE POSICIONES', { size: 34, bold: true, color: '#9fb3c8' })];
  events.push(text(700, top + 4, 'G', { size: 30, color: '#9fb3c8', bold: true }), text(810, top + 4, 'P', { size: 30, color: '#9fb3c8', bold: true }), text(915, top + 4, 'DIF', { size: 30, color: '#9fb3c8', bold: true }));
  rows.forEach((row, index) => {
    const y = top + 56 + index * 58;
    events.push(rect(60, y, 960, 50, index % 2 ? '#13263d' : '#182f4b'));
    events.push(rect(60, y, 12, 50, row.color));
    events.push(text(92, y + 6, `${index + 1}. ${row.full}`, { size: 32, bold: index === 0 }));
    events.push(text(700, y + 6, String(row.wins), { size: 32 }), text(810, y + 6, String(row.losses), { size: 32 }));
    events.push(text(915, y + 6, row.back ? String(row.back).replace('.5', '½') : '-', { size: 32 }));
  });
  return events;
}

function header(title, subtitle) {
  return [
    rect(0, 0, W, 170, '#0a1422'),
    rect(0, 170, W, 8, '#e0b100'),
    text(60, 36, title, { size: 64, bold: true }),
    text(62, 112, subtitle, { size: 34, color: '#9fb3c8' }),
  ];
}

function footer(note) {
  return [
    rect(0, H - 90, W, 90, '#0a1422'),
    text(60, H - 66, 'EsferaClick', { size: 38, bold: true, color: '#e0b100' }),
    text(W - 60, H - 60, note, { size: 26, color: '#9fb3c8', align: 9 }),
  ];
}

function resultsCard(dateKey, games, standings, outPath) {
  const events = [...header('PELOTA INVERNAL', `Resultados · ${longDate(dateKey)}`)];
  let y = 220;
  const shown = games.slice(0, 4);
  const rowH = shown.length > 3 ? 120 : 150;
  for (const game of shown) {
    const awayWon = game.away.score > game.home.score;
    events.push(rect(60, y, 960, rowH - 20, '#182f4b'));
    events.push(rect(60, y, 14, (rowH - 20) / 2, game.away.color), rect(60, y + (rowH - 20) / 2, 14, (rowH - 20) / 2, game.home.color));
    const line = (side, top, won) => {
      events.push(text(100, top, side.full, { size: 38, bold: won, color: won ? '#ffffff' : '#b8c4d0' }));
      events.push(text(990, top - 4, String(side.score ?? '-'), { size: 46, bold: true, color: won ? '#ffffff' : '#b8c4d0', align: 9 }));
    };
    line(game.away, y + 10, awayWon);
    line(game.home, y + (rowH - 20) / 2 + 6, !awayWon);
    y += rowH;
  }
  if (standings?.length) events.push(...standingsEvents(standings, y + 20));
  events.push(...footer('Datos: LIDOM / MLB Stats'));
  return renderCard(events, '#0f2236', outPath);
}

function previewCard(dateKey, games, standings, outPath) {
  const events = [...header('HOY HAY PELOTA', `LIDOM · ${longDate(dateKey)}`)];
  let y = 220;
  for (const game of games.slice(0, 4)) {
    events.push(rect(60, y, 960, 130, '#182f4b'));
    events.push(rect(60, y, 14, 65, game.away.color), rect(60, y + 65, 14, 65, game.home.color));
    events.push(text(100, y + 14, `${game.away.full}  vs  ${game.home.full}`, { size: 34, bold: true }));
    events.push(text(100, y + 74, `${game.time} · ${game.venue}${game.series ? ` · ${game.series}` : ''}`, { size: 28, color: '#9fb3c8' }));
    y += 150;
  }
  if (standings?.length) events.push(...standingsEvents(standings, y + 20));
  events.push(...footer('Hora de RD'));
  return renderCard(events, '#0f2236', outPath);
}

const QUESTION_COLORS = ['#c8102e', '#1d4fa8', '#00843d', '#6a1b9a', '#d4570f', '#00695c', '#ad1457'];

function questionCard(question, label, outPath, colorIndex = 0) {
  const background = QUESTION_COLORS[colorIndex % QUESTION_COLORS.length];
  const lines = wrap(question, 20).slice(0, 6);
  const size = lines.length > 4 ? 76 : 88;
  const lineH = size * 1.22;
  const top = (H - lines.length * lineH) / 2 - 30;
  const events = [
    rect(0, 0, W, H, '#000000', '88'),
    rect(70, 110, 940, 6, '#ffffff'),
    text(W / 2, 150, label.toUpperCase(), { size: 40, bold: true, align: 8 }),
    ...lines.map((line, index) => text(W / 2, top + index * lineH, line, { size, bold: true, align: 8 })),
    rect(70, H - 230, 940, 6, '#ffffff'),
    text(W / 2, H - 200, '¿Tú qué dices?', { size: 46, align: 8 }),
    text(W / 2, H - 110, 'EsferaClick', { size: 40, bold: true, align: 8, color: '#ffe082' }),
  ];
  return renderCard(events, background, outPath);
}

function trucoCard(truco, outPath) {
  const events = [
    rect(0, 0, W, 200, '#6d3b1f'),
    rect(0, 200, W, 8, '#e0a040'),
    text(W / 2, 40, 'TRUCO DE LA ABUELA', { size: 60, bold: true, align: 8, color: '#fff4e0' }),
    text(W / 2, 122, 'Lo que siempre funcionó en casa', { size: 32, align: 8, color: '#f3d6a8' }),
  ];
  const titleLines = wrap(truco.title, 22).slice(0, 2);
  titleLines.forEach((line, index) => events.push(text(W / 2, 260 + index * 84, line, { size: 70, bold: true, align: 8, color: '#5a2d12' })));
  let y = 290 + titleLines.length * 84;
  truco.steps.slice(0, 3).forEach((step, index) => {
    const lines = wrap(step, 34).slice(0, 4);
    const boxH = 40 + lines.length * 52;
    events.push(rect(70, y, 940, boxH, '#fbe3bd'));
    events.push(rect(70, y, 90, boxH, '#c9772f'));
    events.push(text(115, y + boxH / 2 - 34, String(index + 1), { size: 60, bold: true, align: 8, color: '#ffffff' }));
    lines.forEach((line, lineIndex) => events.push(text(190, y + 20 + lineIndex * 52, line, { size: 40, color: '#4a2610' })));
    y += boxH + 26;
  });
  events.push(text(W / 2, H - 80, 'EsferaClick', { size: 40, bold: true, align: 8, color: '#6d3b1f' }));
  return renderCard(events, '#fff4e0', outPath);
}

function trucoCaption(truco, seed) {
  const question = pick(['¿Tú conoces otro truco para esto?', '¿Tu abuela lo hacía igual o tenía otro secreto?', '¿Qué otro truco de la casa nos recomiendas?'], seed);
  const tags = { cocina: '#CocinaDominicana', limpieza: '#TrucosDeLimpieza', ropa: '#TrucosCaseros', casa: '#TrucosCaseros', matas: '#Plantas' };
  return `👵🏽 Truco de la abuela: ${truco.title.toLowerCase()}\n\n${truco.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}\n\n${question}\n\n#TrucosDeLaAbuela ${tags[truco.tag] || '#TrucosCaseros'} #EsferaClick`;
}

function nextTruco(used = []) {
  const bank = JSON.parse(fs.readFileSync(path.join(__dirname, 'trucos-abuela.json'), 'utf8'));
  const fresh = bank.filter((item) => !used.includes(item.title));
  return (fresh.length ? fresh : bank)[0];
}

// ---------- "¿Sabias que...?": ilustracion grande + titulo gancho + texto largo (estilo paginas de datos) ----------
const SABIAS_BAND = 270;
const SABIAS_ACCENT = { naturaleza: '#00b894', dominicana: '#ffd23f', historia: '#f0a35e', cultura: '#ff6b6b', pelota: '#4dabf7', ciencia: '#a78bfa' };

// El banco se edita desde el Studio (data/sabias.json); tools/sabias.json es la semilla inicial.
function loadSabias(dataDir = null) {
  const edited = dataDir ? path.join(dataDir, 'sabias.json') : null;
  const file = edited && fs.existsSync(edited) ? edited : path.join(__dirname, 'sabias.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sabiasImagePath(item, dataDir) {
  return path.join(dataDir, 'sabias-img', `${item.id}.png`);
}

// Siguiente dato sin repetir que ya tenga su ilustracion revisada (approved en sabias-img/approved.json).
function nextSabias(used = [], dataDir) {
  const approvedPath = path.join(dataDir, 'sabias-img', 'approved.json');
  const approved = fs.existsSync(approvedPath) ? JSON.parse(fs.readFileSync(approvedPath, 'utf8')) : [];
  const ready = loadSabias(dataDir).filter((item) => approved.includes(item.id) && fs.existsSync(sabiasImagePath(item, dataDir)));
  const fresh = ready.filter((item) => !used.includes(item.id));
  return (fresh.length ? fresh : ready)[0] || null;
}

function sabiasCard(item, imagePath, outPath) {
  const accent = SABIAS_ACCENT[item.tag] || '#ffd23f';
  const lines = wrap(item.title, 30).slice(0, 3);
  const size = lines.length > 2 ? 56 : 64;
  const lineH = size * 1.18;
  const top = 64 + (SABIAS_BAND - 64 - lines.length * lineH) / 2;
  const events = [
    rect(0, SABIAS_BAND - 8, W, 8, accent),
    text(48, 22, '¿SABÍAS QUE…?', { size: 30, bold: true, color: accent }),
    text(W - 48, 22, 'EsferaClick', { size: 30, bold: true, align: 9 }),
    ...lines.map((line, index) => text(W / 2, top + index * lineH, line, { size, bold: true, align: 8 })),
  ];
  return renderCard(events, '#101826', outPath, { image: imagePath, x: 0, y: SABIAS_BAND, w: W, h: H - SABIAS_BAND });
}

function sabiasCaption(item) {
  const tags = { naturaleza: '#Naturaleza', dominicana: '#RepúblicaDominicana', historia: '#HistoriaDominicana', cultura: '#CulturaDominicana', pelota: '#BéisbolDominicano', ciencia: '#Ciencia' };
  return `${item.title}\n\n${item.caption}\n\n#SabíasQue ${tags[item.tag] || '#Curiosidades'} #EsferaClick\n\n🖼️ Ilustración creada con IA.`;
}

// ---------- Vida con Dios: versiculo de la manana y oracion de la noche ----------
function serifText(x, y, value, opts = {}) {
  return text(x, y, value, opts).replace('{\\an', '{\\fnDejaVu Serif\\an');
}

function versiculoCard(verse, outPath, colorIndex = 0) {
  const palettes = [['#0f3d3e', '#f3e3b5'], ['#3b2f5c', '#f6d9a8'], ['#1f3a5f', '#f7dfa0'], ['#4a2c2a', '#f4d8a8']];
  const [background, accent] = palettes[colorIndex % palettes.length];
  const lines = wrap(verse.text, verse.text.length > 150 ? 30 : 24).slice(0, 9);
  const size = lines.length > 6 ? 54 : lines.length > 4 ? 62 : 72;
  const lineH = size * 1.3;
  const top = Math.max(300, (H - lines.length * lineH) / 2 - 20);
  const events = [
    text(W / 2, 120, 'VERSÍCULO DEL DÍA', { size: 40, bold: true, align: 8, color: accent }),
    rect(W / 2 - 60, 190, 120, 4, accent),
    ...lines.map((line, index) => serifText(W / 2, top + index * lineH, line, { size, align: 8 })),
    text(W / 2, top + lines.length * lineH + 40, `${verse.ref} (RVR1960)`, { size: 40, bold: true, align: 8, color: accent }),
    text(W / 2, H - 110, 'Vida con Dios', { size: 40, bold: true, align: 8, color: accent }),
  ];
  return renderCard(events, background, outPath);
}

function oracionCard(prayer, outPath) {
  const lines = wrap(prayer, 30).slice(0, 10);
  const size = lines.length > 8 ? 48 : 54;
  const lineH = size * 1.38;
  const top = Math.max(290, (H - lines.length * lineH) / 2);
  const stars = [[120, 90], [930, 140], [260, 220], [800, 60], [990, 300], [60, 330], [540, 70]]
    .map(([x, y]) => text(x, y, '✦', { size: 26, color: '#c9d6ff', align: 5 }));
  const events = [
    ...stars,
    text(W / 2, 140, 'ORACIÓN DE LA NOCHE', { size: 44, bold: true, align: 8, color: '#ffe8a3' }),
    rect(W / 2 - 60, 210, 120, 4, '#ffe8a3'),
    ...lines.map((line, index) => serifText(W / 2, top + index * lineH, line, { size, align: 8 })),
    text(W / 2, H - 110, 'Vida con Dios', { size: 40, bold: true, align: 8, color: '#ffe8a3' }),
  ];
  return renderCard(events, '#101a3a', outPath);
}

function loadVerses() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'versiculos.json'), 'utf8'));
}

function verseFor(dateKey, used = []) {
  const data = loadVerses();
  const special = data.special?.[dateKey.slice(5)];
  if (special) {
    const verse = [...(data.specialVerses || []), ...data.verses].find((item) => item.ref === special);
    if (verse) return verse;
  }
  const fresh = data.verses.filter((item) => !used.includes(item.ref));
  return (fresh.length ? fresh : data.verses)[seedOf(dateKey) % (fresh.length || data.verses.length)];
}

function prayerFor(dateKey, used = []) {
  const prayers = JSON.parse(fs.readFileSync(path.join(__dirname, 'oraciones-noche.json'), 'utf8'));
  const fresh = prayers.filter((item) => !used.includes(item.slice(0, 40)));
  return (fresh.length ? fresh : prayers)[0];
}

function versiculoCaption(verse, seed) {
  const line = pick(['Que esta palabra te acompañe hoy. 🙏', 'Guárdala en tu corazón durante el día. 🙏', 'Una palabra para empezar el día con fe. 🙏', 'Léela despacio y deja que te hable. 🙏'], seed);
  const question = pick(['¿Qué te dice este versículo hoy?', '¿A quién le hace falta leer esto hoy?', '¿Cuál es tu versículo favorito?'], seed + 1);
  return `"${verse.text}"\n— ${verse.ref} (RVR1960)\n\n${line}\n\n${question}\n\n#VersiculoDelDia #PalabraDeDios #VidaConDios`;
}

function oracionCaption(prayer, seed) {
  const question = pick(['¿Por quién quieres que oremos esta noche?', 'Si tienes una petición, cuéntanos y oramos contigo.', '¿Qué le quieres entregar a Dios esta noche?'], seed);
  return `🌙 Oración de la noche\n\n${prayer}\n\n${question}\n\n#OracionDeLaNoche #Fe #VidaConDios`;
}

// ---------- textos ----------
function pick(list, seed) {
  return list[Math.abs(seed) % list.length];
}

function seedOf(dateKey) {
  return dateKey.split('-').reduce((sum, part) => sum * 31 + Number(part), 7);
}

function resultsCaption(dateKey, games, standings) {
  const finals = games.filter((game) => game.final);
  const lines = finals.map((game) => {
    const [winner, loser] = game.away.score > game.home.score ? [game.away, game.home] : [game.home, game.away];
    return `• ${winner.short} ${winner.score}, ${loser.short} ${loser.score}${game.winnerPitcher ? ` (ganó ${game.winnerPitcher})` : ''}`;
  });
  const postponed = games.filter((game) => game.postponed).map((game) => `• ${game.away.short} vs ${game.home.short}: ${game.state.toLowerCase().includes('postpon') ? 'pospuesto' : 'suspendido'}`);
  const seed = seedOf(dateKey);
  const intro = pick(['⚾ Así quedó la pelota anoche:', '⚾ Resultados de anoche en la pelota invernal:', '⚾ La jornada de anoche en el LIDOM:'], seed);
  const leader = standings?.[0];
  const table = leader ? `\n📊 ${leader.full} ${leader.back === 0 ? 'siguen arriba' : 'lideran'} con ${leader.wins}-${leader.losses}.` : '';
  const question = pick([
    '¿Quién te convenció anoche y quién te preocupa?',
    '¿Cuál equipo tú ves más fuerte para lo que viene?',
    '¿Tu equipo va bien o hay que preocuparse?',
    '¿Quién termina primero la serie regular?',
  ], seed);
  const tags = ['#LIDOM', '#PelotaInvernal', '#BeisbolDominicano', ...new Set(finals.flatMap((game) => [game.away.tag, game.home.tag]).filter(Boolean).map((tag) => `#${tag}`))];
  return `${intro}\n\n${[...lines, ...postponed].join('\n')}\n${table}\n\n${question}\n\n${tags.join(' ')}`;
}

function previewCaption(dateKey, games) {
  const seed = seedOf(dateKey) + 3;
  const lines = games.map((game) => `• ${game.away.short} vs ${game.home.short}, ${game.time} en el ${game.venue.replace(/^Estadio /, 'estadio ')}`);
  const question = pick(['¿Quiénes ganan hoy? Da tus pronósticos.', '¿Cuál es tu pronóstico para hoy?', '¿Con quién vas tú esta noche?'], seed);
  const tags = ['#LIDOM', '#PelotaInvernal', ...new Set(games.flatMap((game) => [game.away.tag, game.home.tag]).filter(Boolean).map((tag) => `#${tag}`))];
  return `⚾ Hoy hay pelota (hora de RD):\n\n${lines.join('\n')}\n\n${question}\n\n${tags.join(' ')}`;
}

// Cebo de interaccion que Meta castiga (pedir reacciones, "comenta SI", "comparte si"...).
const BAIT = /\b(comenta\s+(s[ií]|no|amen|am[eé]n|\d)|escribe\s+(s[ií]|am[eé]n|\d)|reacciona|dale\s+(like|me\s+gusta|corazon|corazón)|comparte\s+(si|esto)|etiqueta\s+a|vota\s+con|❤️\s*para|👍\s*para)\b/i;

function similar(a, b) {
  const words = (value) => new Set(String(value).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^a-zñ0-9]+/).filter((word) => word.length > 3));
  const left = words(a);
  const right = words(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.min(left.size, right.size);
}

const QUESTION_THEMES = {
  navidad: 'la Navidad dominicana (cena del 24, aguinaldos = parrandas navideñas de madrugada con música, angelito, pasteles en hoja, telera, moro, puerco en puya, música de Navidad, la familia que viene de fuera, el 31)',
  dominicana: 'la vida diaria dominicana (comida, frases típicas, pueblos y provincias, costumbres de barrio, recuerdos de infancia, música, el colmado, la guagua, las abuelas)',
  alofoke: 'La Casa de Alofoke 3 (reality en vivo de Santiago Matías; los participantes conviven en una casa y el público opina)',
  novelas: 'las novelas turcas, mexicanas y dominicanas que ve la gente en RD (personajes favoritos, finales, villanos)',
  pelota: 'la pelota invernal dominicana (Licey, Escogido, Águilas, Estrellas, Toros, Gigantes; el Round Robin y la final)',
};

// La frase bajo la pregunta va de plantilla: el 9B la escribia rara ("Conta al primero...").
const CAPTION_LINES = {
  navidad: ['Cuéntanos cómo se hace en tu casa 🎄', 'En diciembre cada familia tiene lo suyo. ¿Y la tuya? 🎄', 'Queremos leer tus tradiciones 🎄'],
  dominicana: ['Cuéntanos de dónde eres y cómo es allá 🇩🇴', 'Cada pueblo tiene lo suyo 🇩🇴', 'Queremos leer tus recuerdos 🇩🇴'],
  alofoke: ['Lo que pasa en La Casa no deja a nadie indiferente 🏠', 'Queremos leer tu opinión 🏠', 'Cada quien lo ve a su manera 🏠'],
  novelas: ['Los noveleros saben de esto 📺', 'Queremos leer tu opinión 📺', 'Cada quien tiene su favorito 📺'],
  pelota: ['Aquí se habla de pelota ⚾', 'Queremos leer tu pronóstico ⚾', 'Cada fanático tiene su razón ⚾'],
};

const THEME_TAGS = {
  navidad: '#NavidadDominicana #RepublicaDominicana #EsferaClick',
  dominicana: '#RepublicaDominicana #Dominicanos #EsferaClick',
  alofoke: '#LaCasaDeAlofoke3 #Alofoke #EsferaClick',
  novelas: '#Novelas #NovelasTurcas #EsferaClick',
  pelota: '#LIDOM #PelotaInvernal #EsferaClick',
};

async function askQuestions({ ollamaBaseUrl, model, theme, context, recent }) {
  const prompt = `Eres el community manager de EsferaClick, una página de Facebook dominicana de entretenimiento.
Escribe 4 preguntas distintas para "La pregunta del día" SOLO sobre este tema: ${QUESTION_THEMES[theme]}.
${context ? `\nDatos reales que puedes usar (no inventes otros hechos ni nombres):\n${context}\n` : ''}
Reglas:
- Español dominicano natural y cercano, sin groserías. Máximo 95 caracteres por pregunta.
- Preguntas abiertas que inviten a contar una opinión, una preferencia o un recuerdo.
- PROHIBIDO pedir reacciones, likes, compartir, etiquetar o "comenta SÍ / AMÉN / un número". Nada de política, religión polémica, tragedias ni temas sexuales.
- No afirmes hechos que no estén en los datos; mejor pregunta opiniones.
- caption: 1 frase corta y cálida que acompaña la pregunta (puede llevar 1 emoji), sin hashtags.
${recent.length ? `\nNo repitas ni parafrasees estas ya usadas:\n${recent.slice(-25).map((item) => `- ${item}`).join('\n')}` : ''}`;
  const response = await fetch(`${ollamaBaseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      format: {
        type: 'object',
        properties: { items: { type: 'array', items: { type: 'object', properties: { question: { type: 'string' }, caption: { type: 'string' } }, required: ['question', 'caption'] } } },
        required: ['items'],
      },
      think: false,
      stream: false,
      keep_alive: '2m',
      options: { temperature: 0.9, num_predict: 700 },
    }),
    signal: AbortSignal.timeout(4 * 60_000),
  });
  if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
  const payload = await response.json();
  return JSON.parse(payload.message?.content || '{}').items || [];
}

// Una consulta por tema; devuelve la primera pregunta valida de cada tema (en el mismo orden).
async function generateQuestions({ ollamaBaseUrl, model, themes, context = '', recent = [] }) {
  const clean = [];
  for (const theme of themes) {
    const items = await askQuestions({ ollamaBaseUrl, model, theme, context: theme === 'alofoke' ? context : '', recent });
    for (const item of items) {
      const question = String(item.question || '').trim().replace(/^["“]|["”]$/g, '');
      const caption = String(item.caption || '').replace(/#\S+/g, '').trim();
      if (question.length < 15 || question.length > 110 || !question.includes('?')) continue;
      if (BAIT.test(question) || BAIT.test(caption)) continue;
      if ([...recent, ...clean.map((other) => other.question)].some((other) => similar(other, question) >= 0.6)) continue;
      clean.push({ theme, question, caption: `${pick(CAPTION_LINES[theme] || CAPTION_LINES.dominicana, question.length + clean.length)}\n\n${THEME_TAGS[theme] || '#EsferaClick'}` });
      break;
    }
  }
  return clean;
}

module.exports = {
  loadSabias,
  sabiasImagePath,
  nextSabias,
  sabiasCard,
  sabiasCaption,
  versiculoCard,
  oracionCard,
  verseFor,
  prayerFor,
  versiculoCaption,
  oracionCaption,
  trucoCard,
  trucoCaption,
  nextTruco,
  TEAMS,
  lidomGames,
  lidomStandings,
  resultsCard,
  previewCard,
  questionCard,
  resultsCaption,
  previewCaption,
  generateQuestions,
  BAIT,
  similar,
};
