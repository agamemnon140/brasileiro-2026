// fetch_tables.mjs — baixa as Tabelas Detalhadas OFICIAIS da CBF (PDF), extrai os
// jogos da fase de liga já disputados via API do Claude (PDF como document block)
// e mescla em ../results.json (lido pelo app no load). Rodado semanalmente pela
// GitHub Action update-tables.yml. Node 20+ (fetch global).
//
// Cache: scripts/pdf-cache.json guarda a URL do PDF de cada serie/competicao na
// ultima extracao COMPLETA. URL igual = PDF igual, entao as chamadas a API (o que
// custa dinheiro) sao puladas. FORCE_REFRESH=1 ignora o cache.
//
// Descoberta do PDF: o link muda toda semana (data + hash no fim, ex.:
// .../cdn/Tabela_Detalhada_Brasileiro_Serie_B_2026_09_07_0bfcf98409.pdf), então o
// script raspa as páginas de competição da CBF atrás do link atual.
//
// Travas (mesma filosofia do fetch_results.mjs):
//  1. allowlist de nomes canônicos por série — descarta o resto
//  2. faixa de placar 0..14 inteiros + rodada inteira
//  3. jogo que JÁ está embutido no app (SX_RES do index.html) não entra no results.json
//  4. NUNCA sobrescreve placar já gravado — registra conflito e mantém o original
//  5. teto de jogos novos por execução
//  6. fase de liga em A/B/C; mata-mata da D → ko_d; oitavas→final da Copa BR → cb; 2ª fase da C
//     (quadrangulares + final) → quad_c (fixture inteira, placar null no jogo não disputado);
//     playoff de acesso da B → po_b (idem: as 4 pernas, placar null na não disputada)
//
// Mantenha TEAMS/NORM_NAME em sincronia com o app e com scripts/fetch_results.mjs.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_PATH = join(__dirname, '..', 'results.json');
const APP_HTML_PATH = join(__dirname, '..', 'index.html');
const PDF_CACHE_PATH = join(__dirname, 'pdf-cache.json');

const API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = 'claude-sonnet-4-6';
const MAX_NEW_PER_RUN = 80;
const PDF_HOST = 'stcbfsiteprdimgbrs.blob.core.windows.net';
// FORCE_REFRESH=1 ignora o cache de URL e reextrai tudo (util depois de mexer nos
// prompts ou na sanitizacao, quando o PDF e o mesmo mas o parsing mudou).
const FORCE_REFRESH = /^(1|true|yes)$/i.test(process.env.FORCE_REFRESH || '');

const TEAMS = {
  A: ["Flamengo","Palmeiras","Cruzeiro","Mirassol","Fluminense","Botafogo","Bahia","São Paulo","Internacional","Grêmio","Atlético-MG","Santos","Corinthians","Vasco","Red Bull Bragantino","Vitória","Coritiba","Athletico-PR","Chapecoense","Remo"],
  B: ["Fortaleza","Ceará","Sport","Juventude","Criciúma","Goiás","Novorizontino","CRB","Avaí","Cuiabá","Atlético-GO","Operário-PR","Vila Nova","América-MG","Athletic","Botafogo-SP","Ponte Preta","Londrina","Náutico","São Bernardo"],
  C: ["Ferroviária","Amazonas","Volta Redonda","Paysandu","Caxias","Brusque","Guarani","Floresta","Confiança","Ypiranga","Maringá","Ituano","Botafogo-PB","Figueirense","Anápolis","Itabaiana","Inter de Limeira","Barra","Maranhão","Santa Cruz"],
};

const NORM_NAME = {
  "Atletico-MG":"Atlético-MG","Atletico Mineiro":"Atlético-MG","Atlético GO":"Atlético-GO","Atletico-GO":"Atlético-GO","Atlético":"Atlético-GO","Athletico Paranaense":"Athletico-PR","RB Bragantino":"Red Bull Bragantino","Bragantino":"Red Bull Bragantino","Sao Paulo":"São Paulo","São Bernardo FC":"São Bernardo","Sao Bernardo":"São Bernardo","Gremio":"Grêmio","Avai":"Avaí","Cuiaba":"Cuiabá","Goias":"Goiás","América MG":"América-MG","America-MG":"América-MG","America Mineiro":"América-MG","Nautico":"Náutico","Criciuma":"Criciúma","Operário PR":"Operário-PR","Operario-PR":"Operário-PR","Operário":"Operário-PR","Athletic MG":"Athletic","Botafogo SP":"Botafogo-SP","Botafogo PB":"Botafogo-PB","Grêmio Novorizontino":"Novorizontino","Barra SC":"Barra","Ypiranga RS":"Ypiranga","Maringá PR":"Maringá","Ferroviária SP":"Ferroviária","Inter de Limeira SP":"Inter de Limeira","Santa Cruz PE":"Santa Cruz","Floresta CE":"Floresta","Brusque SC":"Brusque","Paysandu PA":"Paysandu","Guarani SP":"Guarani","Caxias RS":"Caxias","Ituano SP":"Ituano","Amazonas AM":"Amazonas","Anápolis GO":"Anápolis","Confiança SE":"Confiança","Figueirense SC":"Figueirense","Itabaiana SE":"Itabaiana","Maranhão MA":"Maranhão","Volta Redonda RJ":"Volta Redonda",
};

const SETS = Object.fromEntries(Object.entries(TEAMS).map(([k, v]) => [k, new Set(v)]));
const norm = (n) => NORM_NAME[(n || '').trim()] || (n || '').trim();
const dedupKey = (r) => `${r.serie}|${norm(r.casa).toLowerCase()}|${norm(r.fora).toLowerCase()}`;

// Descoberta via CMS público da CBF (Strapi): o documento "Complemento de Tabela"
// da competição aponta para o arquivo no Azure Blob (file.data.attributes.url).
// Confirmado em 11/07/2026: GET /api/championship-documents?filters[slug][$eq]=
// campeonato-brasileiro/serie-b/2026&filters[type][$eq]=Complemento de Tabela&populate=*
// O WAF da CBF pode recusar IPs de datacenter (ex.: runners do GitHub) — por isso
// todo fetch tem fallback via proxy allorigins.win (o mesmo que o app usa no browser).
const CMS_API = 'https://cms.cbf.com.br/api/championship-documents';
const FETCH_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'accept': 'application/json, application/pdf, text/plain, */*',
  'accept-language': 'pt-BR,pt;q=0.9',
};

async function fetchWithFallback(url, kind) {
  const grab = async (target) => {
    const resp = await fetch(target, { headers: FETCH_HEADERS });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return kind === 'json' ? resp.json() : Buffer.from(await resp.arrayBuffer());
  };
  try {
    return await grab(url);
  } catch (e) {
    const detail = e.cause ? ` (${e.cause.code || e.cause.message})` : '';
    console.error(`::warning::fetch direto falhou: ${e.message}${detail} — tentando via proxy allorigins`);
    return await grab('https://api.allorigins.win/raw?url=' + encodeURIComponent(url));
  }
}

// GWEB (27/09/2026): a API do próprio site da CBF, que a página "Tabelas" consome via proxy
// interno — GET https://www.cbf.com.br/api/cbf/jogos/campeonato/<edição>/rodada/<n>/fase devolve
// os jogos de TODAS as fases da rodada n ({grupos, jogos:[{grupo:"GRUPO B", jogo:[...]}]}), com
// placar (gols null = ainda não disputado), data dd/mm/aaaa, hora e pênaltis (panaltis, sic, por
// lado). Não depende do PDF nem da Anthropic. Descoberta quando a CBF tirou a Tabela Detalhada da
// C e da D do CMS (09/2026) e a 2ª fase da C ficou sem fonte. Ids das edições 2026, lidos de
// /api/cbf/campeonatos/anos (categorias[].id_campeonato, último = 2026):
const GWEB_EDITION = { A: '1260611', B: '1260612', C: '1260613', D: '1260635', CB: '1260615' };
// Grafias do GWEB que diferem da lista do app (o resto o NORM_NAME já cobre).
const GWEB_NORM = { 'Amazonas SAF': 'Amazonas', 'Barra Futebol Clube': 'Barra', 'Botafogo Pb Saf': 'Botafogo-PB', 'ITUANO FC': 'Ituano', 'Maringá FC SAF': 'Maringá' };
const gwebNorm = (n) => norm(GWEB_NORM[(n || '').trim()] || n);
const gwebUrl = (edition, rodada) => `https://www.cbf.com.br/api/cbf/jogos/campeonato/${edition}/rodada/${rodada}/fase`;
async function fetchGwebRound(edition, rodada) {
  const j = await fetchWithFallback(gwebUrl(edition, rodada), 'json');
  return j && Array.isArray(j.jogos) ? j.jogos : [];
}
// Fase de liga de A/B/C no GWEB (27/09/2026). Fonte AUTORITATIVA para placar: é o dado
// estruturado da própria CBF, enquanto o placar do PDF passa por extração via modelo — que já
// errou (Fortaleza 1×0 Operário-PR na R25 da B; o oficial é 1×1) e, como o writer nunca
// sobrescreve placar gravado, o erro ficaria para sempre. Por isso este passe roda ANTES dos PDFs
// e, ao contrário deles, CORRIGE placar divergente (com aviso no log). Na C só entra o "GRUPO A"
// (1ª fase); os quadrangulares vão pelo fetchQuadCGweb.
// Nomes por série: "Botafogo" é o do Rio na A e o Botafogo-SP na B.
const GWEB_NORM_S = {
  A: { 'Athletico Paranaense': 'Athletico-PR', 'Atlético Mineiro': 'Atlético-MG', 'Coritiba SAF': 'Coritiba', 'Santos FC': 'Santos', 'Vasco da Gama Saf': 'Vasco' },
  B: { 'América': 'América-MG', 'Athletic SAF': 'Athletic', 'Atlético Goianiense Saf': 'Atlético-GO', 'Botafogo': 'Botafogo-SP', 'Fortaleza SAF': 'Fortaleza', 'Gremio Novorizontino - Saf': 'Novorizontino', 'Londrina SAF': 'Londrina', 'Operário': 'Operário-PR', 'Sport Recife': 'Sport', 'São Bernardo SAF': 'São Bernardo' },
  C: {},
};
const gwebNormS = (serie, n) => norm(GWEB_NORM_S[serie][(n || '').trim()] || GWEB_NORM[(n || '').trim()] || n);
// Jogo em andamento pode aparecer com placar parcial: só aceita placar de jogo que começou há
// mais de 3 h (data dd/mm/aaaa + hora HH:MM, horário de Brasília).
const gwebEncerrado = (x) => {
  const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(x.data || '').trim());
  if (!d) return false;
  const h = /^(\d{1,2}):(\d{2})/.exec(String(x.hora || '').trim()) || [null, '23', '59'];
  const inicioUtc = Date.UTC(+d[3], +d[2] - 1, +d[1], +h[1] + 3, +h[2]);
  return Date.now() > inicioUtc + 3 * 3600 * 1000;
};
async function fetchLigaGweb(serie) {
  const nR = serie === 'C' ? 19 : 38;
  const out = [], fora = new Set();
  let emAndamento = 0;
  for (let r = 1; r <= nR; r++) {
    const grupos = await fetchGwebRound(GWEB_EDITION[serie], r);
    for (const g of grupos) {
      if (serie === 'C' && !/^GRUPO\s+A$/i.test(String(g.grupo || '').trim())) continue;
      // v4.95: na B a API lista o "PLAYOFF DE ACESSO" como mais um grupo, nas rodadas 1 e 2.
      // As idas têm o mesmo par casa|fora de dois jogos da liga (R22 e R24): sem este filtro
      // toda execução "corrigia" esses placares para os do playoff e de volta. Vão para po_b.
      if (serie === 'B' && PO_B_GRUPO.test(String(g.grupo || ''))) continue;
      for (const x of g.jogo || []) {
        const md = x.mandante || {}, vs = x.visitante || {};
        if (md.gols == null || md.gols === '' || vs.gols == null || vs.gols === '') continue;
        if (!gwebEncerrado(x)) { emAndamento++; continue; }
        const casa = gwebNormS(serie, md.nome), fora_ = gwebNormS(serie, vs.nome);
        const gc = Number(md.gols), gf = Number(vs.gols), rodada = Number(x.rodada) || r;
        if (!SETS[serie].has(casa)) { fora.add(md.nome); continue; }
        if (!SETS[serie].has(fora_)) { fora.add(vs.nome); continue; }
        if (casa === fora_ || !Number.isInteger(gc) || !Number.isInteger(gf) || gc < 0 || gc > 14 || gf < 0 || gf > 14) continue;
        if (!Number.isInteger(rodada) || rodada < 1 || rodada > 38) continue;
        out.push({ serie, rodada, casa, gc, gf, fora: fora_, source: gwebUrl(GWEB_EDITION[serie], rodada) });
      }
    }
  }
  if (fora.size) console.error(`::warning::Série ${serie} (GWEB): nome(s) fora da lista do app, jogo ignorado: ${[...fora].join(', ')}`);
  if (emAndamento) console.log(`Série ${serie} (GWEB): ${emAndamento} jogo(s) ainda em andamento ignorado(s).`);
  return out;
}

// PLAYOFF DE ACESSO da Série B no GWEB (26/11/2026): a API o lista como mais um "grupo" da
// edição da B — "PLAYOFF DE ACESSO" —, com a ida na rodada 1 e a volta na rodada 2 (os mesmos
// números das rodadas da liga; jogos 381–384 em 2026). Devolve a fixture INTEIRA, como o
// quad_c: gc/gf null na perna ainda não disputada (ou em andamento — mesma trava das 3 h), para
// o app conhecer os confrontos e o mando antes de a bola rolar. Pênaltis em "panaltis" (sic).
const PO_B_GRUPO = /PLAYOFF/i;
async function fetchPoBGweb() {
  const rows = [], fora = new Set();
  for (let r = 1; r <= 2; r++) {
    const grupos = await fetchGwebRound(GWEB_EDITION.B, r);
    for (const g of grupos) {
      if (!PO_B_GRUPO.test(String(g.grupo || ''))) continue;
      for (const x of g.jogo || []) {
        const md = x.mandante || {}, vs = x.visitante || {};
        const casa = gwebNormS('B', md.nome), fora_ = gwebNormS('B', vs.nome);
        if (!SETS.B.has(casa)) { fora.add(md.nome); continue; }
        if (!SETS.B.has(fora_)) { fora.add(vs.nome); continue; }
        if (casa === fora_) continue;
        let gc = md.gols == null || md.gols === '' ? null : Number(md.gols);
        let gf = vs.gols == null || vs.gols === '' ? null : Number(vs.gols);
        const valido = Number.isInteger(gc) && Number.isInteger(gf) && gc >= 0 && gc <= 14 && gf >= 0 && gf <= 14;
        if (!valido || !gwebEncerrado(x)) { gc = null; gf = null; }
        const dm = /^(\d{2})\/(\d{2})\/\d{4}$/.exec(String(x.data || '').trim());
        const pm = Number(md.panaltis) || 0, pv = Number(vs.panaltis) || 0;
        const comPen = gc != null && (pm > 0 || pv > 0);
        rows.push({ leg: (Number(x.rodada) || r) === 2 ? 'volta' : 'ida', data: dm ? `${dm[1]}/${dm[2]}` : null, casa, fora: fora_, gc, gf, pen_c: comPen ? pm : null, pen_f: comPen ? pv : null, source: gwebUrl(GWEB_EDITION.B, r) });
      }
    }
  }
  if (fora.size) console.error(`::warning::Série B (GWEB): playoff com nome(s) fora da lista do app, jogo ignorado: ${[...fora].join(', ')}`);
  return rows;
}
// 2ª fase da C no GWEB: nas rodadas 1-6, "GRUPO A" é a 1ª fase (10 jogos/rodada) e "GRUPO B"/
// "GRUPO C" são os quadrangulares (2 jogos/rodada cada). A FINAL NÃO vem como "FINAL": visto em
// 10/2026, a API a lista como "GRUPO D", rodadas 1 (ida) e 2 (volta) — e é assim que ela está
// gravada no results.json (fase 'Q', grupo 'D'). Quem a reconhece é o app (applyQuadCAuto,
// v4.92: "grupo" de 2 clubes, um de cada quadrangular). Este passe NÃO converte para fase
// 'FINAL' de propósito: a chave de mescla é fase|casa|fora, então converter duplicaria as duas
// linhas já gravadas. Limite conhecido: sanitizeQuadC só guarda pênaltis em linha de fase
// 'FINAL' — uma final decidida nos pênaltis que venha por aqui chega sem eles (em 2026 foi
// 3x2 no agregado). O ramo /FINAL/ fica para o caso de a API um dia nomear a fase.
// Devolve as mesmas linhas que sanitizeQuadC produz do PDF, então a mesclagem é a mesma.
async function fetchQuadCGweb() {
  const rows = [];
  let ignorados = new Set();
  for (let r = 1; r <= 6; r++) {
    const grupos = await fetchGwebRound(GWEB_EDITION.C, r);
    for (const g of grupos) {
      const nome = String(g.grupo || '').toUpperCase().trim();
      const isFinal = /FINAL/.test(nome);
      const m = /^GRUPO\s+([B-D])$/.exec(nome);
      if (!isFinal && !m) { if (!/^GRUPO\s+A$/.test(nome)) ignorados.add(nome); continue; }
      for (const x of g.jogo || []) {
        const md = x.mandante || {}, vs = x.visitante || {};
        const gc = md.gols == null || md.gols === '' ? null : Number(md.gols);
        const gf = vs.gols == null || vs.gols === '' ? null : Number(vs.gols);
        const dm = /^(\d{2})\/(\d{2})\/\d{4}$/.exec(String(x.data || '').trim());
        const pm = Number(md.panaltis) || 0, pv = Number(vs.panaltis) || 0;
        const comPen = gc != null && (pm > 0 || pv > 0);
        rows.push({ fase: isFinal ? 'FINAL' : 'Q', grupo: isFinal ? null : m[1], rodada: isFinal ? (Number(x.rodada) || r) : r, data: dm ? `${dm[1]}/${dm[2]}` : null, casa: gwebNorm(md.nome), fora: gwebNorm(vs.nome), gc, gf, pen_c: comPen ? pm : null, pen_f: comPen ? pv : null });
      }
    }
  }
  if (ignorados.size) console.error(`::warning::Série C (GWEB): grupo(s) desconhecido(s) ignorado(s): ${[...ignorados].join(', ')}`);
  return sanitizeQuadC(rows, gwebUrl(GWEB_EDITION.C, 'N'));
}

// Copa do Brasil: slug próprio no CMS. Tem vizinhos-armadilha com o mesmo prefixo
// (copa-do-brasil/sub-15/2026, .../feminino/2026), então o filtro é por slug EXATO.
const CB_SLUG = 'copa-do-brasil/masculino/2026';

async function findPdfUrl(serie) {
  const slug = serie === 'CB' ? CB_SLUG : `campeonato-brasileiro/serie-${serie.toLowerCase()}/2026`;
  const qs = new URLSearchParams({
    'filters[slug][$eq]': slug,
    'filters[type][$eq]': 'Complemento de Tabela',
    'populate': '*',
    'sort[0]': 'createdAt:desc',
    'pagination[pageSize]': '5',
  });
  try {
    const data = await fetchWithFallback(`${CMS_API}?${qs}`, 'json');
    let basica = null;
    for (const doc of data.data || []) {
      const at = doc.attributes || {};
      const url = at.url || (at.file && at.file.data && at.file.data.attributes && at.file.data.attributes.url);
      if (!url || new URL(url).hostname !== PDF_HOST || !url.toLowerCase().endsWith('.pdf')) continue;
      // v4.84: só a Tabela DETALHADA tem placar. Em 09/2026 a CBF tirou a Detalhada da C e da D do
      // CMS e deixou só a "Tabela Básica"; o filtro /tabela/i pegava a Básica, a extração devolvia
      // 0 jogos e a cache passava a apontar para um PDF sem resultado (e a 2ª fase da C congelou).
      if (/detalhada/i.test(at.title || '')) return url;
      if (/b[aá]sica/i.test(at.title || '')) basica = basica || url;
    }
    if (basica) console.error(`::warning::Série ${serie}: o CMS só lista a Tabela Básica (sem placar) — sem Tabela Detalhada publicada, pulando a série (cache intacta).`);
  } catch (e) {
    console.error(`::warning::Série ${serie}: CMS falhou: ${e.message}`);
  }
  return null;
}

async function downloadPdfB64(url) {
  const buf = await fetchWithFallback(url, 'buffer');
  if (buf.length > 15 * 1024 * 1024) throw new Error('PDF grande demais');
  if (buf.slice(0, 5).toString('latin1') !== '%PDF-') throw new Error('resposta não é um PDF');
  return buf.toString('base64');
}

function buildPrompt(serie) {
  return [
    `Este PDF é a Tabela Detalhada oficial da CBF do Campeonato Brasileiro Série ${serie} 2026.`,
    `Extraia TODOS os jogos da FASE DE PONTOS CORRIDOS (rodadas numeradas) que JÁ TÊM PLACAR preenchido.`,
    `IGNORE completamente fases de mata-mata/playoff/quadrangular/segunda fase.`,
    `Use EXATAMENTE estes nomes de times: ${TEAMS[serie].join(', ')}.`,
    `(No PDF os nomes podem vir com sufixo de UF, ex. "Operário PR" = "Operário-PR", "São Bernardo FC" = "São Bernardo", "Athletic MG" = "Athletic", "América MG" = "América-MG", "Barra SC" = "Barra".)`,
    `Responda APENAS com um array JSON no formato:`,
    `[{"rodada":12,"casa":"...","gc":0,"gf":0,"fora":"..."}]`,
    `gc = gols do mandante, gf = gols do visitante. Jogos SEM placar (só "x") ficam de fora.`,
  ].join(' ');
}

// Datas: extração SEPARADA da de placares. O prompt de placar exige jogo já
// disputado (guarda contra placar alucinado); data interessa justamente para jogo
// FUTURO, que aquele prompt exclui de propósito. Mantendo os dois apartados, mexer
// em data nunca pode degradar a extração de placar.
function buildDatesPrompt(serie) {
  return [
    `Este PDF é a Tabela Detalhada oficial da CBF do Campeonato Brasileiro Série ${serie} 2026.`,
    `Liste TODOS os jogos da FASE DE PONTOS CORRIDOS (rodadas numeradas), tendo placar ou não, com a DATA de cada um.`,
    `IGNORE completamente fases de mata-mata/playoff/quadrangular/segunda fase.`,
    `Use EXATAMENTE estes nomes de times: ${TEAMS[serie].join(', ')}.`,
    `(No PDF os nomes podem vir com sufixo de UF, ex. "Operário PR" = "Operário-PR", "São Bernardo FC" = "São Bernardo", "Athletic MG" = "Athletic", "América MG" = "América-MG", "Barra SC" = "Barra".)`,
    `NÃO inclua placares. Responda APENAS com um array JSON no formato:`,
    `[{"rodada":12,"casa":"...","fora":"...","data":"09/08"}]`,
    `data = dia/mês com 2 dígitos cada (dd/mm), exatamente como no PDF. Jogo sem data definida no PDF fica de fora.`,
  ].join(' ');
}

function sanitizeDates(serie, rows) {
  const out = [];
  for (const r of rows || []) {
    const casa = norm(r.casa), fora = norm(r.fora);
    const rodada = Number(r.rodada);
    const data = typeof r.data === 'string' ? r.data.trim() : '';
    if (!SETS[serie].has(casa) || !SETS[serie].has(fora) || casa === fora) continue;
    if (!Number.isInteger(rodada) || rodada < 1 || rodada > 38) continue;
    // dd/mm estrito; recusa 32/13 e afins para não escrever lixo na fixture
    const m = /^(\d{2})\/(\d{2})$/.exec(data);
    if (!m) continue;
    const dd = Number(m[1]), mm = Number(m[2]);
    if (dd < 1 || dd > 31 || mm < 1 || mm > 12) continue;
    out.push({ serie, rodada, casa, fora, data });
  }
  return out;
}

// Sinaliza que a ultima extracao bateu no teto de max_tokens (logo pode estar
// incompleta). Lido em main() para NAO gravar a URL no cache -- assim a serie e
// reextraida na proxima execucao em vez de ficar congelada pela metade.
let lastExtractTruncated = false;

async function extractFromPdf(serie, pdfB64, customPrompt) {
  lastExtractTruncated = false;
  const body = {
    model: MODEL,
    max_tokens: 30000,
    system: 'Você extrai dados tabulares de PDFs oficiais com precisão absoluta. Nunca invente placares; transcreva apenas o que está no documento.',
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 } },
        { type: 'text', text: customPrompt || buildPrompt(serie) },
      ],
    }],
  };
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`API ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  const data = await resp.json();
  if (data.stop_reason === 'max_tokens') {
    lastExtractTruncated = true;
    console.error(`::warning::Série ${serie}: resposta truncada em max_tokens — extração possivelmente incompleta.`);
  }
  let txt = '';
  for (const b of data.content || []) if (b.type === 'text') txt += b.text;
  let t = txt.replace(/```json\s*/g, '').replace(/```/g, '').trim();
  try { const a = JSON.parse(t); if (Array.isArray(a)) return a; } catch {}
  const m = t.match(/\[[\s\S]*\]/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  // O modelo às vezes divide a resposta em VÁRIOS arrays (um por fase/bloco ```json).
  // Como as linhas são objetos planos (sem colchetes internos), dá para capturar cada
  // array de nível único e concatenar.
  const parts = [...t.matchAll(/\[[^\[\]]*\]/g)]
    .map((mm) => { try { return JSON.parse(mm[0]); } catch { return null; } })
    .filter(Array.isArray);
  if (parts.length) return parts.flat();
  console.error(`::warning::Série ${serie}: resposta não parseou como array (${txt.length} chars): ${txt.slice(0, 300).replace(/\n/g, ' ')}`);
  return [];
}

function sanitize(serie, rows, source) {
  const out = [];
  for (const r of rows || []) {
    const casa = norm(r.casa), fora = norm(r.fora);
    const gc = Number(r.gc), gf = Number(r.gf), rodada = Number(r.rodada);
    if (!SETS[serie].has(casa) || !SETS[serie].has(fora) || casa === fora) continue;
    if (!Number.isInteger(gc) || !Number.isInteger(gf) || gc < 0 || gc > 14 || gf < 0 || gf > 14) continue;
    if (!Number.isInteger(rodada) || rodada < 1 || rodada > 38) continue;
    out.push({ serie, rodada, casa, gc, gf, fora, source });
  }
  return out;
}

// Jogos já embutidos no app (SX_RES do index.html) não precisam ir ao results.json.
async function loadBuiltIn() {
  const built = { A: new Set(), B: new Set(), C: new Set() };
  try {
    const src = await readFile(APP_HTML_PATH, 'utf8');
    for (const [serie, cname] of [['A', 'SA_RES'], ['B', 'SB_RES'], ['C', 'SC_RES']]) {
      const m = src.match(new RegExp(`const ${cname} = (\\[[\\s\\S]*?\\]);`));
      if (!m) continue;
      const arr = new Function('return ' + m[1])();
      for (const r of arr) built[serie].add(`${serie}|${r.c.toLowerCase()}|${r.f.toLowerCase()}`);
    }
  } catch (e) {
    console.error(`::warning::não consegui ler os embutidos do app: ${e.message}`);
  }
  return built;
}

// Datas embutidas no app: S{A,B,C}_DATES é UMA data por RODADA (parseTab faz
// data: dates[ri]). Só vai para o results.json a data que DIVERGE da rodada — jogo
// remarcado — senão o envelope carregaria ~1100 datas iguais às que o app já tem.
async function loadBuiltInDates() {
  const built = { A: [], B: [], C: [] };
  try {
    const src = await readFile(APP_HTML_PATH, 'utf8');
    for (const [serie, cname] of [['A', 'SA_DATES'], ['B', 'SB_DATES'], ['C', 'SC_DATES']]) {
      const m = src.match(new RegExp(`const ${cname} = (\\[[\\s\\S]*?\\]);`));
      if (!m) continue;
      built[serie] = new Function('return ' + m[1])();
    }
  } catch (e) {
    console.error(`::warning::não consegui ler as datas embutidas do app: ${e.message}`);
  }
  return built;
}

// ---------------------------------------------------------------------------
// Série C — SEGUNDA FASE (dois quadrangulares, que a CBF chama de "Grupo B" e "Grupo C",
// rodadas 1ª..6ª) e TERCEIRA FASE (final, ida e volta). Sai do MESMO PDF da Série C, em
// um passe próprio, e vai para o campo quad_c do results.json como a fixture INTEIRA:
// jogo ainda não disputado tem gc/gf null. Assim o app conhece a composição REAL dos
// grupos antes da 1ª rodada (em vez de presumir 1º,4º,5º,8º / 2º,3º,6º,7º) e os placares
// entram conforme saem. No app: placar real > edição do usuário (jogo disputado trava).
// A final só entra quando os dois times estão definidos ("Venc. Gr. B ou C" cai na allowlist).
// ---------------------------------------------------------------------------
function buildPromptQuadC(names) {
  return [
    `Este PDF é a Tabela Detalhada oficial da CBF do Campeonato Brasileiro Série C 2026.`,
    `Extraia APENAS os jogos da SEGUNDA FASE (os dois quadrangulares — a coluna GR traz a letra do grupo, B ou C — rodadas 1ª a 6ª) e da TERCEIRA FASE (FINAL, ida e volta), TENHAM PLACAR OU NÃO.`,
    `IGNORE completamente a PRIMEIRA FASE (pontos corridos, rodadas 1 a 19).`,
    `Use EXATAMENTE estes nomes de times: ${names.join(', ')}. Jogo cuja equipe ainda não está definida (ex.: "Venc. Gr. B ou C") fica de fora.`,
    `Responda APENAS com UM ÚNICO array JSON (grupos e final juntos, sem dividir em blocos) no formato:`,
    `[{"fase":"Q","grupo":"B","rodada":1,"data":"05/09","casa":"Inter de Limeira","gc":null,"gf":null,"fora":"Ferroviária","pen_c":null,"pen_f":null}]`,
    `fase = "Q" nos jogos dos grupos e "FINAL" na final (aí grupo = null e rodada = 1 na ida, 2 na volta).`,
    `gc/gf = gols de mandante/visitante quando o placar está preenchido; null quando o jogo ainda não tem placar (apenas "x" entre os times). pen_c/pen_f = pênaltis entre parênteses, quando houver.`,
    `data = dia/mês da linha (dd/mm). ATENÇÃO: NUNCA invente 0x0 para jogo futuro — jogo sem placar tem gc e gf null.`,
  ].join(' ');
}

function sanitizeQuadC(rows, source) {
  const out = [];
  let futureNulled = 0;
  const nowBrt = new Date(Date.now() - 3 * 3600 * 1000);
  for (const r of rows || []) {
    const fase = String(r.fase || 'Q').toUpperCase().trim();
    if (fase !== 'Q' && fase !== 'FINAL') continue;
    const casa = norm(r.casa), fora = norm(r.fora);
    if (!SETS.C.has(casa) || !SETS.C.has(fora) || casa === fora) continue;
    const grupo = fase === 'Q' ? String(r.grupo || '').toUpperCase().trim() : null;
    if (fase === 'Q' && !/^[A-D]$/.test(grupo)) continue;
    const rodada = Number(r.rodada);
    if (!Number.isInteger(rodada) || rodada < 1 || rodada > (fase === 'Q' ? 6 : 2)) continue;
    const dm = /^(\d{1,2})\/(\d{1,2})$/.exec(String(r.data || '').trim());
    const data = dm && Number(dm[1]) >= 1 && Number(dm[1]) <= 31 && Number(dm[2]) >= 1 && Number(dm[2]) <= 12
      ? `${dm[1].padStart(2, '0')}/${dm[2].padStart(2, '0')}` : null;
    let gc = r.gc == null ? null : Number(r.gc), gf = r.gf == null ? null : Number(r.gf);
    if ((gc == null) !== (gf == null)) continue; // meio placar não existe
    if (gc != null && (!Number.isInteger(gc) || !Number.isInteger(gf) || gc < 0 || gc > 14 || gf < 0 || gf > 14)) continue;
    let pen_c = null, pen_f = null;
    if (gc != null && fase === 'FINAL' && r.pen_c != null && r.pen_f != null) {
      const pc = Number(r.pen_c), pf = Number(r.pen_f);
      if (Number.isInteger(pc) && Number.isInteger(pf) && pc >= 0 && pc <= 30 && pf >= 0 && pf <= 30) { pen_c = pc; pen_f = pf; }
    }
    // Placar em jogo com DATA FUTURA (horário de Brasília) é alucinação: a fixture fica, o placar cai.
    if (gc != null && data) {
      const gameDate = new Date(Date.UTC(2026, Number(data.slice(3, 5)) - 1, Number(data.slice(0, 2))));
      if (gameDate.getTime() > nowBrt.getTime()) { gc = null; gf = null; pen_c = null; pen_f = null; futureNulled++; }
    }
    out.push({ fase, grupo, rodada, data, casa, fora, gc, gf, pen_c, pen_f, source });
  }
  if (futureNulled) console.error(`::warning::Série C 2ª fase: ${futureNulled} placar(es) em jogo com DATA FUTURA descartado(s) (fixture mantida).`);
  return out;
}

// ---------------------------------------------------------------------------
// Copa do Brasil — OITAVAS em diante (v4.84). A R32 já está 100% oficial e embutida
// (CB_RES_IDA/VOLTA). O app indexa as oitavas por POSIÇÃO em CB_R16_PAIRS, com
// {g1a,g1b} = ida (a manda) e {g2a,g2b} = volta (b manda; g2a são os gols de a); quartas,
// semifinal e final (fase QF/SF/F) vão por NOME + GR + ida/volta, jogo futuro com placar null —
// é assim que o app aprende o CHAVEAMENTO (as quartas de 2026 têm chave fixa até a final) antes
// de a fase ser jogada. Quem resolve posição e orientação é o app, dono de CB_R16_PAIRS.
// ---------------------------------------------------------------------------
async function loadCbPairs() {
  try {
    const src = await readFile(APP_HTML_PATH, 'utf8');
    const m = src.match(/const CB_R16_PAIRS = (\[[\s\S]*?\]);/);
    if (!m) return [];
    return new Function('return ' + m[1])();
  } catch (e) {
    console.error(`::warning::não consegui ler CB_R16_PAIRS do app: ${e.message}`);
    return [];
  }
}

function buildCbPrompt(names) {
  return [
    `Este PDF é a Tabela Detalhada oficial da CBF da Copa do Brasil 2026.`,
    `Extraia APENAS os jogos da SEXTA FASE (OITAVAS-DE-FINAL) em diante: sexta fase (oitavas), sétima fase (quartas-de-final), oitava fase (semifinal) e nona fase (final), TENHAM PLACAR OU NÃO. IGNORE completamente da primeira à quinta fase.`,
    `Cada linha tem a coluna I/V (I = jogo de ida, V = volta), o número GR do confronto (ex.: 119), mandante, placar e visitante. Pênaltis aparecem entre parênteses ao redor do placar: "(5) 1 x 1 (4)" = 5 cobranças convertidas pelo mandante e 4 pelo visitante.`,
    `Use EXATAMENTE estes nomes de times: ${names.join(', ')}. Jogo cuja equipe ainda não está definida (ex.: "Venc. Gr. 123 ou 124") fica de fora.`,
    `Responda APENAS com UM ÚNICO array JSON (todas as fases juntas, sem dividir em blocos) no formato:`,
    `[{"fase":"QF","gr":119,"leg":"ida","data":"27/08","casa":"Internacional","gc":0,"gf":0,"fora":"Grêmio","pen_c":null,"pen_f":null}]`,
    `fase = "R16" nas oitavas, "QF" nas quartas, "SF" na semifinal, "F" na final; leg = "ida" (coluna I) ou "volta" (coluna V); gr = número da coluna GR.`,
    `gc/gf = gols de mandante/visitante quando o placar está preenchido; null quando o jogo ainda não tem placar (apenas "x" entre os times). pen_c/pen_f = pênaltis entre parênteses, quando houver.`,
    `data = dia/mês da linha (dd/mm). ATENÇÃO: NUNCA invente 0x0 para jogo futuro — jogo sem placar tem gc e gf null.`,
  ].join(' ');
}

function sanitizeCb(rows, nameSet, source) {
  const out = [];
  let futureNulled = 0;
  const nowBrt = new Date(Date.now() - 3 * 3600 * 1000);
  for (const r of rows || []) {
    const fase = String(r.fase || 'R16').toUpperCase().trim();
    if (!['R16', 'QF', 'SF', 'F'].includes(fase)) continue;
    const casa = norm(r.casa), fora = norm(r.fora);
    if (!nameSet.has(casa) || !nameSet.has(fora) || casa === fora) continue;
    const leg = String(r.leg || 'ida').toLowerCase().trim();
    if (leg !== 'ida' && leg !== 'volta') continue;
    const grN = Number(r.gr);
    const gr = Number.isInteger(grN) && grN > 0 && grN < 1000 ? grN : null;
    const dm = /^(\d{1,2})\/(\d{1,2})$/.exec(String(r.data || '').trim());
    const data = dm && Number(dm[1]) >= 1 && Number(dm[1]) <= 31 && Number(dm[2]) >= 1 && Number(dm[2]) <= 12
      ? `${dm[1].padStart(2, '0')}/${dm[2].padStart(2, '0')}` : null;
    let gc = r.gc == null ? null : Number(r.gc), gf = r.gf == null ? null : Number(r.gf);
    if ((gc == null) !== (gf == null)) continue; // meio placar não existe
    if (gc != null && (!Number.isInteger(gc) || !Number.isInteger(gf) || gc < 0 || gc > 14 || gf < 0 || gf > 14)) continue;
    let pen_c = null, pen_f = null;
    if (gc != null && r.pen_c != null && r.pen_f != null) {
      const pc = Number(r.pen_c), pf = Number(r.pen_f);
      if (Number.isInteger(pc) && Number.isInteger(pf) && pc >= 0 && pc <= 30 && pf >= 0 && pf <= 30) { pen_c = pc; pen_f = pf; }
    }
    // Placar em jogo com DATA FUTURA (horário de Brasília) é alucinação: a fixture fica, o placar cai.
    if (gc != null && data) {
      const gameDate = new Date(Date.UTC(2026, Number(data.slice(3, 5)) - 1, Number(data.slice(0, 2))));
      if (gameDate.getTime() > nowBrt.getTime()) { gc = null; gf = null; pen_c = null; pen_f = null; futureNulled++; }
    }
    // Oitavas: só entram com placar (compatível com o formato anterior; o chaveamento delas já é
    // do app). Quartas em diante: entram mesmo sem placar — é o chaveamento.
    if (fase === 'R16' && gc == null) continue;
    out.push({ fase, gr, leg, data, casa, fora, gc, gf, pen_c, pen_f, source });
  }
  if (futureNulled) console.error(`::warning::Copa do Brasil: ${futureNulled} placar(es) em jogo com DATA FUTURA descartado(s) (fixture mantida).`);
  return out;
}

// ---------------------------------------------------------------------------
// Série D — MATA-MATA (2ª fase em diante). O PDF traz cada perna com código do
// confronto (GR: B01..G01), coluna I/V e pênaltis entre parênteses. Vai para o
// campo ko_d do results.json; o app aplica como overlay no chaveamento
// (precedência: edições do usuário > dados embutidos > automação).
// ---------------------------------------------------------------------------
const SD_NORM = {
  'América RN': 'América-RN', 'Nacional AM': 'Nacional-AM', 'São José RS': 'São José-RS',
  'São Luiz RS': 'São Luiz-RS', 'XV Piracicaba': 'XV de Piracicaba', 'XV de Piracaciba': 'XV de Piracicaba',
  'Sampaio Corrêa MA': 'Sampaio Corrêa', 'Sampaio Corrêa RJ': 'Sampaio Corrêa-RJ',
  'Democrata MG': 'Democrata GV', 'Democrata': 'Democrata GV', 'Cascavel': 'FC Cascavel',
  'Portuguesa RJ': 'Portuguesa-RJ', 'Portuguesa SP': 'Portuguesa-SP', 'Vitória ES': 'Vitória-ES',
  'Rio Branco ES': 'Rio Branco-ES', 'Fluminense PI': 'Fluminense-PI', 'América RJ': 'America-RJ',
  'São Raimundo RR': 'São Raimundo-RR', 'São Raimundo': 'São Raimundo-RR', 'Independência AC': 'Independência',
};
const sdNorm = (n) => SD_NORM[(n || '').trim()] || (n || '').trim();

// Nomes canônicos da D direto do app (SD_GRUPOS) + pernas já embutidas (SD_F2_REAL/SD_F3_REAL).
// IMPORTANTE: ao consolidar novas fases no app (oitavas+), manter esses parses cobrindo-as.
async function loadSdContext() {
  const ctx = { names: new Set(), builtLegs: new Set() };
  try {
    const src = await readFile(APP_HTML_PATH, 'utf8');
    const g = src.match(/const SD_GRUPOS = (\[[\s\S]*?\]);/);
    if (g) for (const t of new Function('return ' + g[1])().flat()) ctx.names.add(t);
    for (const cname of ['SD_F2_REAL', 'SD_F3_REAL']) {
      const m = src.match(new RegExp(`const ${cname} = (\\[[\\s\\S]*?\\]);`));
      if (!m) continue;
      for (const t of new Function('return ' + m[1])()) {
        if (t.ida || t.iA != null) ctx.builtLegs.add(t.code + '|ida');
        if (t.volta || t.vA != null) ctx.builtLegs.add(t.code + '|volta');
      }
    }
  } catch (e) {
    console.error(`::warning::não consegui ler o contexto da Série D do app: ${e.message}`);
  }
  return ctx;
}

function buildPromptD(names) {
  return [
    `Este PDF é a Tabela Detalhada oficial da CBF do Campeonato Brasileiro Série D 2026.`,
    `Extraia APENAS os jogos de MATA-MATA (SEGUNDA FASE em diante — códigos de confronto na coluna GR: B01..B32, C01..C16, D01..D08, E01..E04, F01..F04, G01) que JÁ TÊM PLACAR preenchido.`,
    `IGNORE completamente a fase de grupos (TURNO/RETURNO, grupos A01-A16, rodadas 1-10).`,
    `Cada linha tem a coluna I/V (I = jogo de ida, V = volta), o código GR, mandante, placar e visitante.`,
    `Pênaltis aparecem entre parênteses ao redor do placar: "(5) 1 x 1 (4)" significa 5 cobranças convertidas pelo mandante e 4 pelo visitante.`,
    `Use EXATAMENTE estes nomes de times: ${[...names].join(', ')}.`,
    `Responda APENAS com UM ÚNICO array JSON (todas as fases juntas, sem dividir em blocos) no formato:`,
    `[{"code":"D01","leg":"ida","data":"04/07","mand":"Goiatuba","gm":1,"gv":0,"vis":"Ferroviário","pen_m":null,"pen_v":null}]`,
    `data = a data DD/MM da linha; gm/gv = gols de mandante/visitante no jogo; pen_m/pen_v = pênaltis (null quando não houve).`,
    `ATENÇÃO: jogo SEM placar preenchido (apenas "x" entre os times) NÃO pode aparecer na resposta — NUNCA invente 0x0 para jogo futuro; na dúvida, omita a linha.`,
  ].join(' ');
}

function sanitizeKoD(rows, source, names) {
  const out = [];
  let futureDropped = 0;
  // "Hoje" em horário de Brasília (UTC-3): jogo com data FUTURA não pode ter placar —
  // guarda determinística contra placar alucinado de jogo apenas agendado.
  const nowBrt = new Date(Date.now() - 3 * 3600 * 1000);
  for (const r of rows || []) {
    const code = String(r.code || '').toUpperCase().trim();
    const leg = String(r.leg || '').toLowerCase().trim();
    const mand = sdNorm(r.mand), vis = sdNorm(r.vis);
    const gm = Number(r.gm), gv = Number(r.gv);
    if (!/^[BCDEFG]\d{2}$/.test(code) || (leg !== 'ida' && leg !== 'volta')) continue;
    if (!names.has(mand) || !names.has(vis) || mand === vis) continue;
    if (!Number.isInteger(gm) || !Number.isInteger(gv) || gm < 0 || gm > 14 || gv < 0 || gv > 14) continue;
    const dm = /^(\d{1,2})\/(\d{1,2})$/.exec(String(r.data || '').trim());
    if (!dm) continue; // sem data legível => descarta (o PDF sempre traz a data)
    const gameDate = new Date(Date.UTC(2026, Number(dm[2]) - 1, Number(dm[1])));
    if (gameDate.getTime() > nowBrt.getTime()) { futureDropped++; continue; }
    const pm = r.pen_m == null ? null : Number(r.pen_m), pv = r.pen_v == null ? null : Number(r.pen_v);
    if (pm != null && (!Number.isInteger(pm) || pm < 0 || pm > 30)) continue;
    if (pv != null && (!Number.isInteger(pv) || pv < 0 || pv > 30)) continue;
    out.push({ code, leg, data: dm[0], mand, gm, gv, vis, pen_m: pm, pen_v: pv, source });
  }
  if (futureDropped) console.error(`::warning::Série D: ${futureDropped} perna(s) com DATA FUTURA descartada(s) (provável placar inventado para jogo agendado).`);
  return out;
}

// Cache de URL do PDF. O link da CBF carrega data + hash no fim e so muda quando a
// tabela e republicada, entao URL igual = PDF igual e a extracao daria o mesmo
// resultado. Como cada extracao manda o PDF inteiro para a API (o custo dominante
// de uma execucao), pular a chamada quando nada mudou derruba o gasto de quase toda
// execucao para zero. Gravado no repo pela Action junto com o results.json.
async function loadPdfCache() {
  try {
    const raw = JSON.parse(await readFile(PDF_CACHE_PATH, 'utf8'));
    return raw && raw.urls && typeof raw.urls === 'object' ? { ...raw.urls } : {};
  } catch { return {}; }
}

// So grava quando alguma URL mudou. Regravar sempre trocava apenas o "updated_at", e a
// Action commitava essa data como "update results.json" em toda execucao sem novidade
// (8 commits assim entre 08/12/2026 e 01/01/2027). "updated_at" passa a ser a data da
// ultima troca de URL, nao a da ultima execucao.
async function savePdfCache(urls) {
  const antes = await loadPdfCache();
  const chaves = new Set([...Object.keys(antes), ...Object.keys(urls)]);
  if ([...chaves].every((k) => antes[k] === urls[k])) return;
  await writeFile(PDF_CACHE_PATH, JSON.stringify({ updated_at: new Date().toISOString(), urls }, null, 2) + '\n', 'utf8');
}

async function main() {
  // QUAD_GWEB_DRY=1: só consulta o GWEB da 2ª fase da C e imprime o que viria (sem API, sem gravar).
  // PO_GWEB_DRY=1: idem para o playoff de acesso da B. LIGA_GWEB_DRY=1: fase de liga de A/B/C.
  if (process.env.LIGA_GWEB_DRY) {
    const raw = JSON.parse(await readFile(RESULTS_PATH, 'utf8'));
    const ex = new Map((raw.results || []).map((r) => [dedupKey(r), r]));
    const bi = await loadBuiltIn();
    for (const serie of ['A', 'B', 'C']) {
      const rows = await fetchLigaGweb(serie);
      let novos = 0, emb = 0;
      const fix = [];
      for (const c of rows) {
        const k = dedupKey(c);
        if (bi[serie].has(k)) { emb++; continue; }
        const p = ex.get(k);
        if (!p) novos++;
        else if (Number(p.gc) !== c.gc || Number(p.gf) !== c.gf) fix.push(`R${c.rodada} ${c.casa} x ${c.fora}: gravado ${p.gc}-${p.gf} → oficial ${c.gc}-${c.gf}`);
      }
      console.log(`Série ${serie}: ${rows.length} encerrados na API · ${emb} embutidos · ${novos} novos · ${fix.length} a corrigir`);
      fix.forEach((f) => console.log('   ' + f));
    }
    return;
  }
  if (process.env.PO_GWEB_DRY) {
    const ps = await fetchPoBGweb();
    for (const p of ps) console.log(`${p.leg.padEnd(5)} ${p.data || '--/--'}  ${p.casa} ${p.gc == null ? 'x' : p.gc + ' x ' + p.gf} ${p.fora}${p.pen_c != null ? ' (pên ' + p.pen_c + '-' + p.pen_f + ')' : ''}`);
    console.log(`${ps.length} perna(s), ${ps.filter((p) => p.gc != null).length} com placar.`);
    return;
  }
  if (process.env.QUAD_GWEB_DRY) {
    const qs = await fetchQuadCGweb();
    for (const q of qs) console.log(`${q.fase} ${q.grupo || '-'} R${q.rodada} ${q.data || '--/--'}  ${q.casa} ${q.gc == null ? 'x' : q.gc + ' x ' + q.gf} ${q.fora}${q.pen_c != null ? ' (pên ' + q.pen_c + '-' + q.pen_f + ')' : ''}`);
    console.log(`${qs.length} jogo(s), ${qs.filter((q) => q.gc != null).length} com placar.`);
    return;
  }
  if (!API_KEY) { console.error('ANTHROPIC_API_KEY ausente.'); process.exit(1); }

  let existing = [], existingKo = [], existingDates = [], existingCb = [], existingQuad = [], existingPo = [];
  try {
    const raw = JSON.parse(await readFile(RESULTS_PATH, 'utf8'));
    existing = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.results) ? raw.results : []);
    existingKo = !Array.isArray(raw) && Array.isArray(raw.ko_d) ? raw.ko_d : [];
    existingDates = !Array.isArray(raw) && Array.isArray(raw.dates) ? raw.dates : [];
    existingCb = !Array.isArray(raw) && Array.isArray(raw.cb) ? raw.cb : [];
    existingQuad = !Array.isArray(raw) && Array.isArray(raw.quad_c) ? raw.quad_c : [];
    existingPo = !Array.isArray(raw) && Array.isArray(raw.po_b) ? raw.po_b : [];
  } catch { existing = []; existingKo = []; existingDates = []; existingCb = []; existingQuad = []; existingPo = []; }
  const byKey = new Map();
  for (const r of existing) byKey.set(dedupKey(r), r);
  const koByKey = new Map();
  for (const r of existingKo) koByKey.set(`${r.code}|${r.leg}`, r);
  // 2ª fase da C: chave fase|casa|fora (no quadrangular cada par joga ida E volta, então
  // casa|fora é única; a final tem no máximo uma perna com cada mandante).
  const quadKey = (r) => `${r.fase}|${r.casa}|${r.fora}`;
  const quadByKey = new Map();
  for (const r of existingQuad) quadByKey.set(quadKey(r), r);
  let quadAdded = 0, quadUnchanged = 0;
  // Extrai a 2ª fase da C do PDF já baixado e mescla em quadByKey. Fixture (grupo/rodada/
  // data) segue sempre o PDF; placar gravado NUNCA é sobrescrito (conflito é logado).
  const mergeQuadRows = (qs, url, origem) => {
    const now = new Date().toISOString();
    for (const q of qs) {
      const k = quadKey(q);
      const prev = quadByKey.get(k);
      if (!prev) {
        quadByKey.set(k, { ...q, confirmed_at: q.gc != null ? now : null });
        if (q.gc != null) quadAdded++;
        continue;
      }
      const upd = { ...prev, grupo: q.grupo, rodada: q.rodada, data: q.data || prev.data || null, source: url };
      if (prev.gc == null && q.gc != null) {
        Object.assign(upd, { gc: q.gc, gf: q.gf, pen_c: q.pen_c, pen_f: q.pen_f, confirmed_at: now });
        quadAdded++;
      } else if (prev.gc != null && q.gc != null && (Number(prev.gc) !== q.gc || Number(prev.gf) !== q.gf)) {
        conflicts.push('C2|' + k);
        console.error(`::warning::Conflito C 2ª fase ${k}: gravado ${prev.gc}-${prev.gf} vs ${origem} ${q.gc}-${q.gf} (mantido o gravado)`);
      } else if (prev.gc != null) quadUnchanged++;
      quadByKey.set(k, upd);
    }
    console.log(`Série C: 2ª fase (${origem}) — ${qs.length} jogo(s) na fixture, ${qs.filter((q) => q.gc != null).length} com placar.`);
    if (!qs.length) console.error(`::warning::Série C: 2ª fase (${origem}) sem nenhuma linha válida — prompt/allowlist a revisar.`);
  };
  const runQuadC = async (pdfB64, url) => {
    const qs = sanitizeQuadC(await extractFromPdf('C', pdfB64, buildPromptQuadC(TEAMS.C)), url);
    extracted++;
    mergeQuadRows(qs, url, 'PDF');
  };
  // GWEB primeiro e sempre: é a fonte que continua viva quando a CBF some com a Tabela Detalhada
  // (a 2ª fase da C congelou em 8/24 jogos entre 14/09 e 27/09 por isso) e não custa API.
  const runQuadCGweb = async () => {
    try { mergeQuadRows(await fetchQuadCGweb(), gwebUrl(GWEB_EDITION.C, 'N'), 'GWEB'); }
    catch (e) { console.error(`::warning::Série C: 2ª fase via GWEB falhou: ${e.message}`); }
  };

  const builtIn = await loadBuiltIn();
  const builtInDates = await loadBuiltInDates();
  // Série C: a 1ª fase é turno ÚNICO (cada par joga 1x). Um jogo da 2ª fase que o modelo
  // deixe vazar no passe de liga (Santa Cruz x Botafogo-PB do quadrangular, p.ex.) teria a
  // ordem casa|fora INVERSA à do jogo da 1ª fase — e entraria como um 20º jogo na tabela.
  // Par (sem ordem) já disputado na liga ⇒ é 2ª fase ⇒ fica só no quad_c.
  const pairC = new Set();
  for (const k of [...builtIn.C, ...existing.filter((r) => r.serie === 'C').map(dedupKey)]) {
    const [, a, b] = k.split('|');
    pairC.add([a, b].sort().join('|'));
  }
  let quadLeak = 0;
  const pdfCache = await loadPdfCache();
  if (FORCE_REFRESH) console.log('FORCE_REFRESH ativo — reextraindo todas as séries.');
  let extracted = 0, skippedCache = 0;
  const conflicts = [];
  let added = 0, skippedBuiltIn = 0, unchanged = 0;
  // datas por jogo (serie|rodada|casa|fora -> {data}); o PDF é a fonte, então aqui
  // a versão nova SEMPRE vence — jogo remarcado é justamente o caso de uso.
  const datesByKey = new Map();
  // Séries cujo passe de datas rodou NESTA execução. As demais (puladas por cache,
  // download falhou, extração falhou) precisam ter as datas já gravadas reinjetadas
  // depois do laço — senão a substituição em bloco lá embaixo apagaria as delas.
  const datesFresh = new Set();

  await runQuadCGweb();

  // Playoff de acesso da B (v4.95) → po_b. Chave casa|fora: cada confronto tem uma perna com
  // cada mandante. A fonte é a própria API da CBF, então ela manda em tudo — fixture, data e
  // placar (um placar gravado que a API passe a mostrar diferente é corrigido, com aviso);
  // só não apaga placar gravado se a API voltar sem ele.
  const poByKey = new Map();
  for (const r of existingPo) poByKey.set(`${r.casa}|${r.fora}`, r);
  let poAdded = 0;
  try {
    const ps = await fetchPoBGweb();
    const now = new Date().toISOString();
    for (const p of ps) {
      const k = `${p.casa}|${p.fora}`;
      const prev = poByKey.get(k);
      if (!prev) { poByKey.set(k, { ...p, confirmed_at: p.gc != null ? now : null }); if (p.gc != null) poAdded++; continue; }
      const upd = { ...prev, leg: p.leg, data: p.data || prev.data || null, source: p.source };
      if (p.gc != null && (prev.gc == null || Number(prev.gc) !== p.gc || Number(prev.gf) !== p.gf || (prev.pen_c ?? null) !== p.pen_c || (prev.pen_f ?? null) !== p.pen_f)) {
        if (prev.gc != null && (Number(prev.gc) !== p.gc || Number(prev.gf) !== p.gf)) console.error(`::warning::Playoff B ${k}: gravado ${prev.gc}-${prev.gf} → oficial ${p.gc}-${p.gf}`);
        if (prev.gc == null) poAdded++;
        Object.assign(upd, { gc: p.gc, gf: p.gf, pen_c: p.pen_c, pen_f: p.pen_f, confirmed_at: now });
      }
      poByKey.set(k, upd);
    }
    console.log(`Série B: playoff de acesso (GWEB) — ${ps.length} perna(s) na fixture, ${ps.filter((p) => p.gc != null).length} com placar; +${poAdded} nova(s).`);
  } catch (e) { console.error(`::warning::Série B: playoff via GWEB falhou: ${e.message}`); }

  // Fase de liga de A/B/C pela API da CBF (autoritativa; corrige placar divergente).
  let ligaCorrigidos = 0;
  const correcoes = [];
  for (const serie of ['A', 'B', 'C']) {
    let rows;
    try { rows = await fetchLigaGweb(serie); }
    catch (e) { console.error(`::warning::Série ${serie} (GWEB) falhou: ${e.message}`); continue; }
    let novo = 0, fix = 0;
    const now = new Date().toISOString();
    for (const c of rows) {
      const k = dedupKey(c);
      if (builtIn[serie] && builtIn[serie].has(k)) continue; // embutido no app
      const prev = byKey.get(k);
      if (!prev) { byKey.set(k, { ...c, confirmed_at: now }); added++; novo++; }
      else if (Number(prev.gc) !== c.gc || Number(prev.gf) !== c.gf) {
        console.error(`::warning::Corrigido pela API da CBF: ${k} gravado ${prev.gc}-${prev.gf} → oficial ${c.gc}-${c.gf}`);
        correcoes.push(`${k} ${prev.gc}-${prev.gf}→${c.gc}-${c.gf}`);
        byKey.set(k, { ...prev, rodada: c.rodada, gc: c.gc, gf: c.gf, source: c.source, confirmed_at: now, corrigido_de: `${prev.gc}-${prev.gf}` });
        ligaCorrigidos++; fix++;
      } else unchanged++;
    }
    console.log(`Série ${serie} (GWEB): ${rows.length} jogo(s) encerrado(s) na API; +${novo} novo(s), ${fix} corrigido(s).`);
  }

  for (const serie of ['A', 'B', 'C']) {
    const url = await findPdfUrl(serie);
    if (!url) { console.error(`::warning::Série ${serie}: PDF da Tabela Detalhada não encontrado nas páginas da CBF.`); continue; }
    if (!FORCE_REFRESH && pdfCache[serie] === url) {
      console.log(`Série ${serie}: PDF inalterado desde a última extração — pulando as chamadas à API.`);
      skippedCache++;
      // Primeira vez do passe da 2ª fase (quad_c ainda vazio) com o PDF em cache: roda só ele.
      if (serie === 'C' && !quadByKey.size) {
        try { await runQuadC(await downloadPdfB64(url), url); }
        catch (e) { console.error(`::warning::Série C: 2ª fase falhou: ${e.message}`); }
      }
      continue;
    }
    console.log(`Série ${serie}: ${url}`);
    let candidates = [];
    let pdfB64 = null;
    let serieOk = true;
    try {
      pdfB64 = await downloadPdfB64(url);
      candidates = sanitize(serie, await extractFromPdf(serie, pdfB64), url);
      extracted++;
      if (lastExtractTruncated) serieOk = false;
    } catch (e) {
      console.error(`::warning::Série ${serie} falhou: ${e.message}`);
      continue;
    }
    console.log(`Série ${serie}: ${candidates.length} jogo(s) com placar no PDF.`);
    if (serie === 'C' && quadLeak) console.error(`::warning::Série C: ${quadLeak} jogo(s) da 2ª fase vazaram no passe de liga e foram ignorados (par já disputado na 1ª fase).`);

    // Datas (passe separado, mesmo PDF já baixado). Falha aqui não derruba os placares.
    try {
      const ds = sanitizeDates(serie, await extractFromPdf(serie, pdfB64, buildDatesPrompt(serie)));
      let diver = 0;
      for (const d of ds) {
        const daRodada = (builtInDates[serie] || [])[d.rodada - 1] || '';
        if (daRodada && d.data === daRodada) continue; // igual à data da rodada: nada a overlay
        datesByKey.set(`${d.serie}|${d.rodada}|${d.casa}|${d.fora}`, { ...d, source: url });
        diver++;
      }
      console.log(`Série ${serie}: ${ds.length} data(s) no PDF, ${diver} divergente(s) da data da rodada.`);
      datesFresh.add(serie);
      extracted++;
      if (lastExtractTruncated) serieOk = false;
    } catch (e) {
      serieOk = false;
      console.error(`::warning::Série ${serie}: extração de datas falhou: ${e.message}`);
    }
    // Série C: 3º passe — quadrangulares + final (results.json.quad_c).
    if (serie === 'C') {
      try {
        await runQuadC(pdfB64, url);
        if (lastExtractTruncated) serieOk = false;
      } catch (e) {
        serieOk = false;
        console.error(`::warning::Série C: 2ª fase falhou: ${e.message}`);
      }
    }
    // Só cacheia quando TODOS os passes (placares, datas e, na C, 2ª fase) foram completos:
    // cachear depois de uma falha parcial congelaria a parte que faltou até a CBF republicar.
    if (serieOk) pdfCache[serie] = url;
    for (const c of candidates) {
      const k = dedupKey(c);
      if (builtIn[serie] && builtIn[serie].has(k)) { skippedBuiltIn++; continue; }
      const prev = byKey.get(k);
      if (serie === 'C' && !prev && pairC.has([norm(c.casa).toLowerCase(), norm(c.fora).toLowerCase()].sort().join('|'))) { quadLeak++; continue; }
      if (!prev) {
        byKey.set(k, { ...c, confirmed_at: new Date().toISOString() });
        added++;
      } else if (Number(prev.gc) !== c.gc || Number(prev.gf) !== c.gf) {
        conflicts.push(k);
        console.error(`::warning::Conflito ${k}: gravado ${prev.gc}-${prev.gf} vs PDF ${c.gc}-${c.gf} (mantido o gravado)`);
      } else unchanged++;
    }
  }

  for (const d of existingDates) {
    if (!datesFresh.has(d.serie)) datesByKey.set(`${d.serie}|${d.rodada}|${d.casa}|${d.fora}`, d);
  }

  // ---- Série D: mata-mata → ko_d ----
  let koAdded = 0, koSkipped = 0, koUnchanged = 0;
  {
    const url = await findPdfUrl('D');
    if (!url) console.error('::warning::Série D: PDF da Tabela Detalhada não encontrado.');
    else if (!FORCE_REFRESH && pdfCache.D === url) {
      console.log('Série D: PDF inalterado desde a última extração — pulando a chamada à API.');
      skippedCache++;
    } else {
      console.log(`Série D: ${url}`);
      try {
        const sd = await loadSdContext();
        if (!sd.names.size) throw new Error('lista de times da D não encontrada no app');
        const raw = await extractFromPdf('D', await downloadPdfB64(url), buildPromptD(sd.names));
        extracted++;
        if (!lastExtractTruncated) pdfCache.D = url;
        const candidates = sanitizeKoD(raw, url, sd.names);
        console.log(`Série D: ${raw.length} linha(s) brutas, ${candidates.length} perna(s) válidas após sanitização.`);
        if (raw.length && !candidates.length) console.error(`::warning::Série D: TODAS as linhas caíram na sanitização — amostra: ${JSON.stringify(raw.slice(0, 3))}`);
        for (const c of candidates) {
          const k = `${c.code}|${c.leg}`;
          if (sd.builtLegs.has(k)) { koSkipped++; continue; }
          const prev = koByKey.get(k);
          if (!prev) {
            koByKey.set(k, { ...c, confirmed_at: new Date().toISOString() });
            koAdded++;
          } else if (prev.gm !== c.gm || prev.gv !== c.gv || prev.mand !== c.mand) {
            conflicts.push(k);
            console.error(`::warning::Conflito D ${k}: gravado ${prev.mand} ${prev.gm}-${prev.gv} vs PDF ${c.mand} ${c.gm}-${c.gv} (mantido o gravado)`);
          } else koUnchanged++;
        }
      } catch (e) {
        console.error(`::warning::Série D falhou: ${e.message}`);
      }
    }
  }

  if (added + koAdded + quadAdded > MAX_NEW_PER_RUN) {
    console.error(`::error::Adicionaria ${added + koAdded + quadAdded} jogos (> ${MAX_NEW_PER_RUN}) — implausível para 1 semana. Abortando sem gravar.`);
    process.exit(1);
  }

  const merged = [...byKey.values()];
  const mergedKo = [...koByKey.values()];
  const canon = (arr) => JSON.stringify(
    arr.map((r) => ({ serie: r.serie, casa: r.casa, fora: r.fora, gc: r.gc, gf: r.gf, rodada: r.rodada }))
       .sort((a, b) => dedupKey(a).localeCompare(dedupKey(b)))
  );
  const canonKo = (arr) => JSON.stringify(
    arr.map((r) => ({ code: r.code, leg: r.leg, mand: r.mand, gm: r.gm, gv: r.gv, vis: r.vis, pen_m: r.pen_m, pen_v: r.pen_v }))
       .sort((a, b) => `${a.code}|${a.leg}`.localeCompare(`${b.code}|${b.leg}`))
  );
  // ---- Copa do Brasil: oitavas → final → cb ----
  // Chave = fase|casa|fora (a mesma das oitavas de antes). Fixture (gr/leg/data) segue o PDF;
  // placar gravado NUNCA é sobrescrito (conflito é logado); jogo futuro entra com gc/gf null e
  // recebe o placar quando for jogado.
  let cbAdded = 0, cbUnchanged = 0, cbFixture = 0;
  const cbKey = (r) => `${r.fase}|${r.casa}|${r.fora}`;
  const cbByKey = new Map();
  for (const r of existingCb) cbByKey.set(cbKey(r), r);
  {
    const pairs = await loadCbPairs();
    const names = [...new Set(pairs.flat())];
    if (!names.length) console.error('::warning::Copa do Brasil: CB_R16_PAIRS não encontrado no app — pulando.');
    else {
      const url = await findPdfUrl('CB');
      if (!url) console.error('::warning::Copa do Brasil: PDF da Tabela Detalhada não encontrado.');
      else if (!FORCE_REFRESH && pdfCache.CB === url) {
        console.log('Copa do Brasil: PDF inalterado desde a última extração — pulando a chamada à API.');
        skippedCache++;
      } else {
        console.log(`Copa do Brasil: ${url}`);
        try {
          const nameSet = new Set(names);
          const rows = sanitizeCb(await extractFromPdf('CB', await downloadPdfB64(url), buildCbPrompt(names)), nameSet, url);
          extracted++;
          if (!lastExtractTruncated) pdfCache.CB = url;
          // oitavas: só aceita jogo entre times que formam um confronto REAL (CB_R16_PAIRS)
          const pairKeys = new Set(pairs.map(([a, b]) => [a, b].sort().join('|')));
          const valid = rows.filter((r) => r.fase !== 'R16' || pairKeys.has([r.casa, r.fora].sort().join('|')));
          if (rows.length !== valid.length) console.error(`::warning::Copa do Brasil: ${rows.length - valid.length} jogo(s) de oitavas descartado(s) por não formarem confronto real.`);
          const now = new Date().toISOString();
          for (const c of valid) {
            const k = cbKey(c);
            const prev = cbByKey.get(k);
            if (!prev) {
              cbByKey.set(k, { ...c, confirmed_at: c.gc != null ? now : null });
              if (c.gc != null) cbAdded++; else cbFixture++;
              continue;
            }
            const upd = { ...prev, gr: c.gr != null ? c.gr : (prev.gr != null ? prev.gr : null), leg: c.leg || prev.leg, data: c.data || prev.data || null };
            if (prev.gc == null && c.gc != null) {
              Object.assign(upd, { gc: c.gc, gf: c.gf, pen_c: c.pen_c, pen_f: c.pen_f, confirmed_at: now, source: url });
              cbAdded++;
            } else if (prev.gc != null && c.gc != null && (Number(prev.gc) !== c.gc || Number(prev.gf) !== c.gf)) {
              conflicts.push('CB|' + k);
              console.error(`::warning::Conflito CB ${k}: gravado ${prev.gc}-${prev.gf} vs PDF ${c.gc}-${c.gf} (mantido o gravado)`);
            } else if (prev.gc != null) cbUnchanged++;
            cbByKey.set(k, upd);
          }
          console.log(`Copa do Brasil: ${valid.filter((r) => r.gc != null).length} jogo(s) com placar e ${valid.filter((r) => r.gc == null).length} sem placar (chaveamento) no PDF, das oitavas em diante.`);
        } catch (e) {
          console.error(`::warning::Copa do Brasil falhou: ${e.message}`);
        }
      }
    }
  }
  // Depois da trava de MAX_NEW_PER_RUN e de todos os blocos: se a execução abortasse,
  // gravar o cache faria as séries pularem a reextração na próxima vez.
  await savePdfCache(pdfCache);
  console.log(`Extrações via API: ${extracted}; séries puladas por cache: ${skippedCache}.`);

  const cbOrd = (r) => `${({ R16: 1, QF: 2, SF: 3, F: 4 })[r.fase] || 9}|${String(r.gr || 0).padStart(3, '0')}|${r.leg === 'volta' ? 2 : 1}|${r.casa}`;
  const mergedCb = [...cbByKey.values()].sort((a, b) => cbOrd(a).localeCompare(cbOrd(b)));
  const canonCb = (arr) => JSON.stringify(arr.map((r) => ({ fase: r.fase, gr: r.gr, leg: r.leg, data: r.data, casa: r.casa, fora: r.fora, gc: r.gc, gf: r.gf, pen_c: r.pen_c, pen_f: r.pen_f })).sort((a, b) => cbOrd(a).localeCompare(cbOrd(b))));
  const cbChanged = canonCb(mergedCb) !== canonCb(existingCb);

  const poOrd = (r) => `${r.leg === 'volta' ? 2 : 1}|${r.casa}`;
  const mergedPo = [...poByKey.values()].sort((a, b) => poOrd(a).localeCompare(poOrd(b)));
  const canonPo = (arr) => JSON.stringify(arr.map((r) => ({ leg: r.leg, data: r.data, casa: r.casa, fora: r.fora, gc: r.gc, gf: r.gf, pen_c: r.pen_c ?? null, pen_f: r.pen_f ?? null })).sort((a, b) => poOrd(a).localeCompare(poOrd(b))));
  const poChanged = canonPo(mergedPo) !== canonPo(existingPo);

  const quadOrd = (r) => `${r.fase === 'Q' ? '1' : '2'}|${r.grupo || ''}|${r.rodada}|${r.casa}`;
  const mergedQuad = [...quadByKey.values()].sort((a, b) => quadOrd(a).localeCompare(quadOrd(b)));
  const canonQuad = (arr) => JSON.stringify(arr.map((r) => ({ fase: r.fase, grupo: r.grupo, rodada: r.rodada, data: r.data, casa: r.casa, fora: r.fora, gc: r.gc, gf: r.gf, pen_c: r.pen_c, pen_f: r.pen_f })).sort((a, b) => quadOrd(a).localeCompare(quadOrd(b))));
  const quadChanged = canonQuad(mergedQuad) !== canonQuad(existingQuad);

  // Datas: o PDF é sempre a versão corrente, então substitui em bloco (não faz merge
  // com o existente — data removida do PDF deve sumir do overlay também). Só entra se
  // ao menos uma série respondeu, para uma falha de extração não zerar o que havia.
  const mergedDates = datesByKey.size
    ? [...datesByKey.values()].sort((a, b) => `${a.serie}|${String(a.rodada).padStart(2, '0')}|${a.casa}`.localeCompare(`${b.serie}|${String(b.rodada).padStart(2, '0')}|${b.casa}`))
    : existingDates;
  const canonD = (arr) => JSON.stringify(arr.map((d) => ({ serie: d.serie, rodada: d.rodada, casa: d.casa, fora: d.fora, data: d.data })));
  const datesChanged = canonD(mergedDates) !== canonD(existingDates);

  console.log(`Resumo: ${ligaCorrigidos ? ligaCorrigidos + ' placar(es) corrigido(s) pela API da CBF, ' : ''}+${added} liga + ${koAdded} mata-mata D + ${quadAdded} 2ª fase C + ${poAdded} playoff B novos, ${unchanged + koUnchanged + quadUnchanged} iguais, ${skippedBuiltIn + koSkipped} já embutidos no app, ${conflicts.length} conflito(s), ${mergedDates.length} data(s) remarcada(s)${datesChanged ? ' (MUDOU)' : ''}, +${cbAdded} Copa BR nova(s) (${mergedCb.filter((r) => r.gc != null).length}/${mergedCb.length} com placar${cbFixture ? ', +' + cbFixture + ' de chaveamento' : ''}), 2ª fase C: ${mergedQuad.filter((r) => r.gc != null).length}/${mergedQuad.length} disputado(s)${quadChanged ? ' (MUDOU)' : ''}.`);
  if (canon(merged) === canon(existing) && canonKo(mergedKo) === canonKo(existingKo) && !datesChanged && !cbChanged && !quadChanged && !poChanged) { console.log('Sem mudanças em results.json.'); return; }

  // last_run: quantos jogos ESTA execução acrescentou, para o selo do app mostrar o
  // delta em vez do acumulado. Só é escrito quando houve mudança (o return acima corta
  // execuções sem novidade), então ele sempre descreve a última atualização efetiva.
  // quad_added, cb_added e po_added (v4.95) ENTRAM em total_new: o app consome results.json.quad_c (v4.81) e
  // results.json.cb (oitavas desde a v4.64, quartas→final desde a v4.84) e o log da Config lista
  // esses jogos, então o selo "+N resultado(s)" bate com o que a UI mostra.
  const lastRun = { at: new Date().toISOString(), corrigidos: ligaCorrigidos, added: added, ko_added: koAdded, quad_added: quadAdded, cb_added: cbAdded, po_added: poAdded, total_new: added + koAdded + quadAdded + cbAdded + poAdded, dates: mergedDates.length, dates_changed: datesChanged };
  await writeFile(RESULTS_PATH, JSON.stringify({ schema: 2, updated_at: new Date().toISOString(), last_run: lastRun, results: merged, ko_d: mergedKo, cb: mergedCb, quad_c: mergedQuad, po_b: mergedPo, dates: mergedDates }, null, 2) + '\n', 'utf8');
  console.log(`results.json atualizado (${merged.length} resultado(s) de liga + ${mergedKo.length} perna(s) de mata-mata D + ${mergedQuad.length} jogo(s) da 2ª fase C + ${mergedPo.length} perna(s) do playoff B + ${mergedCb.length} da Copa BR + ${mergedDates.length} data(s) remarcada(s); last_run.total_new=${lastRun.total_new}).`);
}

main().catch((e) => { console.error(e); process.exit(1); });
