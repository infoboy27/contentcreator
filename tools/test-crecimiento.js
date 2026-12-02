// Prueba sin GPU ni publicar: rendimiento de YouTube, noticias de farandula, ideas por resultados e informe.
// Uso: docker exec contentcreator-site node /app/tools/test-crecimiento.js [rendimiento|noticias|ideas|informe]
// Las ideas se generan para una fecha de prueba y NO se guardan en ai-ideas.json (si en idea-context.json).
const server = require('/app/server.js');
const what = process.argv[2] || 'todo';
(async () => {
  if (['todo', 'rendimiento'].includes(what)) {
    for (const id of ['religioso', 'fanspeliculas']) {
      const p = await server.channelPerformance(id, { force: true });
      console.log(`\n== ${id}: ${p.subscribers} subs, mediana ${p.medianViews}, ventana ${p.window}`, p.weekly);
      p.top.forEach((v) => console.log('  TOP', v.views, v.viewPercentage ?? '-', '%', v.title));
      p.bottom.forEach((v) => console.log('  BAJO', v.views, v.title));
    }
  }
  if (['todo', 'noticias'].includes(what)) {
    const news = await server.entertainmentNews({ force: true });
    console.log(`\n== noticias: ${news.length}`);
    news.slice(0, 12).forEach((n) => console.log('  -', n.date || '', n.source, '|', n.title));
  }
  if (['todo', 'ideas'].includes(what)) {
    for (const id of ['religioso', 'fanspeliculas']) {
      const ideas = await server.generateAiIdeas(id, '2099-01-01', { count: 7 });
      console.log(`\n== ideas ${id}:`);
      ideas.forEach((i) => console.log('  -', i, server.titleProblem(i) ? `[${server.titleProblem(i)}]` : ''));
    }
  }
  if (['todo', 'informe'].includes(what)) {
    console.log('\n' + server.performanceReportHtml(await server.performanceSummary()));
  }
})().catch((e) => { console.error('FALLO', e); process.exit(1); });
