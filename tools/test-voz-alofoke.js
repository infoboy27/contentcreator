// Compara la voz ElevenLabs de la intro de Alofoke en un clip ya hecho (no publica nada).
// Uso: docker exec contentcreator-site node /app/tools/test-voz-alofoke.js <workDir del clip> <modelo>
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const server = require('/app/server.js');
const [dir, model = 'eleven_flash_v2_5'] = process.argv.slice(2);
(async () => {
  const base = '/app/data/generated-videos';
  const meta = JSON.parse(fs.readFileSync(path.join(base, dir, 'metadata.json')));
  const intro = (meta.alofoke || {}).intro;
  const tmp = fs.mkdtempSync('/tmp/voz-');
  const mp3 = path.join(tmp, 'i.mp3');
  fs.writeFileSync(mp3, await server.generateElevenLabsSpeech(intro, { speed: 1.05, model }));
  const out = path.join('/app/data/test-videos', `prueba-voz-${model}.mp4`);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', path.join(base, `${dir}.mp4`), '-i', mp3, '-filter_complex',
    "[0:a]volume='if(lt(t,6),0.22,1)':eval=frame[o];[1:a]aresample=44100,adelay=300:all=1,volume=1.6[n];[o][n]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-14:TP=-1.5[a]",
    '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', out]);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(out, intro);
})().then(() => process.exit(0)).catch((e) => { console.error('FALLO', e.message); process.exit(1); });
