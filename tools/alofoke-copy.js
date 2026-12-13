'use strict';
// Barandas para los textos de los clips de La Casa de Alofoke.
// El modelo local (9B) inventa nombres y hechos ("Heresy niega estar en el baño", "Ronny tumba el crisal").
// Aqui se comprueba en codigo que el titulo y la intro salgan de lo que SE DICE en el clip;
// si no, se reescriben solo con la transcripcion del clip y, como ultimo recurso, se usa una cita textual.

const STOP = new Set(`
a al algo ante antes asi aun aunque bien cada casi como con contra cual cuando cuanto de del desde donde dos el ella ellas ellos
en entre era eres es esa ese eso esta estaba estan estar este esto estos fue fueron ha han hasta hay la las le les lo los mas me
mi mis muy nada ni no nos nunca o otra otro para pero poco por porque que quien se ser si sin sobre son su sus tambien te tiene
todo todos tu tus un una uno unos y ya yo ahi aqui eso esa dijo dice dicen hace hizo cuando mientras despues luego entonces
casa alofoke participante participantes momento video clip reel mira mirar escucha vez veces gente
`.trim().split(/\s+/));

// Palabras con mayuscula que no son nombres de personas del clip.
const NOT_NAMES = new Set(['la', 'el', 'en', 'casa', 'alofoke', 'dios', 'rd', 'dj', 'tv', 'facebook', 'esferaclick']);

function norm(value) {
  return String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function tokens(value) {
  return norm(value).match(/[a-zñ0-9]+/g) || [];
}

// Coincidencia flexible (errores de Whisper, plurales, conjugaciones): mismos 5 primeros caracteres.
function heard(word, clipTokens) {
  const w = norm(word);
  if (w.length <= 4) return clipTokens.includes(w);
  const prefix = w.slice(0, 5);
  return clipTokens.some((token) => token.length >= 4 && (token.startsWith(prefix) || (token.length >= 5 && w.startsWith(token.slice(0, 5)))));
}

// Nombres propios: palabras con mayuscula que no van al inicio de frase.
function namesIn(text) {
  const names = [];
  const parts = String(text || '').split(/\s+/);
  let sentenceStart = true;
  for (const raw of parts) {
    const word = raw.replace(/^[¿¡"“'(«]+/, '');
    const clean = word.replace(/[^\p{L}\p{N}]+$/u, '');
    const startsQuote = /^[¿¡"“'(«]/.test(raw);
    if (clean && /^\p{Lu}/u.test(clean) && !sentenceStart && !startsQuote && !NOT_NAMES.has(norm(clean))) names.push(clean);
    sentenceStart = /[.!?:;"”»]$/.test(raw);
  }
  return names;
}

function contentWords(text) {
  return tokens(text).filter((token) => token.length >= 4 && !STOP.has(token));
}

function supportRatio(text, clipTokens) {
  const words = contentWords(text);
  if (!words.length) return 1;
  return words.filter((word) => heard(word, clipTokens)).length / words.length;
}

// Devuelve { ok, problems[] }.
function checkAlofokeCopy(copy, clipText, { titleMin = 0.6, introMin = 0.5 } = {}) {
  const clipTokens = tokens(clipText);
  const problems = [];
  for (const field of ['title', 'hook', 'intro', 'question']) {
    for (const name of namesIn(copy[field])) {
      if (!heard(name, clipTokens)) problems.push(`${field}: el nombre "${name}" no se oye en el clip`);
    }
  }
  const titleRatio = supportRatio(copy.title, clipTokens);
  if (titleRatio < titleMin) problems.push(`title: solo ${Math.round(titleRatio * 100)} % de sus palabras se oyen en el clip`);
  const introRatio = supportRatio(copy.intro, clipTokens);
  if (introRatio < introMin) problems.push(`intro: solo ${Math.round(introRatio * 100)} % de sus palabras se oyen en el clip`);
  if (!String(copy.title || '').trim()) problems.push('title vacio');
  return { ok: problems.length === 0, problems };
}

// Cita textual del clip para el titulo de respaldo: frase corta y con fuerza (¡! o ¿?).
function pickAlofokeQuote(clipText) {
  const sentences = String(clipText || '')
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim().replace(/^[-–—,\s]+/, ''))
    .filter(Boolean);
  let best = null;
  for (const [index, sentence] of sentences.entries()) {
    const words = sentence.split(/\s+/);
    if (words.length < 3 || words.length > 10) continue;
    const content = contentWords(sentence).length;
    if (!content) continue;
    let score = content * 2 - Math.abs(words.length - 6);
    if (/[!?]$/.test(sentence)) score += 3;
    if (index === 0) score += 1;
    if (!best || score > best.score) best = { sentence, score };
  }
  if (!best) {
    const words = String(clipText || '').split(/\s+/).filter(Boolean).slice(0, 8);
    if (!words.length) return '';
    best = { sentence: words.join(' ') };
  }
  return best.sentence.replace(/^[¿¡]?/, (mark) => mark).replace(/[.,;:]+$/, '');
}

// Palabrotas: Meta muestra menos los textos vulgares. Se suavizan con un asterisco en la primera vocal
// ("está todo c*gado"), sin cambiar el sentido ni romper la fidelidad a la transcripcion.
// Solo afecta los textos de la IA (titulo, texto en pantalla, intro, pregunta), no los subtitulos del audio.
const PROFANITY = /(?<![\p{L}*])(?:cag(?:a|á|o|ó|ue|ué|ar|ad|ao|ón|on)\p{L}*|mierd\p{L}*|coño\p{L}*|caraj\p{L}*|cabr[oó]n\p{L}*|put[ao]s?|putic\p{L}*|hijuep\p{L}*|pendej\p{L}*|verg(?:a|as|ón|on|uer\p{L}*)|mamagu\p{L}*|mamañ\p{L}*|ñema\p{L}*|sing(?:a|as|ar|ado|ada|ao|ó|ue|uen|ando)|ching\p{L}*|maric[oó]n\p{L}*|jod(?:a|as|e|er|es|ido|ida|idos|idas|ió|ó|ón|on|ienda)|culo|culos|culito)(?!\p{L})/giu;
function softenProfanity(text) {
  return String(text || '').replace(PROFANITY, (word) => word.replace(/^(\p{L}[^aeiouáéíóú]*)([aeiouáéíóú])/iu, '$1*'));
}
function softenCopy(copy) {
  return { ...copy, title: softenProfanity(copy.title), hook: softenProfanity(copy.hook), intro: softenProfanity(copy.intro), question: softenProfanity(copy.question) };
}

// Temas sensibles (2026-12-12, pedido del usuario tras "¿Es racismo sentarse al lado de un negro?"):
// raza, color de piel, nacionalidad, orientacion sexual, religion y odio. Meta les quita alcance o marca la pagina.
// Si aparecen en los textos de la IA o en lo que se dice en el clip, el clip no se publica.
const SENSITIVE_TOPIC = /racis|racial|(?<!\p{L})razas?(?!\p{L})|(?<!\p{L})negr(?:o|a|os|as|ito|ita|itos|itas)(?!\p{L})|(?<!\p{L})priet[oa]s?(?!\p{L})|haitian|xen[oó]fob|discrimin|homosex|(?<!\p{L})gays?(?!\p{L})|lesbian|maric|transg[eé]ner|transexual|travest|esclav|(?<!\p{L})nazi|antisemit|(?<!\p{L})jud[ií]o|musulm|isl[aá]m|terroris/iu;
function sensitiveTopic(text) {
  const match = String(text || '').normalize('NFC').match(SENSITIVE_TOPIC);
  return match ? match[0] : null;
}

function quoteFallbackCopy(clipText, hook) {
  const quote = pickAlofokeQuote(clipText);
  const hookOk = hook && namesIn(hook).every((name) => heard(name, tokens(clipText)));
  return {
    title: quote ? `"${quote}" en La Casa de Alofoke` : 'Lo que se dijo en La Casa de Alofoke',
    hook: hookOk ? hook : 'Escucha lo que dijo',
    intro: quote ? `Escucha lo que se dijo en La Casa de Alofoke: "${quote}".` : 'Escucha lo que se dijo en La Casa de Alofoke.',
    question: '¿Qué opinan de esto?',
  };
}

function rewritePrompt(clipText, participants) {
  return [
    'Abajo esta la transcripcion automatica EXACTA de un clip corto del reality dominicano "La Casa de Alofoke 3" (puede tener errores de reconocimiento de voz).',
    'Escribe en espanol, con tildes, para una pagina de Facebook de farandula:',
    '- "title": 6 a 12 palabras.',
    '- "hook": 3 a 7 palabras para la pantalla (puede ser una pregunta).',
    '- "intro": una frase de 10 a 18 palabras que empiece con "En La Casa de Alofoke".',
    '- "question": pregunta corta para que la gente comente.',
    'REGLAS ESTRICTAS:',
    '1. Describe SOLO lo que se dice en la transcripcion. No inventes acciones, objetos, lugares, bebidas, peleas ni motivos.',
    '2. Nombra a una persona SOLO si su nombre aparece escrito en la transcripcion. Si no, di "un participante" o "una participante".',
    '3. Usa las mismas palabras de la transcripcion siempre que puedas.',
    '4. Si no se entiende bien que pasa, usa como titulo una cita corta y literal de la transcripcion entre comillas, por ejemplo: "Yo no estaba ahí": se defiende una participante.',
    participants ? `Ortografia de los nombres (usalos solo si se oyen): ${participants}` : '',
    '',
    'TRANSCRIPCION DEL CLIP:',
    clipText,
  ].filter((line) => line !== '').join('\n');
}

const copySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string' },
    hook: { type: 'string' },
    intro: { type: 'string' },
    question: { type: 'string' },
  },
  required: ['title', 'hook', 'intro', 'question'],
};

// askJson(prompt, schema) -> objeto. polish(text) -> texto corregido.
// Devuelve { title, hook, intro, question, source: 'original'|'rewrite'|'quote', problems }.
async function faithfulAlofokeCopy(moment, clipText, { askJson, polish = (value) => value, participants = '', log = () => {} } = {}) {
  const original = { title: moment.title, hook: moment.hook, intro: moment.intro, question: moment.question };
  if (!String(clipText || '').trim()) return { ...original, source: 'original', problems: ['sin transcripcion'] };
  const first = checkAlofokeCopy(original, clipText);
  if (first.ok) return { ...original, source: 'original', problems: [] };
  log(`titulo "${original.title}" no es fiel al clip (${first.problems.join('; ')}); reescribiendo`);
  try {
    const raw = await askJson(rewritePrompt(clipText, participants), copySchema);
    const rewritten = {
      title: polish(raw.title || ''),
      hook: polish(raw.hook || ''),
      intro: polish(raw.intro || ''),
      question: polish(raw.question || '') || original.question,
    };
    const second = checkAlofokeCopy(rewritten, clipText);
    if (second.ok) return { ...rewritten, source: 'rewrite', problems: first.problems };
    log(`reescritura "${rewritten.title}" tampoco es fiel (${second.problems.join('; ')}); uso una cita textual`);
  } catch (error) {
    log(`reescritura fallo (${error.message}); uso una cita textual`);
  }
  return { ...quoteFallbackCopy(clipText, original.hook), source: 'quote', problems: first.problems };
}

async function ensureFaithfulAlofokeCopy(moment, clipText, options = {}) {
  return softenCopy(await faithfulAlofokeCopy(moment, clipText, options));
}

module.exports = { sensitiveTopic, softenProfanity, checkAlofokeCopy, ensureFaithfulAlofokeCopy, pickAlofokeQuote, quoteFallbackCopy, namesIn, supportRatio, tokens };
