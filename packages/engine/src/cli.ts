import { parseArgs } from 'node:util';
import { checkClaim, checkPage, checkProduct, separarVencidos, SourceClass, TopicBrief, type Violation } from '@bem-apoiado/core';
import { z } from 'zod';
import { callJson, creditsSpent, setRunBudget } from './llm.ts';
import { MODELS, type Role } from './models.ts';
import { newRunId } from './runs.ts';
import { rawIntact, reextract, snapshot } from './snapshot.ts';
import { discoverSources } from './stages/discover.ts';
import { improveTopic } from './stages/improve.ts';
import { planTopic } from './stages/plan.ts';
import { bootstrapNiche } from './stages/bootstrap.ts';
import { runCycle } from './stages/autopilot.ts';
import { findProducts, findProductsFromAmazon } from './stages/products.ts';
import { editPage } from './stages/edit.ts';
import { buildPage } from './stages/page.ts';
import { reviewMetrics, reviewPage } from './stages/review.ts';
import { applyCalibration, calibrate, loadVerdicts, recordVerdict } from './feedback.ts';
import { loadTopic } from './stages/research.ts';
import { creditsThisMonth, MONTHLY_CREDIT_CAP, webSearch } from './search.ts';
import { renderStatus } from './status.ts';
import { research } from './stages/research.ts';
import { buildIndex, loadPages, loadProducts, loadSources, loadTopics, PAGES_DIR, PRODUCTS_DIR, TOPICS_DIR, writeJson } from './store.ts';
import { loadNiche } from './niche.ts';
import { join } from 'node:path';

const [command, ...rest] = process.argv.slice(2);

async function main(): Promise<number> {
  switch (command) {
    case 'snapshot': {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { publisher: { type: 'string' }, class: { type: 'string' }, note: { type: 'string' }, via: { type: 'string', default: 'direct' } },
      });
      const url = positionals[0];
      if (!url || !values.publisher || !values.class) {
        console.error('uso: snapshot <url> --publisher "Nome" --class manufacturer|regulator|standard_body|independent_test|retailer_listing|other');
        return 2;
      }
      const { source, created } = await snapshot({
        url,
        publisher: values.publisher,
        sourceClass: SourceClass.parse(values.class),
        via: values.via === 'tavily' ? 'tavily' : 'direct',
        ...(values.note ? { note: values.note } : {}),
      });
      console.log(`${created ? 'NOVO' : 'JA_EXISTE'} ${source.id} ${source.text_chars} chars ${source.final_url}`);
      return 0;
    }
    case 'validate': {
      // Gate determinístico: roda antes de todo build. Qualquer violação impede a publicação.
      const idx = buildIndex();
      const violations: Violation[] = [];
      for (const s of idx.sources.values()) {
        if (!rawIntact(s)) violations.push({ code: 'SOURCE_RAW_CORRUPT', where: `source:${s.id}`, detail: s.raw_file });
      }
      for (const claim of idx.claims.values()) violations.push(...checkClaim(claim, idx));
      const products = loadProducts();
      const kindLabels = new Map(loadNiche().product_kinds.map((k) => [k.id, k.label]));
      for (const p of products) violations.push(...checkProduct(p, idx, new Date(), kindLabels.get(p.kind), loadNiche().forbidden_terms));
      // Vocabulário de tipos de produto pertence ao perfil de nicho.
      const kinds = new Set(loadNiche().product_kinds.map((k) => k.id));
      for (const p of products) if (!kinds.has(p.kind)) violations.push({ code: 'PRODUCT_KIND_NOT_IN_NICHE', where: `product:${p.asin}`, detail: p.kind });
      for (const t of loadTopics()) for (const k of t.product_kinds) if (!kinds.has(k)) violations.push({ code: 'TOPIC_KIND_NOT_IN_NICHE', where: `topic:${t.slug}`, detail: k });
      const pages = loadPages();
      for (const page of pages) {
        violations.push(...checkPage(page, idx).map((v) => ({ ...v, where: `${page.slug}:${v.where}` })));
      }
      // Disponibilidade vencida é questão de tempo, não de integridade: o site esconde o cartão
      // (productsFor) e a manutenção do ciclo renova ou retira o produto. Avisa, mas não trava o deploy.
      // 28/12: a escolha do editor vencida (45 dias) segue a mesma regra. De 27 a 28/12 ela travou deploy, vereditos e
      // fila do site inteiro, e o painel promete só que o cartão sai até reconferir.
      const { warnings, blocking } = separarVencidos(violations);
      for (const v of warnings) console.warn(`! ${v.code} ${v.where} ${v.detail} (cartão oculto)`);
      for (const v of blocking) console.error(`✗ ${v.code} ${v.where} ${v.detail}`);
      console.log(
        `validate: ${idx.sources.size} fontes, ${idx.claims.size} evidências, ${products.length} produtos, ${pages.length} páginas, ${blocking.length} violações${warnings.length ? `, ${warnings.length} produto(s) com conferência vencida` : ''}`,
      );
      return blocking.length === 0 ? 0 : 1;
    }
    case 'reextract': {
      const changed: string[] = [];
      for (const s of loadSources()) {
        if (!rawIntact(s)) {
          console.error(`✗ ${s.id} bruto corrompido; rode snapshot de novo em ${s.url}`);
          continue;
        }
        const u = await reextract(s);
        if (u.text_chars !== s.text_chars) changed.push(u.id);
        console.log(`${u.id} ${s.text_chars} -> ${u.text_chars} chars (v${u.extractor_version})`);
      }
      // Texto novo (ex.: tabela que passou a ser legível): a fonte volta para a pesquisa das pautas que a usam.
      for (const t of loadTopics()) {
        const back = t.researched_source_ids.filter((id) => changed.includes(id));
        if (back.length) {
          writeJson(join(TOPICS_DIR, `${t.slug}.json`), TopicBrief.parse({ ...t, researched_source_ids: t.researched_source_ids.filter((id) => !back.includes(id)) }));
          console.log(`  ${t.slug}: ${back.length} fonte(s) voltam para a pesquisa`);
        }
      }
      console.log('Rode `validate` em seguida: trechos citados precisam continuar presentes.');
      return 0;
    }
    case 'research': {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { only: { type: 'string', multiple: true }, budget: { type: 'string', default: '40' } },
      });
      setRunBudget(Number(values.budget));
      const slug = positionals[0];
      if (!slug) {
        console.error('uso: research <slug-da-pauta> [--only src_x ...]');
        return 2;
      }
      const runId = newRunId(slug);
      const r = await research(slug, runId, undefined, values.only);
      for (const [q, n] of Object.entries(r.coverage)) console.log(`${n > 0 ? '✓' : '✗'} ${q}: ${n} evidências`);
      const byReason = new Map<string, number>();
      r.rejected.forEach((x) => byReason.set(x.reason, (byReason.get(x.reason) ?? 0) + 1));
      console.log(
        `run ${runId}: ${r.accepted.length} aceitas, ${r.rejected.length} rejeitadas ${JSON.stringify(Object.fromEntries(byReason))}, ` +
          `${r.usage.calls} chamadas, tokens ${r.usage.input_tokens}/${r.usage.output_tokens}, ~${creditsSpent().toFixed(1)} créditos, erros ${r.errors.length}`,
      );
      for (const e of r.errors) console.error(`✗ ${e.source_id}: ${e.error}`);
      return r.errors.length === 0 ? 0 : 1;
    }
    case 'page': {
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { budget: { type: 'string', default: '80' } } });
      const slug = positionals[0];
      if (!slug) {
        console.error('uso: page <slug-da-pauta> [--budget créditos]');
        return 2;
      }
      setRunBudget(Number(values.budget));
      const runId = newRunId(slug);
      const r = await buildPage(slug, runId);
      console.log(
        `run ${runId}: ${r.status} em ${r.rounds} rodada(s), ${r.usage.calls} chamadas, tokens ${r.usage.input_tokens}/${r.usage.output_tokens}, ~${creditsSpent().toFixed(1)} créditos`,
      );
      if (r.status === 'SAFE_STOP') {
        console.error(`SAFE_STOP ${r.reason}`);
        for (const i of r.open_issues) console.error(`  · ${i}`);
        return 1;
      }
      console.log(`página gravada: data/pages/${slug}.json (${r.page.sections.length} seções, status ${r.page.status})`);
      if (r.status === 'NOT_PUBLISHABLE') {
        console.error(`revisão editorial reprovou: ${r.review.summary}`);
        for (const m of r.review.missing) console.error(`  falta: ${m}`);
        return 1;
      }
      return 0;
    }
    case 'edit': {
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { budget: { type: 'string', default: '30' } } });
      const page = loadPages().find((p) => p.slug === positionals[0]);
      if (!page) {
        console.error('uso: edit <slug-de-página-existente> [--budget créditos]');
        return 2;
      }
      setRunBudget(Number(values.budget));
      const runId = newRunId(`${page.slug}-edit`);
      const r = await editPage(page, runId);
      console.log(`run ${runId}: ${JSON.stringify(r)} ~${creditsSpent().toFixed(1)} créditos`);
      return r.status === 'REVERTED' ? 1 : 0;
    }
    case 'discover': {
      const { positionals, values } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { searches: { type: 'string', default: '8' }, sources: { type: 'string', default: '14' }, budget: { type: 'string', default: '5' } },
      });
      if (!positionals[0]) {
        console.error('uso: discover <slug> [--searches 8] [--sources 14]');
        return 2;
      }
      setRunBudget(Number(values.budget));
      const runId = newRunId(`${positionals[0]}-discover`);
      const r = await discoverSources(positionals[0], runId, { maxSearches: Number(values.searches), maxSources: Number(values.sources) });
      for (const a of r.added) console.log(`${a.created ? 'NOVA ' : 'JÁ   '} ${a.source_class.padEnd(16)} ${a.publisher.padEnd(14)} ${a.url}`);
      for (const e of r.snapshot_errors) console.error(`✗ ${e.url}: ${e.error}`);
      console.log(`run ${runId}: ${r.queries.length} buscas, ${r.added.length} fontes, ${r.skipped_blocked} bloqueadas, ${r.suggestions.length} domínios sugeridos; Tavily no mês: ${r.tavily_credits_month}`);
      for (const s of r.suggestions.slice(0, 12)) console.log(`  sugestão: ${s.host}  (${s.title.slice(0, 60)})`);
      return 0;
    }
    case 'search': {
      const q = rest.join(' ').trim();
      if (!q) {
        console.error('uso: search <consulta>');
        return 2;
      }
      const results = await webSearch(q);
      for (const r of results) console.log(`${r.score.toFixed(2)}  ${r.url}\n      ${r.title}`);
      console.log(`Tavily este mês: ${creditsThisMonth()} / ${MONTHLY_CREDIT_CAP} créditos`);
      return 0;
    }
    case 'review': {
      // Reavalia uma página existente: reprovada vira rascunho; aprovada só sobe se a auditoria passou.
      const { positionals } = parseArgs({ args: rest, allowPositionals: true });
      const page = loadPages().find((p) => p.slug === positionals[0]);
      if (!page) {
        console.error('uso: review <slug>');
        return 2;
      }
      setRunBudget(10);
      const topic = loadTopic(page.slug);
      const { review } = await reviewPage(page, topic);
      // Grava o resultado: lacunas na pauta; página reprovada vira rascunho, aprovada só volta a valer
      // se já tinha passado na auditoria de evidências.
      writeJson(join(TOPICS_DIR, `${page.slug}.json`), TopicBrief.parse({ ...topic, evidence_gaps: review.publishable ? [] : review.missing }));
      const status = review.publishable && page.provenance.audit_verdict === 'pass' ? 'approved' : 'draft';
      const provenance = { ...page.provenance, review: reviewMetrics(review) };
      writeJson(join(PAGES_DIR, `${page.slug}.json`), { ...page, provenance, status: page.status === 'published' ? page.status : status });
      console.log(JSON.stringify(review, null, 2));
      console.log(`~${creditsSpent().toFixed(1)} créditos`);
      return review.publishable ? 0 : 1;
    }
    case 'verdict': {
      // Veredito do editor humano: aprova (vai ao ar no próximo deploy) ou recusa com motivo
      // (o motivo vira nota editorial da pauta). Alimenta a calibração da revisão.
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { reason: { type: 'string' } } });
      const [slug, verdict] = positionals;
      if (!slug || (verdict !== 'approve' && verdict !== 'reject') || !values.reason) {
        console.error('uso: verdict <slug> approve|reject --reason "motivo"');
        return 2;
      }
      const h = recordVerdict(slug, verdict, values.reason);
      // Motivo que vale para todas as páginas vira lição do redator (editor-lessons.ts).
      const { learnFromEditor } = await import('./editor-lessons.ts');
      const learned = verdict === 'reject' ? await learnFromEditor(slug, values.reason).catch(() => null) : null;
      if (learned) console.log(`lição nova para todas as páginas: "${learned}"`);
      console.log(`${h.slug}: ${h.verdict} registrado${h.review ? ` (regra dizia ${h.review.rule_publishable ? 'publicar' : 'não publicar'})` : ' (sem métricas de revisão)'}`);
      return 0;
    }
    case 'changes': {
      // changes <ref> [--publicas]: o que o resultado muda (JSON) ou só quantas mudanças públicas tem.
      // --ids: ids das mudanças públicas separados por vírgula (descartar ajuste guardando o aprendizado).
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { publicas: { type: 'boolean' }, ids: { type: 'boolean' } } });
      if (!positionals[0]) {
        console.error('uso: changes <ref> [--publicas]');
        return 2;
      }
      const { gitChanges } = await import('./changes.ts');
      const { summary } = gitChanges(positionals[0]);
      console.log(values.ids ? summary.items.map((i) => i.id).join(',') : values.publicas ? String(summary.items.length) : JSON.stringify(summary, null, 2));
      return 0;
    }
    case 'changes-exclude': {
      // changes-exclude <ref> <id,id>: depois do merge, desfaz só os itens que o editor desmarcou.
      const [ref, ids] = rest;
      if (!ref || !ids) {
        console.error('uso: changes-exclude <ref> <id,id,...>');
        return 2;
      }
      const { applyExclusions } = await import('./changes.ts');
      for (const t of applyExclusions(ref, ids.split(',').filter(Boolean))) console.log(`recusado: ${t}`);
      return 0;
    }
    case 'product-read': {
      // product-read <link|ASIN>: lê o anúncio e imprime o formulário preenchido (linha LEITURA <json>); não grava nada.
      const { readListingInfo } = await import('./stages/products.ts');
      try {
        console.log(`LEITURA ${JSON.stringify(await readListingInfo(rest[0] ?? ''))}`);
      } catch (e) {
        console.log(`LEITURA ${JSON.stringify({ error: (e as Error).message.slice(0, 200), link: rest[0] ?? '' })}`);
      }
      return 0;
    }
    case 'product-pick': {
      // product-pick <link|ASIN> <tipo> <marca> <nome...>: produto escolhido pelo editor no painel.
      const [url, kind, brand, ...name] = rest;
      if (!url || !kind || !brand || !name.length) {
        console.error('uso: product-pick <link|ASIN> <tipo> <marca> <nome do produto>');
        return 2;
      }
      const { editorPick, listingWarnings } = await import('./stages/products.ts');
      const { loadRegistry } = await import('./stages/discover.ts');
      const p = editorPick({ url, kind, brand, label: name.join(' ') });
      console.log(`produto do editor: ${p.label} (${p.asin}, ${p.kind})`);
      const known = [...loadProducts().map((x) => x.brand), ...loadRegistry().allow.filter((a) => a.source_class === 'manufacturer').map((a) => a.publisher)];
      for (const w of listingWarnings(url, brand, known)) console.log(`⚠ atenção: ${w}`);
      return 0;
    }
    case 'product-recheck': {
      const { editorRecheck } = await import('./stages/products.ts');
      const p = editorRecheck(rest[0] ?? '');
      console.log(`reconferido: ${p.label} (${p.editor!.checked_at})`);
      return 0;
    }
    case 'product-remove': {
      // product-remove <ASIN> <motivo...>: tira do site e grava em products-retired (a busca não traz de volta).
      const [asin, ...why] = rest;
      const p = loadProducts().find((x) => x.asin === asin);
      if (!p) {
        console.error(`produto ${asin} não está no catálogo`);
        return 2;
      }
      const { RETIRED_DIR } = await import('./stages/refresh.ts');
      const { unlinkSync } = await import('node:fs');
      writeJson(join(RETIRED_DIR, `${p.asin}.json`), { ...p, retired_at: new Date().toISOString(), reason: why.join(' ') || 'removido pelo editor' });
      unlinkSync(join(PRODUCTS_DIR, `${p.asin}.json`));
      console.log(`removido: ${p.label}`);
      return 0;
    }
    case 'lesson-remove': {
      const { removeEditorLesson } = await import('./editor-lessons.ts');
      const t = removeEditorLesson(rest[0] ?? '');
      if (!t) {
        console.error('lição não encontrada');
        return 2;
      }
      console.log(`lição removida: ${t}`);
      return 0;
    }
    case 'queue': {
      const [op, ...words] = rest;
      const query = words.join(' ');
      if ((op !== 'add' && op !== 'remove') || !query) {
        console.error('uso: queue add|remove <consulta>');
        return 2;
      }
      const { editQueue, recusaDaFila, conhecidasDaFila } = await import('./stages/autopilot.ts');
      const motivo = op === 'add' ? recusaDaFila(query, conhecidasDaFila()) : null;
      console.log(editQueue(op, query) ? `fila: ${op} "${query}"` : `fila sem mudança ("${query}" ${motivo ?? (op === 'add' ? 'já está na fila' : 'não está na fila')})`);
      return 0;
    }
    case 'reaudit': {
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { budget: { type: 'string', default: '30' } } });
      const page = loadPages().find((p) => p.slug === positionals[0]);
      if (!page) {
        console.error('uso: reaudit <slug> [--budget créditos]');
        return 2;
      }
      setRunBudget(Number(values.budget));
      const { reauditPage } = await import('./stages/reaudit.ts');
      const runId = newRunId(`${page.slug}-reaudit`);
      const r = await reauditPage(page, runId);
      console.log(`run ${runId}: ${JSON.stringify(r)}`);
      console.log(`~${creditsSpent().toFixed(1)} créditos`);
      return r.status === 'CLEAN' || r.status === 'FIXED' ? 0 : 1;
    }
    case 'registry': {
      // Cadastro de domínios (aprovação humana pelo painel): registry allow <host> <classe> <publicador...> | registry block <host>
      const [op, host, cls, ...pub] = rest;
      const { editRegistry } = await import('./stages/discover.ts');
      if (op === 'allow' && host && cls && pub.length) console.log(editRegistry('allow', host, pub.join(' '), cls as never) ? `cadastrado: ${host} (${cls}, ${pub.join(' ')})` : `${host} já estava no cadastro`);
      else if (op === 'block' && host) console.log(editRegistry('block', host) ? `bloqueado: ${host}` : `${host} já estava no cadastro`);
      else if (op === 'undo' && host) {
        // Desfaz a decisão (do motor ou do editor): o domínio volta à lista de domínios novos.
        const { forgetDomain, recordDecision } = await import('./stages/domains.ts');
        const ok = forgetDomain(host);
        if (ok) recordDecision({ host, action: 'undo', reason: 'desfeito pelo editor no painel', at: new Date().toISOString(), by: 'editor' });
        console.log(ok ? `desfeito: ${host} volta para domínios novos` : `${host} não estava no cadastro`);
      } else {
        console.error('uso: registry allow <host> <manufacturer|regulator|standard_body|independent_test> <publicador> | registry block <host> | registry undo <host>');
        return 2;
      }
      return 0;
    }
    case 'announce': {
      // Avisa IndexNow e Search Console do que mudou no sitemap do site no ar (roda no sync; sem IA, sem crédito).
      const { announce } = await import('./announce.ts');
      const r = await announce();
      if (r.changed || r.sent) console.log(`aviso aos buscadores: ${r.changed} URL(s) mudaram; IndexNow ${r.indexnow}; Google ${r.gsc}`);
      return 0;
    }
    case 'ideas': {
      // Descobre pautas no autocompletar do Google; --promote N põe as N melhores na fila.
      const { values } = parseArgs({ args: rest, options: { promote: { type: 'string', default: '0' } } });
      setRunBudget(5);
      const { discoverIdeas, promoteIdeas } = await import('./stages/ideas.ts');
      const { editQueue } = await import('./stages/autopilot.ts');
      const r = await discoverIdeas();
      for (const i of r.added) console.log(`${String(i.score).padStart(3)}  ${i.query}  ← ${i.from.slice(0, 3).join(' | ')}`);
      const p = promoteIdeas((q) => editQueue('add', q), Number(values.promote));
      console.log(`${r.added.length} ideia(s) nova(s), ${r.total} no total; na fila: ${p.join('; ') || 'nenhuma'} (~${creditsSpent().toFixed(2)} créditos)`);
      return 0;
    }
    case 'manual-edit': {
      // Edição manual (painel): manual-edit <slug> <arquivo.json com {ref: texto}>. Só grava se o auditor sustentar.
      const [slug, file] = rest;
      const page = loadPages().find((p) => p.slug === slug);
      if (!page || !file) {
        console.error('uso: manual-edit <slug> <edits.json>');
        return 2;
      }
      setRunBudget(5);
      const { readFileSync } = await import('node:fs');
      const { manualEdit } = await import('./stages/manual-edit.ts');
      const r = await manualEdit(page, JSON.parse(readFileSync(file, 'utf8')), newRunId(`${slug}-editor`));
      if (r.status === 'SAVED') console.log(`edição salva: ${r.changed.length} bloco(s) (${r.changed.join(', ')})`);
      else if (r.status === 'UNCHANGED') console.log('nada mudou');
      else for (const p of r.problems) console.log(`✗ ${p.ref}: ${p.msg}`);
      console.log(`~${creditsSpent().toFixed(2)} créditos`);
      return r.status === 'REJECTED' ? 1 : 0;
    }
    case 'reuse': {
      if (!rest[0]) {
        console.error('uso: reuse <slug>');
        return 2;
      }
      setRunBudget(5);
      const { reuseEvidence } = await import('./stages/reuse.ts');
      const r = await reuseEvidence(rest[0]);
      console.log(`${r.reused} evidência(s) reaproveitada(s) de ${r.sources} fonte(s); ~${creditsSpent().toFixed(2)} créditos`);
      return 0;
    }
    case 'adjust': {
      // Ajuste pedido no painel para uma página: adjust <slug> <arquivo.txt com o pedido>. Mesmas fontes; só
      // grava se o auditor sustentar. Sai com 1 se não salvou (o script não faz commit).
      const [slug, file] = rest;
      if (!slug || !file) {
        console.error('uso: adjust <slug> <arquivo-com-o-pedido.txt>');
        return 2;
      }
      // 05/11: com 15 (30 com pesquisa), 8 de 19 ajustes da auditoria semanal e 2 pedidos do editor pararam no teto
      // durante a auditoria das fontes (gasto 15,2 a 25,8) e não salvaram nada: o crédito gasto se perdia inteiro.
      // Os que salvaram custaram 5 a 15. O teto da rodada da auditoria (painel-acao.sh) limita o total.
      setRunBudget(25);
      const { readFileSync } = await import('node:fs');
      const { adjustWithResearch } = await import('./stages/requests.ts');
      const pesquisar = rest.includes('--pesquisar');
      if (pesquisar) setRunBudget(45);
      const text = readFileSync(file, 'utf8').slice(0, 1000);
      // Com ou sem pesquisa, o mesmo caminho: escolhe blocos e títulos, remenda, audita a seção e corrige.
      // --blocos=a,b: blocos já escolhidos (auditoria do site), sem o seletor.
      const blocos = /^--blocos=(.+)$/.exec(rest.find((x) => x.startsWith('--blocos=')) ?? '')?.[1]?.split(',').filter(Boolean);
      const msg = await adjustWithResearch(slug, text, newRunId(`${slug}-ajuste`), undefined, { research: pesquisar, ...(blocos?.length ? { refs: blocos, learn: false } : {}) });
      console.log(`→ ${msg}`);
      console.log(`~${creditsSpent().toFixed(2)} créditos`);
      // Sucesso = não diz "NÃO salvo": a mensagem pode começar por "lição nova…" ou "página reorganizada…"
      // (22/10: mover tabela salvava a página e o script tratava como falha, sem commit).
      return /NÃO salvo/.test(msg) ? 1 : 0;
    }
    case 'credits-since': {
      // credits-since <ISO>: créditos do livro-caixa desde o instante (o script da auditoria do site usa para o teto
      // total: o teto do audit-site valia só para a leitura, e cada ajuste tinha o próprio — 05/11: 245 com teto 40).
      const since = Date.parse(rest[0] ?? '');
      if (!Number.isFinite(since)) {
        console.error('uso: credits-since <data ISO>');
        return 2;
      }
      const { ledger } = await import('./credits.ts');
      console.log(ledger().filter((e) => Date.parse(e.at) >= since).reduce((t, e) => t + e.credits, 0).toFixed(1));
      return 0;
    }
    case 'audit-site': {
      // Auditoria do site (botão do painel): audit-site [--max=40]. Imprime uma linha AJUSTE por página com problema
      // (slug, arquivo do pedido, blocos); o script painel-acao.sh transforma cada uma em resultado no quadro.
      const max = Math.min(150, Math.max(5, Number(/^--max=(\d+)$/.exec(rest.find((x) => x.startsWith('--max=')) ?? '')?.[1] ?? 40)));
      setRunBudget(max + 5);
      const { auditSite } = await import('./stages/site-audit.ts');
      const r = await auditSite(max);
      for (const a of r.audited) console.log(`${a.slug}: ${a.findings.length ? a.findings.map((f) => `${f.check} em ${f.ref}`).join('; ') : 'limpa'}`);
      console.log(`auditadas ${r.audited.length}, com problema ${r.audited.filter((a) => a.findings.length).length}; ${r.skipped} auditada(s) há menos de 14 dias${r.left ? `; ${r.left} ficaram para a próxima rodada (teto de ${max} créditos)` : ''}`);
      console.log(`~${creditsSpent().toFixed(2)} créditos na auditoria`);
      for (const a of r.adjustments) console.log(`AJUSTE\t${a.slug}\t${a.file}\t${a.refs.join(',')}`);
      return 0;
    }
    case 'request': {
      // Pedido em texto livre (painel): request <arquivo.txt>
      if (!rest[0]) {
        console.error('uso: request <arquivo-com-o-pedido.txt>');
        return 2;
      }
      setRunBudget(15);
      const { readFileSync } = await import('node:fs');
      const { handleRequest } = await import('./stages/requests.ts');
      const r = await handleRequest(readFileSync(rest[0], 'utf8').slice(0, 2000), newRunId('pedido'));
      console.log(`→ ${r.reply}`);
      for (const d of r.done) console.log(`✓ ${d}`);
      for (const f of r.failed) console.log(`✗ ${f}`);
      console.log(`~${creditsSpent().toFixed(2)} créditos`);
      return 0;
    }
    case 'calibrate': {
      const { values } = parseArgs({ args: rest, options: { apply: { type: 'boolean', default: false } } });
      const r = calibrate(loadVerdicts());
      console.log(`${r.labels} vereditos com métricas; regra atual (enchimento ≤ ${r.current.max_filler_ratio}, critérios ≥ ${r.current.min_criteria}) concorda em ${r.current.agree}`);
      console.log(`melhor: enchimento ≤ ${r.best.max_filler_ratio}, critérios ≥ ${r.best.min_criteria} concorda em ${r.best.agree}`);
      for (const d of r.disagreements) console.log(`  discorda: ${d.slug} (editor ${d.human}, regra ${d.rule ? 'publicar' : 'não publicar'})`);
      if (values.apply) console.log(applyCalibration(r) ? 'limites atualizados em data/calibration.json' : r.labels < 8 ? 'amostra pequena: limites mantidos' : 'sem ganho: limites mantidos');
      return 0;
    }
    case 'scope-backfill': {
      // Alcance (produto | marca | geral) nas evidências que não têm: scope-backfill [--all]. Decisão tipada barata (Jev).
      const { values } = parseArgs({ args: rest, options: { all: { type: 'boolean', default: false } } });
      const { backfillScopes } = await import('./stages/scope.ts');
      const r = await backfillScopes(undefined, !values.all);
      console.log(`alcance gravado em ${r.set} de ${r.total} evidência(s): ${Object.entries(r.by).map(([k, v]) => `${k} ${v}`).join(', ')} ~${creditsSpent().toFixed(2)} créditos`);
      return 0;
    }
    case 'improve': {
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { budget: { type: 'string', default: '90' } } });
      if (!positionals[0]) {
        console.error('uso: improve <slug> [--budget créditos]');
        return 2;
      }
      setRunBudget(Number(values.budget));
      const runId = newRunId(`${positionals[0]}-improve`);
      const r = await improveTopic(positionals[0], runId);
      console.log(`run ${runId}: ${JSON.stringify(r)}`);
      return r.status === 'DONE' && r.page === 'PASS' ? 0 : 1;
    }
    case 'learning': {
      const { computeLearning, plannerHints } = await import('./learning.ts');
      const l = computeLearning();
      for (const d of [...l.domains.values()].sort((a, b) => b.claims - a.claims))
        console.log(`${d.host.padEnd(22)} lidas ${String(d.researched).padStart(2)}  úteis ${String(d.productive).padStart(2)}  evidências ${String(d.claims).padStart(3)}  em aprovadas ${String(d.cited_in_approved).padStart(3)}  rendimento ${Math.round(d.yield * 100)}%`);
      console.log('\n--- dicas para o planejador ---\n' + plannerHints(l));
      return 0;
    }
    case 'plan': {
      const q = rest.join(' ').trim();
      if (!q) {
        console.error('uso: plan "<dúvida principal>"');
        return 2;
      }
      setRunBudget(10);
      const { topic, created } = await planTopic(q);
      console.log(`${created ? 'NOVA' : 'JÁ EXISTE'} pauta ${topic.slug} (${topic.page_type}), produtos: ${topic.product_kinds.join(', ') || '-'}`);
      for (const x of topic.questions) console.log(`  ${x.id}: ${x.text}`);
      console.log(`  termos de foco: ${topic.focus_terms.join(', ')}  ~${creditsSpent().toFixed(1)} créditos`);
      return 0;
    }
    case 'niche-bootstrap': {
      const theme = rest.join(' ').trim();
      if (!theme) {
        console.error('uso: niche-bootstrap "<tema>"');
        return 2;
      }
      setRunBudget(30);
      const { dir, report, profile } = await bootstrapNiche(theme);
      console.log(`proposta em ${dir} (NÃO ativada)`);
      console.log(`marca: ${profile.brand} | escopo: ${profile.scope}`);
      console.log(`segurança: ${profile.safety_rule}`);
      console.log(`reguladores: ${profile.regulator_hints.join(' | ')}`);
      console.log(`tipos: ${profile.product_kinds.map((k) => k.id).join(', ')}`);
      for (const a of report.accepted) console.log(`  ACEITO  ${a.source_class.padEnd(16)} ${a.host}  (${a.reason.slice(0, 80)})`);
      for (const m of report.maker_checks.filter((x) => !x.ok)) console.log(`  fabricante não conferido: ${m.brand} ${m.domain} (${m.why})`);
      console.log(`  ${report.rejected.length} domínios rejeitados; ~${report.llm_credits.toFixed(1)} créditos; Tavily no mês: ${report.tavily_credits_month}`);
      return 0;
    }
    // Fonte indicada pelo editor: o motor dizia "só uma fonte indicada por você resolve" e não havia como
    // indicar (28/10). Lê a URL, liga à pauta e extrai evidência só dela.
    case 'fonte': {
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { budget: { type: 'string', default: '8' } } });
      const [slug, url] = positionals;
      if (!slug || !url) {
        console.error('uso: fonte <slug da pauta> <url>');
        return 2;
      }
      setRunBudget(Number(values.budget));
      const { addIndicatedSource } = await import('./stages/indicated-source.ts');
      const r = await addIndicatedSource(slug, url, newRunId(`${slug}-fonte`));
      console.log(r.message);
      console.log(`~${creditsSpent().toFixed(2)} créditos`);
      return r.ok ? 0 : 1;
    }
    // Antes de gastar: o provedor aceita trabalhar agora? (28/10, ver preflight.ts.) Código 4 = bloqueado, e
    // quem chamou avisa o dono em vez de queimar um ciclo inteiro para descobrir no fim.
    case 'preflight': {
      const { algumProblema, impedeTrabalhar, preflight } = await import('./preflight.ts');
      const r = await preflight();
      for (const c of r.checagens) console.log(`${c.veredito === 'ok' ? '✓' : '✗'} ${c.servico}: ${c.detalhe}`);
      for (const c of algumProblema(r.checagens)) console.log(`  o que fazer: ${c.resolver}`);
      const grave = impedeTrabalhar(r.checagens);
      if (grave) console.log(`BLOQUEADO|${grave.servico}|${grave.veredito}|${grave.detalhe}|${grave.resolver}`);
      return grave ? 4 : 0;
    }
    // Classifica o resultado de um ciclo que não publicou: falta de pauta (normal) ou provedor recusando (aviso).
    case 'preflight-texto': {
      const { provedorNoTexto } = await import('./preflight.ts');
      const c = provedorNoTexto(rest.join(' '));
      if (!c) return 3;
      console.log(`BLOQUEADO|${c.servico}|${c.veredito}|${c.detalhe}|${c.resolver}`);
      return 4;
    }
    case 'autopilot': {
      const { values } = parseArgs({ args: rest, options: { budget: { type: 'string', default: '40' } } });
      // Nunca passa do que resta do teto diário (4 ciclos por dia somados).
      const { creditsToday, dailyCapFor } = await import('./stages/autopilot.ts');
      setRunBudget(Math.max(0, Math.min(Number(values.budget), dailyCapFor() - creditsToday())));
      const runId = newRunId('autopilot');
      const r = await runCycle(runId);
      console.log(JSON.stringify({ status: r.status, slug: r.slug, credits: Number(r.credits.toFixed(1)), steps: r.steps }));
      // 0 = há algo para virar PR; 3 = nada a fazer (o script não abre PR)
      return r.status === 'PAGE_APPROVED' || r.status === 'PAGE_DRAFT' || r.status === 'STOPPED' || r.status === 'MAINTENANCE' ? 0 : 3;
    }
    case 'products': {
      const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: { max: { type: 'string', default: '4' }, budget: { type: 'string', default: '20' }, from: { type: 'string', default: 'amazon' } } });
      if (!positionals[0]) {
        console.error('uso: products <slug> [--max 4]');
        return 2;
      }
      setRunBudget(Number(values.budget));
      const runId = newRunId(`${positionals[0]}-products`);
      const r = values.from === 'sheets' ? await findProducts(positionals[0], runId, { max: Number(values.max) }) : await findProductsFromAmazon(positionals[0], runId);
      for (const a of r.added) console.log(`+ ${a.asin}  ${a.kind.padEnd(16)} ${a.label}`);
      for (const k of r.skipped) console.log(`  pulado: ${k.reason}  (${k.url.slice(0, 90)})`);
      console.log(`run ${runId}: ${r.candidates} fichas candidatas, ${r.added.length} produtos; ~${creditsSpent().toFixed(1)} créditos`);
      return 0;
    }
    case 'refresh-products': {
      // Recaptura os anúncios com prova de disponibilidade mais velha que N dias (só Tavily, sem LLM).
      const { values } = parseArgs({ args: rest, options: { 'max-age-days': { type: 'string', default: '7' } } });
      const { refreshProducts } = await import('./stages/refresh.ts');
      const runId = newRunId('refresh-products');
      const r = await refreshProducts(runId, { maxAgeDays: Number(values['max-age-days']) });
      for (const x of r.refreshed) console.log(`✓ ${x.asin} renovado (${x.claim_id})`);
      for (const x of r.retired) console.log(`✗ ${x.asin} retirado: ${x.reason}`);
      for (const x of r.kept) console.log(`· ${x.asin} mantido: ${x.reason}`);
      console.log(`run ${runId}: ${r.refreshed.length} renovados, ${r.retired.length} retirados, ${r.kept.length} mantidos`);
      return 0;
    }
    case 'hits-server': {
      const { startHitsServer } = await import('./hits.ts');
      startHitsServer();
      return await new Promise<number>(() => {});
    }
    case 'admin': {
      const { startAdmin } = await import('./admin.ts');
      startAdmin();
      return await new Promise<number>(() => {});
    }
    case 'images': {
      // Imagens ilustrativas por IA a partir de data/images/briefs.json (só as que faltam, ou --only).
      const { values } = parseArgs({ args: rest, options: { only: { type: 'string' }, force: { type: 'boolean', default: false }, quality: { type: 'string', default: 'medium' }, max: { type: 'string', default: '10' } } });
      const { generateMissing } = await import('./images.ts');
      const { ROOT } = await import('./store.ts');
      const done = await generateMissing(ROOT, { only: values.only?.split(','), force: values.force, quality: values.quality as 'medium', maxImages: Number(values.max) });
      for (const r of done) console.log(`+ ${r.id} ${r.width}x${r.height} ~${r.credits.toFixed(1)} créditos`);
      console.log(`${done.length} imagem(ns), ~${done.reduce((t, r) => t + r.credits, 0).toFixed(1)} créditos`);
      return 0;
    }
    case 'admin-senha': {
      // Define a senha do painel lendo uma linha da entrada padrão (nunca por argumento: ficaria no histórico).
      const { setPassword } = await import('./admin.ts');
      const line = (await new Promise<string>((r) => { let s = ''; process.stdin.on('data', (c) => (s += c)).on('end', () => r(s)); })).replace(/\r?\n$/, '');
      setPassword(line);
      console.log('senha do painel definida');
      return 0;
    }
    case 'status': {
      const { values } = parseArgs({ args: rest, options: { out: { type: 'string' } } });
      const html = renderStatus();
      if (values.out) {
        const { writeFileSync, renameSync } = await import('node:fs');
        // Grava em arquivo temporário e renomeia: o Caddy nunca serve um HTML pela metade.
        writeFileSync(`${values.out}.tmp`, html);
        renameSync(`${values.out}.tmp`, values.out);
      } else {
        process.stdout.write(html);
      }
      return 0;
    }
    case 'ping': {
      // Uma chamada mínima por papel: confirma credencial, id do modelo e suporte a saída estruturada.
      const Pong = z.object({ ok: z.boolean(), modelo: z.string() });
      let failures = 0;
      for (const role of Object.keys(MODELS) as Role[]) {
        try {
          const r = await callJson({
            role,
            system: 'Responda só com JSON.',
            user: 'Devolva {"ok": true, "modelo": "<seu nome de modelo>"}.',
            schema: Pong,
            schemaName: 'pong',
            maxTokens: 200,
          });
          console.log(`✓ ${role} ${r.modelName} → ${JSON.stringify(r.data)} tokens=${r.usage.input_tokens}/${r.usage.output_tokens}`);
        } catch (e) {
          failures++;
          console.error(`✗ ${role} ${MODELS[role].name}: ${(e as Error).message}`);
        }
      }
      return failures === 0 ? 0 : 1;
    }
    default:
      console.error('comandos: snapshot | reextract | validate | ping');
      return 2;
  }
}

process.exitCode = await main();
