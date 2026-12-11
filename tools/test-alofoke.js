// Prueba del montaje de clips de Alofoke SIN yt-dlp ni publicar: usa un MP4 horizontal local como fuente.
// Uso: docker exec contentcreator-site node /app/tools/test-alofoke.js /app/data/generated-videos/<video-16x9>.mp4 [clips]
// El resultado queda en data/test-videos (pestaña Pruebas), no en Por aprobar.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const server = require('/app/server.js');
const { ensureFaithfulAlofokeCopy } = require('/app/tools/alofoke-copy.js');
const source = process.argv[2];
const count = Number(process.argv[3] || 1);
(async () => {
  const workDir = fs.mkdtempSync('/tmp/alofoke-test-');
  const levels = await server.alofokeLoudness(source);
  const windows = server.alofokeWindows(levels, count * 2);
  console.log(`segundos ${levels.length}, ventanas`, windows.map((w) => w.start));
  for (const [index, window] of windows.entries()) {
    const wav = path.join(workDir, `w${index}.wav`);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-ss', String(window.start), '-t', String(window.length), '-i', source, '-vn', '-ac', '1', '-ar', '16000', wav]);
    const t = Date.now();
    window.words = (await server.transcribeWordsLocal(fs.readFileSync(wav))).map((w) => ({ word: String(w.word).trim(), start: Number(w.start), end: Number(w.end) })).filter((w) => w.word);
    console.log(`ventana ${index + 1}: ${window.words.length} palabras en ${Math.round((Date.now() - t) / 1000)} s`);
  }
  const moments = await server.chooseAlofokeMoments(windows, count);
  console.log('momentos', JSON.stringify(moments, null, 1));
  const testDir = '/app/data/test-videos';
  for (const [index, moment] of moments.filter((m) => windows[m.window - 1] && !m.sensitive).slice(0, count).entries()) {
    const window = windows[moment.window - 1];
    const start = Math.max(0, Math.min(moment.start, window.length - 22));
    const end = Math.min(window.length, Math.max(start + 22, Math.min(moment.end, start + 55)));
    const clipText = window.words.filter((w) => w.start >= start && w.end <= end).map((w) => w.word).join(' ');
    console.log('ANTES', JSON.stringify({ title: moment.title, hook: moment.hook, intro: moment.intro }));
    const faithful = await ensureFaithfulAlofokeCopy(moment, clipText, { askJson: server.askLocalJson, polish: server.polishSpanishText, log: (x) => console.log('  ', x) });
    Object.assign(moment, { title: faithful.title, hook: faithful.hook, intro: faithful.intro, question: faithful.question });
    console.log('DESPUES', faithful.source, JSON.stringify({ title: moment.title, hook: moment.hook, intro: moment.intro, question: moment.question }));
    console.log('TEXTO DEL CLIP:', clipText);
    const clip = await server.renderAlofokeClip({ sourcePath: source, window, moment: { ...moment, start, end }, workDir, index });
    const check = await server.alofokeFramesSafe(clip.outputPath, clip.duration, workDir, index);
    const name = clip.outputName.replace('-alofoke-', '-prueba-alofoke-');
    fs.renameSync(clip.outputPath, path.join(testDir, name));
    fs.mkdirSync(path.join(testDir, name.replace(/\.mp4$/, '')), { recursive: true });
    fs.renameSync(path.join(clip.clipDir, 'scene-1.png'), path.join(testDir, name.replace(/\.mp4$/, ''), 'scene-1.png'));
    fs.writeFileSync(path.join(testDir, name.replace(/\.mp4$/, ''), 'metadata.json'), JSON.stringify({ title: moment.title, hook: moment.hook, idea: moment.intro, destinationId: 'alofoke', duration: clip.duration, script: moment.intro, scenes: [] }, null, 2));
    fs.rmSync(clip.clipDir, { recursive: true, force: true });
    console.log(`CLIP ${name} ${clip.duration}s revision visual: ${check.safe ? 'ok' : check.reason}`);
  }
  fs.rmSync(workDir, { recursive: true, force: true });
})().then(() => process.exit(0)).catch((e) => { console.error('FALLO', e); process.exit(1); });
