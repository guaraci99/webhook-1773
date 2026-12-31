const express = require('express');
const app = express();
// Versao da pagina: muda a cada deploy importante. O cliente compara com
// /api/versao e recarrega sozinho se estiver com a pagina antiga (PWA/iOS
// segura o HTML em memoria/cache e os pontinhos/horario nao apareciam).
const VERSAO_PAINEL = '2026-12-31-tudo3-1';
app.disable('etag');
app.disable('x-powered-by');
// Atras do proxy do Render: req.ip passa a ser o IP real do cliente
// (ultimo da cadeia), nao o primeiro x-forwarded-for que pode ser forjado.
app.set('trust proxy', 1);
// HTML do painel e dados de conversa NUNCA podem vir de cache: sem isso o
// aplicativo instalado no iPhone mostra a tela velha depois de um deploy.
app.use((req, res, next) => {
  const paginaHtml = ['/', '/funil', '/lista-negra', '/disparos', '/login'].includes(req.path);
  const dadosConversa = req.path === '/api/versao' || req.path.startsWith('/api/conversas') || req.path.startsWith('/api/ficha') || req.path.startsWith('/api/contatos') || req.path.startsWith('/api/robo') || req.path.startsWith('/api/campanhas') || req.path.startsWith('/api/relatorios');
  if (req.method === 'GET' && (paginaHtml || dadosConversa)) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});
// Cabecalhos de seguranca em TODA resposta. CSP pensada pra tela atual:
// scripts/estilos inline e onclick existentes ('unsafe-inline'), biblioteca
// de audio do proprio painel + worker + wasm ('wasm-unsafe-eval'), foto do
// operador e previa de midia (data:/blob:), fundo do WhatsApp e foto de
// modelo por link externo (img/media https:), funil em iframe da MESMA
// origem (frame-src/frame-ancestors 'self' + X-Frame-Options SAMEORIGIN,
// nunca DENY, que quebraria o funil embutido). connect-src 'self': a tela
// so fala com o proprio painel. Microfone liberado so pra propria origem
// (gravar audio); camera/localizacao/pagamento desligados.
const CSP_PAINEL = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'self' blob:"
].join('; ');
app.use((req, res, next) => {
  res.set('Content-Security-Policy', CSP_PAINEL);
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set('Permissions-Policy', 'microphone=(self), camera=(), geolocation=(), payment=()');
  next();
});
app.get('/api/versao', (req, res) => res.json({ versao: VERSAO_PAINEL,
  cargaInicialConcluida: typeof cargaInicialConcluida !== 'undefined' ? cargaInicialConcluida : true,
  cargaBancoOk: typeof cargaBancoOk !== 'undefined' ? cargaBancoOk : true,
  // Lote A: erro cru do banco (host, usuario, SQL) NUNCA sai nesta rota
  // publica; o detalhe fica so no log do servidor.
  cargaBancoErro: (typeof cargaBancoErro !== 'undefined' && cargaBancoErro)
    ? 'Banco de dados indisponível no momento. O painel tenta de novo sozinho.' : '' }));
// Corpo JSON ate ~2MB: lote grande do webhook da Meta nao pode cair no
// limite padrao de 100kb do Express (perdia mensagens/status do lote).
app.use(express.json({ limit: '2mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
// CSRF basico: acao (POST/PUT/PATCH/DELETE) vinda de outro site e
// recusada. Navegador manda Origin/Sec-Fetch-Site; cliente sem esses
// cabecalhos (curl/teste com Basic) segue como antes. Webhook da Meta
// e isento aqui porque ja exige assinatura HMAC valida.
let restaurandoBackup = false; // trava global da restauracao (backup)
// Lote A: escritas em andamento (pedidos + fundo) sao contadas pra
// restauracao esperar drenar antes de trocar o banco: nada escreve no
// meio do DELETE/INSERT da restauracao nem ressuscita linha apagada.
let escritasAtivasPainel = 0;
let webhooksAtivosPainel = 0; // webhook ja liberado da fila e processando
function iniciarEscritaFundo() {
  escritasAtivasPainel++;
  let liberou = false;
  return function liberarEscritaFundo() {
    if (liberou) return; liberou = true;
    escritasAtivasPainel = Math.max(0, escritasAtivasPainel - 1);
  };
}
function acompanharFundo(promessa) {
  const liberar = iniciarEscritaFundo();
  Promise.resolve(promessa).then(liberar, liberar);
  return promessa;
}
// Lote A: webhook duplicado/atrasado nao reaplica decisao velha sobre
// estado mais novo (opt-out, interesse, reacao). Guarda por chave o
// timestamp da ultima decisao aplicada e os ids ja aplicados; acao
// manual do operador registra "agora" e evento antigo nao desfaz.
const decisoesWebhookRecentes = new Map(); // chave -> {ts}
const idsDecisaoWebhook = new Set(); // chave|idMensagem
function decisaoWebhookAntiga(chave, tsMsg, idMsg) {
  if (idMsg && idsDecisaoWebhook.has(chave + '|' + idMsg)) return true;
  const ultima = decisoesWebhookRecentes.get(chave);
  const ts = Number(tsMsg) || 0;
  return !!(ultima && ts && ts < ultima.ts);
}
// Lote A: teto generico pra caches em memoria (descarta o mais antigo).
function podarMapa(mapa, teto) {
  if (!mapa || typeof mapa.size !== 'number') return;
  while (mapa.size > teto) mapa.delete(mapa.keys().next().value);
}
function registrarDecisaoWebhook(chave, tsMsg, idMsg) {
  const ts = Number(tsMsg) || Date.now();
  const ultima = decisoesWebhookRecentes.get(chave);
  if (!ultima || ts >= ultima.ts) decisoesWebhookRecentes.set(chave, { ts: ts });
  if (idMsg) {
    idsDecisaoWebhook.add(chave + '|' + idMsg);
    if (idsDecisaoWebhook.size > 5000)
      idsDecisaoWebhook.delete(idsDecisaoWebhook.values().next().value);
  }
  if (decisoesWebhookRecentes.size > 5000)
    decisoesWebhookRecentes.delete(decisoesWebhookRecentes.keys().next().value);
}
app.use((req, res, next) => {
  if (req.path.startsWith('/webhook')) return next();
  const acao = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  const sairGet = req.method === 'GET' && req.path === '/logout';
  if (!acao && !sairGet) return next();
  const origem = String(req.headers.origin || '');
  if (origem) {
    let hostOrigem = '';
    try { hostOrigem = new URL(origem).host; } catch (e) {}
    if (!hostOrigem || hostOrigem !== String(req.headers.host || '')) {
      console.log('CSRF: acao recusada, origem diferente', req.method, req.path);
      if (sairGet) return res.redirect(302, '/login');
      return res.status(403).json({ erro: 'Ação recusada por segurança (origem diferente). Abre o painel direto e tenta de novo.' });
    }
    return next();
  }
  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
    console.log('CSRF: acao recusada, sec-fetch-site', fetchSite, req.method, req.path);
    if (sairGet) return res.redirect(302, '/login');
    return res.status(403).json({ erro: 'Ação recusada por segurança (origem diferente). Abre o painel direto e tenta de novo.' });
  }
  // Lote A: sem Origin NAO e passe livre quando o pedido vem com o
  // cookie de sessao (navegador): exige Referer da mesma origem ou
  // Sec-Fetch-Site same-origin/none. Cliente sem cookie (curl/teste
  // com Basic) segue como antes; login (ainda sem cookie) tambem.
  const temCookieSessao = /(?:^|;\s*)painel_sessao=/.test(String(req.headers.cookie || ''));
  if (temCookieSessao && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    let hostReferer = '';
    try { hostReferer = new URL(String(req.headers.referer || '')).host; } catch (e) {}
    if (!hostReferer || hostReferer !== String(req.headers.host || '')) {
      console.log('CSRF: acao com cookie sem Origin/Referer da mesma origem recusada', req.method, req.path);
      if (sairGet) return res.redirect(302, '/login');
      return res.status(403).json({ erro: 'Ação recusada por segurança (origem não confirmada). Abre o painel direto e tenta de novo.' });
    }
  }
  next();
});
// Lote A: durante a restauracao, TODA escrita do operador (ficha,
// etiqueta, lista negra, robo, push, arquivar/fechar, campanha, envio)
// recebe 409 claro em vez de gravar no meio da troca do banco. Webhook
// nao e recusado: espera na fila de carga inicial e processa depois,
// na ordem. Login/logout seguem livres pra nao trancar o operador.
app.use((req, res, next) => {
  const escrita = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  if (!escrita) return next();
  const ehWebhook = req.path.startsWith('/webhook');
  const ehRestaurar = req.path === '/api/backup/restaurar';
  const ehLogin = req.path === '/login' || req.path === '/logout';
  if (restaurandoBackup && !ehWebhook && !ehRestaurar && !ehLogin)
    return res.status(409).json({
      erro: 'Restauração em andamento, tente de novo daqui a pouco.',
      restaurando: true });
  if (ehWebhook || ehRestaurar || ehLogin) return next();
  const liberar = iniciarEscritaFundo();
  res.on('finish', liberar);
  res.on('close', liberar);
  next();
});
// ===== WEBHOOK SEGURO + TIMEOUT DA META (auditoria 2026-12-31) =====
// A assinatura da Meta e conferida AQUI, antes de qualquer tratador de
// webhook (erros, lista negra, ticks, robo, campanhas, mensagens).
// POST sem assinatura valida nao processa nada. Sem APP_SECRET no
// servidor, tambem nao processa (fail-closed) e avisa no log sem
// revelar segredo; o servidor continua de pe e o GET de verificacao
// do webhook segue funcionando.
let avisoSemAppSecret = false;
app.use('/webhook', (req, res, next) => {
  if (req.method !== 'POST') return next();
  if (!process.env.APP_SECRET) {
    if (!avisoSemAppSecret) {
      avisoSemAppSecret = true;
      console.log('AVISO: APP_SECRET nao configurado no servidor - webhook recusado por seguranca. Configure a variavel APP_SECRET (chave secreta do aplicativo na Meta) pra voltar a receber mensagens.');
    }
    return res.sendStatus(403);
  }
  const assinatura = String(req.headers['x-hub-signature-256'] || '');
  const esperada = 'sha256=' + cryptoLogin.createHmac('sha256', process.env.APP_SECRET)
    .update(req.rawBody || '').digest('hex');
  // Comparacao por hash (igualSeguro): timingSafeEqual direto estourava
  // erro 500 quando a assinatura vinha com caractere multibyte (mesmo
  // numero de letras, numero de bytes diferente).
  const valida = igualSeguro(assinatura, esperada);
  if (!valida) {
    console.log('webhook recusado: assinatura invalida (nada foi processado)');
    return res.sendStatus(403);
  }
  next();
});
// Carga inicial do banco: webhook que chega enquanto as mensagens ainda
// estao carregando pra memoria ESPERA na fila (ordem preservada) em vez
// de processar no meio da carga e duplicar/baguncar aguardando. A fila
// SO libera quando a carga termina DE VERDADE (carregarBanco com
// sucesso, ou sem banco configurado): nada de liberar por relogio com o
// banco ainda carregando (antes liberava aos 90s e mensagem podia
// duplicar/sumir). Se demorar, fica enfileirado com aviso no log a cada
// 30s; a Meta reentrega webhook sem resposta, e a fila preserva a ordem
// sem duplicar (dedupe por wamid no tratador continua valendo).
let cargaInicialConcluida = false;
let cargaBancoOk = false; // true so apos carregarBanco terminar com sucesso
let cargaBancoErro = ''; // ultimo erro da carga (aviso claro, nunca vazio fingindo sucesso)
const filaWebhookCargaInicial = [];
const inicioCargaInicial = Date.now();
function concluirCargaInicial(forcar) {
  if (restaurandoBackup && !forcar) return; // fila segura ate restaurar+recarregar
  if (cargaInicialConcluida) return;
  cargaInicialConcluida = true;
  const fila = filaWebhookCargaInicial.splice(0);
  if (fila.length) console.log('carga inicial concluida: liberando', fila.length, 'webhook(s) da fila');
  for (const item of fila) { try { item.next(); } catch (e) {} }
}
const avisoFilaCargaInicial = setInterval(() => {
  if (cargaInicialConcluida) { clearInterval(avisoFilaCargaInicial); return; }
  console.log('AVISO: carga inicial do banco ainda nao terminou (' +
    Math.round((Date.now() - inicioCargaInicial) / 1000) + 's, ' +
    filaWebhookCargaInicial.length + ' webhook(s) esperando na fila' +
    (cargaBancoErro ? ', ultimo erro: ' + cargaBancoErro : '') +
    '). Nada foi liberado nem descartado; a fila abre quando a carga terminar.');
}, 30000);
if (avisoFilaCargaInicial.unref) avisoFilaCargaInicial.unref();
app.use('/webhook', (req, res, next) => {
  if (req.method !== 'POST' || cargaInicialConcluida) return next();
  filaWebhookCargaInicial.push({ next });
});
// Webhook liberado da fila conta como ativo ate a resposta terminar:
// a restauracao espera ele drenar. Webhook ainda na fila (durante a
// restauracao) nao conta: processa depois, na ordem.
app.use('/webhook', (req, res, next) => {
  if (req.method !== 'POST') return next();
  webhooksAtivosPainel++;
  let liberouWebhook = false;
  const liberarWebhook = () => {
    if (liberouWebhook) return; liberouWebhook = true;
    webhooksAtivosPainel = Math.max(0, webhooksAtivosPainel - 1);
  };
  res.on('finish', liberarWebhook);
  res.on('close', liberarWebhook);
  next();
});
// Todos os eventos do aviso (a Meta pode agrupar varios entry/changes).
function valoresWebhook(req) {
  // Lote A: entry/changes malformados (nao-lista, null) sao ignorados
  // item a item, sem derrubar os demais eventos do mesmo lote.
  const valores = [];
  const entries = (req.body && Array.isArray(req.body.entry)) ? req.body.entry : [];
  for (const entry of entries) {
    const changes = (entry && Array.isArray(entry.changes)) ? entry.changes : [];
    for (const change of changes)
      if (change && change.value && typeof change.value === 'object')
        valores.push(change.value);
  }
  return valores;
}
function listaWebhook(v) { return Array.isArray(v) ? v : []; }
// Toda chamada a Meta tem tempo limite: nada fica pendurado pra sempre
// (nem o envio, nem a fila de campanha). META_TIMEOUT_MS so pra teste.
async function fetchMeta(url, opcoes, timeoutMs) {
  const limite = Number(process.env.META_TIMEOUT_MS) || timeoutMs || 20000;
  try {
    return await fetch(url, Object.assign({}, opcoes || {}, { signal: AbortSignal.timeout(limite) }));
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      const erro = new Error('A Meta demorou pra responder. O envio ficou INCERTO (pode ter chegado); não repeti pra não duplicar. Confere a conversa antes de mandar de novo.');
      erro.codigoMeta = 'timeout';
      erro.incerto = true;
      throw erro;
    }
    // Lote A: erro de rede no meio de um POST e ambiguo (a Meta pode
    // ter recebido e a resposta se perdeu): vira INCERTO, igual ao
    // timeout, pra ninguem reenviar e duplicar. GET segue erro comum.
    const metodo = String((opcoes && opcoes.method) || 'GET').toUpperCase();
    if (metodo === 'POST') {
      const erro = new Error('A conexão com a Meta caiu no meio do envio. Ficou INCERTO (pode ter chegado); não repeti pra não duplicar. Confere a conversa antes de mandar de novo.');
      erro.codigoMeta = 'rede-incerto';
      erro.incerto = true;
      erro.causaRede = String((e && e.message) || e || '');
      throw erro;
    }
    throw e;
  }
}

// ===== LOGIN PROPRIO (cookie de sessao) =====
// O iOS nao mostra a janelinha do Basic Auth dentro do PWA instalado e a
// tela fica branca no 401. Por isso o painel tem tela de login propria com
// cookie de sessao assinado. Basic Auth continua aceito (desktop/testes).
const cryptoLogin = require('crypto');
const COOKIE_SESSAO = 'painel_sessao';
const DURACAO_SESSAO_MS = 30 * 24 * 60 * 60 * 1000;
const tentativasLogin = new Map(); // chave (ip/usuario/global) -> [timestamps de falhas]
// Sessoes revogadas (Sair derruba a sessao DAQUELE aparelho de verdade,
// mesmo se o cookie for copiado). Guardadas em memoria + tabela config
// pra sobreviver a restart. Token novo tem jti; token antigo e revogado
// pelo hash dele mesmo.
const sessoesRevogadas = new Map(); // hash -> exp
let promessaSessoesRevogadas = null;
let sessoesRevogadasCarregadas = false; // false = ainda nao sei o que foi revogado
let sessoesRevogadasSujas = false; // revogacao em memoria ainda nao gravada no banco
let proximaTentativaSessoesRevogadas = 0;
function hashSessao(v) { return cryptoLogin.createHash('sha256').update(String(v)).digest('hex'); }
function podarSessoesRevogadas() {
  const agora = Date.now();
  for (const [h, exp] of sessoesRevogadas) if (!exp || exp < agora) sessoesRevogadas.delete(h);
  // Teto alto e so com token VALIDO entrando (ver revogarSessaoAtual):
  // logout forjado nao enche a lista nem expulsa revogacao de verdade.
  while (sessoesRevogadas.size > 5000)
    sessoesRevogadas.delete(sessoesRevogadas.keys().next().value);
}
async function persistirSessoesRevogadas() {
  if (typeof banco === 'undefined' || !banco) { sessoesRevogadasSujas = false; return; }
  if (!sessoesRevogadasCarregadas) return; // nao sobrescreve o banco sem ter lido antes
  podarSessoesRevogadas();
  const lista = [...sessoesRevogadas.entries()].map(([h, exp]) => ({ h, exp }));
  await garantirTabelaConfig();
  await banco.query("INSERT INTO config (chave, valor) VALUES ('sessoesRevogadas',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1",
    [JSON.stringify(lista)]);
  sessoesRevogadasSujas = false;
}
function garantirSessoesRevogadas() {
  if (sessoesRevogadasCarregadas && !sessoesRevogadasSujas) return Promise.resolve(true);
  if (promessaSessoesRevogadas) return promessaSessoesRevogadas;
  if (Date.now() < proximaTentativaSessoesRevogadas) return Promise.resolve(false);
  promessaSessoesRevogadas = (async () => {
    try {
      if (typeof banco === 'undefined' || !banco) {
        sessoesRevogadasCarregadas = true; // sem banco, vale a memoria
        return true;
      }
      await garantirTabelaConfig();
      const r = await banco.query("SELECT valor FROM config WHERE chave = 'sessoesRevogadas'");
      const lista = r.rows.length ? JSON.parse(r.rows[0].valor) : [];
      // Mescla (nunca apaga): revogacao feita neste processo continua valendo.
      for (const item of lista) if (item && item.h && item.exp > Date.now())
        sessoesRevogadas.set(item.h, item.exp);
      sessoesRevogadasCarregadas = true;
      podarSessoesRevogadas();
      if (sessoesRevogadasSujas) await persistirSessoesRevogadas();
      return true;
    } catch (e) {
      // Falha de leitura NAO vira "nenhuma revogada": tenta reler depois
      // e, ate la, cookie de sessao nao autentica (fail-closed).
      proximaTentativaSessoesRevogadas = Date.now() + 30000;
      console.log('erro carregando sessoes revogadas, relendo em 30s', e.message);
      setTimeout(() => garantirSessoesRevogadas(), 31000).unref?.();
      return false;
    } finally { promessaSessoesRevogadas = null; }
  })();
  return promessaSessoesRevogadas;
}
function tokenSessaoDoPedido(req) {
  const bruto = (req.headers && req.headers.cookie) || '';
  for (const parte of bruto.split(';')) {
    const i = parte.indexOf('=');
    if (i > 0 && parte.slice(0, i).trim() === COOKIE_SESSAO) return parte.slice(i + 1).trim();
  }
  return '';
}
// So token com assinatura valida, do Guaraci e ainda nao vencido pode ser
// revogado. Logout forjado (sem login, token inventado) nao grava nada.
function dadosTokenSessaoValido(token) {
  try {
    if (!token) return null;
    const ponto = token.lastIndexOf('.');
    if (ponto < 1) return null;
    const payload = token.slice(0, ponto), assinatura = token.slice(ponto + 1);
    const segredo = segredoSessao();
    if (!segredo) return null;
    const esperada = cryptoLogin.createHmac('sha256', segredo).update(payload).digest('base64url');
    const a = Buffer.from(assinatura), b = Buffer.from(esperada);
    if (a.length !== b.length || !cryptoLogin.timingSafeEqual(a, b)) return null;
    const dados = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!dados || dados.op !== 'Guaraci Mariano') return null;
    if (!dados.exp || dados.exp < Date.now()) return null;
    return dados;
  } catch (e) { return null; }
}
async function revogarSessaoAtual(req) {
  try {
    const token = tokenSessaoDoPedido(req);
    const dados = dadosTokenSessaoValido(token);
    if (!dados) return; // forjado/vencido: nada a revogar, nada gravado
    await garantirSessoesRevogadas();
    sessoesRevogadas.set(hashSessao(dados.jti || token), dados.exp);
    sessoesRevogadasSujas = true;
    podarSessoesRevogadas();
    try { await persistirSessoesRevogadas(); }
    catch (e) {
      console.log('erro gravando sessao revogada, tentando de novo em 30s', e.message);
      proximaTentativaSessoesRevogadas = 0;
      setTimeout(() => garantirSessoesRevogadas(), 30000).unref?.();
    }
  } catch (e) { console.log('erro revogando sessao', e.message); }
}

function igualSeguro(a, b) {
  const ha = cryptoLogin.createHash('sha256').update(String(a == null ? '' : a)).digest();
  const hb = cryptoLogin.createHash('sha256').update(String(b == null ? '' : b)).digest();
  return cryptoLogin.timingSafeEqual(ha, hb);
}
function operadorPorCredenciais(usuario, senha) {
  // Operador unico (pedido do Guaraci em 2026-12-30): so o Guaraci entra.
  // O segundo login (PANEL_USER2/PANEL_PASSWORD2) NAO autentica mais,
  // mesmo com as variaveis presentes no servidor (elas nao sao alteradas).
  if (process.env.PANEL_USER && process.env.PANEL_PASSWORD &&
      igualSeguro(usuario, process.env.PANEL_USER) && igualSeguro(senha, process.env.PANEL_PASSWORD))
    return 'Guaraci Mariano';
  return null;
}
let avisoSemSegredoSessao = false;
function segredoSessao() {
  // Sem nenhum segredo de verdade no servidor, o segredo seria derivavel
  // de strings conhecidas e qualquer um forjaria a sessao: fail-closed.
  if (!process.env.SESSION_SECRET && !process.env.APP_SECRET && !process.env.PANEL_PASSWORD) {
    if (!avisoSemSegredoSessao) {
      avisoSemSegredoSessao = true;
      console.log('AVISO: sem SESSION_SECRET/APP_SECRET/PANEL_PASSWORD no servidor - sessao por cookie recusada por seguranca. Configure PANEL_PASSWORD (e o login) no Render.');
    }
    return null;
  }
  // Derivado das credenciais do servidor: trocar a senha invalida as sessoes.
  return cryptoLogin.createHash('sha256').update([
    'painel-sessao-v1',
    process.env.SESSION_SECRET || '',
    process.env.APP_SECRET || '',
    process.env.PANEL_USER || '', process.env.PANEL_PASSWORD || '',
    process.env.PANEL_USER2 || '', process.env.PANEL_PASSWORD2 || ''
  ].join('\n')).digest();
}
function criarTokenSessao(operador) {
  const segredo = segredoSessao();
  if (!segredo) throw new Error('sem segredo de sessao configurado no servidor');
  const payload = Buffer.from(JSON.stringify({ op: operador, exp: Date.now() + DURACAO_SESSAO_MS, jti: cryptoLogin.randomBytes(16).toString('hex') })).toString('base64url');
  const assinatura = cryptoLogin.createHmac('sha256', segredo).update(payload).digest('base64url');
  return payload + '.' + assinatura;
}
function operadorDaSessao(req) {
  try {
    const token = tokenSessaoDoPedido(req);
    if (!token) return null;
    // Depois de restart, ate ler as revogadas do banco o cookie nao vale
    // (senao sessao revogada ressuscitava na janela da carga). Basic e
    // login novo seguem funcionando; o cookie volta a valer sozinho.
    if (typeof banco !== 'undefined' && banco && !sessoesRevogadasCarregadas) {
      garantirSessoesRevogadas();
      return null;
    }
    const dados = dadosTokenSessaoValido(token);
    if (!dados) return null;
    if (sessoesRevogadas.has(hashSessao(dados.jti || token))) return null; // saiu neste aparelho
    return dados.op;
  } catch (e) { return null; }
}
// Trava de login: IP e IP+usuario sao trava DURA (aquele IP para).
// Usuario e global sao trava MOLE: servem pra atrasar forca bruta
// distribuida, mas NUNCA trancam o Guaraci com a senha certa vindo de
// um IP limpo (antes, 100 falhas de qualquer um trancavam o login dele).
function chavesTravaLogin(req, usuario) {
  const ip = String(req.ip || (req.socket && req.socket.remoteAddress) || 'desconhecido').slice(0, 64);
  const usu = String(usuario || '').toLowerCase().slice(0, 80);
  return [
    { chave: 'ip:' + ip, limite: 10, dura: true },
    { chave: 'ipusuario:' + ip + '|' + usu, limite: 10, dura: true },
    { chave: 'usuario:' + usu, limite: 20, dura: false },
    { chave: 'global', limite: 100, dura: false }
  ];
}
function falhasLoginRecentes(chave) {
  const agora = Date.now();
  const falhas = (tentativasLogin.get(chave) || []).filter(t => agora - t < 15 * 60 * 1000);
  if (falhas.length) tentativasLogin.set(chave, falhas);
  else tentativasLogin.delete(chave);
  return falhas;
}
function travaLoginEstourada(req, usuario) {
  // So a trava dura bloqueia sem conferir a senha.
  for (const item of chavesTravaLogin(req, usuario))
    if (item.dura && falhasLoginRecentes(item.chave).length >= item.limite) return true;
  return false;
}
function travaLoginMoleEstourada(req, usuario) {
  for (const item of chavesTravaLogin(req, usuario))
    if (!item.dura && falhasLoginRecentes(item.chave).length >= item.limite) return true;
  return false;
}
const MAX_CHAVES_TRAVA_LOGIN = 5000;
const MAX_FALHAS_POR_CHAVE_LOGIN = 128; // acima do maior limite (global: 100)
let ultimaPodaTravasLogin = 0;
function podarTravasLoginExpiradas(agora) {
  // Expiracao SO por tempo (15 min): chave com falha recente nunca sai
  // por tamanho, entao flood de IP/usuario forjado nao expulsa a trava
  // ativa de ninguem (nem a do proprio atacante).
  if (agora - ultimaPodaTravasLogin < 30000) return;
  ultimaPodaTravasLogin = agora;
  for (const chave of [...tentativasLogin.keys()])
    if (!falhasLoginRecentes(chave).length) tentativasLogin.delete(chave);
}
function registrarFalhaLogin(req, usuario) {
  const agora = Date.now();
  if (tentativasLogin.size >= MAX_CHAVES_TRAVA_LOGIN) podarTravasLoginExpiradas(agora);
  for (const item of chavesTravaLogin(req, usuario)) {
    const jaExiste = tentativasLogin.has(item.chave);
    // Mapa cheio de travas recentes: chave NOVA nao entra (memoria com
    // teto), mas nenhuma trava ativa e apagada pra abrir espaco. A chave
    // 'global' sempre existe/atualiza, entao o flood continua contando
    // na trava mole (atraso de 2s) mesmo com IP rotativo.
    if (!jaExiste && item.chave !== 'global' &&
        tentativasLogin.size >= MAX_CHAVES_TRAVA_LOGIN) continue;
    const falhas = falhasLoginRecentes(item.chave);
    falhas.push(agora);
    // Lista com teto: guarda so as mais recentes (a contagem acima do
    // limite continua valendo, a memoria nao cresce sem fim).
    if (falhas.length > MAX_FALHAS_POR_CHAVE_LOGIN)
      falhas.splice(0, falhas.length - MAX_FALHAS_POR_CHAVE_LOGIN);
    tentativasLogin.set(item.chave, falhas);
  }
}
function limparFalhasLogin(req, usuario) {
  for (const item of chavesTravaLogin(req, usuario))
    if (item.chave !== 'global') tentativasLogin.delete(item.chave);
}
function operadorBasic(req) {
  if (req._operadorBasicChecado) return req._operadorBasic || null;
  req._operadorBasicChecado = true;
  req._operadorBasic = null;
  const cab = req.headers.authorization || '';
  if (!cab.startsWith('Basic ')) return null;
  const dec = Buffer.from(cab.slice(6), 'base64').toString();
  const i = dec.indexOf(':');
  if (i < 0) return null;
  const usuario = dec.slice(0, i);
  // Mesma trava da tela de login: forca bruta pela API/Basic tambem para.
  if (travaLoginEstourada(req, usuario)) return null;
  const operador = operadorPorCredenciais(usuario, dec.slice(i + 1));
  if (!operador) { registrarFalhaLogin(req, usuario); return null; }
  limparFalhasLogin(req, usuario);
  req._operadorBasic = operador;
  return operador;
}
function operadorAutenticado(req) {
  return operadorDaSessao(req) || operadorBasic(req);
}
function paginaLogin(erro) {
  const aviso = erro === '2'
    ? '<div class="erro">Muitas tentativas. Espera alguns minutos e tenta de novo.</div>'
    : (erro ? '<div class="erro">Usuário ou senha incorretos. Confere e tenta de novo.</div>' : '');
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Painel Guaraci — Entrar</title>
<link rel="manifest" href="/manifest.webmanifest?v=${VERSAO_PAINEL}">
<meta name="theme-color" content="#b91c1c">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Painel Guaraci">
<link rel="apple-touch-icon" href="/icon-192.png?v=${VERSAO_PAINEL}">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png?v=${VERSAO_PAINEL}">
<style>
*{box-sizing:border-box}
body{font-family:"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;margin:0;min-height:100dvh;background:#eae6df;color:#111b21;display:flex;align-items:center;justify-content:center;padding:calc(20px + env(safe-area-inset-top)) 16px calc(20px + env(safe-area-inset-bottom))}
.caixa{background:#fff;width:100%;max-width:380px;border-radius:16px;padding:32px 26px 26px;box-shadow:0 4px 24px rgba(11,20,26,.14);text-align:center}
.caixa img{width:84px;height:84px;border-radius:20px}
h1{margin:14px 0 4px;font-size:24px;color:#b91c1c}
.sub{margin:0 0 22px;color:#667781;font-size:14px}
.erro{background:#fdecea;color:#b3261e;border:1px solid #f5c6c2;border-radius:10px;padding:11px 13px;font-size:14px;margin-bottom:16px;text-align:left}
label{display:block;text-align:left;font-size:13px;font-weight:700;color:#3b4a54;margin:14px 0 6px}
input{width:100%;padding:13px 14px;font-size:16px;border:1px solid #d1d7db;border-radius:10px;font-family:inherit;background:#fff;color:#111b21}
input:focus{outline:none;border-color:#dc2626;box-shadow:0 0 0 2px #ffe4e6}
button{width:100%;margin-top:22px;padding:14px;border:0;border-radius:999px;background:#dc2626;color:#fff;font-size:16px;font-weight:700;cursor:pointer;font-family:inherit}
button:hover{background:#b91c1c}
.rodape{margin-top:18px;color:#8696a0;font-size:12px}
</style></head><body>
<main class="caixa">
<img src="/icon-192.png?v=${VERSAO_PAINEL}" alt="Painel Guaraci">
<h1>Painel Guaraci</h1>
<p class="sub">Atendimento do WhatsApp — Vivaz House</p>
${aviso}
<form method="post" action="/login">
<label for="usuario">Usuário</label>
<input id="usuario" name="usuario" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required autofocus>
<label for="senha">Senha</label>
<input id="senha" name="senha" type="password" autocomplete="current-password" required>
<button type="submit">Entrar</button>
</form>
<div class="rodape">Acesso restrito aos operadores do painel.</div>
</main>
<script>if('serviceWorker' in navigator){navigator.serviceWorker.register('/sw.js').catch(function(){})}</script>
</body></html>`;
}
app.get('/login', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (operadorAutenticado(req)) return res.redirect(302, '/');
  res.type('html').send(paginaLogin(req.query.erro));
});
app.post('/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const corpo = req.body || {};
  const usuarioTentado = corpo.usuario || corpo.user || '';
  // Trava dura (IP): nem confere. Trava mole (usuario/global): confere a
  // senha mesmo assim - senha certa entra (Guaraci nao fica trancado por
  // ataque de terceiros), senha errada espera 2s antes da resposta.
  if (travaLoginEstourada(req, usuarioTentado))
    return res.redirect(302, '/login?erro=2');
  const operador = operadorPorCredenciais(usuarioTentado, corpo.senha || corpo.password || '');
  if (!operador) {
    const mole = travaLoginMoleEstourada(req, usuarioTentado);
    registrarFalhaLogin(req, usuarioTentado);
    if (mole) await new Promise(r => setTimeout(r, 2000));
    return res.redirect(302, '/login?erro=1');
  }
  limparFalhasLogin(req, usuarioTentado);
  let token;
  try { token = criarTokenSessao(operador); }
  catch (e) { return res.redirect(302, '/login?erro=1'); }
  res.set('Set-Cookie', COOKIE_SESSAO + '=' + token +
    '; Path=/; Max-Age=' + Math.floor(DURACAO_SESSAO_MS / 1000) + '; HttpOnly; Secure; SameSite=Lax');
  res.redirect(302, '/');
});
async function sairDoPainel(req, res) {
  await revogarSessaoAtual(req); // derruba a sessao deste aparelho de verdade
  res.set('Cache-Control', 'no-store');
  res.set('Set-Cookie', COOKIE_SESSAO + '=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax');
  res.redirect(302, '/login');
}
app.get('/logout', sairDoPainel);
app.post('/logout', sairDoPainel);
// ===== FIM LOGIN PROPRIO =====


// ===== PWA: aplicativo instalável (manifest, ícones e service worker) =====
// Rotas públicas e sem dados: ficam antes da autenticação para o navegador
// conseguir buscar manifest/ícones ao instalar. O painel e as APIs seguem
// protegidos pela senha Basic normalmente.
const ICONE_192_B64 = `iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAss0lEQVR42u2deZwcV3Xvv+dWdfUyi2ZGmyWPZNmWF3mVvOHdgI0D
SYAAJs6DvICDk/fAkOTl5ZMXQpLPS4CEEAgh+MOaQAAHQgwJSXhgY4xXeZVl5EWWZHnRgvZt9unuuve+P6q6p2e6e7p7pmd6mSp9
+iOpu6q6uurce7/nd+85R/667w8sUzYp8z+heJv+vemPDd4v90k13y1VHyU1fHOl40WE7JiPP5oueRaZ9i5W+/0zO17K7l3NXtV/
92yPr8UeZnPtlY53mXabjfFX2qTCvpUaz2yMnxkbf25TUv0Vz5fxU5UBULMB1c/4q33itRs/M2z47ky/bDYXK1Xe5Fobj9Sl8UhV
e4qSildRe89dnQHNvDNqZM9de8OrrfHMbORw699SpWozbk7saYwBVfsUGtNz19rv1nvUqi/2UG4EiLCnusZjrUUcBQJiI+xpNewp
vKNuhD2z7Xkj7Gk17Ck81o2wZyZ96eyZP8KexmFPCSc4wp7699wR9jQr9kzxASLsmVkjj7Cn1bCH6pzgCHsq9z0C2Ah7Wg57pHQD
iLCnvqNOhD3NjT2F+7lS54tdENgjgtW6cBCIsKeFsGdaBIqwZy567gh7mgl7Cq3IjbCn9p5bAb6xoR8gEfa0CPaUeqZuhD0zVHss
WASJsKdlsKfUM6nCCY6wp9Te1tiZN54IexqKPYX/ciPsqb3ntmEDiLCn1bCnhAoUYc8Mem4LGFv0CyLsaQ3sqSIeIMKeaY+3Fqtt
hD0tij2UagAR9lTZewoY32KtjbCnRbGnqAFE2FO98QqC1Qab14Ai7Gk17JnUACLsqd2ArDY1jhwR9jQT9lDOB4iwpwrjtxadNaiq
zS3CnmbDnhINIMKeqoxXwPoWtKFeARkR9sw/9kxpADNfSLTw1vYIVvsEOqiKsKdFsadKBIqwp9TxJmuYOgMQYU9rYU8ZJzjCnorX
bi0maypqPxH2NDf25P256p3ghYw94Sci6IzOrwGKsKd1sSdn/CUQKMKe6UzTZHUJ/T/CnlbDHlvKB4iwZ/prN8agM7qE8UfY02rY
U6UTHGFP/vM8/pgajSrCnmbEnsID3Qh7KpumxWLSfoQ9bYI9FVWgCHsK/iVgfYPJ6oJPI+xpZezJHVxBBYoC2HN76rSfd34j7Amj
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
ngr7/X8DeOgHrK0lMgAAAABJRU5ErkJggg==`;
const ICONE_512_B64 = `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`;
app.get('/manifest.webmanifest', (req, res) => {
  // Versionado pelo ?v= da pagina e sem cache longo: nome/icone novo
  // aparece no aparelho sem precisar reinstalar o aplicativo.
  res.set('Cache-Control', 'no-cache');
  res.type('application/manifest+json').json({
    id: '/',
    name: 'Vivaz House — Painel WhatsApp',
    short_name: 'Painel Guaraci',
    description: 'Painel de atendimento do WhatsApp',
    lang: 'pt-BR',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#f4f1ea',
    theme_color: '#4a0d10',
    icons: [
      { src: '/icon-192.png?v=' + VERSAO_PAINEL, sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png?v=' + VERSAO_PAINEL, sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png?v=' + VERSAO_PAINEL, sizes: '512x512', type: 'image/png', purpose: 'maskable' }
    ]
  });
});
app.get('/icon-192.png', (req, res) => {
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('image/png').send(Buffer.from(ICONE_192_B64, 'base64'));
});
app.get('/icon-512.png', (req, res) => {
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.type('image/png').send(Buffer.from(ICONE_512_B64, 'base64'));
});
app.get('/offline.html', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.type('text/html; charset=utf-8').send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Sem internet — Painel Guaraci</title><style>body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:#f4f1ea;font-family:Arial,sans-serif;color:#111b21;padding:20px;box-sizing:border-box}.caixa{max-width:360px;text-align:center;background:#fff;border-radius:16px;padding:28px 22px;box-shadow:0 4px 18px rgba(11,20,26,.14)}h1{font-size:21px;color:#4a0d10;margin:0 0 10px}p{color:#54656f;line-height:1.55;margin:0 0 18px}button{background:#b91c1c;color:#fff;border:0;border-radius:999px;padding:13px 24px;font-size:15px;font-weight:bold;cursor:pointer;width:100%}</style></head><body><div class="caixa"><h1>📵 Sem internet agora</h1><p>O painel precisa de internet pra carregar as conversas. Confere o Wi-Fi ou os dados do celular e tenta de novo.</p><button onclick="location.reload()">Tentar de novo</button></div><script>window.addEventListener('online',function(){location.href='/'})<\/script></body></html>`);
});
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.set('Service-Worker-Allowed', '/');
  res.type('application/javascript').send(`
// versao: ${VERSAO_PAINEL}
var CACHE_OFFLINE = 'painel-offline-${VERSAO_PAINEL}';
self.addEventListener('install', function (event) {
  event.waitUntil(
    (self.caches ? caches.open(CACHE_OFFLINE)
      .then(function (cache) { return cache.add('/offline.html'); })
      .catch(function () {}) : Promise.resolve())
    .then(function () { return self.skipWaiting(); })
  );
});
self.addEventListener('activate', function (event) {
  event.waitUntil(
    (self.caches ? caches.keys().then(function (nomes) {
      return Promise.all(nomes.filter(function (n) { return n !== CACHE_OFFLINE; })
        .map(function (n) { return caches.delete(n); }));
    }).catch(function () {}) : Promise.resolve())
    .then(function () { return self.clients.claim(); })
  );
});
// Fetch SO pra navegacao sem rede: tenta a rede primeiro e, se ela
// falhar, mostra a pagina offline simples. API, midia e o resto vao
// direto pra rede sem o SW no meio (no iOS, interceptar tudo ja
// quebrou a tela). Anti-cache da pagina segue nos headers do servidor.
self.addEventListener('fetch', function (event) {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(
    fetch(event.request).catch(function () {
      return caches.match('/offline.html').then(function (resposta) {
        return resposta || new Response('Sem internet agora. Tenta de novo daqui a pouco.',
          { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      });
    })
  );
});
// Notificacao push de mensagem nova de cliente.
self.addEventListener('push', function (event) {
  var dados = {};
  try { dados = event.data ? event.data.json() : {}; } catch (e) { dados = { body: event.data ? event.data.text() : '' }; }
  var titulo = dados.title || 'Painel Guaraci';
  var opcoes = {
    body: dados.body || 'Mensagem nova no painel',
    icon: '/icon-192.png?v=${VERSAO_PAINEL}',
    badge: '/icon-192.png?v=${VERSAO_PAINEL}',
    tag: dados.tag || 'painel',
    renotify: true,
    requireInteraction: true,
    vibrate: [300, 100, 300, 100, 500],
    timestamp: Date.now(),
    data: { url: dados.url || '/', telefone: dados.telefone || '' }
  };
  event.waitUntil(self.registration.showNotification(titulo, opcoes));
});
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (janelas) {
      // Prefere a janela do painel (raiz); funil/lista negra tambem
      // escutam e abrem a conversa, mas a raiz abre sem recarregar.
      janelas.sort(function (a, b) {
        var pa = a.url === self.location.origin + '/' || a.url.indexOf(self.location.origin + '/?') === 0 ? 0 : 1;
        var pb = b.url === self.location.origin + '/' || b.url.indexOf(self.location.origin + '/?') === 0 ? 0 : 1;
        return pa - pb;
      });
      for (var i = 0; i < janelas.length; i++) {
        var j = janelas[i];
        if (j.url.indexOf(self.location.origin) === 0 && 'focus' in j) {
          // Sem navigate: recarregar a pagina apagava o rascunho da
          // conversa aberta. A pagina recebe o telefone, guarda o
          // rascunho por conversa e abre o destino na mesma tela.
          try { j.postMessage({ tipo: 'abrir-conversa-push', url: url,
            telefone: (event.notification.data && event.notification.data.telefone) || '' }); } catch (e) {}
          return j.focus();
        }
      }
      return self.clients.openWindow(url);
    })
  );
});
`);
});
// ===== FIM PWA =====
// ===== TUDO: ERROS + NOME/TEMPLATE + NOME MANUAL =====
const errosMeta = {};
const historicoErros = [];
const TRADUCAO_ERRO = {
  368:'Conta bloqueada temporariamente por spam',80007:'Meta pediu pra esperar (limite de consultas)',80008:'Meta pediu pra esperar (limite de consultas)',130429:'Limite de velocidade, manda mais devagar',
  131000:'Erro interno da Meta',131005:'Sem permissão, token ou conta',131008:'Faltou parâmetro',
  131009:'Parâmetro inválido',131016:'Meta indisponível',131021:'Não pode mandar pra você mesmo',
  131026:'Número sem WhatsApp ou inválido',131031:'CONTA RESTRITA, fatura vencida ou bloqueada',
  131042:'Problema de cobrança/fatura',131045:'Registro do número com problema',
  131047:'Fora da janela de 24h, só template',131049:'Limite de marketing nesse número',
  131051:'Tipo não suportado',131052:'Mídia não baixou',131053:'Mídia não subiu',
  131056:'Muitas mensagens pro mesmo número, spam',131057:'Conta em manutenção',
  132000:'Variáveis do template erradas',132001:'Template não existe/pausado/idioma errado',
  132005:'Texto do template longo demais',132007:'Template violou regra',132012:'Variável formato errado',
  132015:'Template pausado qualidade baixa',132016:'Template desativado',133000:'Erro ao registrar número',
  133004:'Meta fora do ar',133005:'PIN errado',133006:'Verificar número de novo',
  133008:'Muitas tentativas PIN',133009:'PIN rápido demais',133010:'Número não registrado',
  133015:'Espera pra registrar',133016:'Muitos registros',135000:'Erro genérico da Meta'
};
function registrarErro(telefone, codigo, titulo, detalhe) {
  const erro = (codigo || '') + ' ' + (TRADUCAO_ERRO[codigo] || titulo || 'Erro desconhecido') + (detalhe ? ' | ' + detalhe : '');
  errosMeta[telefone] = { status:'failed', ts:Date.now(), codigo:codigo, erro:erro };
  const chavesErros = Object.keys(errosMeta);
  if (chavesErros.length > 1000)
    for (const k of chavesErros.slice(0, chavesErros.length - 1000)) delete errosMeta[k];
  historicoErros.unshift({ telefone:telefone, codigo:codigo, erro:erro, ts:Date.now() });
  if (historicoErros.length > 500) historicoErros.pop();
  console.log('ERRO META', telefone, erro);
  return erro;
}
app.post('/webhook', (req, res, next) => {
  // Lote A: item malformado nao derruba o resto do lote.
  for (const v of valoresWebhook(req)) {
    for (const s of listaWebhook(v.statuses)) {
      try {
        if (!s || typeof s !== 'object') continue;
        const erros = listaWebhook(s.errors);
        if (erros.length) {
          for (const e of erros) {
            try { if (e && typeof e === 'object') registrarErro(s.recipient_id, e.code, e.title, (e.error_data && e.error_data.details) || e.message); }
            catch (e2) {}
          }
        } else if (s.status === 'delivered' || s.status === 'read') delete errosMeta[s.recipient_id];
      } catch (e) {}
    }
    for (const e of listaWebhook(v.errors)) {
      try { if (e && typeof e === 'object') registrarErro('conta', e.code, e.title, e.message); }
      catch (e2) {}
    }
  }
  next();
});
app.get('/api/erros-meta', (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  res.json({ atuais:errosMeta, historico:historicoErros });
});
app.post('/api/erros-meta/limpar', (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  for (const t of Object.keys(errosMeta)) delete errosMeta[t];
  res.json({ ok:true });
});
// Envio UNICO pra Meta (auditoria: antes eram 4 definicoes e a do banner
// nunca executava). Esta faz tudo: trava da lista negra, chama a Meta,
// alimenta o banner de erro E lanca o erro traduzido em portugues.
// Lote A: conferencia da lista negra separada pra audio/anexo poderem
// conferir ANTES de subir o arquivo pra Meta (antes subia primeiro e
// so bloqueava no envio). FALHA FECHADA: sem banco (ou sem conseguir
// conferir), nao envia nem sobe nada.
async function conferirListaNegra(telBruto) {
  const tel = String(telBruto || '').replace(/\D/g, '');
  if (cacheListaNegra.conjunto.has(tel) ||
      (typeof listaNegraSomenteMemoria !== 'undefined' && listaNegraSomenteMemoria.has(tel)) ||
      (typeof roboListaNegraMemoria !== 'undefined' && roboListaNegraMemoria.has(tel))) {
    console.log('LISTA NEGRA bloqueou envio', tel);
    throw new Error('🚫 Lista negra: ' + tel + ' (pediu para não receber)');
  }
  if (typeof banco === 'undefined' || !banco)
    throw new Error('Sem banco de dados agora: não consigo conferir a lista negra, então não enviei. Tenta de novo daqui a pouco.');
  try {
    await garantirListaNegra();
    const neg = await banco.query('SELECT motivo FROM lista_negra WHERE telefone=$1', [tel]);
    if (neg.rows.length) {
      cacheListaNegra.conjunto.add(tel);
      console.log('LISTA NEGRA bloqueou envio', tel, neg.rows[0].motivo);
      throw new Error('🚫 Lista negra: ' + tel + ' (' + (neg.rows[0].motivo || 'manual') + ')');
    }
  } catch (e) {
    if (String(e.message || '').includes('Lista negra')) throw e;
    console.log('lista negra: erro conferindo, envio segurado', tel, e.message);
    throw new Error('Não consegui conferir a lista negra agora (banco), então não enviei pra não mandar pra quem pediu pra sair. Tenta de novo daqui a pouco.');
  }
}
async function enviarWhats(payload) {
  const tel = String((payload && payload.to) || '').replace(/\D/g, '');
  if (!tel || tel.length < 10 || tel.length > 15)
    throw new Error('Telefone inválido pra enviar. Confere o número do cliente.');
  if (restaurandoBackup) {
    const erroRestaurando = new Error('Restauração em andamento, tente de novo daqui a pouco.');
    erroRestaurando.codigoMeta = 'restaurando';
    throw erroRestaurando;
  }
  await conferirListaNegra(tel);
  if (!PHONE_NUMBER_ID || !WHATSAPP_TOKEN)
    throw new Error('Falta configuração da Meta no servidor (número/token). Não enviei.');
  const r = await fetchMeta('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = dados.error || {};
    registrarErro(payload.to || 'conta', e.code, e.message,
      [e.error_subcode, e.error_data && e.error_data.details, e.fbtrace_id].filter(Boolean).join(' | '));
    const erro = new Error(traduzirErroMeta(e.code, e.message));
    erro.codigoMeta = e.code;
    erro.detalheMeta = String(e.message || '');
    // Lote A: 5xx sem codigo claro e ambiguo (pode ter processado):
    // incerto, pra retry nao duplicar.
    if (r.status >= 500 && !e.code) {
      erro.codigoMeta = 'rede-incerto';
      erro.incerto = true;
      erro.message = 'A Meta respondeu com erro interno (' + r.status + '). O envio ficou INCERTO (pode ter chegado); não repeti pra não duplicar. Confere a conversa antes de mandar de novo.';
    }
    throw erro;
  }
  return dados;
}
function arrumarPrimeiroNome(n) {
  n = String(n || '').trim();
  if (!n || /^\d+$/.test(n)) return 'tudo bem';
  const p = n.split(/\s+/)[0].replace(/[^\p{L}'-]/gu, '');
  return p ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : 'tudo bem';
}
let promessaNomesSalvos = null;
const cacheNomesSalvos = new Map();
function garantirNomesSalvos() {
  if (!banco) return Promise.resolve();
  if (!promessaNomesSalvos) {
    promessaNomesSalvos = banco.query('CREATE TABLE IF NOT EXISTS nomes_salvos (telefone TEXT PRIMARY KEY, nome TEXT)')
      .then(() => {}).catch(e => { promessaNomesSalvos = null; throw e; });
  }
  return promessaNomesSalvos;
}
async function nomeSalvoDe(tel) {
  if (!banco) return '';
  if (cacheNomesSalvos.has(tel)) return cacheNomesSalvos.get(tel);
  try {
    await garantirNomesSalvos();
    const r = await banco.query('SELECT nome FROM nomes_salvos WHERE telefone=$1', [tel]);
    const nome = r.rows.length ? r.rows[0].nome : '';
    cacheNomesSalvos.set(tel, nome); podarMapa(cacheNomesSalvos, 5000);
    return nome;
  } catch (e) { return ''; }
}
async function resolverNome(tel, nomeManual, nomeLista) {
  if (String(nomeManual || '').trim()) return arrumarPrimeiroNome(nomeManual);
  const salvo = await nomeSalvoDe(tel);
  if (salvo) return arrumarPrimeiroNome(salvo);
  if (String(nomeLista || '').trim()) return arrumarPrimeiroNome(nomeLista);
  const conversaNome = tel ? conversas.get(tel) : null;
  return arrumarPrimeiroNome(conversaNome ? conversaNome.nome : '');
}
function operadorDoPedido(req) {
  return operadorAutenticado(req);
}
// Validacao unica de telefone/texto no servidor (todas as rotas de envio
// usam a mesma regra da ficha/campanha: BR com DDD, com ou sem 55).
function telefoneValidadoServidor(bruto) {
  const norm = normalizarTelefoneBR(bruto);
  return norm.erro ? null : norm.telefone;
}
function textoValidadoServidor(bruto, maximo) {
  const texto = String(bruto == null ? '' : bruto);
  if (!texto.trim() || texto.length > (maximo || 4096)) return null;
  return texto;
}
app.get('/api/nomes-salvos', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  if (!banco) return res.json({});
  try {
    await garantirNomesSalvos();
    const r = await banco.query('SELECT telefone, nome FROM nomes_salvos');
    const mapa = {};
    for (const l of r.rows) { mapa[l.telefone] = l.nome; cacheNomesSalvos.set(l.telefone, l.nome); }
    podarMapa(cacheNomesSalvos, 5000);
    res.json(mapa);
  } catch (e) { res.status(400).json({ erro:e.message }); }
});
app.post('/api/nome-salvo', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  const tel = telefoneValidadoServidor(req.body.telefone);
  const nome = String(req.body.nome || '').trim().slice(0, 120);
  if (!tel || !nome) return res.status(400).json({ erro:'Telefone inválido ou faltou o nome' });
  try {
    if (banco) {
      await garantirNomesSalvos();
      await banco.query('INSERT INTO nomes_salvos (telefone,nome) VALUES ($1,$2) ON CONFLICT (telefone) DO UPDATE SET nome=$2', [tel, nome]);
    }
    cacheNomesSalvos.set(tel, nome);
    // Nao cria conversa fantasma vazia na lista so por salvar o nome.
    const conversaExistente = conversas.get(tel);
    if (conversaExistente) { conversaExistente.nome = nome; try { cacheConversas.ts = 0; } catch (e) {} }
    res.json({ ok:true, semBanco: !banco, nome:arrumarPrimeiroNome(nome) });
  } catch (e) { res.status(400).json({ erro:e.message }); }
});
// ===== MODELOS (templates) COM VARIAVEIS CERTAS =====
// Antes o painel mandava sempre 2 variaveis fixas no corpo (nome + texto da
// Mooca), sem olhar o modelo escolhido: qualquer modelo com 0, 1, 3+
// variaveis (ou variavel no cabecalho/botao) voltava o erro 132000 da Meta.
// Agora o servidor le a estrutura aprovada do modelo, monta os components
// exatos e valida o preenchimento antes de chamar a Meta.
const PRODUTO_PADRAO_MODELO = 'Apartamentos na Rua da Mooca com 1 e 2 dorms, com R$ 500,00 Reais de entrada';
const ERROS_META_AMIGAVEIS = {
  100: 'A Meta recusou algum dado do envio. Confere o modelo e as variáveis e tenta de novo.',
  190: 'O acesso à Meta expirou ou foi revogado. Precisa gerar um token novo no painel da Meta.',
  368: 'A conta foi bloqueada temporariamente pela Meta por suspeita de spam. Espera um pouco antes de enviar de novo.',
  80007: 'A Meta pediu pra esperar um pouco (limite de consultas). Aguarde alguns minutos e tente enviar de novo.',
  80008: 'A Meta pediu pra esperar um pouco (limite de consultas). Aguarde alguns minutos e tente enviar de novo.',
  130429: 'Limite de velocidade da Meta atingido. Espera alguns minutos e manda mais devagar.',
  130472: 'A Meta limitou esse envio de marketing para esse número agora. Tenta outro modelo ou espera um pouco.',
  131000: 'Erro interno da Meta. Tenta de novo em alguns minutos.',
  131005: 'Sem permissão para esse envio. Confere o token e as permissões da conta na Meta.',
  131008: 'Faltou algum dado obrigatório do modelo. Confere as variáveis e tenta de novo.',
  131009: 'Alguma variável do modelo está em formato inválido. Confere o preenchimento.',
  131016: 'A Meta está indisponível no momento. Tenta de novo em alguns minutos.',
  131021: 'Não dá para mandar mensagem para o próprio número da empresa.',
  131026: 'Esse número não tem WhatsApp ou está inválido. Confere o número do cliente.',
  131031: 'A conta está restrita pela Meta (fatura, bloqueio ou qualidade). Confere a conta no Gerenciador da Meta.',
  131042: 'Problema de cobrança na conta da Meta. Confere a forma de pagamento/fatura.',
  131045: 'O registro do número na Meta está com problema.',
  131047: 'Passou da janela de 24 horas: mensagem comum não vai mais, só modelo aprovado. Escolhe um modelo e envia.',
  131049: 'A Meta limitou mensagens de marketing para esse número por enquanto. Espera ou usa modelo de utilidade.',
  131051: 'Esse tipo de mensagem não é suportado pela Meta.',
  131052: 'A Meta não conseguiu baixar a mídia enviada.',
  131053: 'A Meta não conseguiu subir a mídia enviada.',
  131056: 'Muitas mensagens para o mesmo número em pouco tempo. Espera um pouco.',
  131057: 'A conta está em manutenção na Meta. Tenta mais tarde.',
  132000: 'As variáveis preenchidas não batem com o que esse modelo pede. Confere os campos do modelo e tenta de novo.',
  132001: 'Esse modelo não existe, não está aprovado ou o idioma está errado. Atualiza a lista de modelos e escolhe de novo.',
  132005: 'O texto montado ficou longo demais para esse modelo. Encurta as variáveis.',
  132007: 'Esse modelo violou alguma regra da Meta e não pode ser enviado assim.',
  132012: 'Alguma variável está em formato errado para esse modelo (ex.: data, valor ou link). Confere o preenchimento.',
  132015: 'Esse modelo está pausado pela Meta por qualidade baixa. Usa outro modelo.',
  132016: 'Esse modelo foi desativado pela Meta. Usa outro modelo.',
  133010: 'O número não está registrado na Meta.',
  135000: 'Erro genérico da Meta. Tenta de novo em alguns minutos.'
};
function traduzirErroMeta(codigo, mensagemOriginal) {
  const cod = Number(codigo) || 0;
  const original = String(mensagemOriginal || '').trim();
  // Ja traduzido antes (ex.: erro lancado com a frase pronta e traduzido de
  // novo na rota): devolve como esta, sem repetir a frase duas vezes.
  if (original && (/\(código \d+ da Meta\)$/.test(original) ||
      original.startsWith('A Meta recusou o envio') ||
      original.startsWith('A Meta pediu pra esperar'))) return original;
  const amigavel = ERROS_META_AMIGAVEIS[cod] || TRADUCAO_ERRO[cod];
  if (amigavel) return amigavel + (cod ? ' (código ' + cod + ' da Meta)' : '');
  return 'A Meta recusou o envio' + (cod ? ' (código ' + cod + ' da Meta)' : '') +
    (original ? '. Detalhe da Meta: ' + original : '. Tenta de novo em alguns minutos.');
}
function tokensVariaveis(texto) {
  const achados = [];
  const re = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
  let m;
  while ((m = re.exec(String(texto || ''))) !== null) if (!achados.includes(m[1])) achados.push(m[1]);
  if (achados.every(t => /^\d+$/.test(t))) {
    // Posicional: a Meta espera {{1}}..{{N}}; se faltar um numero no meio,
    // mesmo assim manda todos ate o maior, na ordem. Teto de sanidade:
    // {{99999999}} num modelo corrompido nao pode alocar lista gigante
    // e derrubar o servidor; analisarModelo marca como nao suportado.
    const maior = achados.length ? Math.max(...achados.map(Number)) : 0;
    if (maior > 100) return achados;
    return Array.from({ length: maior }, (_, i) => String(i + 1));
  }
  return achados;
}
function exemploVariavel(componente, token, indice) {
  const ex = (componente && componente.example) || {};
  const nomeados = ex.body_text_named_params || ex.header_text_named_params || [];
  const achado = nomeados.find(p => String(p.param_name) === String(token));
  if (achado) return String(achado.example || '');
  if (Array.isArray(ex.body_text) && Array.isArray(ex.body_text[0])) return String(ex.body_text[0][indice] || '');
  if (Array.isArray(ex.header_text)) return String(ex.header_text[indice] || '');
  return '';
}
function analisarModelo(m) {
  const componentes = Array.isArray(m.components) ? m.components : [];
  // Variavel posicional absurda ({{99999999}}): modelo corrompido nao
  // vira lista gigante nem envio errado; fica marcado nao suportado.
  const variavelExagerada = componentes.some(c => {
    const textos = [c && c.text, c && c.url,
      ...(((c && c.buttons) || []).map(b => b && b.url))];
    return textos.some(t => {
      const achados = String(t || '').match(/\{\{\s*(\d+)\s*\}\}/g) || [];
      return achados.some(a => Number(a.replace(/\D/g, '')) > 100);
    });
  });
  const cab = componentes.find(c => c.type === 'HEADER');
  const corpo = componentes.find(c => c.type === 'BODY');
  const rodape = componentes.find(c => c.type === 'FOOTER');
  const botoesComp = componentes.find(c => c.type === 'BUTTONS');
  const variaveis = [];
  let naoSuportado = '';
  if (cab) {
    const formato = String(cab.format || 'TEXT').toUpperCase();
    if (formato === 'TEXT') {
      tokensVariaveis(cab.text).forEach((token, i) => variaveis.push({
        chave: 'header:' + token, componente: 'header', token: token, tipo: 'text',
        rotulo: 'Cabeçalho {{' + token + '}}', exemplo: exemploVariavel(cab, token, i)
      }));
    } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(formato)) {
      const tipo = formato.toLowerCase();
      const nomeTipo = tipo === 'image' ? 'imagem' : tipo === 'video' ? 'vídeo' : 'documento';
      // A midia do cabecalho e escolhida do aparelho (upload -> media id da
      // Meta); colar link e so alternativa. A imagem de exemplo aprovada
      // (example.header_handle) NAO e usada automaticamente: e um handle
      // interno da Meta, nao uma URL publica, e o corretor precisa ver e
      // escolher a foto que vai para o cliente.
      variaveis.push({
        chave: 'header:midia', componente: 'header', token: 'midia', tipo: tipo,
        rotulo: (tipo === 'image' ? 'Foto' : tipo === 'video' ? 'Vídeo' : 'Documento') + ' do cabeçalho',
        exemplo: ''
      });
    } else if (formato === 'LOCATION') {
      naoSuportado = 'Esse modelo tem localização no cabeçalho, que o painel ainda não sabe enviar. Usa outro modelo ou envia pelo Gerenciador da Meta.';
    }
  }
  if (corpo) tokensVariaveis(corpo.text).forEach((token, i) => variaveis.push({
    chave: 'body:' + token, componente: 'body', token: token, tipo: 'text',
    rotulo: 'Texto {{' + token + '}}', exemplo: exemploVariavel(corpo, token, i)
  }));
  const botoes = (botoesComp && botoesComp.buttons) || [];
  botoes.forEach((b, i) => {
    const tipoBotao = String(b.type || '').toUpperCase();
    if (tipoBotao === 'URL') {
      tokensVariaveis(b.url).forEach(token => variaveis.push({
        chave: 'button:' + i + ':' + token, componente: 'button', token: token, tipo: 'text',
        indiceBotao: i, rotulo: 'Botão "' + (b.text || 'link') + '" — parte variável do link {{' + token + '}}',
        exemplo: Array.isArray(b.example) ? String(b.example[0] || '') : ''
      }));
    } else if (tipoBotao === 'COPY_CODE') {
      variaveis.push({
        chave: 'button:' + i + ':codigo', componente: 'button', token: 'codigo', tipo: 'coupon_code',
        indiceBotao: i, rotulo: 'Botão "' + (b.text || 'copiar código') + '" — código do cupom', exemplo: ''
      });
    } else if (tipoBotao === 'OTP' || tipoBotao === 'FLOW') {
      naoSuportado = 'Esse modelo tem botão de ' + (tipoBotao === 'OTP' ? 'código de verificação' : 'fluxo') +
        ', que o painel ainda não sabe enviar. Usa outro modelo.';
    }
  });
  if (variavelExagerada && !naoSuportado)
    naoSuportado = 'Esse modelo tem variável numerada fora do normal e o painel não sabe enviar com segurança. Usa outro modelo.';
  let texto = '';
  if (cab && cab.text) texto += cab.text + '\n\n';
  if (corpo && corpo.text) texto += corpo.text;
  if (rodape && rodape.text) texto += '\n\n' + rodape.text;
  if (botoes.length) texto += '\n\n' + botoes.map(b => '[ ' + (b.text || '') + ' ]').join('  ');
  return {
    nome: m.name, idioma: m.language, categoria: m.category, status: m.status,
    texto: texto, componentes: componentes, variaveis: variaveis, naoSuportado: naoSuportado
  };
}
// ===== CACHE PERSISTENTE DAS CONSULTAS DE GERENCIAMENTO DA META =====
// Erro 80007/80008 = limite de consultas de gerenciamento da conta
// (modelos, qualidade, midia). O cache antigo era so em memoria: a cada
// deploy/restart/dormida do Render ele zerava, a primeira abertura da
// pagina consultava a Meta de novo, batia no limite que ja estava
// estourado e o Guaraci ficava sem conseguir enviar modelo.
// Agora o cache de modelos e o de qualidade moram no BANCO (tabela
// config), junto com a tentativa e o "esperar ate" (pausa). Sobrevive a
// restart/deploy/dormida: ao subir, carrega do banco e usa sem consultar
// a Meta. Com cache guardado, mesmo vencido, a pagina abre com ele e a
// renovacao acontece em segundo plano com calma (no maximo 1 tentativa
// a cada 30 min) ou no botao manual de atualizar. Se a Meta recusar por
// limite, pausa de 30 min gravada no banco: ninguem fica tentando
// sozinho, nem depois de restart, e o aviso diz quanto esperar.
const PAUSA_LIMITE_META_MS = 30 * 60 * 1000;
const TENTATIVA_META_MS = 30 * 60 * 1000;
// Erro que nao e limite (token/rede/WABA): espera crescente com teto,
// nunca martelar a Meta de segundo em segundo.
function esperaBackoffMeta(falhas) {
  const tabela = [60, 300, 900, 1800];
  return tabela[Math.min(Math.max(1, falhas || 1), tabela.length) - 1] * 1000;
}
function bancoCacheMeta() {
  // banco e declarado mais abaixo no arquivo; antes disso, sem banco.
  try { return banco || null; } catch (e) { return null; }
}
let promessaTabelaConfig = null;
function garantirTabelaConfig() {
  const db = bancoCacheMeta();
  if (!db) return Promise.resolve(false);
  if (!promessaTabelaConfig) {
    promessaTabelaConfig = db.query('CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT)')
      .then(() => true)
      .catch(e => { promessaTabelaConfig = null; throw e; });
  }
  return promessaTabelaConfig;
}
// Chaves de cache cuja leitura persistente falhou: ate reler com sucesso,
// ninguem consulta a Meta (pausa 80008 gravada nao pode ser esquecida)
// nem sobrescreve o guardado com um cache vazio.
const cacheMetaCargaFalhou = new Set();
async function lerConfigCacheMeta(chave) {
  const db = bancoCacheMeta();
  if (!db) return null;
  try {
    await garantirTabelaConfig();
    const r = await db.query('SELECT valor FROM config WHERE chave = $1', [chave]);
    cacheMetaCargaFalhou.delete(chave);
    return r.rows.length ? JSON.parse(r.rows[0].valor) : null;
  } catch (e) {
    cacheMetaCargaFalhou.add(chave);
    console.log('erro lendo cache persistente', chave, e.message);
    throw e;
  }
}
const retryGravarCacheMeta = new Map();
async function gravarConfigCacheMeta(chave, valor) {
  const db = bancoCacheMeta();
  if (!db) return;
  if (cacheMetaCargaFalhou.has(chave)) return; // nao apaga pausa/cache guardado
  try {
    await garantirTabelaConfig();
    await db.query("INSERT INTO config (chave, valor) VALUES ($1,$2) ON CONFLICT (chave) DO UPDATE SET valor = $2",
      [chave, JSON.stringify(valor)]);
    retryGravarCacheMeta.delete(chave);
  } catch (e) {
    console.log('erro gravando cache persistente, tentando de novo em 1 min', chave, e.message);
    if (!retryGravarCacheMeta.has(chave)) {
      const timer = setTimeout(() => {
        retryGravarCacheMeta.delete(chave);
        // Regrava o estado ATUAL da memoria (pausa incluida), nao o velho.
        const atual = chave === 'cacheModelosMeta' ? cacheModelos
          : chave === 'cacheQualidadeNumero' ? cacheQualidade
          : chave === 'pausaMidiaMeta' ? { pausaAte: pausaMidiaMetaAte } : valor;
        gravarConfigCacheMeta(chave, atual).catch(() => {});
      }, 60000);
      if (timer.unref) timer.unref();
      retryGravarCacheMeta.set(chave, timer);
    }
  }
}
function mensagemEsperaMeta(pausaAte, codigo) {
  const faltamMin = Math.max(1, Math.ceil((pausaAte - Date.now()) / 60000));
  let hora = '';
  try {
    hora = new Date(pausaAte).toLocaleTimeString('pt-BR',
      { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  } catch (e) {}
  return 'A Meta pediu pra esperar um pouco (limite de consultas, código ' +
    (codigo || 80008) + '). Tenta de novo em uns ' + faltamMin + ' min' +
    (hora ? ' (por volta das ' + hora + ')' : '') + '.';
}
let cacheModelos = { ts: 0, lista: [], tentativa: 0, pausaAte: 0, erro: '', falhas: 0, aguardarAte: 0 };
let buscaModelosEmAndamento = null;
let promessaCacheModelos = null;
let avisoModelosMeta = null; // { texto, ts } pro botao de atualizar avisar sem travar
const CACHE_MODELOS_MS = 45 * 60 * 1000; // modelos mudam pouco: 45 min
function garantirCacheModelosPersistente() {
  if (!promessaCacheModelos) {
    promessaCacheModelos = (async () => {
      const guardado = await lerConfigCacheMeta('cacheModelosMeta');
      if (guardado && Array.isArray(guardado.lista)) {
        // So adota o guardado se ele for mais novo que o da memoria.
        if ((guardado.ts || 0) >= (cacheModelos.ts || 0) || !cacheModelos.lista.length)
          cacheModelos = {
            ts: guardado.ts || 0, lista: guardado.lista,
            tentativa: guardado.tentativa || 0,
            pausaAte: guardado.pausaAte || 0, erro: guardado.erro || '',
            falhas: guardado.falhas || 0, aguardarAte: guardado.aguardarAte || 0,
            truncado: !!guardado.truncado
          };
      }
    })().then(() => agendarRecuperacaoModelos())
      .catch(e => {
        promessaCacheModelos = null;
        console.log('erro carregando cache de modelos, relendo em 1 min', e.message);
        setTimeout(() => garantirCacheModelosPersistente(), 60000).unref?.();
      });
  }
  return promessaCacheModelos;
}
async function persistirCacheModelos() {
  await gravarConfigCacheMeta('cacheModelosMeta', cacheModelos);
}
async function consultarModelosMeta() {
  if (buscaModelosEmAndamento) return buscaModelosEmAndamento;
  buscaModelosEmAndamento = (async () => {
    cacheModelos.tentativa = Date.now();
    await persistirCacheModelos();
    try {
      let url = 'https://graph.facebook.com/v21.0/' + process.env.WABA_ID +
        '/message_templates?fields=name,language,status,category,components&limit=100';
      const todos = [];
      // Pagina ate acabar (teto alto de seguranca 50 paginas = 5.000):
      // antes parava em 500 modelos em silencio. Se ainda sobrar pagina
      // no teto, avisa em vez de fingir que a lista esta completa.
      const urlsVistas = new Set();
      let truncado = false;
      for (let pagina = 0; pagina < 50 && url; pagina++) {
        if (urlsVistas.has(url)) { truncado = true; break; }
        urlsVistas.add(url);
        const r = await fetchMeta(url, { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } }, 15000);
        const dados = await r.json().catch(() => ({}));
        if (!r.ok) {
          const e = dados.error || {};
          const erro = new Error(traduzirErroMeta(e.code, e.message));
          erro.codigoMeta = e.code;
          throw erro;
        }
        todos.push(...(dados.data || []));
        const proxima = dados.paging && dados.paging.next;
        url = proxima && String(proxima).startsWith('https://graph.facebook.com/') ? proxima : '';
        if (url && pagina === 49) truncado = true;
      }
      cacheModelos = { ts: Date.now(), lista: todos.map(analisarModelo),
        tentativa: cacheModelos.tentativa, pausaAte: 0, erro: '', falhas: 0, aguardarAte: 0,
        truncado: truncado };
      avisoModelosMeta = truncado ? { texto: 'A lista de modelos e muito grande e pode estar incompleta (' +
        todos.length + ' modelos carregados). Se faltar algum, avisa o Mestre.', ts: Date.now() } : null;
      if (truncado) console.log('AVISO: lista de modelos truncada em', todos.length, '(ainda havia pagina na Meta)');
      await persistirCacheModelos();
      return cacheModelos.lista;
    } catch (e) {
      if ([80007, 80008].includes(Number(e.codigoMeta))) {
        cacheModelos.pausaAte = Date.now() + PAUSA_LIMITE_META_MS;
        cacheModelos.erro = mensagemEsperaMeta(cacheModelos.pausaAte, e.codigoMeta);
        await persistirCacheModelos();
        avisoModelosMeta = { texto: cacheModelos.erro +
          ' Mantive os modelos que já tinha, dá pra enviar normalmente.', ts: Date.now() };
        if (cacheModelos.lista.length) return cacheModelos.lista;
        const erro = new Error(cacheModelos.erro);
        erro.codigoMeta = e.codigoMeta;
        erro.pausaAte = cacheModelos.pausaAte;
        throw erro;
      }
      cacheModelos.falhas = (cacheModelos.falhas || 0) + 1;
      cacheModelos.aguardarAte = Date.now() + esperaBackoffMeta(cacheModelos.falhas);
      cacheModelos.erro = e.message;
      await persistirCacheModelos();
      agendarRecuperacaoModelos();
      // Com modelo em cache, envio/abertura segue usando o cache.
      if (cacheModelos.lista.length) {
        avisoModelosMeta = { texto: 'Não consegui atualizar os modelos agora (' +
          e.message + '). Mantive os que já tinha, dá pra enviar normalmente.', ts: Date.now() };
        return cacheModelos.lista;
      }
      throw e;
    } finally { buscaModelosEmAndamento = null; }
  })();
  return buscaModelosEmAndamento;
}
function estadoModelosMeta() {
  return { vazio: !cacheModelos.lista.length,
    pausaAte: Math.max(cacheModelos.pausaAte || 0, cacheModelos.aguardarAte || 0),
    truncado: !!cacheModelos.truncado,
    erro: cacheModelos.erro || '' };
}
let timerRecuperacaoModelos = null;
// Pausa vencida e lista vazia: o servidor busca os modelos UMA vez
// sozinho e grava no cache do banco, sem o Guaraci precisar clicar.
// A tela aberta percebe na proxima conferida e a lista enche sozinha.
function agendarRecuperacaoModelos() {
  if (timerRecuperacaoModelos) { clearTimeout(timerRecuperacaoModelos); timerRecuperacaoModelos = null; }
  if (cacheModelos.lista.length || !process.env.WABA_ID) return;
  const liberarEm = Math.max(cacheModelos.pausaAte || 0, cacheModelos.aguardarAte || 0);
  const espera = liberarEm > Date.now() ? liberarEm - Date.now() + 1000 : 60000;
  timerRecuperacaoModelos = setTimeout(() => {
    timerRecuperacaoModelos = null;
    if (!cacheModelos.lista.length && Date.now() >= liberarEm)
      consultarModelosMeta().catch(() => {}).finally(() => agendarRecuperacaoModelos());
    else agendarRecuperacaoModelos();
  }, Math.min(espera, 2147483647));
  if (timerRecuperacaoModelos.unref) timerRecuperacaoModelos.unref();
}
async function buscarModelosMeta(forcar) {
  await garantirCacheModelosPersistente();
  const agora = Date.now();
  if (cacheMetaCargaFalhou.has('cacheModelosMeta')) {
    // Nao sei se ha pausa 80008 gravada: nao consulto a Meta ate reler.
    if (cacheModelos.lista.length && !forcar) return cacheModelos.lista;
    const erro = new Error('Não consegui reler o cache de modelos do banco agora. Espera 1 minuto e tenta de novo (não consultei a Meta pra não estourar o limite).');
    erro.codigoMeta = 'backoff'; erro.pausaAte = agora + 60000;
    throw erro;
  }
  const temCache = cacheModelos.lista.length > 0;
  if (temCache && !forcar) {
    // Abertura da pagina/envio: usa o cache guardado, mesmo vencido, sem
    // consultar a Meta. Vencido, renova em segundo plano com calma: no
    // maximo uma tentativa a cada 30 min e nunca durante a pausa.
    if (agora - cacheModelos.ts >= CACHE_MODELOS_MS &&
        agora >= cacheModelos.pausaAte && agora >= (cacheModelos.aguardarAte || 0) &&
        agora - cacheModelos.tentativa >= TENTATIVA_META_MS &&
        process.env.WABA_ID)
      consultarModelosMeta().catch(() => {});
    return cacheModelos.lista;
  }
  // Meta pediu pra esperar (80007/80008): nem o botao manual consulta de
  // novo durante a pausa. Com cache, mantem e avisa; sem cache, diz
  // quanto esperar. A pausa esta gravada no banco (sobrevive a restart).
  const aguardarModelosAte = Math.max(cacheModelos.pausaAte || 0, cacheModelos.aguardarAte || 0);
  if (agora < aguardarModelosAte) {
    const texto = agora < cacheModelos.pausaAte
      ? mensagemEsperaMeta(cacheModelos.pausaAte, 80008)
      : 'Não consegui conferir os modelos agora (' + (cacheModelos.erro || 'erro na Meta') +
        '). Tenta de novo em uns ' + Math.max(1, Math.ceil((aguardarModelosAte - agora) / 60000)) + ' min.';
    if (temCache) {
      avisoModelosMeta = { texto: texto +
        ' Mantive os modelos que já tinha, dá pra enviar normalmente.', ts: agora };
      return cacheModelos.lista;
    }
    const erro = new Error(texto);
    erro.codigoMeta = agora < cacheModelos.pausaAte ? 80008 : 'backoff';
    erro.pausaAte = aguardarModelosAte;
    agendarRecuperacaoModelos();
    throw erro;
  }
  // Atualizar manual no maximo a cada 2 min, pra nao estourar o limite.
  if (temCache && forcar && agora - cacheModelos.tentativa < 2 * 60 * 1000) {
    avisoModelosMeta = { texto: 'Acabei de conferir os modelos. Mantive a lista que já tinha.', ts: agora };
    return cacheModelos.lista;
  }
  if (!process.env.WABA_ID) {
    if (temCache) return cacheModelos.lista;
    throw new Error('Não consegui conferir os modelos: falta o WABA_ID no Render.');
  }
  return consultarModelosMeta();
}
function acharModelo(lista, nome, idioma) {
  const candidatos = (lista || []).filter(m => m.nome === nome);
  if (!candidatos.length) return null;
  if (idioma) {
    const exato = candidatos.find(m => m.idioma === idioma);
    if (exato) return exato;
  }
  return candidatos.find(m => m.status === 'APPROVED' && m.idioma === 'pt_BR') ||
    candidatos.find(m => m.status === 'APPROVED') ||
    candidatos.find(m => m.idioma === 'pt_BR') || candidatos[0];
}
function normalizarValoresModelo(corpoReq, info, nome, produto) {
  const bruto = corpoReq.variaveis != null ? corpoReq.variaveis
    : (corpoReq.parametros != null ? corpoReq.parametros : corpoReq.valores);
  const explicito = bruto != null && typeof bruto === 'object';
  const valores = {};
  if (Array.isArray(bruto)) {
    const tokensCorpo = info.variaveis.filter(v => v.componente === 'body');
    bruto.forEach((v, i) => { if (tokensCorpo[i]) valores[tokensCorpo[i].chave] = String(v == null ? '' : v); });
  } else if (explicito) {
    for (const [chave, v] of Object.entries(bruto)) valores[chave] = String(v == null ? '' : v);
  }
  // Compatibilidade com o formato antigo {telefone, modelo, nome?, produto?}:
  // {{1}} do texto continua sendo o nome do cliente e, num modelo de 2
  // variaveis sem preenchimento explicito, {{2}} continua o produto padrao.
  const tokensCorpo = info.variaveis.filter(v => v.componente === 'body');
  if (tokensCorpo.length && valores[tokensCorpo[0].chave] === undefined) valores[tokensCorpo[0].chave] = nome;
  if (!explicito && tokensCorpo.length === 2 && valores[tokensCorpo[1].chave] === undefined)
    valores[tokensCorpo[1].chave] = produto;
  for (const chave of Object.keys(valores)) {
    valores[chave] = valores[chave].trim()
      .replace(/\{\{\s*nome\s*\}\}/gi, nome)
      .replace(/\{\{\s*produto\s*\}\}/gi, produto);
  }
  return valores;
}
function parametroTextoModelo(token, valor) {
  const p = { type: 'text', text: valor };
  if (!/^\d+$/.test(String(token))) p.parameter_name = String(token);
  return p;
}
function substituirVariaveis(texto, valores, prefixo) {
  return String(texto || '').replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (inteiro, token) => {
    const v = valores[prefixo + ':' + token];
    return v ? v : inteiro;
  });
}
function montarComponentesModelo(info, valores) {
  if (info.naoSuportado) {
    const erro = new Error(info.naoSuportado);
    erro.status = 400;
    throw erro;
  }
  const faltando = info.variaveis.filter(v => !String(valores[v.chave] || '').trim());
  const components = [];
  const cab = info.componentes.find(c => c.type === 'HEADER');
  if (cab) {
    const formato = String(cab.format || 'TEXT').toUpperCase();
    if (formato === 'TEXT') {
      const tokens = tokensVariaveis(cab.text);
      if (tokens.length) components.push({
        type: 'header',
        parameters: tokens.map(t => parametroTextoModelo(t, String(valores['header:' + t] || '').trim()))
      });
    } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(formato)) {
      const tipo = formato.toLowerCase();
      const valor = String(valores['header:midia'] || '').trim();
      if (valor) {
        // 'id:123' = foto escolhida do aparelho e ja subida pra Meta;
        // 'https://...' = link colado; outro texto = id cru (compatibilidade).
        const midia = /^https?:\/\//i.test(valor) ? { link: valor }
          : { id: valor.replace(/^id:/i, '') };
        if (tipo === 'document')
          midia.filename = String(valores['header:midia:nome'] || '').trim() ||
            (midia.link ? valor.split('/').pop().split('?')[0] : '') || 'documento.pdf';
        components.push({ type: 'header', parameters: [{ type: tipo, [tipo]: midia }] });
      }
    }
  }
  const corpo = info.componentes.find(c => c.type === 'BODY');
  if (corpo) {
    const tokens = tokensVariaveis(corpo.text);
    if (tokens.length) components.push({
      type: 'body',
      parameters: tokens.map(t => parametroTextoModelo(t, String(valores['body:' + t] || '').trim()))
    });
  }
  const botoesComp = info.componentes.find(c => c.type === 'BUTTONS');
  ((botoesComp && botoesComp.buttons) || []).forEach((b, i) => {
    const tipoBotao = String(b.type || '').toUpperCase();
    if (tipoBotao === 'URL') {
      const tokens = tokensVariaveis(b.url);
      if (tokens.length) components.push({
        type: 'button', sub_type: 'url', index: String(i),
        parameters: tokens.map(t => ({ type: 'text', text: String(valores['button:' + i + ':' + t] || '').trim() }))
      });
    } else if (tipoBotao === 'COPY_CODE') {
      const valor = String(valores['button:' + i + ':codigo'] || '').trim();
      if (valor) components.push({
        type: 'button', sub_type: 'copy_code', index: String(i),
        parameters: [{ type: 'coupon_code', coupon_code: valor }]
      });
    }
  });
  let textoFinal = '';
  if (cab && cab.text) textoFinal += substituirVariaveis(cab.text, valores, 'header') + '\n\n';
  if (corpo && corpo.text) textoFinal += substituirVariaveis(corpo.text, valores, 'body');
  const rodape = info.componentes.find(c => c.type === 'FOOTER');
  if (rodape && rodape.text) textoFinal += '\n\n' + rodape.text;
  return { components: components, faltando: faltando, textoFinal: textoFinal.trim() };
}
// Registro completo do modelo enviado, pra bolha na conversa mostrar o
// que o cliente recebeu: texto com variaveis preenchidas, foto/video/
// documento de cabecalho e botoes como selinhos. Guardado na propria
// mensagem (coluna modelo_info); o texto continua com o prefixo
// "[modelo: nome]" pros relatorios e busca.
function registroModeloEnviado(info, valores, montado, nomeModelo, campanhaNome) {
  const reg = { nome: nomeModelo || (info && info.nome) || '',
    texto: (montado && montado.textoFinal) || '', botoes: [], cabecalho: null,
    idioma: (info && info.idioma) || null, variaveis: valores || {} };
  if (campanhaNome) reg.campanha = campanhaNome;
  if (info && Array.isArray(info.componentes)) {
    const botoesComp = info.componentes.find(c => c.type === 'BUTTONS');
    reg.botoes = ((botoesComp && botoesComp.buttons) || [])
      .map(b => String((b && b.text) || '')).filter(Boolean);
    const cab = info.componentes.find(c => c.type === 'HEADER');
    const formato = cab ? String(cab.format || 'TEXT').toUpperCase() : '';
    if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(formato)) {
      const valor = String((valores && valores['header:midia']) || '').trim();
      if (valor) {
        reg.cabecalho = { tipo: formato.toLowerCase() };
        if (/^https?:\/\//i.test(valor)) reg.cabecalho.link = valor;
        else reg.cabecalho.midiaId = valor.replace(/^id:/i, '');
        const nomeArq = String((valores && valores['header:midia:nome']) || '').trim();
        if (nomeArq) reg.cabecalho.nome = nomeArq;
      }
    }
  }
  return reg;
}
// Components crus (compatibilidade avancada) validados ANTES de enviar:
// estrutura/tipos conferidos aqui, em portugues, sem gastar chamada na
// Meta com lixo (tipo inventado, parametro sem texto, link que nao e
// https, indice de botao fora do lugar, texto gigante).
function validarComponentsModelo(components) {
  if (!Array.isArray(components)) return 'Components do modelo em formato invalido.';
  if (components.length > 10) return 'Components do modelo demais (maximo 10).';
  const tiposParametro = ['text', 'image', 'video', 'document', 'audio',
    'currency', 'date_time', 'coupon_code', 'payload'];
  for (const comp of components) {
    if (!comp || typeof comp !== 'object' || Array.isArray(comp))
      return 'Componente do modelo invalido.';
    const tipo = String(comp.type || '').toLowerCase();
    if (!['header', 'body', 'footer', 'button'].includes(tipo))
      return 'Tipo de componente do modelo nao reconhecido: ' + String(comp.type || '(vazio)') + '.';
    if (tipo === 'button') {
      if (!['url', 'quick_reply', 'copy_code', 'otp', 'flow'].includes(String(comp.sub_type || '').toLowerCase()))
        return 'Botao do modelo sem sub_type valido (url, quick_reply ou copy_code).';
      if (!/^\d{1,2}$/.test(String(comp.index == null ? '' : comp.index)))
        return 'Botao do modelo sem indice (index) valido.';
    }
    const parametros = comp.parameters == null ? [] : comp.parameters;
    if (!Array.isArray(parametros) || parametros.length > 20)
      return 'Parametros do componente ' + tipo + ' invalidos (maximo 20).';
    for (const par of parametros) {
      if (!par || typeof par !== 'object' || Array.isArray(par))
        return 'Parametro do modelo invalido no componente ' + tipo + '.';
      const tipoPar = String(par.type || '').toLowerCase();
      if (!tiposParametro.includes(tipoPar))
        return 'Tipo de parametro do modelo nao reconhecido: ' + String(par.type || '(vazio)') + '.';
      if (par.parameter_name != null &&
          !/^[A-Za-z0-9_]{1,60}$/.test(String(par.parameter_name)))
        return 'Nome de parametro do modelo invalido.';
      if (tipoPar === 'text') {
        if (typeof par.text !== 'string' || !par.text.trim())
          return 'Parametro de texto do modelo vazio.';
        if (par.text.length > 1000)
          return 'Parametro de texto do modelo longo demais (maximo 1000 letras).';
      } else if (['image', 'video', 'document', 'audio'].includes(tipoPar)) {
        const midia = par[tipoPar];
        if (!midia || typeof midia !== 'object' || Array.isArray(midia))
          return 'Midia do modelo (' + tipoPar + ') invalida.';
        const temId = typeof midia.id === 'string' && midia.id.trim().length > 0 && midia.id.length <= 200;
        const temLink = typeof midia.link === 'string' && /^https:\/\//i.test(midia.link) && midia.link.length <= 2048;
        if (!temId && !temLink)
          return 'Midia do modelo (' + tipoPar + ') precisa de id da Meta ou link https.';
        if (midia.filename != null && String(midia.filename).length > 200)
          return 'Nome do documento do modelo longo demais.';
      } else if (tipoPar === 'coupon_code') {
        if (typeof par.coupon_code !== 'string' || !par.coupon_code.trim() || par.coupon_code.length > 64)
          return 'Codigo do cupom do modelo invalido.';
      } else if (tipoPar === 'payload') {
        if (typeof par.payload !== 'string' || par.payload.length > 256)
          return 'Payload do botao do modelo invalido.';
      } else if (tipoPar === 'currency') {
        const moeda = par.currency;
        if (!moeda || typeof moeda !== 'object' ||
            !/^[A-Z]{3}$/.test(String(moeda.code || '')) ||
            !Number.isFinite(Number(moeda.amount_1000)))
          return 'Parametro de moeda do modelo invalido.';
      } else if (tipoPar === 'date_time') {
        const quando = par.date_time;
        if (!quando || typeof quando !== 'object' ||
            typeof quando.fallback_value !== 'string' || !quando.fallback_value.trim())
          return 'Parametro de data do modelo invalido.';
      }
    }
  }
  return null;
}
function erroEnvioModelo(e) {
  if (e && e.codigoMeta) return traduzirErroMeta(e.codigoMeta, e.message);
  const msg = String((e && e.message) || e || '');
  const achado = msg.match(/\(#(\d+)\)/) || msg.match(/^(\d{3,6})\b/);
  if (achado && ERROS_META_AMIGAVEIS[Number(achado[1])]) return traduzirErroMeta(Number(achado[1]), msg);
  return msg || 'Erro ao enviar o modelo. Tenta de novo.';
}
// ===== VALIDACAO DE ARQUIVO PELO CONTEUDO (magic bytes) =====
// Content-Type vem do navegador e pode mentir (foto declarada com
// executavel/HTML dentro). Antes de subir pra Meta, confere a assinatura
// real dos tipos principais aceitos. Familias ambiguas por natureza
// (Office antigo .doc/.xls/.ppt = mesmo OLE; MP4/3GPP/M4A = mesmo
// container ftyp) aceitam o mime declarado DENTRO da familia detectada;
// fora da familia, recusa em portugues sem gastar upload.
function detectarFamiliaArquivo(buf) {
  if (!buf || !buf.length) return null;
  const comeca = bytes => bytes.every((b, i) => buf[i] === b);
  const textoEm = (ini, fim) => buf.slice(ini, fim).toString('latin1');
  const contemBytes = (bytes, limite) => {
    const fim = Math.min(buf.length, limite || buf.length);
    for (let i = 0; i + bytes.length <= fim; i++)
      if (bytes.every((b, j) => buf[i + j] === b)) return true;
    return false;
  };
  // Alem do comeco: fim/estrutura conferidos quando viavel, pra arquivo
  // so com a cabecalho colado (ou truncado) nao passar como valido.
  if (comeca([0xFF, 0xD8, 0xFF])) {
    // JPEG de verdade: marcador de inicio de imagem (SOF/SOS) e EOI no fim.
    const temQuadro = contemBytes([0xFF, 0xC0]) || contemBytes([0xFF, 0xC2]) ||
      contemBytes([0xFF, 0xDA]);
    const fimUtil = buf.length - 1;
    let ultimo = fimUtil;
    while (ultimo > 1 && (buf[ultimo] === 0 || buf[ultimo] === 0x0A || buf[ultimo] === 0x0D)) ultimo--;
    const temFim = ultimo >= 1 && buf[ultimo - 1] === 0xFF && buf[ultimo] === 0xD9;
    return temQuadro && temFim && buf.length >= 64 ? 'image/jpeg' : null;
  }
  if (comeca([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) {
    // PNG: IHDR logo apos a assinatura e IEND fechando o arquivo.
    const temIhdr = textoEm(12, 16) === 'IHDR';
    const temIend = buf.length >= 12 &&
      textoEm(buf.length - 8, buf.length - 4) === 'IEND';
    return temIhdr && temIend ? 'image/png' : null;
  }
  if (textoEm(0, 4) === 'RIFF' && textoEm(8, 12) === 'WEBP') {
    const tamanhoDeclarado = buf.length >= 8 ? buf.readUInt32LE(4) + 8 : 0;
    const temChunk = ['VP8 ', 'VP8L', 'VP8X'].includes(textoEm(12, 16));
    return temChunk && Math.abs(tamanhoDeclarado - buf.length) <= 1 ? 'image/webp' : null;
  }
  if (textoEm(0, 5) === '%PDF-') {
    const versaoOk = /^%PDF-\d\.\d/.test(textoEm(0, 8));
    const rabo = buf.slice(Math.max(0, buf.length - 2048)).toString('latin1');
    return versaoOk && rabo.includes('%%EOF') ? 'application/pdf' : null;
  }
  if (comeca([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]))
    return buf.length >= 512 && buf.length % 512 === 0 ? 'office-antigo' : null;
  if (comeca([0x50, 0x4B, 0x03, 0x04]) || comeca([0x50, 0x4B, 0x05, 0x06])) {
    // Office novo (.docx/.xlsx/.pptx) e ZIP com [Content_Types].xml e a
    // pasta do aplicativo; os nomes internos vao em texto puro no ZIP.
    const amostra = buf.slice(0, Math.min(buf.length, 1024 * 1024)).toString('latin1');
    // ZIP/Office de verdade fecha com o registro final (PK\x05\x06).
    const raboZip = buf.slice(Math.max(0, buf.length - 65557));
    let temFimZip = false;
    for (let i = 0; i + 4 <= raboZip.length; i++)
      if (raboZip[i] === 0x50 && raboZip[i + 1] === 0x4B && raboZip[i + 2] === 0x05 && raboZip[i + 3] === 0x06) temFimZip = true;
    if (!temFimZip) return null;
    if (!amostra.includes('[Content_Types].xml')) return 'zip';
    if (amostra.includes('word/')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (amostra.includes('xl/')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (amostra.includes('ppt/')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    return 'zip';
  }
  if (textoEm(0, 4) === 'OggS') {
    const temOpus = buf.slice(0, 256).toString('latin1').includes('OpusHead');
    if (!temOpus) return 'ogg-sem-opus';
    // Mais de uma pagina OggS (cabecalho + audio), nao so a cabeca colada.
    const amostraOgg = buf.slice(0, Math.min(buf.length, 262144)).toString('latin1');
    const paginas = amostraOgg.split('OggS').length - 1;
    return paginas >= 2 && buf.length >= 256 ? 'audio/ogg' : null;
  }
  if (textoEm(0, 6) === '#!AMR\n' || textoEm(0, 9) === '#!AMR-WB\n')
    return buf.length >= 32 ? 'audio/amr' : null;
  if (textoEm(0, 3) === 'ID3' ||
      (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0 && (buf[1] & 0x06) !== 0 &&
       [0xFB, 0xF3, 0xF2].includes(buf[1]))) {
    if (buf.length < 128) return null;
    if (textoEm(0, 3) === 'ID3') {
      // Tamanho syncsafe do ID3 precisa caber e sobrar audio depois.
      const tamanhoId3 = 10 + ((buf[6] & 0x7F) << 21 | (buf[7] & 0x7F) << 14 |
        (buf[8] & 0x7F) << 7 | (buf[9] & 0x7F));
      return tamanhoId3 < buf.length ? 'audio/mpeg' : null;
    }
    return 'audio/mpeg';
  }
  if (buf[0] === 0xFF && (buf[1] === 0xF1 || buf[1] === 0xF9)) {
    // ADTS: tamanho do quadro declarado cabe no arquivo e ha mais de um.
    if (buf.length < 32) return null;
    const tamanhoQuadro = ((buf[3] & 0x03) << 11) | (buf[4] << 3) | ((buf[5] & 0xE0) >> 5);
    return tamanhoQuadro >= 7 && tamanhoQuadro < buf.length ? 'audio/aac' : null;
  }
  if (buf.length >= 12 && textoEm(4, 8) === 'ftyp') {
    const marca = textoEm(8, 12);
    const tamanhoCaixa = buf.readUInt32BE(0);
    const caixaOk = tamanhoCaixa >= 8 && tamanhoCaixa <= buf.length;
    if (!caixaOk) return null;
    // Container de verdade tem moov/mdat (nao so o ftyp colado).
    const amostraFtyp = buf.slice(0, Math.min(buf.length, 1024 * 1024)).toString('latin1');
    const temConteudo = amostraFtyp.includes('moov') || amostraFtyp.includes('mdat') ||
      buf.slice(Math.max(0, buf.length - 262144)).toString('latin1').includes('moov');
    if (!temConteudo) return null;
    if (/^3g/.test(marca)) return 'video/3gpp';
    if (/^M4[AB]/.test(marca)) return 'audio/mp4';
    if (/^(isom|iso2|iso3|iso4|iso5|iso6|avc1|mp41|mp42|mp4v|M4V |dash|MSNV)/.test(marca))
      return 'video/mp4';
    return 'ftyp'; // container MP4 de marca desconhecida: familia abaixo
  }
  // Texto puro: sem NUL, UTF-8 valido e sem cara de HTML/XML/script.
  if (!buf.includes(0)) {
    try {
      const texto = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      const inicio = texto.replace(/^\uFEFF/, '').trimStart().toLowerCase();
      if (!inicio.startsWith('<')) return 'text/plain';
    } catch (e) { /* nao e texto UTF-8 */ }
  }
  return null;
}
const FAMILIAS_ARQUIVO = {
  'office-antigo': ['application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint'],
  'ftyp': ['video/mp4', 'video/3gpp', 'audio/mp4']
};
// Devolve {ok, mime} (mime canonico pra subir) ou {ok:false, detectado}.
function validarArquivoDeclarado(buf, mimeDeclarado) {
  const detectado = detectarFamiliaArquivo(buf);
  if (detectado === mimeDeclarado) return { ok: true, mime: mimeDeclarado, detectado };
  if (detectado && (FAMILIAS_ARQUIVO[detectado] || []).includes(mimeDeclarado))
    return { ok: true, mime: mimeDeclarado, detectado };
  return { ok: false, detectado: detectado };
}
function erroArquivoNaoConfere(nomeArquivo) {
  return 'O conteúdo desse arquivo não confere com o tipo dele' +
    (nomeArquivo ? ' (' + String(nomeArquivo).slice(0, 80) + ')' : '') +
    '. Ele pode estar renomeado ou corrompido. Escolhe o arquivo original e tenta de novo.';
}
// Upload da foto/video/documento do cabecalho do modelo: o painel manda o
// arquivo cru (mesmo padrao de /api/arquivo), o servidor sobe pra Meta e
// devolve o media id, que o envio do modelo usa no parametro do cabecalho.
// No disparo, o upload e feito uma vez e o id e reutilizado pra todos.
// Login e conferido ANTES de ler o corpo (sem login, nem 1 byte de upload
// entra na memoria) e o limite de leitura ja e o do tipo pedido: foto
// 5 MB, video 16 MB, documento 32 MB (cabecalho de modelo nao precisa
// dos 100 MB de um documento comum da conversa).
const MIDIA_MODELO = {
  image:    { mimes: ['image/jpeg', 'image/png'], limite: 5 * 1024 * 1024,
              rotulo: 'foto', formatos: 'JPG ou PNG', limiteTexto: '5 MB' },
  video:    { mimes: ['video/mp4', 'video/3gpp'], limite: 16 * 1024 * 1024,
              rotulo: 'vídeo', formatos: 'MP4 ou 3GPP', limiteTexto: '16 MB' },
  document: { mimes: ['application/pdf', 'application/msword',
                      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                      'application/vnd.ms-excel',
                      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                      'application/vnd.ms-powerpoint',
                      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                      'text/plain'],
              limite: 32 * 1024 * 1024,
              rotulo: 'documento', formatos: 'PDF, Word, Excel, PowerPoint ou TXT', limiteTexto: '32 MB' }
};
function lerCorpoComLimite(limiteBytes, mensagemGrande) {
  return (req, res, next) => {
    express.raw({ type: '*/*', limit: limiteBytes })(req, res, err => {
      if (err) {
        const grande = err.type === 'entity.too.large' || err.status === 413;
        return res.status(grande ? 413 : 400).json({ erro: grande
          ? mensagemGrande : 'Não consegui ler o arquivo. Escolhe ele de novo.' });
      }
      next();
    });
  };
}
app.post('/api/modelo/midia', (req, res, next) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'Sem login' });
  const regra = MIDIA_MODELO[String(req.query.tipo || 'image').toLowerCase()];
  if (!regra) return res.status(400).json({ erro: 'Tipo de mídia do modelo não reconhecido.' });
  lerCorpoComLimite(regra.limite,
    'A ' + regra.rotulo + ' passou de ' + regra.limiteTexto + '. Escolhe uma menor.')(req, res, next);
}, async (req, res) => {
  const tipo = String(req.query.tipo || 'image').toLowerCase();
  const regra = MIDIA_MODELO[tipo];
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const nome = String(req.query.nome || ('modelo.' + (tipo === 'image' ? 'jpg' : tipo === 'video' ? 'mp4' : 'pdf'))).slice(0, 120);
  if (!req.body || !req.body.length)
    return res.status(400).json({ erro: 'Nenhum arquivo chegou. Escolhe a ' + regra.rotulo + ' de novo.' });
  if (!regra.mimes.includes(mime))
    return res.status(400).json({ erro: 'Esse arquivo não serve como ' + regra.rotulo + ' do modelo. Escolhe um arquivo ' + regra.formatos + '.' });
  if (!validarArquivoDeclarado(req.body, mime).ok)
    return res.status(400).json({ erro: erroArquivoNaoConfere(nome) + ' Como ' + regra.rotulo + ' do modelo, manda ' + regra.formatos + '.' });
  try {
    const id = await subirMidia(req.body, mime, nome);
    res.json({ ok: true, id: id, tipo: tipo, nome: nome });
  } catch (e) { res.status(e.status || 400).json({ erro: erroEnvioModelo(e) }); }
});
app.post('/api/modelo/previa', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  const tel = telefoneValidadoServidor(req.body.telefone) || '';
  const nome = await resolverNome(tel, req.body.nome, req.body.nomeLista);
  const produto = String(req.body.produto || PRODUTO_PADRAO_MODELO).trim();
  if (req.body.modelo) {
    try {
      const listaPrevia = await buscarModelosMeta(false);
      const info = acharModelo(listaPrevia, req.body.modelo, req.body.idioma);
      if (info && req.body.idioma && info.idioma && info.idioma !== req.body.idioma)
        return res.status(400).json({ erro: 'O modelo "' + req.body.modelo + '" não existe no idioma ' +
          req.body.idioma + ' (existe em: ' +
          [...new Set(listaPrevia.filter(m => m.nome === req.body.modelo).map(m => m.idioma))].join(', ') + ').' });
      if (info) {
        const valores = normalizarValoresModelo(req.body, info, nome, produto);
        const montado = montarComponentesModelo(info, valores);
        return res.json({
          nome: nome, produto: produto, modelo: info.nome, idioma: info.idioma,
          variaveis: info.variaveis, valores: valores,
          faltando: montado.faltando.map(v => v.rotulo),
          previa: montado.textoFinal || info.texto
        });
      }
    } catch (e) {
      return res.status(e.status || 400).json({ erro: erroEnvioModelo(e) });
    }
  }
  res.json({ nome: nome, produto: produto, variaveis: [nome, produto], previa: 'Olá ' + nome + ', ' + produto });
});
app.post('/api/modelo', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'Sem login' });
  // Disparo antigo removido de vez do servidor: sem trava de opt-out/
  // idempotencia ele duplicava envio. Massa so pela tela Campanhas.
  if (req.body && req.body.disparo)
    return res.status(410).json({ erro: 'O disparo antigo foi aposentado. Usa a tela Campanhas, que tem trava de descadastrados e não duplica.' });
  const tel = telefoneValidadoServidor(req.body.telefone);
  const nomeModelo = String(req.body.modelo || '').trim();
  if (!tel) return res.status(400).json({ erro: 'Telefone do cliente inválido. Confere o número com DDD.' });
  if (!nomeModelo || nomeModelo.length > 512 || !/^[a-z0-9_]+$/.test(nomeModelo))
    return res.status(400).json({ erro: 'Escolhe o modelo primeiro.' });
  const variaveisBrutas = req.body.variaveis || req.body.parametros || req.body.valores;
  if (variaveisBrutas && typeof variaveisBrutas === 'object' &&
      Object.values(variaveisBrutas).some(v => String(v == null ? '' : v).length > 1000))
    return res.status(400).json({ erro: 'Uma variável do modelo ficou longa demais (máximo 1000 letras).' });
  try {
    const nome = await resolverNome(tel, req.body.nome, req.body.nomeLista);
    const produto = String(req.body.produto || PRODUTO_PADRAO_MODELO).trim();
    let idioma = String(req.body.idioma || 'pt_BR');
    let components = null;
    let textoFinal = '';
    let registroModelo = null;
    if (Array.isArray(req.body.components)) {
      // Compatibilidade avancada: components prontos, mas VALIDADOS
      // (estrutura/tipos) antes de qualquer chamada na Meta.
      const problemaComponents = validarComponentsModelo(req.body.components);
      if (problemaComponents)
        return res.status(400).json({ erro: problemaComponents + ' Confere o modelo e tenta de novo.' });
      components = req.body.components;
    } else if (req.body.components != null) {
      return res.status(400).json({ erro: 'Components do modelo em formato invalido. Confere o modelo e tenta de novo.' });
    } else {
      const listaModelo = await buscarModelosMeta(false);
      const info = acharModelo(listaModelo, nomeModelo, req.body.idioma);
      if (!info) return res.status(400).json({
        erro: 'Não achei o modelo "' + nomeModelo + '" na conta da Meta. Atualiza a lista de modelos e escolhe de novo. (código 132001 da Meta)'
      });
      if (req.body.idioma && info.idioma && info.idioma !== req.body.idioma)
        return res.status(400).json({ erro: 'O modelo "' + nomeModelo + '" não existe no idioma ' +
          req.body.idioma + ' (existe em: ' +
          [...new Set(listaModelo.filter(m => m.nome === nomeModelo).map(m => m.idioma))].join(', ') +
          '). Não enviei em outro idioma sem avisar.' });
      if (info.status && info.status !== 'APPROVED') return res.status(400).json({
        erro: 'O modelo "' + nomeModelo + '" não está aprovado na Meta (status: ' + info.status + '). Escolhe outro modelo.'
      });
      idioma = info.idioma || idioma;
      const valores = normalizarValoresModelo(req.body, info, nome, produto);
      const montado = montarComponentesModelo(info, valores);
      if (montado.faltando.length) return res.status(400).json({
        erro: 'Falta preencher: ' + montado.faltando.map(v => v.rotulo).join(', ') + '. Preenche os campos do modelo e envia de novo.',
        faltando: montado.faltando.map(v => v.chave)
      });
      components = montado.components;
      textoFinal = montado.textoFinal;
      registroModelo = registroModeloEnviado(info, valores, montado, nomeModelo);
    }
    const template = { name: nomeModelo, language: { code: idioma } };
    if (components && components.length) template.components = components;
    const textoModelo = '[modelo: ' + nomeModelo + ']' + (textoFinal ? ' ' + textoFinal : ' Ola ' + nome);
    if (!registroModelo) registroModelo = { nome: nomeModelo, texto: textoFinal || ('Ola ' + nome), botoes: [], cabecalho: null };
    const idLocalModelo = idLocalDoPedido(req);
    const tsModelo = Date.now();
    let resultadoModelo;
    try {
      resultadoModelo = await chamarMetaUmaVez(tel, idLocalModelo, () =>
        enviarWhats({ messaging_product: 'whatsapp', to: tel, type: 'template', template: template }));
    } catch (e) {
      registrarEnvioOperador(tel, {
        de: 'eu', texto: textoModelo, tipo: 'template', modeloInfo: registroModelo,
        ts: tsModelo, operador: operador, wamid: null, idLocal: idLocalModelo,
        status: 'failed', erroStatus: erroEnvioModelo(e), statusTs: Date.now()
      });
      e.tsModelo = tsModelo; e.idLocalModelo = idLocalModelo;
      throw e;
    }
    const wamidModelo = (resultadoModelo && resultadoModelo.messages && resultadoModelo.messages[0] && resultadoModelo.messages[0].id) || null;
    registrarEnvioOperador(tel, {
      de: 'eu', texto: textoModelo, tipo: 'template', modeloInfo: registroModelo,
      ts: tsModelo, operador: operador, wamid: wamidModelo, idLocal: idLocalModelo,
      status: 'sent', erroStatus: null, statusTs: Date.now()
    });
    pausarRoboPorOperador(tel, operador);
    res.json({ ok: true, nome: nome, idioma: idioma, previa: textoFinal, status: 'sent', wamid: wamidModelo, ts: tsModelo, idLocal: idLocalModelo, texto: textoModelo, modeloInfo: registroModelo });
  } catch (e) { res.status(e.status || 400).json({ erro: erroEnvioModelo(e), ts: e.tsModelo || null, idLocal: e.idLocalModelo || null }); }
});
// Disparo antigo aposentado: /api/disparo e qualquer subcaminho recusam
// com 410 mandando usar Campanhas. Sem wildcard de rota ('/api/disparo/*'
// quebra no Express 5, que exige nome no curinga): middleware por prefixo
// funciona igual no Express atual e no 5.
app.use((req, res, next) => {
  if (req.path !== '/api/disparo' && !req.path.startsWith('/api/disparo/')) return next();
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'Sem login' });
  return res.status(410).json({ erro: 'O disparo antigo foi aposentado. Usa a tela Campanhas.' });
});
const SCRIPT_TUDO = '<script>' +
'var somErroTocado={};var bannerErroAssinatura="";var bannerErroVisivel="";var bannerErroTimer=null;' +
'function pararTimerBannerErro(){if(bannerErroTimer){clearTimeout(bannerErroTimer);bannerErroTimer=null}}' +
'function sumirBannerErro(apagarServidor){var el=document.getElementById("bannerErro");bannerErroVisivel="";' +
'try{if(bannerErroAssinatura)sessionStorage.setItem("bannerErroDispensado",bannerErroAssinatura)}catch(e){}' +
'if(apagarServidor)fetch("/api/erros-meta/limpar",{method:"POST"}).catch(function(){});' +
'if(!el)return;el.style.opacity="0";setTimeout(function(){if(!bannerErroVisivel&&el.parentNode)el.remove()},360)}' +
'function agendarSumicoBannerErro(assinatura){pararTimerBannerErro();' +
'bannerErroTimer=setTimeout(function(){bannerErroTimer=null;if(bannerErroVisivel===assinatura)sumirBannerErro(false)},4000)}' +
'function assinaturaErroMeta(d,tels){return tels.map(function(t){var e=d.atuais[t]||{};return t+"|"+(e.ts||"")+"|"+(e.codigo||"")}).sort().join(";")}' +
'function errosDispensados(){try{return sessionStorage.getItem("bannerErroDispensado")||""}catch(e){return ""}}' +
'window.fecharBannerErro=function(){pararTimerBannerErro();sumirBannerErro(true)};' +
'window.dispensarBannerErroLocal=function(){pararTimerBannerErro();sumirBannerErro(false)};' +
'function escBannerErro(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;")}' +
'setInterval(async function(){if(document.hidden)return;try{' +
'var d=await(await fetch("/api/erros-meta")).json();' +
'var tels=Object.keys(d.atuais||{});var el=document.getElementById("bannerErro");' +
'bannerErroAssinatura=assinaturaErroMeta(d,tels);' +
'if(!tels.length||bannerErroAssinatura===errosDispensados()){pararTimerBannerErro();bannerErroVisivel="";if(el)el.remove();}else{' +
'var erroNovoBanner=bannerErroAssinatura!==bannerErroVisivel;' +
'if(!el){el=document.createElement("div");el.id="bannerErro";' +
'el.style.cssText="position:fixed;top:0;left:0;right:0;background:#c62828;color:#fff;font-weight:bold;padding:12px;z-index:99999;font-family:Arial;font-size:15px;opacity:1;transition:opacity .35s ease";' +
'document.body.appendChild(el);}' +
'el.innerHTML="❌ ERRO META<br>"+tels.map(function(t){return escBannerErro(t)+" — "+escBannerErro(d.atuais[t].erro)}).join("<br>")+' +
'"<br><button onclick=\\"fecharBannerErro()\\" style=\\"margin-top:8px;padding:8px 14px;font-weight:bold;cursor:pointer\\">Entendi, fechar</button>";' +
'el.style.opacity="1";' +
'/* som de erro desativado a pedido do Guaraci; banner some sozinho em 4s */' +
'if(erroNovoBanner){bannerErroVisivel=bannerErroAssinatura;agendarSumicoBannerErro(bannerErroAssinatura)}' +
'}}catch(e){}},5000);' +
'</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/disparos' || req.path === '/funil')) {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_TUDO + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM TUDO =====
// ===== LISTA NEGRA COMPLETA =====
// ===== LISTA NEGRA TRAVA TUDO =====
// (enviarWhats unificada no topo: trava da lista negra + banner + traducao)
// ===== FIM LISTA NEGRA TRAVA TUDO =====
// ===== LISTA NEGRA TRAVA 2 =====
// (embrulho removido: a trava ja esta na enviarWhats unica)
// ===== FIM LISTA NEGRA TRAVA 2 =====
// ===== MENU 4 BOTOES =====
const SCRIPT_MENU4 = '<script>(function(){' +
'function criar(){' +
'var velho1=document.getElementById("btnListaNegra");if(velho1)velho1.style.display="none";' +
'var velho2=document.getElementById("btnTelaDisparo");if(velho2)velho2.style.display="none";' +
'if(document.getElementById("menu4"))return;' +
'var coluna=document.getElementById("coluna")||document.body;' +
'var barra=document.createElement("div");barra.id="menu4";' +
'barra.style.cssText="display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:8px;background:#111b21";' +
'function botao(texto,cor,acao){var b=document.createElement("button");b.textContent=texto;' +
'b.style.cssText="background:"+cor+";color:#fff;font-weight:bold;padding:12px 4px;border:0;border-radius:8px;cursor:pointer;font-size:14px";' +
'b.onclick=acao;barra.appendChild(b);}' +
'botao("📥 Caixa de Entrada","#7f1d1d",function(){location.href="/"});' +
'botao("📣 Campanhas","#f57c00",function(){if(window.mostrarTela)mostrarTela("campanhas");else location.href="/#/campanhas"});' +
'botao("🚫 Lista Negra","#c62828",function(){location.href="/lista-negra"});' +
'if(coluna===document.body)document.body.prepend(barra);else coluna.prepend(barra);' +
'if(location.search.includes("disparo=1")&&window.mostrarTela)setTimeout(function(){mostrarTela("campanhas")},500);' +
'}' +
'var tentativasMenu4=0;var timerMenu4=setInterval(function(){if(document.hidden)return;criar();if(++tentativasMenu4>=6)clearInterval(timerMenu4)},2000);criar();' +
'})();</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && ['/', '/disparos', '/lista-negra'].includes(req.path)) {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_MENU4 + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM MENU 4 BOTOES =====
// ===== 4 BOTOES NO MENU =====
const SCRIPT_4_NO_MENU = '<script>(function(){' +
'function arrumar(){' +
'var menu=document.getElementById("menu4");if(!menu)return;' +
'["Funil de vendas","Testar sirene","Renomear etiquetas"].forEach(function(nome){' +
'document.querySelectorAll("button").forEach(function(b){' +
'if(b.textContent.includes(nome)&&!menu.contains(b)){' +
'b.style.width="100%";b.style.gridColumn="1/3";menu.appendChild(b);}});});' +
'document.querySelectorAll("button").forEach(function(b){' +
'if(b.textContent.trim().endsWith("Disparo")&&!b.textContent.includes("Resgate")&&!menu.contains(b)){' +
'b.style.width="100%";b.style.gridColumn="1/3";menu.appendChild(b);}});' +
'}' +
'var tentativas4=0;var timer4=setInterval(function(){if(document.hidden)return;arrumar();if(++tentativas4>=6)clearInterval(timer4)},2000);arrumar();' +
'})();</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_4_NO_MENU + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM 4 BOTOES NO MENU =====
// ===== 8 NO MENU DO TOPO =====
const SCRIPT_8_MENU_TOPO = '<script>(function(){' +
'function arrumar(){' +
'var topo=document.getElementById("menuTopo");if(!topo)return;' +
'var menu=document.getElementById("menu4");' +
'var abrir=document.getElementById("btnAbrirMenu");if(abrir)abrir.style.display="none";' +
'if(menu){menu.querySelectorAll("button").forEach(function(b){' +
'var txtB=b.textContent.replace(/[^A-Za-zÀ-ÿ ]/g,"").trim().toLowerCase();' +
'var jaTem=Array.prototype.some.call(topo.querySelectorAll("button"),function(x){return x!==b&&x.textContent.replace(/[^A-Za-zÀ-ÿ ]/g,"").trim().toLowerCase()===txtB});' +
'if(jaTem){b.remove();return}' +
'b.style.cssText+=";width:100%;display:block;margin:4px 0";topo.appendChild(b);});' +
'menu.style.display="none";}' +
'["btnFunil","btnDisparo","btnSirene","btnEtiquetas"].forEach(function(id){' +
'var b=document.getElementById(id);' +
'if(b){b.style.width="100%";b.style.display="block";b.style.margin="4px 0";topo.appendChild(b);}});' +
'topo.style.minWidth="240px";' +
'}' +
'var tentativas8=0;var timer8=setInterval(function(){if(document.hidden)return;arrumar();if(++tentativas8>=6)clearInterval(timer8)},2000);arrumar();' +
'})();</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_8_MENU_TOPO + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM 8 NO MENU DO TOPO =====
// ===== SEM PISCAR =====
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</head>'))
        corpo = corpo.replace('</head>',
          '<style>#menu4,#btnAbrirMenu,#btnListaNegra,#btnTelaDisparo{display:none!important}</style></head>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM SEM PISCAR =====
// ===== PARA DE PISCAR =====

// ===== FIM PARA DE PISCAR =====
// ===== PARA DE PISCAR =====
const SCRIPT_PARA_PISCAR = '<script>(function(){' +
'var appendOriginal=Element.prototype.appendChild;' +
'Element.prototype.appendChild=function(filho){' +
'try{' +
'var ids=["btnFunil","btnDisparo","btnSirene","btnEtiquetas"];' +
'if(filho&&ids.includes(filho.id)&&this.id==="menu4")return filho;' +
'if(filho&&this.id==="menuTopo"&&this.contains(filho))return filho;' +
'}catch(e){}' +
'return appendOriginal.call(this,filho);};' +
'})();</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</head>'))
        corpo = corpo.replace('</head>', SCRIPT_PARA_PISCAR + '</head>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM PARA DE PISCAR =====
// ===== TIRA DISPARO LARANJA =====

const SCRIPT_TIRA_LARANJA = '<script>(function(){' +
'function tirar(){' +
'document.querySelectorAll("button").forEach(function(b){' +
'if(b.textContent.includes("📣")&&b.textContent.includes("Disparo"))b.remove();});' +
'}' +
'var tentativasLaranja=0;var timerLaranja=setInterval(function(){if(document.hidden)return;tirar();if(++tentativasLaranja>=6)clearInterval(timerLaranja)},2000);tirar();' +
'})();</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_TIRA_LARANJA + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM TIRA DISPARO LARANJA =====
// Tabela criada UMA vez (promessa memoizada), nao a cada envio.
// Cache do conjunto inteiro com validade curta: campanha nao le a
// lista inteira do banco pra cada destinatario; entrada/saida pelo
// painel atualiza o cache na hora.
let promessaListaNegra = null;
const cacheListaNegra = { conjunto: new Set(), ts: 0, carregado: false };
// Lote A: bloqueio que ainda nao confirmou no banco (insert falhou ou
// sem banco) mora aqui; o refresh do cache NUNCA descarta estes.
const listaNegraSomenteMemoria = new Set();
// Lote A: motivo/hora do bloqueio que so existe em memoria, pra tela da
// lista negra MOSTRAR esse bloqueio (antes era invisivel e impossivel
// de tirar pela tela). telefone -> {motivo, ts}
const listaNegraMemoriaInfo = new Map();
function marcarListaNegraMemoria(numero, motivo) {
  listaNegraSomenteMemoria.add(numero);
  if (!listaNegraMemoriaInfo.has(numero))
    listaNegraMemoriaInfo.set(numero, { motivo: String(motivo || 'manual'), ts: Date.now() });
  podarMapa(listaNegraMemoriaInfo, 5000);
}
function desmarcarListaNegraMemoria(numero) {
  listaNegraSomenteMemoria.delete(numero);
  listaNegraMemoriaInfo.delete(numero);
}
function garantirListaNegra() {
  if (!banco) return Promise.resolve(false);
  if (!promessaListaNegra) {
    promessaListaNegra = banco.query(
      'CREATE TABLE IF NOT EXISTS lista_negra (telefone TEXT PRIMARY KEY, motivo TEXT, ts BIGINT)')
      .then(() => true)
      .catch(e => { promessaListaNegra = null; throw e; });
  }
  return promessaListaNegra;
}
async function porListaNegra(tel, motivo) {
  const numero = String(tel || '').replace(/\D/g, '');
  if (!numero) return;
  cacheListaNegra.conjunto.add(numero); // vale ja, mesmo se o banco falhar
  marcarListaNegraMemoria(numero, motivo);
  if (!banco) { console.log('LISTA NEGRA entrou (so memoria, sem banco)', numero, motivo); return; }
  try {
    await garantirListaNegra();
    await banco.query('INSERT INTO lista_negra (telefone,motivo,ts) VALUES ($1,$2,$3) ON CONFLICT (telefone) DO UPDATE SET motivo=$2, ts=$3',
      [numero, motivo || 'manual', Date.now()]);
  } catch (e) {
    // Continua bloqueado SO em memoria, mas VISIVEL e removivel na tela
    // da lista negra (GET /api/lista-negra expoe a memoria).
    console.log('LISTA NEGRA entrou so em memoria (banco falhou, visivel na tela)', numero, e.message);
    throw e;
  }
  desmarcarListaNegraMemoria(numero); // confirmou no banco
  console.log('LISTA NEGRA entrou', numero, motivo);
}
async function tirarListaNegra(tel, motivo) {
  const numero = String(tel || '').replace(/\D/g, '');
  if (!numero) return;
  if (!banco) { cacheListaNegra.conjunto.delete(numero); desmarcarListaNegraMemoria(numero); return; }
  // Lote A (grave): quem NAO estava bloqueado NUNCA entra na lista por
  // causa de erro de banco ao tirar (ex.: cliente disse "tenho
  // interesse", o DELETE falhou e ele ficava bloqueado invisivel).
  // Quem JA estava bloqueado continua bloqueado, mas VISIVEL e
  // removivel na tela da lista negra, com aviso do erro.
  const jaBloqueado = cacheListaNegra.conjunto.has(numero) ||
    listaNegraSomenteMemoria.has(numero) ||
    (typeof roboListaNegraMemoria !== 'undefined' && roboListaNegraMemoria.has(numero));
  try {
    await garantirListaNegra();
    const r = await banco.query('DELETE FROM lista_negra WHERE telefone=$1', [numero]);
    // So sai da memoria DEPOIS do banco confirmar a exclusao.
    cacheListaNegra.conjunto.delete(numero);
    desmarcarListaNegraMemoria(numero);
    if (r.rowCount) console.log('LISTA NEGRA saiu', numero, motivo);
  } catch (e) {
    if (jaBloqueado) {
      cacheListaNegra.conjunto.add(numero);
      marcarListaNegraMemoria(numero, 'saída não confirmada no banco (tenta tirar de novo na tela)');
    } else {
      // Falha aberta com aviso: nao cria bloqueio novo.
      cacheListaNegra.conjunto.delete(numero);
      desmarcarListaNegraMemoria(numero);
      console.log('LISTA NEGRA: erro ao tirar quem nao estava bloqueado; NAO bloqueei', numero, e.message);
    }
    const erro = new Error('Não consegui confirmar no banco a saída da lista negra (' +
      numero + '). ' + (jaBloqueado
        ? 'Ele continua na lista, visível na tela da lista negra: tenta tirar de novo quando o banco voltar.'
        : 'Ele NÃO foi colocado na lista negra por causa desse erro.'));
    erro.causaBanco = e.message;
    throw erro;
  }
}
function semAcentoMinusculo(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}
const FRASES_LISTA_NEGRA = [
  'bloquear', 'bloquear e denunciar', 'nao tenho interesse',
  'nao quero mais receber mensagens', 'nao quero mais receber',
  'nao quero mais mensagens', 'nao quero receber mensagens',
  'nao quero receber mensagem', 'nao quero mais receber mensagem',
  'para de mandar mensagem', 'pare de mandar mensagem',
  'nao quero receber', 'nao quero mais', 'para de mandar',
  'pare de mandar', 'sair', 'nao quero', 'parar', 'pare', 'remover',
  'descadastrar', 'cancelar', 'stop', 'unsubscribe'
];
// Lote A: opt-out exige pedido de PARAR AS MENSAGENS (SAIR/PARAR/nao
// quero receber/para de mandar...). Negacao qualquer NAO basta:
// "Nao quero apartamento pequeno, quero maior" e "nao tenho interesse
// nesse, quero outro" NAO entram na lista. "nao quero"/"nao tenho
// interesse" sozinhos (frase inteira) seguem valendo como antes.
// Interesse so tira da lista se for claro E afirmativo: negacao na
// frase ("nao tenho interesse") NUNCA tira.
function fraseOptoutClara(t) {
  const texto = semAcentoMinusculo(t).replace(/[!?.…,]+$/g, '').trim()
    .replace(/[,.\s]+(por favor|obrigado|obrigada|pfv)$/g, '').trim();
  if (!texto) return false;
  if (FRASES_LISTA_NEGRA.includes(texto)) return true;
  // Fim de frase obrigatorio nas formas sem objeto de mensagem:
  // "nao quero receber visita" e "para de mandar foto" NAO sao opt-out.
  const FIM = '(?=$|[.!?,;:])';
  return new RegExp(
    '(^|\\b)(' +
    'nao quero( mais)? receber( mensage(?:m|ns)| mais( mensage(?:m|ns)| nada)?| nada( disso)?| contato| propaganda| ofertas?)?' + FIM + '|' +
    'nao quero mais( mensage(?:m|ns)| nada( disso)?| isso| contato)?' + FIM + '|' +
    'nao quero( mais)?( mensage(?:m|ns)| contato)' + FIM + '|' +
    'nao me (manda|mande|envia|envie)( mais)?( mensage(?:m|ns)| isso| nada)?' + FIM + '|' +
    '(para|pare|parar) de (me )?(mandar|enviar)( mensage(?:m|ns)| isso| nada)?' + FIM + '|' +
    'parar de receber( mensage(?:m|ns))?' + FIM + '|' +
    'chega de mensage(?:m|ns)(\\b|$)|' +
    '(sair|me tira|tira|tirar|remover|me remove|me remover) da lista(\\b|$)|' +
    'quero sair( da lista)?' + FIM + '|me descadastra(r)?(\\b|$)|descadastrar(\\b|$)|' +
    'cancelar( as| o)? (mensage(?:m|ns)|cadastro|inscricao)(\\b|$)|' +
    'bloquear e denunciar(\\b|$)' +
    ')').test(texto);
}
function interesseClaroListaNegra(t) {
  const texto = semAcentoMinusculo(t);
  if (!texto || /\b(nao|nunca|jamais|nem)\b/.test(texto)) return false;
  if (fraseOptoutClara(texto)) return false;
  // Lote A: "quero receber visita/foto/ligacao" NAO tira da lista: so
  // "quero receber" de mensagens/informacoes/ofertas (ou a frase seca).
  return /\b(tenho interesse|quero saber|quero informacoes|quero informacao|voltar a receber)\b/.test(texto) ||
    /\bquero receber( mensage(?:m|ns)| informacoes| informacao| ofertas?| novidades| contato)?(?=$|[.!?,;:])/.test(texto) ||
    /\bpode me mandar( mensage(?:m|ns)| informacoes| informacao| ofertas?| novidades)?(?=$|[.!?,;:])/.test(texto);
}
app.post('/webhook', async (req, res, next) => {
  // SINCRONO: opt-out/interesse grava ANTES de robo, campanha e push
  // processarem a mesma mensagem (antes era solto e corria atras).
  // Lote A: try/catch POR MENSAGEM (malformada nao derruba o resto) e
  // evento duplicado/atrasado nao reaplica opt-out/interesse velho
  // sobre decisao mais nova (timestamp/id da mensagem).
  for (const v of valoresWebhook(req))
  for (const msg of listaWebhook(v.messages)) {
    try {
      if (!msg || typeof msg !== 'object') continue;
      const tel = String(msg.from || '').replace(/\D/g, '');
      if (!tel) continue;
      let texto = '';
      if (msg.type === 'text') texto = (msg.text && msg.text.body) || '';
      if (msg.type === 'button') texto = (msg.button && (msg.button.text || msg.button.payload)) || '';
      if (msg.type === 'interactive')
        texto = (msg.interactive && msg.interactive.button_reply && msg.interactive.button_reply.title) ||
          (msg.interactive && msg.interactive.list_reply && msg.interactive.list_reply.title) || '';
      const t = semAcentoMinusculo(texto);
      if (!t) continue;
      const tsMsg = Number(msg.timestamp) * 1000 || Date.now();
      const chaveDecisao = 'lista:' + tel;
      if (fraseOptoutClara(t)) {
        if (decisaoWebhookAntiga(chaveDecisao, tsMsg, msg.id)) continue;
        registrarDecisaoWebhook(chaveDecisao, tsMsg, msg.id);
        await porListaNegra(tel, texto);
      } else if (interesseClaroListaNegra(t)) {
        // So sai da lista negra com interesse claro (ou manualmente na
        // tela). Um "oi" qualquer NAO tira mais.
        if (decisaoWebhookAntiga(chaveDecisao, tsMsg, msg.id)) continue;
        registrarDecisaoWebhook(chaveDecisao, tsMsg, msg.id);
        await tirarListaNegra(tel, 'tenho interesse');
      }
    } catch (e) { console.log('erro lista negra webhook (item ignorado)', e.message); }
  }
  next();
});
app.get('/api/lista-negra', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  // Lote A: bloqueio so em memoria (banco falhou ao gravar/tirar, ou
  // espelho do robo) APARECE aqui, marcado, e da pra tirar pela tela.
  // Nada de bloqueio invisivel.
  const daMemoria = () => {
    const vistos = new Set();
    const lista = [];
    const fontes = [...listaNegraSomenteMemoria,
      ...(typeof roboListaNegraMemoria !== 'undefined' ? roboListaNegraMemoria : [])];
    for (const tel of fontes) {
      if (vistos.has(tel)) continue;
      vistos.add(tel);
      const info = listaNegraMemoriaInfo.get(tel) || {};
      lista.push({ telefone: tel,
        motivo: (info.motivo || 'bloqueio só na memória') +
          ' (só na memória: o banco não confirmou; dá pra tirar aqui)',
        ts: info.ts || Date.now(), somenteMemoria: true });
    }
    return lista;
  };
  if (!banco) return res.json(daMemoria());
  try {
    await garantirListaNegra();
    const r = await banco.query('SELECT telefone, motivo, ts FROM lista_negra ORDER BY ts DESC');
    const noBanco = new Set(r.rows.map(l => String(l.telefone).replace(/\D/g, '')));
    const extras = daMemoria().filter(l => !noBanco.has(l.telefone));
    res.json([...extras, ...r.rows]);
  } catch (e) {
    // Banco falhando: mostra pelo menos a memoria (visivel/removivel),
    // com o erro no cabecalho, em vez de lista vazia fingindo que nao
    // tem ninguem bloqueado.
    res.set('X-Lista-Negra-Banco', 'falhou');
    res.json(daMemoria());
  }
});
app.post('/api/lista-negra', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  const tel = String(req.body.telefone || '').replace(/\D/g, '');
  const numero = (tel.length === 10 || tel.length === 11) ? '55' + tel : tel;
  if (numero.length < 12 || numero.length > 13)
    return res.status(400).json({ erro: 'Número inválido' });
  try {
    registrarDecisaoWebhook('lista:' + numero, Date.now(), null);
    await porListaNegra(numero, req.body.motivo || 'manual');
    res.json({ ok: true, telefone: numero });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/lista-negra/remover', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  try {
    const telRemover = telefoneValidadoServidor(req.body.telefone);
    if (!telRemover) return res.status(400).json({ erro: 'Número inválido' });
    await tirarListaNegra(telRemover, 'manual');
    registrarDecisaoWebhook('lista:' + telRemover, Date.now(), null);
    registrarDecisaoWebhook('campanha:' + telRemover, Date.now(), null);
    // Tambem limpa o espelho do robo (tirarListaNegra ja faz pelo
    // motivo 'manual', aqui e garantia).
    if (typeof roboListaNegraMemoria !== 'undefined') roboListaNegraMemoria.delete(telRemover);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/lista-negra', (req, res) => {
  if (!operadorDoPedido(req)) {
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, '/login');
  }
  res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Lista negra</title>
<style>
*{box-sizing:border-box}
body{font-family:"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;margin:0;padding:24px;background:#eae6df;color:#111b21}
h1{margin:0 auto 18px;max-width:760px;font-size:24px}
.caixa{background:#fff;padding:20px;border-radius:14px;margin:0 auto 16px;max-width:760px;box-shadow:0 1px 3px rgba(11,20,26,.12)}
.caixa h3{margin:0 0 12px}
input{padding:12px 14px;font-size:16px;width:280px;max-width:90%;border:1px solid #d1d7db;border-radius:10px;font-family:inherit}
input:focus{outline:none;border-color:#dc2626;box-shadow:0 0 0 2px #ffe4e6}
button{padding:12px 18px;border:0;border-radius:999px;background:#c62828;color:#fff;font-weight:700;cursor:pointer;font-family:inherit}
button:hover{filter:brightness(.95)}
.remover{background:#54656f;padding:8px 14px}.voltar{background:#b91c1c}
.linha{display:flex;justify-content:space-between;align-items:center;padding:12px 4px;border-bottom:1px solid #e9edef;gap:10px}
.motivo{color:#667781;font-size:14px;margin-top:2px}
</style></head><body>
<h1>🚫 Lista negra</h1>
<div class="caixa"><button class="voltar" onclick="location.href='/'">← Voltar pro painel</button></div>
<div class="caixa"><h3>Adicionar manualmente</h3>
<input id="telefone" placeholder="11999999999">
<input id="motivo" placeholder="Motivo (opcional)">
<button onclick="adicionar()">Adicionar na lista negra</button>
<p id="aviso"></p></div>
<div class="caixa"><h3>Quem tá na lista (<span id="total">0</span>)</h3><div id="lista"></div></div>
<script>
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;')}
var assinaturaListaNegra='';
async function carregar(){
 try{
  var r=await fetch('/api/lista-negra');
  var dados=await r.json().catch(function(){return null});
  if(!r.ok||!Array.isArray(dados))throw new Error((dados&&dados.erro)||('servidor respondeu '+r.status));
  var assinatura=JSON.stringify(dados);
  if(assinatura===assinaturaListaNegra)return; // nada mudou: nao redesenha
  assinaturaListaNegra=assinatura;
  document.getElementById('total').textContent=dados.length;
  document.getElementById('lista').innerHTML=dados.length?dados.map(function(p){
   return '<div class="linha"><div><b>'+esc(p.telefone)+'</b><div class="motivo">'+esc(p.motivo||'')+
   ' - '+new Date(Number(p.ts)).toLocaleString('pt-BR')+'</div></div>'+
   '<button class="remover" onclick="remover(\\''+p.telefone+'\\')">Tirar da lista</button></div>'}).join('')
   :'<p>Ninguém na lista negra.</p>';
 }catch(e){
  var aviso=document.getElementById('aviso');
  var msg='⚠️ Não consegui atualizar a lista agora ('+e.message+'). A lista abaixo continua valendo; tentando de novo sozinho.';
  if(aviso&&aviso.textContent!==msg)aviso.textContent=msg;
 }
}
async function adicionar(){
 var telefone=document.getElementById('telefone').value;
 var motivo=document.getElementById('motivo').value;
 try{
 var d=await(await fetch('/api/lista-negra',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({telefone:telefone,motivo:motivo})})).json();
 document.getElementById('aviso').textContent=d.ok?'✅ '+d.telefone+' entrou na lista negra':'❌ '+(d.erro||'não consegui adicionar');
 if(d.ok){document.getElementById('telefone').value='';document.getElementById('motivo').value='';assinaturaListaNegra='';carregar()}
 }catch(e){document.getElementById('aviso').textContent='❌ Não consegui adicionar: '+e.message}
}
async function remover(tel){
 if(!confirm('Tirar '+tel+' da lista negra?'))return;
 try{
  var d=await(await fetch('/api/lista-negra/remover',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({telefone:tel})})).json().catch(function(){return{}});
  document.getElementById('aviso').textContent=d.ok?'✅ '+tel+' saiu da lista negra':'❌ '+(d.erro||'Não consegui tirar agora. Tenta de novo.');
  assinaturaListaNegra='';carregar();
  }catch(e){document.getElementById('aviso').textContent='❌ Não consegui tirar: '+e.message}
}
if('serviceWorker' in navigator)navigator.serviceWorker.addEventListener('message',function(evento){
 var dadosPush=evento.data||{};
 if(dadosPush.tipo!=='abrir-conversa-push')return;
 var telPush=String(dadosPush.telefone||'').replace(/\D/g,'');
 location.href='/?tel='+encodeURIComponent(telPush);
});
carregar();setInterval(function(){if(!document.hidden)carregar()},5000);document.addEventListener('visibilitychange',function(){if(!document.hidden)carregar()});
<\/script></body></html>`);
});
const SCRIPT_MENU_LISTA_NEGRA = '<script>' +
'function porListaNegraNoMenu(){' +
'if(document.getElementById("btnListaNegra"))return;' +
'var b=document.createElement("button");b.id="btnListaNegra";b.textContent="🚫 Lista negra";' +
'b.style.cssText="background:#c62828;color:#fff;font-weight:bold;width:100%;padding:12px;border:0;cursor:pointer";' +
'b.onclick=function(){location.href="/lista-negra"};' +
'var coluna=document.getElementById("coluna");' +
'if(coluna)coluna.prepend(b);else document.body.prepend(b);}' +
'var tentativasLN=0;var timerLN=setInterval(function(){if(document.hidden)return;porListaNegraNoMenu();if(++tentativasLN>=6)clearInterval(timerLN)},2000);porListaNegraNoMenu();' +
'</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_MENU_LISTA_NEGRA + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM LISTA NEGRA COMPLETA =====
// ===== NOTIFICACAO NO COMPUTADOR (estilo WhatsApp Web) + BOTAO AGUARDANDO =====
// Mensagem nova de cliente: sonzinho de dois toques, toast clicavel,
// notificacao do navegador (com permissao) e contador no titulo da aba.
// A sirene de aguardando continua DESLIGADA: isto aqui e outra coisa.
const SCRIPT_SINO = `<script>
(function() {
  var TITULO_ORIGINAL = document.title || 'Vivaz House — Painel WhatsApp';
  var baselineFeita = false;
  var contagemCliente = {};
  var ultimoSomEm = 0;
  var tituloPiscando = false;
  var naoLidasTitulo = 0;
  var ultimaListaNotificacoes = null;

  function notificacaoLigada() {
    try { return localStorage.getItem('notificacaoPC') !== '0'; } catch (e) { return true; }
  }
  function conversaAberta(tel) {
    return typeof atual !== 'undefined' && atual === tel;
  }
  function abaFocada() {
    return !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus());
  }
  function aguardando(c) {
    if (typeof conversaAguardando === 'function') return conversaAguardando(c);
    // Mesma definicao do servidor/relatorios: campanha ou resposta que
    // falhou nao tiram da lista (ultimoAtendimentoTs so conta resposta
    // de atendimento valida).
    return !!c.ultimaClienteTs &&
      (c.vistoAteTs || 0) < c.ultimaClienteTs &&
      (!c.ultimoAtendimentoTs || c.ultimoAtendimentoTs < c.ultimaClienteTs) &&
      !(typeof cacheFechadas !== 'undefined' && cacheFechadas[c.telefone] && cacheFechadas[c.telefone].fechada) &&
      !c.arquivada &&
      !(typeof cacheArquivadas !== 'undefined' && cacheArquivadas[c.telefone]);
  }

  /* ---------- som (WebAudio, sem arquivo externo) ---------- */
  function contextoAudio() {
    try {
      var ctx = null;
      if (typeof audioCtx !== 'undefined' && audioCtx) ctx = audioCtx;
      if (!ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC();
        try { audioCtx = ctx; } catch (e) {}
        window.__notifAudioCtx = ctx;
      }
      if (ctx.state === 'suspended' && ctx.resume) {
        var promessaResume = ctx.resume();
        if (promessaResume && promessaResume.catch) promessaResume.catch(function() {});
        ctx.__promessaResume = promessaResume;
      }
      return ctx;
    } catch (e) { return null; }
  }
  function destravarAudio() {
    var ctx = contextoAudio();
    return ctx && ctx.__promessaResume ? ctx.__promessaResume : Promise.resolve();
  }
  document.addEventListener('pointerdown', destravarAudio, true);
  document.addEventListener('keydown', destravarAudio, true);

  function tocarSomNotificacao(volume) {
    var agora = Date.now();
    if (agora - ultimoSomEm < 2500) return false;
    var ctx = contextoAudio();
    if (!ctx || ctx.state !== 'running') return false;
    try {
      ultimoSomEm = agora;
      var t = ctx.currentTime;
      var vol = volume || 0.14;
      [988, 1318].forEach(function(freq, i) {
        var o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = freq;
        var inicio = t + i * 0.16;
        g.gain.setValueAtTime(0.0001, inicio);
        g.gain.exponentialRampToValueAtTime(vol, inicio + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, inicio + 0.42);
        o.connect(g); g.connect(ctx.destination);
        o.start(inicio); o.stop(inicio + 0.45);
      });
      return true;
    } catch (e) { return false; }
  }

  /* ---------- toast dentro do painel ---------- */
  function abrirConversaNotificacao(tel) {
    try { window.focus(); } catch (e) {}
    if (typeof mostrarTela === 'function') mostrarTela('atendimento');
    if (tel && typeof abrir === 'function') abrir(tel);
  }
  function mostrarToast(titulo, texto, tel) {
    var caixa = document.getElementById('toastsNotifPC');
    if (!caixa) {
      caixa = document.createElement('div');
      caixa.id = 'toastsNotifPC';
      document.body.appendChild(caixa);
    }
    while (caixa.children.length >= 3) caixa.removeChild(caixa.firstChild);
    var toast = document.createElement('div');
    toast.className = 'toastNotifPC';
    toast.setAttribute('role', 'status');
    var nome = document.createElement('b');
    nome.textContent = titulo;
    var previa = document.createElement('span');
    previa.textContent = texto || 'Nova mensagem';
    var fechar = document.createElement('button');
    fechar.type = 'button';
    fechar.textContent = '×';
    fechar.title = 'Fechar aviso';
    fechar.onclick = function(ev) {
      ev.stopPropagation();
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    };
    toast.appendChild(nome);
    toast.appendChild(previa);
    toast.appendChild(fechar);
    toast.onclick = function() {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
      abrirConversaNotificacao(tel);
    };
    caixa.appendChild(toast);
    setTimeout(function() {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 6000);
    return toast;
  }

  /* ---------- notificacao do navegador ---------- */
  function mostrarNotificacaoSistema(titulo, texto, tel, somJaTocou) {
    if (!window.Notification || Notification.permission !== 'granted') return false;
    try {
      var n = new Notification(titulo, {
        body: texto || 'Nova mensagem',
        icon: '/icon-192.png?v=todos-erros-1',
        tag: tel || 'painel-whatsapp',
        renotify: true,
        silent: !!somJaTocou
      });
      n.onclick = function() {
        abrirConversaNotificacao(tel);
        n.close();
      };
      return true;
    } catch (e) { return false; }
  }

  /* ---------- titulo da aba: (3) Painel WhatsApp ---------- */
  function contarNaoLidas(lista) {
    var lidas = {};
    try { if (typeof lidasConversas === 'function') lidas = lidasConversas() || {}; } catch (e) {}
    var total = 0;
    (lista || []).forEach(function(c) {
      if (conversaAberta(c.telefone) && abaFocada()) return;
      if (typeof cacheArquivadas !== 'undefined' && cacheArquivadas[c.telefone]) return;
      if (typeof cacheFechadas !== 'undefined' && cacheFechadas[c.telefone] && cacheFechadas[c.telefone].fechada) return;
      if (tipoIgnorado(c)) return;
      if (typeof c.naoLidas === 'number' && (lidas[c.telefone] || 0) <= (c.vistoAteTs || 0)) {
        total += c.naoLidas; return;
      }
      var ts = Array.isArray(c.clienteTs) ? c.clienteTs : [];
      var vistoAte = Math.max(lidas[c.telefone] || 0, c.vistoAteTs || 0);
      total += ts.length ? ts.filter(function(t) { return t > vistoAte; }).length
        : (c.ultimaClienteTs && c.ultimaClienteTs > vistoAte ? 1 : 0);
    });
    return total;
  }
  function atualizarTitulo(lista) {
    if (Array.isArray(lista)) naoLidasTitulo = contarNaoLidas(lista);
    if (!naoLidasTitulo) {
      document.title = TITULO_ORIGINAL;
      tituloPiscando = false;
      return;
    }
    var base = '(' + (naoLidasTitulo > 99 ? '99+' : naoLidasTitulo) + ') Painel WhatsApp';
    if (document.hidden && notificacaoLigada() && tituloPiscando) {
      document.title = 'Nova mensagem • Painel WhatsApp';
    } else {
      document.title = base;
    }
  }
  setInterval(function() {
    if (!document.hidden || !naoLidasTitulo) return;
    tituloPiscando = !tituloPiscando;
    atualizarTitulo();
  }, 1000);
  document.addEventListener('visibilitychange', function() { atualizarTitulo(); });
  window.addEventListener('focus', function() { atualizarTitulo(); });
  window.addEventListener('blur', function() { atualizarTitulo(); });

  /* ---------- deteccao de mensagem nova de cliente ---------- */
  function previaCliente(c) {
    // Previa da mensagem nova de verdade: pedido ('order') entra;
    // reacao/aviso do sistema nao viram previa nem silenciam o lote.
    var m = c.ultimaClienteNotificavel || c.ultimaCliente ||
      (c.ultima && c.ultima.de === 'cliente' ? c.ultima : null);
    return m && m.texto ? String(m.texto) : 'Nova mensagem';
  }
  function tipoIgnorado(c) {
    if (typeof c.qtdClienteNotificavel === 'number') return false;
    var m = c.ultimaCliente || c.ultima;
    return !!(m && ['reaction', 'system', 'unsupported', 'request_welcome'].indexOf(m.tipo) !== -1);
  }
  function processarNotificacoesPC(lista) {
    if (!Array.isArray(lista)) return;
    // carregarLista chama direto e via atualizarSino com a MESMA lista:
    // processar uma vez so (sem som/toast duplicado).
    if (lista === ultimaListaNotificacoes) return;
    ultimaListaNotificacoes = lista;
    atualizarTitulo(lista);
    var novas = [];
    lista.forEach(function(c) {
      var qtd = typeof c.qtdClienteNotificavel === 'number' ? c.qtdClienteNotificavel
        : typeof c.qtdCliente === 'number' ? c.qtdCliente
        : (Array.isArray(c.clienteTs) ? c.clienteTs.length : (c.ultimaClienteTs ? 1 : 0));
      var antes = contagemCliente[c.telefone];
      contagemCliente[c.telefone] = qtd;
      if (!baselineFeita) return;
      if (antes === undefined) {
        var recente = c.ultimaClienteTs && Date.now() - c.ultimaClienteTs < 3 * 60 * 1000;
        var naoLidaNova = c.ultimaClienteTs && (c.vistoAteTs || 0) < c.ultimaClienteTs;
        if (qtd > 0 && recente && naoLidaNova && !tipoIgnorado(c)) novas.push({ c: c, qtd: qtd });
      } else if (qtd > antes && !tipoIgnorado(c)) {
        novas.push({ c: c, qtd: qtd - antes });
      }
    });
    if (!baselineFeita) { baselineFeita = true; return; }
    if (!novas.length || !notificacaoLigada()) return;

    var lidas = {};
    try { if (typeof lidasConversas === 'function') lidas = lidasConversas() || {}; } catch (e) {}
    var focada = abaFocada();
    var visiveis = novas.filter(function(item) {
      var c = item.c;
      var jaLida = c.ultimaClienteTs && Math.max(lidas[c.telefone] || 0, c.vistoAteTs || 0) >= c.ultimaClienteTs;
      if (conversaAberta(c.telefone) && focada && jaLida) return false;
      return true;
    });
    if (!visiveis.length) return;

    var soConversaAberta = visiveis.every(function(item) { return conversaAberta(item.c.telefone); });
    var somTocou = tocarSomNotificacao(soConversaAberta && focada ? 0.05 : 0.14);
    if (soConversaAberta && focada) return;

    var totalMsgs = visiveis.reduce(function(s, item) { return s + item.qtd; }, 0);
    if (visiveis.length === 1) {
      var item = visiveis[0];
      var titulo = item.c.nome || item.c.telefone;
      var texto = previaCliente(item.c);
      if (item.qtd > 1) texto = item.qtd + ' mensagens novas • ' + texto;
      mostrarToast(titulo, texto, item.c.telefone);
      if (!focada) mostrarNotificacaoSistema(titulo, texto, item.c.telefone, somTocou);
    } else {
      var recente = visiveis[visiveis.length - 1].c;
      var tituloGrupo = totalMsgs + ' mensagens novas';
      var textoGrupo = visiveis.map(function(item) { return item.c.nome || item.c.telefone; }).slice(0, 3).join(', ') + ' • ' + previaCliente(recente);
      mostrarToast(tituloGrupo, textoGrupo, recente.telefone);
      if (!focada) mostrarNotificacaoSistema(tituloGrupo, textoGrupo, recente.telefone, somTocou);
    }
  }
  window.processarNotificacoesPC = processarNotificacoesPC;

  /* ---------- configuracao (Configuracoes) ---------- */
  function atualizarStatusNotificacaoPC() {
    var caixa = document.getElementById('notifPcLigada');
    if (caixa) caixa.checked = notificacaoLigada();
    var status = document.getElementById('notifPcStatus');
    var botao = document.getElementById('btnPermissaoNotifPC');
    if (!status) return;
    if (!notificacaoLigada()) {
      status.textContent = 'Notificação no computador desligada. O contador de não lidas continua no título da aba.';
    } else if (!window.Notification) {
      status.textContent = 'Ligada: sonzinho e avisinho na tela funcionam. Este navegador não mostra aviso fora da aba.';
    } else if (Notification.permission === 'granted') {
      status.textContent = 'Ligada e permitida no navegador: sonzinho, avisinho na tela e aviso fora da aba, igual WhatsApp Web.';
    } else if (Notification.permission === 'denied') {
      status.textContent = 'Ligada, mas o navegador bloqueou o aviso fora da aba. Libere as notificações deste site nas configurações do navegador. O sonzinho e o avisinho na tela continuam.';
    } else {
      status.textContent = 'Ligada: sonzinho e avisinho na tela já funcionam. Falta só permitir o aviso fora da aba no botão abaixo.';
    }
    if (botao) {
      botao.style.display = (!window.Notification || Notification.permission === 'granted') ? 'none' : '';
    }
  }
  window.atualizarStatusNotificacaoPC = atualizarStatusNotificacaoPC;
  window.alternarNotificacaoPC = function(caixa) {
    try { localStorage.setItem('notificacaoPC', caixa && caixa.checked ? '1' : '0'); } catch (e) {}
    destravarAudio();
    atualizarStatusNotificacaoPC();
    atualizarTitulo();
  };
  window.pedirPermissaoNotificacaoPC = async function() {
    destravarAudio();
    var feedback = document.getElementById('notifPcFeedback');
    if (!window.Notification) {
      if (feedback) feedback.textContent = 'Este navegador não mostra aviso fora da aba, mas o sonzinho e o avisinho na tela funcionam.';
      atualizarStatusNotificacaoPC();
      return;
    }
    try {
      var permissao = await Notification.requestPermission();
      if (feedback) {
        feedback.textContent = permissao === 'granted'
          ? 'Pronto! Agora o aviso aparece fora da aba também, igual WhatsApp Web.'
          : 'Permissão não concedida. O sonzinho e o avisinho na tela continuam funcionando.';
      }
    } catch (e) {
      if (feedback) feedback.textContent = 'Não consegui pedir a permissão agora. Tente de novo pelo botão.';
    }
    atualizarStatusNotificacaoPC();
  };
  window.testarNotificacaoPC = async function() {
    try { await destravarAudio(); } catch (e) {}
    if (window.Notification && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch (e) {}
    }
    var somTocou = tocarSomNotificacao(0.14);
    mostrarToast('Teste de notificação', 'É assim que chega quando um cliente manda mensagem.', typeof atual !== 'undefined' ? atual : '');
    var sistema = mostrarNotificacaoSistema('Teste de notificação', 'É assim que chega quando um cliente manda mensagem.', typeof atual !== 'undefined' ? atual : '', somTocou);
    var feedback = document.getElementById('notifPcFeedback');
    if (feedback) {
      var partes = [];
      if (somTocou) partes.push('sonzinho');
      partes.push('avisinho na tela');
      if (sistema) partes.push('aviso do navegador');
      feedback.textContent = 'Teste feito: ' + partes.join(', ') + '.' +
        (somTocou ? '' : ' O som não tocou agora (o navegador ainda não liberou o áudio nesta aba — clica em qualquer lugar do painel e testa de novo).') +
        (sistema ? '' : ' Pra aviso fora da aba, permita no botão acima.');
    }
    atualizarStatusNotificacaoPC();
  };

  /* ---------- botao Aguardando resposta (sem sino, sem sirene) ---------- */
  function criarBotao() {
    if (document.getElementById('btnAguardando')) return;
    var caixa = document.getElementById('filtroEtiqueta');
    if (!caixa) return;
    var b = document.createElement('button');
    b.id = 'btnAguardando';
    b.textContent = 'Aguardando resposta (0)';
    b.style.cssText = 'width:100%;box-sizing:border-box;margin-bottom:8px;background:#dcf8c6;color:#14532d;border:1px solid #25d366;font-weight:bold;text-align:left';
    b.onclick = function() {
      destravarAudio();
      if (typeof alternarFiltroAguardando === 'function') alternarFiltroAguardando();
      atualizarSino();
    };
    caixa.insertBefore(b, caixa.firstChild);
  }
  function atualizarSino() {
    criarBotao();
    atualizarStatusNotificacaoPC();
    var b = document.getElementById('btnAguardando');
    if (!b || typeof listaAtual === 'undefined') return;
    if (window.__listaConversasCarregada) processarNotificacoesPC(listaAtual);
    var lista = listaAtual.filter(aguardando);
    if (typeof window.__aguardandoFiltradas === 'number') lista = { length: window.__aguardandoFiltradas };
    var filtrando = typeof filtroAguardando !== 'undefined' && filtroAguardando;
    b.innerHTML = 'Aguardando resposta <span class="qtdAguardando">' + lista.length + '</span>' + (filtrando ? ' ✔️ filtrando' : '');
    b.style.background = filtrando ? '#16a34a' : (lista.length ? '#dcf8c6' : '#eef7f0');
    b.style.color = filtrando ? '#fff' : '#14532d';
    b.style.borderColor = lista.length ? '#25d366' : '#a7d7b5';
  }
  window.atualizarBotaoAguardando = atualizarSino;
  atualizarStatusNotificacaoPC();
  setInterval(function(){if(!document.hidden)atualizarSino()}, 10000);
})();
<\/script>`;
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_SINO + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM SINO =====
// ===== ALERTA QUALIDADE =====
const SCRIPT_QUALIDADE = `<script>
(function() {
  var nota = { GREEN: 3, YELLOW: 2, RED: 1 };
  var nome = { GREEN: '🟢 Alta', YELLOW: '🟡 Média', RED: '🔴 Baixa' };
  function sirene() {
    if (typeof tocarSirene === 'function') { tocarSirene(); return; }
    try {
      if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'running') {
        var t0 = audioCtx.currentTime, o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.type = 'sine'; g.gain.value = 0.25; o.connect(g); g.connect(audioCtx.destination);
        for (var i = 0; i < 6; i++) o.frequency.setValueAtTime(i % 2 ? 700 : 1200, t0 + i * 0.5);
        o.start(t0); o.stop(t0 + 3);
      }
    } catch (e) {}
  }
  function avisar(antes, agora) {
    var el = document.getElementById('qualidadeNumero');
    if (el) {
      el.style.background = '#e53935';
      el.style.color = '#fff';
      el.animate([{ opacity: 1 }, { opacity: 0.2 }, { opacity: 1 }], { duration: 600, iterations: 10 });
      setTimeout(function() { el.style.background = ''; el.style.color = ''; }, 6000);
    }
    sirene();
    setTimeout(sirene, 3500);
    setTimeout(sirene, 7000);
    if (window.Notification && Notification.permission === 'granted')
      new Notification('🚨 Qualidade do número caiu!', { body: 'Era ' + nome[antes] + ', agora é ' + nome[agora] });
    alert('🚨 QUALIDADE DO NÚMERO CAIU!\\nEra ' + nome[antes] + ', agora é ' + nome[agora] + '.\\nCuidado com os disparos!');
  }
  async function verificar() {
    if (document.hidden) return;
    try {
      var d = await (await fetch('/api/qualidade')).json();
      var agora = d.qualidade;
      if (!nota[agora]) return;
      var antes = localStorage.getItem('qualidadeAnterior');
      if (antes && nota[antes] && nota[agora] < nota[antes]) avisar(antes, agora);
      localStorage.setItem('qualidadeAnterior', agora);
    } catch (e) {}
  }
  verificar();
  setInterval(verificar, 5 * 60000);
})();
<\/script>`;
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_QUALIDADE + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM ALERTA QUALIDADE =====
// ===== TIMER 24H =====
const SCRIPT_TIMER = `<script>
(function() {
  var alertados = {};
  function som2Horas() {
    return; try {
      if (typeof audioCtx === 'undefined' || !audioCtx || audioCtx.state !== 'running') return;
      var t = audioCtx.currentTime;
      [440, 440, 660].forEach(function(freq, i) {
        var o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.type = 'square'; o.frequency.value = freq;
        g.gain.setValueAtTime(0.18, t + i * 0.35);
        g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.35 + 0.3);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(t + i * 0.35); o.stop(t + i * 0.35 + 0.32);
      });
    } catch (e) {}
  }
  function formatar(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    return String(Math.floor(s / 3600)).padStart(2, '0') + ':' +
      String(Math.floor(s % 3600 / 60)).padStart(2, '0') + ':' +
      String(s % 60).padStart(2, '0');
  }
  function atualizarTimer() {
    var relogio = document.getElementById('relogioDigital');
    var topo = document.getElementById('topo');
    if (!relogio && !topo) return;
    var el = document.getElementById('timer24h');
    if (!el) {
      el = document.createElement('span');
      el.id = 'timer24h';
      el.title = 'Tempo que falta da janela de 24h pra responder sem modelo';
      el.style.cssText = 'font-size:16px;font-weight:bold;background:#c81e1e;color:#fff;padding:6px 12px;border-radius:6px;white-space:nowrap';
    }
    // Timer mora no topo da conversa (visivel no celular tambem), nao
    // escondido dentro do painel A1 junto do relogio.
    if (topo && el.parentNode !== topo) topo.appendChild(el);
    else if (!topo && relogio && el.parentNode !== relogio.parentNode) relogio.parentNode.insertBefore(el, relogio);
    if (typeof atual === 'undefined' || !atual || typeof listaAtual === 'undefined') {
      el.textContent = '⏳ 24h: --:--:--';
      el.style.background = '#999';
      return;
    }
    var c = listaAtual.find(function(x) { return x.telefone === atual; });
    if (!c || !c.ultimaClienteTs) {
      el.textContent = '⏳ Sem mensagem do cliente';
      el.style.background = '#999';
      return;
    }
    // Conta da ULTIMA mensagem real do cliente (servidor e a fonte):
    // mensagem nova renova a janela na hora, sem ancora velha guardada.
    var restante = c.ultimaClienteTs + 86400000 - Date.now();
    if (restante <= 0) {
      el.textContent = window.innerWidth <= 768 ? '⏰ 24h vencida' : '⏰ Janela de 24h vencida';
      el.style.background = '#c62828';
      return;
    }
    el.textContent = window.innerWidth <= 768 ? '⏳ ' + formatar(restante) : '⏳ Faltam ' + formatar(restante);
    el.style.background = restante <= 2 * 60 * 60 * 1000 ? '#e65100' : '#c81e1e';
    var chave = atual + ':' + c.ultimaClienteTs;
    if (restante <= 2 * 60 * 60 * 1000 && !alertados[chave]) {
      alertados[chave] = true;
      som2Horas();
      if (window.Notification && Notification.permission === 'granted')
        new Notification('⏳ Faltam menos de 2 horas', { body: c.nome + ' - janela de 24h acabando' });
    }
  }
  setInterval(function(){if(!document.hidden)atualizarTimer()}, 1000);
})();
<\/script>`;
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_TIMER + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM TIMER 24H =====
// ===== ALERTA VERMELHO 2 MIN =====
const SCRIPT_ALERTA2MIN = `<script>
(function() {
  var estilo = document.createElement('style');
  estilo.textContent = '.alerta2min{background:#f0fdf4!important;box-shadow:inset 3px 0 0 #22c55e}';
  document.head.appendChild(estilo);
  function tempoHumanoEspera(seg) {
    var min = Math.floor(seg / 60);
    if (min < 1) return 'menos de 1 min';
    if (min < 60) return min + ' min';
    var horas = Math.floor(min / 60), restoMin = min % 60;
    if (horas < 24) return horas + 'h' + (restoMin ? ' ' + restoMin + 'min' : '');
    var dias = Math.floor(horas / 24), restoHoras = horas % 24;
    return dias + (dias === 1 ? ' dia' : ' dias') + (restoHoras ? ' e ' + restoHoras + 'h' : '');
  }
  function aguardando2min(c) {
    return c.ultima && c.ultima.de === 'cliente' &&
      Date.now() - c.ultima.ts >= 120000 &&
      (typeof atual === 'undefined' || atual !== c.telefone) &&
      (c.vistoAteTs || 0) < c.ultima.ts &&
      (typeof lidasConversas === 'undefined' || (lidasConversas()[c.telefone] || 0) < c.ultima.ts) &&
      !c.arquivada &&
      !(typeof cacheArquivadas !== 'undefined' && cacheArquivadas[c.telefone]) &&
      !(typeof cacheFechadas !== 'undefined' && cacheFechadas[c.telefone] && cacheFechadas[c.telefone].fechada);
  }
  function pintar() {
    if (typeof listaAtual === 'undefined' || !listaAtual.length) return;
    if (document.body.dataset.tela && document.body.dataset.tela !== 'atendimento') return;
    var tels = {};
    listaAtual.filter(aguardando2min).forEach(function(c) { tels[c.telefone] = true; });
      document.querySelectorAll('#lista .item').forEach(function(el) {
      var m = (el.getAttribute('onclick') || '').match(/\\d{10,}/);
      var tel = m ? m[0] : '';
      el.classList.toggle('alerta2min', !!tels[tel]);
      var c = listaAtual.find(function(x) { return x.telefone === tel; });
      var esperando = c && c.ultima && c.ultima.de === 'cliente' &&
        (typeof atual === 'undefined' || atual !== tel) &&
        (c.vistoAteTs || 0) < c.ultima.ts &&
        (typeof lidasConversas === 'undefined' || (lidasConversas()[tel] || 0) < c.ultima.ts) &&
        !c.arquivada &&
        !(typeof cacheArquivadas !== 'undefined' && cacheArquivadas[tel]) &&
        !(typeof cacheFechadas !== 'undefined' && cacheFechadas[tel] && cacheFechadas[tel].fechada);
      var cron = el.querySelector('.cronometroEspera');
      if (!esperando) { if (cron) cron.remove(); return; }
      if (!cron) {
        cron = document.createElement('div');
        cron.className = 'cronometroEspera';
        cron.style.cssText = 'font-weight:600;font-size:12.5px;margin-top:2px;color:#15803d';
        (el.children[1] || el).appendChild(cron);
      }
      var seg = Math.max(0, Math.floor((Date.now() - c.ultima.ts) / 1000));
      var texto = 'aguardando há ' + tempoHumanoEspera(seg);
      if (cron.textContent !== texto) cron.textContent = texto;
    });
  }
  var pintando=false;
  // Sem MutationObserver no corpo inteiro (travava o celular): a lista
  // re-renderiza no polling e este timer calmo atualiza o cronometro.
  setInterval(function(){if(!document.hidden)pintar()}, 5000);
})();
<\/script>`;
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_ALERTA2MIN + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM ALERTA VERMELHO 2 MIN =====
// ===== FECHADA TRAVA E BOLINHA =====
const SCRIPT_FECHADA = `<script>
(function() {
   var estiloTopo = document.createElement('style');
  estiloTopo.textContent =
    '#coluna>div:first-child{padding:8px 10px!important}' +
    '#coluna>div:first-child div{font-size:13px!important}' +
    '#fotoOperador{width:40px!important;height:40px!important;font-size:18px!important}' +
    '#filtroEtiqueta{padding:8px 10px!important}' +
    '#filtroEtiqueta button{padding:6px 8px!important;font-size:13px!important;margin-bottom:6px!important}' +
    '#busca{padding:6px 8px!important;font-size:13px!important;margin-top:0!important}' +
    '#lista .item:first-child{padding:6px 10px!important}' +
    '#lista .item:first-child .nome{font-size:13px!important}' +
    '#topo>span:last-child{margin-left:0!important;justify-content:flex-start!important;gap:9px!important;flex-wrap:nowrap!important}' +
    '#topo{flex-wrap:nowrap!important;padding:6px 10px!important}' +
    '#titulo{font-size:14px!important;white-space:nowrap!important;overflow:hidden!important;text-overflow:ellipsis!important;max-width:240px!important}' +
    '#topo button{padding:4px 8px!important;font-size:12px!important}' +
    '#relogioDigital{font-size:14px!important;padding:4px 8px!important}' +
    '#timer24h{font-size:12px!important;padding:4px 8px!important}' +
        '#statusLeitura{font-size:12px!important;white-space:nowrap!important}' +
    '#lista .nome{font-size:13px!important}' +
    '#lista .numero{font-size:12px!important}' +
    '#lista .ultima{font-size:12px!important}';
  document.head.appendChild(estiloTopo);
    var btnAb = document.getElementById('btnAbertas');
  if (btnAb) btnAb.onclick = function() {
    if (typeof alternarVerFechadas === 'function') alternarVerFechadas(false);
  };
  function fechada(tel) { return typeof cacheFechadas !== 'undefined' && cacheFechadas[tel] && cacheFechadas[tel].fechada; }
  function aplicar() {
    if (typeof listaAtual === 'undefined' || typeof cacheFechadas === 'undefined') return;
    if ((typeof atual === 'undefined' || !atual) && !Object.keys(cacheFechadas).length) return;
    var mudou = false;
    listaAtual.forEach(function(c) {
      var naoLida = c.ultima && c.ultima.de === 'cliente' &&
        (c.vistoAteTs || 0) < c.ultima.ts &&
        (typeof lidasConversas === 'undefined' || (lidasConversas()[c.telefone] || 0) < c.ultima.ts);
      if (fechada(c.telefone) && naoLida) { delete cacheFechadas[c.telefone]; mudou = true; }
    });
    if (mudou) {
      if (typeof salvarFechadas === 'function') salvarFechadas();
      if (typeof atualizarBtnFechar === 'function') atualizarBtnFechar();
      if (typeof carregarLista === 'function') carregarLista();
    }
    document.querySelectorAll('#lista .bolinhaStatus').forEach(function(el) { el.remove(); });
    var rodape = document.getElementById('rodape');
    if (!rodape) return;
    var btn = document.getElementById('btnReabrirConversa');
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'btnReabrirConversa';
      btn.textContent = '🔓 Reabrir conversa';
      btn.style.cssText = 'background:#e53935;font-weight:bold;width:100%';
      btn.onclick = function() {
        if (!atual) return;
        delete cacheFechadas[atual];
        if (typeof salvarFechadas === 'function') salvarFechadas();
        if (typeof atualizarBtnFechar === 'function') atualizarBtnFechar();
        if (typeof carregarLista === 'function') carregarLista();
        aplicar();
      };
      rodape.appendChild(btn);
    }
    var travada = !!(typeof atual !== 'undefined' && atual && fechada(atual));
    btn.style.display = travada ? '' : 'none';
    // Estados independentes: a trava so reabilita o que ELA desabilitou.
    // Botao desabilitado por upload/audio continua desabilitado ao
    // reabrir a conversa (sem anexar 2x durante o upload).
    rodape.querySelectorAll('button,input,select,textarea').forEach(function(e) {
      if (e.id === 'btnReabrirConversa') return;
      if (travada) {
        if (!e.disabled) { e.dataset.travaFechada = '1'; e.disabled = true; }
      } else if (e.dataset.travaFechada && !e.dataset.travaCarregando) {
        delete e.dataset.travaFechada; e.disabled = false;
      }
    });
    var texto = document.getElementById('texto');
    var ph = travada ? '🔒 Conversa fechada. Reabre pra responder' : 'Mensagem';
    var pe = document.getElementById('painelEmojis');
    if (pe && travada) pe.classList.remove('aberto');
    if (texto && texto.placeholder !== ph) texto.placeholder = ph;
  }
  var aplicando=false;
  setInterval(function(){if(!document.hidden)aplicar()}, 3000);
})();
<\/script>`;
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_FECHADA + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM FECHADA TRAVA E BOLINHA =====
// ===== AVISO DE LEITURA =====
const leituras = {};
app.post('/webhook', (req, res, next) => {
  // Lote A: item malformado nao derruba o resto do lote.
  for (const value of valoresWebhook(req))
  for (const s of listaWebhook(value.statuses)) {
    try {
      if (!s || typeof s !== 'object') continue;
      // Ultimo status por telefone (aviso "leu"), sem regredir read->delivered.
      const ordem = { sent: 1, delivered: 2, read: 3, failed: 4 };
      const anterior = leituras[s.recipient_id];
      if (!anterior || (ordem[s.status] || 0) >= (ordem[anterior.status] || 0) || anterior.status === 'failed') {
        leituras[s.recipient_id] = { status: s.status,
          ts: Math.min(Number(s.timestamp) * 1000 || Date.now(), Date.now() + 5 * 60 * 1000) };
        const chavesLeituras = Object.keys(leituras);
        if (chavesLeituras.length > 1000)
          for (const antiga of chavesLeituras.slice(0, chavesLeituras.length - 1000))
            delete leituras[antiga];
      }
      // Status da mensagem certa, pelo wamid: ticks no balao.
      acompanharFundo(atualizarStatusMensagem(s)
        .catch(e => console.log('erro atualizando status', e.message)));
    } catch (e) {}
  }
  next();
});
app.get('/api/leitura', (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  res.json(leituras);
});
const SCRIPT_LEITURA = `<script>
(function() {
  var anteriores = {};
  async function verificar() {
    try {
      var dados = await (await fetch('/api/leitura')).json();
      Object.keys(dados).forEach(function(tel) {
        var antes = anteriores[tel];
        if (antes && antes.status !== 'read' && dados[tel].status === 'read') {
          var c = (typeof listaAtual !== 'undefined') ? listaAtual.find(function(x) { return x.telefone === tel; }) : null;
          if (window.Notification && Notification.permission === 'granted')
            new Notification('👀 Leu sua mensagem', { body: c ? c.nome : tel });
        }
        anteriores[tel] = dados[tel];
      });
      var relogio = document.getElementById('relogioDigital');
      if (!relogio) return;
      var el = document.getElementById('statusLeitura');
      if (!el) {
        el = document.createElement('span');
        el.id = 'statusLeitura';
        el.style.cssText = 'font-size:14px;font-weight:bold;white-space:nowrap';
        relogio.parentNode.insertBefore(el, relogio);
      }
      var atualDados = (typeof atual !== 'undefined' && atual) ? dados[atual] : null;
         el.style.display = 'none';
    if (!atualDados) return;
    // Os ticks (enviado/entregue/lido/falha) e o horario agora vem de cada
    // mensagem, renderizados no proprio balao. Aqui fica so o aviso "leu".
    } catch (e) {}
  }
  setInterval(function(){if(!document.hidden)verificar()}, 5000);
  verificar();
})();
<\/script>`;
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_LEITURA + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM AVISO DE LEITURA =====
// ===== OPERADOR UNICO: SEM ATRIBUICAO =====
// Pedido do Guaraci em 2026-12-30: tirar o segundo operador do painel.
// Sem botao/filtro/atribuicao na interface; conversas que estavam
// atribuidas a ele sao tratadas como do Guaraci (sem atribuicao visivel).
// Nada e apagado: historico e a tabela antiga ficam como estao no banco.
// As rotas abaixo ficam como no-op pra clientes antigos em cache nao
// quebrarem: nao gravam nem apagam nada.
app.get('/api/atribuicoes', (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado', mapa: {} });
  res.json({ mapa: {} });
});
app.post('/api/atribuir', (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  res.json({ ok: true, ignorado: true });
});
// ===== FIM OPERADOR UNICO =====
const crypto = require('crypto');
function exigirSenha(req, res, next) {
  if (req.path.startsWith('/webhook')) return next();
  const operador = operadorAutenticado(req);
  if (operador) { req.operador = operador; return next(); }
  // Sem WWW-Authenticate: no PWA do iOS a janelinha do Basic nao aparece e
  // a tela fica branca. Navegacao vai para a tela de login; API recebe 401 JSON.
  res.set('Cache-Control', 'no-store');
  if (req.path.startsWith('/api/')) return res.status(401).json({ erro: 'nao autorizado' });
  const aceitaHtml = String(req.headers.accept || '').includes('text/html');
  if (req.method === 'GET' && (aceitaHtml || req.path === '/' || req.path === '/funil' || req.path === '/lista-negra'))
    return res.redirect(302, '/login');
  return res.status(401).json({ erro: 'nao autorizado' });
}
app.use(exigirSenha);
// (A assinatura do webhook ja foi conferida no topo do arquivo, antes
// de todos os tratadores - ver WEBHOOK SEGURO.)
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const conversas = new Map();
const mensagensPorWamid = new Map(); // wamid -> { telefone, mensagem }
// Identidade estavel de cada mensagem pra paginacao do historico:
// seq = id da linha no banco (carregado na subida e confirmado no
// INSERT). Mensagem nova ganha seq provisorio unico na hora e troca
// pelo id real quando grava. Cursor do historico = (ts, seq): duas
// mensagens no mesmo segundo nao se pulam nem se repetem ao rolar.
let contadorSeqMensagem = 0;
function garantirSeqMensagem(m) {
  if (!m || typeof m !== 'object') return m;
  if (!Number.isFinite(Number(m.seq)) || Number(m.seq) <= 0)
    m.seq = ++contadorSeqMensagem;
  else if (Number(m.seq) > contadorSeqMensagem)
    contadorSeqMensagem = Number(m.seq);
  return m;
}
function ordenarMensagens(msgs) {
  const lista = (msgs || []).slice();
  // Ja em ordem (caso comum): uma passada de conferencia em vez de
  // ordenar de novo a cada polling/relatorio com historico grande.
  let ordenada = true;
  for (let i = 1; i < lista.length; i++) {
    const a = lista[i - 1], b = lista[i];
    if ((Number(a.ts) || 0) > (Number(b.ts) || 0) ||
        ((Number(a.ts) || 0) === (Number(b.ts) || 0) &&
         (Number(a.seq) || 0) > (Number(b.seq) || 0))) { ordenada = false; break; }
  }
  if (!ordenada) lista.sort((a, b) =>
    (Number(a.ts) || 0) - (Number(b.ts) || 0) ||
    (Number(a.seq) || 0) - (Number(b.seq) || 0));
  return lista;
}
let carregandoBanco = false;
const { Pool } = require('pg');
// Banco com timeout: query/conexao pendurada nao trava envio, webhook
// nem campanha pra sempre. BANCO_TIMEOUT_MS so pra teste/ajuste fino.
const BANCO_TIMEOUT_MS = Math.min(120000, Math.max(1000, Number(process.env.BANCO_TIMEOUT_MS) || 15000));
// Certificado do banco: por padrao segue como antes (o Postgres
// gerenciado usa cadeia que o Node nao valida sozinho e trocar de uma
// vez derrubaria o painel). Com DATABASE_CA_CERT (PEM, pode vir com
// \n escapado) ou sslmode=verify-ca/verify-full na URL, a validacao
// liga de verdade. DATABASE_SSL_REJECT_UNAUTHORIZED=1 forca com a CA
// do sistema.
function sslBanco() {
  const caBruta = String(process.env.DATABASE_CA_CERT || '').trim();
  if (caBruta) return { rejectUnauthorized: true, ca: caBruta.replace(/\\n/g, '\n') };
  let sslmode = '';
  try { sslmode = new URL(process.env.DATABASE_URL).searchParams.get('sslmode') || ''; } catch (e) {}
  if (sslmode === 'verify-ca' || sslmode === 'verify-full' ||
      process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === '1')
    return { rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}
const banco = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslBanco(),
  max: 5,
  connectionTimeoutMillis: BANCO_TIMEOUT_MS,
  query_timeout: BANCO_TIMEOUT_MS,
  statement_timeout: BANCO_TIMEOUT_MS,
  idleTimeoutMillis: 30000
}) : null;
if (banco) banco.on('error', e => console.log('banco: erro em conexao ociosa', e.message));

// ===== AGUARDANDO: ABRIU, SAIU DA LISTA =====
// Pedido do Guaraci (2026-12-31): conforme ele abre a conversa que esta
// aguardando, ela sai da frente e o numero diminui (28 -> 27 -> 26),
// mesmo sem responder ainda. Fica so a numeracao exata de quem ele ainda
// nao abriu desde a ultima mensagem do cliente. Se o cliente mandar
// mensagem nova depois, a conversa volta a contar como aguardando.
// O estado "ja aberta/vista" mora no SERVIDOR (tabela conversas_vistas,
// criada de forma idempotente), pra valer igual no notebook e no celular:
// guardamos ate qual mensagem do cliente ele ja viu (visto_ate_ts).
// Definicao unica de "aguardando" em todo o painel (botao, badge do menu,
// lista filtrada e relatorios): ultima mensagem do cliente sem resposta
// de atendimento depois dela E conversa ainda nao aberta desde essa
// mensagem, fora as fechadas. Responder continua tirando, como antes.
const vistasAguardando = new Map(); // telefone -> visto_ate_ts
let promessaVistas = null;
function garantirVistasAguardando() {
  if (!banco) return Promise.resolve();
  if (!promessaVistas) {
    promessaVistas = (async () => {
      await banco.query('CREATE TABLE IF NOT EXISTS conversas_vistas (telefone TEXT PRIMARY KEY, visto_ate_ts BIGINT, visto_em BIGINT)');
      const r = await banco.query('SELECT telefone, visto_ate_ts FROM conversas_vistas');
      const agoraVista = Date.now();
      for (const l of r.rows) {
        // Timestamp futuro guardado (relogio adiantado/bug antigo) e
        // capado em agora e corrigido no banco: nao esconde mensagem nova.
        const bruto = Number(l.visto_ate_ts) || 0;
        const ts = Math.min(bruto, agoraVista);
        if (bruto > agoraVista)
          banco.query('UPDATE conversas_vistas SET visto_ate_ts=$1 WHERE telefone=$2 AND visto_ate_ts>$1',
            [agoraVista, l.telefone]).catch(e => console.log('erro corrigindo vista futura', e.message));
        if (ts > (vistasAguardando.get(l.telefone) || 0)) vistasAguardando.set(l.telefone, ts);
      }
    })().catch(e => { promessaVistas = null; console.log('erro carregando conversas vistas', e.message); });
  }
  return promessaVistas;
}
// Registra que a conversa foi aberta ate a mensagem do cliente de ts
// vistoAteTs. So avanca (nunca volta pra tras) e nunca passa da ultima
// mensagem do cliente que o servidor conhece: assim um relogio adiantado
// no aparelho nao esconde mensagem futura do cliente.
async function registrarVistaAguardando(telefone, vistoAteTs) {
  const tel = String(telefone || '').replace(/\D/g, '');
  let ts = Number(vistoAteTs) || 0;
  if (!tel || !Number.isFinite(ts) || ts <= 0) return 0;
  const conversa = conversas.get(tel);
  if (conversa) {
    let ultimaClienteTs = 0;
    for (const m of conversa.mensagens)
      if (m.de === 'cliente' && Number(m.ts) > ultimaClienteTs) ultimaClienteTs = Number(m.ts);
    if (!ultimaClienteTs) return vistasAguardando.get(tel) || 0;
    ts = Math.min(ts, ultimaClienteTs);
  } else {
    // Sem conversa conhecida, timestamp futuro nao entra: capa em agora
    // pra mensagem nova nao nascer escondida.
    ts = Math.min(ts, Date.now());
  }
  // Mesmo com conversa, visto alem de agora so vale ate a ultima
  // mensagem conhecida (acima); nunca alem disso.
  const vistoAtual = vistasAguardando.get(tel) || 0;
  if (vistoAtual > Date.now() && ts < vistoAtual) vistasAguardando.set(tel, ts);
  if (ts <= (vistasAguardando.get(tel) || 0)) return vistasAguardando.get(tel) || 0;
  vistasAguardando.set(tel, ts);
  try { cacheConversas.ts = 0; } catch (e) {}
  if (banco) {
    await garantirVistasAguardando();
    await banco.query(
      'INSERT INTO conversas_vistas (telefone, visto_ate_ts, visto_em) VALUES ($1,$2,$3) ' +
      'ON CONFLICT (telefone) DO UPDATE SET visto_ate_ts = GREATEST(conversas_vistas.visto_ate_ts, EXCLUDED.visto_ate_ts), visto_em = EXCLUDED.visto_em',
      [tel, ts, Date.now()]);
  }
  return ts;
}
garantirVistasAguardando();
garantirCacheModelosPersistente();
// ===== STATUS DE ENTREGA (ticks estilo WhatsApp) =====
// Cada mensagem enviada guarda o wamid que a Meta devolve e o status:
// sent (✓) -> delivered (✓✓ cinza) -> read (✓✓ azul); failed = nao entregou,
// com o motivo traduzido. O webhook da Meta avisa cada mudanca em
// value.statuses[]; aqui a mensagem certa e atualizada pelo wamid, sem
// regredir (read nao volta pra delivered; failed e terminal).
const ORDEM_STATUS = { sent: 1, delivered: 2, read: 3 };
function podeAvancarStatus(atual, novo) {
  if (!atual) return true;
  if (atual === 'failed') return novo === 'failed'; // so atualiza o motivo
  if (novo === 'failed') return atual === 'sent'; // ja entregue/lido nao vira falha
  return (ORDEM_STATUS[novo] || 0) > (ORDEM_STATUS[atual] || 0);
}
let promessaColunasStatus = null;
function garantirColunasStatus() {
  if (!banco) return Promise.resolve();
  if (!promessaColunasStatus) {
    promessaColunasStatus = (async () => {
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS wamid TEXT');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS status TEXT');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS erro_status TEXT');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS status_ts BIGINT');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS reacao_operador TEXT');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS reacao_cliente TEXT');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS encaminhada BOOLEAN');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS localizacao TEXT');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS modelo_info TEXT');
      await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS id_local TEXT');
      await banco.query('CREATE INDEX IF NOT EXISTS mensagens_wamid_idx ON mensagens (wamid)');
      // Chave unica do registro: mesmo wamid (ou mesmo id_local na mesma
      // conversa) nunca vira duas linhas, mesmo com timeout/retry do
      // INSERT. Se o banco antigo ja tiver duplicados, a criacao falha
      // sem derrubar nada: avisa no log e o INSERT segue com ON CONFLICT
      // (que simplesmente nao conflita ate o indice existir).
      for (const indice of [
        'CREATE UNIQUE INDEX IF NOT EXISTS mensagens_wamid_unico_idx ON mensagens (wamid) WHERE wamid IS NOT NULL',
        'CREATE UNIQUE INDEX IF NOT EXISTS mensagens_id_local_unico_idx ON mensagens (telefone, id_local) WHERE id_local IS NOT NULL'
      ]) {
        try { await banco.query(indice); }
        catch (e) { console.log('indice unico de mensagens nao criado (duplicado antigo no banco?):', e.message); }
      }
    })().catch(e => { promessaColunasStatus = null; throw e; });
  }
  return promessaColunasStatus;
}
async function gravarStatusNoBanco(m) {
  if (!banco || !m.wamid || !m.status) return;
  await garantirColunasStatus();
  if (m.status === 'failed') {
    await banco.query(
      "UPDATE mensagens SET status='failed', erro_status=$1, status_ts=$2 WHERE wamid=$3 AND (status IS NULL OR status='' OR status='sent' OR status='failed')",
      [m.erroStatus || null, m.statusTs || Date.now(), m.wamid]);
  } else {
    await banco.query(
      "UPDATE mensagens SET status=$1, erro_status=$2, status_ts=$3 WHERE wamid=$4 AND (status IS NULL OR status='' OR (CASE status WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 99 END) < $5)",
      [m.status, m.erroStatus || null, m.statusTs || Date.now(), m.wamid, ORDEM_STATUS[m.status] || 0]);
  }
}
const statusPendentesPorWamid = new Map(); // wamid -> {status,erroStatus,statusTs,telefone,ts}
function aplicarStatusPendente(m, telefone) {
  if (!m || !m.wamid) return;
  const pendente = statusPendentesPorWamid.get(m.wamid);
  if (!pendente) return;
  if (pendente.telefone && telefone &&
      String(pendente.telefone).replace(/\D/g, '') !== String(telefone).replace(/\D/g, '')) return;
  statusPendentesPorWamid.delete(m.wamid);
  if (podeAvancarStatus(m.status, pendente.status)) {
    m.status = pendente.status;
    m.statusTs = pendente.statusTs;
    m.erroStatus = pendente.status === 'failed' ? pendente.erroStatus : null;
  }
}
async function atualizarStatusMensagem(s) {
  const wamid = s && s.id;
  const novo = String((s && s.status) || '').toLowerCase();
  if (!wamid || !['sent', 'delivered', 'read', 'failed'].includes(novo)) return;
  const tsStatus = Number(s.timestamp) * 1000 || Date.now();
  const erroInfo = listaWebhook(s.errors)[0] || {};
  const erro = novo === 'failed'
    ? traduzirErroMeta(erroInfo.code, (erroInfo.error_data && erroInfo.error_data.details) || erroInfo.title || erroInfo.message)
    : null;
  const achada = mensagensPorWamid.get(wamid);
  const destinatario = String((s && s.recipient_id) || '').replace(/\D/g, '');
  if (achada && destinatario &&
      String(achada.telefone).replace(/\D/g, '') !== destinatario) return; // status de outro numero
  if (achada) {
    const m = achada.mensagem;
    if (!podeAvancarStatus(m.status, novo)) return;
    m.status = novo;
    m.statusTs = tsStatus;
    m.erroStatus = novo === 'failed' ? erro : null;
  } else {
    // Tick chegou ANTES do registro do envio (corrida Meta x servidor):
    // guarda pra aplicar quando a mensagem nascer, nao fica preso no
    // "enviado". Vale 1h e tem teto de tamanho.
    const anterior = statusPendentesPorWamid.get(wamid);
    if (!anterior || podeAvancarStatus(anterior.status, novo))
      statusPendentesPorWamid.set(wamid, { status: novo, erroStatus: erro,
        statusTs: tsStatus, telefone: destinatario, ts: Date.now() });
    if (statusPendentesPorWamid.size > 1000) {
      const agoraP = Date.now();
      for (const [k, v] of statusPendentesPorWamid)
        if (agoraP - v.ts > 60 * 60 * 1000) statusPendentesPorWamid.delete(k);
      while (statusPendentesPorWamid.size > 1000)
        statusPendentesPorWamid.delete(statusPendentesPorWamid.keys().next().value);
    }
  }
  // Grava mesmo se a mensagem nao estiver na memoria (ex.: restart): o
  // UPDATE acha a linha pelo wamid. Se a linha ainda nao existe, o
  // pendente acima + o INSERT capturando o status resolvem.
  if (banco) await gravarStatusNoBanco({ wamid: wamid, status: novo, erroStatus: erro, statusTs: tsStatus });
  try { cacheConversas.ts = 0; } catch (e) {}
}
// ===== REACAO COM EMOJI (estilo WhatsApp) =====
// Operador reage pela tela (POST /api/reagir envia pra Meta) e o cliente
// reage pelo webhook (type 'reaction'). As duas ficam guardadas na propria
// mensagem (colunas reacao_operador/reacao_cliente), pelo wamid, e voltam
// ao reabrir a conversa e depois de restart/deploy. Emoji vazio = removeu.
async function aplicarReacao(wamid, quem, emoji, telefoneRemetente, tsEvento, idEvento) {
  // Lote A: reacao duplicada/atrasada nao desfaz reacao mais nova
  // (ex.: tirou o emoji e o webhook velho com emoji chega depois).
  const chaveReacao = 'reacao:' + quem + ':' + wamid;
  if (tsEvento || idEvento) {
    if (decisaoWebhookAntiga(chaveReacao, tsEvento || Date.now(), idEvento)) return false;
    registrarDecisaoWebhook(chaveReacao, tsEvento || Date.now(), idEvento);
  } else registrarDecisaoWebhook(chaveReacao, Date.now(), null);
  if (!wamid || !['operador', 'cliente'].includes(quem)) return false;
  const valor = emoji ? String(emoji) : null;
  const achada = mensagensPorWamid.get(wamid);
  const remetente = String(telefoneRemetente || '').replace(/\D/g, '');
  // Reacao de cliente so vale na conversa DELE: wamid de outra conversa
  // nao recebe reacao de terceiro.
  if (quem === 'cliente' && remetente && achada &&
      String(achada.telefone).replace(/\D/g, '') !== remetente) return false;
  if (achada) {
    if (quem === 'operador') achada.mensagem.reacaoOperador = valor;
    else achada.mensagem.reacaoCliente = valor;
  }
  if (banco) {
    await garantirColunasStatus();
    const coluna = quem === 'operador' ? 'reacao_operador' : 'reacao_cliente';
    const r = (quem === 'cliente' && remetente)
      ? await banco.query('UPDATE mensagens SET ' + coluna + '=$1 WHERE wamid=$2 AND telefone=$3', [valor, wamid, remetente])
      : await banco.query('UPDATE mensagens SET ' + coluna + '=$1 WHERE wamid=$2', [valor, wamid]);
    if (!achada && r.rowCount === 0) return false;
  } else if (!achada) return false;
  try { cacheConversas.ts = 0; } catch (e) {}
  return true;
}
async function buscarIdMensagemJaGravada(telefone, m) {
  try {
    if (m.wamid) {
      const r = await banco.query('SELECT id FROM mensagens WHERE wamid = $1 ORDER BY id ASC LIMIT 1', [m.wamid]);
      if (r.rows.length) return Number(r.rows[0].id);
    }
    if (m.idLocal) {
      const r = await banco.query('SELECT id FROM mensagens WHERE telefone = $1 AND id_local = $2 ORDER BY id ASC LIMIT 1', [telefone, m.idLocal]);
      if (r.rows.length) return Number(r.rows[0].id);
    }
  } catch (e) {}
  return null;
}
// Falha transitoria do banco (conexao/timeout/restart do Postgres) nao
// pode perder a mensagem no proximo restart do painel: tenta de novo
// com espera crescente. O INSERT e idempotente (ON CONFLICT + indice
// unico por wamid/id_local), entao repetir nao duplica. Erro de dados/
// restricao nao repete. A escrita conta como ativa durante as tentativas,
// entao a restauracao espera drenar (teto total abaixo dos 2 min dela).
function erroBancoTransitorio(e) {
  if (!e) return false;
  const codigo = String(e.code || '');
  if (/^(22|23|42)/.test(codigo)) return false; // dados/restricao/schema
  return !codigo || ['57014', '08000', '08003', '08006', '57P01', '57P03',
    '53300', '53400'].includes(codigo) ||
    /timeout|connection|terminat|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE/i.test(e.message || '');
}
async function salvarNoBanco(telefone, nome, m) {
  if (!banco || carregandoBanco) return;
  const liberarEscrita = iniciarEscritaFundo();
  try {
    const baseMs = Math.max(0, Number(process.env.SALVAR_BANCO_RETRY_MS) || 2000);
    for (let tentativa = 0; ; tentativa++) {
      try {
        const gravou = await salvarNoBancoInterno(telefone, nome, m);
        if (gravou !== false) { delete m.erroGravacaoBanco; return gravou; }
        if (tentativa >= 4) break;
      } catch (e) {
        if (tentativa >= 4 || !erroBancoTransitorio(e)) break;
        console.log('banco: salvar mensagem falhou (tentativa ' + (tentativa + 1) + '), tentando de novo', e.message);
      }
      m._gravacaoBancoIniciada = false;
      await new Promise(r => setTimeout(r, baseMs * Math.pow(2, tentativa)));
    }
    m.erroGravacaoBanco = 'Não consegui gravar esta mensagem no banco. Ela está na tela agora, mas pode sumir num reinício do servidor.';
    try { registrarErro(telefone, '', 'Mensagem não gravada no banco', 'A mensagem está na conversa agora, mas pode sumir se o servidor reiniciar. Confere o banco.'); } catch (e) {}
    try { cacheConversas.ts = 0; } catch (e) {}
    return false;
  } finally { liberarEscrita(); }
}
async function salvarNoBancoInterno(telefone, nome, m) {
  let inseriu = false;
  // Mesmo objeto nunca tenta gravar duas vezes (push repetido/retry).
  if (m._gravacaoBancoIniciada) return;
  m._gravacaoBancoIniciada = true;
  const sqlCompleto = 'INSERT INTO mensagens (telefone, nome, de, texto, tipo, midia_id, ts, operador, wamid, status, erro_status, status_ts, reacao_operador, reacao_cliente, encaminhada, localizacao, modelo_info, id_local) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING RETURNING id';
  const valoresCompletos = () => [telefone, nome, m.de, m.texto, m.tipo || null, m.midiaId || null, m.ts || Date.now(), m.operador || null,
    m.wamid || null, m.status || null, m.erroStatus || null, m.statusTs || null,
    m.reacaoOperador || null, m.reacaoCliente || null, m.encaminhada ? true : null, m.localizacao ? JSON.stringify(m.localizacao) : null,
    m.modeloInfo ? JSON.stringify(m.modeloInfo) : null, m.idLocal || null];
  try {
    await garantirColunasStatus();
    const statusCapturado = m.status || null, erroCapturado = m.erroStatus || null;
    let inserida;
    try {
      inserida = await banco.query(sqlCompleto, valoresCompletos());
    } catch (e) {
      // Timeout/conexao: nao sei se gravou. Repetir o MESMO insert e
      // seguro (ON CONFLICT DO NOTHING + indice unico por wamid/id_local):
      // se a primeira tentativa tinha gravado, a segunda nao duplica.
      // NUNCA cair num insert "minimo" sem wamid/id_local nesse caso,
      // que era o caminho que duplicava a mensagem no historico.
      const incerto = !e.code || ['57014', '08000', '08003', '08006', '57P01', '57P03'].includes(String(e.code)) ||
        /timeout|connection|terminat/i.test(e.message || '');
      if (!incerto) throw e;
      inserida = await banco.query(sqlCompleto, valoresCompletos());
    }
    let idGravado = inserida.rows[0] && inserida.rows[0].id ? Number(inserida.rows[0].id) : null;
    if (!idGravado) idGravado = await buscarIdMensagemJaGravada(telefone, m); // ja existia (conflito)
    // seq provisorio vira o id real da linha: cursor igual apos restart.
    if (idGravado) {
      m.seq = idGravado;
      if (m.seq > contadorSeqMensagem) contadorSeqMensagem = m.seq;
    }
    // O status pode ter avancado (webhook) enquanto o INSERT rodava.
    if (m.wamid && ((m.status || null) !== statusCapturado || (m.erroStatus || null) !== erroCapturado))
      await gravarStatusNoBanco(m).catch(e => console.log('erro gravando status', e.message));
  } catch (e) {
    // Fallback minimo SO quando o erro prova que nada gravou (coluna/
    // tabela faltando num banco antigo): ai o insert sem as colunas
    // novas ainda salva a mensagem. Qualquer outro erro (inclusive
    // timeout apos o retry) nao insere de novo pra nao duplicar.
    if (e.code !== '42703' && e.code !== '42P01') {
      // Transitorio sobe pro retry de salvarNoBanco (insert idempotente,
      // nao duplica). O resto fica so no log, sem repetir.
      if (erroBancoTransitorio(e)) throw e;
      console.log('erro salvando no banco (sem repetir insert pra nao duplicar)', e.message);
      return;
    }
    try {
      const inserida = await banco.query('INSERT INTO mensagens (telefone, nome, de, texto, tipo, midia_id, ts, operador) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id', [telefone, nome, m.de, m.texto, m.tipo || null, m.midiaId || null, m.ts || Date.now(), m.operador || null]);
      if (inserida.rows[0] && inserida.rows[0].id) m.seq = Number(inserida.rows[0].id);
    }
    catch (e2) { console.log('erro salvando no banco', e2.message); return false; }
  }
}
// Envio rapido: a bolha nasce na tela na hora (otimista) com um idLocal.
// O servidor guarda esse id na mensagem: o polling reconhece a mesma
// bolha (nao duplica) e "tentar de novo" reaproveita o registro que
// falhou em vez de criar outro no historico/banco.
function idLocalDoPedido(req) {
  const id = String((req.body && req.body.idLocal) || '').trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : null;
}
// Mesmo idLocal nunca chama a Meta duas vezes: envio simultaneo ou
// "tentar de novo" apos timeout reaproveita o resultado do primeiro.
// Sucesso fica guardado 10 min; falha libera pra tentar de verdade.
const enviosMetaPorIdLocal = new Map();
// Lote A: anti-duplicacao PERSISTENTE no banco. A memoria (10 min) nao
// bastava: restart no meio + "tentar de novo" com o mesmo idLocal
// enviava de novo. Agora a intencao grava ANTES de chamar a Meta
// (estado 'enviando'); sucesso grava o wamid; incerto fica 'incerto'
// e nunca reenvia; recusa clara vira 'falha' e libera retry legitimo.
let promessaEnviosIdempotentes = null;
function garantirEnviosIdempotentes() {
  if (!banco) return Promise.resolve(false);
  if (!promessaEnviosIdempotentes) {
    promessaEnviosIdempotentes = banco.query(
      'CREATE TABLE IF NOT EXISTS envios_idempotentes (telefone TEXT, id_local TEXT, estado TEXT, wamid TEXT, erro TEXT, ts BIGINT, atualizado_em BIGINT, PRIMARY KEY (telefone, id_local))')
      .then(() => true)
      .catch(e => { promessaEnviosIdempotentes = null; throw e; });
  }
  return promessaEnviosIdempotentes;
}
async function reservarEnvioIdempotente(telefone, idLocal) {
  // Devolve {reservado:true} se pode enviar, ou {resultado} / lanca
  // erro incerto se ja enviou/ficou incerto antes (inclusive restart).
  if (!banco) return { reservado: true, semBanco: true };
  try { await garantirEnviosIdempotentes(); }
  catch (e) {
    const erro = new Error('Banco de dados indisponível agora: não enviei pra não duplicar a mensagem. Tenta de novo daqui a pouco.');
    erro.codigoMeta = 'banco-indisponivel';
    throw erro;
  }
  const tel = String(telefone || '').replace(/\D/g, '');
  const ins = await banco.query(
    "INSERT INTO envios_idempotentes (telefone, id_local, estado, ts, atualizado_em) VALUES ($1,$2,'enviando',$3,$3) ON CONFLICT (telefone, id_local) DO NOTHING RETURNING estado",
    [tel, idLocal, Date.now()]);
  if (ins.rows.length) return { reservado: true };
  const r = await banco.query(
    'SELECT estado, wamid, erro FROM envios_idempotentes WHERE telefone=$1 AND id_local=$2',
    [tel, idLocal]);
  const reg = r.rows[0] || {};
  if (reg.estado === 'enviado')
    return { resultado: { messages: reg.wamid ? [{ id: reg.wamid }] : [],
      ok: true, status: 'sent', wamid: reg.wamid || null, duplicado: true } };
  if (reg.estado === 'falha') {
    // Recusa clara anterior: assume a reserva de novo, atomicamente.
    const upd = await banco.query(
      "UPDATE envios_idempotentes SET estado='enviando', erro=NULL, atualizado_em=$3 WHERE telefone=$1 AND id_local=$2 AND estado='falha' RETURNING estado",
      [tel, idLocal, Date.now()]);
    if (upd.rows.length) return { reservado: true };
  }
  const erro = new Error('Esse envio já foi tentado e ficou INCERTO (pode ter chegado). Não reenviei pra não duplicar. Confere a conversa antes de mandar de novo.');
  erro.codigoMeta = 'rede-incerto';
  erro.incerto = true;
  throw erro;
}
async function concluirEnvioIdempotente(telefone, idLocal, estado, wamid, erroMsg) {
  if (!banco) return;
  try {
    await garantirEnviosIdempotentes();
    await banco.query(
      'UPDATE envios_idempotentes SET estado=$3, wamid=$4, erro=$5, atualizado_em=$6 WHERE telefone=$1 AND id_local=$2',
      [String(telefone || '').replace(/\D/g, ''), idLocal, estado,
       wamid || null, erroMsg ? String(erroMsg).slice(0, 500) : null, Date.now()]);
  } catch (e) { console.log('envio idempotente: erro gravando desfecho', e.message); }
}
async function chamarMetaUmaVez(telefone, idLocal, executar) {
  if (!idLocal) return executar();
  const chave = String(telefone || '') + '|' + idLocal;
  const existente = enviosMetaPorIdLocal.get(chave);
  if (existente) return existente.promessa;
  const promessa = (async () => {
    const reserva = await reservarEnvioIdempotente(telefone, idLocal);
    if (reserva.resultado) return reserva.resultado;
    try {
      const resultado = await executar();
      const wamid = (resultado && (resultado.wamid ||
        (resultado.messages && resultado.messages[0] && resultado.messages[0].id))) || null;
      await concluirEnvioIdempotente(telefone, idLocal, 'enviado', wamid, null);
      return resultado;
    } catch (e) {
      const incerto = !!(e && (e.incerto || e.codigoMeta === 'timeout' ||
        e.codigoMeta === 'rede-incerto'));
      await concluirEnvioIdempotente(telefone, idLocal,
        incerto ? 'incerto' : 'falha', null, e && e.message);
      throw e;
    }
  })();
  enviosMetaPorIdLocal.set(chave, { promessa: promessa, ts: Date.now() });
  podarMapa(enviosMetaPorIdLocal, 1000);
  try {
    const resultado = await promessa;
    setTimeout(() => {
      const atual = enviosMetaPorIdLocal.get(chave);
      if (atual && atual.promessa === promessa) enviosMetaPorIdLocal.delete(chave);
    }, 10 * 60 * 1000).unref?.();
    return resultado;
  } catch (e) {
    // Incerto (timeout/rede): guarda na memoria tambem; o banco ja
    // guarda pra sempre. Recusa clara libera o retry.
    if (e && (e.incerto || e.codigoMeta === 'timeout' || e.codigoMeta === 'rede-incerto')) {
      setTimeout(() => {
        const atual = enviosMetaPorIdLocal.get(chave);
        if (atual && atual.promessa === promessa) enviosMetaPorIdLocal.delete(chave);
      }, 10 * 60 * 1000).unref?.();
    } else enviosMetaPorIdLocal.delete(chave);
    throw e;
  }
}
// Audio gravado/arquivo manual: mesma anti-duplicacao do texto/modelo.
// idLocal vem na query ou no cabecalho x-id-local; sem ele (cliente
// antigo em cache), a chave deriva do conteudo+destino+tipo e vale
// enquanto envia + 60s apos sucesso (clique duplo/retry nao envia 2x,
// reenvio de proposito depois disso continua possivel).
function idLocalMidiaDoPedido(req) {
  const bruto = String((req.query && req.query.idLocal) ||
    (req.headers && req.headers['x-id-local']) || '').trim();
  return /^[A-Za-z0-9_-]{8,64}$/.test(bruto) ? bruto : null;
}
const enviosMidiaPorHash = new Map();
async function enviarMidiaUmaVez(telefone, idLocal, assinaturaConteudo, executar) {
  if (idLocal) return chamarMetaUmaVez(telefone, idLocal, executar);
  const chave = String(telefone || '') + '|' + assinaturaConteudo;
  const existente = enviosMidiaPorHash.get(chave);
  if (existente) return existente.promessa;
  const promessa = (async () => executar())();
  enviosMidiaPorHash.set(chave, { promessa: promessa, ts: Date.now() });
  podarMapa(enviosMidiaPorHash, 1000);
  try {
    const resultado = await promessa;
    const timer = setTimeout(() => {
      const atual = enviosMidiaPorHash.get(chave);
      if (atual && atual.promessa === promessa) enviosMidiaPorHash.delete(chave);
    }, 60 * 1000);
    if (timer.unref) timer.unref();
    return resultado;
  } catch (e) {
    if (e && (e.incerto || e.codigoMeta === 'timeout' || e.codigoMeta === 'rede-incerto')) {
      const timer = setTimeout(() => {
        const atual = enviosMidiaPorHash.get(chave);
        if (atual && atual.promessa === promessa) enviosMidiaPorHash.delete(chave);
      }, 10 * 60 * 1000);
      if (timer.unref) timer.unref();
    } else enviosMidiaPorHash.delete(chave);
    throw e;
  }
}
function assinaturaConteudoMidia(buffer, partes) {
  return crypto.createHash('sha256').update(buffer || Buffer.alloc(0))
    .update('|' + (partes || []).join('|')).digest('hex').slice(0, 32);
}
function registrarEnvioOperador(telefone, registro) {
  const c = pegarConversa(telefone);
  if (registro.idLocal) {
    const existente = c.mensagens.find(m => m.idLocal === registro.idLocal);
    if (existente) {
      // Lote A: repeticao/retry NUNCA apaga o que ja foi enviado. Se o
      // registro guardado ja tem wamid/status de enviado e o novo vem
      // como falha/sem wamid, o historico continua mostrando o
      // ENVIADO (antes a falha sobrescrevia e parecia que nao foi).
      const jaEnviado = existente.wamid &&
        ['sent', 'delivered', 'read'].includes(String(existente.status || '').toLowerCase());
      if (jaEnviado && (registro.status === 'failed' || !registro.wamid)) {
        try { cacheConversas.ts = 0; } catch (e) {}
        return existente;
      }
      Object.assign(existente, registro);
      aplicarStatusPendente(existente, telefone);
      if (existente.wamid) mensagensPorWamid.set(existente.wamid, { telefone: telefone, mensagem: existente });
      try { cacheConversas.ts = 0; } catch (e) {}
      if (banco && !carregandoBanco) {
        acompanharFundo((async () => {
          const baseMs = Math.max(0, Number(process.env.SALVAR_BANCO_RETRY_MS) || 2000);
          for (let tentativa = 0; ; tentativa++) {
            try {
              await garantirColunasStatus();
              await banco.query(
          'UPDATE mensagens SET texto=$1, tipo=$2, ts=$3, operador=$4, wamid=$5, status=$6, erro_status=$7, status_ts=$8, modelo_info=$9, midia_id=$10, localizacao=$11, encaminhada=$12 WHERE id_local=$13 AND telefone=$14',
          [existente.texto, existente.tipo || null, existente.ts, existente.operador || null,
           existente.wamid || null, existente.status || null, existente.erroStatus || null,
           existente.statusTs || null, existente.modeloInfo ? JSON.stringify(existente.modeloInfo) : null,
           existente.midiaId || null,
           existente.localizacao ? JSON.stringify(existente.localizacao) : null,
           existente.encaminhada ? true : null,
           registro.idLocal, telefone]);
              return;
            } catch (e) {
              if (tentativa >= 4 || !erroBancoTransitorio(e)) throw e;
              await new Promise(r => setTimeout(r, baseMs * Math.pow(2, tentativa)));
            }
          }
        })().catch(e => { console.log('erro atualizando envio no banco', e.message);
          try { registrarErro(telefone, '', 'Envio não atualizado no banco', 'A mensagem foi enviada, mas o registro no banco falhou e pode ficar desatualizado num reinício.'); } catch (e2) {} }));
      }
      return existente;
    }
  }
  c.mensagens.push(registro);
  return registro;
}
function pegarConversa(telefone, nome, opcoesNome) {
  if (!conversas.has(telefone)) {
    const nova = { telefone, nome: nome || telefone, mensagens: [] };
    const pushOriginal = nova.mensagens.push.bind(nova.mensagens);
    nova.mensagens.push = function (...msgs) {
      msgs.forEach(garantirSeqMensagem);
      const r = pushOriginal(...msgs);
      // Mensagem nova (cliente ou resposta): a lista nao pode ficar com o
      // cache de 1,5s mostrando o estado anterior (aguardando/contador).
      try { cacheConversas.ts = 0; } catch (e) {}
      msgs.forEach(m => {
        if (m.wamid) {
          aplicarStatusPendente(m, nova.telefone);
          mensagensPorWamid.set(m.wamid, { telefone: nova.telefone, mensagem: m });
        }
        const promessaSalvar = salvarNoBanco(nova.telefone, nova.nome, m);
        try {
          Object.defineProperty(m, '_salvandoBanco', {
            value: promessaSalvar, enumerable: false, configurable: true, writable: true });
        } catch (e) {}
      });
      return r;
    };
    conversas.set(telefone, nova);
  }
  const c = conversas.get(telefone);
  if (nome) {
    // Lote A: nome manual da ficha/nome salvo NUNCA e sobrescrito pelo
    // nome do perfil do WhatsApp (webhook) nem por nome de campanha.
    let nomeManual = '';
    try {
      const ficha = (typeof fichasContatos !== 'undefined') ? fichasContatos.get(telefone) : null;
      nomeManual = (ficha && ficha.nome) || cacheNomesSalvos.get(telefone) || '';
    } catch (e) {}
    c.nome = (opcoesNome && opcoesNome.manual) ? nome : (nomeManual || nome);
  }
  return c;
}
// Carga das mensagens PAGINADA por id (1000 por vez): a consulta unica
// antiga estourava o timeout curto do banco com historico grande, caia
// no catch e o painel subia VAZIO fingindo sucesso. Agora cada pagina
// cabe no timeout e entra pagina a pagina (falha no meio nao conclui
// a carga nem duplica na nova tentativa) e
// falha de verdade NAO conclui a carga inicial: tenta de novo com
// espera crescente e a fila do webhook continua segurando, com aviso
// claro no log e em /api/versao (cargaBancoErro).
let timerRetryCargaBanco = null;
async function carregarBancoUmaVez() {
  await banco.query('CREATE TABLE IF NOT EXISTS mensagens (id SERIAL PRIMARY KEY, telefone TEXT, nome TEXT, de TEXT, texto TEXT, tipo TEXT, midia_id TEXT, ts BIGINT)');
  await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS operador TEXT');
  await garantirColunasStatus();
  await banco.query('CREATE TABLE IF NOT EXISTS etiquetas_conversas (telefone TEXT PRIMARY KEY, etiqueta INT, sub10 INT)');
  await garantirTabelaConfig();
  await banco.query('CREATE INDEX IF NOT EXISTS mensagens_telefone_ts_idx ON mensagens (telefone, ts)');
  // Pagina a pagina direto pra memoria (sem juntar TODAS as linhas
  // antes: com historico grande isso dobrava a memoria na subida).
  // Falha no meio: a carga nao conclui, o webhook segue na fila e a
  // nova tentativa nao duplica o que ja entrou (dedupe por seq/wamid/
  // idLocal reconstruido da memoria). carregandoBanco so fica ligado
  // no trecho sincrono de cada pagina: envio do operador entre uma
  // pagina e outra continua salvando normalmente.
  const jaNaMemoria = new Set();
  for (const c of conversas.values()) for (const m of c.mensagens) {
    if (m.seq) jaNaMemoria.add('seq:' + Number(m.seq));
    if (m.wamid) jaNaMemoria.add('wamid:' + m.wamid);
    if (m.idLocal) jaNaMemoria.add('idLocal:' + m.idLocal);
  }
  let ultimoId = 0, totalLinhas = 0;
  for (;;) {
    const r = await banco.query(
      'SELECT id, telefone, nome, de, texto, tipo, midia_id, ts, operador, wamid, status, erro_status, status_ts, reacao_operador, reacao_cliente, encaminhada, localizacao, modelo_info, id_local FROM mensagens WHERE id > $1 ORDER BY id ASC LIMIT 1000',
      [ultimoId]);
    if (!r.rows.length) break;
    totalLinhas += r.rows.length;
    ultimoId = Number(r.rows[r.rows.length - 1].id) || ultimoId;
    carregandoBanco = true;
    try {
      for (const l of r.rows) {
        if ((l.id && jaNaMemoria.has('seq:' + Number(l.id))) ||
            (l.wamid && jaNaMemoria.has('wamid:' + l.wamid)) ||
            (l.id_local && jaNaMemoria.has('idLocal:' + l.id_local))) continue;
        if (l.id) jaNaMemoria.add('seq:' + Number(l.id));
        if (l.wamid) jaNaMemoria.add('wamid:' + l.wamid);
        if (l.id_local) jaNaMemoria.add('idLocal:' + l.id_local);
        const conversa = pegarConversa(l.telefone, l.nome);
        conversa.mensagens.push({
          seq: l.id ? Number(l.id) : null,
          de: l.de, texto: l.texto, tipo: l.tipo, midiaId: l.midia_id, ts: Number(l.ts), operador: l.operador,
          wamid: l.wamid || null, status: l.status || null, erroStatus: l.erro_status || null,
          statusTs: l.status_ts ? Number(l.status_ts) : null,
          reacaoOperador: l.reacao_operador || null, reacaoCliente: l.reacao_cliente || null,
          encaminhada: !!l.encaminhada, idLocal: l.id_local || null,
          modeloInfo: (() => { try { return l.modelo_info ? JSON.parse(l.modelo_info) : null; } catch (e) { return null; } })(),
          localizacao: (() => { try { return l.localizacao ? JSON.parse(l.localizacao) : null; } catch (e) { return null; } })()
        });
      }
    } finally { carregandoBanco = false; }
    if (r.rows.length < 1000) break;
  }
  console.log('banco carregado:', totalLinhas, 'mensagens');
  return totalLinhas;
}
async function carregarBanco(tentativas) {
  if (!banco) {
    console.log('sem DATABASE_URL, rodando so na memoria');
    cargaBancoOk = true; cargaBancoErro = '';
    concluirCargaInicial();
    return true;
  }
  const maxTentativas = Math.max(1, Number(tentativas) || 3);
  let ultimoErro = null;
  for (let tentativa = 1; tentativa <= maxTentativas; tentativa++) {
    try {
      await carregarBancoUmaVez();
      cargaBancoOk = true; cargaBancoErro = '';
      concluirCargaInicial();
      return true;
    } catch (e) {
      carregandoBanco = false;
      ultimoErro = e;
      cargaBancoOk = false;
      cargaBancoErro = e.message;
      console.log('ERRO carregando banco (tentativa ' + tentativa + '/' + maxTentativas + '): ' +
        e.message + ' - o painel NAO subiu vazio fingindo sucesso; webhook continua na fila.');
      if (tentativa < maxTentativas)
        await new Promise(r => setTimeout(r, Math.min(30000, 3000 * tentativa)));
    }
  }
  // Nao conclui a carga inicial: agenda nova rodada em segundo plano.
  if (!timerRetryCargaBanco) {
    timerRetryCargaBanco = setTimeout(() => {
      timerRetryCargaBanco = null;
      carregarBanco(3).catch(e => console.log('erro na nova tentativa de carga do banco', e.message));
    }, 30000);
    if (timerRetryCargaBanco.unref) timerRetryCargaBanco.unref();
    console.log('AVISO: carga do banco falhou (' + (ultimoErro && ultimoErro.message) +
      '); nova tentativa em 30s, webhook segue enfileirado sem duplicar nem sumir.');
  }
  return false;
}
carregarBanco();
garantirSessoesRevogadas();

// ===== NOTIFICACOES PUSH (Web Push, sem dependencia nova) =====
// Avisa no celular quando chega mensagem de cliente. Chaves VAPID: usa
// VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY (base64url) se existirem; senao gera
// uma vez e guarda na tabela push_config do Postgres (sobrevive a deploy).
// Sem banco, gera em memoria: inscricoes caem no restart e o painel
// reinscreve sozinho ao abrir (se a permissao ja estiver concedida).
// Notifica somente o Guaraci (operador unico). Inscricoes antigas de
// outro operador que estejam no banco nao recebem mais nada.
const pushSubsMemoria = new Map();
// Anti-SSRF do push: mesmo logado, so aceita endpoint HTTPS dos servicos
// de push conhecidos (FCM/Chrome, Mozilla/Firefox, Apple/Safari-iOS,
// WNS/Windows-Edge). Endpoint pra localhost, rede interna, IP ou site
// qualquer e recusado na inscricao, ignorado ao reler do banco e nunca
// recebe POST no envio. Sem credencial na URL e sem porta fora a 443.
function endpointPushValido(endpoint) {
  try {
    const bruto = String(endpoint || '');
    if (!bruto || bruto.length > 2048) return false;
    const u = new URL(bruto);
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    const host = u.hostname.toLowerCase();
    return host === 'fcm.googleapis.com' ||
      host === 'web.push.apple.com' || host.endsWith('.push.apple.com') ||
      host === 'push.services.mozilla.com' || host.endsWith('.push.services.mozilla.com') ||
      host === 'notify.windows.com' || host.endsWith('.notify.windows.com') ||
      host.endsWith('.wns.windows.com');
  } catch (e) { return false; }
}
const pushDedup = new Map();
let pushVapid = null;
let pushProntoPromise = null;
let pushBancoCarregado = false; // false = reler subs/config na proxima
function b64urlParaBuffer(v) { return Buffer.from(String(v).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
function bufferParaB64url(b) { return Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function montarVapid(publicaB64, privadaB64) {
  try {
    const pub = b64urlParaBuffer(publicaB64), priv = b64urlParaBuffer(privadaB64);
    if (pub.length !== 65 || pub[0] !== 4 || priv.length !== 32) return null;
    return { publicaB64: bufferParaB64url(pub), privadaB64: bufferParaB64url(priv), publicaBytes: pub };
  } catch (e) { return null; }
}
function gerarVapid() {
  const par = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwkPub = par.publicKey.export({ format: 'jwk' });
  const jwkPriv = par.privateKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), b64urlParaBuffer(jwkPub.x), b64urlParaBuffer(jwkPub.y)]);
  return montarVapid(bufferParaB64url(pub), jwkPriv.d);
}
// Origem da chave VAPID em memoria: 'env' | 'banco' | 'memoria' (sem
// banco). Chave nova so nasce com CERTEZA de que nao existe uma guardada
// (leitura do banco com sucesso e vazia/invalida): falha transitoria de
// banco na subida NAO troca a chave em memoria nem quebra as inscricoes
// existentes - push fica indisponivel com erro claro ate o banco voltar.
let pushVapidOrigem = '';
async function garantirPush() {
  if (pushVapid && (!banco || pushBancoCarregado)) return pushVapid;
  if (pushProntoPromise) return pushProntoPromise;
  pushProntoPromise = (async () => {
    if (!pushVapid && process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      pushVapid = montarVapid(process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
      if (pushVapid) pushVapidOrigem = 'env';
      else console.log('push: VAPID_PUBLIC_KEY/PRIVATE_KEY invalidas, usando a chave do banco');
    }
    if (!banco) {
      if (!pushVapid) {
        pushVapid = gerarVapid();
        pushVapidOrigem = 'memoria';
        console.log('push: chaves VAPID em memoria (sem banco, inscricoes caem no restart)');
      }
      return pushVapid;
    }
    try {
      await banco.query('CREATE TABLE IF NOT EXISTS push_config (chave TEXT PRIMARY KEY, valor TEXT)');
      await banco.query('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT, auth TEXT, operador TEXT, criado_em BIGINT)');
      if (!pushVapid) {
        const r = await banco.query("SELECT chave, valor FROM push_config WHERE chave IN ('vapid_publica','vapid_privada')");
        const mapa = {}; for (const l of r.rows) mapa[l.chave] = l.valor;
        if (mapa.vapid_publica && mapa.vapid_privada) {
          pushVapid = montarVapid(mapa.vapid_publica, mapa.vapid_privada);
          if (pushVapid) pushVapidOrigem = 'banco';
          else console.log('push: chave VAPID guardada no banco esta invalida, gerando uma nova (inscricoes antigas precisam ser refeitas)');
        }
      }
      if (!pushVapid) {
        // Leitura deu certo e nao ha chave valida: ai sim gera e grava.
        // DO NOTHING + reler: se outra instancia gravou primeiro, adota
        // a dela em vez de trocar a chave por baixo das inscricoes.
        const nova = gerarVapid();
        await banco.query(
          "INSERT INTO push_config (chave, valor) VALUES ('vapid_publica',$1),('vapid_privada',$2) ON CONFLICT (chave) DO NOTHING",
          [nova.publicaB64, nova.privadaB64]);
        const r2 = await banco.query("SELECT chave, valor FROM push_config WHERE chave IN ('vapid_publica','vapid_privada')");
        const mapa2 = {}; for (const l of r2.rows) mapa2[l.chave] = l.valor;
        const adotada = montarVapid(mapa2.vapid_publica, mapa2.vapid_privada);
        if (adotada && adotada.publicaB64 !== nova.publicaB64) {
          pushVapid = adotada; // outra instancia venceu: vale a guardada
        } else if (adotada) {
          pushVapid = nova;
          console.log('push: chaves VAPID geradas e salvas no banco');
        } else {
          // Gravou parcial/invalido (ex.: so uma das chaves existia):
          // completa o par novo de uma vez.
          await banco.query(
            "INSERT INTO push_config (chave, valor) VALUES ('vapid_publica',$1),('vapid_privada',$2) ON CONFLICT (chave) DO UPDATE SET valor=EXCLUDED.valor",
            [nova.publicaB64, nova.privadaB64]);
          pushVapid = nova;
          console.log('push: chaves VAPID geradas e salvas no banco (par antigo incompleto/invalido)');
        }
        pushVapidOrigem = 'banco';
      }
      const subs = await banco.query('SELECT endpoint, p256dh, auth, operador FROM push_subs');
      for (const l of subs.rows) {
        if (!endpointPushValido(l.endpoint)) continue; // inscricao antiga/forjada nao volta
        pushSubsMemoria.set(l.endpoint, { endpoint: l.endpoint, p256dh: l.p256dh, auth: l.auth, operador: l.operador });
      }
      pushBancoCarregado = true;
      return pushVapid;
    } catch (e) {
      // Falha transitoria: NAO gera chave nova em memoria (quebraria as
      // inscricoes) e NAO marca como carregado: relê na proxima chamada.
      pushBancoCarregado = false;
      console.log('push: erro acessando banco, relendo na proxima (chave atual preservada)', e.message);
      if (pushVapid) return pushVapid; // chave conhecida continua valendo
      throw new Error('Notificações indisponíveis agora: não consegui ler a chave guardada no banco (' +
        e.message + '). Não gerei chave nova pra não quebrar as inscrições; tenta de novo daqui a pouco.');
    }
  })();
  pushProntoPromise = pushProntoPromise.finally(() => { pushProntoPromise = null; });
  return pushProntoPromise;
}
function jwtVapid(endpoint) {
  const cab = bufferParaB64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const corpo = bufferParaB64url(Buffer.from(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: process.env.VAPID_SUBJECT || 'https://painel-1773.onrender.com'
  })));
  const dados = cab + '.' + corpo;
  const pub = pushVapid.publicaBytes;
  const chave = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: bufferParaB64url(pub.subarray(1, 33)), y: bufferParaB64url(pub.subarray(33, 65)), d: pushVapid.privadaB64 }, format: 'jwk' });
  const assinatura = crypto.sign('sha256', Buffer.from(dados), { key: chave, dsaEncoding: 'ieee-p1363' });
  return dados + '.' + bufferParaB64url(assinatura);
}
// Criptografia do payload conforme RFC 8291 (aes128gcm).
function criptografarPush(texto, sub) {
  const uaPublica = b64urlParaBuffer(sub.p256dh);
  const auth = b64urlParaBuffer(sub.auth);
  const ecdh = crypto.createECDH('prime256v1');
  const asPublica = ecdh.generateKeys();
  const segredo = ecdh.computeSecret(uaPublica);
  const infoChave = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublica, asPublica]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', segredo, auth, infoChave, 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));
  const claro = Buffer.concat([Buffer.from(texto, 'utf8'), Buffer.from([2])]);
  const cifra = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const cifrado = Buffer.concat([cifra.update(claro), cifra.final(), cifra.getAuthTag()]);
  const cabecalho = Buffer.alloc(21);
  salt.copy(cabecalho, 0); cabecalho.writeUInt32BE(4096, 16); cabecalho[20] = asPublica.length;
  return Buffer.concat([cabecalho, asPublica, cifrado]);
}
async function removerInscricaoPush(endpoint) {
  pushSubsMemoria.delete(endpoint);
  if (banco) { try { await banco.query('DELETE FROM push_subs WHERE endpoint=$1', [endpoint]); } catch (e) {} }
}
async function enviarPushPara(sub, payload) {
  // Ultima trava antes do POST: endpoint fora da lista conhecida nunca
  // e chamado (e a inscricao e removida), mesmo se veio do banco.
  if (!endpointPushValido(sub && sub.endpoint)) {
    if (sub && sub.endpoint) await removerInscricaoPush(sub.endpoint);
    return false;
  }
  await garantirPush();
  const corpo = criptografarPush(JSON.stringify(payload), sub);
  const topic = bufferParaB64url(crypto.createHash('sha256').update(String(payload.tag || 'painel')).digest()).slice(0, 32);
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': 'vapid t=' + jwtVapid(sub.endpoint) + ', k=' + pushVapid.publicaB64,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '3600', // 1h: notificacao de mensagem velha nao entrega depois
      'Urgency': 'high',
      'Topic': topic
    },
    body: corpo,
    redirect: 'error', // servico de push nao redireciona; redirect seria SSRF
    signal: AbortSignal.timeout(10000)
  });
  if (r.status === 404 || r.status === 410) { await removerInscricaoPush(sub.endpoint); return false; }
  if (!r.ok) throw new Error('push HTTP ' + r.status);
  return true;
}
async function enviarPushOperadores(payload, operadorFiltro) {
  await garantirPush();
  const subs = [...pushSubsMemoria.values()].filter(s => !operadorFiltro || s.operador === operadorFiltro);
  let enviados = 0;
  await Promise.all(subs.map(async s => {
    try { if (await enviarPushPara(s, payload)) enviados++; }
    catch (e) { console.log('push: erro enviando', e.message); }
  }));
  return { total: subs.length, enviados };
}
function previaPush(tipo, texto) {
  if (tipo === 'audio') return '🎤 Áudio recebido';
  if (tipo === 'image') return texto && !texto.startsWith('📷') ? '📷 ' + texto : '📷 Foto recebida';
  if (tipo === 'video') return texto && !texto.startsWith('🎥') ? '🎥 ' + texto : '🎥 Vídeo recebido';
  if (tipo === 'document') return texto || '📄 Documento recebido';
  if (tipo === 'sticker') return 'Figurinha recebida';
  if (tipo === 'location') return '📍 Localização recebida';
  const t = String(texto || 'Mensagem nova').trim();
  return t.length > 120 ? t.slice(0, 117) + '...' : t;
}
async function notificarPushCliente(m) {
  try {
    const agora = Date.now();
    const chave = m.id ? 'id:' + m.id : m.telefone + ':' + Math.floor(agora / 10000) + ':' + String(m.texto || '').slice(0, 40);
    if (pushDedup.has(chave)) return;
    pushDedup.set(chave, agora);
    if (pushDedup.size > 500) for (const [k, t] of pushDedup) if (agora - t > 10 * 60 * 1000) pushDedup.delete(k);
    podarMapa(pushDedup, 1000);
    const nome = String(m.nome || '').trim();
    await enviarPushOperadores({
      title: '💬 ' + (nome && nome !== m.telefone ? nome : m.telefone),
      body: previaPush(m.tipo, m.texto),
      tag: 'conversa-' + m.telefone,
      telefone: m.telefone,
      url: '/?tel=' + encodeURIComponent(m.telefone)
    }, 'Guaraci Mariano');
  } catch (e) { console.log('push: erro notificando', e.message); }
}
app.get('/api/push/chave-publica', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'Sem login' });
  try { const v = await garantirPush(); res.json({ chavePublica: v.publicaB64 }); }
  catch (e) { res.status(400).json({ erro: e.message || 'Nao consegui preparar as notificacoes agora.' }); }
});
app.post('/api/push/inscrever', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'Sem login' });
  try {
    await garantirPush();
    const sub = req.body || {};
    const endpoint = String(sub.endpoint || '');
    const p256dh = String((sub.keys || {}).p256dh || '');
    const auth = String((sub.keys || {}).auth || '');
    const chavePublicaSub = b64urlParaBuffer(p256dh);
    const authSub = b64urlParaBuffer(auth);
    if (!endpointPushValido(endpoint) ||
        chavePublicaSub.length !== 65 || chavePublicaSub[0] !== 4 ||
        authSub.length < 16 || authSub.length > 64)
      return res.status(400).json({ erro: 'Inscricao invalida' });
    pushSubsMemoria.set(endpoint, { endpoint, p256dh, auth, operador });
    // Teto de inscricoes (aparelhos do Guaraci sao poucos): inscricao
    // antiga/forjada nao enche a memoria nem o banco sem fim.
    while (pushSubsMemoria.size > 100) {
      const antiga = pushSubsMemoria.keys().next().value;
      if (antiga === endpoint) break;
      pushSubsMemoria.delete(antiga);
      if (banco) banco.query('DELETE FROM push_subs WHERE endpoint=$1', [antiga])
        .catch(e => console.log('push: erro podando inscricao antiga', e.message));
    }
    let semBanco = !banco;
    if (banco) {
      try {
        await banco.query('INSERT INTO push_subs (endpoint, p256dh, auth, operador, criado_em) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (endpoint) DO UPDATE SET p256dh=$2, auth=$3, operador=$4', [endpoint, p256dh, auth, operador, Date.now()]);
      } catch (e) { semBanco = true; console.log('push: erro gravando inscricao (vale em memoria)'); }
    }
    // Resposta nunca devolve endpoint/chaves da inscricao.
    res.json({ ok: true, operador, semBanco });
  } catch (e) { res.status(400).json({ erro: 'Inscricao invalida' }); }
});
app.post('/api/push/desinscrever', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'Sem login' });
  try { await garantirPush(); await removerInscricaoPush(String((req.body || {}).endpoint || '')); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ erro: e.message || 'Nao consegui desligar as notificacoes agora.' }); }
});
app.get('/api/push/estado', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'Sem login' });
  try {
    const v = await garantirPush();
    const endpoint = String(req.query.endpoint || '');
    const sub = endpoint ? pushSubsMemoria.get(endpoint) : null;
    res.json({ inscrito: !!(sub && sub.operador === operador), chavePublica: v.publicaB64 });
  } catch (e) { res.status(400).json({ erro: e.message || 'Nao consegui conferir as notificacoes agora.' }); }
});
app.post('/api/push/teste', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'Sem login' });
  try {
    await garantirPush();
    const endpoint = String((req.body || {}).endpoint || '');
    const payload = {
      title: '🔔 Painel Guaraci',
      body: 'Notificação de teste — está funcionando!',
      tag: 'teste-' + Date.now(),
      url: '/'
    };
    if (endpoint) {
      // Teste e SO pro aparelho que pediu (nao prova nada pelos outros).
      const sub = pushSubsMemoria.get(endpoint);
      if (!sub || sub.operador !== operador)
        return res.status(404).json({ erro: 'Este aparelho não está inscrito no servidor. Ativa as notificações de novo aqui.' });
      const enviado = await enviarPushPara(sub, payload);
      return res.json({ ok: true, enviados: enviado ? 1 : 0, total: 1 });
    }
    const r = await enviarPushOperadores(payload, operador);
    res.json({ ok: true, enviados: r.enviados, total: r.total });
  } catch (e) { res.status(400).json({ erro: e.message || 'Nao consegui mandar a notificacao de teste agora.' }); }
});
// ===== FIM PUSH =====
// ===== ETAPA 2: FICHA DO CLIENTE + CONTATOS =====
// Ficha editavel (nome, interesse, anotacoes) e tela de Contatos completa
// (busca, filtro por etiqueta no cliente, importar/exportar CSV).
// Persistencia: tabela contatos_ficha no Postgres (migracao segura com
// CREATE/ALTER TABLE IF NOT EXISTS) + espelho em memoria. Sem banco (ou se
// o banco falhar na leitura inicial), funciona so em memoria: nada quebra,
// so nao sobrevive a restart. Importar CSV NUNCA envia mensagem: so grava
// contato. Contato importado sem conversa aparece em Contatos e abre uma
// visualizacao vazia no Atendimento, sem disparar nada.
// Rotas novas (todas autenticadas, atras do exigirSenha + checagem aqui):
//   GET  /api/ficha/:telefone      ficha + resumo do historico
//   POST /api/ficha                salva nome/interesse/anotacoes
//   GET  /api/contatos             conversas + contatos importados
//   POST /api/contatos/importar    CSV cru (text/csv) ou JSON {csv}
//   GET  /api/contatos/exportar.csv  download CSV (separador ;, BOM)
const fichasContatos = new Map(); // telefone -> {telefone,nome,interesse,anotacoes,origem,criadoEm,atualizadoEm,atualizadoPor}
let promessaFichas = null;
function garantirFichas() {
  if (!banco) return Promise.resolve();
  if (!promessaFichas) {
    promessaFichas = (async () => {
      await banco.query('CREATE TABLE IF NOT EXISTS contatos_ficha (telefone TEXT PRIMARY KEY, nome TEXT, interesse TEXT, anotacoes TEXT, origem TEXT, criado_em BIGINT, atualizado_em BIGINT, atualizado_por TEXT)');
      await banco.query('ALTER TABLE contatos_ficha ADD COLUMN IF NOT EXISTS nome TEXT');
      await banco.query('ALTER TABLE contatos_ficha ADD COLUMN IF NOT EXISTS interesse TEXT');
      await banco.query('ALTER TABLE contatos_ficha ADD COLUMN IF NOT EXISTS anotacoes TEXT');
      await banco.query('ALTER TABLE contatos_ficha ADD COLUMN IF NOT EXISTS origem TEXT');
      await banco.query('ALTER TABLE contatos_ficha ADD COLUMN IF NOT EXISTS criado_em BIGINT');
      await banco.query('ALTER TABLE contatos_ficha ADD COLUMN IF NOT EXISTS atualizado_em BIGINT');
      await banco.query('ALTER TABLE contatos_ficha ADD COLUMN IF NOT EXISTS atualizado_por TEXT');
      const r = await banco.query('SELECT telefone, nome, interesse, anotacoes, origem, criado_em, atualizado_em, atualizado_por FROM contatos_ficha');
      for (const l of r.rows) {
        if (!fichasContatos.has(l.telefone)) fichasContatos.set(l.telefone, {
          telefone: l.telefone, nome: l.nome || '', interesse: l.interesse || '',
          anotacoes: l.anotacoes || '', origem: l.origem || '',
          criadoEm: l.criado_em ? Number(l.criado_em) : null,
          atualizadoEm: l.atualizado_em ? Number(l.atualizado_em) : null,
          atualizadoPor: l.atualizado_por || ''
        });
      }
      console.log('fichas/contatos carregados:', r.rows.length);
    })().catch(e => { promessaFichas = null; console.log('fichas: erro acessando banco (segue em memoria)', e.message); });
  }
  return promessaFichas;
}
// Telefone brasileiro: aceita com/sem DDI 55, com mascara, espacos e +55.
// Valida DDD (11-99) e assinante: celular 9 digitos comecando com 9, ou
// fixo 8 digitos comecando de 2 a 5. Devolve {telefone} normalizado
// (55 + DDD + numero) ou {erro} com o motivo em portugues.
// DDDs que existem no Brasil (ANATEL): 20, 23, 30, 40, 50, 70, 80, 90
// e afins nao sao DDD de verdade e nao passam mais.
const DDDS_VALIDOS_BR = new Set(('11 12 13 14 15 16 17 18 19 21 22 24 27 28 ' +
  '31 32 33 34 35 37 38 41 42 43 44 45 46 47 48 49 51 53 54 55 ' +
  '61 62 63 64 65 66 67 68 69 71 73 74 75 77 79 ' +
  '81 82 83 84 85 86 87 88 89 91 92 93 94 95 96 97 98 99').split(' '));
function normalizarTelefoneBR(bruto) {
  let d = String(bruto == null ? '' : bruto).replace(/\D/g, '');
  if (!d) return { erro: 'telefone vazio' };
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 || d.length === 11) d = '55' + d;
  if (d.length !== 12 && d.length !== 13)
    return { erro: 'telefone com ' + d.length + ' digitos (esperado DDD + numero, com ou sem 55)' };
  if (!d.startsWith('55')) return { erro: 'DDI diferente de 55 (so numeros do Brasil)' };
  const ddd = d.slice(2, 4), assinante = d.slice(4);
  if (!DDDS_VALIDOS_BR.has(ddd)) return { erro: 'DDD invalido (' + ddd + ')' };
  if (assinante.length === 9 && assinante[0] !== '9')
    return { erro: 'celular de 9 digitos precisa comecar com 9' };
  if (assinante.length === 8 && !/^[2-5]/.test(assinante))
    return { erro: 'telefone fixo de 8 digitos precisa comecar de 2 a 5' };
  return { telefone: d };
}
function nomeUtilContato(nome, telefone) {
  const n = String(nome || '').trim();
  return n && n !== telefone && !/^\d+$/.test(n) ? n : '';
}
function montarRegistroFicha(telefone, dados, operador, origemPadrao) {
  const agora = Date.now();
  const anterior = fichasContatos.get(telefone) || {};
  const conversa = conversas.get(telefone);
  // nome '' explicito APAGA o nome (ficha, conversa e nome salvo);
  // nome undefined mantem o que ja estava (importacao parcial etc.).
  const apagandoNome = dados.nome !== undefined && !nomeUtilContato(dados.nome, telefone);
  const registro = {
    telefone: telefone,
    nome: dados.nome !== undefined
      ? nomeUtilContato(dados.nome, telefone)
      : (anterior.nome || (conversa ? nomeUtilContato(conversa.nome, telefone) : '') || ''),
    interesse: dados.interesse !== undefined ? String(dados.interesse || '') : (anterior.interesse || ''),
    anotacoes: dados.anotacoes !== undefined ? String(dados.anotacoes || '') : (anterior.anotacoes || ''),
    origem: anterior.origem || origemPadrao || (conversa ? 'conversa' : 'manual'),
    criadoEm: anterior.criadoEm || agora,
    atualizadoEm: agora,
    atualizadoPor: operador || anterior.atualizadoPor || ''
  };
  return { registro: registro, apagandoNome: apagandoNome };
}
function aplicarRegistroFichaMemoria(registro, apagandoNome) {
  fichasContatos.set(registro.telefone, registro);
  const conversa = conversas.get(registro.telefone);
  if (apagandoNome) {
    if (conversa) { conversa.nome = registro.telefone; try { cacheConversas.ts = 0; } catch (e) {} }
    cacheNomesSalvos.delete(registro.telefone);
  }
  if (registro.nome) {
    if (conversa) { conversa.nome = registro.nome; try { cacheConversas.ts = 0; } catch (e) {} }
    cacheNomesSalvos.set(registro.telefone, registro.nome);
  }
}
async function salvarFichaContato(telefone, dados, operador, origemPadrao) {
  // Celular e computador salvando a mesma ficha ao mesmo tempo: um de
  // cada vez, pra memoria e banco nao terminarem com versoes trocadas.
  return comTravaEstado('ficha:' + telefone,
    () => salvarFichaContatoInterno(telefone, dados, operador, origemPadrao));
}
async function salvarFichaContatoInterno(telefone, dados, operador, origemPadrao) {
  if (banco) await garantirFichas();
  const { registro, apagandoNome } = montarRegistroFicha(telefone, dados, operador, origemPadrao);
  if (banco) {
    await banco.query(
      'INSERT INTO contatos_ficha (telefone, nome, interesse, anotacoes, origem, criado_em, atualizado_em, atualizado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ' +
      'ON CONFLICT (telefone) DO UPDATE SET nome=$2, interesse=$3, anotacoes=$4, atualizado_em=$7, atualizado_por=$8',
      [registro.telefone, registro.nome || null, registro.interesse || null, registro.anotacoes || null,
       registro.origem, registro.criadoEm, registro.atualizadoEm, registro.atualizadoPor || null]);
  }
  aplicarRegistroFichaMemoria(registro, apagandoNome);
  if (banco && (apagandoNome || registro.nome)) {
    try {
      await garantirNomesSalvos();
      if (apagandoNome)
        await banco.query('DELETE FROM nomes_salvos WHERE telefone=$1', [telefone]);
      else
        await banco.query('INSERT INTO nomes_salvos (telefone,nome) VALUES ($1,$2) ON CONFLICT (telefone) DO UPDATE SET nome=$2', [telefone, registro.nome]);
    } catch (e) { console.log('ficha: erro salvando/apagando nome p/ modelo', e.message); }
  }
  return registro;
}
// Importacao em LOTE transacional: fichas + nomes salvos + etiquetas
// gravam numa transacao so, com INSERT de varias linhas por vez
// (rapido, sem uma consulta por contato). Tudo-ou-nada: se o banco
// falhar no meio, volta atras inteiro e a memoria nem e mexida.
async function gravarImportacaoContatosLote(planos, etiquetasPlanejadas) {
  if (!banco) {
    for (const plano of planos) aplicarRegistroFichaMemoria(plano.registro, plano.apagandoNome);
    return;
  }
  await garantirFichas();
  await garantirNomesSalvos();
  await banco.query('CREATE TABLE IF NOT EXISTS etiquetas_conversas (telefone TEXT PRIMARY KEY, etiqueta INT, sub10 INT)');
  const cliente = await banco.connect();
  try {
    await cliente.query('BEGIN');
    const inserirLote = async (sqlBase, linhas, colunas, sufixo) => {
      for (let i = 0; i < linhas.length; i += 400) {
        const lote = linhas.slice(i, i + 400);
        const valores = [], lugares = [];
        lote.forEach((linha, j) => {
          lugares.push('(' + linha.map((_, k) => '$' + (j * colunas + k + 1)).join(',') + ')');
          valores.push(...linha);
        });
        await cliente.query(sqlBase + lugares.join(',') + (sufixo || ''), valores);
      }
    };
    await inserirLote(
      'INSERT INTO contatos_ficha (telefone, nome, interesse, anotacoes, origem, criado_em, atualizado_em, atualizado_por) VALUES ',
      planos.map(plano => { const r = plano.registro; return [r.telefone, r.nome || null,
        r.interesse || null, r.anotacoes || null, r.origem, r.criadoEm, r.atualizadoEm,
        r.atualizadoPor || null]; }),
      8,
      ' ON CONFLICT (telefone) DO UPDATE SET nome=EXCLUDED.nome, interesse=EXCLUDED.interesse, anotacoes=EXCLUDED.anotacoes, atualizado_em=EXCLUDED.atualizado_em, atualizado_por=EXCLUDED.atualizado_por');
    await inserirLote('INSERT INTO nomes_salvos (telefone, nome) VALUES ',
      planos.filter(plano => plano.registro.nome)
        .map(plano => [plano.registro.telefone, plano.registro.nome]),
      2, ' ON CONFLICT (telefone) DO UPDATE SET nome=EXCLUDED.nome');
    await inserirLote('INSERT INTO etiquetas_conversas (telefone, etiqueta, sub10) VALUES ',
      etiquetasPlanejadas.map(e => [e.telefone, e.etiqueta, e.sub10]),
      3,
      ' ON CONFLICT (telefone) DO UPDATE SET etiqueta=COALESCE(etiquetas_conversas.etiqueta, EXCLUDED.etiqueta), sub10=COALESCE(etiquetas_conversas.sub10, EXCLUDED.sub10)');
    await cliente.query('COMMIT');
  } catch (e) {
    try { await cliente.query('ROLLBACK'); } catch (e2) {}
    throw e;
  } finally { cliente.release(); }
  // Memoria so depois do COMMIT: falha nao deixa meia importacao.
  for (const plano of planos) aplicarRegistroFichaMemoria(plano.registro, plano.apagandoNome);
}
function historicoResumoContato(telefone) {
  const c = conversas.get(telefone);
  // Ordem real (ts, seq): webhook fora de ordem nao troca primeira/
  // ultima nem as ultimas mensagens da ficha.
  const msgs = c ? ordenarMensagens(c.mensagens) : [];
  let doCliente = 0, doPainel = 0;
  for (const m of msgs) { if (m.de === 'cliente') doCliente++; else if (m.de === 'eu') doPainel++; }
  return {
    total: msgs.length, doCliente: doCliente, doPainel: doPainel,
    primeiraTs: msgs.length ? msgs[0].ts : null,
    ultimaTs: msgs.length ? msgs[msgs.length - 1].ts : null,
    ultimas: msgs.slice(-3).map(m => ({ de: m.de, texto: String(m.texto || '').slice(0, 300), ts: m.ts, operador: m.operador || null }))
  };
}
function contatoMesclado(telefone) {
  const ficha = fichasContatos.get(telefone);
  const c = conversas.get(telefone);
  const ordenadasContato = c ? ordenarMensagens(c.mensagens) : [];
  const ultima = ordenadasContato.length ? ordenadasContato[ordenadasContato.length - 1] : null;
  let operador = null;
  for (let i = ordenadasContato.length - 1; i >= 0; i--) {
    if (ordenadasContato[i].de === 'eu') { const opAntigo = ordenadasContato[i].operador; operador = (!opAntigo || opAntigo === 'Enzo') ? 'Guaraci Mariano' : opAntigo; break; }
  }
  return {
    telefone: telefone,
    nome: (ficha && ficha.nome) || (c ? c.nome : '') || telefone,
    interesse: ficha ? ficha.interesse : '',
    anotacoes: ficha ? ficha.anotacoes : '',
    origem: ficha ? ficha.origem : 'conversa',
    temConversa: !!c && c.mensagens.length > 0,
    totalMensagens: c ? c.mensagens.length : 0,
    ultimaTs: ultima ? ultima.ts : null,
    ultimaTexto: ultima ? String(ultima.texto || '').slice(0, 200) : '',
    operador: operador,
    atualizadoEm: ficha ? ficha.atualizadoEm : null,
    atualizadoPor: ficha ? ficha.atualizadoPor : ''
  };
}
function listaContatosMesclada() {
  const tels = new Set([...conversas.keys(), ...fichasContatos.keys()]);
  return [...tels].map(contatoMesclado)
    .sort((a, b) => String(a.nome).localeCompare(String(b.nome), 'pt-BR') || a.telefone.localeCompare(b.telefone));
}
// CSV simples e seguro: separador , ou ; (detecta na 1a linha), aspas com
// "" escapado, quebras dentro de aspas, BOM. Devolve linhas com numero.
function analisarCsvContatos(texto) {
  const bruto = String(texto || '').replace(/^\uFEFF/, '');
  const primeiraLinha = bruto.split(/\r\n|\r|\n/)[0] || '';
  let virgulas = 0, pontoVirgulas = 0, dentroAspas = false;
  for (const ch of primeiraLinha) {
    if (ch === '"') dentroAspas = !dentroAspas;
    else if (!dentroAspas && ch === ',') virgulas++;
    else if (!dentroAspas && ch === ';') pontoVirgulas++;
  }
  const separador = pontoVirgulas > virgulas ? ';' : ',';
  const linhas = [];
  let campos = [], campo = '', emAspas = false, numeroLinha = 1, inicioLinha = 1;
  const fecharLinha = () => { campos.push(campo); campo = ''; linhas.push({ numero: inicioLinha, campos: campos }); campos = []; };
  for (let i = 0; i < bruto.length; i++) {
    const ch = bruto[i];
    if (emAspas) {
      if (ch === '"') {
        if (bruto[i + 1] === '"') { campo += '"'; i++; } else emAspas = false;
      } else { if (ch === '\n') numeroLinha++; campo += ch; }
    } else if (ch === '"' && campo === '') emAspas = true;
    else if (ch === separador) { campos.push(campo); campo = ''; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && bruto[i + 1] === '\n') i++;
      fecharLinha(); numeroLinha++; inicioLinha = numeroLinha;
    } else campo += ch;
  }
  if (campo !== '' || campos.length) fecharLinha();
  return { separador: separador, linhas: linhas.filter(l => l.campos.some(c => String(c).trim() !== '')) };
}
function celulaCsvExportar(valor) {
  let v = String(valor == null ? '' : valor);
  // Formula mesmo com espacos/tabs na frente (o Excel ignora e executa).
  if (/^[\s]*[=+\-@]/.test(v) || /^[\t\r]/.test(v)) v = "'" + v;
  return '"' + v.replace(/"/g, '""') + '"';
}
app.get('/api/ficha/:telefone', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  const tel = String(req.params.telefone || '').replace(/\D/g, '');
  if (tel.length < 10) return res.status(400).json({ erro: 'telefone invalido' });
  try {
    await garantirFichas();
    const contato = contatoMesclado(tel);
    res.json(Object.assign({}, contato, { historico: historicoResumoContato(tel), semBanco: !banco }));
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/ficha', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'nao autorizado' });
  const corpo = req.body || {};
  const norm = normalizarTelefoneBR(corpo.telefone);
  if (norm.erro) return res.status(400).json({ erro: 'Telefone invalido: ' + norm.erro });
  const nome = corpo.nome === undefined ? undefined : String(corpo.nome || '').trim();
  const interesse = corpo.interesse === undefined ? undefined : String(corpo.interesse || '');
  const anotacoes = corpo.anotacoes === undefined ? undefined : String(corpo.anotacoes || '');
  if (nome !== undefined && nome.length > 120) return res.status(400).json({ erro: 'Nome muito longo (maximo 120 letras)' });
  if (interesse !== undefined && interesse.length > 500) return res.status(400).json({ erro: 'Interesse muito longo (maximo 500 letras)' });
  if (anotacoes !== undefined && anotacoes.length > 5000) return res.status(400).json({ erro: 'Anotacoes muito longas (maximo 5000 letras)' });
  try {
    await garantirFichas();
    const registro = await salvarFichaContato(norm.telefone,
      { nome: nome, interesse: interesse, anotacoes: anotacoes }, operador, 'manual');
    res.json({ ok: true, semBanco: !banco, ficha: Object.assign({}, contatoMesclado(norm.telefone),
      { historico: historicoResumoContato(norm.telefone) }), atualizadoEm: registro.atualizadoEm });
  } catch (e) { res.status(400).json({ erro: 'Nao consegui salvar a ficha: ' + e.message }); }
});
app.get('/api/contatos', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirFichas();
    const contatos = listaContatosMesclada();
    res.json({ contatos: contatos, total: contatos.length, semBanco: !banco });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
// Importar/exportar sem perder dados: o CSV exportado volta inteiro
// (nome, telefone, etiqueta, sub-etiqueta, interesse, anotacoes, origem).
// Na importacao, campo do arquivo so PREENCHE o que esta vazio no painel;
// o que ja existe nunca e sobrescrito nem apagado por arquivo velho.
async function lerEtiquetasExportacao() {
  const mapa = {}, sub = {};
  let nomes = [], nomesSub = [];
  if (!banco) return { mapa, sub, nomes, nomesSub };
  await banco.query('CREATE TABLE IF NOT EXISTS etiquetas_conversas (telefone TEXT PRIMARY KEY, etiqueta INT, sub10 INT)');
  await banco.query('CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT)');
  const r = await banco.query('SELECT telefone, etiqueta, sub10 FROM etiquetas_conversas');
  for (const l of r.rows) {
    if (l.etiqueta !== null) mapa[l.telefone] = l.etiqueta;
    if (l.sub10 !== null) sub[l.telefone] = l.sub10;
  }
  const c = await banco.query("SELECT chave, valor FROM config WHERE chave IN ('nomesEtiquetas','nomesSub10')");
  for (const l of c.rows) {
    try {
      if (l.chave === 'nomesEtiquetas') nomes = JSON.parse(l.valor) || [];
      if (l.chave === 'nomesSub10') nomesSub = JSON.parse(l.valor) || [];
    } catch (e) {}
  }
  return { mapa, sub, nomes, nomesSub };
}
app.post('/api/contatos/importar', express.text({ type: ['text/csv', 'text/plain'], limit: '5mb' }), async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'nao autorizado' });
  const csv = typeof req.body === 'string' ? req.body : String((req.body || {}).csv || '');
  if (!csv.trim()) return res.status(400).json({ erro: 'Arquivo CSV vazio' });
  try {
    await garantirFichas();
    const analise = analisarCsvContatos(csv);
    const linhas = analise.linhas;
    if (!linhas.length) return res.status(400).json({ erro: 'Nenhuma linha no CSV' });
    const semAcentoSrv = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
    let idxNome = 0, idxTel = 1, primeiraDados = 0;
    const cab = linhas[0].campos.map(semAcentoSrv);
    const acharColuna = nomes => cab.findIndex(c => nomes.includes(c));
    const achouNome = acharColuna(['nome', 'name', 'cliente', 'contato']);
    const achouTel = acharColuna(['telefone', 'whatsapp', 'celular', 'numero', 'fone', 'phone', 'tel']);
    const idxInteresse = acharColuna(['interesse', 'interesses']);
    const idxAnotacoes = acharColuna(['anotacoes', 'anotacao', 'observacoes', 'obs', 'notas']);
    const idxEtiqueta = acharColuna(['etiqueta', 'etapa']);
    const idxEtiquetaIndice = acharColuna(['etiqueta_indice']);
    const idxSub = acharColuna(['sub_etiqueta', 'subetiqueta', 'sub-etiqueta', 'marcacao', 'sub10', 'sub']);
    const idxSubIndice = acharColuna(['sub_etiqueta_indice', 'sub10_indice']);
    const idxOrigem = acharColuna(['origem']);
    if (achouNome !== -1 || achouTel !== -1) {
      primeiraDados = 1;
      idxNome = achouNome !== -1 ? achouNome : (achouTel === 0 ? 1 : 0);
      idxTel = achouTel !== -1 ? achouTel : (achouNome === 0 ? 1 : 0);
    }
    const dados = linhas.slice(primeiraDados);
    if (dados.length > 5000)
      return res.status(400).json({ erro: 'Arquivo grande demais: ' + dados.length + ' linhas (maximo 5000 por vez)' });
    // Etiquetas atuais: importacao so preenche etiqueta vazia.
    let etiquetasAtuais = { mapa: {}, sub: {}, nomes: [], nomesSub: [] };
    if (banco && (idxEtiqueta !== -1 || idxEtiquetaIndice !== -1 || idxSub !== -1 || idxSubIndice !== -1))
      etiquetasAtuais = await lerEtiquetasExportacao();
    const indiceEtiquetaDe = (indiceBruto, nomeBruto, nomes, padrao) => {
      const n = Number(indiceBruto);
      if (String(indiceBruto || '').trim() !== '' && Number.isInteger(n) && n >= 0 && n <= 9) return n;
      const alvo = semAcentoSrv(nomeBruto);
      if (!alvo) return null;
      for (let i = 0; i < 10; i++)
        if (alvo === semAcentoSrv((nomes && nomes[i]) || ((padrao || 'Etiqueta') + ' ' + (i + 1)))) return i;
      const achado = alvo.match(/^(?:etiqueta|mario lopes)\s*(\d{1,2})$/);
      if (achado && Number(achado[1]) >= 1 && Number(achado[1]) <= 10) return Number(achado[1]) - 1;
      if (/^[0-9]$/.test(alvo)) return Number(alvo);
      return null;
    };
    const limparCelula = v => {
      let texto = String(v == null ? '' : v);
      if (/^'[=+@-]/.test(texto)) texto = texto.slice(1); // protecao anti-formula da exportacao
      return texto.trim();
    };
    const relatorio = { ok: true, separador: analise.separador, totalLinhas: dados.length,
      importados: 0, atualizados: 0, duplicados: 0, ignorados: 0, detalhes: [] };
    const vistosNoArquivo = new Map();
    const detalhar = (linha, nome, telBruto, status, motivo) => {
      if (relatorio.detalhes.length < 1000)
        relatorio.detalhes.push({ linha: linha, nome: nome, telefone: telBruto, status: status, motivo: motivo });
    };
    // Fase 1 (memoria, sem gravar): planeja tudo. Fase 2: um lote
    // transacional so (tudo-ou-nada). Erro de banco nao deixa meia
    // importacao nem relatorio fingindo sucesso parcial.
    const planos = [];
    const etiquetasPlanejadas = new Map();
    for (const l of dados) {
      const campo = idx => idx === -1 ? '' : limparCelula(l.campos[idx]);
      const nome = campo(idxNome).slice(0, 120);
      const telBruto = String(l.campos[idxTel] || '').trim();
      const interesseArq = campo(idxInteresse).slice(0, 500);
      const anotacoesArq = campo(idxAnotacoes).slice(0, 5000);
      const origemArq = campo(idxOrigem).slice(0, 40);
      const norm = normalizarTelefoneBR(telBruto);
      if (norm.erro) {
        relatorio.ignorados++; detalhar(l.numero, nome, telBruto, 'ignorado', norm.erro); continue;
      }
      const tel = norm.telefone;
      if (vistosNoArquivo.has(tel)) {
        relatorio.duplicados++;
        detalhar(l.numero, nome, telBruto, 'duplicado', 'repetido no arquivo (primeira vez na linha ' + vistosNoArquivo.get(tel) + ')');
        continue;
      }
      vistosNoArquivo.set(tel, l.numero);
      const fichaExistente = fichasContatos.get(tel);
      const conversaExistente = conversas.get(tel);
      // Mescla sem perder: so preenche vazio; divergente mantem o painel.
      const preencher = {};
      const preenchidos = [], mantidos = [];
      const mesclarCampo = (chave, valorArq, valorAtual, rotulo) => {
        if (!valorArq) return;
        if (!valorAtual) { preencher[chave] = valorArq; preenchidos.push(rotulo); }
        else if (valorAtual !== valorArq) mantidos.push(rotulo);
      };
      // Lote A: nome que ja esta na CONVERSA (perfil/manual) tambem
      // conta como existente: importar nao sobrescreve.
      mesclarCampo('nome', nome,
        (fichaExistente && fichaExistente.nome) ||
        (conversaExistente ? nomeUtilContato(conversaExistente.nome, tel) : ''), 'nome');
      mesclarCampo('interesse', interesseArq, fichaExistente && fichaExistente.interesse, 'interesse');
      if (anotacoesArq) {
        const anotAtual = (fichaExistente && fichaExistente.anotacoes) || '';
        if (!anotAtual) { preencher.anotacoes = anotacoesArq; preenchidos.push('anotacoes'); }
        else if (anotAtual !== anotacoesArq && !anotAtual.includes(anotacoesArq)) {
          preencher.anotacoes = (anotAtual + '\n' + anotacoesArq).slice(0, 5000);
          preenchidos.push('anotacoes (somada no fim, sem apagar a antiga)');
        }
      }
      let etiquetaPreenchida = false;
      if (banco) {
        const idxEt = indiceEtiquetaDe(campo(idxEtiquetaIndice), campo(idxEtiqueta), etiquetasAtuais.nomes, 'Etiqueta');
        const idxSb = indiceEtiquetaDe(campo(idxSubIndice), campo(idxSub), etiquetasAtuais.nomesSub, 'Mario Lopes');
        const planejada = etiquetasPlanejadas.get(tel) || { telefone: tel, etiqueta: null, sub10: null };
        if (idxEt !== null && etiquetasAtuais.mapa[tel] === undefined) {
          etiquetasAtuais.mapa[tel] = idxEt; planejada.etiqueta = idxEt;
          etiquetaPreenchida = true; preenchidos.push('etiqueta');
        } else if (idxEt !== null && etiquetasAtuais.mapa[tel] !== idxEt) mantidos.push('etiqueta');
        if (idxSb !== null && etiquetasAtuais.sub[tel] === undefined) {
          etiquetasAtuais.sub[tel] = idxSb; planejada.sub10 = idxSb;
          etiquetaPreenchida = true; preenchidos.push('sub-etiqueta');
        } else if (idxSb !== null && etiquetasAtuais.sub[tel] !== idxSb) mantidos.push('sub-etiqueta');
        if (etiquetaPreenchida) etiquetasPlanejadas.set(tel, planejada);
      }
      const notaMantidos = mantidos.length
        ? ' (' + mantidos.join(', ') + ' do arquivo diferente: mantido o que ja estava no painel)' : '';
      if (!fichaExistente && !conversaExistente) {
        planos.push(montarRegistroFicha(tel, Object.assign({ nome: nome }, preencher),
          operador, origemArq || 'importacao'));
        relatorio.importados++;
        detalhar(l.numero, nome, telBruto, 'importado',
          'contato novo (nenhuma mensagem enviada)' +
          (preenchidos.length ? '; veio do arquivo: ' + preenchidos.join(', ') : ''));
      } else if (Object.keys(preencher).length || etiquetaPreenchida || !fichaExistente) {
        planos.push(montarRegistroFicha(tel, preencher, operador, origemArq || 'importacao'));
        relatorio.atualizados++;
        detalhar(l.numero, nome, telBruto, 'atualizado',
          (preenchidos.length ? 'preenchido do arquivo: ' + preenchidos.join(', ')
            : 'ficha criada a partir do arquivo') + notaMantidos);
      } else {
        relatorio.duplicados++;
        detalhar(l.numero, nome, telBruto, 'duplicado',
          'ja existe no painel (ficha mantida)' + notaMantidos);
      }
    }
    try {
      await gravarImportacaoContatosLote(planos, [...etiquetasPlanejadas.values()]);
    } catch (e) {
      // Tudo-ou-nada: relatorio claro de que NADA foi importado.
      return res.status(500).json({ ok: false, importados: 0, atualizados: 0,
        duplicados: relatorio.duplicados, ignorados: relatorio.ignorados,
        totalLinhas: relatorio.totalLinhas,
        erro: 'Nao importei nada: o banco falhou no meio e a importacao inteira foi desfeita (' +
          e.message + '). Confere a conexao e importa o arquivo de novo.' });
    }
    relatorio.detalhesOmitidos = Math.max(0, relatorio.totalLinhas - relatorio.detalhes.length);
    res.json(relatorio);
  } catch (e) { res.status(400).json({ erro: 'Nao consegui importar: ' + e.message }); }
});
app.get('/api/contatos/exportar.csv', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirFichas();
    // Se nao der pra ler as etiquetas, falha dizendo (o catch responde
    // 400): exportar sem elas em silencio faria a reimportacao perder
    // etiqueta/sub-etiqueta. Colunas com nome, indice e origem pra o
    // CSV voltar inteiro na importacao (sub-etiqueta incluida).
    const etiquetas = await lerEtiquetasExportacao();
    const linhasCsv = [['nome', 'telefone', 'etiqueta', 'etiqueta_indice',
      'sub_etiqueta', 'sub_etiqueta_indice', 'interesse', 'anotacoes',
      'origem', 'tem_conversa', 'ultima_mensagem'].join(';')];
    for (const contato of listaContatosMesclada()) {
      const idx = etiquetas.mapa[contato.telefone];
      const idxSub = etiquetas.sub[contato.telefone];
      linhasCsv.push([
        celulaCsvExportar(nomeUtilContato(contato.nome, contato.telefone)),
        celulaCsvExportar(contato.telefone),
        celulaCsvExportar(idx !== undefined ? (etiquetas.nomes[idx] || ('Etiqueta ' + (idx + 1))) : ''),
        idx !== undefined ? idx : '',
        celulaCsvExportar(idxSub !== undefined ? (etiquetas.nomesSub[idxSub] || ('Mario Lopes ' + (idxSub + 1))) : ''),
        idxSub !== undefined ? idxSub : '',
        celulaCsvExportar(contato.interesse),
        celulaCsvExportar(contato.anotacoes),
        celulaCsvExportar(contato.origem),
        contato.temConversa ? 'sim' : 'nao',
        contato.ultimaTs ? new Date(contato.ultimaTs).toISOString() : ''
      ].join(';'));
    }
    res.set('Cache-Control', 'no-store');
    res.set('Content-Disposition', 'attachment; filename="contatos-vivaz.csv"');
    res.type('text/csv; charset=utf-8').send('\uFEFF' + linhasCsv.join('\r\n') + '\r\n');
  } catch (e) { res.status(400).json({ erro: 'Nao consegui exportar sem perder dados: ' + e.message }); }
});
// ===== FIM ETAPA 2 (servidor) =====
let promessaEtiquetasBanco = null;
function garantirEtiquetasBanco() {
  if (!banco) return Promise.resolve(false);
  if (!promessaEtiquetasBanco) {
    promessaEtiquetasBanco = (async () => {
      await banco.query('CREATE TABLE IF NOT EXISTS etiquetas_conversas (telefone TEXT PRIMARY KEY, etiqueta INT, sub10 INT)');
      await garantirTabelaConfig();
      return true;
    })().catch(e => { promessaEtiquetasBanco = null; throw e; });
  }
  return promessaEtiquetasBanco;
}
app.get('/api/etiquetas', async (req, res) => {
  if (!banco) return res.json({ semBanco: true, mapa: {}, sub: {}, nomes: [], nomesSub: [] });
  try {
    await garantirEtiquetasBanco();
    const r = await banco.query('SELECT * FROM etiquetas_conversas');
    const mapa = {}, sub = {};
    for (const l of r.rows) { if (l.etiqueta !== null) mapa[l.telefone] = l.etiqueta; if (l.sub10 !== null) sub[l.telefone] = l.sub10; }
    const c = await banco.query("SELECT * FROM config WHERE chave IN ('nomesEtiquetas','nomesSub10')");
    let nomes = [], nomesSub = [];
    for (const l of c.rows) { try { if (l.chave === 'nomesEtiquetas') nomes = JSON.parse(l.valor); if (l.chave === 'nomesSub10') nomesSub = JSON.parse(l.valor); } catch (e) {} }
    res.json({ mapa, sub, nomes, nomesSub });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
function indiceValido(v) { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isInteger(n) && n >= 0 && n <= 9 ? n : null; }
app.post('/api/etiquetas/conversa', async (req, res) => {
  if (!banco) return res.json({ ok: true, semBanco: true });
  try { const t = telefoneValidadoServidor(req.body.telefone); if (!t) throw new Error('telefone invalido');
    // Lote A: etiqueta invalida (99, texto) e ERRO e nao grava nada;
    // antes virava null e APAGAVA a etiqueta que ja estava la. Tirar a
    // etiqueta continua sendo mandar null/vazio de proposito.
    const bruto = req.body.etiqueta;
    if (bruto !== null && bruto !== undefined && bruto !== '' && indiceValido(bruto) === null)
      return res.status(400).json({ erro: 'Etiqueta inválida. Escolhe uma das etiquetas da lista; nada foi apagado.' });
    await garantirEtiquetasBanco();
    await banco.query('INSERT INTO etiquetas_conversas (telefone, etiqueta) VALUES ($1,$2) ON CONFLICT (telefone) DO UPDATE SET etiqueta = $2', [t, indiceValido(bruto)]);
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/etiquetas/sub10', async (req, res) => {
  if (!banco) return res.json({ ok: true, semBanco: true });
  try { const t = telefoneValidadoServidor(req.body.telefone); if (!t) throw new Error('telefone invalido');
    const bruto = req.body.sub10;
    if (bruto !== null && bruto !== undefined && bruto !== '' && indiceValido(bruto) === null)
      return res.status(400).json({ erro: 'Sub-etiqueta inválida. Escolhe uma da lista; nada foi apagado.' });
    await garantirEtiquetasBanco();
    await banco.query('INSERT INTO etiquetas_conversas (telefone, sub10) VALUES ($1,$2) ON CONFLICT (telefone) DO UPDATE SET sub10 = $2', [t, indiceValido(bruto)]);
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/etiquetas/nomes', async (req, res) => {
  if (!banco) return res.json({ ok: true, semBanco: true });
  try {
    await garantirEtiquetasBanco();
    const nomes = (Array.isArray(req.body.nomes) ? req.body.nomes : []).slice(0, 10).map(n => String(n).slice(0, 30));
    const nomesSub = (Array.isArray(req.body.nomesSub) ? req.body.nomesSub : []).slice(0, 10).map(n => String(n).slice(0, 30));
    await banco.query("INSERT INTO config (chave, valor) VALUES ('nomesEtiquetas',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1", [JSON.stringify(nomes)]);
    await banco.query("INSERT INTO config (chave, valor) VALUES ('nomesSub10',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1", [JSON.stringify(nomesSub)]);
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/etiquetas/importar', async (req, res) => {
  if (!banco) return res.json({ ok: true, semBanco: true });
  try {
    await garantirEtiquetasBanco();
    const mapa = (req.body.mapa && typeof req.body.mapa === 'object') ? req.body.mapa : {};
    const sub = (req.body.sub && typeof req.body.sub === 'object') ? req.body.sub : {};
    // Telefone validado/normalizado igual ao resto do painel: chave
    // invalida (lixo, DDD que nao existe) nao entra no banco.
    const validos = new Map();
    let ignorados = 0;
    for (const t of [...new Set([...Object.keys(mapa), ...Object.keys(sub)])]) {
      const norm = normalizarTelefoneBR(t);
      if (norm.erro) { ignorados++; continue; }
      const atual = validos.get(norm.telefone) || { etiqueta: null, sub10: null };
      if (mapa[t] !== undefined) atual.etiqueta = indiceValido(mapa[t]);
      if (sub[t] !== undefined) atual.sub10 = indiceValido(sub[t]);
      validos.set(norm.telefone, atual);
    }
    const linhasEtiquetas = [...validos.entries()];
    for (let i = 0; i < linhasEtiquetas.length; i += 500) {
      const lote = linhasEtiquetas.slice(i, i + 500);
      const valores = [], lugares = [];
      lote.forEach(([tel, v], j) => {
        lugares.push('($' + (j * 3 + 1) + ',$' + (j * 3 + 2) + ',$' + (j * 3 + 3) + ')');
        valores.push(tel, v.etiqueta, v.sub10);
      });
      // Linha que ja existe com um campo vazio (ex.: so sub10) recebe o
      // outro da importacao; campo ja preenchido nunca e sobrescrito.
      await banco.query('INSERT INTO etiquetas_conversas (telefone, etiqueta, sub10) VALUES ' +
        lugares.join(',') + ' ON CONFLICT (telefone) DO UPDATE SET ' +
        'etiqueta=COALESCE(etiquetas_conversas.etiqueta, EXCLUDED.etiqueta), ' +
        'sub10=COALESCE(etiquetas_conversas.sub10, EXCLUDED.sub10)', valores);
    }
    const nomes = (Array.isArray(req.body.nomes) ? req.body.nomes : []).slice(0, 10).map(n => String(n).slice(0, 30));
    const nomesSub = (Array.isArray(req.body.nomesSub) ? req.body.nomesSub : []).slice(0, 10).map(n => String(n).slice(0, 30));
    if (nomes.length) await banco.query("INSERT INTO config (chave, valor) VALUES ('nomesEtiquetas',$1) ON CONFLICT (chave) DO NOTHING", [JSON.stringify(nomes)]);
    if (nomesSub.length) await banco.query("INSERT INTO config (chave, valor) VALUES ('nomesSub10',$1) ON CONFLICT (chave) DO NOTHING", [JSON.stringify(nomesSub)]);
    res.json({ ok: true, importados: linhasEtiquetas.length, ignorados: ignorados,
      aviso: ignorados ? ignorados + ' telefone(s) invalido(s) foram ignorados na importacao de etiquetas.' : '' });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
// ===== ETAPA 3: ROBO DE ATENDIMENTO =====
// Boas-vindas + menu interativo (botoes/lista da API oficial, com fallback
// de texto numerado) + fora de horario + regras por palavra-chave.
// SEGURANCA (regra do Guaraci): o robo NASCE DESLIGADO. O padrao e
// ligado:false sem banco, sem config salva, apos restart e ate se a leitura
// do banco falhar (nesse caso ele fica desligado e tenta reler depois).
// NENHUMA mensagem automatica sai ate o Guaraci ligar na tela
// Configuracoes (so o operador Guaraci Mariano salva a config/liga).
// Os textos padrao abaixo sao apenas SUGESTAO editavel na tela.
// Comportamento quando ligado (webhook de mensagem recebida, depois da
// verificacao de assinatura e do registro da mensagem do cliente):
//   - lista negra / opt-out ("sair", "parar"...): robo nao responde;
//   - conversa pausada (cliente pediu corretor ou operador respondeu
//     manualmente): robo nao responde ate reativar na ficha/conversa;
//   - janela de 24h vencida (mensagem do cliente com mais de 24h): nao
//     tenta texto livre (so modelo aprovado, que o robo nao manda);
//   - fora do horario comercial (America/Sao_Paulo): manda o texto de
//     fora de horario no maximo 1x a cada 6h por conversa; se o cliente
//     pedir corretor, pausa mesmo fora de horario;
//   - "falar com corretor" (botao, lista ou texto): pausa na conversa e
//     manda o texto de transferencia;
//   - opcao do menu (botao/lista, numero 1/2 ou titulo): manda a resposta
//     cadastrada da opcao;
//   - palavra-chave: manda a resposta da regra (primeira que casar);
//   - primeira mensagem de conversa nova (ou retorno apos 30 dias sem
//     falar): boas-vindas 1x (trava persistida por telefone) + menu;
//   - saudacao/"menu": manda o menu de novo. Outra mensagem sem regra:
//     robo fica quieto (operador atende, push ja avisou).
// Dedupe por id da mensagem (memoria + tabela robo_processadas), nao
// responde a status/echo/a si mesmo. Mensagens do robo entram no
// historico como operador "Robo", com wamid/status/ticks iguais aos
// demais envios. Disparo em massa NAO pausa o robo (nao e resposta
// manual numa conversa); responder na conversa (texto, audio, arquivo
// ou modelo individual) pausa.
// Persistencia: Postgres (CREATE/ALTER TABLE IF NOT EXISTS) + espelho em
// memoria. Sem banco, config/estado valem so ate o restart (e o robo
// volta DESLIGADO, que e o lado seguro).
// Rotas novas (autenticadas, atras do exigirSenha + checagem aqui):
//   GET  /api/robo/config            config atual + dentro/fora de horario
//   POST /api/robo/config            salva config (so Guaraci; liga/desliga)
//   GET  /api/robo/conversa/:tel     estado do robo na conversa
//   POST /api/robo/conversa          {telefone, pausado} pausa/reativa
//   POST /api/robo/regras            {palavra, resposta} cria/atualiza regra
//   POST /api/robo/regras/remover    {palavra} apaga regra
const ROBO_CONFIG_PADRAO = {
  ligado: false,
  boasVindas: 'Olá, {{nome}}! 👋 Obrigado por falar com a Vivaz House. Sou o atendimento automático e já vou te ajudar.',
  menuTexto: 'Como posso te ajudar? Toque em uma opção:',
  opcoes: [
    { id: 'comprar', titulo: 'Comprar imóvel', resposta: 'Ótimo! 🏠 Me conta: você procura imóvel em qual bairro e com quantos dormitórios? Um corretor já continua daqui com as melhores opções pra você.' },
    { id: 'visita', titulo: 'Agendar visita', resposta: 'Perfeito! 📅 Me passa o imóvel que você quer conhecer e o melhor dia e horário pra você, que já deixo a visita encaminhada.' },
    { id: 'corretor', titulo: 'Falar com corretor', resposta: '' }
  ],
  transferencia: 'Certo! 👍 Já chamei um corretor pra continuar seu atendimento por aqui. Só um instante.',
  foraHorario: 'Olá, {{nome}}! Obrigado pela mensagem. 🌙 Agora estamos fora do horário de atendimento. Assim que voltarmos, um corretor te responde por aqui mesmo.',
  horario: { dias: [1, 2, 3, 4, 5, 6], inicio: '08:00', fim: '18:00' },
  regras: []
};
let roboConfig = JSON.parse(JSON.stringify(ROBO_CONFIG_PADRAO));
const roboEstados = new Map(); // telefone -> {pausado,motivo,boasVindasEm,foraHorarioEm}
const roboIdsProcessados = new Set();
const roboListaNegraMemoria = new Set(); // espelho da lista negra (vale sem banco)
const porListaNegraOriginalRobo = porListaNegra;
porListaNegra = async function (tel, motivo) {
  roboListaNegraMemoria.add(String(tel || '').replace(/\D/g, ''));
  return porListaNegraOriginalRobo(tel, motivo);
};
const tirarListaNegraOriginalRobo = tirarListaNegra;
tirarListaNegra = async function (tel, motivo) {
  // O webhook antigo tira da lista negra quem responde qualquer coisa
  // (vale pro disparo). Pro robo, a trava so cai se o operador tirar
  // manualmente, o cliente disser que tem interesse, ou o operador
  // reativar o robo na ficha da conversa.
  const m = String(motivo || '');
  // Lote A: so sai da memoria DEPOIS do banco confirmar; se o banco
  // falhar, continua bloqueado em todas as memorias.
  const resultado = await tirarListaNegraOriginalRobo(tel, motivo);
  if (m === 'manual' || m.includes('tenho interesse'))
    roboListaNegraMemoria.delete(String(tel || '').replace(/\D/g, ''));
  return resultado;
};
let promessaRobo = null;
let roboBancoOk = false;
// Lote A: config so pode ser salva depois de LIDA com sucesso do banco
// (ou de nao existir linha salva). Falha de leitura nunca sobrescreve
// config/regras salvas com o padrao.
let roboConfigCarregada = false;
let roboConfigInvalida = false;
let roboProcessandoAtivos = 0;
const roboTravasConversa = new Map(); // telefone -> cadeia (trava por conversa)
const filaRoboAposRestauracao = [];
// Lote A: reenfileirar sem perder nem duplicar. O dedupe por id ja
// marcou a mensagem como processada ANTES do envio; sem a marca de
// reprocesso, a fila pos-restauracao batia no dedupe e a resposta do
// robo sumia. A etapa guarda onde parou (ex.: boas-vindas ja foram,
// falta o menu; transferencia apos pausar).
function reenfileirarRoboAposRestauracao(info, etapa) {
  if (etapa) info._etapaRobo = etapa;
  info._reprocessarAposRestauracao = true;
  const id = info && info.msg && info.msg.id;
  if (id && filaRoboAposRestauracao.some(i => i.msg && i.msg.id === id)) return;
  filaRoboAposRestauracao.push(info);
  if (filaRoboAposRestauracao.length > 500) filaRoboAposRestauracao.splice(0, filaRoboAposRestauracao.length - 500);
}
function textoRoboLimpo(v, max) { return String(v == null ? '' : v).slice(0, max || 1000); }
function horaRoboValida(v, padrao) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(v || ''));
  return m ? m[1] + ':' + m[2] : padrao;
}
function sanitizarConfigRobo(bruta) {
  const b = (bruta && typeof bruta === 'object') ? bruta : {};
  const cfg = JSON.parse(JSON.stringify(ROBO_CONFIG_PADRAO));
  cfg.ligado = b.ligado === true; // so liga com true explicito
  if (typeof b.boasVindas === 'string') cfg.boasVindas = textoRoboLimpo(b.boasVindas, 1000);
  if (typeof b.menuTexto === 'string') cfg.menuTexto = textoRoboLimpo(b.menuTexto, 1024);
  if (typeof b.transferencia === 'string') cfg.transferencia = textoRoboLimpo(b.transferencia, 1000);
  if (typeof b.foraHorario === 'string') cfg.foraHorario = textoRoboLimpo(b.foraHorario, 1000);
  if (Array.isArray(b.opcoes)) {
    cfg.opcoes = ROBO_CONFIG_PADRAO.opcoes.map((padrao, i) => {
      const o = b.opcoes.find(x => x && x.id === padrao.id) || b.opcoes[i] || {};
      return {
        id: padrao.id,
        titulo: textoRoboLimpo(o.titulo, 20).trim() || padrao.titulo,
        resposta: typeof o.resposta === 'string' ? textoRoboLimpo(o.resposta, 1000) : padrao.resposta
      };
    });
  }
  if (b.horario && typeof b.horario === 'object') {
    if (Array.isArray(b.horario.dias))
      cfg.horario.dias = [...new Set(b.horario.dias.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))];
    cfg.horario.inicio = horaRoboValida(b.horario.inicio, cfg.horario.inicio);
    cfg.horario.fim = horaRoboValida(b.horario.fim, cfg.horario.fim);
  }
  if (Array.isArray(b.regras)) {
    const vistas = new Set();
    cfg.regras = [];
    for (const r of b.regras.slice(0, 100)) {
      if (!r) continue;
      const palavra = textoRoboLimpo(r.palavra, 60).trim();
      const resposta = textoRoboLimpo(r.resposta, 1000).trim();
      const chave = semAcentoMinusculo(palavra);
      if (!palavra || !resposta || vistas.has(chave)) continue;
      vistas.add(chave);
      cfg.regras.push({ palavra, resposta });
      if (cfg.regras.length >= 50) break;
    }
  }
  return cfg;
}
function garantirRobo() {
  if (!banco) { roboConfigCarregada = true; return Promise.resolve(false); }
  if (promessaRobo) return promessaRobo;
  const configAntesDaLeitura = roboConfig;
  promessaRobo = (async () => {
    await banco.query('CREATE TABLE IF NOT EXISTS robo_config (chave TEXT PRIMARY KEY, valor TEXT)');
    await banco.query('CREATE TABLE IF NOT EXISTS robo_conversas (telefone TEXT PRIMARY KEY, pausado BOOLEAN, motivo TEXT, boas_vindas_em BIGINT, fora_horario_em BIGINT, atualizado_em BIGINT)');
    await banco.query('ALTER TABLE robo_conversas ADD COLUMN IF NOT EXISTS pausado BOOLEAN');
    await banco.query('ALTER TABLE robo_conversas ADD COLUMN IF NOT EXISTS motivo TEXT');
    await banco.query('ALTER TABLE robo_conversas ADD COLUMN IF NOT EXISTS boas_vindas_em BIGINT');
    await banco.query('ALTER TABLE robo_conversas ADD COLUMN IF NOT EXISTS fora_horario_em BIGINT');
    await banco.query('ALTER TABLE robo_conversas ADD COLUMN IF NOT EXISTS atualizado_em BIGINT');
    await banco.query('CREATE TABLE IF NOT EXISTS robo_processadas (id TEXT PRIMARY KEY, ts BIGINT)');
    const rc = await banco.query("SELECT valor FROM robo_config WHERE chave='config'");
    roboConfigInvalida = false;
    if (rc.rows.length) {
      try { roboConfig = sanitizarConfigRobo(JSON.parse(rc.rows[0].valor)); }
      catch (e) {
        // Config salva ilegivel: robo DESLIGADO em memoria e salvar fica
        // bloqueado (so o Guaraci salvando a tela inteira sobrescreve).
        roboConfig = sanitizarConfigRobo(null);
        roboConfigInvalida = true;
        console.log('robo: config salva invalida, usando padrao DESLIGADO sem sobrescrever a salva');
      }
    }
    const re = await banco.query('SELECT telefone, pausado, motivo, boas_vindas_em, fora_horario_em FROM robo_conversas');
    for (const l of re.rows) {
      if (!roboEstados.has(l.telefone)) roboEstados.set(l.telefone, {
        pausado: l.pausado === true, motivo: l.motivo || '',
        boasVindasEm: l.boas_vindas_em ? Number(l.boas_vindas_em) : null,
        foraHorarioEm: l.fora_horario_em ? Number(l.fora_horario_em) : null
      });
    }
    try {
      await garantirListaNegra();
      const rn = await banco.query('SELECT telefone FROM lista_negra');
      for (const l of rn.rows) { const t = String(l.telefone).replace(/\D/g, ''); roboListaNegraMemoria.add(t); cacheListaNegra.conjunto.add(t); }
      cacheListaNegra.carregado = true; cacheListaNegra.ts = Date.now();
    } catch (e) {}
    roboBancoOk = true;
    roboConfigCarregada = !roboConfigInvalida;
    console.log('robo: config carregada, ligado =', roboConfig.ligado);
    return true;
  })().catch(e => {
    // Falha de leitura: volta pra config anterior (padrao DESLIGADO na
    // subida), nao marca como carregada e tenta reler depois. Salvar
    // fica bloqueado pra nao sobrescrever a config salva com padrao.
    roboConfig = configAntesDaLeitura;
    roboConfigCarregada = false;
    promessaRobo = null; roboBancoOk = false;
    console.log('robo: erro lendo banco, robo segue DESLIGADO:', e.message);
    return false;
  });
  return promessaRobo;
}
garantirRobo();
async function salvarConfigRobo(explicito) {
  if (!banco) return false;
  if (!roboConfigCarregada && !(explicito && roboConfigInvalida)) {
    await garantirRobo();
    if (!roboConfigCarregada && !(explicito && roboConfigInvalida))
      throw new Error('Não consegui ler a configuração salva do robô no banco, então não sobrescrevi nada. Tenta de novo daqui a pouco.');
  }
  await banco.query("INSERT INTO robo_config (chave, valor) VALUES ('config',$1) ON CONFLICT (chave) DO UPDATE SET valor=$1",
    [JSON.stringify(roboConfig)]);
  roboBancoOk = true;
  return true;
}
function estadoRoboDe(telefone) {
  if (!roboEstados.has(telefone))
    roboEstados.set(telefone, { pausado: false, motivo: '', boasVindasEm: null, foraHorarioEm: null, ultimoMenuMsgTs: null });
  return roboEstados.get(telefone);
}
async function salvarEstadoRobo(telefone) {
  const e = estadoRoboDe(telefone);
  if (!banco) return;
  try {
    await garantirRobo();
    if (!roboConfigCarregada && !roboConfigInvalida) return; // leitura falhou: nao sobrescreve estado salvo
    await banco.query(
      'INSERT INTO robo_conversas (telefone, pausado, motivo, boas_vindas_em, fora_horario_em, atualizado_em) VALUES ($1,$2,$3,$4,$5,$6) ' +
      'ON CONFLICT (telefone) DO UPDATE SET pausado=$2, motivo=$3, boas_vindas_em=$4, fora_horario_em=$5, atualizado_em=$6',
      [telefone, e.pausado, e.motivo || null, e.boasVindasEm, e.foraHorarioEm, Date.now()]);
  } catch (err) { console.log('robo: erro salvando estado', err.message); }
}
async function pausarRobo(telefone, motivo) {
  const tel = String(telefone || '').replace(/\D/g, '');
  if (!tel) return;
  const e = estadoRoboDe(tel);
  if (e.pausado && e.motivo === motivo) return;
  e.pausado = true; e.motivo = motivo || '';
  await salvarEstadoRobo(tel);
}
// Chamado quando um operador responde manualmente numa conversa
// (texto/audio/arquivo/modelo individual). Disparo em massa nao chama.
function pausarRoboPorOperador(telefone, operador) {
  acompanharFundo(pausarRobo(telefone, 'operador assumiu (' + (operador || 'operador') + ')')
    .catch(e => console.log('robo: erro pausando', e.message)));
}
function agoraSaoPaulo(agora) {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(agora));
  const mapa = {};
  for (const p of partes) mapa[p.type] = p.value;
  const dias = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { dia: dias[mapa.weekday], minutos: Number(mapa.hour) * 60 + Number(mapa.minute) };
}
function dentroHorarioRobo(agora) {
  const h = roboConfig.horario;
  const sp = agoraSaoPaulo(agora || Date.now());
  const ini = Number(h.inicio.slice(0, 2)) * 60 + Number(h.inicio.slice(3, 5));
  const fim = Number(h.fim.slice(0, 2)) * 60 + Number(h.fim.slice(3, 5));
  if (ini === fim) return h.dias.includes(sp.dia); // mesmo horario = dia todo
  if (ini < fim) return h.dias.includes(sp.dia) && sp.minutos >= ini && sp.minutos < fim;
  // Horario que vira a noite (ex.: 18:00-02:00): vale o dia em que comeca.
  if (sp.minutos >= ini) return h.dias.includes(sp.dia);
  if (sp.minutos < fim) return h.dias.includes((sp.dia + 6) % 7);
  return false;
}
function preencherNomeRobo(texto, nome) {
  return String(texto || '').replace(/\{\{\s*nome\s*\}\}/gi, arrumarPrimeiroNome(nome));
}
async function enviarRobo(telefone, payload, textoHistorico) {
  // Lote A: resultado tipado. Timeout = INCERTO (a Meta pode ter
  // aceitado): quem chama nao repete nem usa fallback, pra nao
  // duplicar boas-vindas/menu. Restaurando = nao registra falha.
  try {
    const resultado = await enviarWhats(payload);
    const wamid = (resultado && resultado.messages && resultado.messages[0] && resultado.messages[0].id) || null;
    pegarConversa(telefone).mensagens.push({
      de: 'eu', texto: textoHistorico, ts: Date.now(), operador: 'Robô',
      wamid: wamid, status: 'sent', statusTs: Date.now()
    });
    try { cacheConversas.ts = 0; } catch (e) {}
    return { ok: true, wamid: wamid };
  } catch (e) {
    if (e && e.codigoMeta === 'restaurando')
      return { ok: false, restaurando: true, erro: e.message };
    const incerto = !!(e && (e.incerto || e.codigoMeta === 'timeout' || e.codigoMeta === 'rede-incerto'));
    pegarConversa(telefone).mensagens.push({
      de: 'eu', texto: textoHistorico, ts: Date.now(), operador: 'Robô',
      status: incerto ? 'sent' : 'failed',
      erroStatus: incerto ? 'Envio incerto (a Meta demorou pra responder); não foi repetido pra não duplicar.' : e.message,
      statusTs: Date.now()
    });
    try { cacheConversas.ts = 0; } catch (e2) {}
    console.log('robo: envio ' + (incerto ? 'incerto (timeout, sem repetir)' : 'falhou'), telefone, e.message);
    return { ok: false, incerto: incerto, erro: e.message };
  }
}
function enviarTextoRobo(telefone, texto, nome) {
  const corpo = preencherNomeRobo(texto, nome).trim();
  if (!corpo) return Promise.resolve({ ok: false, vazio: true });
  return enviarRobo(telefone,
    { messaging_product: 'whatsapp', to: telefone, type: 'text', text: { body: corpo } }, corpo);
}
async function enviarMenuRobo(telefone, nome, tsMsg) {
  // Lote A: menu nao duplica pra mensagens simultaneas do mesmo
  // cliente (mesmo timestamp): a segunda saudacao nao manda outro menu.
  const estadoMenu = estadoRoboDe(telefone);
  if (tsMsg && estadoMenu.ultimoMenuMsgTs && tsMsg <= estadoMenu.ultimoMenuMsgTs)
    return { ok: true, duplicado: true };
  const opcoes = roboConfig.opcoes;
  const corpo = preencherNomeRobo(roboConfig.menuTexto, nome).trim() || 'Como posso te ajudar?';
  const historico = corpo + '\n' + opcoes.map((o, i) => (i + 1) + ') ' + o.titulo).join('\n');
  let payload;
  if (opcoes.length <= 3) {
    payload = { messaging_product: 'whatsapp', to: telefone, type: 'interactive', interactive: {
      type: 'button', body: { text: corpo.slice(0, 1024) },
      action: { buttons: opcoes.map(o => ({ type: 'reply', reply: { id: o.id, title: o.titulo.slice(0, 20) } })) }
    } };
  } else {
    payload = { messaging_product: 'whatsapp', to: telefone, type: 'interactive', interactive: {
      type: 'list', body: { text: corpo.slice(0, 1024) },
      action: { button: 'Ver opções', sections: [{ title: 'Opções', rows: opcoes.slice(0, 10).map(o => ({ id: o.id, title: o.titulo.slice(0, 24) })) }] }
    } };
  }
  const resultadoMenu = await enviarRobo(telefone, payload, historico);
  if (resultadoMenu.ok || resultadoMenu.incerto)
    estadoMenu.ultimoMenuMsgTs = tsMsg || Date.now();
  if (resultadoMenu.ok || resultadoMenu.incerto || resultadoMenu.restaurando)
    return resultadoMenu; // timeout/restaurando: SEM fallback (nao duplica o menu)
  // Meta recusou o interativo de verdade: fallback texto numerado
  // (cliente responde 1, 2 ou 3 e o robo entende do mesmo jeito).
  console.log('robo: menu interativo recusado, usando texto numerado', telefone);
  const resultadoFallback = await enviarTextoRobo(telefone, historico, nome);
  if (resultadoFallback.ok || resultadoFallback.incerto)
    estadoMenu.ultimoMenuMsgTs = tsMsg || Date.now();
  return resultadoFallback;
}
async function roboNaListaNegra(telefone, textoNorm) {
  if (fraseOptoutClara(textoNorm)) return true;
  if (roboListaNegraMemoria.has(telefone)) return true;
  if (listaNegraSomenteMemoria.has(telefone)) return true;
  if (cacheListaNegra.conjunto.has(telefone)) return true;
  // Fail-closed: sem banco ou sem conseguir conferir, robo nao responde.
  if (!banco) return true;
  try {
    await garantirListaNegra();
    const r = await banco.query('SELECT telefone FROM lista_negra WHERE telefone=$1', [telefone]);
    if (r.rows.length) cacheListaNegra.conjunto.add(telefone);
    return r.rows.length > 0;
  } catch (e) {
    console.log('robo: erro conferindo lista negra, nao responde', e.message);
    return true;
  }
}
// Pausa so com pedido claro de humano: "corretor"/"humano" soltos no
// meio da frase ("o corretor da outra imobiliaria...", "sou humano")
// NAO pausam o robo.
function clientePediuCorretor(textoNorm) {
  const t = String(textoNorm || '').trim();
  if (!t) return false;
  if (['corretor', 'atendente', 'humano', 'falar com corretor', 'falar com atendente',
       'falar com humano', 'atendimento humano', 'pessoa de verdade'].includes(t)) return true;
  return /(falar|conversar|atendimento|atendido|atendida|transferir|transfere|passar|passa|chamar|chama|quero|queria|preciso|prefiro)\b[^.!?]{0,30}\b(corretor|atendente|humano|pessoa)\b/.test(t) ||
    /\bnao quero\b[^.!?]{0,20}\b(robo|bot|maquina|automatico)\b/.test(t) ||
    /\b(sair|para|parar) (do|com o|esse) (robo|bot)\b/.test(t);
}
const SAUDACOES_ROBO = ['oi', 'ola', 'bom dia', 'boa tarde', 'boa noite', 'menu', 'opcoes', 'inicio', 'comecar'];
// Lote A: trava POR CONVERSA: mensagens simultaneas do mesmo cliente
// processam uma de cada vez (boas-vindas/menu/fora-de-horario nao
// duplicam). Durante restauracao, segura pra depois (sem perder).
async function processarMensagemRobo(info) {
  const telefoneTrava = String((info && info.msg && info.msg.from) || '').replace(/\D/g, '');
  if (restaurandoBackup) { reenfileirarRoboAposRestauracao(info); return; }
  roboProcessandoAtivos++;
  const anterior = roboTravasConversa.get(telefoneTrava) || Promise.resolve();
  let liberarTrava;
  const minhaVez = new Promise(r => { liberarTrava = r; });
  const cadeia = anterior.then(() => minhaVez);
  roboTravasConversa.set(telefoneTrava, cadeia);
  try {
    await anterior.catch(() => {});
    if (restaurandoBackup) { reenfileirarRoboAposRestauracao(info); return; }
    return await processarMensagemRoboInterno(info);
  } finally {
    roboProcessandoAtivos--;
    liberarTrava();
    if (roboTravasConversa.get(telefoneTrava) === cadeia)
      roboTravasConversa.delete(telefoneTrava);
  }
}
function retomarRoboAposRestauracao() {
  const fila = filaRoboAposRestauracao.splice(0);
  for (const info of fila)
    acompanharFundo(processarMensagemRobo(info)
      .catch(e => console.log('robo: erro processando apos restauracao', e.message)));
}
// Mensagem reenfileirada por restauracao NAO pode ficar marcada como
// processada: senao, ao retomar, o dedupe engole e o robo nunca responde.
async function desmarcarRoboProcessada(id) {
  if (!id) return;
  roboIdsProcessados.delete(id);
  if (banco) {
    try { await banco.query('DELETE FROM robo_processadas WHERE id = $1', [String(id)]); }
    catch (e) { console.log('robo: erro desmarcando processada', e.message); }
  }
}
async function processarMensagemRoboInterno(info) {
  const { msg, nome, numeroEmpresa, ultimaClienteAnteriorTs, tinhaConversa } = info;
  const telefone = String(msg.from || '').replace(/\D/g, '');
  if (!telefone || telefone.length < 10) return;
  if (numeroEmpresa && telefone === numeroEmpresa) return; // nao responde a si mesmo
  if (['system', 'unsupported', 'reaction', 'order', 'request_welcome'].includes(msg.type)) return;
  await garantirRobo();
  if (banco && !roboConfigCarregada) return; // leitura falhou: nao marca processada
  // Dedupe por id da mensagem (webhook pode repetir a entrega).
  if (msg.id) {
    if (roboIdsProcessados.has(msg.id) && !info._reprocessarAposRestauracao) return;
    roboIdsProcessados.add(msg.id);
    if (roboIdsProcessados.size > 2000) roboIdsProcessados.delete(roboIdsProcessados.values().next().value);
    if (banco) {
      try {
        await garantirRobo();
        const r = await banco.query('INSERT INTO robo_processadas (id, ts) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING',
          [String(msg.id), Date.now()]);
        if (r.rowCount === 0 && !info._reprocessarAposRestauracao) return; // ja processada antes de um restart
      } catch (e) { /* dedupe em memoria ja valeu */ }
    }
  }
  if (!roboConfig.ligado) return; // DESLIGADO: zero envio automatico
  if (restaurandoBackup) { reenfileirarRoboAposRestauracao(info); return; }
  const agora = Date.now();
  // Timestamp futuro nao trava o menu nem estica a janela de 24h.
  const tsMsg = Math.min(Number(msg.timestamp) * 1000 || agora, agora + 5 * 60 * 1000);
  // Janela de 24h: fora dela nao tenta texto livre/interativo.
  if (agora - tsMsg > 24 * 60 * 60 * 1000) return;
  let texto = '', opcaoId = '';
  if (msg.type === 'text') texto = (msg.text && msg.text.body) || '';
  if (msg.type === 'button') { texto = (msg.button && (msg.button.text || msg.button.payload)) || ''; opcaoId = (msg.button && msg.button.payload) || ''; }
  if (msg.type === 'interactive') {
    const br = msg.interactive && msg.interactive.button_reply;
    const lr = msg.interactive && msg.interactive.list_reply;
    texto = (br && br.title) || (lr && lr.title) || '';
    opcaoId = (br && br.id) || (lr && lr.id) || '';
  }
  const textoNorm = semAcentoMinusculo(texto);
  if (await roboNaListaNegra(telefone, textoNorm)) return;
  const estado = estadoRoboDe(telefone);
  // Retomada pos-restauracao da etapa que faltou (mesmo pausado, no
  // caso da transferencia: a pausa foi do proprio robo).
  if (info._etapaRobo === 'transferencia') {
    info._etapaRobo = null;
    const rTransf = await enviarTextoRobo(telefone, roboConfig.transferencia, nome);
    if (rTransf.restaurando) reenfileirarRoboAposRestauracao(info, 'transferencia');
    return;
  }
  if (info._etapaRobo === 'menuAposBoasVindas') {
    info._etapaRobo = null;
    const rMenu = await enviarMenuRobo(telefone, nome, tsMsg);
    if (rMenu.restaurando) reenfileirarRoboAposRestauracao(info, 'menuAposBoasVindas');
    return;
  }
  if (estado.pausado) return;
  const opcao = roboConfig.opcoes.find(o => o.id === opcaoId) ||
    roboConfig.opcoes.find(o => semAcentoMinusculo(o.titulo) === textoNorm && textoNorm) ||
    (/^[123]$/.test(textoNorm) ? roboConfig.opcoes[Number(textoNorm) - 1] : null);
  const querCorretor = (opcao && opcao.id === 'corretor') || clientePediuCorretor(textoNorm);
  if (!dentroHorarioRobo(agora)) {
    if (querCorretor) await pausarRobo(telefone, 'cliente pediu corretor');
    const travaFora = estado.foraHorarioEm && (agora - estado.foraHorarioEm) < 6 * 60 * 60 * 1000;
    if (!travaFora && roboConfig.foraHorario.trim()) {
      const rFora = await enviarTextoRobo(telefone, roboConfig.foraHorario, nome);
      if (rFora.restaurando) { reenfileirarRoboAposRestauracao(info); return; }
      if (rFora.ok || rFora.incerto) { // incerto marca tambem: nao duplica
        estado.foraHorarioEm = agora;
        await salvarEstadoRobo(telefone);
      }
    }
    return;
  }
  if (querCorretor) {
    await pausarRobo(telefone, 'cliente pediu corretor');
    const rTransf = await enviarTextoRobo(telefone, roboConfig.transferencia, nome);
    if (rTransf.restaurando) reenfileirarRoboAposRestauracao(info, 'transferencia');
    return;
  }
  const trintaDias = 30 * 24 * 60 * 60 * 1000;
  const conversaNova = !tinhaConversa ||
    (ultimaClienteAnteriorTs && (agora - ultimaClienteAnteriorTs) > trintaDias);
  const boasVindasDevidas = conversaNova &&
    (!estado.boasVindasEm || (agora - estado.boasVindasEm) > trintaDias);
  if (boasVindasDevidas) {
    let resultadoBoas = { ok: true };
    if (roboConfig.boasVindas.trim()) resultadoBoas = await enviarTextoRobo(telefone, roboConfig.boasVindas, nome);
    if (resultadoBoas.restaurando) { reenfileirarRoboAposRestauracao(info); return; }
    if (resultadoBoas.incerto) {
      // Timeout: pode ter chegado. Marca como enviada pra nao duplicar
      // na proxima mensagem e avisa no banner.
      console.log('robo: boas-vindas incertas (timeout) pra', telefone, '- marcadas como enviadas pra nao duplicar');
      try { registrarErro(telefone, '', 'Robô: boas-vindas incertas (a Meta demorou)', 'Podem ter chegado; não repeti pra não duplicar. Confere a conversa.'); } catch (e) {}
    } else if (!resultadoBoas.ok) {
      // Falha NAO silenciosa: log, aviso no banner de erros e a trava
      // de boas-vindas nao e marcada (tenta de novo na proxima msg).
      console.log('robo: boas-vindas FALHOU pra', telefone, '- nao marquei como enviada, tento de novo na proxima mensagem');
      try { registrarErro(telefone, '', 'Robô: boas-vindas não foram enviadas', 'Confere a conversa e responde manualmente se precisar.'); } catch (e) {}
      return;
    }
    estado.boasVindasEm = agora;
    await salvarEstadoRobo(telefone);
    const resultadoMenuBoas = await enviarMenuRobo(telefone, nome, tsMsg);
    if (resultadoMenuBoas.restaurando) { reenfileirarRoboAposRestauracao(info, 'menuAposBoasVindas'); return; }
    if (!resultadoMenuBoas.ok && !resultadoMenuBoas.incerto) {
      console.log('robo: menu apos boas-vindas FALHOU pra', telefone);
      try { registrarErro(telefone, '', 'Robô: menu de opções não foi enviado', 'As boas-vindas foram, mas o menu não. Confere a conversa.'); } catch (e) {}
    }
    return;
  }
  if (opcao && opcao.resposta.trim()) {
    const rOpcao = await enviarTextoRobo(telefone, opcao.resposta, nome);
    if (rOpcao.restaurando) reenfileirarRoboAposRestauracao(info);
    return;
  }
  if (opcao) {
    const rMenuOpcao = await enviarMenuRobo(telefone, nome, tsMsg);
    if (rMenuOpcao.restaurando) reenfileirarRoboAposRestauracao(info);
    return;
  }
  const regra = roboConfig.regras.find(r => {
    const palavra = semAcentoMinusculo(r.palavra);
    return palavra && textoNorm.includes(palavra);
  });
  if (regra) {
    const rRegra = await enviarTextoRobo(telefone, regra.resposta, nome);
    if (rRegra.restaurando) reenfileirarRoboAposRestauracao(info);
    return;
  }
  if (SAUDACOES_ROBO.includes(textoNorm)) {
    const rMenuSaud = await enviarMenuRobo(telefone, nome, tsMsg);
    if (rMenuSaud.restaurando) reenfileirarRoboAposRestauracao(info);
    return;
  }
  // Sem regra/opcao: robo fica quieto, operador atende.
}
// Webhook: captura antes do handler final registrar (pra saber se a
// conversa e nova), mas processa DEPOIS do registro final da mensagem
// E do opt-out de campanha (que roda na cadeia antes do handler final
// e e aguardado por ele). Lote A: antes o robo disparava logo apos o
// next() e corria na frente dos dois. A espera e por pedido, com
// teto de seguranca pra nunca perder a mensagem do robo.
app.post('/webhook', (req, res, next) => {
  const pendentes = [];
  for (const value of valoresWebhook(req)) {
    const numeroEmpresa = String((value.metadata && value.metadata.display_phone_number) || '').replace(/\D/g, '');
    for (const msg of listaWebhook(value.messages)) {
      try {
        if (!msg || typeof msg !== 'object' || !msg.from) continue;
        const tel = String(msg.from || '').replace(/\D/g, '');
        const conversa = conversas.get(tel);
        let ultimaClienteAnteriorTs = null;
        if (conversa) for (let i = conversa.mensagens.length - 1; i >= 0; i--)
          if (conversa.mensagens[i].de === 'cliente') { ultimaClienteAnteriorTs = conversa.mensagens[i].ts; break; }
        const contato = listaWebhook(value.contacts).find(c => c && c.wa_id === msg.from);
        pendentes.push({
          msg, numeroEmpresa,
          nome: (contato && contato.profile && contato.profile.name) || (conversa && conversa.nome) || tel,
          tinhaConversa: !!(conversa && conversa.mensagens.length),
          ultimaClienteAnteriorTs
        });
      } catch (e) { console.log('robo: item de webhook ignorado', e.message); }
    }
  }
  if (pendentes.length) {
    let resolverRegistro;
    const promessaRegistro = new Promise(r => { resolverRegistro = r; });
    req._registroFinalWebhook = { promessa: promessaRegistro, resolver: resolverRegistro };
    acompanharFundo((async () => {
      await Promise.race([promessaRegistro,
        new Promise(r => setTimeout(r, 90000).unref?.())]);
      for (const info of pendentes) {
        try {
          const registrada = info.msg.id ? mensagensPorWamid.get(info.msg.id) : null;
          const salvando = registrada && registrada.mensagem && registrada.mensagem._salvandoBanco;
          if (salvando) await Promise.race([Promise.resolve(salvando).catch(() => {}),
            new Promise(r => setTimeout(r, 20000).unref?.())]);
          await processarMensagemRobo(info);
        } catch (e) { console.log('robo: erro processando mensagem', e.message); }
      }
    })());
  }
  next();
});
// Operador respondeu manualmente na conversa -> pausa o robo nela.
app.use((req, res, next) => {
  if (req.method === 'POST' && ['/api/enviar', '/api/audio', '/api/arquivo'].includes(req.path)) {
    const telefone = String((req.body && req.body.telefone) || req.query.telefone || '').replace(/\D/g, '');
    const operador = req.operador;
    res.on('finish', () => {
      if (telefone && res.statusCode < 300) pausarRoboPorOperador(telefone, operador);
    });
  }
  next();
});
app.get('/api/robo/config', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  await garantirRobo();
  res.json({
    config: roboConfig, semBanco: !banco || !roboBancoOk,
    dentroHorario: dentroHorarioRobo(Date.now()),
    souGuaraci: operadorDoPedido(req) === 'Guaraci Mariano'
  });
});
app.post('/api/robo/config', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'nao autorizado' });
  if (operador !== 'Guaraci Mariano')
    return res.status(403).json({ erro: 'Só o Guaraci pode mudar a configuração do robô (inclusive ligar e desligar).' });
  await garantirRobo();
  if (banco && !roboConfigCarregada && !roboConfigInvalida)
    return res.status(503).json({ erro: 'Não consegui ler a configuração salva do robô no banco, então não sobrescrevi nada. Tenta de novo daqui a pouco.' });
  // Celular e computador salvando ao mesmo tempo: um de cada vez, pra
  // uma regra/config nao apagar a outra no meio.
  const resultadoConfig = await comTravaEstado('robo-config', async () => {
    roboConfig = sanitizarConfigRobo(req.body || {});
    let semBanco = !banco;
    try { if (banco) await salvarConfigRobo(true); }
    catch (e) { semBanco = true; console.log('robo: erro salvando config', e.message); }
    console.log('robo: config salva por', operador, '- ligado =', roboConfig.ligado);
    return { ok: true, config: roboConfig, semBanco };
  });
  res.json(resultadoConfig);
});
app.get('/api/robo/conversa/:telefone', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  await garantirRobo();
  const tel = String(req.params.telefone || '').replace(/\D/g, '');
  const e = estadoRoboDe(tel);
  res.json({ telefone: tel, ligado: roboConfig.ligado, pausado: e.pausado, motivo: e.motivo, boasVindasEm: e.boasVindasEm });
});
app.post('/api/robo/conversa', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'nao autorizado' });
  await garantirRobo();
  const tel = String((req.body && req.body.telefone) || '').replace(/\D/g, '');
  if (!tel) return res.status(400).json({ erro: 'Faltou o telefone' });
  const e = estadoRoboDe(tel);
  if (req.body && req.body.pausado === false) roboListaNegraMemoria.delete(tel);
  e.pausado = !!(req.body && req.body.pausado);
  e.motivo = e.pausado ? 'pausado por ' + operador : '';
  await salvarEstadoRobo(tel);
  res.json({ ok: true, telefone: tel, ligado: roboConfig.ligado, pausado: e.pausado, motivo: e.motivo });
});
app.post('/api/robo/regras', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'nao autorizado' });
  if (operador !== 'Guaraci Mariano')
    return res.status(403).json({ erro: 'Só o Guaraci pode mudar as regras do robô.' });
  await garantirRobo();
  if (banco && !roboConfigCarregada)
    return res.status(503).json({ erro: 'Não consegui ler as regras salvas do robô no banco, então não sobrescrevi nada. Tenta de novo daqui a pouco.' });
  const palavra = textoRoboLimpo(req.body && req.body.palavra, 60).trim();
  const resposta = textoRoboLimpo(req.body && req.body.resposta, 1000).trim();
  if (!palavra || !resposta) return res.status(400).json({ erro: 'Preenche a palavra-chave e a resposta.' });
  const resultadoRegra = await comTravaEstado('robo-config', async () => {
    const chave = semAcentoMinusculo(palavra);
    const existente = roboConfig.regras.find(r => semAcentoMinusculo(r.palavra) === chave);
    if (existente) { existente.palavra = palavra; existente.resposta = resposta; }
    else {
      if (roboConfig.regras.length >= 50) return { erroLimite: true };
      roboConfig.regras.push({ palavra, resposta });
    }
    let semBanco = !banco;
    try { if (banco) await salvarConfigRobo(); } catch (e) { semBanco = true; }
    return { ok: true, regras: roboConfig.regras, semBanco };
  });
  if (resultadoRegra.erroLimite)
    return res.status(400).json({ erro: 'Limite de 50 regras atingido.' });
  res.json(resultadoRegra);
});
app.post('/api/robo/regras/remover', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'nao autorizado' });
  if (operador !== 'Guaraci Mariano')
    return res.status(403).json({ erro: 'Só o Guaraci pode mudar as regras do robô.' });
  await garantirRobo();
  if (banco && !roboConfigCarregada)
    return res.status(503).json({ erro: 'Não consegui ler as regras salvas do robô no banco, então não sobrescrevi nada. Tenta de novo daqui a pouco.' });
  const resultadoRemocao = await comTravaEstado('robo-config', async () => {
    const chave = semAcentoMinusculo(req.body && req.body.palavra);
    roboConfig.regras = roboConfig.regras.filter(r => semAcentoMinusculo(r.palavra) !== chave);
    let semBanco = !banco;
    try { if (banco) await salvarConfigRobo(); } catch (e) { semBanco = true; }
    return { ok: true, regras: roboConfig.regras, semBanco };
  });
  res.json(resultadoRemocao);
});
// ===== FIM ETAPA 3 ROBO =====
// ===== ETAPA 4: CAMPANHAS =====
// Campanhas com modelo aprovado (mesmo fluxo de variaveis/foto do disparo:
// campos, previa, "Escolher foto" -> media id reutilizado), publico por
// etiqueta/interesse/todos com contagem ao vivo, agendamento
// (America/Sao_Paulo) ou envio imediato, SEMPRE com confirmacao do total
// (o servidor confere o total confirmado contra o publico resolvido na
// hora de criar; se mudou, recusa e pede confirmacao de novo). Nenhuma
// campanha nasce ou sai sem acao explicita do operador Guaraci.
//
// Envio em lotes com ritmo seguro, um destinatario por vez, no servidor:
// pausa entre mensagens e pausa maior a cada lote (config interna por
// variavel de ambiente, com padrao seguro: CAMPANHA_PAUSA_MS=2000,
// CAMPANHA_LOTE=20, CAMPANHA_PAUSA_LOTE_MS=15000,
// CAMPANHA_VERIFICACAO_MS=30000). Progresso, pausar/retomar/cancelar na
// tela. Cada envio reaproveita enviarWhats (trava da lista negra inclusa)
// e entra no historico da conversa como operador "Campanha", com
// wamid/status/ticks/horario iguais aos demais envios. Disparo de
// campanha NAO pausa o robo (nao e resposta manual numa conversa).
// Erro de conta da Meta (cobranca 131042, conta restrita 131031, token
// 190, bloqueio 368) PAUSA a campanha sozinho e devolve o destinatario
// pra fila: nao queima a lista inteira falhando um por um. O operador
// regulariza e toca em Retomar. Erro individual (numero sem WhatsApp
// etc.) marca falha com motivo traduzido e segue pro proximo.
//
// Opt-out: quem responder SAIR/PARAR (e variacoes claras: descadastrar,
// cancelar, remover, nao quero receber, stop...) entra na lista de
// descadastro de campanhas (tabela campanhas_optout), que e separada da
// lista negra: responder outra coisa depois NAO tira do descadastro
// (so o operador tira, na tela de Campanhas). Tambem entra na lista
// negra existente, como ja acontecia. Quem esta descadastrado ou na
// lista negra nunca recebe campanha: e excluido na criacao e conferido
// de novo antes de cada envio (inclusive no meio de um disparo em
// andamento, que marca o pendente como excluido).
//
// Publico e uma FOTO do momento da criacao (destinatarios gravados);
// etiqueta/interesse mudando depois nao altera campanha ja criada ou
// agendada. Agendamento por verificacao periodica no servidor, sem
// dependencia nova: se o servidor dormir (Render free) e acordar depois
// da hora, a campanha dispara atrasada e o relatorio mostra o atraso.
// Restart no meio do envio: retoma so os pendentes; quem ja recebeu
// (enviado/entregue/lido, com wamid) nunca recebe de novo
// (idempotencia por destinatario). Quem estava exatamente "enviando"
// no instante da queda vira falha visivel ("envio interrompido"), sem
// reenvio automatico, pra nao duplicar mensagem de marketing.
// Persistencia: Postgres (CREATE/ALTER TABLE IF NOT EXISTS) + espelho em
// memoria. Sem banco, funciona em memoria e nao sobrevive a restart
// (a tela avisa). A entrega depende da cobranca da Meta regularizada
// (erro 131042): aviso honesto fixo na tela de Campanhas.
// Rotas novas (autenticadas, atras do exigirSenha + checagem aqui):
//   GET  /api/campanhas                  lista + relatorio resumido
//   POST /api/campanhas                  cria (exige total confirmado)
//   GET  /api/campanhas/opcoes           etiquetas/interesses com totais
//   GET  /api/campanhas/publico          contagem ao vivo do publico
//   GET  /api/campanhas/optout           descadastrados
//   POST /api/campanhas/optout           descadastra manualmente
//   POST /api/campanhas/optout/remover   tira do descadastro
//   GET  /api/campanhas/:id              relatorio + destinatarios
//   POST /api/campanhas/:id/pausar|retomar|cancelar
const CAMPANHA_PAUSA_MS = Math.min(60000, Math.max(0,
  Number(process.env.CAMPANHA_PAUSA_MS) >= 0 && process.env.CAMPANHA_PAUSA_MS !== undefined
    ? Number(process.env.CAMPANHA_PAUSA_MS) : 2000));
const CAMPANHA_LOTE = Math.min(500, Math.max(1,
  Number(process.env.CAMPANHA_LOTE) > 0 ? Number(process.env.CAMPANHA_LOTE) : 20));
const CAMPANHA_PAUSA_LOTE_MS = Math.min(600000, Math.max(0,
  Number(process.env.CAMPANHA_PAUSA_LOTE_MS) >= 0 && process.env.CAMPANHA_PAUSA_LOTE_MS !== undefined
    ? Number(process.env.CAMPANHA_PAUSA_LOTE_MS) : 15000));
const CAMPANHA_VERIFICACAO_MS = Math.min(3600000, Math.max(250,
  Number(process.env.CAMPANHA_VERIFICACAO_MS) > 0 ? Number(process.env.CAMPANHA_VERIFICACAO_MS) : 30000));
const campanhasMem = new Map(); // id -> campanha (com destinatarios: [])
const campanhaPorWamid = new Map(); // wamid -> destinatario
const optoutMem = new Map(); // telefone -> {telefone,motivo,origem,ts}
let promessaCampanhas = null;
let campanhasBancoOk = false;
let filaCampanhasRodando = false;
let campanhasCarregando = false;
// Lote A: reserva sincrona de idempotencia (chave -> promessa do
// resultado), campanhas com envio ativo e reconciliacao de registros.
const reservasCampanha = new Map();
const campanhasEmEnvioAtivo = new Set();
let reconciliandoRegistrosCampanha = false;

function garantirCampanhas() {
  if (!banco) return Promise.resolve(false);
  if (promessaCampanhas) return promessaCampanhas;
  campanhasCarregando = true;
  promessaCampanhas = (async () => {
    await banco.query('CREATE TABLE IF NOT EXISTS campanhas (id TEXT PRIMARY KEY, nome TEXT, modelo TEXT, idioma TEXT, variaveis TEXT, publico_tipo TEXT, publico_valor TEXT, publico_descricao TEXT, status TEXT, agendada_para BIGINT, iniciada_em BIGINT, concluida_em BIGINT, criada_em BIGINT, criada_por TEXT, atrasada BOOLEAN, atraso_ms BIGINT, motivo_pausa TEXT)');
    for (const col of ['nome TEXT', 'modelo TEXT', 'idioma TEXT', 'variaveis TEXT', 'publico_tipo TEXT',
      'publico_valor TEXT', 'publico_descricao TEXT', 'status TEXT', 'agendada_para BIGINT',
      'iniciada_em BIGINT', 'concluida_em BIGINT', 'criada_em BIGINT', 'criada_por TEXT',
      'atrasada BOOLEAN', 'atraso_ms BIGINT', 'motivo_pausa TEXT'])
      await banco.query('ALTER TABLE campanhas ADD COLUMN IF NOT EXISTS ' + col);
    await banco.query('CREATE TABLE IF NOT EXISTS campanha_destinatarios (id TEXT PRIMARY KEY, campanha_id TEXT, telefone TEXT, nome TEXT, status TEXT, wamid TEXT, erro TEXT, enviado_em BIGINT, status_ts BIGINT, respondido_em BIGINT, tentativas INT)');
    for (const col of ['campanha_id TEXT', 'telefone TEXT', 'nome TEXT', 'status TEXT', 'wamid TEXT',
      'erro TEXT', 'enviado_em BIGINT', 'status_ts BIGINT', 'respondido_em BIGINT', 'tentativas INT'])
      await banco.query('ALTER TABLE campanha_destinatarios ADD COLUMN IF NOT EXISTS ' + col);
    await banco.query('CREATE INDEX IF NOT EXISTS campanha_dest_campanha_idx ON campanha_destinatarios (campanha_id)');
    await banco.query('CREATE INDEX IF NOT EXISTS campanha_dest_wamid_idx ON campanha_destinatarios (wamid)');
    await banco.query('CREATE TABLE IF NOT EXISTS campanhas_optout (telefone TEXT PRIMARY KEY, motivo TEXT, origem TEXT, ts BIGINT)');
    for (const col of ['motivo TEXT', 'origem TEXT', 'ts BIGINT'])
      await banco.query('ALTER TABLE campanhas_optout ADD COLUMN IF NOT EXISTS ' + col);
    const ro = await banco.query('SELECT telefone, motivo, origem, ts FROM campanhas_optout');
    for (const l of ro.rows) if (!optoutMem.has(l.telefone)) optoutMem.set(l.telefone, {
      telefone: l.telefone, motivo: l.motivo || '', origem: l.origem || '',
      ts: l.ts ? Number(l.ts) : null
    });
    const rc = await banco.query('SELECT * FROM campanhas');
    for (const l of rc.rows) {
      if (campanhasMem.has(l.id)) continue; // memoria mais nova vence
      let variaveis = {};
      try { variaveis = JSON.parse(l.variaveis || '{}'); } catch (e) {}
      campanhasMem.set(l.id, {
        id: l.id, nome: l.nome || '', modelo: l.modelo || '', idioma: l.idioma || 'pt_BR',
        variaveis: variaveis, publicoTipo: l.publico_tipo || 'todos',
        publicoValor: l.publico_valor || '', publicoDescricao: l.publico_descricao || '',
        status: l.status || 'agendada',
        agendadaPara: l.agendada_para ? Number(l.agendada_para) : null,
        iniciadaEm: l.iniciada_em ? Number(l.iniciada_em) : null,
        concluidaEm: l.concluida_em ? Number(l.concluida_em) : null,
        criadaEm: l.criada_em ? Number(l.criada_em) : null,
        criadaPor: l.criada_por || '', atrasada: l.atrasada === true,
        atrasoMs: l.atraso_ms ? Number(l.atraso_ms) : null,
        motivoPausa: l.motivo_pausa || '', destinatarios: []
      });
    }
    const rd = await banco.query('SELECT * FROM campanha_destinatarios');
    for (const l of rd.rows) {
      const c = campanhasMem.get(l.campanha_id);
      if (!c || c.destinatarios.some(d => d.id === l.id)) continue;
      const d = {
        id: l.id, campanhaId: l.campanha_id, telefone: l.telefone, nome: l.nome || '',
        status: l.status || 'pendente', wamid: l.wamid || null, erro: l.erro || null,
        enviadoEm: l.enviado_em ? Number(l.enviado_em) : null,
        statusTs: l.status_ts ? Number(l.status_ts) : null,
        respondidoEm: l.respondido_em ? Number(l.respondido_em) : null,
        tentativas: Number(l.tentativas) || 0
      };
      // Restart no meio de um envio: INCERTO, nao reenvia (pode ter
      // chegado) e nao conta como falha confirmada.
      if (d.status === 'enviando') {
        d.status = 'incerto';
        d.erro = 'Envio incerto: o servidor reiniciou no meio e a mensagem pode ter chegado. Não foi reenviado para não duplicar.';
        d.statusTs = Date.now();
        acompanharFundo(salvarDestinatarioSeguro(d));
      }
      c.destinatarios.push(d);
      if (d.wamid) campanhaPorWamid.set(d.wamid, d);
    }
    for (const c of campanhasMem.values())
      c.destinatarios.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    campanhasBancoOk = true;
    console.log('campanhas carregadas:', campanhasMem.size, '| descadastrados:', optoutMem.size);
    return true;
  })().then(ok => { campanhasCarregando = false; return ok; }).catch(e => {
    campanhasCarregando = false;
    promessaCampanhas = null; campanhasBancoOk = false;
    console.log('campanhas: erro acessando banco (segue em memoria e tenta de novo):', e.message);
    return false;
  });
  return promessaCampanhas;
}
async function salvarCampanha(c) {
  if (!banco) return;
  try {
    if (!campanhasCarregando) await garantirCampanhas();
    await banco.query(
      'INSERT INTO campanhas (id, nome, modelo, idioma, variaveis, publico_tipo, publico_valor, publico_descricao, status, agendada_para, iniciada_em, concluida_em, criada_em, criada_por, atrasada, atraso_ms, motivo_pausa) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ' +
      'ON CONFLICT (id) DO UPDATE SET nome=$2, modelo=$3, idioma=$4, variaveis=$5, publico_tipo=$6, publico_valor=$7, publico_descricao=$8, status=$9, agendada_para=$10, iniciada_em=$11, concluida_em=$12, criada_em=$13, criada_por=$14, atrasada=$15, atraso_ms=$16, motivo_pausa=$17',
      [c.id, c.nome, c.modelo, c.idioma, JSON.stringify(c.variaveis || {}), c.publicoTipo,
       String(c.publicoValor == null ? '' : c.publicoValor), c.publicoDescricao, c.status,
       c.agendadaPara, c.iniciadaEm, c.concluidaEm, c.criadaEm, c.criadaPor,
       !!c.atrasada, c.atrasoMs, c.motivoPausa || null]);
  } catch (e) {
    console.log('campanhas: erro salvando campanha', e.message);
    throw e; // quem chama decide: nao finge que salvou
  }
}
async function salvarDestinatarioCampanha(d) {
  if (!banco) return;
  try {
    if (!campanhasCarregando) await garantirCampanhas();
    await banco.query(
      'INSERT INTO campanha_destinatarios (id, campanha_id, telefone, nome, status, wamid, erro, enviado_em, status_ts, respondido_em, tentativas) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ' +
      'ON CONFLICT (id) DO UPDATE SET campanha_id=$2, telefone=$3, nome=$4, status=$5, wamid=$6, erro=$7, enviado_em=$8, status_ts=$9, respondido_em=$10, tentativas=$11',
      [d.id, d.campanhaId, d.telefone, d.nome || null, d.status, d.wamid, d.erro,
       d.enviadoEm, d.statusTs, d.respondidoEm, d.tentativas || 0]);
  } catch (e) {
    console.log('campanhas: erro salvando destinatario', e.message);
    throw e;
  }
}
async function conjuntoListaNegra() {
  // Cache de 60s + atualizacao na hora em por/tirarListaNegra: campanha
  // nao le a lista inteira do banco pra cada destinatario.
  // Lote A: o refresh NUNCA descarta bloqueio so em memoria (insert no
  // banco falhou): ele continua valendo ate confirmar ou sair manual.
  const conjunto = new Set([...cacheListaNegra.conjunto,
    ...listaNegraSomenteMemoria, ...roboListaNegraMemoria]);
  if (!banco) return conjunto;
  if (cacheListaNegra.carregado && Date.now() - cacheListaNegra.ts < 60000)
    return conjunto;
  await garantirListaNegra();
  const r = await banco.query('SELECT telefone FROM lista_negra'); // erro sobe: fail-closed
  cacheListaNegra.conjunto = new Set([
    ...r.rows.map(l => String(l.telefone).replace(/\D/g, '')),
    ...listaNegraSomenteMemoria]);
  cacheListaNegra.carregado = true;
  cacheListaNegra.ts = Date.now();
  return new Set([...cacheListaNegra.conjunto, ...roboListaNegraMemoria]);
}
// Lote A: salvar sem derrubar o loop. Falha vira "registro pendente" e
// reconcilia depois; nunca transforma envio aceito pela Meta em falha.
function agendarReconciliacaoCampanha() {
  setTimeout(() => acompanharFundo(reconciliarRegistrosCampanha()
    .catch(e => console.log('campanhas: erro reconciliando registros', e.message))), 5000).unref?.();
}
async function salvarDestinatarioSeguro(d) {
  try {
    await salvarDestinatarioCampanha(d);
    d.registroPendente = false; d.erroRegistro = null;
    return true;
  } catch (e) {
    d.registroPendente = true; d.erroRegistro = e.message;
    console.log('campanhas: registro pendente de destinatario', d.id, e.message);
    agendarReconciliacaoCampanha();
    return false;
  }
}
async function salvarCampanhaSeguro(c) {
  try {
    await salvarCampanha(c);
    c.registroPendente = false;
    return true;
  } catch (e) {
    c.registroPendente = true;
    console.log('campanhas: registro pendente de campanha', c.id, e.message);
    agendarReconciliacaoCampanha();
    return false;
  }
}
async function reconciliarRegistrosCampanha() {
  if (reconciliandoRegistrosCampanha || restaurandoBackup) return;
  reconciliandoRegistrosCampanha = true;
  try {
    for (const c of campanhasMem.values()) {
      if (c.registroPendente) await salvarCampanhaSeguro(c);
      for (const d of c.destinatarios)
        if (d.registroPendente) await salvarDestinatarioSeguro(d);
    }
  } finally { reconciliandoRegistrosCampanha = false; }
}
async function pausarCampanhaInfra(c, d, motivo) {
  // Falha de banco/lista negra PAUSA a campanha (destinatario volta pra
  // fila), em vez de marcar falha em todo mundo.
  if (d && d.status === 'enviando') {
    d.status = c.status === 'cancelada' ? 'cancelado' : 'pendente';
    d.statusTs = Date.now();
  }
  if (c.status === 'enviando') { c.status = 'pausada'; c.motivoPausa = motivo; }
  if (d) await salvarDestinatarioSeguro(d);
  await salvarCampanhaSeguro(c);
  console.log('campanha pausada por falha de banco/lista:', c.id, motivo);
}
async function mapaEtiquetasCampanha() {
  const mapa = {}, nomes = [];
  if (banco) {
    try {
      await garantirEtiquetasBanco();
      const r = await banco.query('SELECT telefone, etiqueta FROM etiquetas_conversas');
      for (const l of r.rows) if (l.etiqueta !== null && l.etiqueta !== undefined) mapa[l.telefone] = Number(l.etiqueta);
      const c = await banco.query("SELECT valor FROM config WHERE chave = 'nomesEtiquetas'");
      if (c.rows.length) { try { nomes.push(...JSON.parse(c.rows[0].valor)); } catch (e) {} }
    } catch (e) { console.log('campanhas: erro lendo etiquetas', e.message); }
  }
  return { mapa: mapa, nomes: nomes };
}
// Resolve o publico AGORA: contatos do painel (conversas + importados),
// filtrados, sem duplicado, sem descadastrado, sem lista negra, so com
// telefone brasileiro valido. Usado na contagem ao vivo e na criacao.
async function resolverPublicoCampanha(tipo, valor) {
  await garantirFichas();
  await garantirCampanhas();
  const contatos = listaContatosMesclada();
  let filtrados = contatos, descricao = 'Todos os contatos do painel';
  if (tipo === 'etiqueta') {
    const idx = Number(valor);
    const { mapa, nomes } = await mapaEtiquetasCampanha();
    descricao = 'Etiqueta "' + (nomes[idx] || ('Etiqueta ' + (idx + 1))) + '"';
    filtrados = contatos.filter(c => mapa[c.telefone] === idx);
  } else if (tipo === 'interesse') {
    const busca = semAcentoMinusculo(valor);
    descricao = 'Interesse contendo "' + String(valor || '').trim() + '"';
    filtrados = contatos.filter(c => busca && semAcentoMinusculo(c.interesse).includes(busca));
  }
  const listaNegra = await conjuntoListaNegra();
  const destinatarios = [], vistos = new Set();
  const excluidos = { optout: 0, listaNegra: 0, invalidos: 0 };
  for (const contato of filtrados) {
    const norm = normalizarTelefoneBR(contato.telefone);
    if (norm.erro) { excluidos.invalidos++; continue; }
    const tel = norm.telefone;
    if (vistos.has(tel)) continue;
    vistos.add(tel);
    if (optoutMem.has(tel)) { excluidos.optout++; continue; }
    if (listaNegra.has(tel)) { excluidos.listaNegra++; continue; }
    destinatarios.push({ telefone: tel, nome: nomeUtilContato(contato.nome, tel) });
  }
  return { destinatarios: destinatarios, excluidos: excluidos,
    totalBase: filtrados.length, descricao: descricao };
}
function resumoCampanha(c) {
  const r = { total: c.destinatarios.length, pendentes: 0, enviados: 0, entregues: 0,
    lidos: 0, respondidos: 0, falhas: 0, incertos: 0, excluidos: 0, cancelados: 0, processados: 0, registrosPendentes: 0 };
  for (const d of c.destinatarios) {
    if (d.status === 'pendente' || d.status === 'enviando') r.pendentes++;
    else if (d.status === 'enviado') r.enviados++;
    else if (d.status === 'entregue') { r.enviados++; r.entregues++; }
    else if (d.status === 'lido') { r.enviados++; r.entregues++; r.lidos++; }
    else if (d.status === 'falha') r.falhas++;
    else if (d.status === 'incerto') r.incertos++;
    else if (d.status === 'excluido') r.excluidos++;
    else if (d.status === 'cancelado') r.cancelados++;
    if (d.respondidoEm) r.respondidos++;
    if (d.registroPendente) r.registrosPendentes++;
  }
  r.processados = r.total - r.pendentes;
  const vencida = c.status === 'agendada' && c.agendadaPara && c.agendadaPara <= Date.now();
  return {
    id: c.id, nome: c.nome, modelo: c.modelo, idioma: c.idioma,
    publicoTipo: c.publicoTipo, publicoValor: c.publicoValor,
    publicoDescricao: c.publicoDescricao, status: c.status,
    statusExibicao: vencida ? 'atrasada' : c.status,
    agendadaPara: c.agendadaPara, iniciadaEm: c.iniciadaEm,
    concluidaEm: c.concluidaEm, criadaEm: c.criadaEm, criadaPor: c.criadaPor,
    atrasada: !!c.atrasada || !!vencida,
    atrasoMs: c.atrasoMs || (vencida ? Date.now() - c.agendadaPara : null),
    motivoPausa: c.motivoPausa || '', relatorio: r,
    falhasAmostra: c.destinatarios.filter(d => d.status === 'falha').slice(0, 20)
      .map(d => ({ telefone: d.telefone, nome: d.nome, erro: d.erro })),
    incertosAmostra: c.destinatarios.filter(d => d.status === 'incerto').slice(0, 20)
      .map(d => ({ telefone: d.telefone, nome: d.nome, erro: d.erro }))
  };
}
function esperarCampanha(ms, campanha) {
  // Pausa fatiada: pausar/cancelar na tela responde rapido mesmo no
  // meio da pausa maior entre lotes.
  return new Promise(resolve => {
    const fim = Date.now() + ms;
    const passo = () => {
      if (Date.now() >= fim || restaurandoBackup || (campanha && campanha.status !== 'enviando')) return resolve();
      setTimeout(passo, Math.min(250, Math.max(1, fim - Date.now())));
    };
    passo();
  });
}
// Lote A: erro SISTEMICO da Meta pausa a campanha (destinatario volta
// pra fila), em vez de queimar a lista inteira como falha: cobranca/
// conta, limite de velocidade/consultas (130429, 80007, 80008),
// manutencao (131057), indisponivel/fora do ar (131016, 133004,
// 131000), modelo pausado/desativado/inexistente (132015, 132016,
// 132001). Erro do destinatario (sem WhatsApp, janela, limite de
// marketing naquele numero) continua sendo falha so dele.
const ERROS_CONTA_CAMPANHA = [131042, 131031, 190, 368,
  80007, 80008, 130429, 131057, 131016, 133004, 131000,
  132015, 132016, 132001];
async function enviarCampanha(c) {
  campanhasEmEnvioAtivo.add(c.id);
  try { return await enviarCampanhaInterno(c); }
  finally { campanhasEmEnvioAtivo.delete(c.id); }
}
async function enviarCampanhaInterno(c) {
  // Lote A: restauracao pausa o loop sem queimar ninguem: destinatario
  // fica pendente e a campanha (status enviando) retoma depois, so nos
  // pendentes. Quem ja recebeu nunca recebe de novo.
  if (restaurandoBackup) return;
  let info;
  try {
    info = acharModelo(await buscarModelosMeta(false), c.modelo, c.idioma);
  } catch (e) {
    if (restaurandoBackup) return;
    c.status = 'pausada';
    c.motivoPausa = 'Não consegui conferir o modelo na Meta: ' + erroEnvioModelo(e);
    await salvarCampanhaSeguro(c);
    return;
  }
  if (!info || (info.status && info.status !== 'APPROVED') ||
      (c.idioma && info.idioma && info.idioma !== c.idioma)) {
    c.status = 'pausada';
    c.motivoPausa = !info
      ? 'O modelo "' + c.modelo + '" não foi achado na conta da Meta. Confere o modelo e toca em Retomar.'
      : (c.idioma && info.idioma && info.idioma !== c.idioma)
        ? 'O modelo "' + c.modelo + '" não existe no idioma ' + c.idioma +
          ' (achei em ' + info.idioma + '). Não enviei em outro idioma sem avisar: confere o modelo e toca em Retomar.'
        : 'O modelo "' + c.modelo + '" não está aprovado na Meta (status: ' + info.status + ').';
    await salvarCampanhaSeguro(c);
    return;
  }
  if (!c.iniciadaEm) {
    c.iniciadaEm = Date.now();
    if (c.agendadaPara && c.iniciadaEm - c.agendadaPara > Math.max(1000, CAMPANHA_VERIFICACAO_MS * 2)) {
      c.atrasada = true;
      c.atrasoMs = c.iniciadaEm - c.agendadaPara;
    }
    if (!(await salvarCampanhaSeguro(c))) {
      await pausarCampanhaInfra(c, null,
        'Banco de dados falhou ao registrar o início da campanha, então pausei sem enviar pra ninguém. Toca em Retomar quando o banco voltar.');
      return;
    }
  }
  console.log('campanha enviando:', c.id, c.nome, '(' + c.destinatarios.length + ' destinatarios)');
  let enviadosNestaRodada = 0;
  while (c.status === 'enviando' && !restaurandoBackup) {
    const d = c.destinatarios.find(x => x.status === 'pendente');
    if (!d) break;
    // Opt-out e lista negra conferidos de novo, um a um, na hora do envio.
    // Falha ao conferir (banco) PAUSA a campanha: nao marca falha em todos.
    let listaNegra;
    try {
      if (optoutMem.has(d.telefone)) {
        d.status = 'excluido'; d.erro = 'Descadastrado (pediu para sair)'; d.statusTs = Date.now();
        await salvarDestinatarioSeguro(d);
        continue;
      }
      listaNegra = await conjuntoListaNegra();
    } catch (e) {
      await pausarCampanhaInfra(c, null,
        'Não consegui conferir descadastrados/lista negra (banco), então pausei a campanha pra não mandar pra quem pediu pra sair. Toca em Retomar quando o banco voltar.');
      return;
    }
    if (listaNegra.has(d.telefone) || cacheListaNegra.conjunto.has(d.telefone) ||
        listaNegraSomenteMemoria.has(d.telefone)) {
      d.status = 'excluido'; d.erro = 'Está na lista negra'; d.statusTs = Date.now();
      await salvarDestinatarioSeguro(d);
      continue;
    }
    const nome = arrumarPrimeiroNome(d.nome);
    const valores = normalizarValoresModelo({ variaveis: c.variaveis }, info, nome, PRODUTO_PADRAO_MODELO);
    let montado;
    try { montado = montarComponentesModelo(info, valores); }
    catch (e) {
      c.status = 'pausada'; c.motivoPausa = erroEnvioModelo(e);
      await salvarCampanhaSeguro(c);
      return;
    }
    if (montado.faltando.length) {
      c.status = 'pausada';
      c.motivoPausa = 'Falta preencher no modelo: ' + montado.faltando.map(v => v.rotulo).join(', ') + '.';
      await salvarCampanhaSeguro(c);
      return;
    }
    d.status = 'enviando'; d.tentativas = (d.tentativas || 0) + 1; d.statusTs = Date.now();
    if (!(await salvarDestinatarioSeguro(d))) {
      // Sem registrar "enviando" no banco nao envia (duplicaria num
      // restart): pausa a campanha com o destinatario de volta na fila.
      await pausarCampanhaInfra(c, d,
        'Banco de dados falhou ao registrar o envio, então pausei a campanha sem mandar esta mensagem. Toca em Retomar quando o banco voltar.');
      return;
    }
    if (restaurandoBackup) {
      d.status = 'pendente'; d.statusTs = Date.now();
      await salvarDestinatarioSeguro(d);
      return;
    }
    if (optoutMem.has(d.telefone)) {
      d.status = 'excluido'; d.erro = 'Descadastrado (pediu para sair)'; d.statusTs = Date.now();
      await salvarDestinatarioSeguro(d);
      continue;
    }
    const template = { name: c.modelo, language: { code: info.idioma || c.idioma } };
    if (montado.components && montado.components.length) template.components = montado.components;
    const textoHistorico = '[campanha: ' + c.nome + '] [modelo: ' + c.modelo + ']' +
      (montado.textoFinal ? ' ' + montado.textoFinal : '');
    const registroCampanha = registroModeloEnviado(info, valores, montado, c.modelo, c.nome);
    let resultado = null;
    try {
      resultado = await enviarWhats({ messaging_product: 'whatsapp', to: d.telefone, type: 'template', template: template });
    } catch (e) {
      const codigo = Number(e && e.codigoMeta) || 0;
      const msg = String((e && e.message) || e || '');
      if ((e && e.codigoMeta === 'restaurando') || restaurandoBackup) {
        // Restauracao comecou: nao queimou o destinatario.
        d.status = 'pendente'; d.statusTs = Date.now();
        await salvarDestinatarioSeguro(d);
        return;
      }
      if (msg.includes('🚫 Lista negra')) {
        d.status = 'excluido'; d.erro = 'Está na lista negra'; d.statusTs = Date.now();
        await salvarDestinatarioSeguro(d);
        continue;
      }
      if (msg.includes('conferir a lista negra') || msg.includes('Sem banco de dados') ||
          msg.includes('Falta configuração da Meta')) {
        await pausarCampanhaInfra(c, d,
          msg + ' A campanha foi pausada sozinha pra não falhar pra todo mundo: toca em Retomar quando voltar.');
        return;
      }
      if (e && (e.incerto || e.codigoMeta === 'timeout' || e.codigoMeta === 'rede-incerto')) {
        // Lote A: timeout/erro de rede ambiguo = INCERTO. Quem pode ter
        // recebido NAO volta pra fila (retomar nao duplica) e a
        // campanha pausa pra nao seguir no escuro.
        d.status = 'incerto';
        d.erro = 'Envio incerto: a Meta não confirmou e a mensagem pode ter chegado. Não será reenviado para não duplicar.';
        d.statusTs = Date.now();
        await salvarDestinatarioSeguro(d);
        pegarConversa(d.telefone, d.nome || undefined).mensagens.push({
          de: 'eu', texto: textoHistorico, tipo: 'template', modeloInfo: registroCampanha,
          ts: Date.now(), operador: 'Campanha',
          status: 'sent', erroStatus: d.erro, statusTs: Date.now()
        });
        if (c.status === 'enviando') {
          c.status = 'pausada';
          c.motivoPausa = 'Um envio ficou incerto (a Meta não confirmou). Pausei a campanha: confere a conversa desse cliente e toca em Retomar — quem ficou incerto não recebe de novo.';
          await salvarCampanhaSeguro(c);
        }
        console.log('campanha pausada por envio incerto:', c.id, d.telefone);
        return;
      }
      if (ERROS_CONTA_CAMPANHA.includes(codigo)) {
        // Erro sistemico/conta: pausa a campanha e devolve o
        // destinatario pra fila, sem marcar falha pra todos. Se o
        // operador CANCELOU no meio, nao ressuscita: vira cancelado.
        d.status = c.status === 'cancelada' ? 'cancelado' : 'pendente';
        d.statusTs = Date.now();
        await salvarDestinatarioSeguro(d);
        if (c.status === 'enviando') {
          c.status = 'pausada';
          c.motivoPausa = erroEnvioModelo(e) + ' A campanha foi pausada sozinha para não falhar para todo mundo: regulariza/espera e toca em Retomar.';
          await salvarCampanhaSeguro(c);
        }
        console.log('campanha pausada por erro sistemico:', c.id, codigo);
        return;
      }
      d.status = 'falha'; d.erro = erroEnvioModelo(e); d.statusTs = Date.now();
      await salvarDestinatarioSeguro(d);
      pegarConversa(d.telefone, d.nome || undefined).mensagens.push({
        de: 'eu', texto: textoHistorico, tipo: 'template', modeloInfo: registroCampanha,
        ts: Date.now(), operador: 'Campanha',
        status: 'failed', erroStatus: d.erro, statusTs: Date.now()
      });
    }
    if (resultado) {
      // Meta ACEITOU: erro de banco daqui pra frente NUNCA vira falha.
      // Fica "enviado" com registro pendente e reconcilia depois.
      d.wamid = (resultado.messages && resultado.messages[0] && resultado.messages[0].id) || null;
      d.status = 'enviado'; d.erro = null; d.enviadoEm = Date.now(); d.statusTs = Date.now();
      if (d.wamid) campanhaPorWamid.set(d.wamid, d);
      await salvarDestinatarioSeguro(d);
      pegarConversa(d.telefone, d.nome || undefined).mensagens.push({
        de: 'eu', texto: textoHistorico, tipo: 'template', modeloInfo: registroCampanha,
        ts: Date.now(), operador: 'Campanha',
        wamid: d.wamid, status: 'sent', statusTs: Date.now()
      });
    }
    try { cacheConversas.ts = 0; } catch (e) {}
    enviadosNestaRodada++;
    if (c.status !== 'enviando' || restaurandoBackup) break;
    if (!c.destinatarios.some(x => x.status === 'pendente')) break;
    await esperarCampanha(
      enviadosNestaRodada % CAMPANHA_LOTE === 0 ? CAMPANHA_PAUSA_LOTE_MS : CAMPANHA_PAUSA_MS, c);
  }
  if (c.status === 'enviando' && !restaurandoBackup &&
      !c.destinatarios.some(x => x.status === 'pendente' || x.status === 'enviando')) {
    c.status = 'concluida'; c.concluidaEm = Date.now(); c.motivoPausa = '';
    await salvarCampanhaSeguro(c);
    console.log('campanha concluida:', c.id, c.nome);
  }
}
async function processarFilaCampanhas() {
  if (filaCampanhasRodando || restaurandoBackup) return;
  filaCampanhasRodando = true;
  try {
    await garantirCampanhas();
    await reconciliarRegistrosCampanha();
    const tentadasNestaFila = new Set();
    while (!restaurandoBackup) {
      const c = [...campanhasMem.values()]
        .filter(x => x.status === 'enviando' && !tentadasNestaFila.has(x.id))
        .sort((a, b) => (a.criadaEm || 0) - (b.criadaEm || 0))[0];
      if (!c) break;
      tentadasNestaFila.add(c.id);
      await enviarCampanha(c);
    }
  } catch (e) { console.log('campanhas: erro na fila de envio', e.message); }
  finally { filaCampanhasRodando = false; }
}
function dispararFilaCampanhas() {
  processarFilaCampanhas().catch(e => console.log('campanhas: erro disparando fila', e.message));
}
let verificandoAgendamentosCampanha = false;
async function verificarAgendamentosCampanha() {
  if (restaurandoBackup || verificandoAgendamentosCampanha) return;
  verificandoAgendamentosCampanha = true;
  try {
    await garantirCampanhas();
    await reconciliarRegistrosCampanha();
    const agora = Date.now();
    let mudou = false;
    for (const c of campanhasMem.values()) {
      if (restaurandoBackup) return;
      if (c.registroPendente && c.status !== 'agendada' && c.status !== 'enviando')
        continue; // cancelada/pausada aguardando gravar: nunca retoma
      if (c.status === 'agendada' && c.agendadaPara && c.agendadaPara <= agora) {
        // Servidor dormiu e acordou depois da hora: dispara atrasada,
        // com o atraso marcado no relatorio (enviarCampanha calcula).
        c.status = 'enviando';
        await salvarCampanhaSeguro(c);
        mudou = true;
        console.log('campanha agendada vencida, disparando:', c.id, c.nome);
      }
    }
    // Tambem retoma campanha que estava enviando antes de um restart.
    if (mudou || [...campanhasMem.values()].some(c => c.status === 'enviando'))
      dispararFilaCampanhas();
  } catch (e) { console.log('campanhas: erro verificando agendamentos', e.message); }
  finally { verificandoAgendamentosCampanha = false; }
}
const FRASES_OPTOUT_CAMPANHA = [
  'sair', 'parar', 'pare', 'descadastrar', 'descadastra', 'cancelar',
  'remover', 'me remover', 'me remove', 'stop', 'unsubscribe',
  'sair da lista', 'me tira da lista', 'tirar da lista', 'tira da lista',
  'nao quero', 'nao quero receber', 'nao quero mais receber',
  'nao quero mais receber mensagens', 'nao quero receber mensagens',
  'nao quero receber mensagem', 'para de mandar mensagem',
  'nao me manda mais', 'nao me mande mais', 'para de me mandar',
  'bloquear', 'bloquear e denunciar', 'nao tenho interesse'
];
function ehOptoutCampanha(texto) {
  const t = semAcentoMinusculo(texto).replace(/[!?.…,]+$/g, '').trim()
    .replace(/\s+(por favor|obrigado|obrigada|pfv)$/g, '').trim();
  return FRASES_OPTOUT_CAMPANHA.includes(t) || fraseOptoutClara(t);
}
async function registrarOptoutCampanha(telefone, motivo, origem) {
  const tel = String(telefone || '').replace(/\D/g, '');
  if (!tel) return null;
  const registro = { telefone: tel, motivo: String(motivo || '').slice(0, 200),
    origem: origem || 'resposta do cliente', ts: Date.now() };
  optoutMem.set(tel, registro);
  if (banco) {
    try {
      await garantirCampanhas();
      await banco.query(
        'INSERT INTO campanhas_optout (telefone, motivo, origem, ts) VALUES ($1,$2,$3,$4) ON CONFLICT (telefone) DO UPDATE SET motivo=$2, origem=$3, ts=$4',
        [tel, registro.motivo, registro.origem, registro.ts]);
    } catch (e) {
      console.log('campanhas: erro salvando descadastro', e.message);
      throw e; // memoria ja bloqueia; quem chamou sabe que nao gravou
    }
  }
  // Quem pediu pra sair nao recebe nem o resto de um disparo em andamento.
  for (const c of campanhasMem.values()) {
    if (!['agendada', 'enviando', 'pausada'].includes(c.status)) continue;
    for (const d of c.destinatarios) {
      if (d.telefone === tel && d.status === 'pendente') {
        d.status = 'excluido'; d.erro = 'Descadastrado (pediu para sair)'; d.statusTs = Date.now();
        await salvarDestinatarioSeguro(d);
      }
    }
  }
  console.log('campanhas: descadastrado', tel, registro.motivo);
  return registro;
}
async function atualizarStatusDestinatarioCampanha(s) {
  const wamid = s && s.id;
  const novoMeta = String((s && s.status) || '').toLowerCase();
  const mapa = { sent: 'enviado', delivered: 'entregue', read: 'lido', failed: 'falha' };
  if (!wamid || !mapa[novoMeta]) return;
  await garantirCampanhas();
  let d = campanhaPorWamid.get(wamid);
  if (!d && banco) {
    try {
      const r = await banco.query('SELECT * FROM campanha_destinatarios WHERE wamid=$1', [wamid]);
      if (r.rows.length) {
        const l = r.rows[0];
        const c = campanhasMem.get(l.campanha_id);
        d = c ? c.destinatarios.find(x => x.id === l.id) : null;
      }
    } catch (e) {}
  }
  if (!d) return;
  const destinatarioStatus = String((s && s.recipient_id) || '').replace(/\D/g, '');
  if (destinatarioStatus && destinatarioStatus !== String(d.telefone).replace(/\D/g, '')) return;
  const ordem = { enviado: 1, entregue: 2, lido: 3 };
  const novo = mapa[novoMeta];
  if (d.status === 'falha' && novo !== 'falha') return;
  if (novo === 'falha' && (d.status === 'entregue' || d.status === 'lido')) return;
  if (novo !== 'falha' && (ordem[novo] || 0) <= (ordem[d.status] || 0) && d.status !== 'enviando') return;
  const erroInfo = (s.errors || [])[0] || {};
  d.status = novo;
  d.statusTs = Number(s.timestamp) * 1000 || Date.now();
  if (novo === 'falha')
    d.erro = traduzirErroMeta(erroInfo.code,
      (erroInfo.error_data && erroInfo.error_data.details) || erroInfo.title || erroInfo.message);
  else d.erro = null;
  await salvarDestinatarioSeguro(d);
}
async function registrarRespostaCampanha(telefone, texto, tsMsg, idMsg) {
  const tel = String(telefone || '').replace(/\D/g, '');
  if (!tel) return;
  await garantirCampanhas();
  // Respondido = primeira resposta DEPOIS do envio, atribuida SO a
  // campanha mais recente daquele numero e dentro de 7 dias do envio.
  // Resposta meses depois (ou de outra conversa) nao marca campanha
  // antiga, e uma resposta nao marca varias campanhas de uma vez.
  const JANELA_RESPOSTA_CAMPANHA_MS = 7 * 24 * 60 * 60 * 1000;
  let melhor = null;
  for (const c of campanhasMem.values()) {
    for (const d of c.destinatarios) {
      if (d.telefone !== tel || !d.enviadoEm || d.respondidoEm) continue;
      if (!['enviado', 'entregue', 'lido'].includes(d.status)) continue;
      // Timestamp da Meta tem precisao de segundo: resposta no mesmo
      // segundo do envio conta (tsMsg pode ficar ate 999ms "antes").
      if (tsMsg + 1000 <= d.enviadoEm) continue;
      if (tsMsg - d.enviadoEm > JANELA_RESPOSTA_CAMPANHA_MS) continue;
      if (!melhor || d.enviadoEm > melhor.enviadoEm) melhor = d;
    }
  }
  if (melhor) {
    melhor.respondidoEm = Math.max(tsMsg, melhor.enviadoEm);
    await salvarDestinatarioSeguro(melhor);
  }
  if (ehOptoutCampanha(texto)) {
    // Lote A: opt-out duplicado/atrasado nao reaplica sobre decisao
    // mais nova (ex.: operador tirou do descadastro e o webhook velho
    // com SAIR chega depois).
    const chaveOptout = 'campanha:' + tel;
    if (decisaoWebhookAntiga(chaveOptout, tsMsg, idMsg)) return;
    registrarDecisaoWebhook(chaveOptout, tsMsg, idMsg);
    try { await registrarOptoutCampanha(tel, texto, 'resposta do cliente'); }
    catch (e) { console.log('campanhas: opt-out vale em memoria, banco falhou', e.message); }
    // Como ja acontecia, tambem entra na lista negra (bloqueia tudo),
    // respeitando decisao mais nova da lista negra.
    if (!decisaoWebhookAntiga('lista:' + tel, tsMsg, idMsg)) {
      registrarDecisaoWebhook('lista:' + tel, tsMsg, idMsg);
      try { await porListaNegra(tel, 'opt-out: ' + texto); } catch (e) {}
    }
  }
}
// Webhook das campanhas: status (entregue/lido/falha) por wamid e
// respostas do cliente (respondidos + opt-out). SINCRONO de proposito:
// opt-out grava antes do robo responder e antes do push, na mesma
// entrega. Erro aqui nao derruba o webhook (log + segue).
app.post('/webhook', async (req, res, next) => {
  // Lote A: coleta item a item; malformado nao derruba o resto.
  const statuses = [], mensagens = [];
  for (const value of valoresWebhook(req)) {
    for (const st of listaWebhook(value.statuses)) statuses.push(st);
    for (const mg of listaWebhook(value.messages)) mensagens.push(mg);
  }
  for (const s of statuses) {
    try { await atualizarStatusDestinatarioCampanha(s); }
    catch (e) { console.log('campanhas: erro atualizando status', e.message); }
  }
  for (const msg of mensagens) {
    try {
      if (!msg || typeof msg !== 'object' || !msg.from) continue;
      if (msg.type === 'reaction' || msg.type === 'system' || msg.type === 'unsupported') continue;
      let texto = '';
      if (msg.type === 'text') texto = (msg.text && msg.text.body) || '';
      if (msg.type === 'button') texto = (msg.button && (msg.button.text || msg.button.payload)) || '';
      if (msg.type === 'interactive')
        texto = (msg.interactive && msg.interactive.button_reply && msg.interactive.button_reply.title) ||
          (msg.interactive && msg.interactive.list_reply && msg.interactive.list_reply.title) || '';
      await registrarRespostaCampanha(msg.from, texto, Number(msg.timestamp) * 1000 || Date.now(), msg.id || null);
    } catch (e) { console.log('campanhas: erro registrando resposta', e.message); }
  }
  next();
});
// "2026-12-31T10:00" (datetime-local) interpretado em America/Sao_Paulo,
// nao no fuso do servidor nem no do aparelho. ISO com Z/deslocamento
// tambem e aceito.
function dataHoraValida(ano, mes, dia, hora, minuto, segundo) {
  // Lote A: 31/02 nao vira 03/03 em silencio: data inexistente rejeita.
  if (mes < 1 || mes > 12 || hora > 23 || minuto > 59 || segundo > 59) return false;
  const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  return dia >= 1 && dia <= ultimoDia;
}
function instanteSaoPaulo(bruto) {
  const s = String(bruto || '').trim();
  if (!s) return null;
  const mIso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})$/i.exec(s);
  if (mIso) {
    if (!dataHoraValida(Number(mIso[1]), Number(mIso[2]), Number(mIso[3]),
        Number(mIso[4]), Number(mIso[5]), Number(mIso[6] || 0))) return null;
    const t = Date.parse(s);
    return isNaN(t) ? null : t;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return null;
  if (!dataHoraValida(Number(m[1]), Number(m[2]), Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6] || 0))) return null;
  const comoUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]), Number(m[5]), Number(m[6] || 0));
  const deslocamento = ts => {
    const partes = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(new Date(ts));
    const p = {};
    for (const parte of partes) p[parte.type] = Number(parte.value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) -
      Math.floor(ts / 1000) * 1000;
  };
  let ts = comoUtc - deslocamento(comoUtc);
  ts = comoUtc - deslocamento(ts);
  return ts;
}
app.get('/api/campanhas/opcoes', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirFichas();
    await garantirCampanhas();
    const contatos = listaContatosMesclada();
    const { mapa, nomes } = await mapaEtiquetasCampanha();
    const etiquetas = Array.from({ length: 10 }, (_, i) => ({
      indice: i, nome: nomes[i] || ('Etiqueta ' + (i + 1)),
      total: contatos.filter(c => mapa[c.telefone] === i).length
    }));
    const porInteresse = new Map();
    for (const c of contatos) {
      const interesse = String(c.interesse || '').trim();
      if (interesse) porInteresse.set(interesse, (porInteresse.get(interesse) || 0) + 1);
    }
    const interesses = [...porInteresse.entries()]
      .map(([interesse, total]) => ({ interesse: interesse, total: total }))
      .sort((a, b) => b.total - a.total || a.interesse.localeCompare(b.interesse, 'pt-BR'))
      .slice(0, 50);
    res.json({ totalContatos: contatos.length, etiquetas: etiquetas,
      interesses: interesses, descadastrados: optoutMem.size,
      listaNegra: (await conjuntoListaNegra()).size, semBanco: !banco || !campanhasBancoOk });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/api/campanhas/publico', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  const tipo = ['todos', 'etiqueta', 'interesse'].includes(req.query.tipo) ? req.query.tipo : 'todos';
  try {
    const publico = await resolverPublicoCampanha(tipo, req.query.valor);
    res.json({ tipo: tipo, descricao: publico.descricao, total: publico.destinatarios.length,
      totalBase: publico.totalBase, excluidos: publico.excluidos,
      amostra: publico.destinatarios.slice(0, 10),
      semBanco: !banco || !campanhasBancoOk });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/api/campanhas/optout', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirCampanhas();
    const lista = [...optoutMem.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0));
    res.json({ descadastrados: lista, total: lista.length, semBanco: !banco || !campanhasBancoOk });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/campanhas/optout', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  const norm = normalizarTelefoneBR(req.body && req.body.telefone);
  if (norm.erro) return res.status(400).json({ erro: 'Telefone inválido: ' + norm.erro });
  try {
    await garantirCampanhas();
    registrarDecisaoWebhook('campanha:' + norm.telefone, Date.now(), null);
    const registro = await registrarOptoutCampanha(norm.telefone,
      String((req.body && req.body.motivo) || 'descadastrado manualmente pelo operador'),
      'manual pelo operador');
    res.json({ ok: true, descadastrado: registro });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/campanhas/optout/remover', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  const tel = telefoneValidadoServidor(req.body && req.body.telefone);
  if (!tel) return res.status(400).json({ erro: 'Telefone inválido' });
  try {
    await garantirCampanhas();
    // Lote A: so sai da memoria DEPOIS do banco confirmar; se falhar,
    // continua descadastrado (bloqueado).
    if (banco) await banco.query('DELETE FROM campanhas_optout WHERE telefone=$1', [tel]);
    optoutMem.delete(tel);
    registrarDecisaoWebhook('campanha:' + tel, Date.now(), null);
    registrarDecisaoWebhook('lista:' + tel, Date.now(), null);
    // Tira so do descadastro de campanhas; a lista negra continua como
    // esta (se o numero estiver nela, tira na tela da lista negra).
    res.json({ ok: true, telefone: tel });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/api/campanhas', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirCampanhas();
    const lista = [...campanhasMem.values()]
      .sort((a, b) => (b.criadaEm || 0) - (a.criadaEm || 0)).map(resumoCampanha);
    res.json({ campanhas: lista, total: lista.length,
      semBanco: !banco || !campanhasBancoOk,
      ritmo: { pausaMs: CAMPANHA_PAUSA_MS, lote: CAMPANHA_LOTE, pausaLoteMs: CAMPANHA_PAUSA_LOTE_MS } });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/campanhas', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'nao autorizado' });
  const corpo = req.body || {};
  const modeloNome = String(corpo.modelo || '').trim();
  if (!modeloNome) return res.status(400).json({ erro: 'Escolhe o modelo aprovado primeiro.' });
  const tipo = ['todos', 'etiqueta', 'interesse'].includes(corpo.publicoTipo) ? corpo.publicoTipo : null;
  if (!tipo) return res.status(400).json({ erro: 'Escolhe o público da campanha (etiqueta, interesse ou todos).' });
  if (tipo === 'etiqueta' && indiceValido(corpo.publicoValor) === null)
    return res.status(400).json({ erro: 'Escolhe a etiqueta do público.' });
  if (tipo === 'interesse' && !String(corpo.publicoValor || '').trim())
    return res.status(400).json({ erro: 'Escreve o interesse do público (ex.: Mooca, 2 dorms).' });
  let agendadaPara = null;
  if (corpo.agendarPara) {
    agendadaPara = instanteSaoPaulo(corpo.agendarPara);
    if (!agendadaPara) return res.status(400).json({ erro: 'Data/hora do agendamento inválida. Confere o campo de agendar.' });
    if (agendadaPara < Date.now() - 60000)
      return res.status(400).json({ erro: 'Esse horário já passou. Escolhe um horário futuro ou manda enviar agora.' });
    if (agendadaPara <= Date.now()) agendadaPara = null;
  }
  // Lote A: idempotencia ATOMICA. A chave e reservada de forma SINCRONA,
  // antes de qualquer await: dois pedidos iguais simultaneos nao criam
  // duas campanhas. Sem chave, gera identidade estavel do conteudo e
  // segura por 30 min: retry identico devolve a mesma campanha.
  const chaveBruta = String(corpo.chaveIdempotencia || corpo.idLocal || '').trim();
  // Lote A: a chave fica AMARRADA ao conteudo (modelo/idioma/publico/
  // variaveis/agendamento). Reusar a mesma chave pra outro publico nao
  // devolve a campanha errada nem cria duplicada em silencio: 409.
  const variaveisOrdenadasChave = {};
  const variaveisBrutasChave = (corpo.variaveis && typeof corpo.variaveis === 'object' &&
    !Array.isArray(corpo.variaveis)) ? corpo.variaveis : {};
  for (const k of Object.keys(variaveisBrutasChave).sort())
    variaveisOrdenadasChave[k] = variaveisBrutasChave[k];
  const impressaoCampanha = crypto.createHash('sha256').update(JSON.stringify([
    modeloNome, corpo.idioma || '', tipo,
    String(corpo.publicoValor == null ? '' : corpo.publicoValor),
    variaveisOrdenadasChave, corpo.agendarPara || null])).digest('hex');
  let idIdempotente = null, chaveReserva, semChave = false;
  if (/^[A-Za-z0-9_-]{8,80}$/.test(chaveBruta)) {
    idIdempotente = 'camp_' + crypto.createHash('sha256')
      .update(operador + '|' + chaveBruta).digest('hex').slice(0, 24);
    chaveReserva = 'id:' + idIdempotente;
  } else {
    semChave = true;
    const variaveisOrdenadas = {};
    const variaveisBrutas = (corpo.variaveis && typeof corpo.variaveis === 'object' &&
      !Array.isArray(corpo.variaveis)) ? corpo.variaveis : {};
    for (const k of Object.keys(variaveisBrutas).sort())
      variaveisOrdenadas[k] = variaveisBrutas[k];
    const identidade = JSON.stringify([operador, modeloNome, corpo.idioma || '',
      tipo, String(corpo.publicoValor == null ? '' : corpo.publicoValor),
      variaveisOrdenadas, String(corpo.nome || '').trim(),
      corpo.agendarPara || null, Number(corpo.confirmadoTotal) || 0]);
    chaveReserva = 'conteudo:' + crypto.createHash('sha256').update(identidade).digest('hex');
  }
  while (true) {
    const reservaExistente = reservasCampanha.get(chaveReserva);
    if (!reservaExistente) break;
    if (semChave && reservaExistente.concluida &&
        Date.now() - reservaExistente.ts > 30 * 60 * 1000) {
      reservasCampanha.delete(chaveReserva);
      continue;
    }
    if (reservaExistente.impressao && reservaExistente.impressao !== impressaoCampanha)
      return res.status(409).json({ erro: 'Essa chave de envio já foi usada para outra campanha (modelo/público diferente). Não criei nada: gera uma chave nova pra essa campanha.' });
    const resultadoReserva = await reservaExistente.promessa;
    if (resultadoReserva && resultadoReserva.campanhaId &&
        campanhasMem.has(resultadoReserva.campanhaId)) {
      return res.json({ ok: true, duplicada: true,
        campanha: resumoCampanha(campanhasMem.get(resultadoReserva.campanhaId)),
        semBanco: !banco || !campanhasBancoOk });
    }
    if (resultadoReserva && resultadoReserva.erroHttp)
      return res.status(resultadoReserva.erroHttp).json(resultadoReserva.corpoErro);
    if (resultadoReserva && resultadoReserva.campanhaId &&
        !campanhasMem.has(resultadoReserva.campanhaId))
      reservasCampanha.delete(chaveReserva); // campanha nao existe mais (restauracao)
    // Reserva liberada sem campanha (falha): tenta ser o criador.
  }
  let resolverReserva;
  const promessaReserva = new Promise(r => { resolverReserva = r; });
  const reserva = { promessa: promessaReserva, ts: Date.now(), concluida: false,
    impressao: impressaoCampanha };
  reservasCampanha.set(chaveReserva, reserva); // sincrono: sem await antes
  if (reservasCampanha.size > 1000) {
    for (const [k, v] of reservasCampanha) {
      if (reservasCampanha.size <= 900) break;
      if (v.concluida && k !== chaveReserva) reservasCampanha.delete(k);
    }
  }
  const falhar = (statusHttp, corpoErro) => {
    const e = new Error(corpoErro.erro || 'erro');
    e.status = statusHttp; e.corpoErro = corpoErro;
    throw e;
  };
  try {
    await garantirCampanhas();
    if (banco && !campanhasBancoOk)
      falhar(503, { erro: 'Banco de dados indisponível agora: não criei a campanha pra não duplicar envio. Espera um pouco e tenta de novo.' });
    if (idIdempotente && campanhasMem.has(idIdempotente)) {
      const existente = campanhasMem.get(idIdempotente);
      // Mesma chave, outro modelo/publico (ex.: depois de restart, sem
      // a reserva em memoria): nao devolve a campanha errada.
      const mesmoConteudo = existente.modelo === modeloNome &&
        existente.publicoTipo === tipo &&
        String(existente.publicoValor == null ? '' : existente.publicoValor) ===
          (tipo === 'etiqueta' ? String(Number(corpo.publicoValor))
            : String(corpo.publicoValor || '').trim()) &&
        (!corpo.idioma || !existente.idioma || existente.idioma === corpo.idioma);
      if (!mesmoConteudo)
        falhar(409, { erro: 'Essa chave de envio já foi usada para outra campanha (modelo/público diferente). Não criei nada: gera uma chave nova pra essa campanha.' });
      reserva.concluida = true;
      resolverReserva({ campanhaId: existente.id });
      return res.json({ ok: true, duplicada: true, campanha: resumoCampanha(existente),
        semBanco: !banco || !campanhasBancoOk });
    }
    const listaModelosCampanha = await buscarModelosMeta(false);
    const info = acharModelo(listaModelosCampanha, modeloNome, corpo.idioma);
    if (!info) falhar(400, {
      erro: 'Não achei o modelo "' + modeloNome + '" na conta da Meta. Atualiza a lista de modelos e escolhe de novo. (código 132001 da Meta)' });
    if (corpo.idioma && info.idioma && info.idioma !== corpo.idioma)
      falhar(400, { erro: 'O modelo "' + modeloNome + '" não existe no idioma ' + corpo.idioma +
        ' (existe em: ' + [...new Set(listaModelosCampanha.filter(m => m.nome === modeloNome).map(m => m.idioma))].join(', ') +
        '). Não criei a campanha em outro idioma sem avisar.' });
    if (info.status && info.status !== 'APPROVED') falhar(400, {
      erro: 'O modelo "' + modeloNome + '" não está aprovado na Meta (status: ' + info.status + '). Escolhe outro modelo.' });
    const variaveis = (corpo.variaveis && typeof corpo.variaveis === 'object' && !Array.isArray(corpo.variaveis))
      ? corpo.variaveis : {};
    const valoresTeste = normalizarValoresModelo({ variaveis: variaveis }, info, 'Cliente', PRODUTO_PADRAO_MODELO);
    const montadoTeste = montarComponentesModelo(info, valoresTeste);
    if (montadoTeste.faltando.length) falhar(400, {
      erro: 'Falta preencher: ' + montadoTeste.faltando.map(v => v.rotulo).join(', ') + '. Preenche os campos do modelo e tenta de novo.',
      faltando: montadoTeste.faltando.map(v => v.chave) });
    const publico = await resolverPublicoCampanha(tipo, corpo.publicoValor);
    if (!publico.destinatarios.length) falhar(400, {
      erro: 'Ninguém vai receber: o público "' + publico.descricao + '" está vazio depois de tirar descadastrados, lista negra e números inválidos.',
      excluidos: publico.excluidos });
    if (Number(corpo.confirmadoTotal) !== publico.destinatarios.length)
      falhar(409, {
        erro: 'O público mudou desde a contagem: agora são ' + publico.destinatarios.length +
          ' destinatários. Confere e confirma de novo.',
        totalAtual: publico.destinatarios.length, excluidos: publico.excluidos });
    const agora = Date.now();
    const campanha = {
      id: idIdempotente || ('camp_' + agora.toString(36) + crypto.randomBytes(4).toString('hex')),
      nome: String(corpo.nome || '').trim().slice(0, 120) ||
        ('Campanha ' + modeloNome + ' — ' + new Date(agora).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })),
      modelo: modeloNome, idioma: info.idioma || String(corpo.idioma || 'pt_BR'),
      variaveis: variaveis, publicoTipo: tipo,
      publicoValor: tipo === 'etiqueta' ? String(Number(corpo.publicoValor)) : String(corpo.publicoValor || '').trim(),
      publicoDescricao: publico.descricao,
      status: agendadaPara ? 'agendada' : 'enviando',
      agendadaPara: agendadaPara, iniciadaEm: null, concluidaEm: null,
      criadaEm: agora, criadaPor: operador, atrasada: false, atrasoMs: null,
      motivoPausa: '',
      destinatarios: []
    };
    campanha.destinatarios = publico.destinatarios.map((p, i) => ({
      id: campanha.id + ':' + String(i).padStart(6, '0') + ':' + p.telefone,
      campanhaId: campanha.id, telefone: p.telefone, nome: p.nome,
      status: 'pendente', wamid: null, erro: null, enviadoEm: null,
      statusTs: null, respondidoEm: null, tentativas: 0
    }));
    campanhasMem.set(campanha.id, campanha);
    try {
      if (banco) {
        const clienteTx = await banco.connect();
        try {
          await clienteTx.query('BEGIN');
          await clienteTx.query(
            'INSERT INTO campanhas (id, nome, modelo, idioma, variaveis, publico_tipo, publico_valor, publico_descricao, status, agendada_para, iniciada_em, concluida_em, criada_em, criada_por, atrasada, atraso_ms, motivo_pausa) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',
            [campanha.id, campanha.nome, campanha.modelo, campanha.idioma,
             JSON.stringify(campanha.variaveis || {}), campanha.publicoTipo,
             String(campanha.publicoValor == null ? '' : campanha.publicoValor),
             campanha.publicoDescricao, campanha.status, campanha.agendadaPara,
             campanha.iniciadaEm, campanha.concluidaEm, campanha.criadaEm,
             campanha.criadaPor, !!campanha.atrasada, campanha.atrasoMs,
             campanha.motivoPausa || null]);
          for (const d of campanha.destinatarios)
            await clienteTx.query(
              'INSERT INTO campanha_destinatarios (id, campanha_id, telefone, nome, status, wamid, erro, enviado_em, status_ts, respondido_em, tentativas) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
              [d.id, d.campanhaId, d.telefone, d.nome || null, d.status, d.wamid,
               d.erro, d.enviadoEm, d.statusTs, d.respondidoEm, d.tentativas || 0]);
          await clienteTx.query('COMMIT');
        } catch (eTx) {
          try { await clienteTx.query('ROLLBACK'); } catch (e2) {}
          throw eTx;
        } finally { clienteTx.release(); }
      }
    } catch (eSalvar) {
      campanhasMem.delete(campanha.id);
      if (idIdempotente && String(eSalvar.code || '') === '23505') {
        promessaCampanhas = null;
        await garantirCampanhas();
        const existente = campanhasMem.get(campanha.id);
        if (existente) {
          reserva.concluida = true;
          resolverReserva({ campanhaId: existente.id });
          return res.json({ ok: true, duplicada: true,
            campanha: resumoCampanha(existente), semBanco: !banco || !campanhasBancoOk });
        }
      }
      falhar(400, { erro: 'Não consegui gravar a campanha no banco, então ela NÃO foi criada e nada foi enviado. Tenta de novo. (' + eSalvar.message + ')' });
    }
    console.log('campanha criada por', operador + ':', campanha.id, campanha.nome,
      campanha.status, campanha.destinatarios.length, 'destinatarios');
    reserva.concluida = true;
    resolverReserva({ campanhaId: campanha.id });
    if (semChave) setTimeout(() => {
      if (reservasCampanha.get(chaveReserva) === reserva)
        reservasCampanha.delete(chaveReserva);
    }, 30 * 60 * 1000).unref?.();
    if (campanha.status === 'enviando') dispararFilaCampanhas();
    res.json({ ok: true, campanha: resumoCampanha(campanha), excluidos: publico.excluidos,
      semBanco: !banco || !campanhasBancoOk });
  } catch (e) {
    // Falha libera a reserva: retry posterior pode criar de verdade.
    // Pedido igual SIMULTANEO recebe o mesmo erro, sem duplicar.
    if (reservasCampanha.get(chaveReserva) === reserva)
      reservasCampanha.delete(chaveReserva);
    const corpoErro = e.corpoErro || { erro: erroEnvioModelo(e) };
    resolverReserva({ erroHttp: e.status || 400, corpoErro: corpoErro });
    res.status(e.status || 400).json(corpoErro);
  }
});
app.get('/api/campanhas/:id', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirCampanhas();
    const c = campanhasMem.get(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Campanha não encontrada' });
    res.json({ campanha: resumoCampanha(c),
      destinatarios: c.destinatarios.slice(0, 1000).map(d => ({
        telefone: d.telefone, nome: d.nome, status: d.status, erro: d.erro,
        enviadoEm: d.enviadoEm, respondidoEm: d.respondidoEm })),
      destinatariosTotal: c.destinatarios.length,
      semBanco: !banco || !campanhasBancoOk });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/campanhas/:id/pausar', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirCampanhas();
    const c = campanhasMem.get(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Campanha não encontrada' });
    if (!['enviando', 'agendada'].includes(c.status))
      return res.status(400).json({ erro: 'Essa campanha não está enviando nem agendada (está ' + c.status + ').' });
    const statusAntesPausa = c.status, motivoAntesPausa = c.motivoPausa;
    c.status = 'pausada'; c.motivoPausa = 'Pausada pelo operador.';
    try { await salvarCampanha(c); }
    catch (e) { c.status = statusAntesPausa; c.motivoPausa = motivoAntesPausa; throw e; }
    res.json({ ok: true, campanha: resumoCampanha(c) });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/campanhas/:id/retomar', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirCampanhas();
    const c = campanhasMem.get(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Campanha não encontrada' });
    if (c.status !== 'pausada')
      return res.status(400).json({ erro: 'Essa campanha não está pausada (está ' + c.status + ').' });
    const motivoAntesRetomar = c.motivoPausa;
    c.motivoPausa = '';
    // Pausada antes da hora agendada volta pra agendada; senao envia ja
    // (so os pendentes: quem ja recebeu nao recebe de novo).
    c.status = (!c.iniciadaEm && c.agendadaPara && c.agendadaPara > Date.now()) ? 'agendada' : 'enviando';
    try { await salvarCampanha(c); }
    catch (e) { c.status = 'pausada'; c.motivoPausa = motivoAntesRetomar; throw e; }
    await reconciliarRegistrosCampanha();
    if (c.status === 'enviando') dispararFilaCampanhas();
    res.json({ ok: true, campanha: resumoCampanha(c) });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/campanhas/:id/cancelar', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirCampanhas();
    const c = campanhasMem.get(req.params.id);
    if (!c) return res.status(404).json({ erro: 'Campanha não encontrada' });
    if (!['agendada', 'enviando', 'pausada'].includes(c.status))
      return res.status(400).json({ erro: 'Essa campanha já terminou (está ' + c.status + ').' });
    // Lote A: cancela TODOS os pendentes na memoria primeiro e persiste
    // um a um sem parar no primeiro erro de banco (registro pendente
    // reconcilia depois): nenhum pendente fica preso numa campanha
    // cancelada. "Enviando" sem loop ativo tambem cancela; com loop
    // ativo, o loop resolve aquele destinatario (enviado/falha real).
    c.status = 'cancelada'; c.concluidaEm = Date.now(); c.motivoPausa = '';
    const loopAtivo = campanhasEmEnvioAtivo.has(c.id);
    const paraSalvar = [];
    for (const d of c.destinatarios) {
      if (d.status === 'pendente' || (d.status === 'enviando' && !loopAtivo)) {
        d.status = 'cancelado'; d.statusTs = Date.now();
        paraSalvar.push(d);
      }
    }
    // Lote A: cancelar com o banco falhando NAO pode retomar depois.
    // Tenta gravar de verdade (retry curto); se nao der, a campanha
    // fica cancelada em memoria com registro pendente e reconciliacao
    // repetida ate gravar — o agendador nunca retoma cancelada, e a
    // resposta avisa que o banco ainda nao confirmou.
    let gravouCancelamento = false;
    for (let tentativa = 0; tentativa < 3 && !gravouCancelamento; tentativa++) {
      if (tentativa) await new Promise(r => setTimeout(r, 400 * tentativa));
      gravouCancelamento = await salvarCampanhaSeguro(c);
    }
    for (const d of paraSalvar) await salvarDestinatarioSeguro(d);
    if (!gravouCancelamento) {
      c.registroPendente = true;
      const tentarDeNovo = () => {
        if (!c.registroPendente || c.status !== 'cancelada') return;
        acompanharFundo(reconciliarRegistrosCampanha()
          .then(() => { if (c.registroPendente) setTimeout(tentarDeNovo, 15000).unref?.(); })
          .catch(() => setTimeout(tentarDeNovo, 15000).unref?.()));
      };
      setTimeout(tentarDeNovo, 5000).unref?.();
    }
    res.json({ ok: true, campanha: resumoCampanha(c),
      aviso: gravouCancelamento ? '' :
        'Campanha cancelada aqui, mas o banco ainda não confirmou o cancelamento. Ela NÃO vai retomar: o painel continua tentando gravar sozinho.' });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
// Agendador: verificacao periodica + uma logo na subida (campanha
// vencida enquanto o servidor dormia dispara ao acordar; campanha que
// estava enviando retoma dos pendentes). Nada aqui cria campanha nova:
// so executa o que o operador ja confirmou.
garantirCampanhas().then(() => verificarAgendamentosCampanha());
const timerCampanhas = setInterval(verificarAgendamentosCampanha, CAMPANHA_VERIFICACAO_MS);
if (timerCampanhas.unref) timerCampanhas.unref();
// ===== FIM ETAPA 4 CAMPANHAS (servidor) =====
// ===== ETAPA 5: RELATORIOS (servidor) =====
// Tela Relatorios completa, calculada dos dados que o painel ja tem:
// mensagens em memoria (carregadas do Postgres na subida e mantidas ao
// vivo pelo webhook/envios) e campanhas da etapa 4. Nenhum dado novo e
// gravado e nenhuma mensagem e enviada por estas rotas.
//
// Periodos (America/Sao_Paulo, dias de calendario incluindo hoje):
//   hoje = hoje 00:00 ate agora; 7d = ultimos 7 dias; 30d = ultimos 30.
// Definicoes (as mesmas mostradas na tela):
//   conversa nova = primeira mensagem registrada da conversa (de
//     qualquer lado) cai no periodo;
//   respondida = conversa com mensagem do cliente no periodo e resposta
//     de atendimento (Guaraci ou Robo, que nao falhou) depois dela, ate
//     agora. Mensagem de campanha NAO conta como resposta, e resposta
//     que falhou na entrega tambem nao (o cliente nao recebeu);
//   aguardando agora = ultima mensagem do cliente sem resposta de
//     atendimento valida depois dela (campanha ou falha nao limpam) E
//     conversa ainda nao aberta desde essa mensagem (abriu, sai da
//     contagem mesmo sem responder; mensagem nova do cliente volta a
//     contar), excluindo conversas fechadas pelo operador. Mesma
//     definicao do botao/badge/lista de aguardando do Atendimento;
//   primeira resposta = nas conversas cuja primeira mensagem do cliente
//     cai no periodo, tempo ate a primeira resposta de atendimento
//     (Guaraci/Robo) depois dela; media e mediana dessas conversas.
//     Sem nenhuma conversa assim, o valor e "sem dados" (null), nunca 0;
//   por operador = Guaraci / Robo / Campanha. Mensagens antigas de
//     outro operador ou sem operador registrado contam como Guaraci
//     (operador unico; historico preservado, ninguem mais aparece como
//     operador ativo);
//   modelos mais usados = nome lido do historico "[modelo: nome]"
//     gravado no envio (individual e campanha), no periodo;
//   campanhas recentes = 5 ultimas campanhas criadas (qualquer data),
//     resumo igual ao da tela Campanhas.
// Calculo em uma passada pelas mensagens (ordenando so a conversa que
// estiver fora de ordem), sem cache: com ~3 mil mensagens e imediato e
// o numero nunca fica velho. Qualidade do numero continua na rota
// existente GET /api/qualidade (a tela chama as duas em paralelo); o
// CSV busca a qualidade na hora pela mesma funcao daquela rota.
// Rotas novas (autenticadas, atras do exigirSenha + checagem aqui):
//   GET /api/relatorios?periodo=hoje|7d|30d
//   GET /api/relatorios/exportar.csv?periodo=hoje|7d|30d
const PERIODOS_RELATORIO = {
  hoje: { id: 'hoje', rotulo: 'Hoje', dias: 1 },
  '7d': { id: '7d', rotulo: 'Últimos 7 dias', dias: 7 },
  '30d': { id: '30d', rotulo: 'Últimos 30 dias', dias: 30 }
};
function periodoRelatorioDe(bruto) {
  return PERIODOS_RELATORIO[String(bruto || '')] || PERIODOS_RELATORIO['7d'];
}
function partesDataSaoPaulo(ts) {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(ts));
  const p = {};
  for (const parte of partes) p[parte.type] = Number(parte.value);
  return p;
}
function chaveDiaDePartes(ano, mes, dia) {
  const d = new Date(Date.UTC(ano, mes - 1, dia));
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') +
    '-' + String(d.getUTCDate()).padStart(2, '0');
}
function chaveDiaSaoPaulo(ts) {
  const p = partesDataSaoPaulo(ts);
  return chaveDiaDePartes(p.year, p.month, p.day);
}
// Dias do periodo (chaves AAAA-MM-DD em Sao Paulo) + instante inicial.
function janelaRelatorio(periodo, agora) {
  const hoje = partesDataSaoPaulo(agora);
  const chaves = [];
  for (let i = periodo.dias - 1; i >= 0; i--)
    chaves.push(chaveDiaDePartes(hoje.year, hoje.month, hoje.day - i));
  const inicio = instanteSaoPaulo(chaves[0] + 'T00:00:00');
  // Limites de cada dia pre-calculados: achar o dia de uma mensagem vira
  // comparacao de numeros, sem Intl por mensagem (rapido com milhares).
  const limites = chaves.map(chave => instanteSaoPaulo(chave + 'T00:00:00'));
  return { inicio: inicio, fim: agora, chaves: chaves, limites: limites };
}
function categoriaOperadorRelatorio(operador) {
  const s = String(operador || '').trim();
  if (s === 'Robô' || s === 'Robo') return 'Robô';
  if (s === 'Campanha') return 'Campanha';
  return 'Guaraci'; // Guaraci Mariano + historico (outro operador/sem registro)
}
// Definicao UNICA de "aguardando resposta" (botao, badge do menu, lista
// filtrada, relatorios e CSV): ultima mensagem CONVERSACIONAL do cliente
// sem resposta de atendimento valida depois dela (campanha, resposta que
// falhou e evento nao conversacional NAO tiram da lista), conversa ainda
// nao aberta desde essa mensagem e fora as fechadas E arquivadas (a tela
// ja escondia arquivada do filtro; badge/botao/relatorio agora contam
// igual). O servidor manda ultimoAtendimentoTs + aguardando na lista pra
// tela usar exatamente esta conta, sem reinterpretar pela ultima msg.
function ehRespostaAtendimento(m) {
  return !!m && m.de === 'eu' && !TIPOS_NAO_CONVERSACIONAIS.has(m.tipo) &&
    categoriaOperadorRelatorio(m.operador) !== 'Campanha' &&
    String(m.status || '').toLowerCase() !== 'failed';
}
function conversaAguardandoServidor(ultimaClienteTs, ultimoAtendimentoTs, vistoAteTs, fechada, arquivada) {
  // Visto com timestamp futuro (alem de agora e alem da ultima mensagem
  // conhecida nao pode ser legitimo alem dela) nao esconde mensagem:
  // o teto legitimo do visto e a propria ultima mensagem do cliente.
  const vistoBruto = Number(vistoAteTs) || 0;
  const visto = vistoBruto > Date.now() + 5 * 60 * 1000 ? 0 : vistoBruto;
  return !fechada && !arquivada && !!ultimaClienteTs &&
    visto < Number(ultimaClienteTs) &&
    (!ultimoAtendimentoTs || Number(ultimoAtendimentoTs) < Number(ultimaClienteTs));
}
function ehHistoricaGuaraci(operador) {
  const s = String(operador || '').trim();
  return s !== 'Guaraci Mariano' && s !== 'Guaraci' && s !== 'Robô' &&
    s !== 'Robo' && s !== 'Campanha';
}
let cacheMapaFechadas = { ts: 0, mapa: null };
let cacheMapaArquivadas = { ts: 0, mapa: null };
async function mapaEstadoRelatorio(chave, tipo, cache, estrito) {
  if (!banco) return {};
  // Lista de conversas chama isto a cada reconstrucao do cache (1,5 s):
  // segura 2 s pra nao martelar o banco; POST de estado limpa o cache.
  if (cache.mapa && Date.now() - cache.ts < 2000) return cache.mapa;
  try {
    // Formato novo (itens com lapide) e antigo (mapa puro) viram o mesmo
    // mapa publico de ativas.
    const itens = await lerItensEstadoConfig(chave, tipo);
    cache.ts = Date.now();
    cache.mapa = mapaEstadoPublico(itens, tipo);
    return cache.mapa;
  } catch (e) {
    // Lote A: falhar lendo arquivadas/fechadas NAO vira "nenhuma
    // arquivada" no relatorio (aguardando inflava). Com cache conhecido
    // usa o cache; sem cache, o relatorio (estrito) falha avisando em
    // vez de mostrar numero errado. A lista de conversas segue com {}
    // (a tela ainda aplica o cache local dela).
    if (cache.mapa) return cache.mapa;
    if (estrito) {
      const erro = new Error('Não consegui ler as conversas ' + tipo +
        ' no banco, então o "aguardando resposta" do relatório ficaria errado. Não mostrei número errado: tenta de novo daqui a pouco.');
      erro.status = 503;
      throw erro;
    }
    return {};
  }
}
function mapaFechadasRelatorio(estrito) {
  return mapaEstadoRelatorio('fechadasConversas', 'fechadas', cacheMapaFechadas, estrito);
}
function mapaArquivadasRelatorio(estrito) {
  return mapaEstadoRelatorio('arquivadasConversas', 'arquivadas', cacheMapaArquivadas, estrito);
}
function calcularRelatorio(periodo, agora, fechadas, vistas, arquivadas) {
  const janela = janelaRelatorio(periodo, agora);
  const inicio = janela.inicio, fim = janela.fim;
  const indiceDiaPorTs = ts => {
    // Busca binaria nos limites do dia (mensagem antiga nao varre os
    // 30 dias um a um a cada relatorio).
    let lo = 0, hi = janela.limites.length - 1, achado = -1;
    while (lo <= hi) {
      const meio = (lo + hi) >> 1;
      if (ts >= janela.limites[meio]) { achado = meio; lo = meio + 1; }
      else hi = meio - 1;
    }
    return achado;
  };
  const porDia = janela.chaves.map(chave => ({
    data: chave, rotulo: chave.slice(8, 10) + '/' + chave.slice(5, 7),
    novas: 0, respondidas: 0, recebidas: 0, enviadas: 0
  }));
  const resumo = {
    conversasNovas: 0, novasIniciadasCliente: 0, novasIniciadasPainel: 0,
    conversasComCliente: 0, conversasRespondidas: 0, percentualRespondidas: null,
    aguardandoAgora: 0, aguardandoMaisAntigaEm: null, esperaMaisAntigaMs: null,
    tempoMedioPrimeiraRespostaMs: null, tempoMedianoPrimeiraRespostaMs: null,
    primeirasRespostas: 0, mensagensRecebidas: 0, mensagensEnviadas: 0,
    mensagensFalhas: 0,
    statusEnviadas: { sent: 0, delivered: 0, read: 0, failed: 0, semStatus: 0 }
  };
  const operadores = {};
  for (const nome of ['Guaraci', 'Robô', 'Campanha']) operadores[nome] = {
    operador: nome, mensagens: 0, conversas: 0, modelos: 0, falhas: 0,
    respondidas: nome === 'Campanha' ? null : 0,
    primeirasRespostas: nome === 'Campanha' ? null : 0,
    tempoMedioPrimeiraRespostaMs: null, historicas: 0,
    _conversas: new Set(), _respondidas: new Set(), _somaPrimeira: 0
  };
  const modelos = new Map();
  let modelosTotalEnvios = 0;
  const temposPrimeira = [];
  const aguardandoLista = [];
  let totalMensagens = 0, primeiraMensagemEm = null, ultimaMensagemEm = null;

  for (const conversa of conversas.values()) {
    // Reacao/system/unsupported/unknown/request_welcome NAO contam como
    // mensagem nem como resposta no relatorio (nem recebida, nem
    // enviada, nem conversa nova/primeira resposta).
    let msgs = conversa.mensagens.filter(m =>
      m && (m.de === 'cliente' || m.de === 'eu') &&
      !TIPOS_NAO_CONVERSACIONAIS.has(m.tipo) &&
      Number.isFinite(Number(m.ts)) && Number(m.ts) > 0 && Number(m.ts) <= fim);
    if (!msgs.length) continue;
    msgs = ordenarMensagens(msgs); // (ts, seq): mesmo segundo em ordem real
    totalMensagens += msgs.length;
    const tsPrimeira = Number(msgs[0].ts), tsUltima = Number(msgs[msgs.length - 1].ts);
    if (primeiraMensagemEm === null || tsPrimeira < primeiraMensagemEm) primeiraMensagemEm = tsPrimeira;
    if (ultimaMensagemEm === null || tsUltima > ultimaMensagemEm) ultimaMensagemEm = tsUltima;

    if (tsPrimeira >= inicio) {
      resumo.conversasNovas++;
      if (msgs[0].de === 'cliente') resumo.novasIniciadasCliente++;
      else resumo.novasIniciadasPainel++;
      const idx = indiceDiaPorTs(tsPrimeira);
      if (idx >= 0) porDia[idx].novas++;
    }

    let primeiraClienteTs = null, primeiraRespostaFeita = false;
    let clienteNoPeriodo = false, clientePendentePeriodo = false;
    const diasRespondida = new Set();
    let ultimaClienteTs = null, ultimaClienteConversacionalTs = null, ultimoAtendimentoTs = null;

    for (const m of msgs) {
      const ts = Number(m.ts);
      const noPeriodo = ts >= inicio;
      if (m.de === 'cliente') {
        if (primeiraClienteTs === null) primeiraClienteTs = ts;
        ultimaClienteTs = ts;
        // Evento nao conversacional nao renova janela nem aguardando.
        if (!TIPOS_NAO_CONVERSACIONAIS.has(m.tipo)) ultimaClienteConversacionalTs = ts;
        if (noPeriodo) {
          clienteNoPeriodo = true;
          clientePendentePeriodo = true;
          resumo.mensagensRecebidas++;
          const idx = indiceDiaPorTs(ts);
          if (idx >= 0) porDia[idx].recebidas++;
        }
        continue;
      }
      // Mensagem do painel (de === 'eu').
      const categoria = categoriaOperadorRelatorio(m.operador);
      const atendimento = ehRespostaAtendimento(m);
      if (atendimento) ultimoAtendimentoTs = ts;
      if (noPeriodo) {
        resumo.mensagensEnviadas++;
        const idx = indiceDiaPorTs(ts);
        if (idx >= 0) porDia[idx].enviadas++;
        const status = String(m.status || '').toLowerCase();
        if (Object.prototype.hasOwnProperty.call(resumo.statusEnviadas, status))
          resumo.statusEnviadas[status]++;
        else resumo.statusEnviadas.semStatus++;
        if (status === 'failed') resumo.mensagensFalhas++;
        const op = operadores[categoria];
        op.mensagens++;
        op._conversas.add(conversa.telefone);
        if (status === 'failed') op.falhas++;
        if (categoria === 'Guaraci' && ehHistoricaGuaraci(m.operador)) op.historicas++;
        const achadoModelo = /\[modelo:\s*([^\]\n]+)\]/.exec(String(m.texto || ''));
        if (achadoModelo) {
          const nomeModelo = achadoModelo[1].trim().slice(0, 120);
          if (nomeModelo) {
            op.modelos++;
            modelosTotalEnvios++;
            let reg = modelos.get(nomeModelo);
            if (!reg) {
              reg = { modelo: nomeModelo, total: 0, individual: 0, campanha: 0, robo: 0, falhas: 0 };
              modelos.set(nomeModelo, reg);
            }
            reg.total++;
            if (categoria === 'Campanha') reg.campanha++;
            else if (categoria === 'Robô') reg.robo++;
            else reg.individual++;
            if (status === 'failed') reg.falhas++;
          }
        }
        if (atendimento && clientePendentePeriodo) {
          // Respondida conta UMA vez por ciclo cliente->resposta, no dia
          // da resposta. Limpar a pendencia aqui e o que impede a mesma
          // conversa de "responder de novo" no dia seguinte so porque o
          // operador mandou outra mensagem sem o cliente chamar de novo.
          clientePendentePeriodo = false;
          operadores[categoria]._respondidas.add(conversa.telefone);
          const idxR = indiceDiaPorTs(ts);
          if (idxR >= 0 && !diasRespondida.has(idxR)) {
            diasRespondida.add(idxR);
            porDia[idxR].respondidas++;
          }
        }
      }
      // Primeira resposta: coorte = primeira mensagem do cliente no
      // periodo; vale a primeira resposta de atendimento depois dela
      // (mesmo que a resposta caia num dia seguinte, ate agora).
      if (atendimento && !primeiraRespostaFeita && primeiraClienteTs !== null &&
          primeiraClienteTs >= inicio && ts >= primeiraClienteTs) {
        primeiraRespostaFeita = true;
        const espera = ts - primeiraClienteTs;
        temposPrimeira.push(espera);
        const op = operadores[categoria];
        op.primeirasRespostas++;
        op._somaPrimeira += espera;
      }
    }

    if (clienteNoPeriodo) {
      resumo.conversasComCliente++;
      if (diasRespondida.size) resumo.conversasRespondidas++;
    }
    const fechada = !!(fechadas[conversa.telefone] && fechadas[conversa.telefone].fechada);
    const arquivada = !!(arquivadas && arquivadas[conversa.telefone]);
    const vistoAteTs = vistas && typeof vistas.get === 'function'
      ? (vistas.get(conversa.telefone) || 0) : 0;
    if (conversaAguardandoServidor(ultimaClienteConversacionalTs, ultimoAtendimentoTs, vistoAteTs, fechada, arquivada)) {
      aguardandoLista.push({
        telefone: conversa.telefone, nome: conversa.nome || conversa.telefone,
        desde: ultimaClienteConversacionalTs,
        esperaMs: Math.max(0, agora - ultimaClienteConversacionalTs)
      });
    }
  }

  aguardandoLista.sort((a, b) => a.desde - b.desde);
  resumo.aguardandoAgora = aguardandoLista.length;
  if (aguardandoLista.length) {
    resumo.aguardandoMaisAntigaEm = aguardandoLista[0].desde;
    resumo.esperaMaisAntigaMs = aguardandoLista[0].esperaMs;
  }
  if (resumo.conversasComCliente > 0)
    resumo.percentualRespondidas = Math.round(
      resumo.conversasRespondidas / resumo.conversasComCliente * 1000) / 10;
  resumo.primeirasRespostas = temposPrimeira.length;
  if (temposPrimeira.length) {
    const soma = temposPrimeira.reduce((a, b) => a + b, 0);
    resumo.tempoMedioPrimeiraRespostaMs = Math.round(soma / temposPrimeira.length);
    const ordenados = temposPrimeira.slice().sort((a, b) => a - b);
    const meio = Math.floor(ordenados.length / 2);
    resumo.tempoMedianoPrimeiraRespostaMs = ordenados.length % 2
      ? ordenados[meio]
      : Math.round((ordenados[meio - 1] + ordenados[meio]) / 2);
  }
  const porOperador = ['Guaraci', 'Robô', 'Campanha'].map(nome => {
    const op = operadores[nome];
    return {
      operador: op.operador, mensagens: op.mensagens,
      conversas: op._conversas.size, modelos: op.modelos, falhas: op.falhas,
      respondidas: op.respondidas === null ? null : op._respondidas.size,
      primeirasRespostas: op.primeirasRespostas,
      tempoMedioPrimeiraRespostaMs: op.primeirasRespostas
        ? Math.round(op._somaPrimeira / op.primeirasRespostas) : null,
      historicas: op.historicas
    };
  });
  const modelosLista = [...modelos.values()]
    .sort((a, b) => b.total - a.total || a.modelo.localeCompare(b.modelo, 'pt-BR'))
    .slice(0, 10);
  const campanhasRecentes = [...campanhasMem.values()]
    .sort((a, b) => (b.criadaEm || b.iniciadaEm || 0) - (a.criadaEm || a.iniciadaEm || 0))
    .slice(0, 5).map(resumoCampanha);
  return {
    ok: true,
    periodo: {
      id: periodo.id, rotulo: periodo.rotulo, dias: periodo.dias,
      inicio: inicio, fim: fim, fuso: 'America/Sao_Paulo'
    },
    geradoEm: agora,
    base: {
      conversas: conversas.size, mensagens: totalMensagens,
      primeiraMensagemEm: primeiraMensagemEm, ultimaMensagemEm: ultimaMensagemEm,
      semBanco: !banco || !campanhasBancoOk
    },
    resumo: resumo, porDia: porDia, porOperador: porOperador,
    modelos: modelosLista, modelosTotalTipos: modelos.size,
    modelosTotalEnvios: modelosTotalEnvios,
    campanhasRecentes: campanhasRecentes,
    aguardandoLista: aguardandoLista.slice(0, 10),
    _aguardandoCompleta: aguardandoLista
  };
}
async function montarRelatorio(periodo) {
  await garantirCampanhas();
  await garantirVistasAguardando();
  const [fechadas, arquivadas] = await Promise.all([
    mapaFechadasRelatorio(true), mapaArquivadasRelatorio(true)]);
  return calcularRelatorio(periodo, Date.now(), fechadas, vistasAguardando, arquivadas);
}
app.get('/api/relatorios', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    const relatorio = await montarRelatorio(periodoRelatorioDe(req.query.periodo));
    delete relatorio._aguardandoCompleta;
    res.set('Cache-Control', 'no-store');
    res.json(relatorio);
  } catch (e) { res.status(e.status || 400).json({ erro: 'Nao consegui montar o relatorio: ' + e.message }); }
});
// Qualidade do numero: mesma consulta da rota existente /api/qualidade.
// Cache persistente no banco (config), igual ao de modelos: sobrevive a
// restart/deploy/dormida, a tela usa o guardado mesmo vencido e a
// renovacao vai em segundo plano no maximo 1 vez a cada 30 min. A tela
// pode perguntar a cada 5 min que a Meta so e consultada nesse ritmo.
let cacheQualidade = { ts: 0, dados: null, tentativa: 0, pausaAte: 0, erro: '', falhas: 0, aguardarAte: 0 };
let buscaQualidadeEmAndamento = null;
let promessaCacheQualidade = null;
const CACHE_QUALIDADE_MS = 30 * 60 * 1000;
function garantirCacheQualidadePersistente() {
  if (!promessaCacheQualidade) {
    promessaCacheQualidade = (async () => {
      const guardado = await lerConfigCacheMeta('cacheQualidadeNumero');
      if (guardado && (guardado.dados || guardado.pausaAte || guardado.aguardarAte) &&
          ((guardado.ts || 0) >= (cacheQualidade.ts || 0) || !cacheQualidade.dados))
        cacheQualidade = {
          ts: guardado.ts || 0, dados: guardado.dados,
          tentativa: guardado.tentativa || 0,
          pausaAte: guardado.pausaAte || 0, erro: guardado.erro || '',
          falhas: guardado.falhas || 0, aguardarAte: guardado.aguardarAte || 0
        };
    })().catch(e => {
      promessaCacheQualidade = null;
      console.log('erro carregando cache de qualidade, relendo em 1 min', e.message);
      setTimeout(() => garantirCacheQualidadePersistente().then(() => agendarRecuperacaoQualidade()), 60000).unref?.();
    });
  }
  return promessaCacheQualidade;
}
async function persistirCacheQualidade() {
  await gravarConfigCacheMeta('cacheQualidadeNumero', cacheQualidade);
}
async function consultarQualidadeMeta() {
  if (buscaQualidadeEmAndamento) return buscaQualidadeEmAndamento;
  buscaQualidadeEmAndamento = (async () => {
    cacheQualidade.tentativa = Date.now();
    await persistirCacheQualidade();
    try {
      const r = await fetchMeta('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID +
        '?fields=quality_rating,display_phone_number,messaging_limit_tier',
        { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } }, 15000);
      const dados = await r.json().catch(() => ({}));
      if (!r.ok) {
        const e = dados.error || {};
        const erro = new Error(traduzirErroMeta(e.code, e.message || 'erro ao buscar qualidade'));
        erro.codigoMeta = e.code;
        throw erro;
      }
      const resultado = {
        qualidade: dados.quality_rating || 'UNKNOWN',
        numero: dados.display_phone_number || '',
        limite: dados.messaging_limit_tier || ''
      };
      cacheQualidade = { ts: Date.now(), dados: resultado,
        tentativa: cacheQualidade.tentativa, pausaAte: 0, erro: '', falhas: 0, aguardarAte: 0 };
      await persistirCacheQualidade();
      return resultado;
    } catch (e) {
      if ([80007, 80008].includes(Number(e.codigoMeta))) {
        cacheQualidade.pausaAte = Date.now() + PAUSA_LIMITE_META_MS;
        cacheQualidade.erro = mensagemEsperaMeta(cacheQualidade.pausaAte, e.codigoMeta);
        await persistirCacheQualidade();
        if (cacheQualidade.dados) return cacheQualidade.dados;
        const erro = new Error(cacheQualidade.erro);
        erro.codigoMeta = e.codigoMeta;
        erro.pausaAte = cacheQualidade.pausaAte;
        throw erro;
      }
      cacheQualidade.falhas = (cacheQualidade.falhas || 0) + 1;
      cacheQualidade.aguardarAte = Date.now() + esperaBackoffMeta(cacheQualidade.falhas);
      cacheQualidade.erro = e.message;
      await persistirCacheQualidade();
      agendarRecuperacaoQualidade();
      if (cacheQualidade.dados) return cacheQualidade.dados;
      e.pausaAte = cacheQualidade.aguardarAte;
      throw e;
    } finally { buscaQualidadeEmAndamento = null; }
  })();
  return buscaQualidadeEmAndamento;
}
let timerRecuperacaoQualidade = null;
function agendarRecuperacaoQualidade() {
  if (timerRecuperacaoQualidade) { clearTimeout(timerRecuperacaoQualidade); timerRecuperacaoQualidade = null; }
  if (cacheQualidade.dados || !PHONE_NUMBER_ID) return;
  const liberarEm = Math.max(cacheQualidade.pausaAte || 0, cacheQualidade.aguardarAte || 0);
  const espera = liberarEm > Date.now() ? liberarEm - Date.now() + 1000 : 60000;
  timerRecuperacaoQualidade = setTimeout(() => {
    timerRecuperacaoQualidade = null;
    if (!cacheQualidade.dados && Date.now() >= liberarEm)
      consultarQualidadeMeta().catch(() => {}).finally(() => agendarRecuperacaoQualidade());
    else agendarRecuperacaoQualidade();
  }, Math.min(espera, 2147483647));
  if (timerRecuperacaoQualidade.unref) timerRecuperacaoQualidade.unref();
}
// Qualidade sempre sai com a idade do dado: atualizadoEm = quando a Meta
// confirmou de verdade; idadeCacheMs = quanto tempo faz. A tela e o CSV
// mostram isso em vez de fingir que e "ao vivo" quando veio do cache.
function qualidadeComIdade(dados) {
  const atualizadoEm = cacheQualidade.ts || null;
  return Object.assign({}, dados, {
    atualizadoEm: atualizadoEm,
    idadeCacheMs: atualizadoEm ? Math.max(0, Date.now() - atualizadoEm) : null,
    doCache: !!atualizadoEm && Date.now() - atualizadoEm > 60000
  });
}
async function buscarQualidadeNumero() {
  await garantirCacheQualidadePersistente();
  const agora = Date.now();
  if (cacheMetaCargaFalhou.has('cacheQualidadeNumero') && !cacheQualidade.dados) {
    const erro = new Error('Não consegui reler o cache de qualidade do banco agora. Espera 1 minuto e tenta de novo (não consultei a Meta pra não estourar o limite).');
    erro.codigoMeta = 'backoff'; erro.pausaAte = agora + 60000;
    throw erro;
  }
  if (cacheQualidade.dados) {
    if (agora - cacheQualidade.ts >= CACHE_QUALIDADE_MS &&
        !cacheMetaCargaFalhou.has('cacheQualidadeNumero') &&
        agora >= cacheQualidade.pausaAte && agora >= (cacheQualidade.aguardarAte || 0) &&
        agora - cacheQualidade.tentativa >= TENTATIVA_META_MS)
      consultarQualidadeMeta().catch(() => {});
    return qualidadeComIdade(cacheQualidade.dados);
  }
  const aguardarQualidadeAte = Math.max(cacheQualidade.pausaAte || 0, cacheQualidade.aguardarAte || 0);
  if (agora < aguardarQualidadeAte) {
    const erro = new Error(agora < cacheQualidade.pausaAte
      ? mensagemEsperaMeta(cacheQualidade.pausaAte, 80008)
      : 'Não consegui conferir a qualidade agora. Tenta de novo em uns ' +
        Math.max(1, Math.ceil((aguardarQualidadeAte - agora) / 60000)) + ' min.');
    erro.codigoMeta = agora < cacheQualidade.pausaAte ? 80008 : 'backoff';
    erro.pausaAte = aguardarQualidadeAte;
    agendarRecuperacaoQualidade();
    throw erro;
  }
  return qualidadeComIdade(await consultarQualidadeMeta());
}
garantirCacheQualidadePersistente().then(() => agendarRecuperacaoQualidade());
function numeroCsvRelatorio(v) {
  return v === null || v === undefined ? 'sem dados' : String(v);
}
app.get('/api/relatorios/exportar.csv', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    const periodo = periodoRelatorioDe(req.query.periodo);
    const rel = await montarRelatorio(periodo);
    const r = rel.resumo;
    const linhas = [];
    const linha = campos => linhas.push(campos.join(';'));
    linha(['relatorio', 'periodo', 'inicio', 'fim', 'gerado_em', 'fuso']);
    linha(['Vivaz House', celulaCsvExportar(periodo.rotulo),
      new Date(rel.periodo.inicio).toISOString(), new Date(rel.periodo.fim).toISOString(),
      new Date(rel.geradoEm).toISOString(), 'America/Sao_Paulo']);
    linha([]);
    linha(['base', 'conversas', 'mensagens', 'sem_banco']);
    linha(['base', rel.base.conversas, rel.base.mensagens, rel.base.semBanco ? 'sim' : 'nao']);
    linha([]);
    linha(['resumo', 'metrica', 'valor']);
    const metrica = (nome, valor) => linha(['resumo', celulaCsvExportar(nome), numeroCsvRelatorio(valor)]);
    metrica('conversas_novas', r.conversasNovas);
    metrica('conversas_novas_iniciadas_cliente', r.novasIniciadasCliente);
    metrica('conversas_novas_iniciadas_painel', r.novasIniciadasPainel);
    metrica('conversas_com_mensagem_cliente', r.conversasComCliente);
    metrica('conversas_respondidas', r.conversasRespondidas);
    metrica('percentual_respondidas', r.percentualRespondidas);
    metrica('aguardando_resposta_agora', r.aguardandoAgora);
    metrica('espera_mais_antiga_ms', r.esperaMaisAntigaMs);
    metrica('tempo_medio_primeira_resposta_ms', r.tempoMedioPrimeiraRespostaMs);
    metrica('tempo_mediano_primeira_resposta_ms', r.tempoMedianoPrimeiraRespostaMs);
    metrica('primeiras_respostas_medidas', r.primeirasRespostas);
    metrica('mensagens_recebidas', r.mensagensRecebidas);
    metrica('mensagens_enviadas', r.mensagensEnviadas);
    metrica('mensagens_falhas', r.mensagensFalhas);
    metrica('enviadas_status_sent', r.statusEnviadas.sent);
    metrica('enviadas_status_delivered', r.statusEnviadas.delivered);
    metrica('enviadas_status_read', r.statusEnviadas.read);
    metrica('enviadas_status_failed', r.statusEnviadas.failed);
    metrica('enviadas_sem_status', r.statusEnviadas.semStatus);
    metrica('modelos_tipos_total', rel.modelosTotalTipos);
    metrica('modelos_envios_total', rel.modelosTotalEnvios);
    linha([]);
    linha(['por_dia', 'data', 'conversas_novas', 'conversas_respondidas',
      'mensagens_recebidas', 'mensagens_enviadas']);
    for (const d of rel.porDia)
      linha(['por_dia', d.data, d.novas, d.respondidas, d.recebidas, d.enviadas]);
    linha([]);
    linha(['por_operador', 'operador', 'mensagens', 'conversas', 'modelos', 'falhas',
      'conversas_respondidas', 'primeiras_respostas', 'tempo_medio_primeira_resposta_ms',
      'mensagens_historicas_contadas_como_guaraci']);
    for (const op of rel.porOperador)
      linha(['por_operador', celulaCsvExportar(op.operador), op.mensagens, op.conversas,
        op.modelos, op.falhas, numeroCsvRelatorio(op.respondidas),
        numeroCsvRelatorio(op.primeirasRespostas),
        numeroCsvRelatorio(op.tempoMedioPrimeiraRespostaMs), op.historicas]);
    linha([]);
    linha(['modelo', 'nome', 'total', 'individual', 'campanha', 'robo', 'falhas']);
    if (!rel.modelos.length) linha(['modelo', 'sem dados', '', '', '', '', '']);
    for (const m of rel.modelos)
      linha(['modelo', celulaCsvExportar(m.modelo), m.total, m.individual,
        m.campanha, m.robo, m.falhas]);
    linha([]);
    linha(['campanha_recente', 'nome', 'modelo', 'status', 'criada_em', 'total',
      'enviados', 'entregues', 'lidos', 'respondidos', 'falhas']);
    if (!rel.campanhasRecentes.length)
      linha(['campanha_recente', 'sem dados', '', '', '', '', '', '', '', '', '']);
    for (const c of rel.campanhasRecentes)
      linha(['campanha_recente', celulaCsvExportar(c.nome || '(sem nome)'),
        celulaCsvExportar(c.modelo), celulaCsvExportar(c.statusExibicao || c.status),
        c.criadaEm ? new Date(c.criadaEm).toISOString() : 'sem dados',
        c.relatorio.total, c.relatorio.enviados, c.relatorio.entregues,
        c.relatorio.lidos, c.relatorio.respondidos, c.relatorio.falhas]);
    linha([]);
    linha(['qualidade_numero', 'qualidade', 'numero', 'limite',
      'confirmada_em', 'idade_cache_ms', 'fonte']);
    try {
      const q = await buscarQualidadeNumero();
      linha(['qualidade_numero', celulaCsvExportar(q.qualidade),
        celulaCsvExportar(q.numero), celulaCsvExportar(q.limite),
        q.atualizadoEm ? new Date(q.atualizadoEm).toISOString() : 'sem dados',
        numeroCsvRelatorio(q.idadeCacheMs),
        q.doCache ? 'cache do painel (ultima confirmacao da Meta)' : 'Meta agora']);
    } catch (e) {
      linha(['qualidade_numero', 'sem dados', '', '', 'sem dados', 'sem dados', 'sem dados']);
    }
    linha([]);
    linha(['aguardando_agora', 'telefone', 'nome', 'desde', 'espera_ms']);
    if (!rel._aguardandoCompleta.length)
      linha(['aguardando_agora', 'sem dados', '', '', '']);
    for (const a of rel._aguardandoCompleta)
      linha(['aguardando_agora', celulaCsvExportar(a.telefone),
        celulaCsvExportar(a.nome), new Date(a.desde).toISOString(), a.esperaMs]);
    linha([]);
    linha(['definicao', 'texto']);
    const definicoes = [
      'Periodo em dias de calendario (America/Sao_Paulo), incluindo hoje, ate o momento da geracao.',
      'Conversa nova: primeira mensagem registrada da conversa (de qualquer lado) dentro do periodo.',
      'Respondida: mensagem do cliente no periodo com resposta de atendimento (Guaraci ou Robo, sem falha) depois dela. Campanha e resposta que falhou nao contam. Conta uma vez por ciclo cliente-resposta, no dia da resposta; outra mensagem do operador no dia seguinte, sem o cliente chamar de novo, nao conta de novo. Por dia, cada conversa conta no maximo uma vez por dia.',
      'Aguardando agora: ultima mensagem do cliente sem resposta de atendimento valida depois dela (campanha ou falha nao tiram), ainda nao aberta desde essa mensagem, fora conversas fechadas e fora as arquivadas. Mesma definicao do botao e do badge Aguardando resposta. Reacao e aviso de sistema nao contam como mensagem nem como resposta.',
      'Primeira resposta: conversas cuja primeira mensagem do cliente cai no periodo; tempo ate a primeira resposta de atendimento.',
      'Por operador: mensagens antigas de outro operador ou sem registro contam como Guaraci.',
      'Modelos: nome lido do historico [modelo: nome] gravado no envio, dentro do periodo. A lista traz so os 10 mais usados; os totais de tipos e envios vao no resumo.',
      'Campanhas recentes: 5 ultimas criadas, qualquer data. Qualidade: ultima confirmacao da Meta guardada no painel, com data e idade do cache nas colunas confirmada_em/idade_cache_ms (nao e necessariamente ao vivo).',
      'Base sem_banco=sim: numeros calculados so da memoria do servidor, podem faltar mensagens antigas.'
    ];
    for (const texto of definicoes) linha(['definicao', celulaCsvExportar(texto)]);
    const nomeArquivo = 'relatorio-vivaz-' + periodo.id + '-' +
      chaveDiaSaoPaulo(rel.geradoEm) + '.csv';
    res.set('Cache-Control', 'no-store');
    res.set('Content-Disposition', 'attachment; filename="' + nomeArquivo + '"');
    res.type('text/csv; charset=utf-8').send('\uFEFF' + linhas.join('\r\n') + '\r\n');
  } catch (e) { res.status(400).json({ erro: 'Nao consegui exportar o relatorio: ' + e.message }); }
});
// ===== FIM ETAPA 5 (servidor) =====
let avisoSemVerifyToken = false;
app.get('/webhook', (req, res) => {
  // Fail-closed: sem VERIFY_TOKEN no servidor, verificacao nunca passa
  // (antes, token ausente dos dois lados comparava igual e liberava).
  if (!VERIFY_TOKEN) {
    if (!avisoSemVerifyToken) {
      avisoSemVerifyToken = true;
      console.log('AVISO: VERIFY_TOKEN nao configurado no servidor - verificacao do webhook recusada. Configure a variavel VERIFY_TOKEN no Render e na Meta.');
    }
    return res.sendStatus(403);
  }
  const recebido = String(req.query['hub.verify_token'] || '');
  const ok = req.query['hub.mode'] === 'subscribe' &&
    igualSeguro(recebido, String(VERIFY_TOKEN)); // hash: multibyte nao estoura 500
  if (ok) return res.status(200).send(req.query['hub.challenge']);
  res.sendStatus(403);
});
app.post('/webhook', (req, res) => {
  res.sendStatus(200);
  // Lote A: try/catch POR MENSAGEM: uma malformada nao derruba o resto
  // do lote. No fim, avisa o robo que o registro final (e o opt-out de
  // campanha, que roda antes daqui na cadeia) terminou: so entao o
  // robo processa, na ordem certa do historico.
  try {
    for (const value of valoresWebhook(req))
    for (const msg of listaWebhook(value.messages)) {
      try {
      if (!msg || typeof msg !== 'object' || !msg.from) continue;
      // Anti-duplicacao: reenvio da Meta com o mesmo wamid nao entra
      // duas vezes (conversa, banco, push). Reacao tem guarda propria
      // de timestamp/id (reacao velha nao desfaz a mais nova).
      if (msg.type !== 'reaction' && msg.id && mensagensPorWamid.has(msg.id)) continue;
      if (msg.type === 'reaction') {
        // Cliente reagiu (ou tirou a reacao) de uma mensagem: guarda na
        // mensagem certa pelo wamid, sem virar mensagem nova na conversa.
        const alvo = msg.reaction && msg.reaction.message_id;
        const emojiCliente = (msg.reaction && msg.reaction.emoji) || '';
        if (alvo) acompanharFundo(aplicarReacao(alvo, 'cliente', emojiCliente, msg.from,
            Number(msg.timestamp) * 1000 || Date.now(), msg.id || null)
          .catch(e => console.log('erro gravando reacao do cliente', e.message)));
        continue;
      }
      const contato = listaWebhook(value.contacts).find(c => c && c.wa_id === msg.from);
      // Telefone so digitos (igual ao resto do painel): '+' ou espaco
      // criaria conversa separada da que o operador responde.
      const telCliente = String(msg.from || '').replace(/\D/g, '');
      if (telCliente.length < 10 || telCliente.length > 15) continue;
      const conversa = pegarConversa(telCliente, contato && contato.profile && contato.profile.name);
      let texto = '[' + msg.type + ']', midiaId = null;
      if (msg.type === 'text') texto = (msg.text && msg.text.body) || texto;
      if (msg.type === 'image') { texto = (msg.image && msg.image.caption) || '📷 Foto'; midiaId = msg.image && msg.image.id; }
      if (msg.type === 'audio') { texto = '🎤 Áudio'; midiaId = msg.audio && msg.audio.id; }
      if (msg.type === 'video') { texto = (msg.video && msg.video.caption) || '🎥 Vídeo'; midiaId = msg.video && msg.video.id; }
      if (msg.type === 'document') { texto = '📄 ' + ((msg.document && msg.document.filename) || 'Documento'); midiaId = msg.document && msg.document.id; }
      if (msg.type === 'sticker') { texto = 'Figurinha'; midiaId = msg.sticker && msg.sticker.id; }
      let localizacao = null;
      if (msg.type === 'location') {
        const nomeLoc = msg.location && msg.location.name ? String(msg.location.name).trim() : '';
        const endLoc = msg.location && msg.location.address ? String(msg.location.address).trim() : '';
        texto = '📍 ' + ([nomeLoc, endLoc].filter(Boolean).join(' — ') || 'Localização');
        if (msg.location && msg.location.latitude != null && msg.location.longitude != null)
          localizacao = { latitude: Number(msg.location.latitude), longitude: Number(msg.location.longitude),
            name: msg.location.name || '', address: msg.location.address || '' };
      }
      if (msg.type === 'button') texto = (msg.button && msg.button.text) || texto;
      if (msg.type === 'interactive') texto = (msg.interactive && msg.interactive.button_reply && msg.interactive.button_reply.title) ||
        (msg.interactive && msg.interactive.list_reply && msg.interactive.list_reply.title) || texto;
      if (msg.type === 'contacts') {
        const nomes = listaWebhook(msg.contacts).map(c => {
          const nomeC = (c && c.name && (c.name.formatted_name || c.name.first_name)) || 'Contato';
          const fones = listaWebhook(c && c.phones).map(f => (f && (f.phone || f.wa_id)) || '').filter(Boolean);
          const unicos = [...new Set(fones)];
          return nomeC + (unicos.length ? ' (' + unicos.join(', ') + ')' : '');
        });
        texto = '👤 Contato compartilhado: ' + (nomes.join(', ') || 'sem nome');
      }
      if (msg.type === 'order') {
        const itens = listaWebhook(msg.order && msg.order.product_items)
          .map(i => ((i && i.quantity) || 1) + 'x ' + ((i && i.product_retailer_id) || 'item')).join(', ');
        texto = '🛒 Pedido recebido' + (itens ? ': ' + itens : '') +
          (msg.order && msg.order.text ? ' — ' + msg.order.text : '');
      }
      if (msg.type === 'system') texto = 'ℹ️ Aviso do WhatsApp: ' + ((msg.system && msg.system.body) || 'mudança no número do cliente');
      if (msg.type === 'unsupported' || msg.type === 'unknown')
        texto = '📩 Mensagem de um tipo que o WhatsApp oficial não mostra aqui (ex.: enquete). Pede pro cliente mandar em texto.';
      if (texto === '[' + msg.type + ']')
        texto = '📩 Mensagem recebida (' + msg.type + ')';
      // Timestamp futuro (relogio da Meta/cliente) nao prende a conversa
      // no topo nem estica a janela de 24h pra sempre.
      const tsCliente = Math.min(Number(msg.timestamp) * 1000 || Date.now(),
        Date.now() + 5 * 60 * 1000);
      conversa.mensagens.push({ de: 'cliente', texto: String(texto || '').slice(0, 8192), tipo: msg.type, midiaId, localizacao, ts: tsCliente, wamid: msg.id || null });
      // Push so pra mensagem de verdade: aviso de sistema, tipo nao
      // suportado e opt-out (SAIR/para de mandar...) nao apitam.
      const ehAvisoSistema = ['system', 'unsupported', 'unknown'].includes(msg.type);
      if (!ehAvisoSistema && !ehOptoutCampanha(texto))
        acompanharFundo(notificarPushCliente({ id: msg.id, telefone: telCliente,
          nome: (contato && contato.profile && contato.profile.name) || conversa.nome, texto, tipo: msg.type }));
      } catch (e) { console.log('erro no webhook (item ignorado)', e.message); }
    }
  } catch (e) { console.log('erro no webhook', e.message); }
  finally {
    if (req._registroFinalWebhook) req._registroFinalWebhook.resolver();
  }
});
const cacheUrlMidia = new Map(); // id -> {url, mime, ts} (URL da Meta dura ~5 min)
const buscaMidiaEmAndamento = new Map(); // id -> promessa (cliques repetidos = 1 consulta)
const erroMidiaCache = new Map(); // id -> {status, mensagem, ate} (so expirada de verdade fica 30 min; transitorio, 10 s)
function erroMidiaExpirada() {
  const erro = new Error('Essa mídia já expirou na Meta (passou de uns 30 dias) e não dá mais pra baixar. Pede pro cliente mandar de novo.');
  erro.status = 410;
  return erro;
}
function erroMidiaTransitorio() {
  const erro = new Error('Não consegui baixar essa mídia agora (falha passageira na Meta ou na conexão). Tenta de novo daqui a pouco — ela não foi dada como expirada.');
  erro.status = 502;
  return erro;
}
// So e "expirou" com prova: HTTP 404/410 ou objeto inexistente na Meta
// (codigo 100, subcodigo 33). 5xx/429/timeout/rede/sem URL = transitorio:
// nao vira expirada nem fica 30 min bloqueando a proxima tentativa.
function midiaExpiradaDeVerdade(statusHttp, erroMeta) {
  const e = erroMeta || {};
  return statusHttp === 404 || statusHttp === 410 ||
    (Number(e.code) === 100 && Number(e.error_subcode) === 33);
}
let pausaMidiaMetaAte = 0;
let promessaPausaMidia = null;
function garantirPausaMidiaPersistente() {
  if (!promessaPausaMidia) {
    promessaPausaMidia = (async () => {
      const guardado = await lerConfigCacheMeta('pausaMidiaMeta');
      if (guardado && Number(guardado.pausaAte) > pausaMidiaMetaAte)
        pausaMidiaMetaAte = Number(guardado.pausaAte);
    })().catch(() => {
      promessaPausaMidia = null;
      setTimeout(() => garantirPausaMidiaPersistente(), 60000).unref?.();
    });
  }
  return promessaPausaMidia;
}
async function buscarUrlMidiaMeta(id) {
  await garantirPausaMidiaPersistente();
  const agora = Date.now();
  if (cacheMetaCargaFalhou.has('pausaMidiaMeta') && !(cacheUrlMidia.get(id) && agora - cacheUrlMidia.get(id).ts <= 4 * 60 * 1000)) {
    const erro = new Error('Não consegui reler a pausa da Meta do banco agora. Espera 1 minuto e tenta de novo (não consultei a Meta pra não estourar o limite).');
    erro.codigoMeta = 'backoff'; erro.pausaAte = agora + 60000;
    throw erro;
  }
  const info = cacheUrlMidia.get(id);
  if (info && agora - info.ts <= 4 * 60 * 1000) return info;
  const erroGuardado = erroMidiaCache.get(id);
  if (erroGuardado && agora < erroGuardado.ate) {
    const erro = new Error(erroGuardado.mensagem);
    erro.status = erroGuardado.status;
    throw erro;
  }
  if (agora < pausaMidiaMetaAte) {
    const erro = new Error(mensagemEsperaMeta(pausaMidiaMetaAte, 80008));
    erro.codigoMeta = 80008;
    throw erro;
  }
  if (buscaMidiaEmAndamento.has(id)) return buscaMidiaEmAndamento.get(id);
  const busca = (async () => {
    try {
      const r = await fetchMeta('https://graph.facebook.com/v21.0/' + id, { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } }, 15000);
      const dados = await r.json().catch(() => ({}));
      if (!r.ok || !dados.url) {
        const e = dados.error || {};
        if ([80007, 80008].includes(Number(e.code))) {
          pausaMidiaMetaAte = Date.now() + PAUSA_LIMITE_META_MS;
          await gravarConfigCacheMeta('pausaMidiaMeta', { pausaAte: pausaMidiaMetaAte });
          const erro = new Error(mensagemEsperaMeta(pausaMidiaMetaAte, e.code));
          erro.codigoMeta = e.code;
          throw erro;
        }
        if (midiaExpiradaDeVerdade(r.status, e)) {
          const expirada = erroMidiaExpirada();
          erroMidiaCache.set(id, { status: 410, mensagem: expirada.message, ate: Date.now() + 30 * 60 * 1000 }); podarMapa(erroMidiaCache, 500);
          throw expirada;
        }
        const transitorio = erroMidiaTransitorio();
        erroMidiaCache.set(id, { status: 502, mensagem: transitorio.message, ate: Date.now() + 10000 }); podarMapa(erroMidiaCache, 500);
        throw transitorio;
      }
      const nova = { url: dados.url, mime: dados.mime_type || '', ts: Date.now() };
      cacheUrlMidia.set(id, nova);
      podarMapa(cacheUrlMidia, 500);
      return nova;
    } catch (e) {
      if (e && (e.status || e.codigoMeta)) throw e;
      throw erroMidiaTransitorio(); // rede/timeout: tenta de novo, sem cache de expirada
    } finally { buscaMidiaEmAndamento.delete(id); }
  })();
  buscaMidiaEmAndamento.set(id, busca);
  return busca;
}
const EXTENSAO_MIDIA = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a', 'audio/amr': 'amr', 'application/pdf': 'pdf' };
// Download em stream: o arquivo atravessa o painel sem caber inteiro na
// memoria (video grande nao trava o servidor) e o Range do navegador e
// repassado pra Meta (avancar o video funciona). Timeout ate os
// cabecalhos (30s) E de inatividade do corpo depois deles (30s sem
// chegar nenhum pedaco aborta): conexao pendurada no meio do arquivo
// nao segura a resposta pra sempre. Se o aparelho desistir no meio, a
// busca na Meta e abortada junto.
async function baixarArquivoMidiaMeta(url, range, sinalCliente) {
  const controle = new AbortController();
  const abortar = () => { try { controle.abort(); } catch (e) {} };
  if (sinalCliente) {
    if (sinalCliente.aborted) abortar();
    else sinalCliente.addEventListener('abort', abortar, { once: true });
  }
  const limiteMs = Math.max(1000, Number(process.env.MIDIA_TIMEOUT_MS) || 30000);
  let timer = setTimeout(abortar, limiteMs);
  const renovarTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      console.log('midia: download parado ha ' + Math.round(limiteMs / 1000) + 's apos os cabecalhos, abortando');
      abortar();
    }, limiteMs);
    if (timer.unref) timer.unref();
  };
  try {
    const cabecalhos = { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN };
    if (range) cabecalhos.Range = range;
    const r = await fetch(url, { headers: cabecalhos, signal: controle.signal });
    if (!r.body) { clearTimeout(timer); return r; }
    renovarTimer(); // corpo tambem tem relogio de inatividade
    const corpoVigiado = r.body.pipeThrough(new TransformStream({
      transform(pedaco, controlador) { renovarTimer(); controlador.enqueue(pedaco); },
      flush() { clearTimeout(timer); }
    }));
    return new Response(corpoVigiado, { status: r.status, statusText: r.statusText, headers: r.headers });
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}
const MIMES_MIDIA_INLINE = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/3gpp', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/amr',
  'audio/aac', 'application/pdf', 'text/plain']);
app.get('/api/midia/:id', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  const id = String(req.params.id || '').replace(/[^A-Za-z0-9_-]/g, '');
  const controleCliente = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controleCliente.abort(); });
  try {
    let info = await buscarUrlMidiaMeta(id);
    let arquivo = await baixarArquivoMidiaMeta(info.url, req.headers.range, controleCliente.signal)
      .catch(() => null);
    if (!arquivo || (!arquivo.ok && arquivo.status !== 206)) {
      // URL assinada vencida (403) ou falha passageira: renova a URL uma
      // vez e tenta de novo antes de concluir qualquer coisa.
      if (arquivo && arquivo.body) { try { await arquivo.body.cancel(); } catch (e) {} }
      cacheUrlMidia.delete(id);
      info = await buscarUrlMidiaMeta(id);
      arquivo = await baixarArquivoMidiaMeta(info.url, req.headers.range, controleCliente.signal)
        .catch(() => null);
      if (!arquivo) throw erroMidiaTransitorio();
      if (!arquivo.ok && arquivo.status !== 206) {
        const statusArquivo = arquivo.status;
        if (arquivo.body) { try { await arquivo.body.cancel(); } catch (e) {} }
        cacheUrlMidia.delete(id);
        if (midiaExpiradaDeVerdade(statusArquivo, null)) {
          const expirada = erroMidiaExpirada();
          erroMidiaCache.set(id, { status: 410, mensagem: expirada.message, ate: Date.now() + 30 * 60 * 1000 }); podarMapa(erroMidiaCache, 500);
          throw expirada;
        }
        throw erroMidiaTransitorio();
      }
    }
    const mimeBruto = String(info.mime || arquivo.headers.get('content-type') || '')
      .split(';')[0].trim().toLowerCase();
    // Tipo fora da lista segura (ex.: HTML/SVG disfarcado de documento)
    // nunca abre inline no dominio do painel: baixa como arquivo comum.
    const inlineSeguro = MIMES_MIDIA_INLINE.has(mimeBruto);
    const mime = inlineSeguro ? mimeBruto : 'application/octet-stream';
    res.status(arquivo.status === 206 ? 206 : 200);
    res.set('Content-Type', mime);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, no-store');
    for (const cab of ['content-length', 'content-range', 'accept-ranges']) {
      const valor = arquivo.headers.get(cab);
      if (valor) res.set(cab, valor);
    }
    if (req.query.baixar === '1' || !inlineSeguro) {
      const ext = EXTENSAO_MIDIA[mimeBruto] || 'bin';
      let nome = String(req.query.nome || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 100);
      if (!nome) nome = 'midia-cliente.' + ext;
      else if (!/\.[A-Za-z0-9]{2,5}$/.test(nome)) nome += '.' + ext;
      res.set('Content-Disposition', 'attachment; filename="' + nome.replace(/"/g, '') +
        '"; filename*=UTF-8\'\'' + encodeURIComponent(nome));
    } else {
      res.set('Content-Disposition', 'inline');
    }
    if (!arquivo.body) return res.end();
    const { Readable } = require('stream');
    const fluxo = Readable.fromWeb(arquivo.body);
    fluxo.on('error', () => { if (!res.writableEnded) res.destroy(); });
    fluxo.pipe(res);
  } catch (e) {
    if (res.headersSent) { if (!res.writableEnded) res.destroy(); return; }
    res.status(e.status || 502).json({ erro: e.message || erroMidiaTransitorio().message });
  }
});
let cacheConversas = { ts: 0, json: '', gz: null, etag: '' };
// Lista enxuta pro polling de 3s (celular travando): sem o array com
// TODOS os horarios do cliente nem a mensagem inteira por conversa.
// O servidor resume: qtdCliente (total), naoLidas (depois do visto),
// ultima/ultimaCliente so com o que a lista mostra. ETag: se nada
// mudou, responde 304 sem corpo e a tela nem re-renderiza.
const TIPOS_NAO_CONVERSACIONAIS = new Set(['system', 'unsupported', 'unknown', 'reaction', 'request_welcome']);
function resumoMensagemLista(m) {
  if (!m) return null;
  return { de: m.de, texto: String(m.texto || '').slice(0, 160),
    tipo: m.tipo || null, ts: m.ts, status: m.status || null };
}
app.get('/api/conversas', async (req, res) => {
  await garantirVistasAguardando();
  await garantirFichas();
  const agora = Date.now();
  if (agora - cacheConversas.ts > 1500) {
    // Fechadas do servidor entram na conta unica de aguardando; se a
    // leitura falhar, mapa vazio (a tela ainda aplica o cache local).
    const [fechadasLista, arquivadasLista] = await Promise.all([
      mapaFechadasRelatorio().catch(() => ({})),
      mapaArquivadasRelatorio().catch(() => ({}))]);
    const lista = [...conversas.values()].map(c => {
      let operador = null, qtdCliente = 0, naoLidas = 0;
      let ultima = null, ultimaCliente = null, ultimaClienteTs = null;
      let ultimaConversacional = null;
      // Notificacao PC: 'order' e mensagem de verdade (conta e avisa);
      // reacao/aviso do sistema nao avisam nem silenciam o lote inteiro.
      let qtdClienteNotificavel = 0, ultimaClienteNotificavel = null;
      let ultimoAtendimentoTs = null;
      const vistoBrutoLista = vistasAguardando.get(c.telefone) || 0;
      const vistoAteTs = vistoBrutoLista > agora + 5 * 60 * 1000 ? 0 : vistoBrutoLista;
      // Uma passada so, sem ordenar cada conversa a cada reconstrucao
      // da lista (historico grande = polling pesado). "Ultima" e pela
      // ordem real (ts, seq), nao pela de chegada: webhook fora de
      // ordem nao troca quem e a ultima mensagem.
      const maisRecente = (a, b) => !a ||
        (Number(b.ts) || 0) > (Number(a.ts) || 0) ||
        ((Number(b.ts) || 0) === (Number(a.ts) || 0) &&
         (Number(b.seq) || 0) >= (Number(a.seq) || 0));
      let ultimaEu = null;
      for (const m of c.mensagens) {
        if (maisRecente(ultima, m)) ultima = m;
        // Evento nao conversacional (sistema, nao suportado, reacao,
        // boas-vindas pedidas) nao conta como nao lida, nao renova a
        // janela de 24h e nao faz a conversa subir na lista.
        if (TIPOS_NAO_CONVERSACIONAIS.has(m.tipo)) continue;
        if (maisRecente(ultimaConversacional, m)) ultimaConversacional = m;
        if (m.de === 'cliente') {
          qtdCliente++;
          if (maisRecente(ultimaCliente, m)) {
            ultimaCliente = m; ultimaClienteTs = m.ts;
            ultimaClienteNotificavel = m;
          }
          qtdClienteNotificavel++;
          if (m.ts > vistoAteTs) naoLidas++;
        }
        if (m.de === 'eu') {
          if (maisRecente(ultimaEu, m)) {
            ultimaEu = m;
            operador = (!m.operador || m.operador === 'Enzo') ? 'Guaraci Mariano' : m.operador;
          }
          if (ehRespostaAtendimento(m) &&
              (ultimoAtendimentoTs === null || m.ts > ultimoAtendimentoTs))
            ultimoAtendimentoTs = m.ts;
        }
      }
      const fechada = !!(fechadasLista[c.telefone] && fechadasLista[c.telefone].fechada);
      const arquivada = !!arquivadasLista[c.telefone];
      const fichaLista = fichasContatos.get(c.telefone);
      return { telefone: c.telefone,
        nome: (fichaLista && fichaLista.nome) || cacheNomesSalvos.get(c.telefone) || c.nome,
        ultima: resumoMensagemLista(ultimaConversacional || ultima),
        ordenacaoTs: ultimaConversacional ? ultimaConversacional.ts : 0,
        ultimaCliente: resumoMensagemLista(ultimaCliente), ultimaClienteTs,
        ultimaClienteNotificavel: resumoMensagemLista(ultimaClienteNotificavel),
        ultimoAtendimentoTs: ultimoAtendimentoTs,
        aguardando: conversaAguardandoServidor(ultimaClienteTs, ultimoAtendimentoTs, vistoAteTs, fechada, arquivada),
        arquivada: arquivada,
        qtdCliente, qtdClienteNotificavel, naoLidas, operador, vistoAteTs };
    });
    lista.sort((a, b) => (b.ordenacaoTs || 0) - (a.ordenacaoTs || 0));
    const json = JSON.stringify(lista);
    cacheConversas = { ts: agora, json, gz: null,
      etag: '"' + crypto.createHash('sha1').update(json).digest('hex') + '"' };
  }
  res.set('ETag', cacheConversas.etag);
  if (req.headers['if-none-match'] === cacheConversas.etag)
    return res.status(304).end();
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Vary', 'Accept-Encoding');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    if (!cacheConversas.gz) cacheConversas.gz = require('zlib').gzipSync(cacheConversas.json);
    res.set('Content-Encoding', 'gzip');
    return res.send(cacheConversas.gz);
  }
  res.send(cacheConversas.json);
});
app.get('/api/conversas/:telefone', async (req, res) => {
  await garantirVistasAguardando();
  const conversa = conversas.get(req.params.telefone) ||
    { telefone: req.params.telefone, nome: req.params.telefone, mensagens: [] };
  conversa.mensagens.forEach(garantirSeqMensagem);
  const ordenadas = ordenarMensagens(conversa.mensagens);
  // Paginacao do historico: ?limite=200 devolve so as ultimas 200.
  // Pagina anterior pelo CURSOR (ts+id): ?cursor=<ts>:<seq> ou
  // ?antes=<ts>&antesId=<seq> devolve as anteriores aquela mensagem,
  // sem pular nem repetir quem caiu no mesmo segundo. A resposta traz
  // proximoCursor (cursorAnterior, mesmo valor) pra pedir a proxima.
  // Compatibilidade: ?antes=<ts> sozinho continua como antes (ts menor),
  // e sem limite devolve tudo, como os outros usos (funil etc) esperam.
  const limite = Math.min(500, Math.max(0, Number(req.query.limite) || 0));
  if (limite) {
    let cursorTs = 0, cursorId = null;
    const cursorBruto = String(req.query.cursor || '');
    const achadoCursor = cursorBruto.match(/^(\d+):(\d+)$/);
    if (achadoCursor) { cursorTs = Number(achadoCursor[1]); cursorId = Number(achadoCursor[2]); }
    else if (req.query.antes) {
      cursorTs = Number(req.query.antes) || 0;
      if (req.query.antesId) cursorId = Number(req.query.antesId);
    }
    const base = !cursorTs ? ordenadas
      : cursorId === null || !Number.isFinite(cursorId)
        ? ordenadas.filter(m => Number(m.ts) < cursorTs)
        : ordenadas.filter(m => Number(m.ts) < cursorTs ||
            (Number(m.ts) === cursorTs && Number(m.seq) < cursorId));
    const pagina = base.slice(-limite);
    const primeira = pagina[0] || null;
    const proximoCursor = base.length > pagina.length && primeira
      ? String(Number(primeira.ts) || 0) + ':' + String(Number(primeira.seq) || 0) : null;
    const objeto = { telefone: conversa.telefone, nome: conversa.nome, mensagens: pagina,
      totalMensagens: conversa.mensagens.length, temMais: base.length > pagina.length,
      proximoCursor: proximoCursor, cursorAnterior: proximoCursor,
      vistoAteTs: vistasAguardando.get(req.params.telefone) || 0 };
    // ETag da pagina: polling de 3s sem mudanca vira 304 sem corpo
    // (antes baixava as 200 mensagens inteiras a cada 3s).
    const jsonConversa = JSON.stringify(objeto);
    const etagConversa = '"' + crypto.createHash('sha1').update(jsonConversa).digest('hex') + '"';
    res.set('ETag', etagConversa);
    res.set('Cache-Control', 'no-cache');
    if (req.headers['if-none-match'] === etagConversa)
      return res.status(304).end();
    res.set('Content-Type', 'application/json; charset=utf-8');
    return res.send(jsonConversa);
  }
  res.json(Object.assign({}, conversa, { mensagens: ordenadas,
    totalMensagens: conversa.mensagens.length,
    vistoAteTs: vistasAguardando.get(req.params.telefone) || 0 }));
});
// Abriu a conversa: registra no servidor ate qual mensagem do cliente ele
// ja viu, pra ela sair do "aguardando" no notebook e no celular igual.
// Aceita uma conversa ou um lote (sincronizacao do que ja foi aberto
// neste aparelho antes desta versao). Nao envia mensagem nenhuma.
app.post('/api/conversa-vista', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado' });
  try {
    await garantirVistasAguardando();
    const corpo = req.body || {};
    const itens = Array.isArray(corpo.vistas) ? corpo.vistas.slice(0, 500)
      : [{ telefone: corpo.telefone, vistoAteTs: corpo.vistoAteTs }];
    const vistas = {};
    for (const item of itens) {
      if (!item) continue;
      const tel = String(item.telefone || '').replace(/\D/g, '');
      if (tel) vistas[tel] = await registrarVistaAguardando(tel, item.vistoAteTs);
    }
    res.json({ ok: true, vistas: vistas });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
// (enviarWhats unica definida no topo do arquivo)
async function subirMidia(buffer, tipoMime, nomeArquivo) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp'); form.append('type', tipoMime);
  form.append('file', new Blob([buffer], { type: tipoMime }), nomeArquivo);
  const up = await fetchMeta('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/media', { method: 'POST', headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN }, body: form }, 60000);
  const dados = await up.json().catch(() => ({}));
  if (!up.ok) {
    const e = dados.error || {};
    const erro = new Error(traduzirErroMeta(e.code, e.message || 'erro ao subir o arquivo'));
    erro.codigoMeta = e.code;
    throw erro;
  }
  return dados.id;
}
// ===== ASSINATURA AUTOMATICA =====
// Mensagem de texto que o operador digita e envia manualmente sai assinada:
//   Guaraci | Vivaz:
//   <texto>
// Sem negrito (era o negrito que deixava a assinatura grande no WhatsApp
// do cliente, onde nao existe tamanho de fonte). Nome curto a pedido do
// Guaraci; se o banco ainda tiver o padrao antigo 'Guaraci Mariano | Vivaz'
// (nao editado por ele), migra sozinho pro curto. Nome editado e respeitado.
// Nasce LIGADA com esse nome; interruptor e nome editavel em Configuracoes,
// guardados na tabela config (chave 'assinatura'). NAO assina modelo/
// template, campanha nem robo (eles nao passam por aqui). Midia com legenda
// (foto/video) assina a legenda; midia sem legenda e documento, nao.
// Se ele ja comecar a mensagem com a assinatura, nao duplica.
let assinaturaConfig = { ligada: true, nome: 'Guaraci | Vivaz' };
let promessaAssinatura = null;
let assinaturaCarregada = false;
let assinaturaErroCarga = '';
function garantirAssinatura() {
  if (!promessaAssinatura) {
    promessaAssinatura = (async () => {
      if (!banco) { assinaturaCarregada = true; return assinaturaConfig; }
      await garantirTabelaConfig();
      const r = await banco.query("SELECT valor FROM config WHERE chave = 'assinatura'");
      if (r.rows.length) {
        try {
          const salvo = JSON.parse(r.rows[0].valor);
          const nomeSalvo = String(salvo.nome || '').trim().slice(0, 80);
          assinaturaConfig = {
            ligada: salvo.ligada !== false,
            nome: (!nomeSalvo || nomeSalvo === 'Guaraci Mariano | Vivaz') ? 'Guaraci | Vivaz' : nomeSalvo
          };
          if (nomeSalvo === 'Guaraci Mariano | Vivaz') {
            // migra o padrao antigo pro nome curto e ja grava
            await banco.query("INSERT INTO config (chave, valor) VALUES ('assinatura',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1",
              [JSON.stringify(assinaturaConfig)]);
          }
        } catch (e) { console.log('assinatura salva ilegivel no banco, usando padrao', e.message); }
      }
      assinaturaCarregada = true;
      assinaturaErroCarga = '';
      return assinaturaConfig;
    })().catch(e => { promessaAssinatura = null; assinaturaCarregada = false; assinaturaErroCarga = e.message; console.log('erro carregando assinatura (vai tentar de novo na proxima leitura)', e.message); return assinaturaConfig; });
  }
  return promessaAssinatura;
}
garantirAssinatura();
function aplicarAssinatura(texto) {
  const original = String(texto == null ? '' : texto);
  // Banco ainda nao respondeu na subida: NAO assina com o padrao (a
  // config salva pode ser outra/desligada). Sem assinatura ate carregar.
  if (banco && !assinaturaCarregada) return original;
  const nome = String(assinaturaConfig.nome || '').trim();
  if (!assinaturaConfig.ligada || !nome || !original.trim()) return original;
  const comeco = original.trimStart().toLowerCase();
  const nomes = [nome, 'Guaraci | Vivaz', 'Guaraci Mariano | Vivaz'];
  for (const n of nomes) {
    if (comeco.startsWith(('*' + n + ':*').toLowerCase()) ||
        comeco.startsWith((n + ':').toLowerCase())) return original;
  }
  return nome + ':\n' + original;
}
app.get('/api/assinatura', async (req, res) => {
  await garantirAssinatura();
  res.json({ ligada: assinaturaConfig.ligada, nome: assinaturaConfig.nome, semBanco: !banco,
    erroCarga: assinaturaErroCarga || null });
});
app.post('/api/assinatura', async (req, res) => {
  if (req.operador !== 'Guaraci Mariano')
    return res.status(403).json({ erro: 'Só o Guaraci pode mudar a assinatura.' });
  const nome = String((req.body && req.body.nome) || '')
    .replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, 80);
  if (!nome) return res.status(400).json({ erro: 'Escreve o nome da assinatura.' });
  const nova = { ligada: !!(req.body && req.body.ligada), nome: nome };
  if (banco) {
    // Grava no banco ANTES de valer na memoria. Se falhar, mostra o erro
    // e a assinatura continua a anterior (nunca "salva" na tela e volta
    // ao padrao no restart).
    try {
      await garantirTabelaConfig();
      await banco.query("INSERT INTO config (chave, valor) VALUES ('assinatura',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1",
        [JSON.stringify(nova)]);
    } catch (e) {
      console.log('erro salvando assinatura', e.message);
      return res.status(500).json({ erro: 'Não consegui salvar a assinatura no banco agora (' +
        e.message + '). Ela continua como estava: ' + assinaturaConfig.nome +
        '. Tenta de novo daqui a pouco.' });
    }
  }
  assinaturaConfig = nova;
  assinaturaCarregada = true;
  assinaturaErroCarga = '';
  promessaAssinatura = Promise.resolve(assinaturaConfig);
  res.json({ ok: true, ligada: assinaturaConfig.ligada, nome: assinaturaConfig.nome, semBanco: !banco });
});

// ===== BACKUP DO BANCO =====
// Exporta todas as tabelas do painel num JSON unico (sem segredos: chave
// privada VAPID, tokens e senhas sao mascarados e nunca vao no arquivo).
// Backup automatico diario guardado na tabela backups (ultimos 7), mais
// download manual pra guardar fora do Neon. Restaurar exige digitar
// RESTAURAR, e transacional e gera backup do estado atual antes.
// So o Guaraci (login do painel) acessa qualquer rota daqui.
const zlibBackup = require('zlib');
const MARCA_SEGREDO_BACKUP = '[REMOVIDO DO BACKUP - segredo]';
const PADRAO_SEGREDO_BACKUP = /token|secret|senha|password|private|privada|api[_-]?key|auth|p256dh|^endpoint$/i;
let gerandoBackup = false;
function soGuaraciBackup(req, res) {
  if (req.operador !== 'Guaraci Mariano' && operadorDoPedido(req) !== 'Guaraci Mariano') {
    res.status(403).json({ erro: 'Só o Guaraci pode mexer nos backups.' });
    return false;
  }
  return true;
}
function nomeSeguroBackup(nome) { return /^[a-z_][a-z0-9_]*$/.test(String(nome || '')); }
function partesSPBackup(ts) {
  const p = {};
  for (const parte of new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(ts)))
    p[parte.type] = parte.value;
  return p;
}
function nomeArquivoBackup(ts) {
  const p = partesSPBackup(ts);
  return 'backup-painel-' + p.year + '-' + p.month + '-' + p.day + '-' + p.hour + p.minute + '.json';
}
let promessaTabelaBackups = null;
function garantirTabelaBackups() {
  if (!promessaTabelaBackups) {
    promessaTabelaBackups = banco.query('CREATE TABLE IF NOT EXISTS backups (id SERIAL PRIMARY KEY, nome TEXT, tipo TEXT, criado_em BIGINT, tamanho INT, conteudo TEXT)')
      .then(() => true)
      .catch(e => { promessaTabelaBackups = null; throw e; });
  }
  return promessaTabelaBackups;
}
// Integridade: checksum das tabelas + contagens conferem com as linhas.
// Backup antigo sem checksum continua aceito (com aviso no relatorio).
function checksumBackup(tabelas) {
  return crypto.createHash('sha256').update(JSON.stringify(tabelas)).digest('hex');
}
// Lote A: checksum v2 cobre tabelas + contagens + data de geracao
// (mexer na contagem pra "bater" com arquivo adulterado nao passa).
function checksumBackupV2(backup) {
  return crypto.createHash('sha256').update(JSON.stringify({
    tabelas: backup.tabelas, contagens: backup.contagens || {},
    geradoEmTs: backup.geradoEmTs || null })).digest('hex');
}
function validarIntegridadeBackup(backup) {
  if (!backup || backup.formato !== 'backup-painel-guaraci' ||
      !backup.tabelas || typeof backup.tabelas !== 'object' || Array.isArray(backup.tabelas))
    return 'Esse arquivo não é um backup do painel.';
  for (const [nome, info] of Object.entries(backup.tabelas)) {
    if (!info || typeof info !== 'object' || !Array.isArray(info.linhas))
      return 'Backup corrompido: tabela ' + nome + ' sem lista de linhas.';
    if (backup.contagens && backup.contagens[nome] !== undefined &&
        Number(backup.contagens[nome]) !== info.linhas.length)
      return 'Backup corrompido: contagem da tabela ' + nome + ' não bate com as linhas do arquivo.';
    for (const linha of info.linhas)
      if (!linha || typeof linha !== 'object' || Array.isArray(linha))
        return 'Backup corrompido: linha inválida na tabela ' + nome + '.';
  }
  if (backup.checksum && !/^[a-f0-9]{64}$/i.test(String(backup.checksum)))
    return 'Backup corrompido: a soma de verificação está em formato inválido. Não restaurei/baixei esse arquivo.';
  if (backup.checksum && backup.checksum !== checksumBackup(backup.tabelas))
    return 'Backup corrompido: a soma de verificação não bate. Não restaurei/baixei esse arquivo.';
  if (backup.checksumV2 && backup.checksumV2 !== checksumBackupV2(backup))
    return 'Backup corrompido: a soma de verificação (v2) não bate. Não restaurei/baixei esse arquivo.';
  return null;
}
// INSERT em lote da restauracao: agrupa linhas com as mesmas colunas
// (400 por vez, respeitando o teto de parametros do Postgres) em vez
// de uma consulta por linha (historico grande = restauracao lenta).
function montarLotesInsertBackup(nome, preparadas) {
  const grupos = new Map();
  for (const item of preparadas) {
    const chave = item.colunas.join(',');
    if (!grupos.has(chave)) grupos.set(chave, { colunas: item.colunas, linhas: [] });
    grupos.get(chave).linhas.push(item.valores);
  }
  const lotes = [];
  for (const grupo of grupos.values()) {
    const porLote = Math.max(1, Math.min(400,
      Math.floor(60000 / Math.max(1, grupo.colunas.length))));
    for (let i = 0; i < grupo.linhas.length; i += porLote) {
      const fatia = grupo.linhas.slice(i, i + porLote);
      const lugares = [], valores = [];
      fatia.forEach((linha, j) => {
        lugares.push('(' + linha.map((_, k) =>
          '$' + (j * grupo.colunas.length + k + 1)).join(',') + ')');
        valores.push(...linha);
      });
      lotes.push({
        sql: 'INSERT INTO "' + nome + '" (' +
          grupo.colunas.map(c => '"' + c + '"').join(',') + ') VALUES ' +
          lugares.join(','),
        valores: valores
      });
    }
  }
  return lotes;
}
function queryLongaBackup(cliente, texto, params) {
  // Backup/restauracao podem passar do timeout normal do banco.
  return cliente.query({ text: texto, values: params || [], query_timeout: 10 * 60 * 1000 });
}
function mascararLinhaBackup(tabela, linha, avisos) {
  const copia = Object.assign({}, linha);
  for (const coluna of Object.keys(copia)) {
    const chaveConfig = (tabela === 'config' || tabela === 'push_config' || tabela === 'robo_config') &&
      coluna === 'valor' && PADRAO_SEGREDO_BACKUP.test(String(copia.chave || ''));
    const colunaSegredo = PADRAO_SEGREDO_BACKUP.test(coluna) && coluna !== 'wamid';
    if ((chaveConfig || colunaSegredo) && copia[coluna] != null && copia[coluna] !== '') {
      copia[coluna] = MARCA_SEGREDO_BACKUP;
      avisos.add(tabela + '.' + coluna + ' mascarado por seguranca (segredo nao vai no arquivo)');
    }
  }
  return copia;
}
async function gerarBackup(origem) {
  if (!banco) throw new Error('Sem banco de dados conectado: nao ha o que exportar.');
  const avisos = new Set();
  const tabelas = {}, contagens = {};
  // Snapshot consistente: todas as tabelas lidas na mesma transacao
  // somente-leitura, sem misturar estados de momentos diferentes.
  const cliente = await banco.connect();
  try {
    await queryLongaBackup(cliente, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await queryLongaBackup(cliente, "SET LOCAL statement_timeout = '10min'");
    const lista = await queryLongaBackup(cliente, "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'backups' ORDER BY table_name");
    for (const item of lista.rows) {
      const nome = item.table_name;
      if (!nomeSeguroBackup(nome)) continue;
      const cols = await queryLongaBackup(cliente, "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", [nome]);
      const dados = await queryLongaBackup(cliente, 'SELECT * FROM "' + nome + '"');
      tabelas[nome] = {
        colunas: cols.rows.map(c => c.column_name),
        linhas: dados.rows.map(l => mascararLinhaBackup(nome, l, avisos))
      };
      contagens[nome] = dados.rows.length;
    }
    await queryLongaBackup(cliente, 'COMMIT');
  } catch (e) {
    try { await queryLongaBackup(cliente, 'ROLLBACK'); } catch (e2) {}
    throw e;
  } finally { cliente.release(); }
  const agora = Date.now();
  const backup = {
    formato: 'backup-painel-guaraci', versaoFormato: 1,
    geradoEm: new Date(agora).toISOString(), geradoEmTs: agora,
    versaoPainel: VERSAO_PAINEL, origem: origem || 'manual',
    contagens: contagens, tabelas: tabelas,
    avisos: [...avisos, 'Segredos (tokens, senhas, chave privada, endpoint de push) nunca vao neste arquivo. Ao restaurar, os segredos atuais do servidor sao mantidos.']
  };
  backup.checksum = checksumBackup(tabelas);
  backup.checksumV2 = checksumBackupV2(backup);
  const problema = validarIntegridadeBackup(backup);
  if (problema) throw new Error(problema);
  return backup;
}
async function guardarBackup(tipo, backup) {
  await garantirTabelaBackups();
  const texto = JSON.stringify(backup);
  const conteudo = zlibBackup.gzipSync(Buffer.from(texto, 'utf8')).toString('base64');
  const nome = nomeArquivoBackup(backup.geradoEmTs);
  const r = await banco.query('INSERT INTO backups (nome, tipo, criado_em, tamanho, conteudo) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [nome, tipo, backup.geradoEmTs, Buffer.byteLength(texto, 'utf8'), conteudo]);
  const manter = tipo === 'automatico' ? 7 : 3;
  await banco.query('DELETE FROM backups WHERE tipo = $1 AND id NOT IN (SELECT id FROM backups WHERE tipo = $1 ORDER BY criado_em DESC, id DESC LIMIT $2)', [tipo, manter]);
  return { id: r.rows[0] && r.rows[0].id, nome: nome, tipo: tipo, criadoEm: backup.geradoEmTs, tamanho: Buffer.byteLength(texto, 'utf8') };
}
async function verificarBackupAutomatico(agora) {
  if (!banco || gerandoBackup || restaurandoBackup) return false;
  const ts = agora || Date.now();
  const p = partesSPBackup(ts);
  if (Number(p.hour) < 3) return false; // madrugada; se dormiu, gera na primeira subida depois das 3h
  gerandoBackup = true;
  try {
    await garantirTabelaBackups();
    const r = await banco.query("SELECT criado_em FROM backups WHERE tipo = 'automatico' ORDER BY criado_em DESC LIMIT 1");
    if (r.rows.length) {
      const ultimo = partesSPBackup(Number(r.rows[0].criado_em));
      if (ultimo.year === p.year && ultimo.month === p.month && ultimo.day === p.day) return false;
    }
    const backup = await gerarBackup('automatico');
    await guardarBackup('automatico', backup);
    console.log('backup automatico gerado:', nomeArquivoBackup(backup.geradoEmTs));
    return true;
  } catch (e) {
    console.log('erro no backup automatico', e.message);
    return false;
  } finally { gerandoBackup = false; }
}
setTimeout(() => { verificarBackupAutomatico(); }, 15000).unref?.();
setInterval(() => { verificarBackupAutomatico(); }, 60 * 60 * 1000).unref?.();
async function registrarDownloadBackup() {
  try {
    await garantirTabelaConfig();
    await banco.query("INSERT INTO config (chave, valor) VALUES ('backupUltimoDownloadTs',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1",
      [String(Date.now())]);
  } catch (e) { console.log('erro registrando download de backup', e.message); }
}
app.get('/api/backup', async (req, res) => {
  if (!soGuaraciBackup(req, res)) return;
  if (!banco) return res.json({ semBanco: true, backups: [], ultimoAutomatico: null, ultimoDownload: null });
  try {
    await garantirTabelaBackups();
    const r = await banco.query('SELECT id, nome, tipo, criado_em, tamanho FROM backups ORDER BY criado_em DESC, id DESC LIMIT 30');
    const backups = r.rows.map(l => ({ id: l.id, nome: l.nome, tipo: l.tipo, criadoEm: Number(l.criado_em), tamanho: Number(l.tamanho) }));
    let ultimoDownload = null;
    try {
      const rd = await banco.query("SELECT valor FROM config WHERE chave = 'backupUltimoDownloadTs'");
      if (rd.rows.length) ultimoDownload = Number(rd.rows[0].valor) || null;
    } catch (e) {}
    res.json({ semBanco: false, backups: backups,
      ultimoAutomatico: backups.find(b => b.tipo === 'automatico') || null,
      ultimoDownload: ultimoDownload,
      avisoExterno: 'O backup automático fica no mesmo banco (Neon). Se o banco for perdido, ele vai junto: só o arquivo baixado e guardado fora do painel protege de verdade.' });
  } catch (e) { res.status(400).json({ erro: 'Não consegui listar os backups: ' + e.message }); }
});
// Baixar backup: gerar e caro (le todas as tabelas) e guardar/registrar
// e escrita, entao a acao de verdade e POST (a tela usa POST, com a
// protecao CSRF de origem). O GET antigo continua funcionando pra tela
// em cache, mas sem escrever nada: serve a copia gerada ha pouco
// (cache de 2 min) ou gera uma vez em modo somente-leitura e cacheia;
// clique repetido/prefetch nao regenera nem grava de novo.
let cacheBackupManual = null; // { ts, nome, texto }
const CACHE_BACKUP_MANUAL_MS = 2 * 60 * 1000;
function enviarArquivoBackup(res, nome, texto) {
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="' + nome + '"');
  res.set('Cache-Control', 'no-store');
  res.send(texto);
}
async function baixarBackupManual(req, res, gerarNovo) {
  if (!soGuaraciBackup(req, res)) return;
  if (!gerarNovo && cacheBackupManual &&
      Date.now() - cacheBackupManual.ts < CACHE_BACKUP_MANUAL_MS)
    return enviarArquivoBackup(res, cacheBackupManual.nome, cacheBackupManual.texto);
  if (restaurandoBackup || gerandoBackup)
    return res.status(409).json({ erro: 'Já tem um backup/restauração em andamento. Espera terminar e tenta de novo.' });
  gerandoBackup = true;
  try {
    const backup = await gerarBackup('manual');
    const texto = JSON.stringify(backup, null, 2);
    const nome = nomeArquivoBackup(backup.geradoEmTs);
    cacheBackupManual = { ts: Date.now(), nome: nome, texto: texto };
    if (gerarNovo) {
      try { await guardarBackup('manual', backup); } catch (e) { console.log('erro guardando copia do backup manual', e.message); }
      await registrarDownloadBackup();
    }
    enviarArquivoBackup(res, nome, texto);
  } catch (e) { res.status(400).json({ erro: 'Não consegui gerar o backup: ' + e.message }); }
  finally { gerandoBackup = false; }
}
app.post('/api/backup/baixar', (req, res) => baixarBackupManual(req, res, true));
app.get('/api/backup/baixar', (req, res) => baixarBackupManual(req, res, false));
async function baixarBackupGuardadoRota(req, res, registrar) {
  if (!soGuaraciBackup(req, res)) return;
  try {
    await garantirTabelaBackups();
    const r = await banco.query('SELECT nome, conteudo FROM backups WHERE id = $1', [Number(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ erro: 'Backup não encontrado.' });
    const texto = zlibBackup.gunzipSync(Buffer.from(r.rows[0].conteudo, 'base64'),
      { maxOutputLength: 512 * 1024 * 1024 }).toString('utf8');
    // Integridade antes de entregar: arquivo corrompido nao baixa como
    // se estivesse bom.
    let backupGuardado;
    try { backupGuardado = JSON.parse(texto); }
    catch (e) { return res.status(400).json({ erro: 'Esse backup guardado está corrompido (não é JSON válido). Baixa um backup novo.' }); }
    const problemaGuardado = validarIntegridadeBackup(backupGuardado);
    if (problemaGuardado) return res.status(400).json({ erro: problemaGuardado });
    // GET so le (nao registra download); quem registra e o POST da tela.
    if (registrar) await registrarDownloadBackup();
    enviarArquivoBackup(res,
      String(r.rows[0].nome || 'backup-painel.json').replace(/[^a-zA-Z0-9._-]/g, ''), texto);
  } catch (e) { res.status(400).json({ erro: 'Não consegui baixar esse backup: ' + e.message }); }
}
app.post('/api/backup/:id/baixar', (req, res) => baixarBackupGuardadoRota(req, res, true));
app.get('/api/backup/:id/baixar', (req, res) => baixarBackupGuardadoRota(req, res, false));
app.post('/api/backup/:id/excluir', async (req, res) => {
  if (!soGuaraciBackup(req, res)) return;
  if (restaurandoBackup)
    return res.status(409).json({ erro: 'Restauração em andamento. Espera terminar.' });
  try {
    await garantirTabelaBackups();
    await banco.query('DELETE FROM backups WHERE id = $1', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ erro: 'Não consegui excluir: ' + e.message }); }
});
// Chave primaria conhecida de cada tabela do painel: tabela criada na
// restauracao (banco novo) nasce COM PK, senao todo ON CONFLICT do
// painel quebra depois. mensagens.id e serial de verdade.
const PK_BACKUP = {
  config: 'chave', push_config: 'chave', robo_config: 'chave',
  lista_negra: 'telefone', nomes_salvos: 'telefone',
  etiquetas_conversas: 'telefone', conversas_vistas: 'telefone',
  contatos_ficha: 'telefone', robo_conversas: 'telefone',
  campanhas_optout: 'telefone', push_subs: 'endpoint',
  robo_processadas: 'id', campanhas: 'id',
  campanha_destinatarios: 'id', mensagens: 'id',
  biblioteca_audio: 'arquivo'
};
// Push NUNCA e restaurado do arquivo: endpoint/chaves sao segredo e vem
// mascarados no backup, entao restaurar push_subs/push_config so
// apagava as inscricoes e trocava a chave VAPID. As tabelas atuais sao
// preservadas como estao (criadas se nao existirem, pra push seguir).
const TABELAS_PRESERVADAS_RESTAURAR = new Set(['push_subs', 'push_config']);
async function restaurarBackup(backup) {
  const problema = validarIntegridadeBackup(backup);
  if (problema) throw new Error(problema);
  const cliente = await banco.connect();
  let commitFeito = false;
  try {
    await queryLongaBackup(cliente, 'BEGIN');
    await queryLongaBackup(cliente, "SET LOCAL statement_timeout = '10min'");
    const existentes = await queryLongaBackup(cliente, "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'backups'");
    const permitidas = new Set(existentes.rows.map(l => l.table_name).filter(nomeSeguroBackup));
    const criadas = [], ignoradas = [], avisosRestauracao = [];
    // Tabelas que o painel precisa mesmo se o backup for antigo/sem elas:
    // criadas com chave primaria, sem apagar nada que ja exista.
    await queryLongaBackup(cliente, 'CREATE TABLE IF NOT EXISTS push_config (chave TEXT PRIMARY KEY, valor TEXT)');
    await queryLongaBackup(cliente, 'CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT, auth TEXT, operador TEXT, criado_em BIGINT)');
    await queryLongaBackup(cliente, 'CREATE TABLE IF NOT EXISTS biblioteca_audio (arquivo TEXT PRIMARY KEY, versao TEXT, sha256 TEXT, conteudo TEXT, guardado_em BIGINT)');
    await queryLongaBackup(cliente, 'CREATE TABLE IF NOT EXISTS envios_idempotentes (telefone TEXT, id_local TEXT, estado TEXT, wamid TEXT, erro TEXT, ts BIGINT, atualizado_em BIGINT, PRIMARY KEY (telefone, id_local))');
    for (const nome of ['push_config', 'push_subs', 'biblioteca_audio'])
      if (!permitidas.has(nome)) { permitidas.add(nome); criadas.push(nome); }
    const tipoInferido = (nome, coluna, linhas) => {
      if (nome === 'mensagens' && coluna === 'id') return 'BIGSERIAL PRIMARY KEY';
      if (PK_BACKUP[nome] === coluna) {
        for (const l of linhas) {
          const v = l && l[coluna];
          if (v == null || v === MARCA_SEGREDO_BACKUP) continue;
          return (typeof v === 'number' ? 'BIGINT' : 'TEXT') + ' PRIMARY KEY';
        }
        return 'TEXT PRIMARY KEY';
      }
      if (coluna === 'id') return 'BIGINT';
      for (const l of linhas) {
        const v = l && l[coluna];
        if (v == null || v === MARCA_SEGREDO_BACKUP) continue;
        if (typeof v === 'boolean') return 'BOOLEAN';
        if (typeof v === 'number') return Number.isInteger(v) ? 'BIGINT' : 'DOUBLE PRECISION';
        return 'TEXT';
      }
      return 'TEXT';
    };
    for (const nome of Object.keys(backup.tabelas)) {
      if (!nomeSeguroBackup(nome) || nome === 'backups') { ignoradas.push(nome); continue; }
      if (TABELAS_PRESERVADAS_RESTAURAR.has(nome)) {
        avisosRestauracao.push(nome + ': mantida como esta no servidor (inscricoes/chave de push nao vem no arquivo e nao sao apagadas na restauracao)');
        continue;
      }
      const info = backup.tabelas[nome] || {};
      const linhas = Array.isArray(info.linhas) ? info.linhas : [];
      let colunasArquivo = (Array.isArray(info.colunas) ? info.colunas : []).filter(nomeSeguroBackup);
      if (!colunasArquivo.length && linhas.length)
        colunasArquivo = Object.keys(linhas[0] || {}).filter(nomeSeguroBackup);
      if (!colunasArquivo.length) { ignoradas.push(nome); continue; }
      if (!permitidas.has(nome)) {
        await queryLongaBackup(cliente, 'CREATE TABLE IF NOT EXISTS "' + nome + '" (' +
          colunasArquivo.map(c => '"' + c + '" ' + tipoInferido(nome, c, linhas)).join(', ') + ')');
        permitidas.add(nome);
        criadas.push(nome);
      } else {
        const cols = await queryLongaBackup(cliente, "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1", [nome]);
        const existentesCols = new Set(cols.rows.map(c => c.column_name));
        for (const c of colunasArquivo)
          if (!existentesCols.has(c))
            await queryLongaBackup(cliente, 'ALTER TABLE "' + nome + '" ADD COLUMN IF NOT EXISTS "' + c + '" ' + tipoInferido(nome, c, linhas).replace(' PRIMARY KEY', ''));
        // Tabela antiga criada sem PK (restauracao velha): poe a PK agora
        // pra ON CONFLICT voltar a funcionar. Se houver duplicado, a
        // transacao inteira volta atras e nada e restaurado pela metade.
        const pk = PK_BACKUP[nome];
        if (pk && (existentesCols.has(pk) || colunasArquivo.includes(pk))) {
          const temPk = await queryLongaBackup(cliente,
            "SELECT 1 FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'p'", ['"' + nome + '"']);
          if (!temPk.rows.length)
            await queryLongaBackup(cliente, 'ALTER TABLE "' + nome + '" ADD PRIMARY KEY ("' + pk + '")');
        }
      }
    }
    const segredosPreservados = {};
    for (const nome of ['config', 'robo_config']) {
      if (!permitidas.has(nome)) continue;
      const r = await queryLongaBackup(cliente, 'SELECT chave, valor FROM "' + nome + '"');
      segredosPreservados[nome] = r.rows.filter(l => PADRAO_SEGREDO_BACKUP.test(String(l.chave || '')));
    }
    const restauradas = {};
    for (const nome of Object.keys(backup.tabelas)) {
      if (!nomeSeguroBackup(nome) || !permitidas.has(nome)) continue;
      if (TABELAS_PRESERVADAS_RESTAURAR.has(nome)) continue; // sem DELETE: push atual fica
      const cols = await queryLongaBackup(cliente, "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position", [nome]);
      const colunasBanco = cols.rows.map(c => c.column_name).filter(nomeSeguroBackup);
      const linhas = Array.isArray(backup.tabelas[nome].linhas) ? backup.tabelas[nome].linhas : [];
      await queryLongaBackup(cliente, 'DELETE FROM "' + nome + '"');
      const preparadas = [];
      for (const linha of linhas) {
        if (!linha || typeof linha !== 'object') continue;
        if (Object.values(linha).includes(MARCA_SEGREDO_BACKUP) &&
            (nome === 'push_subs' || PADRAO_SEGREDO_BACKUP.test(String(linha.chave || '')))) continue;
        const colunas = colunasBanco.filter(c => Object.prototype.hasOwnProperty.call(linha, c));
        if (!colunas.length) continue;
        const valores = colunas.map(c => {
          const v = linha[c];
          if (v === MARCA_SEGREDO_BACKUP) return null;
          return v != null && typeof v === 'object' ? JSON.stringify(v) : v;
        });
        preparadas.push({ colunas: colunas, valores: valores });
      }
      for (const lote of montarLotesInsertBackup(nome, preparadas))
        await queryLongaBackup(cliente, lote.sql, lote.valores);
      const inseridas = preparadas.length;
      for (const segredo of (segredosPreservados[nome] || []))
        await queryLongaBackup(cliente, 'INSERT INTO "' + nome + '" (chave, valor) VALUES ($1,$2) ON CONFLICT (chave) DO UPDATE SET valor = $2', [segredo.chave, segredo.valor]);
      if (colunasBanco.includes('id'))
        await queryLongaBackup(cliente, "SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM \"" + nome + "\"), 1))", [nome]).catch(() => {});
      restauradas[nome] = inseridas;
    }
    await queryLongaBackup(cliente, 'COMMIT');
    commitFeito = true;
    const noArquivo = new Set(Object.keys(backup.tabelas));
    const noBancoSemBackup = [...permitidas].filter(n => !noArquivo.has(n));
    for (const nome of noBancoSemBackup)
      avisosRestauracao.push(nome + ': nao estava no arquivo de backup, mantida como esta no servidor (nada apagado)');
    for (const nome of ignoradas)
      avisosRestauracao.push(nome + ': tabela do arquivo ignorada (nome nao reconhecido/seguro), nada foi mexido nela');
    return { tabelas: restauradas, criadas: criadas, ignoradas: ignoradas,
      noBancoSemBackup: noBancoSemBackup, avisos: avisosRestauracao,
      pushPreservado: true,
      semChecksum: !backup.checksum };
  } catch (e) {
    if (!commitFeito) {
      try { await queryLongaBackup(cliente, 'ROLLBACK'); } catch (e2) {}
      throw e;
    }
    // Erro DEPOIS do COMMIT nao desfaz nada: quem chama precisa saber
    // que restaurou (nunca responder "nao restaurei" falso).
    e.restauracaoCommitada = true;
    throw e;
  } finally { cliente.release(); }
}
// Recarrega TODOS os caches a partir do banco restaurado. Sessao
// revogada NUNCA volta: a lista atual e mantida e mesclada com a do
// backup (uniao), nao apagada como antes.
async function recarregarCachesAposRestaurar() {
  conversas.clear(); mensagensPorWamid.clear();
  cacheConversas = { ts: 0, json: '', gz: null, etag: '' };
  vistasAguardando.clear(); promessaVistas = null;
  cacheModelos = { ts: 0, lista: [], tentativa: 0, pausaAte: 0, erro: '', falhas: 0, aguardarAte: 0 };
  promessaCacheModelos = null; avisoModelosMeta = null;
  cacheQualidade = { ts: 0, dados: null, tentativa: 0, pausaAte: 0, erro: '', falhas: 0, aguardarAte: 0 };
  promessaCacheQualidade = null;
  pausaMidiaMetaAte = 0; promessaPausaMidia = null;
  cacheMetaCargaFalhou.clear();
  fichasContatos.clear(); promessaFichas = null;
  cacheNomesSalvos.clear(); promessaNomesSalvos = null;
  for (const t of Object.keys(errosMeta)) delete errosMeta[t];
  historicoErros.length = 0;
  for (const t of Object.keys(leituras)) delete leituras[t];
  cacheUrlMidia.clear(); erroMidiaCache.clear(); buscaMidiaEmAndamento.clear();
  // Push foi preservado na restauracao: inscricoes e chave em memoria
  // continuam valendo; so marca pra reler/conferir no banco depois.
  pushDedup.clear();
  pushProntoPromise = null; pushBancoCarregado = false;
  // Revogadas: mantem as de agora e relê as do banco restaurado por cima.
  sessoesRevogadasCarregadas = false; promessaSessoesRevogadas = null;
  proximaTentativaSessoesRevogadas = 0;
  roboEstados.clear(); promessaRobo = null; roboBancoOk = false;
  roboConfigCarregada = false; roboConfigInvalida = false;
  roboConfig = JSON.parse(JSON.stringify(ROBO_CONFIG_PADRAO)); // nasce desligado ate reler
  roboListaNegraMemoria.clear(); roboIdsProcessados.clear();
  listaNegraSomenteMemoria.clear(); listaNegraMemoriaInfo.clear();
  cacheListaNegra.conjunto.clear(); cacheListaNegra.carregado = false;
  cacheListaNegra.ts = 0; promessaListaNegra = null;
  campanhasMem.clear(); campanhaPorWamid.clear(); optoutMem.clear();
  promessaCampanhas = null; campanhasBancoOk = false;
  assinaturaConfig = { ligada: true, nome: 'Guaraci | Vivaz' };
  promessaAssinatura = null; assinaturaCarregada = false;
  promessaTabelaConfig = null; promessaEtiquetasBanco = null;
  promessaEnviosIdempotentes = null;
  promessaColunasStatus = null; promessaTabelaBackups = null;
  const cargaOk = await carregarBanco();
  await Promise.allSettled([
    garantirVistasAguardando(), garantirCacheModelosPersistente(),
    garantirCacheQualidadePersistente(), garantirPausaMidiaPersistente(),
    garantirFichas(), garantirCampanhas(), garantirRobo(),
    garantirAssinatura(), garantirPush(), garantirSessoesRevogadas(),
    conjuntoListaNegra()
  ]);
  // Se a lista restaurada tinha revogacao que a memoria nao tinha, ela
  // ja entrou na mescla; grava a uniao pra nenhuma das duas se perder.
  if (sessoesRevogadasCarregadas) {
    sessoesRevogadasSujas = true;
    await persistirSessoesRevogadas().catch(e =>
      console.log('backup: erro gravando uniao de sessoes revogadas', e.message));
  }
  if (!cargaOk) throw new Error('nao consegui recarregar as mensagens do banco restaurado (' +
    (cargaBancoErro || 'erro de banco') + '); o webhook continua na fila e a carga tenta de novo sozinha');
}
// Lote A: foto do que NAO pode voltar atras numa restauracao: quem ja
// recebeu campanha (nao recebe de novo), quem pediu pra sair (opt-out
// e lista negra nunca desbloqueiam por backup velho) e campanha ativa
// criada depois do backup (continua retomavel).
function fotoCampanhasParaRestauracao() {
  const enviados = new Map();
  const ativas = [];
  for (const c of campanhasMem.values()) {
    if (['agendada', 'enviando', 'pausada'].includes(c.status))
      ativas.push(JSON.parse(JSON.stringify(c)));
    for (const d of c.destinatarios)
      if (['enviado', 'entregue', 'lido'].includes(d.status) || d.wamid)
        enviados.set(c.id + '|' + d.telefone, {
          status: ['enviado', 'entregue', 'lido'].includes(d.status) ? d.status : 'enviado',
          wamid: d.wamid || null, enviadoEm: d.enviadoEm || null,
          statusTs: d.statusTs || null, respondidoEm: d.respondidoEm || null });
  }
  return {
    enviados: enviados, ativas: ativas,
    optouts: new Map(optoutMem),
    listaNegra: new Set([...cacheListaNegra.conjunto,
      ...listaNegraSomenteMemoria, ...roboListaNegraMemoria])
  };
}
async function reaplicarFotoAposRestauracao(foto) {
  if (!foto) return;
  for (const [tel, registro] of foto.optouts) {
    if (optoutMem.has(tel)) continue;
    optoutMem.set(tel, registro);
    if (banco) {
      try {
        await banco.query(
          'INSERT INTO campanhas_optout (telefone, motivo, origem, ts) VALUES ($1,$2,$3,$4) ON CONFLICT (telefone) DO UPDATE SET motivo=$2, origem=$3, ts=$4',
          [tel, registro.motivo || '', registro.origem || 'preservado na restauracao', registro.ts || Date.now()]);
      } catch (e) { console.log('backup: opt-out preservado so em memoria', tel, e.message); }
    }
  }
  for (const tel of foto.listaNegra) {
    if (cacheListaNegra.conjunto.has(tel)) continue;
    cacheListaNegra.conjunto.add(tel);
    roboListaNegraMemoria.add(tel);
    marcarListaNegraMemoria(tel, 'preservado na restauração');
    try { await porListaNegra(tel, 'preservado na restauracao'); }
    catch (e) { console.log('backup: lista negra preservada so em memoria', tel, e.message); }
  }
  // Campanha ativa que nao estava no backup continua existindo.
  for (const c of foto.ativas) {
    if (campanhasMem.has(c.id)) continue;
    campanhasMem.set(c.id, c);
    for (const d of c.destinatarios)
      if (d.wamid) campanhaPorWamid.set(d.wamid, d);
    await salvarCampanhaSeguro(c);
    for (const d of c.destinatarios) await salvarDestinatarioSeguro(d);
    console.log('backup: campanha ativa preservada apos restauracao', c.id, c.status);
  }
  for (const c of campanhasMem.values()) {
    for (const d of c.destinatarios) {
      const f = foto.enviados.get(c.id + '|' + d.telefone);
      if (f && !['enviado', 'entregue', 'lido'].includes(d.status)) {
        d.status = f.status; d.wamid = f.wamid; d.enviadoEm = f.enviadoEm;
        d.statusTs = f.statusTs; d.respondidoEm = d.respondidoEm || f.respondidoEm;
        d.erro = null;
        if (d.wamid) campanhaPorWamid.set(d.wamid, d);
        await salvarDestinatarioSeguro(d);
      } else if (['cancelada', 'concluida'].includes(c.status) &&
                 ['pendente', 'enviando'].includes(d.status)) {
        // Estado coerente: campanha terminada sem pendente preso.
        d.status = 'cancelado'; d.statusTs = Date.now();
        await salvarDestinatarioSeguro(d);
      }
    }
  }
}
async function aguardarDrenagemRestauracao() {
  // Espera loop de campanha pausar, robo terminar o que comecou,
  // webhook ativo e escritas em andamento drenarem. Escrita nova ja
  // recebe 409 e webhook novo espera na fila.
  const inicio = Date.now();
  while (escritasAtivasPainel > 0 || webhooksAtivosPainel > 0 ||
         filaCampanhasRodando || roboProcessandoAtivos > 0) {
    if (Date.now() - inicio > 120000) {
      const e = new Error('Não consegui pausar tudo pra restaurar com segurança (algo ficou ocupado por mais de 2 minutos). Não restaurei nada; tenta de novo.');
      e.drenagemTimeout = true;
      throw e;
    }
    await new Promise(r => setTimeout(r, 25));
  }
}
app.post('/api/backup/restaurar', express.text({ type: 'text/plain', limit: '200mb' }), async (req, res) => {
  if (!soGuaraciBackup(req, res)) return;
  if (String(req.headers['x-confirmacao-restaurar'] || '') !== 'RESTAURAR')
    return res.status(400).json({ erro: 'Confirmação faltando: digita RESTAURAR pra continuar.' });
  if (!banco) return res.status(400).json({ erro: 'Sem banco de dados conectado.' });
  if (restaurandoBackup || gerandoBackup)
    return res.status(409).json({ erro: 'Já tem um backup/restauração em andamento. Espera terminar e tenta de novo.' });
  let backup;
  try { backup = JSON.parse(String(req.body || '')); }
  catch (e) { return res.status(400).json({ erro: 'Arquivo inválido: não consegui ler o backup.' }); }
  const problemaIntegridade = validarIntegridadeBackup(backup);
  if (problemaIntegridade) return res.status(400).json({ erro: problemaIntegridade });
  // Lote A: backup SEM soma de verificacao e SEM contagens nao tem
  // como provar integridade: exige confirmacao extra explicita, com
  // aviso forte, em vez de restaurar no escuro.
  const semProvaIntegridade = !backup.checksum && !backup.checksumV2 &&
    !(backup.contagens && Object.keys(backup.contagens).length);
  if (semProvaIntegridade &&
      String(req.headers['x-confirmacao-sem-checksum'] || '') !== 'RESTAURAR-SEM-CHECKSUM')
    return res.status(409).json({ semChecksum: true,
      erro: '⚠️ Esse backup NÃO tem soma de verificação nem contagens: não dá pra provar que o arquivo não foi alterado/corrompido. NÃO restaurei nada. Se você confia 100% nesse arquivo, confirma de novo com a confirmação extra (RESTAURAR-SEM-CHECKSUM).' });
  // Trava global SINCRONA: daqui em diante escrita nova recebe 409,
  // webhook espera na fila, loop de campanha pausa sem queimar
  // destinatario e o robo segura pra depois.
  restaurandoBackup = true;
  cargaInicialConcluida = false;
  let antes = null, resultadoRestauracao = null, foto = null;
  try {
    await aguardarDrenagemRestauracao();
    foto = fotoCampanhasParaRestauracao();
    antes = await gerarBackup('antes-de-restaurar');
    await guardarBackup('pre-restauracao', antes);
    resultadoRestauracao = await restaurarBackup(backup);
  } catch (e) {
    if (e.restauracaoCommitada) {
      // Commitou e algo falhou depois: restaurou SIM. Recarrega ainda
      // com a trava ligada, reaplica a foto e so entao libera.
      try {
        await recarregarCachesAposRestaurar();
        await reaplicarFotoAposRestauracao(foto);
      } catch (e2) { console.log('backup: erro recarregando pos-commit', e2.message); }
      restaurandoBackup = false;
      concluirCargaInicial(true);
      retomarRoboAposRestauracao();
      dispararFilaCampanhas();
      return res.json({ ok: true, aviso: 'O backup foi restaurado, mas deu um erro logo depois (' +
        e.message + '). Fecha e abre o painel pra conferir.' });
    }
    restaurandoBackup = false;
    concluirCargaInicial(true);
    retomarRoboAposRestauracao();
    dispararFilaCampanhas(); // campanha pausada pela trava retoma
    if (e.drenagemTimeout) return res.status(409).json({ erro: e.message });
    return res.status(400).json({ erro: 'Não restaurei nada (o banco ficou como estava): ' + e.message });
  }
  let avisoRecarga = '';
  try {
    await recarregarCachesAposRestaurar();
    await reaplicarFotoAposRestauracao(foto);
  } catch (e) {
    avisoRecarga = 'O backup foi restaurado, mas não consegui recarregar tudo na memória (' +
      e.message + '). Fecha e abre o painel; se algo parecer velho, reinicia o servidor.';
    console.log('backup: erro recarregando caches pos-restauracao', e.message);
  } finally {
    restaurandoBackup = false;
    // So libera o webhook se a recarga terminou de verdade; senao a
    // fila segura e a nova tentativa de carga libera quando der certo.
    if (cargaBancoOk) concluirCargaInicial(true);
    else cargaInicialConcluida = false;
  }
  // Campanha retomavel: so pendentes, sem reenviar pra quem ja recebeu.
  retomarRoboAposRestauracao();
  dispararFilaCampanhas();
  verificarAgendamentosCampanha();
  res.json({ ok: true, restauradas: resultadoRestauracao.tabelas,
    criadas: resultadoRestauracao.criadas,
    ignoradas: resultadoRestauracao.ignoradas,
    avisos: resultadoRestauracao.avisos || [],
    pushPreservado: true,
    noBancoSemBackup: resultadoRestauracao.noBancoSemBackup,
    semChecksum: resultadoRestauracao.semChecksum,
    aviso: avisoRecarga || (resultadoRestauracao.semChecksum
      ? '⚠️ Backup antigo, SEM soma de verificação: restaurei conferindo só formato e contagens. Confere conversas, lista negra e campanhas agora; se algo parecer errado, o backup de antes da restauração foi guardado.' : ''),
    backupAnterior: nomeArquivoBackup(antes.geradoEmTs) });
});
// ===== FIM BACKUP DO BANCO =====
app.post('/api/enviar', async (req, res) => {
  const telefoneEnvio = telefoneValidadoServidor(req.body && req.body.telefone);
  const textoEnvio = textoValidadoServidor(req.body && req.body.texto, 4096);
  if (!telefoneEnvio)
    return res.status(400).json({ erro: 'Telefone do cliente inválido. Confere o número com DDD.' });
  if (!textoEnvio)
    return res.status(400).json({ erro: 'Escreve a mensagem primeiro (máximo 4096 letras).' });
  req.body.telefone = telefoneEnvio;
  // Assinatura: aguarda a config do banco (ate 5s no 1o envio); se nao
  // carregar, manda SEM assinatura em vez de assinar com o padrao.
  if (!assinaturaCarregada)
    await Promise.race([garantirAssinatura(), new Promise(r => setTimeout(r, 5000))]);
  const textoFinal = aplicarAssinatura(textoEnvio);
  if (textoFinal.length > 4096)
    return res.status(400).json({ erro: 'Mensagem longa demais com a assinatura (' +
      textoFinal.length + ' letras, máximo 4096). Encurta um pouco ou manda em duas.' });
  const idLocal = idLocalDoPedido(req);
  const ts = Date.now();
  try {
    const resultado = await chamarMetaUmaVez(req.body.telefone, idLocal, () =>
      enviarWhats({ messaging_product: 'whatsapp', to: req.body.telefone, type: 'text', text: { body: textoFinal } }));
    const wamid = (resultado && resultado.messages && resultado.messages[0] && resultado.messages[0].id) || null;
    registrarEnvioOperador(req.body.telefone, { de: 'eu', texto: textoFinal, ts: ts, operador: req.operador, wamid: wamid, status: 'sent', erroStatus: null, statusTs: Date.now(), idLocal: idLocal });
    res.json({ ok: true, status: 'sent', wamid: wamid, texto: textoFinal, ts: ts, idLocal: idLocal });
  } catch (e) {
    registrarEnvioOperador(req.body.telefone, { de: 'eu', texto: textoFinal, ts: ts, operador: req.operador, wamid: null, status: 'failed', erroStatus: e.message, statusTs: Date.now(), idLocal: idLocal });
    res.status(400).json({ erro: e.message, ts: ts, idLocal: idLocal });
  }
});
// Reagir com emoji numa mensagem da conversa (igual ao WhatsApp).
// Emoji vazio remove a reacao. So funciona em mensagem com wamid (as
// antigas, de antes dos ticks, nao tem: a tela nem mostra o botao nelas).
const EMOJIS_REACAO = ['❤️', '👍', '😂', '😮', '😢', '🙏'];
app.post('/api/reagir', async (req, res) => {
  const telefone = telefoneValidadoServidor(req.body && req.body.telefone) || '';
  const wamid = String((req.body && req.body.wamid) || '').slice(0, 200);
  const emoji = String((req.body && req.body.emoji) || '');
  if (!telefone || !wamid) return res.status(400).json({ erro: 'Faltou a conversa ou a mensagem pra reagir.' });
  if (emoji && !EMOJIS_REACAO.includes(emoji))
    return res.status(400).json({ erro: 'Escolhe um dos emojis da listinha pra reagir.' });
  const achada = mensagensPorWamid.get(wamid);
  if (!achada || String(achada.telefone).replace(/\D/g, '') !== telefone)
    return res.status(404).json({ erro: 'Essa mensagem é antiga e não aceita reação. Reage numa mensagem mais nova.' });
  if (achada.mensagem.status === 'failed')
    return res.status(400).json({ erro: 'Essa mensagem não foi entregue, então não dá pra reagir nela.' });
  // Troca rapida de emoji (clique duplo, celular+computador): uma de
  // cada vez na mesma mensagem, na ordem dos pedidos. Mesmo emoji que
  // ja esta la nao chama a Meta de novo.
  try {
    await comTravaEstado('reacao:' + wamid, async () => {
      const atualReacao = achada.mensagem.reacaoOperador || '';
      if (atualReacao === emoji) return;
      await enviarWhats({ messaging_product: 'whatsapp', to: telefone, type: 'reaction',
        reaction: { message_id: wamid, emoji: emoji } });
      try { await aplicarReacao(wamid, 'operador', emoji); }
      catch (e) { console.log('erro gravando reacao do operador', e.message); }
    });
  } catch (e) {
    // enviarWhats ja traduz o erro da Meta pro portugues.
    return res.status(400).json({ erro: 'Não consegui ' + (emoji ? 'reagir' : 'tirar a reação') + ': ' + e.message });
  }
  // Reagir e resposta do operador na conversa: pausa o robo nela.
  pausarRoboPorOperador(telefone, req.operador);
  res.json({ ok: true, emoji: emoji || null });
});

// ===== ENCAMINHAR MENSAGEM (igual WhatsApp) =====
// Encaminha texto/foto/video/audio/documento/figurinha/localizacao de uma
// conversa pra ate 5 outras. Midia reaproveita o media id (sem baixar e
// subir de novo); se a Meta recusar o id, baixa e sobe uma copia e tenta
// de novo. SEM assinatura do Guaraci (e mensagem de outro) e com selo
// "Encaminhada" na bolha do destino. Destino fora da janela de 24h nao
// recebe: avisa em portugues que pra ele so modelo aprovado.
function textoSemAssinaturaEncaminhar(texto) {
  let t = String(texto == null ? '' : texto);
  const modelo = t.match(/^\[modelo: [^\]]+\]\s?/);
  if (modelo) t = t.slice(modelo[0].length);
  const linhas = t.split('\n');
  if (linhas.length >= 2) {
    const primeira = linhas[0].trim();
    const conhecidas = ['Guaraci | Vivaz:', '*Guaraci | Vivaz:*', 'Guaraci Mariano | Vivaz:', '*Guaraci Mariano | Vivaz:*'];
    if (conhecidas.includes(primeira) ||
        (primeira.length > 3 && primeira.startsWith('*') && primeira.endsWith(':*')))
      t = linhas.slice(1).join('\n');
  }
  return t.trim();
}
const PLACEHOLDERS_MIDIA = ['📷 Foto', '📷 Foto enviada', '🎥 Vídeo', '🎥 Vídeo enviado',
  '🎤 Áudio', '🎤 Áudio enviado', 'Figurinha'];
function montarEncaminhada(m, destino) {
  const tipo = String(m.tipo || 'text');
  const textoLimpo = textoSemAssinaturaEncaminhar(m.texto);
  if (m.midiaId && ['image', 'video', 'audio', 'document', 'sticker'].includes(tipo)) {
    const payload = { messaging_product: 'whatsapp', to: destino, type: tipo };
    const corpo = { id: m.midiaId };
    let textoRegistro = m.texto;
    if (tipo === 'image' || tipo === 'video') {
      const legenda = PLACEHOLDERS_MIDIA.includes(String(m.texto || '').trim()) ? '' : textoLimpo;
      if (legenda) corpo.caption = legenda;
      textoRegistro = legenda || (tipo === 'image' ? '📷 Foto' : '🎥 Vídeo');
    }
    if (tipo === 'audio') { corpo.voice = true; textoRegistro = '🎤 Áudio'; }
    if (tipo === 'sticker') textoRegistro = 'Figurinha';
    if (tipo === 'document') {
      const nome = String(m.texto || '').replace(/^📄\s*/, '').trim() || 'documento';
      corpo.filename = nome;
      textoRegistro = '📄 ' + nome;
    }
    payload[tipo] = corpo;
    return { payload, textoRegistro, tipoRegistro: tipo, midiaId: m.midiaId };
  }
  if (tipo === 'location' && m.localizacao &&
      Number.isFinite(Number(m.localizacao.latitude)) && Number.isFinite(Number(m.localizacao.longitude))) {
    return {
      payload: { messaging_product: 'whatsapp', to: destino, type: 'location',
        location: { latitude: Number(m.localizacao.latitude), longitude: Number(m.localizacao.longitude),
          name: m.localizacao.name || '', address: m.localizacao.address || '' } },
      textoRegistro: m.texto || '📍 Localização', tipoRegistro: 'location', midiaId: null,
      localizacao: m.localizacao
    };
  }
  if (!textoLimpo) return null;
  return {
    payload: { messaging_product: 'whatsapp', to: destino, type: 'text', text: { body: textoLimpo } },
    textoRegistro: textoLimpo, tipoRegistro: 'text', midiaId: null
  };
}
// Le o corpo da resposta com teto: arquivo gigante (CDN/midia
// comprometida ou erro) nao estoura a memoria do servidor.
async function lerRespostaComLimite(resposta, limiteBytes) {
  const declarado = Number(resposta.headers && resposta.headers.get('content-length'));
  if (declarado && declarado > limiteBytes)
    throw new Error('arquivo grande demais (' + declarado + ' bytes)');
  if (!resposta.body || !resposta.body.getReader)
    return Buffer.from(await resposta.arrayBuffer());
  const leitor = resposta.body.getReader();
  const pedacos = [];
  let total = 0;
  for (;;) {
    const { done, value } = await leitor.read();
    if (done) break;
    total += value.length;
    if (total > limiteBytes) {
      try { await leitor.cancel(); } catch (e) {}
      throw new Error('arquivo grande demais (passou de ' + limiteBytes + ' bytes)');
    }
    pedacos.push(Buffer.from(value));
  }
  return Buffer.concat(pedacos, total);
}
async function enviarEncaminhadaComFallback(montada, m) {
  try {
    return await enviarWhats(montada.payload);
  } catch (e) {
    // Fallback SO quando a Meta recusou a midia em si (id expirado/
    // invalido). Timeout, lista negra, janela e afins sobem direto:
    // reenviar nesses casos duplicaria a mensagem pro cliente.
    const codigo = Number(e && e.codigoMeta);
    const ehErroMidia = codigo === 131052 || codigo === 131053 ||
      (codigo === 100 && /media/i.test(String((e && e.detalheMeta) || '')));
    if (!montada.midiaId || !ehErroMidia) throw e;
    const info = await buscarUrlMidiaMeta(montada.midiaId);
    const arquivo = await fetchMeta(info.url, { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } }, 30000);
    if (!arquivo.ok) throw e;
    const mime = info.mime || arquivo.headers.get('content-type') || 'application/octet-stream';
    const nome = (montada.payload.document && montada.payload.document.filename) ||
      ('encaminhada.' + (EXTENSAO_MIDIA[String(mime).split(';')[0].trim()] || 'bin'));
    const novoId = await subirMidia(
      await lerRespostaComLimite(arquivo, 100 * 1024 * 1024), mime, nome);
    const payload = JSON.parse(JSON.stringify(montada.payload));
    payload[payload.type].id = novoId;
    const resultado = await enviarWhats(payload);
    montada.midiaId = novoId;
    return resultado;
  }
}
const encaminhadasRecentes = new Map(); // mensagem|destino|chave -> {promessa, ts} (reserva sincrona)
app.post('/api/encaminhar', async (req, res) => {
  const corpo = req.body || {};
  const origem = telefoneValidadoServidor(corpo.origem) || '';
  const wamid = String(corpo.wamid || '').slice(0, 200);
  const idLocal = String(corpo.idLocal || '');
  const ts = Number(corpo.ts) || 0;
  const destinos = [...new Set((Array.isArray(corpo.destinos) ? corpo.destinos : [])
    .map(t => telefoneValidadoServidor(t)).filter(Boolean))].slice(0, 5);
  if (!origem || !destinos.length)
    return res.status(400).json({ erro: 'Escolhe pelo menos um cliente pra encaminhar.' });
  let mensagem = null;
  if (wamid) {
    const achada = mensagensPorWamid.get(wamid);
    if (achada && String(achada.telefone).replace(/\D/g, '') === origem) mensagem = achada.mensagem;
  }
  if (!mensagem && idLocal) {
    const conversaOrigem = conversas.get(origem);
    if (conversaOrigem)
      mensagem = conversaOrigem.mensagens.find(m => m.idLocal && String(m.idLocal) === idLocal) || null;
  }
  if (!mensagem && ts) {
    // ts sozinho nao identifica: duas mensagens no mesmo instante
    // encaminhariam a errada. Ambiguo = nao encaminha e pede atualizar.
    const conversaOrigem = conversas.get(origem);
    const candidatas = conversaOrigem
      ? conversaOrigem.mensagens.filter(m => Number(m.ts) === ts) : [];
    if (candidatas.length > 1)
      return res.status(409).json({ erro: 'Tem mais de uma mensagem nesse mesmo instante e não consegui identificar qual encaminhar. Atualiza a conversa e tenta de novo.' });
    mensagem = candidatas[0] || null;
  }
  if (!mensagem)
    return res.status(404).json({ erro: 'Não achei essa mensagem pra encaminhar. Atualiza a conversa e tenta de novo.' });
  if (mensagem.status === 'failed')
    return res.status(400).json({ erro: 'Essa mensagem não foi entregue, então não dá pra encaminhar.' });
  if (!montarEncaminhada(mensagem, destinos[0]))
    return res.status(400).json({ erro: 'Essa mensagem não tem conteúdo pra encaminhar.' });
  const resultados = [];
  const chaves = (corpo.chaves && typeof corpo.chaves === 'object') ? corpo.chaves : {};
  // Identidade da mensagem de origem pra amarrar a chave idempotente:
  // mesma chave reusada pra outra mensagem/destino nao bloqueia nem
  // devolve resultado errado.
  const identidadeMensagem = wamid || (idLocal ? 'local:' + idLocal : 'ts:' + origem + ':' + ts);
  for (const destino of destinos) {
    const chaveCliente = String(chaves[destino] || '').slice(0, 80);
    // Reserva SINCRONA antes de qualquer await: clique duplo simultaneo
    // (mesma chave, ou sem chave) encontra a promessa ja guardada e
    // reaproveita o resultado em vez de enviar a segunda vez. Com chave
    // do cliente, sucesso vale 10 min (retry apos resposta perdida);
    // sem chave, vale enquanto envia + 60s (clique duplo), e encaminhar
    // de novo de proposito depois disso continua possivel.
    const chaveReserva = identidadeMensagem + '|' + destino + '|' +
      (chaveCliente || 'sem-chave');
    const existente = encaminhadasRecentes.get(chaveReserva);
    if (existente) {
      const reaproveitado = Object.assign({}, await existente.promessa);
      delete reaproveitado._liberarReserva; delete reaproveitado._manterReserva;
      resultados.push(reaproveitado);
      continue;
    }
    const executarDestino = async () => {
      const conversaDestino = conversas.get(destino);
      let ultimaClienteTs = 0;
      if (conversaDestino)
        for (const m of conversaDestino.mensagens)
          if (m.de === 'cliente' && !TIPOS_NAO_CONVERSACIONAIS.has(m.tipo) &&
              Number(m.ts) > ultimaClienteTs) ultimaClienteTs = Number(m.ts);
      const nomeDestino = (conversaDestino && conversaDestino.nome) || destino;
      if (!ultimaClienteTs || Date.now() - ultimaClienteTs > 24 * 60 * 60 * 1000) {
        return { telefone: destino, nome: nomeDestino, ok: false, janelaFechada: true,
          erro: 'Pra ' + nomeDestino + ' a janela de 24h está fechada: só modelo aprovado. Não encaminhei.' };
      }
      const montada = montarEncaminhada(mensagem, destino);
      try {
        const resultado = await enviarEncaminhadaComFallback(montada, mensagem);
        const novoWamid = (resultado && resultado.messages && resultado.messages[0] && resultado.messages[0].id) || null;
        pegarConversa(destino).mensagens.push({ de: 'eu', texto: montada.textoRegistro,
          tipo: montada.tipoRegistro, midiaId: montada.midiaId, localizacao: montada.localizacao || null,
          encaminhada: true, ts: Date.now(), operador: req.operador,
          wamid: novoWamid, status: 'sent', statusTs: Date.now() });
        // Encaminhar e resposta do operador no destino: pausa o robo la.
        pausarRoboPorOperador(destino, req.operador);
        return { telefone: destino, nome: nomeDestino, ok: true, wamid: novoWamid };
      } catch (e) {
        pegarConversa(destino).mensagens.push({ de: 'eu', texto: montada.textoRegistro,
          tipo: montada.tipoRegistro, midiaId: montada.midiaId, localizacao: montada.localizacao || null,
          encaminhada: true, ts: Date.now(), operador: req.operador,
          status: 'failed', erroStatus: e.message, statusTs: Date.now() });
        const falha = { telefone: destino, nome: nomeDestino, ok: false, erro: e.message };
        // Timeout e incerto (Meta pode ter recebido): mantem a reserva
        // pra nao duplicar no retry. Recusa clara libera nova tentativa.
        if (e && (e.incerto || e.codigoMeta === 'timeout' || e.codigoMeta === 'rede-incerto')) falha._manterReserva = true; else falha._liberarReserva = true;
        return falha;
      }
    };
    const promessa = executarDestino();
    encaminhadasRecentes.set(chaveReserva, { promessa: promessa, ts: Date.now() });
    if (encaminhadasRecentes.size > 1000) {
      const corte = Date.now() - 10 * 60 * 1000;
      for (const [k, v] of encaminhadasRecentes)
        if (v.ts < corte) encaminhadasRecentes.delete(k);
      podarMapa(encaminhadasRecentes, 1000);
    }
    const resultadoDestino = await promessa;
    if (!resultadoDestino._manterReserva && (resultadoDestino._liberarReserva || !resultadoDestino.ok)) {
      // Falha clara/janela fechada nao fica travando retry legitimo.
      if (encaminhadasRecentes.get(chaveReserva) &&
          encaminhadasRecentes.get(chaveReserva).promessa === promessa)
        encaminhadasRecentes.delete(chaveReserva);
    } else {
      const espera = chaveCliente ? 10 * 60 * 1000 : 60 * 1000;
      const timer = setTimeout(() => {
        const atual = encaminhadasRecentes.get(chaveReserva);
        if (atual && atual.promessa === promessa) encaminhadasRecentes.delete(chaveReserva);
      }, espera);
      if (timer.unref) timer.unref();
    }
    const copia = Object.assign({}, resultadoDestino);
    delete copia._liberarReserva; delete copia._manterReserva;
    resultados.push(copia);
  }
  res.json({ ok: resultados.some(r => r.ok), resultados });
});
// ===== ARQUIVADAS/FECHADAS ENTRE APARELHOS (mescla, nao ultimo-vence) =====
// Antes cada aparelho mandava o mapa inteiro e o ultimo POST apagava o
// que o outro tinha feito (arquivou no notebook, sumia quando o celular
// salvava uma lista velha; desarquivar ressuscitava na migracao).
// Agora o servidor guarda item a item, com carimbo e lapide:
//   { versao: 2, itens: { telefone: { arquivada|fechada, tarefa, quando,
//                                     atualizadoEm, origem } } }
// Contrato da API (cliente novo):
//   GET  -> { mapa (formato antigo, so ativas), itens (com lapides),
//             versao: 2 }
//   POST { alteracoes: [{ telefone, arquivada|fechada, tarefa, quando,
//                         atualizadoEm }] }
//        -> mescla item a item (vale o carimbo mais novo de cada
//           telefone; desarquivar/reabrir grava lapide, nao apaga a
//           linha) e devolve { ok, mapa, itens, versao: 2 } ja mesclado.
//   POST { mapa: {...} } (cliente antigo) -> UNIAO: o que veio entra,
//        o que faltou NAO e apagado (ausencia nao e desarquivar) e
//        lapide nunca ressuscita por mapa velho/migracao. Desarquivar
//        pelo cliente antigo so sincroniza quando ele mandar
//        alteracoes explicitas (parte do cliente, outro lote).
//   POST { mapa: {...}, migracao: true } -> idem uniao, sem sobrescrever
//        item que ja existe no servidor.
const travasEstadoConversas = {};
function comTravaEstado(chave, fn) {
  const anterior = travasEstadoConversas[chave] || Promise.resolve();
  const atual = anterior.then(fn, fn);
  travasEstadoConversas[chave] = atual.catch(() => {});
  return atual;
}
function campoAtivoEstado(tipo) { return tipo === 'arquivadas' ? 'arquivada' : 'fechada'; }
function normalizarItemEstado(tipo, bruto, origemPadrao) {
  const campo = campoAtivoEstado(tipo);
  const item = {};
  item[campo] = !!(bruto && (bruto[campo] !== undefined ? bruto[campo] : bruto.ativo));
  if (tipo === 'fechadas') {
    item.tarefa = String((bruto && bruto.tarefa) || '').slice(0, 500);
    const quando = Number(bruto && bruto.quando);
    item.quando = Number.isFinite(quando) && quando > 0 ? quando : null;
  }
  const ts = Number(bruto && (bruto.atualizadoEm || bruto.ts));
  item.atualizadoEm = Number.isFinite(ts) && ts > 0 ? ts : 0;
  item.origem = String((bruto && bruto.origem) || origemPadrao || 'legada').slice(0, 20);
  return item;
}
// Aceita o formato novo {versao:2,itens} e o antigo (mapa puro).
function itensEstadoDe(bruto, tipo) {
  const itens = {};
  if (!bruto || typeof bruto !== 'object') return itens;
  const fonte = bruto.versao === 2 && bruto.itens && typeof bruto.itens === 'object'
    ? bruto.itens : bruto;
  // Sem corte em 10.000: o excedente era apagado em silencio no proximo
  // salvamento. Processa tudo que esta guardado (o tamanho ja e limitado
  // pelo corpo da requisicao/banco); nada some sem aviso.
  for (const [telBruto, valor] of Object.entries(fonte)) {
    const tel = String(telBruto).replace(/\D/g, '');
    if (!/^\d{10,15}$/.test(tel)) continue;
    if (tipo === 'arquivadas' && (valor === true || valor === 1)) {
      itens[tel] = normalizarItemEstado(tipo, { arquivada: true }, 'legada');
    } else if (valor && typeof valor === 'object') {
      itens[tel] = normalizarItemEstado(tipo, valor, valor.origem || 'legada');
    }
  }
  return itens;
}
function mapaEstadoPublico(itens, tipo) {
  const campo = campoAtivoEstado(tipo);
  const mapa = {};
  for (const [tel, item] of Object.entries(itens || {})) {
    if (!item || !item[campo]) continue;
    mapa[tel] = tipo === 'arquivadas' ? true
      : { fechada: true, tarefa: item.tarefa || '', quando: item.quando || null };
  }
  return mapa;
}
function mesclarEstadoConversas(itens, corpo, tipo, agora) {
  const campo = campoAtivoEstado(tipo);
  const resultado = Object.assign({}, itens);
  const alteracoes = Array.isArray(corpo && corpo.alteracoes)
    ? corpo.alteracoes : null; // sem truncar: corpo ja limitado a 2 MB
  if (alteracoes) {
    for (const alt of alteracoes) {
      if (!alt || typeof alt !== 'object') continue;
      const tel = String(alt.telefone || '').replace(/\D/g, '');
      if (!/^\d{10,15}$/.test(tel)) continue;
      let ts = Number(alt.atualizadoEm || alt.ts);
      if (!Number.isFinite(ts) || ts <= 0) ts = agora;
      if (ts > agora + 5 * 60 * 1000) ts = agora; // relogio adiantado nao trava o futuro
      const existente = resultado[tel];
      if (existente && ts < (existente.atualizadoEm || 0)) continue; // aparelho atrasado
      const item = normalizarItemEstado(tipo, alt, 'explicita');
      item.atualizadoEm = ts;
      item.origem = 'explicita';
      // Reabrir/desarquivar mantem tarefa/quando guardados na lapide.
      if (tipo === 'fechadas' && !item[campo] && existente && !alt.tarefa) {
        item.tarefa = existente.tarefa || '';
        item.quando = existente.quando || null;
      }
      resultado[tel] = item;
    }
    return resultado;
  }
  // Mapa inteiro (cliente antigo ou migracao): uniao, nunca apaga e
  // nunca ressuscita lapide.
  const mapa = (corpo && corpo.mapa && typeof corpo.mapa === 'object') ? corpo.mapa : {};
  const origem = corpo && corpo.migracao ? 'migracao' : 'legada';
  for (const [telBruto, valor] of Object.entries(mapa)) { // sem truncar excedente
    const tel = String(telBruto).replace(/\D/g, '');
    if (!/^\d{10,15}$/.test(tel)) continue;
    const ativo = tipo === 'arquivadas' ? !!valor : !!(valor && valor.fechada);
    if (!ativo) continue; // ausencia/false em mapa velho nao desarquiva
    const existente = resultado[tel];
    if (existente && !existente[campo]) continue; // lapide: nao ressuscita
    if (!existente) {
      resultado[tel] = normalizarItemEstado(tipo,
        tipo === 'arquivadas' ? { arquivada: true } : valor, origem);
    } else if (tipo === 'fechadas' && existente.origem !== 'explicita' &&
               !(corpo && corpo.migracao)) {
      const novo = normalizarItemEstado(tipo, valor, origem);
      if (novo.tarefa !== existente.tarefa || novo.quando !== existente.quando)
        resultado[tel] = novo;
    }
  }
  return resultado;
}
async function lerItensEstadoConfig(chave, tipo) {
  await garantirTabelaConfig();
  const r = await banco.query('SELECT valor FROM config WHERE chave = $1', [chave]);
  if (!r.rows.length) return {};
  let bruto = null;
  try { bruto = JSON.parse(r.rows[0].valor); }
  catch (e) {
    // JSON corrompido NAO vira lista vazia: guarda uma copia do texto
    // corrompido (uma vez, sem sobrescrever copia anterior) e avisa com
    // erro claro. Quem chama pra SALVAR para aqui e nao zera tudo no
    // proximo salvamento; leitura de relatorio/lista trata como aviso.
    const chaveCopia = chave + 'Corrompido';
    try {
      await banco.query(
        "INSERT INTO config (chave, valor) VALUES ($1,$2) ON CONFLICT (chave) DO NOTHING",
        [chaveCopia, String(r.rows[0].valor == null ? '' : r.rows[0].valor)]);
    } catch (e2) { console.log('erro guardando copia do estado corrompido', chave, e2.message); }
    console.log('AVISO: estado', chave, 'esta corrompido no banco; copia guardada em', chaveCopia, '- nada foi apagado');
    const erro = new Error('A lista de conversas ' + (tipo === 'arquivadas' ? 'arquivadas' : 'fechadas') +
      ' guardada no banco esta corrompida. Guardei uma copia dela (' + chaveCopia +
      ') e nao apaguei nada: nao salvei por cima pra nao zerar a lista. Avisa o suporte/Mestre pra recuperar.');
    erro.estadoCorrompido = true;
    throw erro;
  }
  if (!bruto || typeof bruto !== 'object' || Array.isArray(bruto)) {
    const erro = new Error('A lista de conversas ' + (tipo === 'arquivadas' ? 'arquivadas' : 'fechadas') +
      ' guardada no banco esta em formato invalido. Nao apaguei nem salvei por cima dela.');
    erro.estadoCorrompido = true;
    throw erro;
  }
  return itensEstadoDe(bruto, tipo);
}
async function rotaEstadoConversas(req, res, chave, tipo, extras) {
  if (!banco) {
    if (req.method === 'GET')
      return res.json(Object.assign({ semBanco: true, mapa: {}, itens: {}, versao: 2 }, extras || {}));
    return res.json({ ok: true, semBanco: true, mapa: {}, itens: {}, versao: 2 });
  }
  try {
    if (req.method === 'GET') {
      const itens = await lerItensEstadoConfig(chave, tipo);
      return res.json(Object.assign(
        { mapa: mapaEstadoPublico(itens, tipo), itens: itens, versao: 2 }, extras || {}));
    }
    const mesclado = await comTravaEstado(chave, async () => {
      const atuais = await lerItensEstadoConfig(chave, tipo);
      const novos = mesclarEstadoConversas(atuais, req.body || {}, tipo, Date.now());
      await banco.query(
        "INSERT INTO config (chave, valor) VALUES ($1,$2) ON CONFLICT (chave) DO UPDATE SET valor = $2",
        [chave, JSON.stringify({ versao: 2, itens: novos })]);
      return novos;
    });
    if (chave === 'fechadasConversas') cacheMapaFechadas = { ts: 0, mapa: null };
    if (chave === 'arquivadasConversas') cacheMapaArquivadas = { ts: 0, mapa: null };
    res.json({ ok: true, mapa: mapaEstadoPublico(mesclado, tipo), itens: mesclado, versao: 2,
      totalItens: Object.keys(mesclado).length });
  } catch (e) { res.status(400).json({ erro: e.message }); }
}
app.get('/api/arquivadas', (req, res) =>
  rotaEstadoConversas(req, res, 'arquivadasConversas', 'arquivadas'));
app.post('/api/arquivadas', (req, res) =>
  rotaEstadoConversas(req, res, 'arquivadasConversas', 'arquivadas'));
app.get('/api/fechadas', (req, res) =>
  rotaEstadoConversas(req, res, 'fechadasConversas', 'fechadas',
    { souGuaraci: req.operador === 'Guaraci Mariano' }));
app.post('/api/fechadas', (req, res) =>
  rotaEstadoConversas(req, res, 'fechadasConversas', 'fechadas'));
app.get('/api/qualidade', async (req, res) => {
  try { res.json(await buscarQualidadeNumero()); }
  catch (e) {
    // Sem qualidade guardada e Meta em pausa: responde o estado (com a
    // hora que libera) em vez de erro seco, pra tela sair do "buscando...".
    if (e.pausaAte) return res.json({ qualidade: null, aguardandoAte: e.pausaAte, erro: e.message });
    res.status(400).json({ erro: e.message });
  }
});
// Listar modelos e leitura: GET serve do cache persistente (renovacao em
// segundo plano no maximo a cada 30 min, pausa 80008 e backoff valendo).
// Atualizar na mao e acao (consulta cara na Meta + grava cache): a tela
// usa POST /api/modelos/atualizar. O GET ?atualizar=1 antigo continua
// aceito pra tela em cache, com as MESMAS travas (pausa/backoff e no
// maximo 1 consulta manual a cada 2 min), nunca consulta repetida.
async function responderModelos(req, res, atualizar) {
  try {
    const lista = await buscarModelosMeta(atualizar);
    const estado = estadoModelosMeta();
    if (estado.pausaAte) res.set('X-Modelos-Pausa-Ate', String(estado.pausaAte));
    // Atualizar manual que nao pode consultar (limite/pausa) mantem a
    // lista e avisa de forma discreta, sem travar o envio.
    if (avisoModelosMeta && (atualizar || estado.truncado) &&
        Date.now() - avisoModelosMeta.ts < (estado.truncado ? 15 * 60 * 1000 : 15000))
      res.set('X-Aviso-Modelos', encodeURIComponent(avisoModelosMeta.texto));
    if (estado.truncado) res.set('X-Modelos-Truncado', '1');
    res.json(lista);
  } catch (e) {
    // Lista vazia nunca muda: devolve lista vazia + motivo/hora nos
    // cabecalhos, pra tela explicar e tentar de novo sozinha depois.
    if (e.pausaAte || !cacheModelos.lista.length) {
      if (e.pausaAte) res.set('X-Modelos-Pausa-Ate', String(e.pausaAte));
      res.set('X-Modelos-Motivo', encodeURIComponent(erroEnvioModelo(e)));
      return res.json([]);
    }
    res.status(400).json({ erro: erroEnvioModelo(e) });
  }
}
app.get('/api/modelos', (req, res) => responderModelos(req, res, req.query.atualizar === '1'));
app.post('/api/modelos/atualizar', (req, res) => responderModelos(req, res, true));
app.post('/api/audio', lerCorpoComLimite(16 * 1024 * 1024, 'Áudio grande demais: o limite do WhatsApp é 16 MB.'), async (req, res) => {
  try {
    const telefone = telefoneValidadoServidor(req.query.telefone);
    if (!telefone) throw new Error('Telefone do cliente inválido. Abre uma conversa e tenta de novo.');
    if (!req.body || !req.body.length) throw new Error('áudio vazio');
    if (!validarArquivoDeclarado(req.body, 'audio/ogg').ok)
      throw new Error('Esse áudio não está no formato do WhatsApp (ogg/opus). Grava de novo pelo microfone do painel ou anexa pelo botão +.');
    const idLocal = idLocalMidiaDoPedido(req);
    const ts = Date.now();
    // Upload + envio + registro dentro da trava: clique duplo/retry com
    // o mesmo idLocal (ou mesmo conteudo, sem idLocal) nao envia 2x.
    const resultado = await enviarMidiaUmaVez(telefone, idLocal,
      assinaturaConteudoMidia(req.body, ['audio']), async () => {
        try { await conferirListaNegra(telefone); } // antes de subir pra Meta
        catch (e) {
          registrarEnvioOperador(telefone, { de: 'eu', texto: '🎤 Áudio enviado', tipo: 'audio', ts: ts, operador: req.operador, status: 'failed', erroStatus: e.message, statusTs: Date.now(), idLocal: idLocal });
          throw e;
        }
        const midiaId = await subirMidia(req.body, 'audio/ogg', 'audio.ogg');
        let envio;
        try {
          envio = await enviarWhats({ messaging_product: 'whatsapp', to: telefone, type: 'audio', audio: { id: midiaId, voice: true } });
        } catch (e) {
          registrarEnvioOperador(telefone, { de: 'eu', texto: '🎤 Áudio enviado', tipo: 'audio', midiaId, ts: ts, operador: req.operador, status: 'failed', erroStatus: e.message, statusTs: Date.now(), idLocal: idLocal });
          throw e;
        }
        const wamid = (envio && envio.messages && envio.messages[0] && envio.messages[0].id) || null;
        registrarEnvioOperador(telefone, { de: 'eu', texto: '🎤 Áudio enviado', tipo: 'audio', midiaId, ts: ts, operador: req.operador, wamid: wamid, status: 'sent', statusTs: Date.now(), idLocal: idLocal });
        return { ok: true, status: 'sent', wamid: wamid, ts: ts, idLocal: idLocal };
      });
    res.json(resultado); } catch (e) { res.status(400).json({ erro: e.message }); }
});
// Tipos que a Meta aceita, com o limite de cada um. Validado AQUI, antes
// de subir: arquivo grande/tipo errado falha na hora, em portugues, sem
// gastar upload. Foto webp (comum no Android) a Meta nao aceita como
// imagem: vai como documento (o cliente abre a foto igual), com legenda.
const TIPOS_ARQUIVO_META = {
  'image/jpeg': ['image', 5], 'image/png': ['image', 5],
  'image/webp': ['document', 100],
  'video/mp4': ['video', 16], 'video/3gpp': ['video', 16],
  'audio/aac': ['audio', 16], 'audio/mp4': ['audio', 16], 'audio/mpeg': ['audio', 16],
  'audio/amr': ['audio', 16], 'audio/ogg': ['audio', 16],
  'application/pdf': ['document', 100], 'text/plain': ['document', 100],
  'application/msword': ['document', 100],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['document', 100],
  'application/vnd.ms-excel': ['document', 100],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['document', 100],
  'application/vnd.ms-powerpoint': ['document', 100],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['document', 100]
};
app.post('/api/arquivo', (req, res, next) => {
  // Limite de leitura ja pelo tipo declarado: foto nao entra com 100 MB
  // na memoria so pra ser recusada depois. Tipo desconhecido: teto geral
  // e a recusa em portugues acontece no tratador.
  const mimePre = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const regraPre = TIPOS_ARQUIVO_META[mimePre];
  const limitePre = regraPre ? regraPre[1] * 1024 * 1024 : 100 * 1024 * 1024;
  lerCorpoComLimite(limitePre, regraPre
    ? 'Arquivo grande demais: o limite do WhatsApp pra esse tipo é ' + regraPre[1] + ' MB. Escolhe um menor.'
    : 'Arquivo grande demais: o limite do WhatsApp é 100 MB. Escolhe um menor.')(req, res, next);
}, async (req, res) => {
  try {
    const telefone = telefoneValidadoServidor(req.query.telefone);
    const nome = String(req.query.nome || 'arquivo').slice(0, 200);
    await garantirAssinatura();
    if (req.query.legenda && String(req.query.legenda).length > 1024)
      throw new Error('Legenda longa demais (máximo 1024 letras).');
    const legenda = req.query.legenda ? aplicarAssinatura(req.query.legenda) : '';
    const tipoMime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!telefone) throw new Error('Abre uma conversa primeiro (telefone inválido).');
    if (!req.body || !req.body.length) throw new Error('Arquivo vazio, escolhe outro.');
    const regra = TIPOS_ARQUIVO_META[tipoMime];
    if (!regra) throw new Error('Esse tipo de arquivo (' + (tipoMime || 'desconhecido') + ') o WhatsApp não aceita. Manda foto (jpg/png), vídeo mp4, áudio, PDF ou documento do Office.');
    const [tipo, limiteMb] = regra;
    if (req.body.length > limiteMb * 1024 * 1024)
      throw new Error('Arquivo grande demais: ' + (req.body.length / 1048576).toFixed(1) + ' MB. O limite do WhatsApp pra esse tipo é ' + limiteMb + ' MB.');
    if (!validarArquivoDeclarado(req.body, tipoMime).ok)
      throw new Error(erroArquivoNaoConfere(nome));
    if (legenda && legenda.length > 1024)
      throw new Error('Legenda longa demais com a assinatura (máximo 1024 letras). Encurta a legenda e manda de novo.');
    const idLocal = idLocalMidiaDoPedido(req);
    const ts = Date.now();
    const texto = tipo === 'image' ? (legenda || '📷 Foto enviada') : tipo === 'video' ? (legenda || '🎥 Vídeo enviado') : tipo === 'audio' ? '🎤 Áudio enviado' : '📄 ' + nome + (legenda ? '\n' + legenda : '');
    // Upload + envio + registro dentro da trava anti-duplicacao.
    const resultado = await enviarMidiaUmaVez(telefone, idLocal,
      assinaturaConteudoMidia(req.body, [tipoMime, nome, legenda]), async () => {
        try { await conferirListaNegra(telefone); } // antes de subir pra Meta
        catch (e) {
          registrarEnvioOperador(telefone, { de: 'eu', texto, tipo, ts: ts, operador: req.operador, status: 'failed', erroStatus: e.message, statusTs: Date.now(), idLocal: idLocal });
          throw e;
        }
        const midiaId = await subirMidia(req.body, tipoMime, nome);
        const payload = { messaging_product: 'whatsapp', to: telefone, type: tipo };
        payload[tipo] = { id: midiaId };
        // Legenda so em foto/video/documento: audio com caption a Meta recusa.
        if (legenda && tipo !== 'audio') payload[tipo].caption = legenda;
        if (tipo === 'document') payload[tipo].filename = nome;
        let envio;
        try {
          envio = await enviarWhats(payload);
        } catch (e) {
          registrarEnvioOperador(telefone, { de: 'eu', texto, tipo, midiaId, ts: ts, operador: req.operador, status: 'failed', erroStatus: e.message, statusTs: Date.now(), idLocal: idLocal });
          throw e;
        }
        const wamid = (envio && envio.messages && envio.messages[0] && envio.messages[0].id) || null;
        registrarEnvioOperador(telefone, { de: 'eu', texto, tipo, midiaId, ts: ts, operador: req.operador, wamid: wamid, status: 'sent', statusTs: Date.now(), idLocal: idLocal });
        return { ok: true, status: 'sent', wamid: wamid, ts: ts, idLocal: idLocal };
      });
    res.json(resultado); } catch (e) { res.status(400).json({ erro: e.message }); }
});
// ===== BIBLIOTECA DE GRAVACAO DE AUDIO (sem depender da CDN) =====
// O navegador busca a biblioteca do PROPRIO painel. Ordem de leitura:
// memoria -> BANCO (tabela biblioteca_audio, gzip+base64 com sha256) ->
// CDN, so na primeirissima vez em que o painel nunca viu o arquivo.
// Depois dessa primeira busca ela mora no banco: restart, deploy e
// dormida do servidor nao voltam pra CDN. Embutir a biblioteca inteira
// (JS+worker+wasm) neste arquivo foi descartado: inchava o painel em
// centenas de KB e qualquer troca de versao viraria um diff gigante;
// persistir no banco da o mesmo efeito pratico. Se um dia o banco
// estiver vazio E a CDN fora do ar, a resposta e um erro claro em
// portugues (e o cliente mostra o aviso de anexar pelo botao +), com
// nova tentativa em segundo plano com espera crescente.
// Conteudo conferido antes de guardar/servir (wasm comecando \0asm, JS
// com cara da biblioteca, tamanho plausivel, sha256 batendo no banco):
// CDN comprometida/quebrada nao vira codigo guardado no painel.
const VERSAO_BIBLIOTECA_AUDIO = '0.8.0';
const ARQUIVOS_BIBLIOTECA_AUDIO = {
  'OpusMediaRecorder.umd.js': 'application/javascript',
  'encoderWorker.umd.js': 'application/javascript',
  'OggOpusEncoder.wasm': 'application/wasm'
};
const cacheBibliotecaAudio = new Map(); // arquivo -> Buffer
const buscaBibliotecaAudio = new Map(); // arquivo -> promessa
let tentativasBibliotecaAudio = 0;
function conteudoBibliotecaAudioValido(arquivo, buf) {
  if (!buf || buf.length < 1024 || buf.length > 4 * 1024 * 1024) return false;
  if (arquivo.endsWith('.wasm'))
    return buf[0] === 0 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d; // \0asm
  const amostra = buf.slice(0, Math.min(buf.length, 262144)).toString('utf8');
  if (/^\s*</.test(amostra)) return false; // HTML de erro nao e biblioteca
  return /opus|encoder|MediaRecorder/i.test(amostra);
}
// Criacao da tabela serializada numa promessa unica: o pre-aquecimento
// busca os 3 arquivos ao mesmo tempo e CREATE TABLE IF NOT EXISTS
// concorrente no Postgres pode estourar "duplicate key ... pg_type"
// mesmo com IF NOT EXISTS. Uma promessa so = uma criacao so; se outra
// instancia do servidor criar junto, duplicate key conta como sucesso
// (a tabela existe, que e o que importa) e segue pra leitura/gravacao.
let tabelaBibliotecaAudioPronta = null;
function garantirTabelaBibliotecaAudio() {
  if (!tabelaBibliotecaAudioPronta) {
    tabelaBibliotecaAudioPronta = banco.query(
      'CREATE TABLE IF NOT EXISTS biblioteca_audio (arquivo TEXT PRIMARY KEY, versao TEXT, sha256 TEXT, conteudo TEXT, guardado_em BIGINT)'
    ).then(() => true).catch(e => {
      if (e && (e.code === '23505' || e.code === '42P06' ||
          /duplicate key|already exists/i.test(e.message || '')))
        return true; // outra instancia criou primeiro: sucesso
      tabelaBibliotecaAudioPronta = null; // falha de verdade: tenta de novo depois
      throw e;
    });
  }
  return tabelaBibliotecaAudioPronta;
}
async function lerBibliotecaAudioDoBanco(arquivo) {
  if (!banco) return null;
  await garantirTabelaBibliotecaAudio();
  const r = await banco.query(
    'SELECT versao, sha256, conteudo FROM biblioteca_audio WHERE arquivo = $1', [arquivo]);
  if (!r.rows.length || r.rows[0].versao !== VERSAO_BIBLIOTECA_AUDIO) return null;
  let buf;
  try {
    buf = require('zlib').gunzipSync(Buffer.from(r.rows[0].conteudo, 'base64'),
      { maxOutputLength: 4 * 1024 * 1024 + 1 });
  } catch (e) {
    console.log('biblioteca de audio guardada ilegivel/grande demais, buscando de novo:', arquivo);
    return null;
  }
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (sha !== r.rows[0].sha256 || !conteudoBibliotecaAudioValido(arquivo, buf)) {
    console.log('biblioteca de audio guardada nao confere, buscando de novo:', arquivo);
    return null;
  }
  return buf;
}
async function guardarBibliotecaAudioNoBanco(arquivo, buf) {
  if (!banco) return;
  await garantirTabelaBibliotecaAudio();
  await banco.query(
    'INSERT INTO biblioteca_audio (arquivo, versao, sha256, conteudo, guardado_em) VALUES ($1,$2,$3,$4,$5) ' +
    'ON CONFLICT (arquivo) DO UPDATE SET versao = $2, sha256 = $3, conteudo = $4, guardado_em = $5',
    [arquivo, VERSAO_BIBLIOTECA_AUDIO,
     crypto.createHash('sha256').update(buf).digest('hex'),
     require('zlib').gzipSync(buf).toString('base64'), Date.now()]);
}
async function baixarBibliotecaAudioDaCdn(arquivo) {
  // Dois espelhos publicos do mesmo pacote/versao; so na primeira vez.
  // Sem hash fixo conhecido no codigo, a conferencia possivel sem
  // quebrar: baixar dos DOIS espelhos e exigir o mesmo sha256. Se os
  // dois responderem diferente, nao guarda nenhum (um deles esta
  // comprometido/quebrado). Se so um responder, usa ele (disponibilidade)
  // e o sha fica guardado no banco pras proximas subidas.
  const bases = [
    'https://cdn.jsdelivr.net/npm/opus-media-recorder@' + VERSAO_BIBLIOTECA_AUDIO + '/',
    'https://unpkg.com/opus-media-recorder@' + VERSAO_BIBLIOTECA_AUDIO + '/'
  ];
  const baixados = [];
  let ultimoErro = null;
  for (const base of bases) {
    try {
      const r = await fetchMeta(base + arquivo, {}, 20000);
      if (!r.ok) throw new Error('CDN respondeu ' + r.status);
      const buf = await lerRespostaComLimite(r, 4 * 1024 * 1024);
      if (!conteudoBibliotecaAudioValido(arquivo, buf))
        throw new Error('conteudo da biblioteca nao confere');
      baixados.push(buf);
    } catch (e) { ultimoErro = e; }
  }
  if (baixados.length === 2) {
    const sha = b => crypto.createHash('sha256').update(b).digest('hex');
    if (sha(baixados[0]) !== sha(baixados[1]))
      throw new Error('espelhos da biblioteca de audio divergem (sha256 diferente); nao guardei nenhum');
    return baixados[0];
  }
  if (baixados.length === 1) return baixados[0];
  throw ultimoErro || new Error('biblioteca de audio indisponivel');
}
function obterBibliotecaAudio(arquivo) {
  if (cacheBibliotecaAudio.has(arquivo))
    return Promise.resolve(cacheBibliotecaAudio.get(arquivo));
  if (buscaBibliotecaAudio.has(arquivo)) return buscaBibliotecaAudio.get(arquivo);
  const busca = (async () => {
    try {
      const doBanco = await lerBibliotecaAudioDoBanco(arquivo).catch(e => {
        console.log('erro lendo biblioteca de audio do banco', e.message);
        return null;
      });
      if (doBanco) { cacheBibliotecaAudio.set(arquivo, doBanco); return doBanco; }
      const baixado = await baixarBibliotecaAudioDaCdn(arquivo);
      cacheBibliotecaAudio.set(arquivo, baixado);
      await guardarBibliotecaAudioNoBanco(arquivo, baixado).catch(e =>
        console.log('erro guardando biblioteca de audio no banco', e.message));
      return baixado;
    } finally { buscaBibliotecaAudio.delete(arquivo); }
  })();
  buscaBibliotecaAudio.set(arquivo, busca);
  return busca;
}
// Pre-aquece na subida (sem travar o servidor): quando o Guaraci for
// gravar, a biblioteca ja esta no painel/banco. Falhou, tenta de novo
// com espera crescente, sem martelar a CDN.
function preAquecerBibliotecaAudio() {
  Promise.all(Object.keys(ARQUIVOS_BIBLIOTECA_AUDIO).map(a => obterBibliotecaAudio(a)))
    .then(() => { tentativasBibliotecaAudio = 0; })
    .catch(e => {
      tentativasBibliotecaAudio++;
      const espera = Math.min(30 * 60 * 1000, 60000 * Math.pow(2, tentativasBibliotecaAudio - 1));
      console.log('biblioteca de audio ainda nao carregou (' + e.message +
        '), tentando de novo em ' + Math.round(espera / 60000) + ' min');
      setTimeout(preAquecerBibliotecaAudio, espera).unref?.();
    });
}
setTimeout(preAquecerBibliotecaAudio, 5000).unref?.();
async function servirBibliotecaAudio(req, res, arquivo) {
  try {
    const buf = await obterBibliotecaAudio(arquivo);
    const etag = '"' + crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32) + '"';
    res.set('ETag', etag);
    res.set('X-Content-Type-Options', 'nosniff');
    // URL versionada (?v=0.8.0) pode ficar guardada no aparelho por 1 ano;
    // sem versao, cache curto pra troca de biblioteca nao ficar presa.
    res.set('Cache-Control', req.query.v === VERSAO_BIBLIOTECA_AUDIO
      ? 'private, max-age=31536000, immutable'
      : 'private, max-age=3600');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.type(ARQUIVOS_BIBLIOTECA_AUDIO[arquivo]).send(buf);
  } catch (e) {
    res.set('Cache-Control', 'no-store');
    res.status(502).type('text/plain').send('A biblioteca de gravação de áudio não carregou agora. Recarrega a página daqui a pouco ou anexa o áudio pelo botão +.');
  }
}
app.get('/OpusMediaRecorder.js', (req, res) => servirBibliotecaAudio(req, res, 'OpusMediaRecorder.umd.js'));
app.get('/encoderWorker.js', (req, res) => servirBibliotecaAudio(req, res, 'encoderWorker.umd.js'));
app.get('/OggOpusEncoder.wasm', (req, res) => servirBibliotecaAudio(req, res, 'OggOpusEncoder.wasm'));
const CSS_BALAO = `.balao{white-space:pre-wrap;max-width:min(65%,560px);width:fit-content;padding:7px 10px 8px;border-radius:8px;margin:3px 0;box-shadow:0 1px 1px rgba(11,20,26,.13);flex-shrink:0;overflow-wrap:anywhere;word-break:break-word;font-size:14.5px;line-height:1.42;color:#111b21;position:relative}.cliente{background:#fff;align-self:flex-start;border-top-left-radius:0}.eu{background:#ffe4e6;align-self:flex-end;border-top-right-radius:0}.balao audio{width:240px;max-width:100%}.balao img,.balao video{max-width:280px;height:auto;border-radius:6px;display:block}#msgs,#msgsFunil{overflow-anchor:none}.balao a{color:#027eb5}.metaBalao{display:flex;justify-content:flex-end;align-items:center;gap:5px;font-size:11.5px;color:#5b6b73;margin-top:4px;line-height:1.15;min-height:14px}.metaBalao .hora{white-space:nowrap}.ticks{font-size:12.5px;font-weight:700;color:#8696a0;letter-spacing:-2.5px;padding-right:2.5px;white-space:nowrap}.ticksLido{color:#53bdeb}.ticksFalha{color:#c62828;letter-spacing:0;padding-right:0}.erroEnvio{color:#c62828;font-size:11.5px;font-weight:600;margin-top:4px;line-height:1.35}
.balao.enviando{opacity:.82}
.ticksEnviando{font-size:11px;color:#8696a0;letter-spacing:0;padding-right:0}
.btnTentarDeNovo{margin-top:6px;border:1px solid #dc2626;background:#fff;color:#b91c1c;border-radius:999px;padding:4px 12px;font-size:12.5px;font-weight:700;cursor:pointer;font-family:inherit}
.btnTentarDeNovo:hover{background:#fff1f2}
.balao.comReacao{margin-bottom:15px}
.assinaturaBalao{font-size:.85em;color:#667781;line-height:1.35;margin-bottom:2px}
.reacaoBalao{position:absolute;bottom:-11px;background:#fff;border:1px solid #e9edef;border-radius:999px;padding:1px 6px;font-size:13px;line-height:1.35;box-shadow:0 1px 2px rgba(11,20,26,.2);z-index:2}
.cliente .reacaoBalao{left:8px}.eu .reacaoBalao{right:8px}
#seletorReacao{position:fixed;z-index:60;display:flex;align-items:center;gap:2px;background:#fff;border:1px solid #e9edef;border-radius:999px;padding:5px 8px;box-shadow:0 8px 28px rgba(11,20,26,.28)}
#seletorReacao button{border:0;background:transparent;font-size:22px;line-height:1;padding:5px;cursor:pointer;border-radius:50%}
#seletorReacao button:hover{background:#ffe4e6;transform:scale(1.15)}
#seletorReacao button.atual{background:#ffe4e6;outline:2px solid #dc2626}
#seletorReacao .tirarReacao{font-size:13px;font-weight:700;color:#b91c1c;padding:7px 9px;border-radius:999px}
#seletorReacao .btnEncaminhar{font-size:13px;font-weight:700;color:#7a1220;padding:7px 10px;border-radius:999px;background:#fff1f2}
.seloEncaminhada{font-size:11.5px;font-style:italic;color:#8696a0;margin-bottom:2px}
#modalEncaminhar{position:fixed;inset:0;z-index:90;background:rgba(11,20,26,.45);display:flex;align-items:flex-end;justify-content:center}
#caixaEncaminhar{background:#fff;width:min(440px,100vw);max-height:82vh;display:flex;flex-direction:column;border-radius:16px 16px 0 0;box-shadow:0 -8px 32px rgba(11,20,26,.3)}
@media(min-width:769px){#modalEncaminhar{align-items:center}#caixaEncaminhar{border-radius:16px}}
#caixaEncaminhar .cabEncaminhar{padding:16px 18px 8px;font-size:16px;font-weight:700;color:#111b21}
#caixaEncaminhar .subEncaminhar{padding:0 18px 10px;font-size:13px;color:#667781}
#caixaEncaminhar .previaEncaminhar{margin:0 18px 10px;padding:10px 12px;background:#f0f2f5;border-left:4px solid #16a34a;border-radius:8px;font-size:13.5px;color:#3b4a54;white-space:pre-wrap;overflow-wrap:anywhere;max-height:110px;overflow-y:auto}
#caixaEncaminhar .previaEncaminhar b{display:block;font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:#8696a0;margin-bottom:3px}
.itemEncaminhar.jaEnviado{opacity:.55}
#buscaEncaminhar{margin:0 18px 10px;padding:10px 14px;font-size:15px;border:1px solid #d1d7db;border-radius:999px;font-family:inherit}
#listaEncaminhar{overflow-y:auto;padding:0 8px}
.itemEncaminhar{display:flex;align-items:center;gap:12px;width:100%;box-sizing:border-box;padding:10px;border:0;background:transparent;text-align:left;cursor:pointer;border-radius:10px;font-family:inherit}
.itemEncaminhar:hover{background:#f5f6f6}
.itemEncaminhar .avatarEnc{width:42px;height:42px;border-radius:50%;background:#dfe5e7;color:#54656f;display:flex;align-items:center;justify-content:center;font-weight:700;flex-shrink:0}
.itemEncaminhar .nomeEnc{font-size:15px;color:#111b21}
.itemEncaminhar .telEnc{font-size:12.5px;color:#8696a0}
.itemEncaminhar .janelaEnc{font-size:11px;font-weight:700;color:#b45309}
.itemEncaminhar .marcaEnc{margin-left:auto;width:24px;height:24px;border-radius:50%;border:2px solid #cbd5d1;color:#fff;display:flex;align-items:center;justify-content:center;font-size:14px;flex-shrink:0}
.itemEncaminhar.selecionado .marcaEnc{background:#16a34a;border-color:#16a34a}
#rodapeEncaminhar{display:flex;gap:10px;padding:14px 18px calc(14px + env(safe-area-inset-bottom))}
#rodapeEncaminhar button{flex:1;padding:12px;border-radius:999px;font-size:15px;font-weight:700;cursor:pointer;font-family:inherit}
#btnCancelarEncaminhar{background:#f0f2f5;color:#3b4a54;border:0}
#btnEnviarEncaminhar{background:#16a34a;color:#fff;border:0}
#btnEnviarEncaminhar:disabled{background:#a7d7b5;cursor:default}
#avisoEncaminhar{position:fixed;left:50%;bottom:84px;transform:translateX(-50%);z-index:100001;max-width:min(560px,calc(100vw - 24px));color:#fff;font-size:13.5px;font-weight:600;line-height:1.35;padding:10px 16px;border-radius:12px;box-shadow:0 10px 32px rgba(11,20,26,.35);opacity:0;transition:opacity .35s ease;text-align:center;pointer-events:none}
.areaMsgs{flex:1;display:flex;flex-direction:column;position:relative;min-height:0}
.btnDescerFim{position:absolute;right:16px;bottom:16px;width:42px;height:42px;padding:0;border:0;border-radius:50%;background:#fff;color:#3b4a54;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 8px rgba(11,20,26,.28),0 0 0 1px rgba(11,20,26,.04);z-index:5}
.btnDescerFim:hover{background:#f5f6f6}
.btnDescerFim svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
.seloNovasFim{position:absolute;top:-7px;right:-5px;min-width:20px;height:20px;padding:0 5px;box-sizing:border-box;border-radius:999px;background:#dc2626;color:#fff;font-size:11.5px;font-weight:700;line-height:20px;text-align:center;box-shadow:0 1px 3px rgba(11,20,26,.3);pointer-events:none}
body.sem-conversa .btnDescerFim{display:none!important}
.balao img.fotoBalao{cursor:zoom-in}.midiaQuebrada{display:flex;align-items:center;gap:8px;background:rgba(0,0,0,.06);border:1px dashed #b6c2c9;color:#54656f;border-radius:8px;padding:14px 12px;font-size:13px;font-weight:600;min-width:180px;white-space:normal}
#fotoAmpliada{position:fixed;inset:0;z-index:100002;background:rgba(0,0,0,.92);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;cursor:zoom-out}
#fotoAmpliada img{max-width:100%;max-height:100%;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,.5)}
#fotoAmpliada button{position:absolute;top:calc(12px + env(safe-area-inset-top));right:14px;width:42px;height:42px;border:0;border-radius:50%;background:rgba(255,255,255,.16);color:#fff;font-size:20px;cursor:pointer}
@media (hover:none){.balao{-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}}`;
const JS_BALAO = `function tsBalao(m){
  const candidatos=[m.ts,m.criado_em,m.created_at,m.data,m.hora,m.statusTs];
  for(let i=0;i<candidatos.length;i++){
    const v=candidatos[i];if(v===undefined||v===null||v==='')continue;
    let t=Number(v);
    if(!isNaN(t)&&t>0){if(t<10000000000)t=t*1000;return t}
    t=Date.parse(String(v));if(!isNaN(t)&&t>0)return t;
  }
  return 0;
}
function horaBalao(m){
  const t=tsBalao(m);if(!t)return '';
  try{return new Date(t).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit',timeZone:'America/Sao_Paulo'})}catch(e){return ''}
}
function ticksBalao(m){
  if(m.de!=='eu')return '';
  if(!m.status&&m.wamid)m=Object.assign({},m,{status:'sent'});
  if(!m.status)return '';
  if(m.status==='failed')return '<span class="ticks ticksFalha" title="'+esc(m.erroStatus||'Não entregou')+'">⚠️</span>';
  if(m.status==='read')return '<span class="ticks ticksLido" title="Lido">✓✓</span>';
  if(m.status==='delivered')return '<span class="ticks" title="Entregue">✓✓</span>';
  if(m.status==='sent')return '<span class="ticks" title="Enviado">✓</span>';
  if(m.status==='sending')return '<span class="ticks ticksEnviando" title="Enviando...">🕐</span>';
  return '';
}
function rodapeBalao(m){
  const hora=horaBalao(m),ticks=ticksBalao(m);
  let html='';
  if(hora||ticks)html+='<div class="metaBalao"><span class="hora">'+hora+'</span>'+ticks+'</div>';
  if(m.de==='eu'&&m.status==='failed'){html+='<div class="erroEnvio">⚠️ Não entregou'+(m.erroStatus?': '+esc(m.erroStatus):'')+'</div>';
    if(m.idLocal)html+='<button type="button" class="btnTentarDeNovo" onclick="tentarDeNovoEnvio(\\''+esc(m.idLocal)+'\\')">↻ Tentar de novo</button>';}
  return html;
}
function seloReacaoBalao(m){
  const partes=[];
  if(m.reacaoCliente)partes.push('<span title="Reação do cliente">'+esc(m.reacaoCliente)+'</span>');
  if(m.reacaoOperador)partes.push('<span title="Sua reação">'+esc(m.reacaoOperador)+'</span>');
  return partes.length?'<span class="reacaoBalao">'+partes.join('')+'</span>':'';
}
// Sem icone permanente na bolha (igual WhatsApp): os dados da reacao
// vao escondidos no proprio balao e a barrinha so abre no clique
// (desktop) ou no toque longo (celular).
function chaveBalao(m){
  if(m.wamid)return 'w:'+m.wamid;
  if(m.idLocal)return 'l:'+m.idLocal;
  if(m.seq)return 's:'+m.seq;
  return 't:'+(Number(m.ts)||0)+'|'+(m.de||'')+'|'+(m.tipo||'')+'|'+String(m.texto||'').slice(0,80)+'|'+(m.midiaId||'');
}
function novasClienteDesde(anteriores,atuais){
  var contagem={};
  (anteriores||[]).forEach(function(m){var k=chaveBalao(m);contagem[k]=(contagem[k]||0)+1});
  var novas=0;
  (atuais||[]).forEach(function(m){var k=chaveBalao(m);
    if(contagem[k]>0)contagem[k]--;else if(m.de==='cliente')novas++});
  return novas;
}
function atributosBalao(m){
  var chave=' data-chave="'+esc(chaveBalao(m))+'"';
  if(m.status==='failed')return chave+(m.idLocal?' data-id-local="'+esc(m.idLocal)+'" data-ts="'+(Number(m.ts)||0)+'"':'');
  var temConteudo=!!(m.midiaId||String(m.texto||'').trim());
  if(!m.wamid&&!temConteudo)return chave;
  return chave+' data-wamid="'+esc(m.wamid||'')+'" data-reacao="'+esc(m.reacaoOperador||'')+'" data-ts="'+(Number(m.ts)||0)+'"'+(m.idLocal?' data-id-local="'+esc(m.idLocal)+'"':'')+(temConteudo?' data-encaminhavel="1"':'');
}
function textoBalao(m){
  var texto=String(m.texto==null?'':m.texto);
  if(m.de!=='eu')return esc(texto);
  var linhas=texto.split(String.fromCharCode(10));
  if(linhas.length<2)return esc(texto);
  var primeira=linhas[0].trim();
  var conhecidas=['Guaraci | Vivaz:','*Guaraci | Vivaz:*','Guaraci Mariano | Vivaz:','*Guaraci Mariano | Vivaz:*'];
  var ehAssinatura=conhecidas.indexOf(primeira)>=0||(primeira.length>3&&primeira.charAt(0)==='*'&&primeira.slice(-2)===':*');
  if(!ehAssinatura)return esc(texto);
  var nome=primeira;
  if(nome.charAt(0)==='*')nome=nome.slice(1);
  if(nome.slice(-2)===':*')nome=nome.slice(0,-2);
  else if(nome.slice(-1)===':')nome=nome.slice(0,-1);
  return '<div class="assinaturaBalao">'+esc(nome)+':</div>'+esc(linhas.slice(1).join(String.fromCharCode(10)));
}
function avisoExpiracaoMidia(m){
  // A Meta apaga a midia em ~30 dias. Avisa antes pra ele baixar a tempo
  // (guardar copia de tudo no Neon estouraria o banco/backup).
  if(!m.midiaId||!m.ts)return '';
  var dias=Math.floor((Date.now()-m.ts)/86400000);
  if(dias>=30)return '<div style="color:#c62828;font-size:11.5px;font-weight:600;margin-top:4px">⚠️ Essa mídia já passou de 30 dias e a Meta pode ter apagado. Se não baixar, pede pro cliente mandar de novo.</div>';
  if(dias>=23)return '<div style="color:#b45309;font-size:11.5px;font-weight:600;margin-top:4px">⏳ Baixa logo: a Meta apaga essa mídia em uns '+(30-dias)+' dias.</div>';
  return '';
}
function linkBaixarMidia(m){
  var d=new Date(m.ts||Date.now());
  var data=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  var nomes={image:'foto-cliente-'+data,video:'video-cliente-'+data,audio:'audio-cliente-'+data,sticker:'figurinha-'+data};
  var nome=nomes[m.tipo]||String(m.texto||'documento').replace(/^📄\s*/,'').trim()||'documento';
  return '<a class="baixarMidia" href="/api/midia/'+encodeURIComponent(m.midiaId)+'?baixar=1&nome='+encodeURIComponent(nome)+'" download>⬇ Baixar</a>';
}
function conteudoModeloBalao(m){
  var reg=m.modeloInfo||null;
  var texto=String(m.texto==null?'':m.texto);
  var nomeModelo=reg&&reg.nome?reg.nome:'';
  var campanha=reg&&reg.campanha?reg.campanha:'';
  var resto=texto;
  var achado=resto.match(/^\\[campanha: ([^\\]]+)\\]\\s*/);
  if(achado){if(!campanha)campanha=achado[1];resto=resto.slice(achado[0].length)}
  achado=resto.match(/^\\[modelo: ([^\\]]+)\\]\\s*/);
  if(achado){if(!nomeModelo)nomeModelo=achado[1];resto=resto.slice(achado[0].length)}
  if(!reg&&!achado&&m.tipo!=='template')return null;
  var corpo=(reg&&reg.texto)?reg.texto:resto;
  var html='<div style="font-size:11px;font-weight:700;color:#7f1d1d;margin-bottom:4px">📋 Modelo'+(nomeModelo?': '+esc(nomeModelo):'')+(campanha?' · '+esc(campanha):'')+'</div>';
  var cab=reg&&reg.cabecalho;
  if(cab&&(cab.midiaId||cab.link)){
    var src=cab.midiaId?('/api/midia/'+encodeURIComponent(cab.midiaId)):cab.link;
    if(cab.tipo==='image')html+='<img class="fotoBalao" alt="Foto do modelo" title="Toca pra ampliar" src="'+esc(src)+'" onclick="ampliarFoto(event,this)" onerror="midiaQuebrada(this,\\'Foto\\')">';
    else if(cab.tipo==='video')html+='<video controls src="'+esc(src)+'" onerror="midiaQuebrada(this,\\'Vídeo\\')"></video>';
    else if(cab.tipo==='document')html+='<a href="'+esc(src)+'" target="_blank" rel="noopener">📄 '+esc(cab.nome||'Documento do modelo')+'</a><br>';
    if(cab.midiaId)html+='<a class="baixarMidia" href="/api/midia/'+encodeURIComponent(cab.midiaId)+'?baixar=1" download>⬇ Baixar</a>';
  }
  if(corpo)html+=esc(corpo);
  var botoes=(reg&&Array.isArray(reg.botoes))?reg.botoes:[];
  if(botoes.length)html+='<div style="margin-top:7px;display:flex;flex-wrap:wrap;gap:5px">'+botoes.map(function(b){return '<span style="border:1px solid #d1d7db;background:#fff;color:#7f1d1d;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:600">'+esc(b)+'</span>'}).join('')+'</div>';
  return html;
}
function midiaQuebrada(el,rotulo){
  if(!el||!el.parentNode)return;
  var d=document.createElement('div');d.className='midiaQuebrada';
  d.textContent='⚠️ '+(rotulo||'Mídia')+' não carregou. Pode ter expirado na Meta — pede pro cliente mandar de novo.';
  el.parentNode.replaceChild(d,el);
}
function fecharFotoAmpliada(){var o=document.getElementById('fotoAmpliada');if(o)o.remove()}
function ampliarFoto(ev,img){
  if(ev){ev.stopPropagation();ev.preventDefault()}
  if(window.__toqueLongoEm&&Date.now()-window.__toqueLongoEm<900)return;
  if(!img||!img.src)return;
  fecharFotoAmpliada();
  var o=document.createElement('div');o.id='fotoAmpliada';o.setAttribute('role','dialog');o.setAttribute('aria-label','Foto ampliada');
  var grande=document.createElement('img');grande.src=img.src;grande.alt=img.alt||'Foto do cliente';
  grande.onerror=function(){fecharFotoAmpliada();midiaQuebrada(img,'Foto')};
  var fechar=document.createElement('button');fechar.type='button';fechar.textContent='×';fechar.title='Fechar foto';
  fechar.onclick=function(e){e.stopPropagation();fecharFotoAmpliada()};
  o.appendChild(grande);o.appendChild(fechar);
  o.onclick=function(){fecharFotoAmpliada()};
  document.body.appendChild(o);
}
function conteudoBalao(m){
  const cab=(m.operador?'<div style="font-size:11px;font-weight:bold;color:#c81e1e;margin-bottom:3px">👤 '+esc(m.operador)+'</div>':'');
  if(m.tipo==='location'&&m.localizacao&&isFinite(Number(m.localizacao.latitude))&&isFinite(Number(m.localizacao.longitude))){
    var nomeLoc=String(m.localizacao.name||'').trim(),endLoc=String(m.localizacao.address||'').trim();
    var rotuloLoc='📍 '+([nomeLoc,endLoc].filter(Boolean).join(String.fromCharCode(10))||String(m.texto||'Localização').replace(/^📍\\s*/,''));
    return cab+'<a href="https://www.google.com/maps?q='+Number(m.localizacao.latitude)+','+Number(m.localizacao.longitude)+'" target="_blank" rel="noopener">'+esc(rotuloLoc)+'<br><small>Abrir no mapa</small></a>'+rodapeBalao(m)+seloReacaoBalao(m);
  }
  if(m.tipo==='location')return cab+'<a href="https://www.google.com/maps/search/'+encodeURIComponent(String(m.texto||'').replace(/^📍\\s*/,''))+'" target="_blank" rel="noopener">'+esc(m.texto||'📍 Localização')+'<br><small>Abrir no mapa</small></a>'+rodapeBalao(m)+seloReacaoBalao(m);
  const rodape=rodapeBalao(m)+seloReacaoBalao(m);
  if(m.midiaId && m.tipo==='audio') return cab+'<audio controls src="/api/midia/'+m.midiaId+'" onerror="midiaQuebrada(this,\\'Áudio\\')"></audio>'+linkBaixarMidia(m)+avisoExpiracaoMidia(m)+rodape;
  var legendaMidia=['📷 Foto','📷 Foto enviada','🎥 Vídeo','🎥 Vídeo enviado','Figurinha'].indexOf(String(m.texto||'').trim())>=0?'':textoBalao(m);
  if(m.midiaId && (m.tipo==='image'||m.tipo==='sticker')) return cab+'<img class="fotoBalao" alt="Foto do cliente" title="Toca pra ampliar" src="/api/midia/'+m.midiaId+'" onclick="ampliarFoto(event,this)" onerror="midiaQuebrada(this,\\'Foto\\')">'+legendaMidia+linkBaixarMidia(m)+avisoExpiracaoMidia(m)+rodape;
  if(m.midiaId && m.tipo==='video') return cab+'<video controls src="/api/midia/'+m.midiaId+'" onerror="midiaQuebrada(this,\\'Vídeo\\')"></video>'+legendaMidia+linkBaixarMidia(m)+avisoExpiracaoMidia(m)+rodape;
  if(m.midiaId && m.tipo==='document') return cab+'<a href="/api/midia/'+m.midiaId+'" target="_blank">'+esc(m.texto)+'</a>'+linkBaixarMidia(m)+avisoExpiracaoMidia(m)+rodape;
  var modeloHtml=conteudoModeloBalao(m);
  if(modeloHtml!==null)return cab+modeloHtml+rodape;
  return cab+textoBalao(m)+rodape;
}
var reacaoAlvo=null;
function telefoneDaConversaAberta(){
  try{if(typeof atual!=='undefined'&&atual)return atual}catch(e){}
  try{if(typeof chatAtual!=='undefined'&&chatAtual)return chatAtual}catch(e){}
  const campo=document.getElementById('telefone');
  return campo?campo.value.trim():'';
}
function fecharSeletorReacao(){const s=document.getElementById('seletorReacao');if(s)s.remove();reacaoAlvo=null}
function abrirSeletorReacao(ev,balao){
  if(ev){ev.stopPropagation();ev.preventDefault()}
  const wamid=balao&&balao.dataset?balao.dataset.wamid:'';
  const encaminhavel=balao&&balao.dataset&&balao.dataset.encaminhavel==='1';
  if(!wamid&&!encaminhavel)return;
  const jaAberto=document.getElementById('seletorReacao');
  if(jaAberto&&reacaoAlvo&&reacaoAlvo.wamid===wamid&&(reacaoAlvo.idLocal||'')===(balao.dataset.idLocal||'')){fecharSeletorReacao();return}
  fecharSeletorReacao();
  var previaBalao='';
  try{var cloneBalao=balao.cloneNode(true);
    cloneBalao.querySelectorAll('.metaBalao,.reacaoBalao,.erroEnvio,button,a.baixarMidia').forEach(function(e){e.remove()});
    previaBalao=String(cloneBalao.textContent||'').replace(/\\s+/g,' ').trim().slice(0,240);
    if(!previaBalao)previaBalao=balao.querySelector('audio')?'🎤 Áudio':balao.querySelector('video')?'🎥 Vídeo':balao.querySelector('img')?'📷 Foto':'Mensagem';
  }catch(e){}
  reacaoAlvo={wamid:wamid,idLocal:balao.dataset.idLocal||'',ts:Number(balao.dataset.ts)||0,encaminhavel:encaminhavel,telefone:telefoneDaConversaAberta(),atual:(balao.dataset.reacao||''),previa:previaBalao,textoCopiar:previaBalao};
  const emojis=['❤️','👍','😂','😮','😢','🙏'];
  const caixa=document.createElement('div');caixa.id='seletorReacao';
  caixa.innerHTML=(wamid?emojis.map(function(e){
    return '<button type="button" class="'+(e===reacaoAlvo.atual?'atual':'')+'" title="Reagir com '+e+'" onclick="enviarReacao(this.textContent)">'+e+'</button>';
  }).join('')+(reacaoAlvo.atual?'<button type="button" class="tirarReacao" onclick="enviarReacao()">Remover</button>':''):'')
  +(previaBalao?'<button type="button" class="btnEncaminhar" title="Copiar texto da mensagem" onclick="copiarTextoBalao()">⧉ Copiar</button>':'')
  +(encaminhavel?'<button type="button" class="btnEncaminhar" title="Encaminhar pra outro cliente" onclick="abrirEncaminhar()">↪ Encaminhar</button>':'');
  document.body.appendChild(caixa);
  const r=balao.getBoundingClientRect(),largura=caixa.offsetWidth,altura=caixa.offsetHeight;
  let x=Math.min(Math.max(8,r.left+r.width/2-largura/2),window.innerWidth-largura-8);
  let y=r.top-altura-8;
  if(y<8)y=Math.min(r.top+8,window.innerHeight-altura-8);
  if(y<8)y=8;
  caixa.style.left=x+'px';caixa.style.top=y+'px';
}
async function copiarTextoBalao(){
  const texto=reacaoAlvo&&reacaoAlvo.textoCopiar?reacaoAlvo.textoCopiar:'';
  fecharSeletorReacao();if(!texto)return;
  try{await navigator.clipboard.writeText(texto);
    if(typeof avisoEmbaixo==='function')avisoEmbaixo('Texto copiado.');}
  catch(e){
    const ta=document.createElement('textarea');ta.value=texto;ta.style.position='fixed';ta.style.opacity='0';
    document.body.appendChild(ta);ta.select();
    try{document.execCommand('copy');if(typeof avisoEmbaixo==='function')avisoEmbaixo('Texto copiado.')}
    catch(err){if(typeof avisoEmbaixo==='function')avisoEmbaixo('Não consegui copiar agora.')}
    ta.remove();}}
async function enviarReacao(emoji){
  emoji=emoji||'';
  if(!reacaoAlvo)return;
  const alvo=reacaoAlvo;fecharSeletorReacao();
  if(emoji&&emoji===alvo.atual)emoji=''; // tocar no mesmo emoji tira a reacao
  try{
    const r=await fetch('/api/reagir',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({telefone:alvo.telefone,wamid:alvo.wamid,emoji:emoji})});
    const d=await r.json().catch(function(){return{}});
    if(!r.ok||d.erro){alert(d.erro||'Não consegui reagir agora. Tenta de novo.');return}
  }catch(e){alert('Não consegui reagir agora: '+e.message);return}
  try{if(typeof abrir==='function'&&alvo.telefone&&(typeof atual==='undefined'||atual===alvo.telefone)){abrir(alvo.telefone,false);return}}catch(e){}
  try{if(typeof carregarChatFunil==='function')carregarChatFunil()}catch(e){}
}
// Reagir igual ao WhatsApp, sem icone parado na bolha:
// - desktop (mouse): clicar na mensagem abre a barrinha de emojis;
// - celular (toque): so o toque longo abre; toque simples e rolar a
//   conversa nao abrem nada sem querer.
// Tocar fora, rolar a conversa ou escolher o emoji fecha a barrinha.
var ignorarCliqueReacao=false;
function ehAparelhoDeToque(){
  try{return !!(window.matchMedia&&window.matchMedia('(hover: none)').matches)}catch(e){return false}
}
function balaoReagivelDe(alvo,permitirMidia){
  if(!alvo||!alvo.closest)return null;
  // Clique (desktop) em controle de audio/video, link ou botao nao abre a
  // barrinha; mas o toque longo (celular) vale tambem em cima da midia
  // recebida (audio, video, foto, documento), igual ao WhatsApp.
  const bloqueio=permitirMidia?'#seletorReacao,input,textarea,select':'#seletorReacao,audio,video,a,button,input,textarea,select';
  if(alvo.closest(bloqueio))return null;
  const balao=alvo.closest('.balao');
  return balao&&balao.dataset&&(balao.dataset.wamid||balao.dataset.encaminhavel==='1')?balao:null;
}
document.addEventListener('click',function(e){
  if(ignorarCliqueReacao){ignorarCliqueReacao=false;return}
  if(e.target.closest&&e.target.closest('#seletorReacao,#modalEncaminhar'))return;
  const balao=ehAparelhoDeToque()?null:balaoReagivelDe(e.target);
  if(balao){
    try{const sel=window.getSelection?String(window.getSelection()):'';if(sel) {fecharSeletorReacao();return}}catch(err){}
    abrirSeletorReacao(e,balao);return;
  }
  fecharSeletorReacao();
});
document.addEventListener('keydown',function(e){if(e.key==='Escape'){fecharFotoAmpliada();fecharSeletorReacao();fecharEncaminhar()}});
// Rolar a conversa fecha a barrinha (capture pega a rolagem interna).
document.addEventListener('scroll',function(e){if(e.target&&e.target.id==='listaEncaminhar')return;fecharSeletorReacao()},true);
// Toque longo na mensagem abre o seletor (igual segurar no WhatsApp).
var timerToqueLongo=null,inicioToqueLongo=null;
document.addEventListener('pointerdown',function(e){
  const balao=balaoReagivelDe(e.target,true);
  if(!balao)return;
  clearTimeout(timerToqueLongo);
  inicioToqueLongo={x:e.clientX||0,y:e.clientY||0};
  timerToqueLongo=setTimeout(function(){
    ignorarCliqueReacao=true;window.__toqueLongoEm=Date.now();
    abrirSeletorReacao(null,balao);
  },550);
});
document.addEventListener('pointermove',function(e){
  // Tremidinha do dedo nao cancela; rolar a conversa (passou de 12px) cancela.
  if(!inicioToqueLongo)return;
  if(Math.abs((e.clientX||0)-inicioToqueLongo.x)>12||Math.abs((e.clientY||0)-inicioToqueLongo.y)>12){
    clearTimeout(timerToqueLongo);inicioToqueLongo=null;
  }
});
['pointerup','pointercancel'].forEach(function(tipo){
  document.addEventListener(tipo,function(){clearTimeout(timerToqueLongo);inicioToqueLongo=null});
});

// ===== Encaminhar mensagem (igual WhatsApp, ate 5 destinos) =====
var encaminharAlvo=null,encaminharDestinos=[],encaminharConversas=[],encaminharEnviados={},encaminharChaves={},encaminhandoAgora=false;
function avisoEncaminhar(msg,erro){
  var el=document.getElementById('avisoEncaminhar');
  if(!el){el=document.createElement('div');el.id='avisoEncaminhar';el.setAttribute('role','alert');document.body.appendChild(el)}
  el.textContent=msg;el.style.background=erro?'#b91c1c':'#15803d';el.style.opacity='1';
  if(el._timer)clearTimeout(el._timer);
  el._timer=setTimeout(function(){el.style.opacity='0';
    el._timer=setTimeout(function(){if(el.parentNode)el.remove()},360)},erro?7000:3000);
}
function fecharEncaminhar(){if(encaminhandoAgora)return;const m=document.getElementById('modalEncaminhar');if(m)m.remove();encaminharAlvo=null;encaminharDestinos=[];encaminharEnviados={};encaminharChaves={}}
async function abrirEncaminhar(){
  if(!reacaoAlvo)return;
  encaminharAlvo={origem:reacaoAlvo.telefone,wamid:reacaoAlvo.wamid,idLocal:reacaoAlvo.idLocal||'',ts:reacaoAlvo.ts,previa:reacaoAlvo.previa||''};
  fecharSeletorReacao();
  encaminharDestinos=[];encaminharEnviados={};encaminharChaves={};
  let lista=[];
  try{if(typeof listaAtual!=='undefined'&&Array.isArray(listaAtual)&&listaAtual.length)lista=listaAtual}catch(e){}
  if(!lista.length){
    try{const r=await fetch('/api/conversas',{cache:'no-store'});lista=await r.json()}catch(e){lista=[]}
  }
  encaminharConversas=(Array.isArray(lista)?lista:[]).filter(function(c){
    if(!c||!c.telefone)return false;
    if(c.telefone===encaminharAlvo.origem)return false; // nao encaminha pra propria origem
    if(c.arquivada)return false;
    try{if(typeof cacheArquivadas!=='undefined'&&cacheArquivadas[c.telefone])return false}catch(e){}
    return true});
  const modal=document.createElement('div');modal.id='modalEncaminhar';
  modal.innerHTML='<div id="caixaEncaminhar" role="dialog" aria-label="Encaminhar mensagem">'
    +'<div class="cabEncaminhar">Encaminhar pra...</div>'
    +'<div class="subEncaminhar">Escolhe até 5 clientes. Quem estiver fora da janela de 24h não recebe (só modelo aprovado).</div>'
    +(encaminharAlvo.previa?'<div class="previaEncaminhar"><b>Mensagem</b>'+esc(encaminharAlvo.previa)+'</div>':'')
    +'<input id="buscaEncaminhar" placeholder="Buscar pelo nome ou número" oninput="renderizarDestinosEncaminhar()">'
    +'<div id="listaEncaminhar"></div>'
    +'<div id="rodapeEncaminhar"><button type="button" id="btnCancelarEncaminhar" onclick="fecharEncaminhar()">Cancelar</button>'
    +'<button type="button" id="btnEnviarEncaminhar" onclick="confirmarEncaminhar()" disabled>Encaminhar</button></div></div>';
  modal.addEventListener('click',function(e){if(e.target===modal)fecharEncaminhar()});
  document.body.appendChild(modal);
  renderizarDestinosEncaminhar();
  const busca=document.getElementById('buscaEncaminhar');if(busca)busca.focus();
}
function renderizarDestinosEncaminhar(){
  const caixa=document.getElementById('listaEncaminhar');if(!caixa)return;
  const rolagemAntes=caixa.scrollTop;
  const semAcentoEnc=function(t){return String(t||'').normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase()};
  const termo=semAcentoEnc(String((document.getElementById('buscaEncaminhar')||{}).value||'').trim());
  const termoNum=termo.replace(/\\D/g,'');
  let filtradas=encaminharConversas.filter(function(c){
    return !termo||semAcentoEnc(c.nome).includes(termo)||(termoNum&&String(c.telefone).includes(termoNum));
  });
  // Ordem original preservada: selecionar nao joga o destino pro topo.
  // Selecionado/ja enviado fora do corte de 80 entra no fim, sem sumir.
  const prioritarias=filtradas.filter(function(c){return encaminharDestinos.includes(c.telefone)||encaminharEnviados[c.telefone]});
  const visiveisEnc=filtradas.slice(0,80);
  prioritarias.forEach(function(c){if(!visiveisEnc.includes(c))visiveisEnc.push(c)});
  filtradas=visiveisEnc;
  caixa.innerHTML=filtradas.length?filtradas.map(function(c){
    const sel=encaminharDestinos.includes(c.telefone);
    const jaFoi=!!encaminharEnviados[c.telefone];
    const janelaFechada=!c.ultimaClienteTs||Date.now()-c.ultimaClienteTs>86400000;
    const bloqueado=janelaFechada&&!jaFoi;
    return '<button type="button" class="itemEncaminhar'+(sel?' selecionado':'')+(jaFoi||bloqueado?' jaEnviado':'')+'" data-telefone="'+esc(c.telefone)+'"'+(jaFoi?' disabled title="Já encaminhada pra esse cliente"':bloqueado?' disabled title="Fora da janela de 24h: só modelo aprovado"':' onclick="alternarDestinoEncaminhar(this.dataset.telefone)"')+'>'
      +'<span class="avatarEnc">'+esc(String(c.nome||'?').trim().charAt(0).toUpperCase())+'</span>'
      +'<span><span class="nomeEnc">'+esc(c.nome||c.telefone)+'</span><br><span class="telEnc">'+esc(c.telefone)+'</span>'
      +(jaFoi?' <span class="janelaEnc">já encaminhada ✓</span>':janelaFechada?' <span class="janelaEnc">janela fechada — só modelo</span>':'')+'</span>'
      +'<span class="marcaEnc">'+(jaFoi?'✓':sel?'✓':'')+'</span></button>';
  }).join(''):'<div style="padding:18px;text-align:center;color:#667781">Nenhum cliente achado.</div>';
  caixa.scrollTop=rolagemAntes;
  const btn=document.getElementById('btnEnviarEncaminhar');
  if(btn){btn.disabled=encaminhandoAgora||!encaminharDestinos.length;
    const jaAlgum=Object.keys(encaminharEnviados).length>0;
    btn.textContent=encaminhandoAgora?'Encaminhando...':encaminharDestinos.length?(jaAlgum?'Tentar de novo ('+encaminharDestinos.length+')':'Encaminhar ('+encaminharDestinos.length+')'):'Encaminhar'}
  const btnCancelar=document.getElementById('btnCancelarEncaminhar');
  if(btnCancelar)btnCancelar.disabled=encaminhandoAgora;
}
function alternarDestinoEncaminhar(telefone){
  if(encaminhandoAgora||encaminharEnviados[telefone])return;
  const i=encaminharDestinos.indexOf(telefone);
  if(i>=0)encaminharDestinos.splice(i,1);
  else{
    if(encaminharDestinos.length>=5){avisoEncaminhar('No WhatsApp dá pra encaminhar pra até 5 clientes por vez.',true);return}
    encaminharDestinos.push(telefone);
  }
  renderizarDestinosEncaminhar();
}
async function confirmarEncaminhar(){
  if(!encaminharAlvo||!encaminharDestinos.length||encaminhandoAgora)return;
  encaminhandoAgora=true;
  const destinosTentativa=encaminharDestinos.slice();
  destinosTentativa.forEach(function(tel){
    if(!encaminharChaves[tel])
      encaminharChaves[tel]='enc'+Date.now().toString(36)+Math.random().toString(36).slice(2,10)+tel.slice(-4);
  });
  renderizarDestinosEncaminhar();
  try{
    const r=await fetch('/api/encaminhar',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({origem:encaminharAlvo.origem,wamid:encaminharAlvo.wamid,idLocal:encaminharAlvo.idLocal,ts:encaminharAlvo.ts,destinos:destinosTentativa,chaves:encaminharChaves})});
    const d=await r.json().catch(function(){return{}});
    if(!r.ok||d.erro){avisoEncaminhar(d.erro||'Não consegui encaminhar agora. Tenta de novo.',true);return}
    const resultados=d.resultados||[];
    const enviados=resultados.filter(function(x){return x.ok});
    const falhas=resultados.filter(function(x){return !x.ok});
    enviados.forEach(function(x){encaminharEnviados[x.telefone]=true});
    // Sucesso parcial: quem ja recebeu sai da selecao e fica travado;
    // o retry so tenta quem falhou (sem duplicar pra quem ja foi).
    encaminharDestinos=encaminharDestinos.filter(function(tel){return !encaminharEnviados[tel]});
    try{if(typeof carregarLista==='function')carregarLista()}catch(e){}
    // So recarrega a conversa aberta se ela foi um dos destinos;
    // reabrir a origem mexia na rolagem de quem lia historico.
    try{const telAberta=telefoneDaConversaAberta();
      if(telAberta&&enviados.some(function(x){return x.telefone===telAberta})&&typeof abrir==='function')abrir(telAberta,false)}catch(e){}
    if(enviados.length&&!falhas.length){
      encaminhandoAgora=false;fecharEncaminhar();
      avisoEncaminhar(enviados.length===1?'Encaminhada pra '+enviados[0].nome+' ✓':'Encaminhada pra '+enviados.length+' clientes ✓');
    }else if(enviados.length){
      avisoEncaminhar('Encaminhada pra '+enviados.length+', mas não foi pra: '+falhas.map(function(f){return f.nome}).join(', ')+'. '+(falhas[0].erro||'')+' Toca em Tentar de novo só pros que faltaram.',true);
    }else{
      avisoEncaminhar(falhas.length?falhas.map(function(f){return f.erro}).join(' '):'Não consegui encaminhar.',true);
    }
  }catch(e){
    // Rede caiu: pode ter enviado e a resposta se perdido. As chaves
    // idempotentes fazem o retry nao duplicar quem ja recebeu.
    avisoEncaminhar('Não consegui confirmar o encaminhamento: '+e.message+'. Toca em Tentar de novo — quem já recebeu não recebe de novo.',true);
  }finally{
    encaminhandoAgora=false;
    renderizarDestinosEncaminhar();
  }
}
// ===== Setinha de descer pra ultima mensagem (igual WhatsApp) =====
// Botao circular branco no canto inferior direito da area de mensagens:
// aparece so quando a conversa nao esta no fim, some ao chegar na ultima
// mensagem, o toque rola suavemente ate o fim e o selinho vermelho conta
// as mensagens novas do cliente que chegaram com ele rolado pra cima.
var estadosSetaDescer={};
function caixaEstaNoFim(caixa){
  return caixa.scrollHeight-caixa.scrollTop-caixa.clientHeight<80;
}
// Desce pra ultima mensagem e CONFIRMA depois que o layout assenta.
// No celular a conversa fica escondida enquanto ele esta na lista
// (display:none zera scrollTop/clientHeight) e a transicao/teclado
// mudam a altura depois do primeiro scroll: sem reconfirmar no
// proximo frame e alguns ms depois, a tela parava la em cima.
// Se ele rolar pra cima nesse meio-tempo (querFim=false), cancela.
function descerProFim(caixa){
  if(!caixa)return;
  const estado=Object.values(estadosSetaDescer).find(function(e){return e.caixa===caixa});
  const token=estado?++estado.tokenDescer:0;
  if(estado)estado.querFim=true;
  const aplicar=function(){
    if(estado&&(estado.tokenDescer!==token||!estado.querFim))return;
    caixa.scrollTop=caixa.scrollHeight;
  };
  aplicar();
  if(window.requestAnimationFrame)requestAnimationFrame(function(){aplicar();requestAnimationFrame(aplicar)});
  setTimeout(aplicar,60);
  setTimeout(aplicar,300);
}
// Ancora pra quem esta lendo historico: guarda qual balao esta no
// topo da tela e o deslocamento, pra re-render/midia carregando
// nao empurrar a leitura pra cima nem pra baixo.
function capturarAncoraRolagem(caixa){
  const baloes=caixa.querySelectorAll('.balao');
  for(let i=0;i<baloes.length;i++){
    if(baloes[i].offsetTop+baloes[i].offsetHeight>caixa.scrollTop){
      const chave=baloes[i].dataset?baloes[i].dataset.chave:'';
      let ocorrencia=0;
      for(let j=0;j<i;j++)if(baloes[j].dataset&&baloes[j].dataset.chave===chave)ocorrencia++;
      return {idx:i,chave:chave,ocorrencia:ocorrencia,delta:caixa.scrollTop-baloes[i].offsetTop};
    }
  }
  return null;
}
function restaurarAncoraRolagem(caixa,ancora,rolagemAntiga){
  const baloes=caixa.querySelectorAll('.balao');
  if(ancora&&ancora.chave){
    let vistas=0;
    for(let i=0;i<baloes.length;i++){
      if(baloes[i].dataset&&baloes[i].dataset.chave===ancora.chave){
        if(vistas===(ancora.ocorrencia||0)){caixa.scrollTop=Math.max(0,baloes[i].offsetTop+ancora.delta);return}
        vistas++;
      }
    }
  }
  if(ancora&&baloes[ancora.idx])caixa.scrollTop=Math.max(0,baloes[ancora.idx].offsetTop+ancora.delta);
  else caixa.scrollTop=rolagemAntiga||0;
}
function pintarSetaDescer(estado){
  const mostrar=!!(estado.ativo&&!caixaEstaNoFim(estado.caixa));
  estado.botao.style.display=mostrar?'flex':'none';
  const selo=estado.botao.querySelector('.seloNovasFim');
  if(selo){
    const temNovas=mostrar&&estado.novas>0;
    selo.textContent=estado.novas>99?'99+':String(estado.novas);
    selo.style.display=temNovas?'block':'none';
  }
  estado.botao.title=estado.novas>0
    ?estado.novas+(estado.novas===1?' mensagem nova — descer pra última':' mensagens novas — descer pra última')
    :'Descer pra última mensagem';
}
function instalarSetaDescer(idCaixa,idBotao){
  if(estadosSetaDescer[idCaixa])return estadosSetaDescer[idCaixa];
  const caixa=document.getElementById(idCaixa),botao=document.getElementById(idBotao);
  if(!caixa||!botao)return null;
  const estado={caixa:caixa,botao:botao,novas:0,total:null,ativo:false,querFim:true,tokenDescer:0};
  estadosSetaDescer[idCaixa]=estado;
  caixa.addEventListener('scroll',function(){
    // Rolou pra cima pra ler historico: nao arrastar de volta.
    // Voltou pro fim (ou quase): mensagem nova desce junto.
    estado.querFim=caixa.scrollHeight-caixa.scrollTop-caixa.clientHeight<120;
    if(caixaEstaNoFim(caixa))estado.novas=0;
    pintarSetaDescer(estado);
  });
  // Foto/video carregando depois do render muda a altura da conversa
  // e empurrava a ultima mensagem pra fora da tela (parecia que a
  // tela subia sozinha). Se ele esta no fim, desce junto; se esta
  // lendo historico e a midia esta acima da tela, compensa a altura.
  const midiaCarregou=function(e){
    const alvo=e.target;
    if(!alvo||(alvo.tagName!=='IMG'&&alvo.tagName!=='VIDEO'))return;
    if(estado.querFim)descerProFim(caixa);
    else if(alvo.offsetTop+alvo.offsetHeight<=caixa.scrollTop)caixa.scrollTop+=alvo.offsetHeight;
  };
  caixa.addEventListener('load',midiaCarregou,true);
  caixa.addEventListener('loadedmetadata',midiaCarregou,true);
  botao.addEventListener('click',function(){
    estado.novas=0;
    fecharSeletorReacao();
    estado.querFim=true;
    if(caixa.scrollTo)caixa.scrollTo({top:caixa.scrollHeight,behavior:'smooth'});
    else caixa.scrollTop=caixa.scrollHeight;
    setTimeout(function(){if(estado.querFim)caixa.scrollTop=caixa.scrollHeight},350);
    pintarSetaDescer(estado);
  });
  pintarSetaDescer(estado);
  return estado;
}
// Chamado a cada render da conversa: total de mensagens, se trocou de
// conversa, se a tela foi pro fim e quantas mensagens novas do cliente
// entraram neste render (pra somar no selinho se estiver rolado pra cima).
function sincronizarSetaDescer(idCaixa,idBotao,total,opcoes){
  const estado=instalarSetaDescer(idCaixa,idBotao);
  if(!estado)return;
  opcoes=opcoes||{};
  estado.ativo=true;
  if(opcoes.trocaConversa||estado.total===null)estado.novas=0;
  else if(total>estado.total&&!opcoes.foiProFim&&!caixaEstaNoFim(estado.caixa)){
    estado.novas+=typeof opcoes.novas==='number'?opcoes.novas:total-estado.total;
  }
  if(opcoes.foiProFim||caixaEstaNoFim(estado.caixa))estado.novas=0;
  if(opcoes.foiProFim){estado.querFim=true;descerProFim(estado.caixa)}
  else estado.querFim=caixaEstaNoFim(estado.caixa);
  estado.total=total;
  pintarSetaDescer(estado);
}
function desativarSetaDescer(idCaixa){
  const estado=estadosSetaDescer[idCaixa];
  if(estado){estado.ativo=false;estado.novas=0;pintarSetaDescer(estado);return}
  const botao=document.querySelector('.btnDescerFim');
  if(botao)botao.style.display='none';
}
// SEM recarga automatica por versao: recarregar em loop no PWA do
// iOS pode deixar a tela branca. Pagina nova chega pelos headers
// anti-cache (no-store) ao fechar/reabrir o aplicativo.`;
app.get('/funil', (req, res) => res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Funil de vendas</title><style>
*{box-sizing:border-box}
body{font-family:"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;margin:0;background:#eae6df;color:#111b21}
#topoFunil{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 18px;background:#b91c1c;color:#fff;box-shadow:0 2px 8px rgba(11,20,26,.18)}
#topoFunil h1{font-size:20px;margin:0;font-weight:600}
#topoFunil button{padding:10px 16px;border:0;border-radius:999px;background:#fff;color:#b91c1c;cursor:pointer;font-weight:700;font-family:inherit}
#topoFunil button:hover{background:#ffe4e6}
#funilTriangulo{max-width:780px;margin:0 auto;padding:18px 16px 6px}
#funilTriangulo h2{margin:0 0 4px;font-size:17px;color:#4a0d10;text-align:center}
#funilTriangulo .funilTotal{margin:0 0 12px;text-align:center;color:#667781;font-size:13.5px}
.faixaFunil{display:grid;grid-template-columns:1fr 96px;align-items:center;gap:10px;width:100%;border:0;background:transparent;padding:2px 0;cursor:pointer;font-family:inherit}
.faixaFunil .faixa{margin:0 auto;height:36px;display:flex;align-items:center;justify-content:center;padding:0 26px;color:#fff;font-weight:700;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;clip-path:polygon(2.5% 0,97.5% 0,100% 100%,0 100%);transition:filter .15s,transform .15s}
.faixaFunil:hover .faixa,.faixaFunil:focus-visible .faixa{filter:brightness(1.12);transform:scale(1.015)}
.faixaFunil .qtdFaixa{text-align:left;font-weight:800;color:#4a0d10;font-size:15px;white-space:nowrap}
.faixaFunil .qtdFaixa small{font-weight:600;color:#8696a0;font-size:12.5px}
.coluna.destaqueColuna{outline:3px solid #b91c1c;outline-offset:2px}
@media(max-width:640px){#funilTriangulo{padding:14px 10px 2px}.faixaFunil{grid-template-columns:1fr 76px;gap:6px}.faixaFunil .faixa{height:32px;font-size:12px;padding:0 18px}.faixaFunil .qtdFaixa{font-size:13.5px}}
#quadro{display:flex;gap:14px;padding:16px;overflow-x:auto;align-items:flex-start;min-height:420px}
.coluna{background:#f0f2f5;border:1px solid #d1d7db;border-radius:12px;width:272px;flex-shrink:0;display:flex;flex-direction:column;max-height:72vh;box-shadow:0 1px 3px rgba(11,20,26,.08)}
.coluna.sobre{outline:3px dashed #dc2626;outline-offset:-3px}
.cabecalho{padding:13px 14px;font-weight:600;display:flex;align-items:center;gap:8px;border-bottom:1px solid #e9edef}
.bolinha{width:14px;height:14px;border-radius:50%;flex-shrink:0}
.qtd{margin-left:auto;background:#ffe4e6;color:#b91c1c;border-radius:999px;padding:2px 10px;font-size:13px;font-weight:700}
.cartoes{padding:10px;overflow-y:auto;display:flex;flex-direction:column;gap:9px;min-height:60px}
.cartao{background:#fff;border-radius:10px;padding:11px 12px;cursor:grab;box-shadow:0 1px 2px rgba(11,20,26,.14);border:1px solid #e9edef}
.cartao:hover{box-shadow:0 3px 8px rgba(11,20,26,.16)}
.cartao.arrastando{opacity:.4}
.nome{font-weight:600}.numero{color:#667781;font-size:12px;margin-top:1px}
.ultima{color:#667781;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:4px}
.vazio{color:#8696a0;font-size:13px;text-align:center;padding:14px 0}
#modalChat{display:none;position:fixed;inset:0;background:rgba(11,20,26,.55);z-index:30;align-items:center;justify-content:center;padding:16px}
#caixaChat{background:#fff;border-radius:14px;width:min(560px,96vw);height:min(640px,94vh);display:flex;flex-direction:column;overflow:hidden;box-shadow:0 12px 40px rgba(11,20,26,.3)}
#topoChat{display:flex;justify-content:flex-start;align-items:center;gap:10px;padding:13px 16px;background:#f0f2f5;border-bottom:1px solid #d1d7db;font-weight:600}
#tituloChat{margin-left:0;text-align:left;order:0;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#btnFecharChat{order:1;margin-left:auto}
#btnFecharChat{border:0;background:#e53935;color:#fff;width:34px;height:34px;border-radius:50%;cursor:pointer;font-size:16px;font-weight:bold;flex-shrink:0}
#msgsFunil{flex:1;overflow-y:auto;overflow-x:hidden;padding:18px 6%;display:flex;flex-direction:column;background-color:#efeae2;background-image:radial-gradient(rgba(11,20,26,.05) 1px,transparent 1.5px),radial-gradient(rgba(11,20,26,.04) 1px,transparent 1.5px);background-size:22px 22px;background-position:0 0,11px 11px}
#msgsFunil>.balao:first-child{margin-top:auto}
#msgsFunil::-webkit-scrollbar{width:6px}#msgsFunil::-webkit-scrollbar-track{background:transparent}#msgsFunil::-webkit-scrollbar-thumb{background:rgba(11,20,26,.22);border-radius:3px;border:0}
${CSS_BALAO}
#rodapeChat{display:flex;gap:8px;padding:10px 12px;background:#f0f2f5;border-top:1px solid #e9edef}
#textoFunil{flex:1;padding:12px 18px;border:0;border-radius:24px;font-family:inherit;font-size:15px;box-shadow:0 1px 2px rgba(11,20,26,.08);min-width:0}
#textoFunil:focus{outline:none;box-shadow:0 0 0 2px #dc2626}
#btnEnviarFunil{padding:10px 18px;border:0;border-radius:999px;background:#dc2626;color:#fff;cursor:pointer;font-weight:700;font-family:inherit}
</style></head><body>
<div id="topoFunil"><h1>📊 Funil de vendas</h1><span><button onclick="carregarFunil(true)">🔄 Atualizar</button> <button onclick="window.location.href='/'">💬 Voltar pras conversas</button></span></div>
<section id="funilTriangulo" aria-label="Funil em triângulo"></section>
<div id="quadro"></div>
<div id="modalChat"><div id="caixaChat"><div id="topoChat"><span id="tituloChat"></span><button id="btnFecharChat" onclick="fecharChatFunil()">✕</button></div>
<div class="areaMsgs"><div id="msgsFunil"></div><button type="button" id="btnDescerFimFunil" class="btnDescerFim" style="display:none" aria-label="Descer pra última mensagem" title="Descer pra última mensagem"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 8.5 12 15l6.5-6.5"/></svg><span class="seloNovasFim" style="display:none"></span></button></div><div id="rodapeChat"><input id="textoFunil" placeholder="Digite a mensagem" onkeydown="if(event.key==='Enter')enviarFunil()"><button id="btnEnviarFunil" onclick="enviarFunil()">Enviar</button></div></div></div>
<script>
const CORES=['#e53935','#fb8c00','#fdd835','#43a047','#00acc1','#1e88e5','#5e35b1','#d81b60','#6d4c41','#546e7a'];
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function lerLocal(c,p){try{return JSON.parse(localStorage.getItem(c)||p)}catch(e){return JSON.parse(p)}}
let cacheNomesFunil=lerLocal('nomesEtiquetas','[]'),cacheMapaFunil=lerLocal('etiquetasConversas','{}');
function nomesEtiquetas(){return CORES.map(function(_,i){return cacheNomesFunil[i]||('Etiqueta '+(i+1))})}
let cacheArquivadasFunil=lerLocal('arquivadasConversas','{}');
function arquivadasConversas(){return cacheArquivadasFunil}
let ultimaSyncArquivadasFunil=0,ultimaSyncEtiquetasFunil=0;
async function sincronizarArquivadasFunil(forcar){
const agora=Date.now();
if(!forcar&&agora-ultimaSyncArquivadasFunil<15000)return;
ultimaSyncArquivadasFunil=agora;
try{const d=await(await fetch('/api/arquivadas')).json();
if(!d||d.semBanco||d.erro||!d.mapa)return;
// Mapa vazio tambem e verdade (desarquivou tudo no outro aparelho).
if(JSON.stringify(d.mapa)!==JSON.stringify(cacheArquivadasFunil)){
cacheArquivadasFunil=d.mapa;
try{localStorage.setItem('arquivadasConversas',JSON.stringify(cacheArquivadasFunil))}catch(e){}
assinaturaFunil='';carregarFunil()}}catch(e){}}
async function carregarEtiquetasBancoFunil(forcar){
const agora=Date.now();
if(!forcar&&agora-ultimaSyncEtiquetasFunil<30000)return;
ultimaSyncEtiquetasFunil=agora;
try{const d=await(await fetch('/api/etiquetas')).json();if(d.semBanco||d.erro)return;
if(Object.keys(d.mapa||{}).length||(d.nomes||[]).length){
const antesEtiquetas=JSON.stringify(cacheMapaFunil)+'|'+JSON.stringify(cacheNomesFunil);
cacheMapaFunil=d.mapa||{};if((d.nomes||[]).length)cacheNomesFunil=d.nomes;
if(antesEtiquetas!==JSON.stringify(cacheMapaFunil)+'|'+JSON.stringify(cacheNomesFunil))assinaturaFunil='';
localStorage.setItem('etiquetasConversas',JSON.stringify(cacheMapaFunil));localStorage.setItem('nomesEtiquetas',JSON.stringify(cacheNomesFunil));}}catch(e){}}
let arrastandoTel='',chatAtual='',assinaturaChat='',assinaturaFunil='',assinaturaTrianguloFunil='',etagListaFunil='',etagChatFunil='',seqChatFunil=0;
let nomesFunil={},rascunhosFunil={},chatCarregandoFunil='',limitesCartoesFunil={},enviandoFunil=false,retryFunilAgora={};
function travarChatFunil(travado){const campo=document.getElementById('textoFunil'),btn=document.getElementById('btnEnviarFunil');if(campo){campo.disabled=!!travado;campo.placeholder=travado?'Carregando conversa...':'Digite a mensagem'}if(btn)btn.disabled=!!travado}
/* Funil em triangulo: faixas na ordem das etapas, largura diminuindo por
   POSICAO (100% no topo ate 45% na ultima), mesmo se uma etapa tiver mais
   gente que a de cima. O numero ao lado mostra a quantidade real. */
function desenharTrianguloFunil(colunas,total){
const el=document.getElementById('funilTriangulo');if(!el)return;
const assinaturaTri=total+'|'+colunas.map(function(col){return col.idx+':'+col.nome+':'+(col.clientes?col.clientes.length:0)}).join(';');
if(assinaturaTri===assinaturaTrianguloFunil&&el.children.length)return;
assinaturaTrianguloFunil=assinaturaTri;
const n=colunas.length;
el.innerHTML='<h2>Funil de vendas</h2><p class="funilTotal">'+total+(total===1?' pessoa':' pessoas')+' no funil — toca numa faixa pra abrir a etapa</p>'+
colunas.map(function(col,i){
const largura=n>1?Math.round(100-(55*i/(n-1))):100;
const qtd=col.clientes?col.clientes.length:0;
const pct=total?Math.round(qtd*100/total):0;
const textoEscuro=(col.cor==='#fdd835'||col.cor==='#b0bec5')?'color:#3e2723;':'';
return '<button type="button" class="faixaFunil" data-idx="'+col.idx+'" onclick="irParaColunaFunil('+col.idx+')" title="Abrir a etapa '+esc(col.nome)+'">'
+'<span class="faixa" style="width:'+largura+'%;background:'+col.cor+';'+textoEscuro+'">'+esc(col.nome)+'</span>'
+'<span class="qtdFaixa">'+qtd+' <small>• '+pct+'%</small></span></button>'}).join('')}
function irParaColunaFunil(idx){
const col=document.querySelector('.coluna[data-idx="'+idx+'"]');if(!col)return;
document.querySelectorAll('.coluna.destaqueColuna').forEach(function(c){c.classList.remove('destaqueColuna')});
col.classList.add('destaqueColuna');
setTimeout(function(){col.classList.remove('destaqueColuna')},1800);
const quadro=document.getElementById('quadro');
if(quadro&&quadro.scrollTo){
const destino=quadro.scrollLeft+(col.getBoundingClientRect().left-quadro.getBoundingClientRect().left)-16;
quadro.scrollTo({left:Math.max(0,destino),behavior:'smooth'})}}
async function carregarFunil(forcar){
if(arrastandoTel)return;
sincronizarArquivadasFunil(forcar);
await carregarEtiquetasBancoFunil(forcar);
let lista;
try{const r=await fetch('/api/conversas',{cache:'no-store',headers:(!forcar&&etagListaFunil)?{'If-None-Match':etagListaFunil}:{}});
if(r.status===401){location.href='/login';return}
if(r.status===304){if(!assinaturaFunil)return carregarFunil(true);return}
etagListaFunil=r.headers.get('etag')||'';
lista=await r.json();
if(!r.ok||!Array.isArray(lista))throw new Error('resposta invalida');
}catch(e){const q=document.getElementById('quadro');
if(q&&!q.children.length)q.innerHTML='<div style="padding:18px;color:#c62828;font-weight:600">⚠️ Não consegui carregar. Tentando de novo...</div>';
return}
const nomes=nomesEtiquetas(),mapa=cacheMapaFunil,arq=arquivadasConversas();
lista.forEach(function(c){nomesFunil[c.telefone]=c.nome});
const ativas=lista.filter(function(c){return !arq[c.telefone]});
const colunas=[{idx:-1,nome:'Sem etiqueta',cor:'#b0bec5'}].concat(nomes.map(function(n,i){return{idx:i,nome:n,cor:CORES[i]}}));
colunas.forEach(function(col){col.clientes=ativas.filter(function(c){return col.idx===-1?mapa[c.telefone]===undefined:mapa[c.telefone]===col.idx})});
desenharTrianguloFunil(colunas,ativas.length);
const assinatura=colunas.map(function(col){return col.idx+':'+col.nome+':'+col.clientes.map(function(c){return c.telefone+'|'+c.nome+'|'+(c.ultima?c.ultima.ts+'|'+c.ultima.texto:'')}).join(',')}).join(';');
const quadroEl=document.getElementById('quadro');
if(!forcar&&assinatura===assinaturaFunil&&quadroEl.children.length)return;
assinaturaFunil=assinatura;
const rolagemQuadro=quadroEl.scrollLeft,ancorasCartoes={};
quadroEl.querySelectorAll('.coluna').forEach(function(col){const cx=col.querySelector('.cartoes');if(!cx)return;
const ancora={scrollTop:cx.scrollTop,tel:'',delta:0};
cx.querySelectorAll('.cartao').forEach(function(cartao){
if(!ancora.tel&&cartao.offsetTop+cartao.offsetHeight>cx.scrollTop){ancora.tel=cartao.dataset.tel||'';ancora.delta=cx.scrollTop-cartao.offsetTop}});
ancorasCartoes[col.dataset.idx]=ancora});
quadroEl.innerHTML=colunas.map(function(col){
const clientes=col.clientes;
const limiteColuna=limitesCartoesFunil[col.idx]||60;
const cartoes=clientes.slice(0,limiteColuna).map(function(c){return '<div class="cartao" draggable="true" tabindex="0" role="button" aria-label="Abrir conversa" data-tel="'+c.telefone+'" onclick="abrirCliente(\\''+c.telefone+'\\')"><div class="nome">'+esc(c.nome)+'</div><div class="numero">'+esc(c.telefone)+'</div><div class="ultima">'+(c.ultima?esc(c.ultima.texto):'')+'</div></div>'}).join('')+(clientes.length>limiteColuna?'<button type="button" class="btnTentarDeNovo" style="align-self:center" onclick="mostrarMaisCartoesFunil('+col.idx+')">Mostrar mais ('+(clientes.length-limiteColuna)+' restantes)</button>':'');
return '<div class="coluna" data-idx="'+col.idx+'"><div class="cabecalho"><span class="bolinha" style="background:'+col.cor+'"></span>'+esc(col.nome)+'<span class="qtd">'+clientes.length+'</span></div><div class="cartoes">'+(cartoes||'<div class="vazio">Ninguém aqui</div>')+'</div></div>'}).join('');
quadroEl.scrollLeft=rolagemQuadro;
quadroEl.querySelectorAll('.coluna').forEach(function(col){const cx=col.querySelector('.cartoes'),ancora=ancorasCartoes[col.dataset.idx];
if(!cx||!ancora)return;
const alvo=ancora.tel?cx.querySelector('.cartao[data-tel="'+ancora.tel+'"]'):null;
cx.scrollTop=alvo?Math.max(0,alvo.offsetTop+ancora.delta):ancora.scrollTop});
document.querySelectorAll('.cartao').forEach(function(el){el.addEventListener('dragstart',function(){arrastandoTel=el.dataset.tel;el.classList.add('arrastando')});
el.addEventListener('dragend',function(){el.classList.remove('arrastando');arrastandoTel=''})});
document.querySelectorAll('.coluna').forEach(function(col){
col.addEventListener('dragover',function(e){e.preventDefault();col.classList.add('sobre')});
col.addEventListener('dragleave',function(){col.classList.remove('sobre')});
col.addEventListener('drop',function(e){e.preventDefault();col.classList.remove('sobre');if(!arrastandoTel)return;
const idx=Number(col.dataset.idx),tel=arrastandoTel;
if(idx===-1)delete cacheMapaFunil[tel];else cacheMapaFunil[tel]=idx;
localStorage.setItem('etiquetasConversas',JSON.stringify(cacheMapaFunil));
fetch('/api/etiquetas/conversa',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:tel,etiqueta:idx===-1?null:idx})}).catch(function(){});
arrastandoTel='';assinaturaFunil='';carregarFunil(true)})});}
function mostrarMaisCartoesFunil(idx){limitesCartoesFunil[idx]=(limitesCartoesFunil[idx]||60)+60;assinaturaFunil='';carregarFunil(true)}
${JS_BALAO}
let historicoChatFunil={tel:'',mensagens:[],temMais:false,total:0,proximoCursor:null};
function novasClienteDesdeFunil(anteriores,atuais){
const contagem={};
(anteriores||[]).forEach(function(m){const k=chaveBalao(m);contagem[k]=(contagem[k]||0)+1});
let novas=0;
(atuais||[]).forEach(function(m){const k=chaveBalao(m);
if(contagem[k]>0)contagem[k]--;else if(m.de==='cliente')novas++});
return novas}
function renderizarChatFunil(c,forcarFim,trocaChatFunil,anteriores){
document.getElementById('tituloChat').textContent=c.nome+' ('+c.telefone+')';
const a=chatAtual+':'+c.mensagens.length+':'+(c.mensagens[c.mensagens.length-1]?.ts||0)+':'+c.mensagens.map(function(m){return chaveBalao(m)+(m.status||'')+(m.erroStatus?'!':'')+(m.reacaoOperador||'')+(m.reacaoCliente||'')}).join(',');
const bFunil=document.getElementById('msgsFunil'),estavaNoFimFunil=bFunil.scrollHeight-bFunil.scrollTop-bFunil.clientHeight<120;
const novasClienteFunil=trocaChatFunil?0:novasClienteDesdeFunil(anteriores,c.mensagens);
const foiProFimFunil=trocaChatFunil||!!forcarFim||estavaNoFimFunil;
if(a!==assinaturaChat){assinaturaChat=a;const rolagemFunil=bFunil.scrollTop,ancoraFunil=foiProFimFunil?null:capturarAncoraRolagem(bFunil);
bFunil.innerHTML=(historicoChatFunil.temMais?'<button type="button" class="btnTentarDeNovo" style="align-self:center;margin:8px auto" onclick="carregarAnterioresChatFunil()">⬆ Carregar mensagens anteriores ('+c.mensagens.length+' de '+(historicoChatFunil.total||c.mensagens.length)+')</button>':'')
+c.mensagens.map(function(m){return '<div class="balao '+m.de+((m.reacaoOperador||m.reacaoCliente)?' comReacao':'')+'"'+atributosBalao(m)+'>'+conteudoBalao(m)+'</div>'}).join('');
if(foiProFimFunil)descerProFim(bFunil);else restaurarAncoraRolagem(bFunil,ancoraFunil,rolagemFunil);}
else if(foiProFimFunil)descerProFim(bFunil);
sincronizarSetaDescer('msgsFunil','btnDescerFimFunil',c.mensagens.length,{trocaConversa:trocaChatFunil,foiProFim:foiProFimFunil,novas:novasClienteFunil});}
async function carregarChatFunil(forcarFim){
if(!chatAtual)return;
const tel=chatAtual,minhaSeq=++seqChatFunil;
const anteriores=historicoChatFunil.tel===tel?historicoChatFunil.mensagens:[];
let c;
try{const r=await fetch('/api/conversas/'+tel+'?limite=200',{cache:'no-store',headers:etagChatFunil?{'If-None-Match':etagChatFunil}:{}});
if(r.status===304){if(chatCarregandoFunil===tel){chatCarregandoFunil='';travarChatFunil(false)}return}
etagChatFunil=r.headers.get('etag')||'';
c=await r.json();
if(!r.ok||!c||!Array.isArray(c.mensagens))throw new Error('resposta invalida');
}catch(e){
if(minhaSeq===seqChatFunil&&chatAtual===tel&&chatCarregandoFunil===tel){
document.getElementById('msgsFunil').innerHTML='<div style="align-self:center;margin:auto;text-align:center;background:#fff;padding:16px 20px;border-radius:12px;box-shadow:0 1px 4px rgba(11,20,26,.14)"><div style="font-weight:600;color:#b3261e;margin-bottom:10px">Não consegui carregar essa conversa.</div><button type="button" class="btnTentarDeNovo" onclick="tentarCarregarChatFunil()">↻ Tentar de novo</button></div>'}
return}
if(minhaSeq!==seqChatFunil||chatAtual!==tel)return;
if(chatCarregandoFunil===tel){chatCarregandoFunil='';travarChatFunil(false)}
const trocaChatFunil=historicoChatFunil.tel!==tel;
if(!trocaChatFunil&&c.mensagens.length){
// Mescla por identidade (chaveBalao: wamid/idLocal/seq), nao so por ts:
// mensagem antiga do MESMO segundo da primeira da pagina nao some.
const contagemPaginaFunil={};
c.mensagens.forEach(function(m){const k=chaveBalao(m);contagemPaginaFunil[k]=(contagemPaginaFunil[k]||0)+1});
const antigas=historicoChatFunil.mensagens.filter(function(m){const k=chaveBalao(m);
if(contagemPaginaFunil[k]>0){contagemPaginaFunil[k]--;return false}
return m.ts<=c.mensagens[0].ts});
c.mensagens=antigas.concat(c.mensagens);
if(antigas.length){c.temMais=historicoChatFunil.temMais;c.proximoCursor=historicoChatFunil.proximoCursor}}
historicoChatFunil={tel:tel,mensagens:c.mensagens,temMais:!!c.temMais,total:c.totalMensagens||c.mensagens.length,proximoCursor:c.proximoCursor||c.cursorAnterior||null};
const ultimaClienteFunil=c.mensagens.filter(function(m){return m.de==='cliente'}).pop();
if(ultimaClienteFunil&&ultimaClienteFunil.ts>(c.vistoAteTs||0)&&window.__vistaFunil!==tel+':'+ultimaClienteFunil.ts){window.__vistaFunil=tel+':'+ultimaClienteFunil.ts;fetch('/api/conversa-vista',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:tel,vistoAteTs:ultimaClienteFunil.ts})}).catch(function(){})}
renderizarChatFunil(c,forcarFim,trocaChatFunil,anteriores);}
async function carregarAnterioresChatFunil(){
if(!chatAtual||historicoChatFunil.tel!==chatAtual||!historicoChatFunil.mensagens.length)return;
const tel=chatAtual,antes=historicoChatFunil.mensagens[0].ts,anteriores=historicoChatFunil.mensagens;
const cursorFunil=historicoChatFunil.proximoCursor;
try{const d=await(await fetch('/api/conversas/'+tel+'?limite=200&'+(cursorFunil?'cursor='+encodeURIComponent(cursorFunil):'antes='+(antes+1)),{cache:'no-store'})).json();
if(chatAtual!==tel||historicoChatFunil.tel!==tel)return;
const contagem={};
historicoChatFunil.mensagens.forEach(function(m){const k=chaveBalao(m);contagem[k]=(contagem[k]||0)+1});
const novas=(d.mensagens||[]).filter(function(m){const k=chaveBalao(m);if(contagem[k]>0){contagem[k]--;return false}return true});
historicoChatFunil.mensagens=novas.concat(historicoChatFunil.mensagens);
historicoChatFunil.temMais=!!d.temMais;historicoChatFunil.total=d.totalMensagens||historicoChatFunil.total;historicoChatFunil.proximoCursor=d.proximoCursor||d.cursorAnterior||null;
assinaturaChat='';
renderizarChatFunil({nome:document.getElementById('tituloChat').textContent.replace(/ \\(\\d+\\)$/,''),telefone:tel,mensagens:historicoChatFunil.mensagens},false,false,anteriores);
}catch(e){}}
function tentarCarregarChatFunil(){if(!chatAtual)return;chatCarregandoFunil=chatAtual;travarChatFunil(true);
document.getElementById('msgsFunil').innerHTML='<div role="status" style="align-self:center;margin:auto;background:rgba(255,255,255,.94);color:#54656f;font-weight:600;padding:12px 20px;border-radius:999px">Carregando conversa...</div>';
carregarChatFunil()}
function abrirCliente(t){
const campo=document.getElementById('textoFunil');
if(chatAtual&&chatAtual!==t&&campo)rascunhosFunil[chatAtual]=campo.value;
chatAtual=t;assinaturaChat='';etagChatFunil='';historicoChatFunil={tel:'',mensagens:[],temMais:false,total:0,proximoCursor:null};
document.getElementById('tituloChat').textContent=(nomesFunil[t]||t)+' ('+t+')';
document.getElementById('msgsFunil').innerHTML='<div role="status" style="align-self:center;margin:auto;background:rgba(255,255,255,.94);color:#54656f;font-weight:600;padding:12px 20px;border-radius:999px">Carregando conversa de '+esc(nomesFunil[t]||t)+'...</div>';
if(campo)campo.value=rascunhosFunil[t]||'';
chatCarregandoFunil=t;travarChatFunil(true);
document.getElementById('modalChat').style.display='flex';carregarChatFunil()}
function fecharChatFunil(){
const campo=document.getElementById('textoFunil');
if(chatAtual&&campo)rascunhosFunil[chatAtual]=campo.value;
chatAtual='';chatCarregandoFunil='';seqChatFunil++;desativarSetaDescer('msgsFunil');
document.getElementById('modalChat').style.display='none';carregarFunil()}
document.getElementById('modalChat').addEventListener('click',function(e){if(e.target===this)fecharChatFunil()});
document.addEventListener('keydown',function(e){const cartao=e.target&&e.target.closest?e.target.closest('.cartao'):null;if(cartao&&(e.key==='Enter'||e.key===' ')){e.preventDefault();abrirCliente(cartao.dataset.tel)}});
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&chatAtual)fecharChatFunil()});
async function enviarFunil(){const campo=document.getElementById('textoFunil'),texto=campo.value.trim();
const tel=chatAtual;
if(!tel||!texto||enviandoFunil)return;
if(chatCarregandoFunil)return alert('Espera a conversa carregar pra enviar.');
enviandoFunil=true;travarChatFunil(true);campo.value='';delete rascunhosFunil[tel];
const idLocalFunil='env'+Date.now().toString(36)+Math.random().toString(36).slice(2,8);
try{const r=await fetch('/api/enviar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:tel,texto:texto,idLocal:idLocalFunil})});
const d=await r.json().catch(function(){return{}});
if(!r.ok||d.erro)throw new Error(d.erro||('O servidor respondeu erro '+r.status));
if(chatAtual===tel)carregarChatFunil(true)}
catch(e){alert(e.message);if(chatAtual===tel&&!campo.value)campo.value=texto;else if(!rascunhosFunil[tel])rascunhosFunil[tel]=texto}
finally{enviandoFunil=false;if(chatAtual===tel&&!chatCarregandoFunil){travarChatFunil(false);campo.focus()}}}
async function tentarDeNovoEnvio(id){
if(!chatAtual||retryFunilAgora[id])return;
const tel=chatAtual;
const m=(historicoChatFunil.mensagens||[]).find(function(x){return x.idLocal===id});
if(!m){alert('Não achei essa mensagem pra tentar de novo. Atualiza a conversa.');return}
if(m.status==='sent'||m.status==='delivered'||m.status==='read'){alert('Essa mensagem já entregou. Não vou mandar de novo.');carregarChatFunil();return}
let pedido=null;
if(m.tipo==='template'&&m.modeloInfo&&m.modeloInfo.nome)
pedido={url:'/api/modelo',corpo:{telefone:tel,modelo:m.modeloInfo.nome,idioma:m.modeloInfo.idioma||undefined,variaveis:m.modeloInfo.variaveis||{},idLocal:id}};
else if(m.texto)pedido={url:'/api/enviar',corpo:{telefone:tel,texto:m.texto,idLocal:id}};
if(!pedido){alert('Essa mensagem não dá pra reenviar daqui. Manda de novo pelo campo de mensagem.');return}
retryFunilAgora[id]=true;
try{const r=await fetch(pedido.url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(pedido.corpo)});
const d=await r.json().catch(function(){return{}});
if(!r.ok||d.erro||d.ok===false)throw new Error(d.erro||('O servidor respondeu erro '+r.status));
if(chatAtual===tel)carregarChatFunil(true)}
catch(e){alert(e.message);if(chatAtual===tel)carregarChatFunil()}
finally{delete retryFunilAgora[id]}}
if('serviceWorker' in navigator)navigator.serviceWorker.addEventListener('message',function(evento){
var dadosPush=evento.data||{};if(dadosPush.tipo!=='abrir-conversa-push')return;
var telPush=String(dadosPush.telefone||'').replace(/\D/g,'');
if(telPush&&nomesFunil[telPush]!==undefined){abrirCliente(telPush);return}
location.href='/?tel='+encodeURIComponent(telPush)});
carregarFunil();setInterval(function(){if(document.hidden)return;carregarFunil();if(chatAtual)carregarChatFunil()},5000);
</script></body></html>`));
app.get('/', (req, res) => res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Vivaz House — Painel WhatsApp</title><link rel="manifest" href="/manifest.webmanifest?v=${VERSAO_PAINEL}"><meta name="theme-color" content="#4a0d10"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="apple-mobile-web-app-title" content="Painel Guaraci"><link rel="apple-touch-icon" href="/icon-192.png?v=${VERSAO_PAINEL}"><link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png?v=${VERSAO_PAINEL}"><style>
*{box-sizing:border-box}
body{font-family:"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;margin:0;display:flex;height:100vh;background:#eae6df;color:#111b21;-webkit-font-smoothing:antialiased}
button{font-family:inherit;transition:background .15s,box-shadow .15s,transform .05s}
button:hover{filter:brightness(.96)}button:active{transform:scale(.98)}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid #dc2626;outline-offset:1px}
#coluna{width:390px;max-width:42vw;flex-shrink:0;background:#fff;border-right:1px solid #d1d7db;display:flex;flex-direction:column;box-shadow:2px 0 8px rgba(11,20,26,.06);z-index:2}
#coluna>div:has(>#fotoOperador){background:#f0f2f5;padding:12px 16px!important;gap:12px!important}
#fotoOperador{background:#b91c1c!important;box-shadow:0 1px 3px rgba(11,20,26,.25)}
#filtroEtiqueta{padding:12px 14px 10px;border-bottom:1px solid #e9edef;background:#fff}
#filtroEtiqueta button{width:100%;box-sizing:border-box}
#filtroBtn,#filtroSub10Btn{background:#f0f2f5;color:#111b21;border:1px solid transparent;font-weight:600;text-align:left;border-radius:10px;padding:11px 14px;font-size:14px}
#filtroBtn:hover,#filtroSub10Btn:hover{background:#e9edef}
#listaFiltro,#listaFiltroSub10{margin-top:6px}
#busca{width:100%;box-sizing:border-box;margin-top:10px;background:#f0f2f5;border:1px solid transparent;border-radius:10px;padding:11px 14px;font-size:14px}
#busca:focus{background:#fff;border-color:#dc2626;outline:none}
#btnAguardando{width:100%;box-sizing:border-box;background:#dcf8c6;color:#14532d;border:1px solid #25d366!important;border-radius:10px;padding:11px 14px;font-weight:700;font-size:14px;text-align:left;cursor:pointer;margin-bottom:10px}
.qtdAguardando{display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:24px;padding:0 7px;margin-left:4px;border-radius:999px;background:#16a34a;color:#fff;font-size:13px;font-weight:800;vertical-align:middle}
#qualidadeNumero{padding:8px 14px!important;background:#f7f8fa;color:#3b4a54}
#coluna>div:has(>#btnOpTodos),#coluna>div:has(>#btnAbertas){padding:8px 14px!important;gap:8px!important;background:#fff}
#btnAbertas,#btnFechadas{padding:8px 6px!important;font-size:13px!important;border-radius:999px!important;letter-spacing:.2px}
#lista{flex:1;overflow-y:auto;overflow-x:hidden;background:#fff}
#chat{flex:1;min-width:0;display:flex;flex-direction:column;background:#efeae2}
.item{padding:10px 14px 0 14px;cursor:pointer;display:flex;align-items:flex-start;gap:13px}
.item>div:nth-child(2){border-bottom:1px solid #e9edef;padding-bottom:11px}
.item:hover{background:#f5f6f6}
.avatar{width:47px;height:47px;border-radius:50%;background:#dfe5e7;color:#54656f;font-size:19px;font-weight:600;display:flex;align-items:center;justify-content:center;flex-shrink:0}
.iconeArquivadas{width:47px;height:47px;display:flex;align-items:center;justify-content:center;font-size:22px;flex-shrink:0}
.nome{font-weight:600;font-size:16px;color:#111b21;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.numero{color:#667781;font-size:13px;margin-top:1px}
.ultima{color:#667781;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}
.naoLida{min-width:21px;height:21px;padding:0 6px;border-radius:999px;background:#16a34a;color:#fff;font-size:11.5px;font-weight:800;display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:5px;margin-left:6px;box-shadow:0 0 0 3px #dcf8c6}
.sirene{font-size:22px;flex-shrink:0;animation:piscar .5s infinite alternate}
@keyframes piscar{from{opacity:1;transform:scale(1)}to{opacity:.2;transform:scale(1.25)}}
.prazo{font-size:12px;font-weight:600;margin-top:3px}.parada{color:#15803d}.falta{color:#b91c1c}.vencido{color:#c62828}
.etiqueta{display:inline-block;color:#fff;font-size:11px;font-weight:700;padding:2px 9px;border-radius:999px;margin-top:5px;letter-spacing:.2px}
#msgs{flex:1;overflow-y:auto;overflow-x:hidden;padding:20px 7% 14px;display:flex;flex-direction:column;background-color:#efeae2;background-image:radial-gradient(rgba(11,20,26,.05) 1px,transparent 1.5px),radial-gradient(rgba(11,20,26,.04) 1px,transparent 1.5px);background-size:22px 22px;background-position:0 0,11px 11px}
#msgs>.balao:first-child{margin-top:auto}
#msgs::-webkit-scrollbar,#lista::-webkit-scrollbar{width:6px}
#msgs::-webkit-scrollbar-track,#lista::-webkit-scrollbar-track{background:transparent}
#msgs::-webkit-scrollbar-thumb,#lista::-webkit-scrollbar-thumb{background:rgba(11,20,26,.22);border-radius:3px;border:0}
#msgs::-webkit-scrollbar-thumb:hover,#lista::-webkit-scrollbar-thumb:hover{background:rgba(11,20,26,.38)}
${CSS_BALAO}
#rodape{display:flex;gap:8px;padding:10px 14px;background:#f0f2f5;border-top:1px solid #e9edef;flex-wrap:wrap;align-items:center}
input,textarea,select{padding:10px;border:1px solid #d1d7db;border-radius:8px;font-family:inherit;font-size:14px;color:#111b21;background:#fff}
#texto{flex:1;min-width:180px;border:0;border-radius:24px;padding:12px 18px!important;font-size:15px!important;box-shadow:0 1px 2px rgba(11,20,26,.08)}
#texto:focus{outline:none;box-shadow:0 0 0 2px #dc2626}
button{padding:10px 16px;border:0;border-radius:8px;background:#dc2626;color:#fff;cursor:pointer;font-weight:600}
#rodape button,#rodape input{padding:10px 14px;font-size:13.5px}
#rodape button{border-radius:999px}
#btnGravar{background:#b91c1c}#btnGravar.gravando{background:#e53935;animation:piscar .6s infinite alternate}
#btnAnexar{background:#54656f}
#btnSirene{background:#e53935}#btnArquivar{background:#54656f}#btnMenu{background:#54656f;font-size:14px;font-weight:700;border-radius:999px;padding:9px 16px}
#btnFunil{background:#991b1b}#btnDisparo{background:#b91c1c}#btnEtiquetas{background:#7c4dff}
#btnReabrirConversa{background:#b91c1c}
#menuTopo{display:none;position:absolute;right:0;top:calc(100% + 8px);background:#fff;border:1px solid #e9edef;border-radius:12px;box-shadow:0 8px 28px rgba(11,20,26,.22);padding:10px;z-index:20;flex-direction:column;gap:8px;width:264px;max-height:80vh;overflow:auto}
#menuTopo.aberto{display:flex}#menuTopo button{width:100%;box-sizing:border-box;text-align:center;border-radius:8px}
.bolinhaEtiqueta{display:inline-block;width:14px;height:14px;border-radius:50%;margin-right:8px;vertical-align:-2px;flex-shrink:0}
#etiquetaConversa,#sub10Conversa,#modeloBtn,#modeloDisparoBtn{background:#fff;color:#111b21;border:1px solid #d1d7db;font-weight:600;border-radius:999px}
#modeloDisparoBtn{width:100%;box-sizing:border-box;text-align:left;border-radius:8px}
.listaEtiquetas{display:none;flex-direction:column;gap:4px}.listaEtiquetas.aberta{display:flex}
.listaTopo{position:absolute;right:0;top:calc(100% + 8px);background:#fff;border:1px solid #e9edef;border-radius:12px;box-shadow:0 8px 28px rgba(11,20,26,.22);padding:8px;z-index:25;width:248px;max-height:80vh;overflow:auto}
.listaTopo button{width:100%;box-sizing:border-box}
.listaModelosBox{position:absolute;right:0;bottom:calc(100% + 8px);background:#fff;border:1px solid #e9edef;border-radius:12px;box-shadow:0 8px 28px rgba(11,20,26,.22);padding:8px;z-index:25;width:268px;max-height:60vh;overflow:auto}
.listaModelosBox button,#listaModelosDisparo button{width:100%;box-sizing:border-box}#listaModelosDisparo{margin-top:6px}
.previaModelo{display:none;position:absolute;right:280px;bottom:0;width:320px;max-width:80vw;background:#ffe4e6;color:#111b21;border-radius:10px;border-top-right-radius:0;box-shadow:0 6px 20px rgba(11,20,26,.25);padding:14px;z-index:26;white-space:pre-wrap;font-size:14px;line-height:1.45}
#previaModeloDisparo{display:none;background:#ffe4e6;color:#111b21;border-radius:10px;padding:14px;margin-top:10px;white-space:pre-wrap;font-size:14px;line-height:1.45}
.caixaVariaveisModelo{display:none;flex:0 0 auto;position:relative;z-index:5;background:#fff;border-top:2px solid #dc2626;box-shadow:0 -4px 14px rgba(11,20,26,.12);padding:12px 14px;max-height:45vh;max-height:45dvh;overflow-y:auto;-webkit-overflow-scrolling:touch}
#msgs{min-height:0}
.campoMidiaModelo{border:1px dashed #dc2626;border-radius:12px;padding:12px;background:#f0f2f5}
.caixaVariaveisModelo label.btnEscolherMidia,#variaveisModeloDisparo label.btnEscolherMidia{display:inline-block;color:#fff;margin:0}
.btnEscolherMidia{display:inline-block;background:#b91c1c;color:#fff;font-weight:700;border-radius:999px;padding:12px 18px;font-size:15px;cursor:pointer}
.previaMidiaModelo{margin-top:10px}
.previaMidiaModelo img,.previaMidiaModelo video{max-width:min(280px,100%);max-height:220px;border-radius:10px;display:block}
.statusMidiaModelo{font-size:13px;color:#3b4a54;margin-top:8px}
.acoesMidiaModelo{display:none;gap:8px;margin-top:10px}
.acoesMidiaModelo button{flex:1;border-radius:999px;padding:10px 12px;font-size:13.5px}
.btnRemoverMidia{background:#e53935}
.linkMidiaModelo{margin-top:10px;font-size:13px;color:#667781}
.linkMidiaModelo summary{cursor:pointer}
.linkMidiaModelo input{margin-top:8px}
.caixaVariaveisModelo .tituloVariaveis{font-weight:700;font-size:13px;color:#b91c1c;margin-bottom:8px}
.caixaVariaveisModelo label{display:block;font-weight:600;font-size:13px;color:#3b4a54;margin:8px 0 4px}
.caixaVariaveisModelo input{width:100%;box-sizing:border-box;padding:11px 12px;font-size:15px;border:1px solid #d1d7db;border-radius:10px;background:#fff}
.caixaVariaveisModelo input:focus{outline:none;border-color:#dc2626;box-shadow:0 0 0 2px #ffe4e6}
.previaVariaveis{background:#ffe4e6;color:#111b21;border-radius:10px;border-top-right-radius:0;padding:12px;margin-top:10px;white-space:pre-wrap;font-size:14px;line-height:1.45}
#variaveisModeloDisparo{display:none;margin-top:10px;background:#fff;border:2px solid #dc2626;border-radius:12px;padding:12px}
#variaveisModeloDisparo .tituloVariaveis{font-weight:700;font-size:13px;color:#b91c1c;margin-bottom:8px}
#variaveisModeloDisparo label{display:block;font-weight:600;font-size:13px;color:#3b4a54;margin:8px 0 4px}
#variaveisModeloDisparo input{width:100%;box-sizing:border-box;padding:11px 12px;font-size:15px;border:1px solid #d1d7db;border-radius:10px;background:#fff}
.previaTitulo{font-weight:700;font-size:12px;color:#b91c1c;margin-bottom:8px}
.opcaoEtiqueta{background:#fff;color:#111b21;border:1px solid #e9edef;text-align:left !important;display:flex;align-items:center;border-radius:8px;font-weight:500}
.opcaoEtiqueta:hover{background:#f5f6f6}
#topo{padding:10px 16px;background:#f0f2f5;border-bottom:1px solid #d1d7db;font-weight:600;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;min-height:64px}
#titulo{font-size:16px;color:#111b21}
#fotoTopo{background:#dfe5e7;color:#54656f}
#relogioDigital{font-size:17px!important;font-weight:700;background:#111b21!important;color:#fff;padding:7px 13px!important;border-radius:999px!important;font-variant-numeric:tabular-nums;letter-spacing:.5px}
#timer24h,#statusLeitura{font-size:13px;font-weight:700;background:#fff;border:1px solid #d1d7db;color:#3b4a54;padding:7px 12px;border-radius:999px;white-space:nowrap}
#bannerErro{box-shadow:0 6px 20px rgba(11,20,26,.25);border-radius:10px}
.modal{display:none;position:fixed;inset:0;background:rgba(11,20,26,.55);z-index:70;align-items:center;justify-content:center;padding:16px}
.caixa{background:#fff;border-radius:14px;padding:24px;width:min(540px,94vw);max-height:92vh;overflow:auto;box-shadow:0 12px 40px rgba(11,20,26,.3)}
.caixa h2{margin:0 0 6px;font-size:20px}.caixa p{color:#667781;font-size:14px;margin:0 0 14px;line-height:1.5}
.caixa label{display:block;font-weight:600;font-size:14px;margin:14px 0 6px}
#numeros{width:100%;height:140px;box-sizing:border-box}#destinoDisparo{width:100%;box-sizing:border-box}
.linhaLista{display:flex;gap:8px}.linhaLista input,.linhaLista select{flex:1;min-width:0}
.linhaEtiqueta{display:flex;gap:10px;align-items:center;margin:8px 0}.bolinha{width:22px;height:22px;border-radius:50%;flex-shrink:0}.linhaEtiqueta input{flex:1}
#progresso{margin-top:14px;font-size:14px;white-space:pre-wrap}
#barraFundo{display:none;height:12px;background:#e9edef;border-radius:6px;margin-top:10px;overflow:hidden}#barra{height:100%;width:0;background:#ef4444;transition:width .3s}
.botoes{display:flex;gap:10px;margin-top:18px}.botoes button{flex:1;border-radius:999px;padding:12px}.btnFechar{background:#8696a0}#btnApagarLista{background:#e53935}
button:disabled{opacity:.5;cursor:default}
@media(max-width:900px){#coluna{width:300px;max-width:46vw}#msgs{padding:16px 4% 12px}.balao{max-width:82%}}
@media(max-width:640px){#coluna{width:210px;max-width:52vw}.previaModelo{right:0;bottom:calc(100% + 8px)}#relogioDigital{display:none}#titulo{font-size:14px}}
/* ===== Aplicativo no celular (PWA) ===== */
#btnVoltarMobile{display:none;align-items:center;justify-content:center;width:40px;height:40px;padding:0;border-radius:50%;background:transparent;color:#b91c1c;font-size:24px;line-height:1;flex-shrink:0}
#btnInstalarApp{display:none;width:100%;box-sizing:border-box;margin-top:10px;background:#b91c1c;border-radius:10px;padding:11px 14px;font-size:14px;text-align:center}
#btnNotificacoes{width:100%;box-sizing:border-box;margin-top:8px;background:#fff;color:#b91c1c;border:1px solid #b91c1c;border-radius:10px;padding:10px 14px;font-size:14px;font-weight:bold;text-align:center;cursor:pointer}
#btnSair{width:100%;box-sizing:border-box;margin-top:6px;background:transparent;color:#8696a0;border:0;border-radius:10px;padding:8px 14px;font-size:13px;text-align:center;cursor:pointer}
#btnTestarNotificacao{display:none;width:100%;box-sizing:border-box;margin-top:6px;background:#fef2f2;color:#b91c1c;border:0;border-radius:10px;padding:9px 14px;font-size:13px;text-align:center;cursor:pointer}
@media(max-width:768px){
html,body{height:100%;height:100dvh;overscroll-behavior:none}
body{position:relative;overflow:hidden}
#coluna{width:100%;max-width:none;border-right:0;box-shadow:none}
#coluna>div:has(>#fotoOperador){padding-top:calc(12px + env(safe-area-inset-top))!important}
#lista{padding-bottom:env(safe-area-inset-bottom);-webkit-overflow-scrolling:touch}
#chat{position:fixed;inset:0;z-index:30;transform:translateX(100%);transition:transform .22s ease;visibility:hidden}
body.chat-aberto #chat{transform:translateX(0);visibility:visible}
#btnVoltarMobile{display:inline-flex}
#topo{padding:calc(8px + env(safe-area-inset-top)) calc(10px + env(safe-area-inset-right)) 8px calc(6px + env(safe-area-inset-left));min-height:calc(60px + env(safe-area-inset-top));flex-wrap:nowrap}
#topo>span:first-child{min-width:0;flex:1}
#titulo{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:15px}
#fotoTopo{display:none!important}
#relogioDigital{display:none!important}
#timer24h,#statusLeitura{font-size:11px;padding:5px 8px}
#btnMenu{padding:8px 12px}
#msgs{padding:14px 12px;-webkit-overflow-scrolling:touch}
.balao{max-width:86%}
#rodape{gap:6px;padding:8px calc(8px + env(safe-area-inset-right)) calc(8px + env(safe-area-inset-bottom)) calc(8px + env(safe-area-inset-left))}
#texto{flex:1 1 calc(100% - 104px);min-width:0;padding:12px 16px!important}
#rodape button{padding:10px 12px;font-size:13px}
#caixaModelo{flex:1 1 auto;min-width:0}
#modeloBtn{width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.listaTopo,.listaModelosBox{max-width:calc(100vw - 24px)}
.previaModelo{right:0;bottom:calc(100% + 8px);max-width:calc(100vw - 24px)}
.modal{padding:calc(12px + env(safe-area-inset-top)) 12px calc(12px + env(safe-area-inset-bottom))}
}
/* ===== Composer estilo WhatsApp (digitar/enviar compacto) ===== */
#rodape{flex-direction:column;flex-wrap:nowrap;align-items:stretch;gap:5px;padding:6px 10px calc(6px + env(safe-area-inset-bottom));background:#f0f2f5}
#linhaComposer{display:flex;align-items:flex-end;gap:5px;width:100%}
#btnAnexar{width:40px;height:40px;flex:0 0 40px;padding:0!important;border-radius:50%;background:transparent;color:#54656f;display:flex;align-items:center;justify-content:center}
#btnAnexar:hover{background:#e9edef}
#btnAnexar svg{width:27px;height:27px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round}
#btnAnexar.enviando{opacity:.45;pointer-events:none}
#caixaTextoComposer{flex:1;min-width:0;display:flex;align-items:flex-end;background:#fff;border-radius:24px;box-shadow:0 1px 2px rgba(11,20,26,.12);padding:2px 6px 2px 2px}
#caixaTextoComposer:focus-within{box-shadow:0 0 0 2px #dc2626}
#btnEmoji{width:36px;height:36px;flex:0 0 36px;padding:0!important;background:transparent;color:#8696a0;border-radius:50%;display:flex;align-items:center;justify-content:center}
#btnEmoji:hover{background:#f0f2f5;color:#54656f}
#btnEmoji svg{width:25px;height:25px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
#texto{flex:1;min-width:0;border:0;box-shadow:none;resize:none;max-height:120px;overflow-y:auto;padding:9px 4px!important;font-size:16px!important;line-height:1.35;border-radius:24px;background:transparent;font-family:inherit}
#texto:focus{outline:none;box-shadow:none}
#btnGravar{width:44px;height:44px;flex:0 0 auto;min-width:44px;padding:0 10px!important;border-radius:999px;background:#dc2626;color:#fff;display:flex;align-items:center;justify-content:center;gap:7px;box-shadow:0 1px 3px rgba(11,20,26,.25)}
#btnGravar:hover{background:#b91c1c}
#btnGravar svg{width:24px;height:24px;fill:currentColor;flex-shrink:0}
#btnGravar.gravando{background:#e53935;width:auto;animation:piscar .6s infinite alternate}
#tempoGravacao{display:none;font-size:14px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap}
#btnGravar.gravando #tempoGravacao,#btnGravar.enviandoAudio #tempoGravacao{display:inline}
#linhaModelo{display:flex;align-items:center;gap:6px;width:100%;padding:0 2px}
#caixaModelo{flex:1;min-width:0}
#modeloBtn{width:100%;padding:5px 11px!important;font-size:12px!important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left;color:#54656f}
#btnEnviarModelo{flex:0 0 auto;padding:5px 13px!important;font-size:12px!important;background:#b91c1c}
#painelEmojis{display:none;background:#fff;border:1px solid #e9edef;border-radius:14px;box-shadow:0 4px 18px rgba(11,20,26,.16);overflow:hidden}
#painelEmojis.aberto{display:block}
#abasEmojis{display:flex;gap:2px;padding:6px 8px;border-bottom:1px solid #f0f2f5;overflow-x:auto;-webkit-overflow-scrolling:touch}
#abasEmojis button{background:transparent;color:#54656f;padding:6px 10px!important;font-size:12.5px!important;border-radius:999px;white-space:nowrap;font-weight:600}
#abasEmojis button.ativa{background:#fef2f2;color:#b91c1c}
#gradeEmojis{display:grid;grid-template-columns:repeat(auto-fill,minmax(42px,1fr));gap:2px;padding:8px;max-height:220px;overflow-y:auto;-webkit-overflow-scrolling:touch}
#gradeEmojis button{background:transparent;padding:7px 0!important;font-size:24px;line-height:1.25;border-radius:10px}
#gradeEmojis button:hover{background:#f0f2f5}
.emojisVazio{grid-column:1/-1;text-align:center;color:#8696a0;font-size:13px;padding:16px 8px}
@media(max-width:768px){#rodape{gap:5px;padding:5px calc(6px + env(safe-area-inset-right)) calc(5px + env(safe-area-inset-bottom)) calc(6px + env(safe-area-inset-left))}#texto{flex:1;min-width:0;padding:9px 4px!important}#rodape button{padding:10px 12px;font-size:13px}#btnAnexar{padding:0!important}#btnEmoji{padding:0!important}#btnGravar{padding:0 10px!important}#modeloBtn{padding:5px 11px!important;font-size:12px!important}#btnEnviarModelo{padding:5px 13px!important;font-size:12px!important}#gradeEmojis{max-height:200px}}
/* ===== Cabecalho da conversa estilo WhatsApp: foto + etiqueta de lado ===== */
#topo{flex-wrap:nowrap;padding:8px 12px;min-height:58px}
#topoIdentidade{display:flex;align-items:center;gap:9px;min-width:0;flex:1}
#btnVoltarMobile{width:34px;height:34px;flex:0 0 34px}
#fotoTopo{width:40px!important;height:40px!important;font-size:15px;font-weight:700;background:#7f1d1d;color:#fff;flex:0 0 40px;box-shadow:inset 0 0 0 1px rgba(11,20,26,.06)}
#tituloCaixa{min-width:0;line-height:1.2}
#titulo{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:15.5px;font-weight:600}
#subtituloTopo{display:block;font-size:12px;font-weight:400;color:#667781;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#topoAcoes{position:relative;display:flex;gap:6px;align-items:center;flex-shrink:0}
#etiquetaConversa,#sub10Conversa{display:inline-flex;align-items:center;gap:5px;max-width:118px;padding:4px 8px!important;font-size:11px;font-weight:600;color:#54656f;background:#fff;border:1px solid #e1e7ea;border-radius:999px;box-shadow:none;line-height:1.3}
#sub10Conversa{max-width:92px}
#etiquetaConversa .bolinhaEtiqueta,#sub10Conversa .bolinhaEtiqueta{width:8px;height:8px;margin:0}
.nomeEtiquetaChip{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.setinhaEtiqueta{font-size:9px;color:#8696a0;flex-shrink:0}
#timer24h{font-size:11px!important;padding:4px 8px!important;font-weight:600!important}
#btnFichaMobile,#btnMenu{padding:7px 10px!important;font-size:12.5px!important;border-radius:999px}
#btnMenu{min-width:36px}
.etiqueta{font-size:10.5px;font-weight:600;padding:1px 7px}
@media(max-width:768px){
#topo{padding:calc(6px + env(safe-area-inset-top)) calc(8px + env(safe-area-inset-right)) 6px calc(4px + env(safe-area-inset-left));min-height:calc(56px + env(safe-area-inset-top))}
#fotoTopo:not(:empty){display:flex!important}
#titulo{font-size:15px}
#etiquetaConversa{max-width:84px}
#sub10Conversa{max-width:62px}
#btnFichaMobile{padding:6px 8px!important}
#timer24h{display:inline-flex!important;align-items:center;font-size:10.5px!important;padding:4px 6px!important;max-width:104px;overflow:hidden;text-overflow:ellipsis;flex-shrink:0}
}
/* ===== ETAPA 1: visual de plataforma (Vivaz House) =====
   SPA na pagina atual: menu lateral (desktop) / inferior (celular),
   telas por data-tela no body, atendimento em 3 colunas no desktop.
   Nenhum id/funcao existente muda; scripts injetados seguem intactos. */
:root{--vh-verde:#4a0d10;--vh-verde2:#7f1d1d;--vh-dourado:#c9a227;--vh-fundo:#f4f1ea}
body{height:100dvh;max-width:100vw;overflow-x:hidden}
#menuPlataforma{width:216px;flex-shrink:0;background:linear-gradient(180deg,#4a0d10,#2b0608);color:#fff;display:flex;flex-direction:column;padding:18px 12px 14px;gap:4px;z-index:26;overflow-y:auto}
.marcaVivaz{display:flex;align-items:center;gap:11px;padding:2px 8px 16px;border-bottom:1px solid rgba(255,255,255,.14);margin-bottom:14px}
.marcaSimbolo{width:42px;height:42px;border-radius:12px;border:2px solid var(--vh-dourado);color:var(--vh-dourado);font-weight:800;font-size:16px;display:flex;align-items:center;justify-content:center;letter-spacing:.5px;flex-shrink:0;background:rgba(255,255,255,.05)}
.marcaNome{font-weight:800;font-size:16px;letter-spacing:.6px;line-height:1.15}
.marcaSub{font-size:11.5px;color:#e7b4b8;margin-top:2px}
.itemMenu{display:flex;align-items:center;gap:12px;width:100%;box-sizing:border-box;background:transparent;color:#f3d9db;padding:12px;border-radius:12px;font-size:15px;font-weight:600;text-align:left;position:relative}
.itemMenu svg{width:22px;height:22px;flex-shrink:0;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}
.itemMenu:hover{background:rgba(255,255,255,.08);color:#fff}
.itemMenu.ativo{background:rgba(255,255,255,.13);color:#fff;box-shadow:inset 3px 0 0 var(--vh-dourado)}
.badgeMenu{display:none;margin-left:auto;background:#16a34a;color:#ffffff;border-radius:999px;min-width:22px;height:22px;padding:0 6px;font-size:12px;font-weight:800;align-items:center;justify-content:center}
.menuRodape{margin-top:auto;padding:12px 8px 2px;border-top:1px solid rgba(255,255,255,.14);font-size:12px;color:#e7b4b8;line-height:1.5}
.menuRodape b{color:#fff}
#coluna{width:350px;max-width:none}
#fichaCliente{width:292px;flex-shrink:0;background:#fff;border-left:1px solid #d1d7db;overflow-y:auto;overflow-x:hidden;padding:20px 18px}
.fichaTitulo{font-size:12px;font-weight:800;letter-spacing:1.2px;color:#8696a0;text-transform:uppercase;margin-bottom:16px}
.fichaVazia{color:#667781;font-size:14px;line-height:1.55;background:var(--vh-fundo);border-radius:12px;padding:16px}
.fichaAvatar{width:64px;height:64px;border-radius:50%;background:var(--vh-verde2);color:#fff;font-size:26px;font-weight:700;display:flex;align-items:center;justify-content:center;margin-bottom:12px}
.fichaNome{font-size:19px;font-weight:700;line-height:1.25;overflow-wrap:anywhere}
.fichaTelefone{color:#667781;font-size:14px;margin:3px 0 14px}
.fichaLinha{border-top:1px solid #e9edef;padding:11px 0}
.fichaRotulo{font-size:11.5px;font-weight:800;letter-spacing:.8px;text-transform:uppercase;color:#8696a0;margin-bottom:4px}
.fichaValor{font-size:14.5px;color:#111b21;overflow-wrap:anywhere;line-height:1.45}
.fichaChip{display:inline-block;color:#fff;font-size:12px;font-weight:700;padding:3px 10px;border-radius:999px}
.fichaNota{margin-top:16px;background:var(--vh-fundo);border-radius:12px;padding:13px 14px;font-size:13px;color:#54656f;line-height:1.55}
.telaPlataforma{display:none;flex:1;min-width:0;overflow-y:auto;overflow-x:hidden;background:var(--vh-fundo);padding:28px}
body[data-tela="campanhas"] #telaCampanhas,body[data-tela="contatos"] #telaContatos,body[data-tela="relatorios"] #telaRelatorios,body[data-tela="configuracoes"] #telaConfiguracoes{display:block}
body[data-tela="funil"] #telaFunil{display:block}
body:not([data-tela="atendimento"]) #coluna,body:not([data-tela="atendimento"]) #chat,body:not([data-tela="atendimento"]) #fichaCliente{display:none!important}
#telaFunil{padding:0;overflow:hidden}
#quadroFunil{width:100%;height:100%;border:0;display:block;background:#eae6df}
.telaCabecalho{max-width:880px;margin:0 auto 18px}
.telaCabecalho h1{margin:0;font-size:26px;color:var(--vh-verde)}
.telaCabecalho p{margin:6px 0 0;color:#667781;font-size:14.5px;line-height:1.55}
.cartaoTela{background:#fff;border-radius:16px;padding:22px;box-shadow:0 1px 4px rgba(11,20,26,.1);max-width:880px;margin:0 auto 16px}
.cartaoTela h2{margin:0 0 8px;font-size:18px;color:var(--vh-verde)}
.cartaoTela p{color:#54656f;font-size:14.5px;line-height:1.6;margin:0 0 14px}
.seloBreve{display:inline-block;background:#fdf3d7;color:#7a5c00;border:1px solid #ecd27a;font-size:12px;font-weight:800;border-radius:999px;padding:3px 10px;margin-bottom:12px}
.botaoTela{background:var(--vh-verde2);border-radius:999px;padding:12px 20px;font-size:14.5px;margin:0 8px 8px 0}
.botaoTela.secundario{background:#f7eeee;color:var(--vh-verde)}
.gradeNumeros{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.numeroCartao{background:var(--vh-fundo);border-radius:14px;padding:16px}
.numeroCartao .valor{font-size:28px;font-weight:800;color:var(--vh-verde)}
.numeroCartao .rotulo{font-size:13px;color:#667781;margin-top:2px;line-height:1.4}
#buscaContatos{width:100%;box-sizing:border-box;background:#f0f2f5;border:1px solid transparent;border-radius:10px;padding:12px 14px;font-size:15px;margin-bottom:12px}
#buscaContatos:focus{background:#fff;border-color:#dc2626;outline:none}
.linhaContato{display:flex;align-items:center;gap:12px;width:100%;box-sizing:border-box;background:#fff;color:#111b21;text-align:left;padding:11px 8px;border-bottom:1px solid #e9edef;border-radius:0;font-weight:400}
.linhaContato:hover{background:#f5f6f6}
.linhaContato .avatar{width:42px;height:42px;font-size:17px}
.contatoNome{font-weight:600;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.contatoNumero{color:#667781;font-size:13px;margin-top:1px}
@media(max-width:1280px){#menuPlataforma{width:196px}#coluna{width:330px}#fichaCliente{width:262px}}
@media(max-width:1100px){
#menuPlataforma{width:78px;padding:14px 8px}
.marcaVivaz{justify-content:center;padding:2px 0 14px}.marcaTexto,.menuRodape{display:none}
.itemMenu{flex-direction:column;gap:4px;font-size:10.5px;padding:10px 2px;text-align:center;justify-content:center}
.itemMenu.ativo{box-shadow:inset 0 -3px 0 var(--vh-dourado)}
.badgeMenu{position:absolute;top:4px;right:8px;margin:0}
#coluna{width:302px}
}
@media(max-width:1024px){#fichaCliente{display:none}}
@media(max-width:768px){
#menuPlataforma{position:fixed;left:0;right:0;bottom:0;top:auto;width:auto;flex-direction:row;padding:6px calc(6px + env(safe-area-inset-right)) calc(6px + env(safe-area-inset-bottom)) calc(6px + env(safe-area-inset-left));gap:2px;overflow:visible;box-shadow:0 -2px 12px rgba(11,20,26,.25)}
.marcaVivaz,.menuRodape{display:none}
.itemMenu{flex:1;min-width:0;flex-direction:column;gap:3px;font-size:10px;padding:7px 1px;text-align:center;justify-content:center;border-radius:10px}
.itemMenu svg{width:21px;height:21px}
.itemMenu.ativo{box-shadow:inset 0 3px 0 var(--vh-dourado)}
.badgeMenu{top:2px;right:calc(50% - 22px)}
body.chat-aberto #menuPlataforma{display:none}
#coluna{width:100%;max-width:none}
#lista{padding-bottom:calc(78px + env(safe-area-inset-bottom))}
.telaPlataforma{padding:18px 14px calc(92px + env(safe-area-inset-bottom))}
#telaFunil{padding:0 0 calc(62px + env(safe-area-inset-bottom))}
.telaCabecalho h1{font-size:22px}
.cartaoTela{padding:18px 16px}
}

/* ===== ETAPA 2: ficha editavel + contatos ===== */
.fichaCampo{width:100%;box-sizing:border-box;background:#f0f2f5;border:1px solid transparent;border-radius:10px;padding:10px 12px;font-size:15px;font-family:inherit;color:#111b21;margin:2px 0 4px}
.fichaCampo:focus{background:#fff;border-color:#dc2626;outline:none}
.fichaCampo:disabled{opacity:.55}
textarea.fichaAnotacoes{resize:vertical;min-height:84px;line-height:1.45}
.btnSalvarFicha{width:100%;background:var(--vh-verde2);border-radius:999px;padding:12px 16px;font-size:15px;font-weight:700;margin-top:12px}
.btnSalvarFicha:disabled{opacity:.55}
.fichaFeedback{font-size:13px;line-height:1.45;margin-top:8px;min-height:18px}
.fichaFeedback.ok{color:#7f1d1d;font-weight:600}
.fichaFeedback.aviso{color:#7a5c00}
.fichaFeedback.erro{color:#b3261e;font-weight:600}
.fichaHistoricoItem{font-size:13px;color:#3b4a54;background:var(--vh-fundo);border-radius:8px;padding:7px 9px;margin-top:6px;line-height:1.4;overflow-wrap:anywhere}
#btnFichaMobile{display:none;background:#f7eeee;color:var(--vh-verde);border-radius:999px;padding:9px 14px;font-size:14px;font-weight:700}
.fecharFicha{display:none;background:#f7eeee;color:var(--vh-verde);border-radius:999px;padding:7px 13px;font-size:13px;font-weight:700;float:right}
.barraContatos{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.barraContatos .botaoTela{margin:0}
a.botaoExportar{display:inline-block;text-decoration:none;color:#fff}
#filtroEtiquetaContatos{box-sizing:border-box;background:#f0f2f5;border:1px solid transparent;border-radius:10px;padding:12px 14px;font-size:15px;font-family:inherit;color:#111b21;margin-bottom:12px;width:100%}
#filtroEtiquetaContatos:focus{background:#fff;border-color:#dc2626;outline:none}
.seloSemConversa{display:inline-block;background:#fdf3d7;color:#7a5c00;border:1px solid #ecd27a;font-size:11px;font-weight:800;border-radius:999px;padding:2px 8px;vertical-align:middle}
.contatoInteresse{color:#7f1d1d;font-size:13px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#relatorioImportacao{display:none;background:var(--vh-fundo);border-radius:12px;padding:14px 16px;margin-bottom:14px}
.relatorioResumo{font-size:14.5px;line-height:1.55;color:#111b21}
.relatorioDetalhes{margin-top:10px;max-height:280px;overflow-y:auto}
.relatorioLinha{font-size:13.5px;line-height:1.5;padding:6px 0;border-top:1px solid #e3ded2;overflow-wrap:anywhere}
@media(max-width:1024px){
#btnFichaMobile{display:inline-block}
.fecharFicha{display:inline-block}
body.ficha-aberta #fichaCliente{display:block;position:fixed;top:0;right:0;bottom:0;width:min(350px,94vw);z-index:40;box-shadow:-8px 0 28px rgba(11,20,26,.3);padding-top:calc(20px + env(safe-area-inset-top))}
}
/* Tablet 769-1024: abinha da direita acessivel e ficha em overlay
   (antes a ficha sumia e nao tinha como abrir no Atendimento). */
@media(min-width:769px) and (max-width:1024px){
body[data-tela="atendimento"]:not(.sem-conversa) #abinhaDireita{display:flex}
body.direita-fechada #abinhaDireita{right:0}
body[data-tela="atendimento"]:not(.direita-fechada):not(.sem-conversa) #fichaCliente{display:block;position:fixed;top:0;right:0;bottom:0;width:min(350px,94vw);z-index:40;box-shadow:-8px 0 28px rgba(11,20,26,.3);padding-top:calc(20px + env(safe-area-inset-top))}
}

/* ETAPA 3: robo de atendimento */
.roboAviso{border-radius:12px;padding:13px 15px;font-size:15px;font-weight:700;margin:0 0 14px;line-height:1.45}
.roboAviso.desligado{background:#fff4e0;color:#8a5a00;border:1px solid #f0d9a8}
.roboAviso.ligado{background:#fee2e2;color:#991b1b;border:1px solid #fca5a5}
.roboLiga{display:flex;gap:10px;align-items:flex-start;background:#f4f1ea;border:1px solid #e3ddd0;border-radius:12px;padding:13px 15px;font-size:14.5px;line-height:1.5;cursor:pointer;margin-bottom:12px}
.roboLiga input{width:22px;height:22px;flex-shrink:0;margin-top:1px;accent-color:#b91c1c}
.roboDica{color:#54656f;font-size:13.5px;line-height:1.55;margin:8px 0}
.roboRotulo{display:block;font-size:13px;font-weight:700;color:#3b4a54;margin:14px 0 6px}
.campoRobo{width:100%;box-sizing:border-box;padding:11px 13px;font-size:15px;border:1px solid #d1d7db;border-radius:10px;font-family:inherit;background:#fff;color:#111b21}
.campoRobo:focus{outline:none;border-color:#dc2626;box-shadow:0 0 0 2px #ffe4e6}
textarea.campoRobo{resize:vertical;line-height:1.45}
.roboGrade{display:grid;grid-template-columns:1fr 1fr 1fr;gap:14px}
@media(max-width:900px){.roboGrade{grid-template-columns:1fr}}
.roboDias{display:flex;flex-wrap:wrap;gap:8px 16px;font-size:15px}
.roboDias label{display:flex;align-items:center;gap:6px;cursor:pointer}
.roboDias input{width:19px;height:19px;accent-color:#b91c1c}
.roboHoras{display:flex;gap:18px;flex-wrap:wrap;margin-top:10px;font-size:15px;align-items:center}
.roboHora{width:140px;display:inline-block}
.roboRegra{display:grid;grid-template-columns:200px 1fr auto;gap:10px;margin-bottom:10px;align-items:start}
@media(max-width:700px){.roboRegra{grid-template-columns:1fr}}
.roboRegra button{background:#f7eeee;color:#b3261e;border:0;border-radius:999px;padding:11px 15px;font-weight:700;cursor:pointer;font-family:inherit}
#roboFicha{margin-top:14px;border-top:1px solid #e9edef;padding-top:12px}
.roboFichaTexto{font-size:13.5px;line-height:1.5;color:#3b4a54;margin-bottom:9px}
.btnRoboFicha{width:100%;border:0;border-radius:999px;padding:11px 14px;font-weight:700;cursor:pointer;font-family:inherit;background:#f7eeee;color:#4a0d10;font-size:14px}
.btnRoboFicha.reativar{background:#b91c1c;color:#fff}
#btnRoboConversa{border:0;border-radius:999px;padding:8px 12px;font-weight:700;cursor:pointer;font-family:inherit;background:#f7eeee;color:#4a0d10;font-size:13px;white-space:nowrap}

/* ETAPA 4: campanhas */
.campanhaAviso{border-radius:12px;padding:13px 15px;font-size:14.5px;line-height:1.55;margin:0 0 14px;background:#fff4e0;color:#7a5200;border:1px solid #f0d9a8}
.campanhaRotulo{display:block;font-size:13px;font-weight:700;color:#3b4a54;margin:14px 0 6px}
.campoCampanha{width:100%;box-sizing:border-box;padding:11px 13px;font-size:15px;border:1px solid #d1d7db;border-radius:10px;font-family:inherit;background:#fff;color:#111b21}
.campoCampanha:focus{outline:none;border-color:#dc2626;box-shadow:0 0 0 2px #ffe4e6}
#modeloCampanhaBtn{background:#fff;color:#111b21;border:1px solid #d1d7db;font-weight:600;border-radius:8px;width:100%;box-sizing:border-box;text-align:left}
#listaModelosCampanha{margin-top:6px}
#listaModelosCampanha button{width:100%;box-sizing:border-box}
#previaModeloCampanha{display:none;background:#ffe4e6;color:#111b21;border-radius:10px;padding:14px;margin-top:10px;white-space:pre-wrap;font-size:14px;line-height:1.45}
#variaveisModeloCampanha{display:none;margin-top:10px;background:#fff;border:2px solid #dc2626;border-radius:12px;padding:12px}
#variaveisModeloCampanha .tituloVariaveis{font-weight:700;font-size:13px;color:#b91c1c;margin-bottom:8px}
#variaveisModeloCampanha label{display:block;font-weight:600;font-size:13px;color:#3b4a54;margin:8px 0 4px}
#variaveisModeloCampanha label.btnEscolherMidia{display:inline-block;color:#fff;margin:0}
#variaveisModeloCampanha input{width:100%;box-sizing:border-box;padding:11px 12px;font-size:15px;border:1px solid #d1d7db;border-radius:10px;background:#fff}
.campanhaContagem{background:var(--vh-fundo);border-radius:12px;padding:13px 15px;font-size:15px;line-height:1.55;margin-top:14px}
.campanhaContagem b{font-size:19px;color:var(--vh-verde)}
.campanhaQuando{display:flex;gap:18px;flex-wrap:wrap;margin-top:6px;font-size:15px}
.campanhaQuando label{display:flex;align-items:center;gap:7px;cursor:pointer}
.campanhaQuando input{width:19px;height:19px;accent-color:#b91c1c}
#campanhaQuandoData{margin-top:10px;max-width:320px}
.campanhaItem{border:1px solid #e9edef;border-radius:14px;padding:16px;margin-bottom:14px;background:#fff}
.campanhaItem h3{margin:0 0 4px;font-size:16.5px;color:var(--vh-verde);overflow-wrap:anywhere}
.campanhaMeta{color:#667781;font-size:13.5px;line-height:1.55}
.seloCampanha{display:inline-block;font-size:12px;font-weight:800;border-radius:999px;padding:3px 10px;vertical-align:middle;margin-left:8px}
.seloCampanha.agendada{background:#e3f2fd;color:#0d47a1}
.seloCampanha.enviando{background:#fee2e2;color:#991b1b}
.seloCampanha.pausada{background:#fff4e0;color:#8a5a00}
.seloCampanha.concluida{background:#fef2f2;color:#7f1d1d}
.seloCampanha.cancelada{background:#fdecea;color:#b3261e}
.seloCampanha.atrasada{background:#fdecea;color:#b3261e}
.barraCampanhaFundo{height:12px;background:#e9edef;border-radius:6px;margin:12px 0 6px;overflow:hidden}
.barraCampanha{height:100%;background:#ef4444;transition:width .3s}
.campanhaNumeros{display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:9px;margin-top:12px}
.campanhaNumero{background:var(--vh-fundo);border-radius:11px;padding:10px 12px}
.campanhaNumero .valor{font-size:21px;font-weight:800;color:var(--vh-verde)}
.campanhaNumero .rotulo{font-size:12px;color:#667781;margin-top:1px;line-height:1.35}
.campanhaAcoes{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}
.campanhaAcoes button{border-radius:999px;padding:10px 16px;font-size:14px;font-weight:700}
.btnPausarCampanha{background:#fb8c00}
.btnRetomarCampanha{background:#b91c1c}
.btnCancelarCampanha{background:#f7eeee;color:#b3261e}
.btnFalhasCampanha{background:#f7eeee;color:var(--vh-verde)}
.campanhaFalhas{display:none;margin-top:12px;background:#fdf3f2;border:1px solid #f5c6c2;border-radius:12px;padding:12px 14px;font-size:13.5px;line-height:1.55;overflow-wrap:anywhere}
.campanhaPausaMotivo{background:#fff4e0;border:1px solid #f0d9a8;color:#7a5200;border-radius:12px;padding:11px 13px;font-size:14px;line-height:1.5;margin-top:12px}
.linhaOptout{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:11px 2px;border-bottom:1px solid #e9edef}
.linhaOptout .motivo{color:#667781;font-size:13.5px;margin-top:2px;overflow-wrap:anywhere}
.btnRemoverOptout{background:#54656f;border-radius:999px;padding:8px 14px;font-size:13.5px;flex-shrink:0}

/* ETAPA 5: relatorios */
.barraRelatorios{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.btnPeriodo{background:#f7eeee;color:var(--vh-verde);border-radius:999px;padding:11px 18px;font-size:14.5px;font-weight:700}
.btnPeriodo.ativo{background:var(--vh-verde2);color:#fff}
.barraRelatorios .botaoTela{margin:0}
.barraRelatorios a.botaoTela{display:inline-block;text-decoration:none;color:#fff}
#relatorioPeriodoTexto{color:#667781;font-size:13.5px;line-height:1.55;margin:0 0 14px}
.numeroCartao .valor.semDados{font-size:19px;color:#8696a0;padding-top:6px}
.numeroCartao .detalhe{font-size:12.5px;color:#8696a0;margin-top:3px;line-height:1.4}
.tabelaRelatorio{width:100%;border-collapse:collapse;font-size:14px}
.tabelaRelatorio th{text-align:left;color:#8696a0;font-size:11.5px;text-transform:uppercase;letter-spacing:.6px;padding:8px 6px;border-bottom:2px solid #e9edef}
.tabelaRelatorio td{padding:9px 6px;border-bottom:1px solid #e9edef;color:#111b21;vertical-align:top}
.tabelaRelatorio td.num,.tabelaRelatorio th.num{text-align:right;font-variant-numeric:tabular-nums}
.rolagemTabela{overflow-x:auto}
.relatorioSemDados{color:#667781;font-size:14.5px;background:var(--vh-fundo);border-radius:12px;padding:14px 16px;line-height:1.55}
.linhaModelo{display:flex;align-items:center;gap:12px;padding:9px 0;border-bottom:1px solid #e9edef}
.linhaModelo:last-child{border-bottom:0}
.modeloNome{font-weight:600;font-size:14.5px;overflow-wrap:anywhere;min-width:0}
.modeloDetalhe{color:#667781;font-size:12.5px;margin-top:1px}
.barraModeloFundo{flex:1;min-width:60px;height:10px;background:#e9edef;border-radius:5px;overflow:hidden}
.barraModelo{height:100%;background:var(--vh-dourado)}
.modeloTotal{font-weight:800;color:var(--vh-verde);font-size:16px;min-width:34px;text-align:right}
.linhaAguardando{display:flex;align-items:center;gap:12px;width:100%;box-sizing:border-box;background:#fff;color:#111b21;text-align:left;padding:11px 8px;border-bottom:1px solid #e9edef;border-radius:0;font-weight:400}
.linhaAguardando:hover{background:#f5f6f6}
.esperaAguardando{margin-left:auto;color:#15803d;font-weight:700;font-size:13.5px;white-space:nowrap}
.qualidadeRelatorio{font-size:17px;font-weight:700;color:var(--vh-verde);line-height:1.5}
.qualidadeDetalhe{color:#667781;font-size:13.5px;margin-top:3px;line-height:1.5}
.listaDefinicoes{margin:0;padding-left:20px;color:#54656f;font-size:14px;line-height:1.65}
/* ===== Acabamento 30/12: lista livre, espera discreta, estado vazio limpo ===== */
.pontoEspera{width:10px;height:10px;border-radius:50%;background:#16a34a;flex-shrink:0;margin-top:8px;margin-left:6px}
.esperaAguardando{color:#15803d!important;font-weight:600!important}
#btnAguardando{border-color:#25d366!important;padding:8px 12px!important;font-size:13px!important;margin-bottom:8px!important}
#filtroEtiqueta{padding:10px 12px 8px!important}
#filtroBtn,#filtroSub10Btn{padding:8px 12px!important;font-size:13.5px!important}
#busca{margin-top:8px!important;padding:9px 12px!important}
#qualidadeNumero{border:1px solid #e9edef;border-radius:10px;padding:10px 12px!important;background:#f7f8fa;font-weight:600;font-size:13.5px;margin:10px 0}
#btnInstalarApp,#btnNotificacoes,#btnTestarNotificacao,#btnSair{max-width:340px}
body.sem-conversa #rodape,body.sem-conversa #caixaVariaveisModelo{display:none!important}
body.sem-conversa #relogioDigital,body.sem-conversa #timer24h{display:none!important}
body.sem-conversa:not(.ficha-aberta) #fichaCliente{display:none!important}
body.sem-conversa #msgs{position:relative}
body.sem-conversa #msgs::after{content:'Selecione uma conversa';position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(255,255,255,.92);color:#54656f;font-size:15px;font-weight:600;padding:12px 22px;border-radius:999px;box-shadow:0 1px 4px rgba(11,20,26,.14);white-space:nowrap}

/* ===== Tela limpa: tudo do topo da conversa mora no A1 (Configuracoes) ===== */
#topo{justify-content:flex-start}
/* Tudo na esquerda, padrao WhatsApp, no celular e no computador:
   voltar (celular), foto/avatar, nome e numero. */
#topoIdentidade{justify-content:flex-start}
#btnVoltarMobile{margin-right:0;order:0}
#fotoTopo{order:1}
#tituloCaixa{order:2;text-align:left}
#titulo,#subtituloTopo{text-align:left}
#btnA1{width:100%;box-sizing:border-box;background:linear-gradient(180deg,#7f1d1d,#4a0d10);color:#fff;border:2px solid var(--vh-dourado);border-radius:14px;padding:16px;font-size:20px;font-weight:800;letter-spacing:1px;cursor:pointer}
#a1Painel{display:none;margin-top:14px}
#a1Painel.aberto{display:block}
#a1AvisoConversa{background:#fef2f2;border:1px solid #fecaca;color:#7f1d1d;border-radius:12px;padding:12px 14px;font-size:14px;line-height:1.55;margin-bottom:12px}
#a1AvisoConversa.semConversa{background:#fff4e0;border-color:#f0d9a8;color:#8a5a00;font-weight:600}
.a1Linha{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.a1Rotulo{font-size:11.5px;font-weight:800;letter-spacing:.8px;text-transform:uppercase;color:#8696a0;margin:14px 0 8px}
#a1Painel #relogioDigital,#a1Painel #timer24h,#a1Painel #statusLeitura{display:inline-block!important}
#a1Painel #etiquetaConversa,#a1Painel #sub10Conversa{max-width:none;padding:8px 14px!important;font-size:13.5px}
#a1Painel #btnFichaMobile{display:inline-block!important}
#a1Painel #menuTopo{display:flex!important;position:static;width:auto;max-height:none;overflow:visible;border:0;box-shadow:none;padding:0;flex-direction:column;gap:8px;background:transparent}
#a1Painel #menuTopo button{width:100%;box-sizing:border-box;text-align:center;border-radius:10px;padding:12px 14px;font-size:14.5px;order:7}
#a1Painel #btnArquivar{order:1}#a1Painel #btnFecharConversa{order:2}#a1Painel #btnConcluirTarefa{order:3}
#a1Painel #btnFunil{order:4}#a1Painel #btnSirene{order:5}#a1Painel #btnEtiquetas{order:6}
#a1Painel .listaTopo{left:0;right:auto}
/* ===== Abinhas laterais (desktop): fechar SO o menu Vivaz House / ficha =====
   A lista de conversas (#coluna) NUNCA fecha: fica sempre visivel no desktop. */
.baixarMidia{display:inline-block;margin:6px 0 2px;padding:5px 12px;border-radius:999px;background:#dcf8c6;color:#075e54;font-size:12.5px;font-weight:700;text-decoration:none;border:1px solid #25d366}
#avisoEmbaixoPainel{position:fixed;left:50%;bottom:84px;transform:translateX(-50%);z-index:100000;max-width:min(560px,calc(100vw - 24px));background:#b91c1c;color:#fff;font-size:13.5px;font-weight:600;line-height:1.35;padding:10px 16px;border-radius:12px;box-shadow:0 10px 32px rgba(11,20,26,.35);opacity:0;transition:opacity .35s ease;text-align:center;pointer-events:none}
#toastsNotifPC{position:fixed;right:16px;bottom:16px;z-index:99999;display:flex;flex-direction:column;gap:10px;max-width:min(360px,calc(100vw - 32px))}
.toastNotifPC{background:#fff;color:#111b21;border-left:5px solid #25d366;border-radius:12px;box-shadow:0 10px 32px rgba(11,20,26,.32);padding:12px 38px 12px 14px;cursor:pointer;position:relative;animation:toastNotifPCEntra .25s ease}
.toastNotifPC b{display:block;font-size:14.5px;margin-bottom:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.toastNotifPC span{display:block;font-size:13.5px;color:#3b4a54;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.toastNotifPC button{position:absolute;top:4px;right:6px;border:0;background:transparent;color:#8696a0;font-size:18px;line-height:1;cursor:pointer;padding:4px}
@keyframes toastNotifPCEntra{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
#notifPcStatus{font-weight:600}
#avisoTelaRestaurada{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);z-index:99998;background:#4a0d10;color:#fff;font-weight:700;font-size:14px;padding:10px 18px;border-radius:999px;box-shadow:0 8px 28px rgba(11,20,26,.35);opacity:0;transition:opacity .25s;pointer-events:none}
body{touch-action:manipulation}
/* Visual discreto: o botao mantem area de toque generosa (36x88), mas o
   desenho e so uma pilulazinha clara e semi-transparente (::before),
   que ganha destaque ao passar o mouse / tocar / focar. */
.abinhaLateral{display:none;position:fixed;top:50%;transform:translateY(-50%);z-index:9990;width:36px;height:88px;padding:0;border:0;background:transparent;color:rgba(74,13,16,.55);font-size:15px;font-weight:600;line-height:1;cursor:pointer;box-shadow:none;align-items:center;justify-content:center;transition:left .25s ease,right .25s ease,color .15s;pointer-events:auto;touch-action:manipulation;-webkit-tap-highlight-color:transparent;user-select:none}
.abinhaLateral::before{content:"";position:absolute;top:50%;transform:translateY(-50%);width:15px;height:46px;background:rgba(255,255,255,.5);border:1px solid rgba(74,13,16,.10);box-shadow:0 1px 5px rgba(11,20,26,.10);z-index:-1;transition:width .15s ease,background .15s ease,border-color .15s ease}
#abinhaEsquerda::before{left:0;border-left:0;border-radius:0 9px 9px 0}
#abinhaDireita::before{right:0;border-right:0;border-radius:9px 0 0 9px}
.abinhaLateral:hover,.abinhaLateral:focus-visible,.abinhaLateral:active{color:#7f1d1d;filter:none}
.abinhaLateral:hover::before,.abinhaLateral:focus-visible::before,.abinhaLateral:active::before{width:20px;background:rgba(255,255,255,.92);border-color:rgba(127,29,29,.28)}
/* Sem isto, o button:active global (transform:scale) apagava o translateY(-50%)
   e a abinha pulava pra baixo no meio do clique: o clique se perdia. */
.abinhaLateral:active{transform:translateY(-50%) scale(.94)}
#abinhaEsquerda{left:216px;justify-content:flex-start;padding-left:3px}
#abinhaDireita{right:292px;justify-content:flex-end;padding-right:3px}
@media(max-width:1280px){#abinhaEsquerda{left:196px}#abinhaDireita{right:262px}}
@media(max-width:1100px){#abinhaEsquerda{left:78px}}
@media(min-width:769px){
body[data-tela="atendimento"] #abinhaEsquerda{display:flex}
body.esquerda-fechada[data-tela="atendimento"] #menuPlataforma{display:none!important}
body.esquerda-fechada #abinhaEsquerda{left:0}
}
@media(min-width:1025px){
body[data-tela="atendimento"]:not(.sem-conversa) #abinhaDireita{display:flex}
body.direita-fechada[data-tela="atendimento"] #fichaCliente{display:none!important}
body.direita-fechada #abinhaDireita{right:0}
}
/* Ficha manual em qualquer largura: fechada vence overlay antigo. */
body.direita-fechada[data-tela="atendimento"] #fichaCliente{display:none!important}
/* ===== Etiqueta discreta ao lado do nome, no topo da conversa ===== */
#caixaEtiquetaTopo{position:relative;order:3;flex-shrink:1;min-width:0}
#etiquetaTopo{display:inline-flex;align-items:center;gap:4px;max-width:190px;padding:4px 11px!important;border-radius:999px;font-size:11.5px;font-weight:700;line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:inset 0 0 0 1px rgba(11,20,26,.12)}
#listaEtiquetasTopo{left:0;right:auto}
@media(max-width:768px){#etiquetaTopo{max-width:118px;font-size:11px;padding:3px 9px!important}}
/* ===== Celular so Atendimento (pedido do Guaraci): menu inferior e
   outras telas somem no mobile; notebook continua completo. ===== */
@media(max-width:768px){
#menuPlataforma{display:none!important}
#lista{padding-bottom:env(safe-area-inset-bottom)}
#telaCampanhas,#telaContatos,#telaFunil,#telaRelatorios,#telaConfiguracoes{display:none!important}
#avisoEmbaixoPainel{bottom:24px}
#linhaSinoCelular.mostrar{display:flex;justify-content:flex-end;padding:8px 12px 0;background:#fff}
#btnSinoCelular{width:auto;padding:5px 12px!important;font-size:12px;font-weight:600;color:#7a1220;background:#fff1f2;border:1px solid #f3c2c8;border-radius:999px;box-shadow:none}
}
#linhaSinoCelular{display:none}
/* ===== Celular: acoes da conversa acessiveis sem sair do Atendimento =====
   Arquivar/fechar/ficha/timer moravam no A1 (Configuracoes), que some
   no mobile. A barrinha abaixo do topo da conversa traz tudo de volta. */
#acoesConversaMobile{display:none}
@media(max-width:768px){
body.chat-aberto #acoesConversaMobile{display:flex;gap:6px;align-items:center;padding:6px calc(8px + env(safe-area-inset-right)) 6px calc(8px + env(safe-area-inset-left));background:#f0f2f5;border-bottom:1px solid #d1d7db;overflow-x:auto;-webkit-overflow-scrolling:touch;flex-shrink:0}
#acoesConversaMobile button{flex:0 0 auto;padding:7px 11px!important;font-size:12.5px!important;font-weight:700;border-radius:999px;background:#fff;color:#4a0d10;border:1px solid #d1d7db;box-shadow:none}
#btnFecharMobile{background:#e53935!important;color:#fff!important;border-color:#e53935!important}
#timer24hMobile{flex:0 0 auto;font-size:12px;font-weight:700;background:#c81e1e;color:#fff;padding:6px 10px;border-radius:999px;white-space:nowrap}
}
/* Paisagem de celular (largura de tablet, altura curta, toque): continua
   so Atendimento, nao escancara menu/telas do computador. */
body.celular-paisagem #menuPlataforma{display:none!important}
body.celular-paisagem #telaCampanhas,body.celular-paisagem #telaContatos,body.celular-paisagem #telaFunil,body.celular-paisagem #telaRelatorios,body.celular-paisagem #telaConfiguracoes{display:none!important}
body.celular-paisagem .abinhaLateral{display:none!important}
body.celular-paisagem #coluna{width:100%;max-width:none;border-right:0;box-shadow:none}
body.celular-paisagem #lista{padding-bottom:env(safe-area-inset-bottom)}
body.celular-paisagem #chat{position:fixed;inset:0;z-index:30;transform:translateX(100%);transition:transform .22s ease;visibility:hidden}
body.celular-paisagem.chat-aberto #chat{transform:translateX(0);visibility:visible}
body.celular-paisagem #btnVoltarMobile{display:inline-flex}
body.celular-paisagem.chat-aberto #acoesConversaMobile{display:flex;gap:6px;align-items:center;padding:6px calc(8px + env(safe-area-inset-right)) 6px calc(8px + env(safe-area-inset-left));background:#f0f2f5;border-bottom:1px solid #d1d7db;overflow-x:auto;flex-shrink:0}
body.celular-paisagem #acoesConversaMobile button{flex:0 0 auto;padding:7px 11px!important;font-size:12.5px!important;font-weight:700;border-radius:999px;background:#fff;color:#4a0d10;border:1px solid #d1d7db;box-shadow:none}
body.celular-paisagem #btnFecharMobile{background:#e53935!important;color:#fff!important;border-color:#e53935!important}
body.celular-paisagem #timer24hMobile{flex:0 0 auto;font-size:12px;font-weight:700;background:#c81e1e;color:#fff;padding:6px 10px;border-radius:999px;white-space:nowrap}
body.celular-paisagem #linhaSinoCelular.mostrar{display:flex;justify-content:flex-end;padding:8px 12px 0;background:#fff}
body.celular-paisagem #btnSinoCelular{width:auto;padding:5px 12px!important;font-size:12px;font-weight:600;color:#7a1220;background:#fff1f2;border:1px solid #f3c2c8;border-radius:999px;box-shadow:none}
body.celular-paisagem .fecharFicha{display:inline-block}
body.celular-paisagem.ficha-aberta #fichaCliente{display:block;position:fixed;top:0;right:0;bottom:0;width:min(350px,94vw);z-index:40;box-shadow:-8px 0 28px rgba(11,20,26,.3);padding-top:calc(20px + env(safe-area-inset-top))}
body.celular-paisagem #fichaCliente{display:none}
body.celular-paisagem.ficha-aberta #fichaCliente{display:block}
/* Lote B acessibilidade: fonte 16px nos campos (iPhone nao da zoom),
   alvos de toque maiores, foco visivel na lista, copiar texto. */
@media(pointer:coarse){
input,textarea,select,#busca,.fichaCampo,.campoRobo,.campoCampanha,.caixaVariaveisModelo input,#variaveisModeloCampanha input,#buscaContatos,#filtroEtiquetaContatos{font-size:16px!important}
#btnVoltarMobile{width:44px!important;height:44px!important;flex-basis:44px!important}
#btnEmoji,#btnAnexar{width:44px!important;height:44px!important;flex-basis:44px!important}
#modeloBtn,#btnEnviarModelo,#btnAtualizarModelos{min-height:40px}
#btnAbertas,#btnFechadas{min-height:40px}
#acoesConversaMobile button{min-height:40px}
#btnSinoCelular{min-height:40px}
.opcaoEtiqueta{min-height:44px}
.itemEncaminhar{min-height:52px}
.btnTentarDeNovo{min-height:36px;padding:8px 14px}
#etiquetaTopo{min-height:32px}
}
.item:focus-visible,.cartao:focus-visible{outline:2px solid #dc2626;outline-offset:-2px}
.balao{-webkit-user-select:text;user-select:text}
@media(min-width:769px) and (max-width:1024px){
/* Notebook/tablet estreito (touch): coluna menor, conversa respira */
#coluna{width:272px!important}
#menuPlataforma{width:68px!important;padding:14px 6px!important}
#msgs{padding:16px 4% 12px}
.balao{max-width:80%}
}
</style></head><body data-tela="atendimento" class="sem-conversa direita-fechada">
<button type="button" id="abinhaEsquerda" class="abinhaLateral" data-lado="esquerda" title="Fechar menu Vivaz House" aria-label="Fechar menu Vivaz House" aria-expanded="true">‹</button>
<button type="button" id="abinhaDireita" class="abinhaLateral" data-lado="direita" title="Abrir ficha do cliente" aria-label="Abrir ficha do cliente" aria-expanded="false">‹</button>

<nav id="menuPlataforma" aria-label="Menu principal">
<div class="marcaVivaz"><div class="marcaSimbolo">VH</div><div class="marcaTexto"><div class="marcaNome">VIVAZ HOUSE</div><div class="marcaSub">Painel WhatsApp</div></div></div>
<button class="itemMenu ativo" id="menuAtendimento" onclick="mostrarTela('atendimento')" aria-current="page"><svg viewBox="0 0 24 24"><path d="M21 12a8 8 0 0 1-8 8H4l-1 1V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z"/></svg><span>Atendimento</span><span class="badgeMenu" id="badgeAguardando">0</span></button>
<button class="itemMenu" id="menuCampanhas" onclick="mostrarTela('campanhas')"><svg viewBox="0 0 24 24"><path d="M3 11v3l4 1 2 5h2l-2-5 9 4V5L7 10H3z"/><path d="M18 9a4 4 0 0 1 0 6"/></svg><span>Campanhas</span></button>
<button class="itemMenu" id="menuContatos" onclick="mostrarTela('contatos')"><svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><path d="M16 5a3.5 3.5 0 0 1 0 6.6M18.5 14.9c1.6.8 2.5 2.5 2.5 5.1"/></svg><span>Contatos</span></button>
<button class="itemMenu" id="menuFunil" onclick="mostrarTela('funil')"><svg viewBox="0 0 24 24"><path d="M4 4h16l-6.5 8v6L10 20v-8L4 4z"/></svg><span>Funil</span></button>
<button class="itemMenu" id="menuRelatorios" onclick="mostrarTela('relatorios')"><svg viewBox="0 0 24 24"><path d="M4 20V10M10 20V4M16 20v-8M21 20H3"/></svg><span>Relatórios</span></button>
<button class="itemMenu" id="menuConfiguracoes" onclick="mostrarTela('configuracoes')"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1"/></svg><span>Configurações</span></button>
<div class="menuRodape">Operador<br><b>${req.operador}</b><br>Vivaz House<br><span id="qualidadeMenu" title="Qualidade do número">Qualidade: ⚪ carregando</span></div>
</nav>
<div id="coluna"><div id="linhaSinoCelular"><button type="button" id="btnSinoCelular" onclick="ativarNotificacoesCelular()" aria-label="Ativar notificações neste aparelho">🔔 Ativar notificações</button></div><div id="filtroEtiqueta">
<button id="filtroBtn" onclick="alternarListaFiltro()"></button><span id="listaFiltro" class="listaEtiquetas"></span>
<button id="filtroSub10Btn" onclick="alternarListaFiltroSub10()" style="margin-top:8px;display:none"></button><span id="listaFiltroSub10" class="listaEtiquetas"></span>
<input id="busca" placeholder="🔍 Buscar pelo nome ou número de telefone" aria-label="Buscar pelo nome ou número de telefone" oninput="buscarConversasDigitou()">
</div><div style="display:flex;gap:8px;padding:6px 10px;border-bottom:1px solid #e9edef"><button id="btnAbertas" onclick="alternarVerFechadas(false)" style="flex:1;background:#c81e1e;font-weight:bold;padding:3px 4px;font-size:11px">🔴 Abertas</button><button id="btnFechadas" onclick="alternarVerFechadas(true)" style="flex:1;background:#999;font-weight:bold;padding:3px 4px;font-size:11px">🔴 Fechadas</button></div><div id="lista"></div></div>
<div id="chat">
<div id="topo"><span id="topoIdentidade"><button id="btnVoltarMobile" onclick="voltarParaLista()" aria-label="Voltar para a lista de conversas">←</button><span id="fotoTopo" class="avatar" style="display:none" aria-hidden="true"></span><span id="tituloCaixa"><span id="titulo">Selecione uma conversa</span><span id="subtituloTopo"></span></span><span id="caixaEtiquetaTopo"><button type="button" id="etiquetaTopo" onclick="alternarListaEtiquetasTopo(event)" style="display:none"></button><span id="listaEtiquetasTopo" class="listaEtiquetas listaTopo"></span></span></span>
</div>
<div id="acoesConversaMobile" aria-label="Ações da conversa"><span id="timer24hMobile" title="Janela de 24h">⏳ 24h: --:--:--</span><button type="button" id="btnArquivarMobile" onclick="alternarArquivar()">🗄️ Arquivar</button><button type="button" id="btnFecharMobile" onclick="abrirFecharConversa()">🔒 Fechar conversa</button><button type="button" id="btnFichaConversaMobile" onclick="alternarFichaMobile()">👤 Ficha</button></div>
<div class="areaMsgs"><div id="msgs"></div><button type="button" id="btnDescerFim" class="btnDescerFim" style="display:none" aria-label="Descer pra última mensagem" title="Descer pra última mensagem"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 8.5 12 15l6.5-6.5"/></svg><span class="seloNovasFim" style="display:none"></span></button></div>
<div id="caixaVariaveisModelo" class="caixaVariaveisModelo"></div>
<div id="rodape">
<input type="hidden" id="telefone">
<div id="painelEmojis" aria-label="Seletor de emojis"><div id="abasEmojis"></div><div id="gradeEmojis"></div></div>
<div id="linhaComposer">
<button id="btnAnexar" onclick="document.getElementById('arquivoAnexo').click()" aria-label="Anexar arquivo" title="Anexar"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
<input type="file" id="arquivoAnexo" style="display:none" onchange="enviarArquivo(this)">
<div id="caixaTextoComposer"><button id="btnEmoji" onclick="alternarEmojis(event)" aria-label="Emojis" title="Emojis"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5c.8 1.2 2 1.9 3.5 1.9s2.7-.7 3.5-1.9"/><circle cx="9" cy="9.5" r=".6" fill="currentColor"/><circle cx="15" cy="9.5" r=".6" fill="currentColor"/></svg></button><textarea id="texto" placeholder="Mensagem" rows="1" aria-label="Mensagem"></textarea></div>
<button id="btnGravar" onclick="acaoComposer()" aria-label="Gravar áudio" title="Gravar áudio"><span id="iconeComposer"></span><span id="tempoGravacao"></span></button>
</div>
<div id="linhaModelo">
<span id="caixaModelo" style="position:relative"><button id="modeloBtn" onclick="alternarListaModelos()">Modelo ▾</button><span id="listaModelos" class="listaEtiquetas listaModelosBox"></span><span id="previaModelo" class="previaModelo"></span></span>
<button id="btnEnviarModelo" onclick="enviarModelo()">Enviar modelo</button><button id="btnAtualizarModelos" title="Atualizar lista de modelos" aria-label="Atualizar lista de modelos" onclick="tentarCarregarModelos()" style="flex:0 0 auto;padding:5px 9px!important;font-size:12px!important">↻</button>
</div>
</div></div>

<aside id="fichaCliente" aria-label="Ficha do cliente"><button class="fecharFicha" onclick="alternarFichaMobile()">Fechar</button><div class="fichaTitulo">Ficha do cliente</div><div id="fichaConteudo"><div class="fichaVazia">Selecione uma conversa para ver os dados do cliente aqui.</div></div><div id="roboFicha"></div></aside>
<section class="telaPlataforma" id="telaCampanhas">
<div class="telaCabecalho"><h1>Campanhas</h1><p>Envio em massa com modelo aprovado, público por etiqueta ou interesse, agendamento e relatório de entrega. Nada sai sem você confirmar o total de destinatários.</p></div>
<div class="cartaoTela"><h2>Nova campanha</h2>
<div class="campanhaAviso">⚠️ <b>A entrega depende da cobrança da Meta estar regularizada.</b> Com fatura pendente (erro 131042), os modelos não entregam: a campanha pausa sozinha e espera você regularizar e tocar em Retomar, sem queimar a lista. Quem responder <b>SAIR</b> ou <b>PARAR</b> sai das próximas campanhas automaticamente.</div>
<label class="campanhaRotulo" for="campanhaNome">Nome da campanha (opcional)</label>
<input id="campanhaNome" class="campoCampanha" maxlength="120" placeholder="ex.: Lançamento Mooca — julho">
<label class="campanhaRotulo">Modelo aprovado</label>
<span id="caixaModeloCampanha"><button id="modeloCampanhaBtn" onclick="alternarListaModelosCampanha()">Carregando modelos... ▾</button><span id="listaModelosCampanha" class="listaEtiquetas"></span><div id="previaModeloCampanha"></div></span>
<div id="variaveisModeloCampanha"></div>
<label class="campanhaRotulo" for="campanhaPublicoTipo">Público</label>
<select id="campanhaPublicoTipo" class="campoCampanha" onchange="mudouPublicoCampanha()">
<option value="etiqueta">Por etiqueta da conversa</option>
<option value="interesse">Por interesse da ficha</option>
<option value="todos">Todos os contatos do painel</option>
</select>
<div id="campanhaPublicoEtiquetaCaixa">
<label class="campanhaRotulo" for="campanhaPublicoEtiqueta">Etiqueta</label>
<select id="campanhaPublicoEtiqueta" class="campoCampanha" onchange="atualizarContagemCampanha()"></select>
</div>
<div id="campanhaPublicoInteresseCaixa" style="display:none">
<label class="campanhaRotulo" for="campanhaPublicoInteresse">Interesse (trecho do texto da ficha)</label>
<input id="campanhaPublicoInteresse" class="campoCampanha" list="campanhaInteresses" maxlength="120" placeholder="ex.: Mooca, 2 dorms, MCMV" oninput="atualizarContagemCampanha()">
<datalist id="campanhaInteresses"></datalist>
</div>
<div class="campanhaContagem" id="campanhaContagem">Contando o público...</div>
<div class="campanhaRotulo">Quando enviar</div>
<div class="campanhaQuando">
<label><input type="radio" name="campanhaQuando" id="campanhaAgora" checked onchange="mudouQuandoCampanha()"> Enviar agora</label>
<label><input type="radio" name="campanhaQuando" id="campanhaAgendar" onchange="mudouQuandoCampanha()"> Agendar</label>
</div>
<input type="datetime-local" id="campanhaQuandoData" class="campoCampanha" style="display:none">
<p style="margin-top:10px">Horário de Brasília. O envio sai em lotes com ritmo seguro (pausa entre mensagens), dá pra pausar, retomar e cancelar. Se o servidor estiver dormindo na hora agendada, a campanha sai atrasada assim que ele acordar e o relatório mostra o atraso.</p>
<div style="margin-top:14px"><button class="botaoTela" id="btnCriarCampanha" onclick="criarCampanha()">Criar campanha</button>
<button class="botaoTela secundario" onclick="mostrarTela('campanhas')">Nova campanha aqui em cima</button></div>
<div id="campanhaFeedback" class="fichaFeedback"></div>
</div>
<div class="cartaoTela" id="cartaoListasAntigas" style="display:none"><h2>Listas salvas do disparo antigo</h2>
<p>O disparo antigo foi aposentado (ele podia mandar duplicado). Suas listas salvas <b>não foram apagadas</b>: ficam aqui pra você copiar os números e usar em Contatos/Campanhas.</p>
<div id="listaListasAntigas"></div></div>
<div class="cartaoTela"><h2>Suas campanhas</h2>
<p>Relatório de cada campanha: total, enviados, entregues, lidos, respondidos (quem respondeu depois do envio) e falhas com o motivo.</p>
<div id="listaCampanhas"><p>Carregando campanhas...</p></div>
</div>
<div class="cartaoTela"><h2>Descadastrados (opt-out)</h2>
<p>Quem respondeu <b>SAIR/PARAR</b> ou foi descadastrado aqui nunca recebe campanha. Tirar daqui volta a permitir campanhas pra pessoa (a lista negra é separada e continua valendo).</p>
<div class="linhaLista"><input id="optoutTelefone" class="campoCampanha" placeholder="Telefone com DDD, ex.: 11999999999" inputmode="tel"><button class="botaoTela" style="margin:0" onclick="adicionarOptoutCampanha()">Descadastrar</button></div>
<div id="listaOptout" style="margin-top:10px"><p>Carregando...</p></div>
<p style="margin-top:14px"><button class="botaoTela secundario" onclick="location.href='/lista-negra'">Lista negra</button></p>
</div>
</section>
<section class="telaPlataforma" id="telaContatos">
<div class="telaCabecalho"><h1>Contatos</h1><p>Quem já conversou com a Vivaz House e os contatos importados. Toque em um contato para abrir a conversa ou a ficha, sem enviar nada.</p></div>
<div class="cartaoTela"><h2>Contatos do painel</h2>
<p>Importar uma planilha CSV (colunas <b>nome</b> e <b>telefone</b>, separador vírgula ou ponto e vírgula) só cadastra os contatos aqui — <b>nenhuma mensagem é enviada</b> na importação.</p>
<div class="barraContatos">
<button class="botaoTela" id="btnImportarContatos" onclick="document.getElementById('arquivoContatosCsv').click()">Importar CSV</button>
<input type="file" id="arquivoContatosCsv" accept=".csv,.txt,text/csv" style="display:none" onchange="importarContatosCsv(this)">
<a class="botaoTela secundario botaoExportar" href="/api/contatos/exportar.csv" download="contatos-vivaz.csv">Exportar CSV</a>
</div>
<div id="relatorioImportacao"></div>
<input id="buscaContatos" placeholder="Buscar pelo nome, número ou interesse" oninput="renderizarContatos()">
<select id="filtroEtiquetaContatos" onchange="filtroEtiqContatos=this.value;renderizarContatos()"></select>
<div id="resumoContatos" style="color:#667781;font-size:13px;margin-bottom:6px"></div>
<div id="listaContatos"></div></div>
</section>
<section class="telaPlataforma" id="telaFunil"><iframe id="quadroFunil" title="Funil de vendas" loading="lazy"></iframe></section>
<section class="telaPlataforma" id="telaRelatorios">
<div class="telaCabecalho"><h1>Relatórios</h1><p>Como está o atendimento da Vivaz House: conversas novas e respondidas, quem está esperando, tempo de primeira resposta, mensagens, modelos e campanhas. Calculado na hora, dos dados que o painel já tem — onde não há dado, aparece “sem dados”.</p></div>
<div class="cartaoTela"><h2>Resumo do período</h2>
<div class="barraRelatorios">
<button class="btnPeriodo" id="btnPeriodoHoje" onclick="trocarPeriodoRelatorio('hoje')">Hoje</button>
<button class="btnPeriodo ativo" id="btnPeriodo7d" onclick="trocarPeriodoRelatorio('7d')">Últimos 7 dias</button>
<button class="btnPeriodo" id="btnPeriodo30d" onclick="trocarPeriodoRelatorio('30d')">Últimos 30 dias</button>
<button class="botaoTela secundario" onclick="renderizarRelatorios()">Atualizar</button>
<a class="botaoTela" id="linkExportarRelatorio" href="/api/relatorios/exportar.csv?periodo=7d" download>Exportar CSV</a>
</div>
<p id="relatorioPeriodoTexto">Carregando os números...</p>
<div class="gradeNumeros" id="gradeRelatorios"></div></div>
<div class="cartaoTela"><h2>Aguardando resposta agora</h2>
<p>Quem mandou a última mensagem, ainda não foi aberto desde então e não teve resposta de atendimento (as mais antigas primeiro). Abriu a conversa, ela sai daqui mesmo sem responder; se o cliente mandar outra mensagem, volta. Toca numa conversa para abrir no Atendimento.</p>
<div id="relatorioAguardando"><p>Carregando...</p></div></div>
<div class="cartaoTela"><h2>Por dia</h2>
<p>Conversas novas e respondidas por dia, com as mensagens recebidas e enviadas (horário de Brasília).</p>
<div class="rolagemTabela" id="relatorioPorDia"><p>Carregando...</p></div></div>
<div class="cartaoTela"><h2>Por operador</h2>
<p>Mensagens e conversas de cada um no período. Mensagens antigas sem operador registrado contam como Guaraci.</p>
<div class="rolagemTabela" id="relatorioOperadores"><p>Carregando...</p></div></div>
<div class="cartaoTela"><h2>Qualidade do número</h2>
<div id="relatorioQualidade"><p>Carregando...</p></div></div>
<div class="cartaoTela"><h2>Modelos mais usados</h2>
<p>Modelos enviados no período, do mais usado para o menos usado.</p>
<div id="relatorioModelos"><p>Carregando...</p></div></div>
<div class="cartaoTela"><h2>Campanhas recentes</h2>
<p>Resumo das últimas campanhas criadas. O detalhe completo fica na tela de Campanhas.</p>
<div id="relatorioCampanhas"><p>Carregando...</p></div>
<p style="margin-top:14px"><button class="botaoTela secundario" onclick="mostrarTela('campanhas')">Ver campanhas</button></p></div>
<div class="cartaoTela"><h2>Como os números são calculados</h2>
<ul class="listaDefinicoes">
<li><b>Período:</b> dias de calendário no horário de Brasília, incluindo hoje, até agora (Hoje, últimos 7 ou últimos 30 dias).</li>
<li><b>Conversa nova:</b> a primeira mensagem registrada da conversa (do cliente ou do painel) caiu no período.</li>
<li><b>Respondida:</b> o cliente mandou mensagem no período e houve resposta de atendimento (Guaraci ou Robô, que não falhou) depois dela. Mensagem de campanha e resposta que falhou não contam como resposta. Conta uma vez por ciclo cliente–resposta, no dia da resposta: outra mensagem sua no dia seguinte, sem o cliente chamar de novo, não conta de novo.</li>
<li><b>Aguardando agora:</b> a última mensagem do cliente ainda não teve resposta de atendimento válida depois dela (campanha ou resposta que falhou não tiram da lista) e a conversa ainda não foi aberta desde essa mensagem, fora as conversas fechadas e incluindo as arquivadas. Abriu, sai da contagem mesmo sem responder; mensagem nova do cliente volta a contar. É o mesmo número do botão e do badge Aguardando resposta do Atendimento, uma foto de agora, igual em qualquer período.</li>
<li><b>Tempo de primeira resposta:</b> nas conversas em que a primeira mensagem do cliente caiu no período, o tempo até a primeira resposta de atendimento. Se nenhuma conversa assim foi respondida, aparece “sem dados”.</li>
<li><b>Mensagens enviadas:</b> tudo que o painel registrou como enviado no período, incluindo as que falharam (o número de falhas aparece junto).</li>
<li><b>Por operador:</b> Guaraci, Robô e Campanha. Mensagens antigas de outro operador ou sem registro contam como Guaraci.</li>
<li><b>Modelos:</b> nome gravado no histórico do envio (lista com os 10 mais usados). <b>Campanhas recentes:</b> as 5 últimas criadas, de qualquer data. <b>Qualidade:</b> última confirmação da Meta guardada no painel, com a data e a idade mostradas no cartão (nem sempre é ao vivo).</li>
</ul></div>
</section>
<section class="telaPlataforma" id="telaConfiguracoes">
<div class="telaCabecalho"><h1>Configurações</h1><p>Robô de atendimento e atalhos do painel. O robô só responde sozinho depois que você ligar aqui embaixo — enquanto estiver desligado, nenhuma mensagem automática é enviada.</p></div>
<div class="cartaoTela"><button id="btnA1" onclick="alternarA1()" aria-expanded="false" aria-controls="a1Painel">A1</button>
<div id="a1Painel">
<p style="margin-top:12px">Tudo que ficava no topo da conversa (menu ☰, etiqueta, contagem da janela de 24h, relógio e robô) mora aqui agora, pra tela da conversa ficar limpa.</p>
<div id="a1AvisoConversa">Nenhuma conversa aberta. Volta no Atendimento, abre uma conversa e depois usa o A1: os botões daqui agem na conversa que estiver aberta.</div>
<div class="a1Rotulo">Janela de 24h, relógio e robô da conversa</div>
<div class="a1Linha"><span id="relogioDigital" style="font-size:20px;font-weight:bold;background:#000;color:#fff;padding:6px 12px;border-radius:6px">00:00:00</span>
<button id="btnRoboConversa" style="display:none" onclick="alternarRoboConversa()">🤖 Robô</button></div>
<div class="a1Rotulo">Etiqueta da conversa</div>
<div class="a1Linha"><span id="caixaEtiqueta" style="position:relative"><button id="etiquetaConversa" onclick="alternarListaEtiquetas()" style="display:none"></button><span id="listaEtiquetasConversa" class="listaEtiquetas listaTopo"></span></span>
<span id="caixaSub10" style="position:relative"><button id="sub10Conversa" onclick="alternarListaSub10()" style="display:none"></button><span id="listaSub10Conversa" class="listaEtiquetas listaTopo"></span></span>
<button id="btnFichaMobile" onclick="abrirFichaA1()">👤 Ficha do cliente</button></div>
<div class="a1Rotulo">Ações</div>
<span id="menuTopo">
<button id="btnArquivar" onclick="fecharMenu();alternarArquivar();atualizarA1()" style="display:none">🗄️ Arquivar</button>
<button id="btnFecharConversa" onclick="fecharMenu();abrirFecharConversa();atualizarA1()" style="display:none;background:#e53935">🔒 Fechar conversa</button>
<button id="btnConcluirTarefa" onclick="fecharMenu();concluirTarefa();atualizarA1()" style="display:none;background:#fb8c00">✔️ Concluir tarefa</button>
<button id="btnFunil" onclick="fecharMenu();window.open('/funil','_blank')">📊 Funil de vendas</button>
<button id="btnDisparo" onclick="fecharMenu();mostrarTela('campanhas')">📣 Campanhas</button>
<button id="btnSirene" onclick="fecharMenu();testarSirene()">🔊 Testar sirene</button>
<button id="btnEtiquetas" onclick="fecharMenu();abrirEtiquetas()">🏷️ Renomear etiquetas</button>
</span>
</div></div>
<div class="cartaoTela"><h2>🤖 Robô de atendimento</h2>
<div id="roboAviso" class="roboAviso desligado">⏸️ Carregando o estado do robô...</div>
<label class="roboLiga"><input type="checkbox" id="roboLigado" onchange="roboDigitou()"> <span><b>Ligar o robô</b> — ele passa a responder automaticamente quem chamar no WhatsApp (boas-vindas, menu, fora de horário e palavras-chave). Desligado, ele não manda nada.</span></label>
<p class="roboDica">Os textos abaixo são uma sugestão: edita do seu jeito e toca em <b>Salvar configuração do robô</b>. Use <b>{{nome}}</b> onde quiser o primeiro nome do cliente. Só o Guaraci consegue salvar/ligar.</p>
<label class="roboRotulo" for="roboBoasVindas">Mensagem de boas-vindas (primeira mensagem de conversa nova)</label>
<textarea id="roboBoasVindas" class="campoRobo" rows="3" maxlength="1000" oninput="roboDigitou()"></textarea>
<label class="roboRotulo" for="roboMenuTexto">Texto do menu de opções</label>
<textarea id="roboMenuTexto" class="campoRobo" rows="2" maxlength="1024" oninput="roboDigitou()"></textarea>
<div class="roboGrade">
<div><label class="roboRotulo" for="roboOpTitulo0">Botão 1 (máx. 20 letras)</label><input id="roboOpTitulo0" class="campoRobo" maxlength="20" oninput="roboDigitou()">
<label class="roboRotulo" for="roboOpResposta0">Resposta do botão 1</label><textarea id="roboOpResposta0" class="campoRobo" rows="3" maxlength="1000" oninput="roboDigitou()"></textarea></div>
<div><label class="roboRotulo" for="roboOpTitulo1">Botão 2 (máx. 20 letras)</label><input id="roboOpTitulo1" class="campoRobo" maxlength="20" oninput="roboDigitou()">
<label class="roboRotulo" for="roboOpResposta1">Resposta do botão 2</label><textarea id="roboOpResposta1" class="campoRobo" rows="3" maxlength="1000" oninput="roboDigitou()"></textarea></div>
<div><label class="roboRotulo" for="roboOpTitulo2">Botão 3 — chama o corretor e pausa o robô na conversa</label><input id="roboOpTitulo2" class="campoRobo" maxlength="20" oninput="roboDigitou()">
<label class="roboRotulo" for="roboTransferencia">Texto ao transferir pro corretor</label><textarea id="roboTransferencia" class="campoRobo" rows="3" maxlength="1000" oninput="roboDigitou()"></textarea></div>
</div>
<label class="roboRotulo" for="roboForaHorario">Mensagem fora do horário de atendimento</label>
<textarea id="roboForaHorario" class="campoRobo" rows="3" maxlength="1000" oninput="roboDigitou()"></textarea>
<div class="roboRotulo">Horário de atendimento (horário de Brasília)</div>
<div class="roboDias">
<label><input type="checkbox" id="roboDia0" onchange="roboDigitou()"> Dom</label>
<label><input type="checkbox" id="roboDia1" onchange="roboDigitou()"> Seg</label>
<label><input type="checkbox" id="roboDia2" onchange="roboDigitou()"> Ter</label>
<label><input type="checkbox" id="roboDia3" onchange="roboDigitou()"> Qua</label>
<label><input type="checkbox" id="roboDia4" onchange="roboDigitou()"> Qui</label>
<label><input type="checkbox" id="roboDia5" onchange="roboDigitou()"> Sex</label>
<label><input type="checkbox" id="roboDia6" onchange="roboDigitou()"> Sáb</label>
</div>
<div class="roboHoras"><label>Das <input type="time" id="roboInicio" class="campoRobo roboHora" onchange="roboDigitou()"></label>
<label>às <input type="time" id="roboFim" class="campoRobo roboHora" onchange="roboDigitou()"></label></div>
<p class="roboDica">Fora desse horário o robô manda a mensagem de fora de horário (no máximo 1 vez a cada 6 horas por cliente). Quando um operador responde manualmente, o robô pausa naquela conversa; dá pra reativar na ficha do cliente.</p>
<div class="roboRotulo">Regras por palavra-chave (se a mensagem do cliente tiver a palavra, o robô manda a resposta)</div>
<div id="roboRegras"></div>
<button class="botaoTela secundario" onclick="adicionarRegraRobo()">+ Adicionar regra</button>
<div style="margin-top:14px"><button class="botaoTela" id="btnSalvarRobo" onclick="salvarRoboConfig()">Salvar configuração do robô</button></div>
<div id="roboFeedback" class="fichaFeedback"></div>
</div>
<div class="cartaoTela"><h2>✍️ Assinatura automática</h2>
<p>Toda mensagem de texto que você digitar e enviar manualmente sai assinada assim:</p>
<div id="previaAssinatura" style="background:#ffe4e6;border-radius:10px;padding:12px 14px;white-space:pre-wrap;font-size:14px;line-height:1.45;margin-bottom:12px"><span style="font-size:12px;color:#667781">Guaraci | Vivaz:</span>
Oi, tudo bem?</div>
<label class="roboLiga"><input type="checkbox" id="assinaturaLigada" checked onchange="atualizarPreviaAssinatura()"> <span><b>Assinar minhas mensagens</b> — vale pra texto que você digita e pra legenda de foto/vídeo. Modelo, campanha e robô não são assinados.</span></label>
<label class="roboRotulo" for="assinaturaNome">Nome da assinatura</label>
<input id="assinaturaNome" class="campoRobo" maxlength="80" value="Guaraci | Vivaz" oninput="atualizarPreviaAssinatura()">
<div style="margin-top:14px"><button class="botaoTela" id="btnSalvarAssinatura" onclick="salvarAssinatura()">Salvar assinatura</button></div>
<div id="assinaturaFeedback" class="fichaFeedback"></div>
</div>

<div class="cartaoTela"><h2>🔔 Notificação no computador</h2>
<p>Quando um cliente mandar mensagem, o painel toca um sonzinho igual ao WhatsApp Web, mostra um avisinho no canto da tela e conta as não lidas no título da aba — mesmo se você estiver em outra aba ou em outra tela do painel.</p>
<label class="roboLiga"><input type="checkbox" id="notifPcLigada" checked onchange="alternarNotificacaoPC(this)"> <span><b>Notificação no computador</b> — sonzinho, avisinho na tela e aviso do navegador quando chegar mensagem nova de cliente. Isto é separado da sirene de aguardando, que continua desligada.</span></label>
<p id="notifPcStatus">Carregando o estado da notificação...</p>
<p>Pra o aviso aparecer fora da aba do painel (igual WhatsApp Web), o navegador pede sua permissão uma vez. Toque no botão abaixo e depois em <b>Permitir</b> na janelinha do navegador. Se você já bloqueou antes, libere nas configurações do site no navegador.</p>
<div style="display:flex;flex-wrap:wrap;gap:10px;margin-top:12px"><button class="botaoTela" id="btnPermissaoNotifPC" onclick="pedirPermissaoNotificacaoPC()">Permitir notificações no navegador</button>
<button class="botaoTela secundario" id="btnTestarNotifPC" onclick="testarNotificacaoPC()">Testar notificação</button></div>
<div id="notifPcFeedback" class="fichaFeedback"></div>
</div>
<div class="cartaoTela"><h2>💾 Backup do banco</h2>
<p>Cópia de segurança de tudo: conversas, fichas, etiquetas, campanhas e configurações. Senhas e tokens <b>nunca</b> vão no arquivo.</p>
<p>O painel gera um backup automático todo dia de madrugada e guarda os últimos 7 aqui dentro. Isso protege contra erro ou apagamento acidental. Pra proteger contra uma falha do Neon (onde o banco mora), <b>baixa o arquivo de tempos em tempos</b> e guarda no teu celular ou computador.</p>
<div id="backupUltimo" style="margin:10px 0;color:#3b4a54">Carregando backups...</div>
<div style="margin:12px 0"><button class="botaoTela" id="btnBaixarBackup" onclick="baixarBackupAgora()">⬇️ Baixar backup agora</button></div>
<div id="backupLista"></div>
<div style="border-top:1px solid #e5e7eb;margin-top:16px;padding-top:14px">
<h3 style="margin:0 0 8px">Restaurar um backup</h3>
<p style="color:#b3261e"><b>Cuidado:</b> restaurar troca os dados atuais pelos do arquivo. Antes de restaurar, o painel guarda sozinho uma cópia do estado atual.</p>
<input type="file" id="arquivoRestaurar" accept=".json,application/json" onchange="selecionarArquivoRestaurar(this)">
<div id="backupRestaurarInfo" style="margin:10px 0;color:#3b4a54"></div>
<label class="roboRotulo" for="confirmacaoRestaurar">Pra confirmar, digita RESTAURAR</label>
<input id="confirmacaoRestaurar" class="campoRobo" autocomplete="off" autocapitalize="characters" placeholder="RESTAURAR" oninput="atualizarBotaoRestaurar()">
<div style="margin-top:12px"><button class="botaoTela" id="btnRestaurarBackup" onclick="confirmarRestaurarBackup()" disabled>♻️ Restaurar este backup</button></div>
</div>
<div id="backupFeedback" class="fichaFeedback"></div>
</div>
<div class="cartaoTela"><h2>Conta</h2>
<div style="display:flex;gap:12px;align-items:center"><div id="fotoOperador" title="Clica pra trocar a foto" onclick="document.getElementById('arquivoFotoOperador').click()" style="width:56px;height:56px;border-radius:50%;background:#b91c1c;color:#fff;font-size:24px;font-weight:bold;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;background-size:cover;background-position:center">${req.operador.charAt(0)}</div><input type="file" id="arquivoFotoOperador" accept="image/*" style="display:none" onchange="trocarFotoOperador(this)"><div style="min-width:0"><div style="font-weight:bold">Operador: ${req.operador}</div><div style="color:#666;font-size:14px">Empresa: Vivaz House</div><div style="color:#c81e1e;font-size:12px;cursor:pointer" onclick="document.getElementById('arquivoFotoOperador').click()">📷 Anexar foto</div></div></div>
<div id="qualidadeNumero">Qualidade do número: carregando...</div>
<p>Notificações push, instalar o aplicativo e sair ficam aqui, pra lista de conversas ficar livre.</p>
<button id="btnInstalarApp" onclick="instalarApp()">📲 Instalar aplicativo</button>
<button id="btnNotificacoes" onclick="alternarNotificacoes()">🔔 Ativar notificações</button>
<button id="btnTestarNotificacao" onclick="testarNotificacao()">🔔 Testar notificação</button>
<button id="btnSair" onclick="location.href='/logout'">Sair</button>
<button class="botaoTela" onclick="mostrarTela('atendimento')" style="margin-top:12px">Ir para o Atendimento</button></div>
</section>
<div id="modalFechar" class="modal"><div class="caixa"><h2>🔒 Fechar conversa</h2>
<p>Quer deixar uma próxima tarefa agendada pra essa conversa? É opcional.</p>
<label>📌 Próxima tarefa</label><input id="tarefaFechar" style="width:100%;box-sizing:border-box" placeholder="ex: ligar pra falar do apartamento">
<label>🕐 Data e horário pra executar</label><input type="datetime-local" id="quandoFechar" style="width:100%;box-sizing:border-box">
<div class="botoes"><button class="btnFechar" onclick="document.getElementById('modalFechar').style.display='none'">Cancelar</button>
<button style="background:#999" onclick="executarFechar('','')">Fechar sem tarefa</button>
<button onclick="fecharComTarefa()">Fechar e agendar</button></div></div></div>
<div id="modalEtiquetas" class="modal"><div class="caixa"><h2>🏷️ Minhas 10 etiquetas</h2>
<p>Escreve o nome que você quiser em cada uma e salva. Pra etiquetar alguém, abre a conversa e usa o botão de etiqueta em Configurações, dentro do A1.</p>
<div id="camposEtiquetas"></div><label id="tituloSub10">Dentro da etiqueta 10</label>
<p>Essas 10 só aparecem quando a conversa tá marcada com a etiqueta 10.</p><div id="camposSub10"></div>
<div class="botoes"><button class="btnFechar" onclick="fecharEtiquetas()">Fechar</button><button onclick="salvarEtiquetas()">Salvar nomes</button></div></div></div>
<div id="modal" class="modal" style="display:none!important" aria-hidden="true"><div class="caixa"><h2>📣 Disparo em massa (aposentado)</h2>
<p>Envia um modelo aprovado pra vários números, um por um, com 1 segundo de pausa entre cada.</p>
<label>🎯 Disparar para</label><select id="destinoDisparo" onchange="mudouDestino()"></select><p id="avisoDestino" style="margin-top:6px"></p>
<div id="parteManual"><label>📋 Minhas listas salvas</label>
<div class="linhaLista"><select id="listasSalvas"><option value="">Nenhuma lista salva</option></select><button onclick="carregarListaSalva()">Carregar</button><button id="btnApagarLista" onclick="apagarListaSalva()">Apagar</button></div>
<label>Números, um por linha (pode colar da planilha)</label><textarea id="numeros" placeholder="11999999999&#10;5511988888888&#10;21977777777"></textarea>
<label>Ou escolher arquivo CSV da planilha</label><input type="file" id="arquivo" accept=".csv,.txt" onchange="lerArquivo(this)">
<label>Salvar esses números como lista</label><div class="linhaLista"><input id="nomeLista" placeholder="ex: Clientes julho"><button onclick="salvarLista()">💾 Salvar lista</button></div></div>
<label>Modelo aprovado</label><span id="caixaModeloDisparo"><button id="modeloDisparoBtn" onclick="alternarListaModelosDisparo()">Carregando modelos... ▾</button><span id="listaModelosDisparo" class="listaEtiquetas"></span><div id="previaModeloDisparo"></div></span><div id="variaveisModeloDisparo"></div>
<div id="barraFundo"><div id="barra"></div></div><div id="progresso"></div>
<div class="botoes"><button class="btnFechar" onclick="fecharDisparo()">Fechar</button><button id="btnDisparar" onclick="disparar()">Disparar</button></div></div></div>
<script src="/OpusMediaRecorder.js?v=0.8.0" onerror="window.__opusFalhou=true"></script>
<script>
const OPERADOR='${req.operador}';
let atual='',listaAtual=[],verArquivadas=false,filtroValor='todas',filtroSubValor='todas',audioCtx=null,ultimaSirene=0;
let filtroAguardando=false;
/* Aguardando = cliente mandou a ultima mensagem, sem resposta depois, e
   a conversa ainda NAO foi aberta desde essa mensagem. Abriu, sai da
   lista e o numero diminui na hora, mesmo sem responder; mensagem nova
   do cliente volta a contar. O "ja aberta" vem do servidor
   (c.vistoAteTs, tabela conversas_vistas), igual no notebook e no
   celular; vistasLocais guarda o que acabou de abrir aqui pra tela
   reagir na hora, antes da proxima atualizacao da lista. */
let vistasLocais={};
function vistoAteConversa(c){return Math.max(Number(c&&c.vistoAteTs)||0,vistasLocais[c.telefone]||0)}
function conversaAguardando(c){if(!c||!c.ultimaClienteTs)return false;if(c.ultima&&['system','unsupported','unknown','reaction','request_welcome'].indexOf(c.ultima.tipo)!==-1&&c.ultima.ts>=c.ultimaClienteTs&&c.ultima.de==='cliente')return false;if(c.arquivada||(typeof cacheArquivadas!=='undefined'&&cacheArquivadas[c.telefone]))return false;if(cacheFechadas[c.telefone]&&cacheFechadas[c.telefone].fechada)return false;if(vistoAteConversa(c)>=c.ultimaClienteTs)return false;if(typeof c.ultimoAtendimentoTs!=='undefined')return !c.ultimoAtendimentoTs||c.ultimoAtendimentoTs<c.ultimaClienteTs;return !!(c.ultima&&c.ultima.de==='cliente')}
function marcarConversaVista(tel,tsCliente){if(!tel||!tsCliente)return false;const item=listaAtual.find(function(c){return c.telefone===tel});const jaVisto=Math.max(vistasLocais[tel]||0,item?Number(item.vistoAteTs)||0:0);if(jaVisto>=tsCliente)return false;vistasLocais[tel]=tsCliente;if(item)item.vistoAteTs=tsCliente;fetch('/api/conversa-vista',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:tel,vistoAteTs:tsCliente})}).catch(function(){});try{assinaturaLista=''}catch(e){}desenharLista(listaAtual);atualizarBadgeMenu();if(window.atualizarBotaoAguardando)window.atualizarBotaoAguardando();return true}
/* Conversas que ele ja tinha aberto neste aparelho antes desta versao
   (registro local de lidas) sobem pro servidor uma vez, pra numeracao
   ficar exata em todo lugar sem ele precisar abrir tudo de novo. */
function sincronizarVistasLocais(lista){const lidas=lidasConversas(),pendentes=[];(lista||[]).forEach(function(c){const vistoServidor=c.vistoAteTs||0;if((vistasLocais[c.telefone]||0)>vistoServidor)c.vistoAteTs=vistasLocais[c.telefone];const ts=c.ultimaClienteTs;if(ts&&(lidas[c.telefone]||0)>=ts&&vistoServidor<ts){vistasLocais[c.telefone]=ts;c.vistoAteTs=ts;pendentes.push({telefone:c.telefone,vistoAteTs:ts})}});if(pendentes.length){fetch('/api/conversa-vista',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({vistas:pendentes})}).catch(function(){});try{assinaturaLista=''}catch(e){}}}
let ultimoToqueAguardando=0;
function alternarFiltroAguardando(){const agora=Date.now();if(agora-ultimoToqueAguardando<500)return;ultimoToqueAguardando=agora;
filtroAguardando=!filtroAguardando;
if(filtroAguardando){verFechadas=false;verArquivadas=false;atualizarBotoesFechadas()}
assinaturaLista='';desenharLista(listaAtual);if(window.atualizarBotaoAguardando)window.atualizarBotaoAguardando()}
function desligarFiltroAguardando(){if(filtroAguardando){filtroAguardando=false;assinaturaLista=''}}
/* Preferencia da esquerda e SO do menu Vivaz House (chave nova). A chave
   antiga 'abinhaesquerda' fechava menu+lista: e apagada na leitura/gravacao
   pra ninguem ficar com a lista de conversas escondida sem querer.
   Ficha do cliente e MANUAL: nasce fechada e clicar/trocar de conversa
   nunca abre a aba da direita sozinha. So abre quando o Guaraci clica na
   abinha da direita, pede a ficha no A1 ou usa os dois toques. A chave
   nova ignora a preferencia antiga 'abinhadireita' (que podia ter ficado
   'aberta' sem ele pedir a ficha) e so respeita abertura explicita nova. */
function chaveAbinha(lado){return lado==='esquerda'?'abinhaMenuVivaz':'abinhaFichaManual'}
function abinhaFechada(lado){try{if(lado==='esquerda'){localStorage.removeItem('abinhaesquerda');return localStorage.getItem(chaveAbinha(lado))==='fechada'}localStorage.removeItem('abinhadireita');return localStorage.getItem(chaveAbinha(lado))!=='aberta'}catch(e){return lado==='direita'}}
function definirAbinha(lado,fechada){document.body.classList.toggle(lado+'-fechada',!!fechada);if(lado==='direita'&&fechada)document.body.classList.remove('ficha-aberta');try{if(lado==='esquerda')localStorage.removeItem('abinhaesquerda');else localStorage.removeItem('abinhadireita');localStorage.setItem(chaveAbinha(lado),fechada?'fechada':'aberta')}catch(e){}atualizarAbinhas()}
function alternarAbinha(lado){definirAbinha(lado,!document.body.classList.contains(lado+'-fechada'))}
function reposicionarAbinhas(){
/* Ancora cada abinha na borda real da coluna (vale pra qualquer largura/zoom
   do notebook, nao so pras larguras previstas no CSS). Fechada: encosta na
   borda da tela, visivel pra reabrir com um toque. */
try{
const e=document.getElementById('abinhaEsquerda'),d=document.getElementById('abinhaDireita');
if(e){let x=0;if(!document.body.classList.contains('esquerda-fechada')){const m=document.getElementById('menuPlataforma');if(m){const r=m.getBoundingClientRect();if(r.width>0)x=Math.max(0,Math.round(r.right))}}e.style.left=x+'px'}
if(d){let x=0;if(!document.body.classList.contains('direita-fechada')){const f=document.getElementById('fichaCliente');if(f){const r=f.getBoundingClientRect();if(r.width>0)x=Math.max(0,Math.round(window.innerWidth-r.left))}}d.style.right=x+'px'}
}catch(err){}}
function atualizarAbinhas(){
const e=document.getElementById('abinhaEsquerda'),d=document.getElementById('abinhaDireita');
if(e){const f=document.body.classList.contains('esquerda-fechada');e.textContent=f?'›':'‹';e.title=f?'Abrir menu Vivaz House':'Fechar menu Vivaz House';e.setAttribute('aria-label',e.title);e.setAttribute('aria-expanded',f?'false':'true')}
if(d){const f=document.body.classList.contains('direita-fechada');d.textContent=f?'‹':'›';d.title=f?'Abrir ficha do cliente':'Fechar ficha do cliente';d.setAttribute('aria-label',d.title);d.setAttribute('aria-expanded',f?'false':'true')}
reposicionarAbinhas();requestAnimationFrame(reposicionarAbinhas)}
function aplicarAbinhas(){document.body.classList.toggle('esquerda-fechada',abinhaFechada('esquerda'));const fichaFechada=abinhaFechada('direita');document.body.classList.toggle('direita-fechada',fichaFechada);if(fichaFechada)document.body.classList.remove('ficha-aberta');atualizarAbinhas()}
/* Um toque/clique so alterna. Handler unico por delegacao (sobrevive a
   re-render da lista e troca de conversa); pointerup + click com trava de
   400ms por lado pra nunca alternar duas vezes no mesmo toque, e pra nao
   depender so do click (que se perdia quando a abinha pulava no :active).
   Nao conflita com os dois toques: alvo button ja e excluido do gesto. */
let ultimoToqueAbinha={esquerda:0,direita:0};
function toqueAbinha(e){
const alvo=e.target&&e.target.closest?e.target.closest('.abinhaLateral'):null;
if(!alvo)return;
const lado=alvo.getAttribute('data-lado');if(lado!=='esquerda'&&lado!=='direita')return;
e.preventDefault();e.stopPropagation();
const agora=Date.now();if(agora-ultimoToqueAbinha[lado]<400)return;ultimoToqueAbinha[lado]=agora;
alternarAbinha(lado)}
document.addEventListener('pointerup',toqueAbinha,true);
document.addEventListener('click',toqueAbinha,true);
let reposicionarAbinhasAgendado=false;
function reposicionarAbinhasDebounce(){if(reposicionarAbinhasAgendado)return;reposicionarAbinhasAgendado=true;requestAnimationFrame(function(){reposicionarAbinhasAgendado=false;reposicionarAbinhas()})}
window.addEventListener('resize',reposicionarAbinhasDebounce);window.addEventListener('orientationchange',reposicionarAbinhasDebounce);setInterval(function(){if(!document.hidden&&window.innerWidth>768)reposicionarAbinhas()},5000);
/* ===== Dois toques/cliques em area neutra: volta ao normal sem recarregar ===== */
let ultimaRestauracaoTela=0,ultimoToqueNeutro={t:0,x:0,y:0},inicioToqueNeutro=null,ultimoPointerUpNeutro=0;
function alvoNeutroDoisToques(alvo){
if(!alvo||!alvo.closest)return false;
/* Area neutra bem ampla: fundo da conversa, topo, fundo da lista, menu,
   ficha, margens e ate o fundo do banner de erro. So nao vale em cima de
   botao, campo, link, midia, mensagem (reacao/selecao) ou conversa da
   lista. A exclusao antiga de [onclick] e a selecao da palavra do duplo
   clique bloqueavam quase tudo na pratica. */
if(alvo.closest('button,a,input,textarea,select,label,audio,video,img,[contenteditable],.balao,.item,#seletorReacao,.listaEtiquetas,.modal,#bannerErro,#menuPlataforma,#fichaCliente,#topo,#rodape,#painelEmojis,.toastNotifPC,#fotoAmpliada,#modalEncaminhar'))return false;
return true}
function avisoTelaRestaurada(){
let el=document.getElementById('avisoTelaRestaurada');
if(!el){el=document.createElement('div');el.id='avisoTelaRestaurada';el.textContent='✓ Tela restaurada';document.body.appendChild(el)}
requestAnimationFrame(function(){el.style.opacity='1'});
clearTimeout(el._timer);el._timer=setTimeout(function(){el.style.opacity='0'},1600)}
function restaurarTela(){
const agora=Date.now();if(agora-ultimaRestauracaoTela<700)return;ultimaRestauracaoTela=agora;
/* Dois toques acidentais NAO abrem menu nem ficha e NAO apagam o
   banner de erro: so fecham o que esta aberto por cima da conversa. */
document.querySelectorAll('.modal').forEach(function(m){m.style.display='none'});
const modalChat=document.getElementById('modalChat');
if(modalChat&&modalChat.style.display&&modalChat.style.display!=='none'&&typeof fecharChatFunil==='function')fecharChatFunil();
try{fecharMenu()}catch(e){}
try{fecharEmojis()}catch(e){}
try{fecharSeletorReacao()}catch(e){}
document.querySelectorAll('.listaEtiquetas.aberta').forEach(function(l){l.classList.remove('aberta')});
/* Sem mexer em rolagem, zoom ou texto: so fecha o que esta por cima. */
avisoTelaRestaurada()}
function gestoDoisToques(alvo){
if(!alvoNeutroDoisToques(alvo))return false;
/* Selecao longa (arrastar pra selecionar) nao dispara; a palavrinha que o
   proprio duplo clique seleciona nao pode bloquear o gesto. */
const selecao=window.getSelection?String(window.getSelection()):'';
if(selecao&&selecao.trim().length>30)return false;
restaurarTela();
return true}
/* Deteccao propria dos dois toques/cliques: nao depender so do dblclick
   nativo (janela curta do sistema; dois toquinhos no ritmo dele nao
   disparavam). Janela generosa de 650ms, perto do mesmo ponto, toque
   curto e sem arrastar (arrastar = selecionar/rolar, nao conta). */
function registrarToqueNeutro(alvo,x,y){
if(!alvoNeutroDoisToques(alvo)){ultimoToqueNeutro={t:0,x:0,y:0};return false}
const agora=Date.now();
const perto=Math.abs(x-ultimoToqueNeutro.x)<80&&Math.abs(y-ultimoToqueNeutro.y)<80;
if(agora-ultimoToqueNeutro.t<650&&perto){
ultimoToqueNeutro={t:0,x:0,y:0};
return gestoDoisToques(alvo);
}
ultimoToqueNeutro={t:agora,x:x,y:y};return false}
document.addEventListener('pointerdown',function(e){
inicioToqueNeutro={t:Date.now(),x:e.clientX||0,y:e.clientY||0};
},true);
document.addEventListener('pointerup',function(e){
const ini=inicioToqueNeutro;inicioToqueNeutro=null;
const x=e.clientX||0,y=e.clientY||0;
if(ini&&(Math.abs(x-ini.x)>12||Math.abs(y-ini.y)>12||Date.now()-ini.t>500)){ultimoToqueNeutro={t:0,x:0,y:0};return}
ultimoPointerUpNeutro=Date.now();
if(registrarToqueNeutro(e.target,x,y)&&e.cancelable)e.preventDefault();
},true);
/* Fallback: navegador sem pointer events (ou clique sintetico). Ignora o
   click que vem logo depois do pointerup do mesmo toque. */
document.addEventListener('click',function(e){
if(Date.now()-ultimoPointerUpNeutro<120)return;
registrarToqueNeutro(e.target,e.clientX||0,e.clientY||0);
},true);
document.addEventListener('dblclick',function(e){gestoDoisToques(e.target)},true);
let modelosLista=[],modeloEscolhido='',modeloDisparoEscolhido='',modeloCampanhaEscolhido='',modeloObj=null,modeloDisparoObj=null,modeloCampanhaObj=null;
const CORES=['#e53935','#fb8c00','#fdd835','#43a047','#00acc1','#1e88e5','#5e35b1','#d81b60','#6d4c41','#546e7a'];
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function semAcento(s){return String(s).normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase()}
function bolinha(cor){return '<span class="bolinhaEtiqueta" style="background:'+cor+'"></span>'}
function lerLocal(c,p){try{return JSON.parse(localStorage.getItem(c)||p)}catch(e){return JSON.parse(p)}}
let cacheNomes=lerLocal('nomesEtiquetas','[]'),cacheNomesSub=lerLocal('nomesSub10','[]'),cacheMapa=lerLocal('etiquetasConversas','{}'),cacheSub=lerLocal('sub10Conversas','{}');
function nomesEtiquetas(){return CORES.map(function(_,i){return cacheNomes[i]||('Etiqueta '+(i+1))})}
function nomesSub10(){return CORES.map(function(_,i){return cacheNomesSub[i]||('Mario Lopes '+(i+1))})}
function lidasConversas(){return lerLocal('lidasConversas','{}')}
let cacheArquivadas=lerLocal('arquivadasConversas','{}');
function arquivadasConversas(){return cacheArquivadas}
let arquivadasPendentes=false,arquivadasSincronizadas=false,ultimaSyncArquivadas=0,arquivadasUltimaTentativa=0;
/* Servidor mescla item a item com lapide: desarquivar so sincroniza
   mandando alteracao explicita (mapa inteiro e uniao, ausencia nao
   desarquiva). Guardamos o ultimo estado conhecido do servidor e
   mandamos so o diff; pendencia fica pra tentar de novo no polling. */
let arquivadasConhecidas=Object.assign({},cacheArquivadas);
let arquivadasAlteracoesPendentes={};
function registrarAlteracoesArquivadas(){
const agora=Date.now();const tels={};
Object.keys(cacheArquivadas).forEach(function(t){tels[t]=1});
Object.keys(arquivadasConhecidas).forEach(function(t){tels[t]=1});
Object.keys(tels).forEach(function(tel){
if(!!cacheArquivadas[tel]===!!arquivadasConhecidas[tel]){delete arquivadasAlteracoesPendentes[tel];return}
arquivadasAlteracoesPendentes[tel]={telefone:tel,arquivada:!!cacheArquivadas[tel],atualizadoEm:agora}})}
function salvarArquivadas(migracao){try{localStorage.setItem('arquivadasConversas',JSON.stringify(cacheArquivadas))}catch(e){}
arquivadasPendentes=true;arquivadasUltimaTentativa=Date.now();
registrarAlteracoesArquivadas();
const alteracoes=Object.values(arquivadasAlteracoesPendentes);
if(!migracao&&!alteracoes.length){arquivadasPendentes=false;return}
const enviado=Object.assign({},cacheArquivadas);
fetch('/api/arquivadas',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(migracao?{mapa:cacheArquivadas,migracao:true}:{alteracoes:alteracoes})})
.then(function(r){return r.json().catch(function(){return{}}).then(function(d){return{r:r,d:d}})})
.then(function(x){if(!x.r.ok||x.d.erro)throw new Error(x.d.erro||('servidor '+x.r.status));
arquivadasSincronizadas=true;
try{localStorage.setItem('arquivadasSincronizadas','1')}catch(e){}
alteracoes.forEach(function(alt){if(arquivadasAlteracoesPendentes[alt.telefone]===alt)delete arquivadasAlteracoesPendentes[alt.telefone]});
arquivadasConhecidas=enviado;
// Adota a mescla do servidor (outro aparelho) se nada mudou aqui no meio.
if(!x.d.semBanco&&x.d.mapa&&JSON.stringify(cacheArquivadas)===JSON.stringify(enviado)&&JSON.stringify(x.d.mapa)!==JSON.stringify(cacheArquivadas)){
cacheArquivadas=x.d.mapa;arquivadasConhecidas=Object.assign({},cacheArquivadas);
try{localStorage.setItem('arquivadasConversas',JSON.stringify(cacheArquivadas))}catch(e){}
assinaturaLista='';desenharLista(listaAtual);atualizarBtnArquivar();
if(typeof atualizarAcoesConversaMobile==='function')atualizarAcoesConversaMobile()}
arquivadasPendentes=Object.keys(arquivadasAlteracoesPendentes).length>0;
if(arquivadasPendentes)salvarArquivadas()})
.catch(function(){/* pendencia fica: polling tenta de novo */})}
async function carregarArquivadasBanco(forcar){
const agora=Date.now();
if(arquivadasPendentes){ // nao sobrescreve o que acabou de arquivar aqui
if(Date.now()-arquivadasUltimaTentativa>10000)salvarArquivadas(); // POST falhou: tenta de novo
return}
if(!forcar&&agora-ultimaSyncArquivadas<15000)return;
ultimaSyncArquivadas=agora;
try{const d=await(await fetch('/api/arquivadas')).json();
if(!d||d.semBanco||d.erro||!d.mapa)return;
const jaSincronizou=arquivadasSincronizadas||String(lerLocal('arquivadasSincronizadas','0'))==='1';
if(!jaSincronizou){
// Migra as locais antigas uma vez, sem ressuscitar lapide do servidor
// (desarquivada no outro aparelho) e sem apagar o que so o servidor tem.
const mesclado=Object.assign({},d.mapa);let extras=0;
Object.keys(cacheArquivadas).forEach(function(tel){
if(cacheArquivadas[tel]&&!d.mapa[tel]&&!(d.itens&&d.itens[tel])){mesclado[tel]=true;extras++}});
cacheArquivadas=mesclado;arquivadasConhecidas=Object.assign({},d.mapa);
try{localStorage.setItem('arquivadasConversas',JSON.stringify(cacheArquivadas))}catch(e){}
if(extras){salvarArquivadas();return}
arquivadasSincronizadas=true;
try{localStorage.setItem('arquivadasSincronizadas','1')}catch(e){}}
// Mapa vazio tambem e verdade: desarquivou tudo no outro aparelho.
arquivadasConhecidas=Object.assign({},d.mapa);
if(JSON.stringify(d.mapa)!==JSON.stringify(cacheArquivadas)){
cacheArquivadas=d.mapa;
try{localStorage.setItem('arquivadasConversas',JSON.stringify(cacheArquivadas))}catch(e){}
assinaturaLista='';desenharLista(listaAtual);atualizarBtnArquivar();
if(typeof atualizarAcoesConversaMobile==='function')atualizarAcoesConversaMobile();
}}catch(e){}}
let verFechadas=false,cacheFechadas=lerLocal('fechadasConversas','{}');
/* Mesmo contrato das arquivadas: reabrir so sincroniza com alteracao
   explicita (lapide no servidor); mapa inteiro e uniao/migracao. */
let fechadasConhecidas=JSON.parse(JSON.stringify(cacheFechadas));
let fechadasAlteracoesPendentes={},fechadasPendentes=false,fechadasUltimaTentativa=0,fechadasSincronizadas=false,ultimaSyncFechadas=0;
function registrarAlteracoesFechadas(){
const agora=Date.now();const tels={};
Object.keys(cacheFechadas).forEach(function(t){tels[t]=1});
Object.keys(fechadasConhecidas).forEach(function(t){tels[t]=1});
Object.keys(tels).forEach(function(tel){
const atualF=cacheFechadas[tel],conhecida=fechadasConhecidas[tel];
if(JSON.stringify(atualF||null)===JSON.stringify(conhecida||null)){delete fechadasAlteracoesPendentes[tel];return}
fechadasAlteracoesPendentes[tel]=atualF&&atualF.fechada
?{telefone:tel,fechada:true,tarefa:atualF.tarefa||'',quando:atualF.quando||null,atualizadoEm:agora}
:{telefone:tel,fechada:false,tarefa:(conhecida&&conhecida.tarefa)||'',quando:(conhecida&&conhecida.quando)||null,atualizadoEm:agora}})}
function salvarFechadas(migracao){try{localStorage.setItem('fechadasConversas',JSON.stringify(cacheFechadas))}catch(e){}
fechadasPendentes=true;fechadasUltimaTentativa=Date.now();
registrarAlteracoesFechadas();
const alteracoes=Object.values(fechadasAlteracoesPendentes);
if(!migracao&&!alteracoes.length){fechadasPendentes=false;return}
const enviado=JSON.parse(JSON.stringify(cacheFechadas));
fetch('/api/fechadas',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(migracao?{mapa:cacheFechadas,migracao:true}:{alteracoes:alteracoes})})
.then(function(r){return r.json().catch(function(){return{}}).then(function(d){return{r:r,d:d}})})
.then(function(x){if(!x.r.ok||x.d.erro)throw new Error(x.d.erro||('servidor '+x.r.status));
fechadasSincronizadas=true;
try{localStorage.setItem('fechadasSincronizadas','1')}catch(e){}
alteracoes.forEach(function(alt){if(fechadasAlteracoesPendentes[alt.telefone]===alt)delete fechadasAlteracoesPendentes[alt.telefone]});
fechadasConhecidas=enviado;
if(!x.d.semBanco&&x.d.mapa&&JSON.stringify(cacheFechadas)===JSON.stringify(enviado)&&JSON.stringify(x.d.mapa)!==JSON.stringify(cacheFechadas)){
cacheFechadas=x.d.mapa;fechadasConhecidas=JSON.parse(JSON.stringify(cacheFechadas));
try{localStorage.setItem('fechadasConversas',JSON.stringify(cacheFechadas))}catch(e){}
assinaturaLista='';desenharLista(listaAtual);atualizarBtnFechar();atualizarBotoesFechadas()}
fechadasPendentes=Object.keys(fechadasAlteracoesPendentes).length>0;
if(fechadasPendentes)salvarFechadas()})
.catch(function(){/* pendencia fica: polling tenta de novo */})}
async function carregarFechadasBanco(forcar){
if(fechadasPendentes){
if(Date.now()-fechadasUltimaTentativa>10000)salvarFechadas();
return}
const agora=Date.now();
if(!forcar&&agora-ultimaSyncFechadas<15000)return;
ultimaSyncFechadas=agora;
try{const d=await(await fetch('/api/fechadas')).json();
if(!d||d.semBanco||d.erro||!d.mapa)return;
const jaSincronizou=fechadasSincronizadas||String(lerLocal('fechadasSincronizadas','0'))==='1';
if(!jaSincronizou){
// Migra as locais antigas uma vez, sem ressuscitar lapide (reaberta no
// outro aparelho) e sem apagar o que so o servidor tem.
const mesclado=JSON.parse(JSON.stringify(d.mapa));let extras=0;
Object.keys(cacheFechadas).forEach(function(tel){
if(cacheFechadas[tel]&&cacheFechadas[tel].fechada&&!(d.mapa[tel]&&d.mapa[tel].fechada)&&!(d.itens&&d.itens[tel])){mesclado[tel]=cacheFechadas[tel];extras++}});
cacheFechadas=mesclado;fechadasConhecidas=JSON.parse(JSON.stringify(d.mapa));
try{localStorage.setItem('fechadasConversas',JSON.stringify(cacheFechadas))}catch(e){}
if(extras){salvarFechadas();carregarLista();return}
fechadasSincronizadas=true;
try{localStorage.setItem('fechadasSincronizadas','1')}catch(e){}}
// Mapa vazio tambem e verdade: reabriu tudo no outro aparelho.
fechadasConhecidas=JSON.parse(JSON.stringify(d.mapa));
if(JSON.stringify(d.mapa)!==JSON.stringify(cacheFechadas)){
cacheFechadas=d.mapa;
try{localStorage.setItem('fechadasConversas',JSON.stringify(cacheFechadas))}catch(e){}
assinaturaLista='';desenharLista(listaAtual);atualizarBtnFechar();atualizarBotoesFechadas();carregarLista()}
}catch(e){}}
function alternarVerFechadas(v){verFechadas=v;verArquivadas=false;desligarFiltroAguardando();assinaturaLista='';desenharLista(listaAtual);atualizarBotoesFechadas();if(window.atualizarBotaoAguardando)window.atualizarBotaoAguardando();carregarLista()}
function atualizarBotoesFechadas(){const cont=contagensFiltro();
document.getElementById('btnAbertas').textContent='🔴 Abertas ('+cont.abertas+')';
document.getElementById('btnFechadas').textContent='🔴 Fechadas ('+cont.fechadas+')';
document.getElementById('btnAbertas').style.background=verFechadas?'#999':'#c81e1e';
document.getElementById('btnFechadas').style.background=verFechadas?'#e53935':'#999'}
function atualizarBtnFechar(){const f=atual?cacheFechadas[atual]:null,b=document.getElementById('btnFecharConversa');
b.style.display=atual?'':'none';b.textContent=f&&f.fechada?'🔓 Reabrir conversa':'🔒 Fechar conversa';
b.style.background=f&&f.fechada?'#c81e1e':'#e53935';
const bt=document.getElementById('btnConcluirTarefa');bt.style.display=f&&f.tarefa?'':'none';
if(typeof atualizarAcoesConversaMobile==='function')atualizarAcoesConversaMobile()}
function abrirFecharConversa(){if(!atual)return;const f=cacheFechadas[atual];
if(f&&f.fechada){delete cacheFechadas[atual];salvarFechadas();atualizarBtnFechar();try{travarComposerCarregando(!!conversaCarregando)}catch(e){}carregarLista();return}
document.getElementById('tarefaFechar').value='';document.getElementById('quandoFechar').value='';
document.getElementById('modalFechar').style.display='flex'}
function fecharComTarefa(){const t=document.getElementById('tarefaFechar').value.trim(),q=document.getElementById('quandoFechar').value;
if(!t)return alert('Escreve a próxima tarefa, ou clica em Fechar sem tarefa');
if(!q)return alert('Escolhe a data e o horário da tarefa');
executarFechar(t,new Date(q).getTime())}
function executarFechar(tarefa,quando){cacheFechadas[atual]={fechada:true,tarefa:tarefa,quando:quando||null};
salvarFechadas();document.getElementById('modalFechar').style.display='none';atualizarBtnFechar();try{travarComposerCarregando(!!conversaCarregando)}catch(e){}carregarLista()}
function concluirTarefa(){const f=cacheFechadas[atual];if(!f)return;f.tarefa='';f.quando=null;salvarFechadas();atualizarBtnFechar();carregarLista()}
function backupEtiquetasLocal(){localStorage.setItem('nomesEtiquetas',JSON.stringify(cacheNomes));localStorage.setItem('nomesSub10',JSON.stringify(cacheNomesSub));localStorage.setItem('etiquetasConversas',JSON.stringify(cacheMapa));localStorage.setItem('sub10Conversas',JSON.stringify(cacheSub))}
async function postEtiquetas(rota,corpo,desfazer){
try{
const r=await fetch(rota,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(corpo)});
const d=await r.json().catch(function(){return{}});
if(r.status===401){location.href='/login';return false}
if(!r.ok||d.erro)throw new Error(d.erro||('o servidor respondeu '+r.status));
if(d.semBanco&&typeof avisoEmbaixo==='function')avisoEmbaixo('Etiqueta salva só neste aparelho (sem banco agora).');
return true;
}catch(e){
if(desfazer)try{desfazer()}catch(err){}
const msg='⚠️ Não salvou a etiqueta: '+e.message+' Volta pra anterior, tenta de novo.';
if(typeof avisoEmbaixo==='function')avisoEmbaixo(msg);else alert(msg);
return false;
}}
document.addEventListener('click',function(e){
if(!audioCtx)audioCtx=new(window.AudioContext||window.webkitAudioContext)();
if(audioCtx.state==='suspended')audioCtx.resume();
const menu=document.getElementById('menuTopo');
if(menu.classList.contains('aberto')&&!e.target.closest('#menuTopo')&&!e.target.closest('#btnMenu'))menu.classList.remove('aberto');
if(!e.target.closest('#filtroEtiqueta')){document.getElementById('listaFiltro').classList.remove('aberta');document.getElementById('listaFiltroSub10').classList.remove('aberta')}
if(!e.target.closest('#caixaEtiqueta'))document.getElementById('listaEtiquetasConversa').classList.remove('aberta');
if(!e.target.closest('#caixaEtiquetaTopo'))document.getElementById('listaEtiquetasTopo').classList.remove('aberta');
if(!e.target.closest('#caixaSub10'))document.getElementById('listaSub10Conversa').classList.remove('aberta');
if(!e.target.closest('#caixaModelo')){document.getElementById('listaModelos').classList.remove('aberta');esconderPrevia()}
if(!e.target.closest('#caixaModeloDisparo'))document.getElementById('listaModelosDisparo').classList.remove('aberta');
if(!e.target.closest('#caixaModeloCampanha'))document.getElementById('listaModelosCampanha').classList.remove('aberta');});
function alternarMenu(e){e.stopPropagation();document.getElementById('menuTopo').classList.toggle('aberto')}
function fecharMenu(){document.getElementById('menuTopo').classList.remove('aberto');document.getElementById('listaEtiquetasConversa').classList.remove('aberta');document.getElementById('listaSub10Conversa').classList.remove('aberta')}
function alternarListaEtiquetas(){document.getElementById('listaSub10Conversa').classList.remove('aberta');document.getElementById('listaEtiquetasConversa').classList.toggle('aberta')}
function alternarListaEtiquetasTopo(e){if(e)e.stopPropagation();document.getElementById('listaEtiquetasConversa').classList.remove('aberta');document.getElementById('listaSub10Conversa').classList.remove('aberta');document.getElementById('listaEtiquetasTopo').classList.toggle('aberta')}
function alternarListaSub10(){document.getElementById('listaEtiquetasConversa').classList.remove('aberta');document.getElementById('listaSub10Conversa').classList.toggle('aberta')}
function alternarListaFiltro(){document.getElementById('listaFiltroSub10').classList.remove('aberta');document.getElementById('listaFiltro').classList.toggle('aberta')}
function alternarListaFiltroSub10(){document.getElementById('listaFiltro').classList.remove('aberta');document.getElementById('listaFiltroSub10').classList.toggle('aberta')}
function alternarListaModelos(){document.getElementById('listaModelos').classList.toggle('aberta');if(!document.getElementById('listaModelos').classList.contains('aberta'))esconderPrevia()}
function alternarListaModelosDisparo(){document.getElementById('listaModelosDisparo').classList.toggle('aberta')}
function nomeClienteAtual(){const c=listaAtual.find(function(x){return x.telefone===atual});
const bruto=c&&c.nome&&!/^\\d+$/.test(c.nome.trim())?c.nome.trim():'';
if(!bruto)return 'tudo bem';const primeiro=bruto.split(/\\s+/)[0].replace(/[^\\p{L}'-]/gu,'');
return primeiro?primeiro.charAt(0).toUpperCase()+primeiro.slice(1).toLowerCase():'tudo bem'}
function substituirTextoModelo(texto,valores,prefixo){return String(texto||'').replace(/\\{\\{\\s*([A-Za-z0-9_]+)\\s*\\}\\}/g,function(inteiro,token){
const v=valores[prefixo+':'+token];return v?v:inteiro})}
function textoPreviaModelo(m,valores){if(!m)return '';valores=valores||{};
const comps=m.componentes||[];let saida='';
const cab=comps.find(function(c){return c.type==='HEADER'}),corpo=comps.find(function(c){return c.type==='BODY'}),
rodape=comps.find(function(c){return c.type==='FOOTER'}),botoes=comps.find(function(c){return c.type==='BUTTONS'});
if(cab&&cab.text)saida+=substituirTextoModelo(cab.text,valores,'header')+'\\n\\n';
if(corpo&&corpo.text)saida+=substituirTextoModelo(corpo.text,valores,'body');
if(rodape&&rodape.text)saida+='\\n\\n'+rodape.text;
if(botoes&&botoes.buttons)saida+='\\n\\n'+botoes.buttons.map(function(b){return '[ '+(b.text||'')+' ]'}).join('  ');
return saida.trim()||m.texto||'(sem texto)'}
function coletarValoresModelo(prefixo){const valores={};
document.querySelectorAll('input[data-modelo-campo="'+prefixo+'"]').forEach(function(campo){
valores[campo.getAttribute('data-chave')]=campo.value.trim()});return valores}
function faltandoModelo(m,valores){return (m.variaveis||[]).filter(function(v){return !String(valores[v.chave]||'').trim()})}
const midiaModeloEscolhida={varModelo:null,varDisparo:null,varCampanha:null};
let subindoMidiaModelo=false;
function midiaDoModelo(m){return (m.variaveis||[]).find(function(v){return v.chave==='header:midia'})}
function acceptMidiaModelo(tipo){return tipo==='image'?'image/jpeg,image/png':tipo==='video'?'video/mp4,video/3gpp':'.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,application/pdf'}
function rotuloMidiaModelo(tipo){return tipo==='image'?'📷 Escolher foto':tipo==='video'?'🎥 Escolher vídeo':'📄 Escolher documento'}
function limiteMidiaModelo(tipo){return tipo==='image'?5*1024*1024:tipo==='video'?16*1024*1024:32*1024*1024}
function camposVariaveisHtml(m,prefixo,disparo){const vars=m.variaveis||[];const valoresAntes=(typeof coletarValoresModelo==='function')?coletarValoresModelo(prefixo):{};const nomeAutoAntes=document.querySelector('input[data-modelo-campo="'+prefixo+'"][data-auto-nome]');const nomeEditadoAntes=!!(nomeAutoAntes&&nomeAutoAntes.dataset.editado==='1');
const estadoMidia=midiaModeloEscolhida[prefixo];
if(estadoMidia&&estadoMidia.modelo!==m.nome)midiaModeloEscolhida[prefixo]=null;
let html='<div class="tituloVariaveis">📋 Modelo: '+esc(m.nome)+'</div>';
if(m.naoSuportado)html+='<div style="color:#b3261e;font-size:14px">'+esc(m.naoSuportado)+'</div>';
else if(!vars.length)html+='<div style="font-size:13px;color:#667781">Esse modelo não tem variáveis: é só enviar.</div>';
vars.forEach(function(v,i){const primeiroTexto=v.componente==='body'&&vars.findIndex(function(x){return x.componente==='body'})===i;
let valor='',dica=v.exemplo?'Ex.: '+v.exemplo:'Preenche aqui';
if(valoresAntes[v.chave]!==undefined&&valoresAntes[v.chave]!=='')valor=valoresAntes[v.chave];
else if(primeiroTexto&&disparo){valor='{{nome}}';dica='{{nome}} vira o nome de cada cliente'}
else if(primeiroTexto){valor=nomeClienteAtual()}
if(v.tipo==='image'||v.tipo==='video'||v.tipo==='document'){
const est=midiaModeloEscolhida[prefixo];
const valorMidia=est&&est.id?'id:'+est.id:(est&&est.link?est.link:'');
html+='<label>'+esc(v.rotulo)+'</label><div class="campoMidiaModelo">'+
'<input type="hidden" id="'+prefixo+i+'" data-modelo-campo="'+prefixo+'" data-chave="'+esc(v.chave)+'" value="'+esc(valorMidia)+'">'+
'<input type="hidden" data-modelo-campo="'+prefixo+'" data-chave="header:midia:nome" value="'+esc(est?est.nome||'':'')+'">'+
'<input type="file" id="'+prefixo+'ArquivoMidia" accept="'+acceptMidiaModelo(v.tipo)+'" style="display:none" onchange="selecionarMidiaModelo(this,\\''+prefixo+'\\',\\''+v.tipo+'\\')">'+
'<label class="btnEscolherMidia" for="'+prefixo+'ArquivoMidia">'+rotuloMidiaModelo(v.tipo)+'</label>'+
'<div class="previaMidiaModelo" id="'+prefixo+'PreviaMidia">'+(est&&est.url?(v.tipo==='image'?'<img src="'+est.url+'" alt="Foto escolhida">':v.tipo==='video'?'<video controls src="'+est.url+'"></video>':'📄 '+esc(est.nome||'Documento escolhido')):'')+'</div>'+
'<div class="statusMidiaModelo" id="'+prefixo+'StatusMidia">'+(est&&est.id?'✅ '+(v.tipo==='image'?'Foto':v.tipo==='video'?'Vídeo':'Documento')+' pronto pra enviar':est&&est.link?'✅ Link da mídia preenchido':'Toca no botão e escolhe do seu aparelho')+'</div>'+
'<div class="acoesMidiaModelo" id="'+prefixo+'AcoesMidia" style="'+(est&&(est.id||est.link)?'display:flex':'')+'">'+
'<button type="button" onclick="document.getElementById(\\''+prefixo+'ArquivoMidia\\').click()">Trocar</button>'+
'<button type="button" class="btnRemoverMidia" onclick="removerMidiaModelo(\\''+prefixo+'\\')">Remover</button></div>'+
'<details class="linkMidiaModelo"><summary>ou colar o link da mídia</summary>'+
'<input id="'+prefixo+'LinkMidia" placeholder="https://..." value="'+esc(est&&est.link?est.link:'')+'" oninput="linkMidiaModelo(\\''+prefixo+'\\',this.value)"></details>'+
'</div>';return}
html+='<label for="'+prefixo+i+'">'+esc(v.rotulo)+'</label>'+
'<input id="'+prefixo+i+'" data-modelo-campo="'+prefixo+'" data-chave="'+esc(v.chave)+'"'+
(primeiroTexto&&!disparo?' data-auto-nome="1"'+(nomeEditadoAntes?' data-editado="1"':''):'')+' value="'+esc(valor)+'" placeholder="'+esc(dica)+'"'+
' oninput="if(this.dataset.autoNome)this.dataset.editado=\\'1\\';'+(prefixo==='varCampanha'?'atualizarPreviaCampanha()':disparo?'atualizarPreviaDisparo()':'atualizarPreviaModelo()')+'">'});
html+='<div class="previaVariaveis" id="'+prefixo+'Previa"></div>';return html}
function atualizarCaixaMidia(prefixo){
const est=midiaModeloEscolhida[prefixo];
const oculto=document.querySelector('input[data-modelo-campo="'+prefixo+'"][data-chave="header:midia"]');
const ocultoNome=document.querySelector('input[data-modelo-campo="'+prefixo+'"][data-chave="header:midia:nome"]');
if(oculto)oculto.value=est&&est.id?'id:'+est.id:(est&&est.link?est.link:'');
if(ocultoNome)ocultoNome.value=est?est.nome||'':'';
const acoes=document.getElementById(prefixo+'AcoesMidia');
if(acoes)acoes.style.display=est&&(est.id||est.link)?'flex':'none';
if(prefixo==='varModelo')atualizarPreviaModelo();else if(prefixo==='varCampanha')atualizarPreviaCampanha();else atualizarPreviaDisparo()}
async function selecionarMidiaModelo(input,prefixo,tipo){
const arq=input.files&&input.files[0];input.value='';if(!arq)return;
const nomeTipo=tipo==='image'?'foto':tipo==='video'?'vídeo':'documento';
const mimes=tipo==='image'?['image/jpeg','image/png']:tipo==='video'?['video/mp4','video/3gpp']:null;
if(mimes&&arq.type&&!mimes.includes(arq.type))
return alert('Esse arquivo não serve como '+nomeTipo+' do modelo. Escolhe '+(tipo==='image'?'uma foto JPG ou PNG':'um vídeo MP4')+'.');
if(arq.size>limiteMidiaModelo(tipo))
return alert('A '+nomeTipo+' passou de '+(tipo==='image'?'5 MB':tipo==='video'?'16 MB':'32 MB')+', que é o limite da Meta. Escolhe uma menor.');
const modelo=prefixo==='varModelo'?modeloObj:prefixo==='varCampanha'?modeloCampanhaObj:modeloDisparoObj;
const anterior=midiaModeloEscolhida[prefixo];
if(anterior&&anterior.url)URL.revokeObjectURL(anterior.url);
const url=URL.createObjectURL(arq);
const estadoUpload={modelo:modelo?modelo.nome:'',id:'',link:'',nome:arq.name,url:url,tipo:tipo};
midiaModeloEscolhida[prefixo]=estadoUpload;
const previa=document.getElementById(prefixo+'PreviaMidia');
if(previa)previa.innerHTML=tipo==='image'?'<img src="'+url+'" alt="Foto escolhida">':tipo==='video'?'<video controls src="'+url+'"></video>':'📄 '+esc(arq.name);
const status=document.getElementById(prefixo+'StatusMidia');
if(status)status.textContent='⏳ Subindo a '+nomeTipo+'...';
const link=document.getElementById(prefixo+'LinkMidia');if(link)link.value='';
atualizarCaixaMidia(prefixo);
subindoMidiaModelo=true;
try{
const d=await(await fetch('/api/modelo/midia?tipo='+tipo+'&nome='+encodeURIComponent(arq.name),
{method:'POST',headers:{'Content-Type':arq.type||'application/octet-stream'},body:arq})).json();
if(d.erro)throw new Error(d.erro);
if(midiaModeloEscolhida[prefixo]!==estadoUpload)return; // trocou de conversa/limpou no meio
estadoUpload.id=d.id;
if(status)status.textContent='✅ '+(tipo==='image'?'Foto':tipo==='video'?'Vídeo':'Documento')+' pronto pra enviar';
}catch(e){
if(midiaModeloEscolhida[prefixo]!==estadoUpload)return;
midiaModeloEscolhida[prefixo]=null;URL.revokeObjectURL(url);
if(previa)previa.innerHTML='';
if(status)status.textContent='Toca no botão e escolhe do seu aparelho';
alert('Não consegui subir a '+nomeTipo+': '+e.message);
}finally{subindoMidiaModelo=false}
atualizarCaixaMidia(prefixo)}
function removerMidiaModelo(prefixo){
const est=midiaModeloEscolhida[prefixo];
if(est&&est.url)URL.revokeObjectURL(est.url);
midiaModeloEscolhida[prefixo]=null;
const previa=document.getElementById(prefixo+'PreviaMidia');if(previa)previa.innerHTML='';
const status=document.getElementById(prefixo+'StatusMidia');
if(status)status.textContent='Toca no botão e escolhe do seu aparelho';
const link=document.getElementById(prefixo+'LinkMidia');if(link)link.value='';
atualizarCaixaMidia(prefixo)}
function linkMidiaModelo(prefixo,valor){
const modelo=prefixo==='varModelo'?modeloObj:prefixo==='varCampanha'?modeloCampanhaObj:modeloDisparoObj;
const est=midiaModeloEscolhida[prefixo];
if(est&&est.url)URL.revokeObjectURL(est.url);
midiaModeloEscolhida[prefixo]=valor.trim()?{modelo:modelo?modelo.nome:'',id:'',link:valor.trim(),nome:'',url:'',tipo:''}:null;
const previa=document.getElementById(prefixo+'PreviaMidia');if(previa)previa.innerHTML='';
const status=document.getElementById(prefixo+'StatusMidia');
if(status)status.textContent=valor.trim()?'✅ Link da mídia preenchido':'Toca no botão e escolhe do seu aparelho';
atualizarCaixaMidia(prefixo)}
function atualizarPreviaModelo(){if(!modeloObj)return;const el=document.getElementById('varModeloPrevia');
if(el)el.textContent=textoPreviaModelo(modeloObj,coletarValoresModelo('varModelo'))}
function atualizarPreviaDisparo(){if(!modeloDisparoObj)return;const valores=coletarValoresModelo('varDisparo');
const el=document.getElementById('varDisparoPrevia');
if(el)el.textContent=textoPreviaModelo(modeloDisparoObj,valores);
const caixa=document.getElementById('previaModeloDisparo');
if(caixa&&caixa.style.display!=='none')caixa.innerHTML='<div class="previaTitulo">👀 Prévia: '+esc(modeloDisparoObj.nome)+'</div>'+esc(textoPreviaModelo(modeloDisparoObj,valores))}
function renderizarVariaveisModelo(){const caixa=document.getElementById('caixaVariaveisModelo');if(!caixa)return;
if(!modeloObj){caixa.style.display='none';caixa.innerHTML='';return}
caixa.innerHTML=camposVariaveisHtml(modeloObj,'varModelo',false);caixa.style.display='block';atualizarPreviaModelo();
caixa.scrollTop=0;if(caixa.scrollIntoView)caixa.scrollIntoView({block:'nearest'})}
function renderizarVariaveisDisparo(){const caixa=document.getElementById('variaveisModeloDisparo');if(!caixa)return;
if(!modeloDisparoObj){caixa.style.display='none';caixa.innerHTML='';return}
caixa.innerHTML=camposVariaveisHtml(modeloDisparoObj,'varDisparo',true);caixa.style.display='block';atualizarPreviaDisparo();
if(caixa.scrollIntoView)caixa.scrollIntoView({block:'nearest'})}
function mostrarPrevia(i){const m=modelosLista[i];if(!m)return;const c=document.getElementById('previaModelo');
const valores=modeloObj&&modeloObj.nome===m.nome?coletarValoresModelo('varModelo'):{};
c.innerHTML='<div class="previaTitulo">👀 Prévia: '+esc(m.nome)+'</div>'+esc(textoPreviaModelo(m,valores));c.style.display='block'}
function esconderPrevia(){document.getElementById('previaModelo').style.display='none'}
function mostrarPreviaDisparo(i){const m=modelosLista[i];if(!m)return;const c=document.getElementById('previaModeloDisparo');
const valores=modeloDisparoObj&&modeloDisparoObj.nome===m.nome?coletarValoresModelo('varDisparo'):{};
c.innerHTML='<div class="previaTitulo">👀 Prévia: '+esc(m.nome)+'</div>'+esc(textoPreviaModelo(m,valores));c.style.display='block'}
function escolherModelo(i){const m=modelosLista[i];if(!m)return;modeloEscolhido=m.nome;modeloObj=m;modeloConversaTel=atual;
document.getElementById('modeloBtn').textContent=m.nome+' ▾';
document.getElementById('listaModelos').classList.remove('aberta');esconderPrevia();renderizarVariaveisModelo()}
function escolherModeloDisparo(i){const m=modelosLista[i];if(!m)return;modeloDisparoEscolhido=m.nome;modeloDisparoObj=m;
document.getElementById('modeloDisparoBtn').textContent=m.nome+' ▾';
document.getElementById('listaModelosDisparo').classList.remove('aberta');renderizarVariaveisDisparo();mostrarPreviaDisparo(i)}
var modelosEstado={pausaAte:0,motivo:'',carregado:false,legitimaVazia:false};
var carregandoModelos=false,tentativasRetryModelos=0,modeloConversaTel='';
function limparModeloAoTrocarConversa(tel){
if(modeloConversaTel===tel)return;
modeloConversaTel=tel;
// Variaveis e midia eram do cliente anterior: nao vazam pro proximo.
if(modeloEscolhido||modeloObj||midiaModeloEscolhida.varModelo)fecharAreaModelo();
}
function horaCurtaModelos(ts){try{return new Date(ts).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}catch(e){return ''}}
function htmlModelosVazia(){
  var motivo=modelosEstado.motivo||'';
  var texto='Modelos ainda não carregados.';
  if(modelosEstado.legitimaVazia)
    texto='Nenhum modelo aprovado na Meta ainda. Cria um modelo no Gerenciador do WhatsApp e toca em Atualizar.';
  else if(modelosEstado.pausaAte&&modelosEstado.pausaAte>Date.now())
    texto+=' A Meta pediu pra esperar até '+horaCurtaModelos(modelosEstado.pausaAte)+' — depois disso eles carregam sozinhos.';
  else if(motivo)texto+=' '+motivo;
  else texto+=' Toca em Tentar carregar.';
  return '<div style="padding:10px 12px;font-size:13px;line-height:1.45;color:#3b4a54">'+esc(texto)
    +'<button class="opcaoEtiqueta" style="margin-top:8px;font-weight:700" onclick="tentarCarregarModelos()"'+(carregandoModelos?' disabled':'')+'>'+(modelosEstado.legitimaVazia?'↻ Atualizar':'↻ Tentar carregar')+'</button></div>';
}
function tentarCarregarModelos(){
  if(carregandoModelos)return;
  tentativasRetryModelos=0;
  if(modelosEstado.pausaAte&&modelosEstado.pausaAte>Date.now()){
    var faltam=Math.max(1,Math.ceil((modelosEstado.pausaAte-Date.now())/60000));
    if(typeof avisoEmbaixo==='function')avisoEmbaixo('A Meta pediu pra esperar até '+horaCurtaModelos(modelosEstado.pausaAte)+' (faltam uns '+faltam+' min). Depois disso os modelos carregam sozinhos.');
    return;
  }
  carregarModelos(true);
}
var timerRetryModelos=null;
function agendarRetryModelos(){
  // Lista vazia legitima (Meta respondeu, nao ha modelo aprovado)
  // nao recarrega pra sempre: so no ↻ manual.
  if(timerRetryModelos||modelosLista.length||modelosEstado.legitimaVazia)return;
  tentativasRetryModelos++;
  var espera=Math.min(30000*Math.pow(2,tentativasRetryModelos-1),5*60*1000);
  if(modelosEstado.pausaAte&&modelosEstado.pausaAte>Date.now())
    espera=Math.min(Math.max(modelosEstado.pausaAte-Date.now()+3000,15000),5*60*1000);
  timerRetryModelos=setTimeout(function(){timerRetryModelos=null;
    if(!modelosLista.length&&!modelosEstado.legitimaVazia)carregarModelos(false)},espera);
}
function montarModelos(){
document.getElementById('listaModelos').innerHTML=modelosLista.length?modelosLista.map(function(m,i){return '<button class="opcaoEtiqueta" onmouseenter="mostrarPrevia('+i+')" onmouseleave="esconderPrevia()" onclick="escolherModelo('+i+')">'+esc(m.nome)+'</button>'}).join(''):htmlModelosVazia();
document.getElementById('listaModelosDisparo').innerHTML=modelosLista.length?modelosLista.map(function(m,i){return '<button class="opcaoEtiqueta" onmouseenter="mostrarPreviaDisparo('+i+')" onclick="escolherModeloDisparo('+i+')">'+esc(m.nome)+'</button>'}).join(''):htmlModelosVazia();
document.getElementById('listaModelosCampanha').innerHTML=modelosLista.length?modelosLista.map(function(m,i){return '<button class="opcaoEtiqueta" onmouseenter="mostrarPreviaCampanha('+i+')" onclick="escolherModeloCampanha('+i+')">'+esc(m.nome)+'</button>'}).join(''):htmlModelosVazia();
if(!modeloEscolhido)document.getElementById('modeloBtn').textContent='Modelo ▾';
if(!modeloDisparoEscolhido)document.getElementById('modeloDisparoBtn').textContent='Escolhe o modelo ▾';
if(!modeloCampanhaEscolhido)document.getElementById('modeloCampanhaBtn').textContent='Escolhe o modelo ▾';}
async function carregarModelos(atualizar){
if(carregandoModelos)return;
carregandoModelos=true;
const btnAtualizar=document.getElementById('btnAtualizarModelos');
if(btnAtualizar){btnAtualizar.disabled=true;btnAtualizar.textContent='…'}
try{const r=atualizar?await fetch('/api/modelos/atualizar',{method:'POST'}):await fetch('/api/modelos'),lista=await r.json();
modelosEstado.pausaAte=Number(r.headers.get('x-modelos-pausa-ate'))||0;
var motivoModelos=r.headers.get('x-modelos-motivo');modelosEstado.motivo=motivoModelos?decodeURIComponent(motivoModelos):'';
if(!r.ok||lista.erro)throw new Error(lista.erro||'erro ao buscar modelos');
modelosLista=Array.isArray(lista)?lista:[];
modelosEstado.carregado=true;
modelosEstado.legitimaVazia=!modelosLista.length&&!modelosEstado.pausaAte&&!modelosEstado.motivo;
if(modelosLista.length)tentativasRetryModelos=0;
if((modelosLista.length||modelosEstado.legitimaVazia)&&timerRetryModelos){clearTimeout(timerRetryModelos);timerRetryModelos=null}
montarModelos();agendarRetryModelos();
const avisoModelos=r.headers.get('x-aviso-modelos');if(atualizar&&avisoModelos&&typeof avisoEmbaixo==='function')avisoEmbaixo(decodeURIComponent(avisoModelos));
if(modeloEscolhido){const i=modelosLista.findIndex(function(m){return m.nome===modeloEscolhido});if(i>=0)modeloObj=modelosLista[i]}
if(modeloDisparoEscolhido){const j=modelosLista.findIndex(function(m){return m.nome===modeloDisparoEscolhido});if(j>=0)modeloDisparoObj=modelosLista[j]}
if(modeloCampanhaEscolhido){const k=modelosLista.findIndex(function(m){return m.nome===modeloCampanhaEscolhido});if(k>=0)modeloCampanhaObj=modelosLista[k]}}
catch(e){modelosEstado.legitimaVazia=false;
if(!modelosEstado.motivo)modelosEstado.motivo=e.message;montarModelos();agendarRetryModelos();if(!modeloEscolhido)document.getElementById('modeloBtn').textContent='Modelo ▾';if(!modeloDisparoEscolhido)document.getElementById('modeloDisparoBtn').textContent='Escolhe o modelo ▾';if(!modeloCampanhaEscolhido)document.getElementById('modeloCampanhaBtn').textContent='Escolhe o modelo ▾';if(typeof avisoEmbaixo==='function')avisoEmbaixo(e.message)}
finally{carregandoModelos=false;
if(btnAtualizar){btnAtualizar.disabled=false;btnAtualizar.textContent='↻'}
montarModelos()}}
let qualidadeRetry=null;
async function carregarQualidade(){const el=document.getElementById('qualidadeNumero');
try{
const ctrl=('AbortController' in window)?new AbortController():null;
const timer=ctrl?setTimeout(function(){ctrl.abort()},10000):null;
let d;
try{d=await(await fetch('/api/qualidade',{signal:ctrl?ctrl.signal:undefined})).json()}finally{if(timer)clearTimeout(timer)}
if(d.aguardandoAte){var horaQ='';try{horaQ=new Date(d.aguardandoAte).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}catch(e2){}
if(el)el.textContent='Qualidade do número: aguardando a Meta liberar'+(horaQ?' ('+horaQ+')':'')+'...';
const qm3=document.getElementById('qualidadeMenu');if(qm3)qm3.textContent='Qualidade: ⚪ aguardando a Meta'+(horaQ?' ('+horaQ+')':'');
if(!qualidadeRetry){var esperaQ=Math.min(Math.max(d.aguardandoAte-Date.now()+3000,15000),5*60*1000);
qualidadeRetry=setTimeout(function(){qualidadeRetry=null;carregarQualidade()},esperaQ)}return}
if(d.erro)throw new Error(d.erro);
const mapa={GREEN:'🟢 Alta',YELLOW:'🟡 Média, cuidado',RED:'🔴 Baixa, muita denúncia',UNKNOWN:'⚪ Ainda sem nota'};
const rotuloQ=mapa[d.qualidade]||('⚪ '+(d.qualidade||'sem nota'));let idadeQ='';if(d.atualizadoEm){const minQ=Math.round((Date.now()-d.atualizadoEm)/60000);idadeQ=minQ<1?' (conferida agora)':minQ<60?' (conferida há '+minQ+' min)':' (conferida há '+Math.floor(minQ/60)+'h'+(minQ%60?String(minQ%60).padStart(2,'0'):'')+')'}el.textContent='Qualidade do número: '+rotuloQ+idadeQ;const qm=document.getElementById('qualidadeMenu');if(qm)qm.textContent='Qualidade: '+rotuloQ;
}catch(e){
if(el)el.textContent='Qualidade do número: não consegui buscar, tentando de novo...';const qm2=document.getElementById('qualidadeMenu');if(qm2)qm2.textContent='Qualidade: ⚪ tentando de novo...';
if(!qualidadeRetry)qualidadeRetry=setTimeout(function(){qualidadeRetry=null;carregarQualidade()},60000);
}}
function tocarSirene(){/* sirene desativada a pedido do Guaraci em 30/12/2026 */return}
function testarSirene(){alert('Sirene desativada. O painel nao toca mais esse som.')} 
function verificarSirene(){const arq=arquivadasConversas();
const tarefaVencida=Object.values(cacheFechadas).some(function(f){return f.fechada&&f.tarefa&&f.quando&&f.quando<=Date.now()});
const atrasada=tarefaVencida||listaAtual.some(function(c){return !arq[c.telefone]&&c.ultima&&c.ultima.de==='cliente'&&Math.max(lidasConversas()[c.telefone]||0,vistoAteConversa(c))<c.ultima.ts&&Date.now()-c.ultimaClienteTs>2*60*1000});
if(atrasada&&Date.now()-ultimaSirene>30*1000){ultimaSirene=Date.now();tocarSirene()}}
async function carregarEtiquetasBanco(){try{const d=await(await fetch('/api/etiquetas')).json();if(d.semBanco||d.erro)return;
const vazio=!Object.keys(d.mapa||{}).length&&!Object.keys(d.sub||{}).length&&!(d.nomes||[]).length&&!(d.nomesSub||[]).length;
const localTem=Object.keys(cacheMapa).length||Object.keys(cacheSub).length||cacheNomes.length||cacheNomesSub.length;
if(vazio&&localTem)await fetch('/api/etiquetas/importar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mapa:cacheMapa,sub:cacheSub,nomes:cacheNomes,nomesSub:cacheNomesSub})});
else if(!vazio){cacheMapa=d.mapa||{};cacheSub=d.sub||{};if((d.nomes||[]).length)cacheNomes=d.nomes;if((d.nomesSub||[]).length)cacheNomesSub=d.nomesSub;backupEtiquetasLocal()}
montarFiltro();montarSelectConversa();carregarLista()}catch(e){}}
function atualizarBtnArquivar(){const b=document.getElementById('btnArquivar');b.style.display=atual?'':'none';b.textContent=arquivadasConversas()[atual]?'🗄️ Desarquivar':'🗄️ Arquivar';if(typeof atualizarAcoesConversaMobile==='function')atualizarAcoesConversaMobile()}
let ultimoToqueArquivar=0;
function alternarArquivar(){if(!atual)return;const agora=Date.now();if(agora-ultimoToqueArquivar<500)return;ultimoToqueArquivar=agora;
const telArquivar=atual;
if(cacheArquivadas[telArquivar]){delete cacheArquivadas[telArquivar];salvarArquivadas();atualizarBtnArquivar();assinaturaLista='';desenharLista(listaAtual);carregarLista();return}
cacheArquivadas[telArquivar]=true;salvarArquivadas();
/* Arquivou a conversa aberta: ela sai da tela e nao fica respondivel
   por engano. Rascunho fica guardado pra quando reabrir. */
seqAberturaConversa++;conversaCarregando='';
const campoArq=document.getElementById('texto');
if(campoArq){rascunhosComposer[telArquivar]=campoArq.value;salvarRascunhosComposer();campoArq.value='';try{atualizarComposer()}catch(e){}}
atual='';document.getElementById('telefone').value='';
try{sessionStorage.removeItem('conversaAbertaPainel')}catch(e){}
document.getElementById('titulo').textContent='Selecione uma conversa';
document.getElementById('subtituloTopo').textContent='';
document.getElementById('msgs').innerHTML='';assinaturaAtual='';
historicoCarregado={tel:'',mensagens:[],temMais:false,total:0,proximoCursor:null};
document.body.classList.remove('chat-aberto');document.body.classList.add('sem-conversa');
travarComposerCarregando(false);
try{montarSelectConversa();atualizarBtnArquivar();atualizarBtnFechar();atualizarFichaCliente(true);atualizarAbinhas()}catch(e){}
assinaturaLista='';desenharLista(listaAtual);carregarLista();
if(typeof avisoEmbaixo==='function')avisoEmbaixo('Conversa arquivada.')}
let ultimoToqueVerArquivadas=0;
function alternarVerArquivadas(){const agora=Date.now();if(agora-ultimoToqueVerArquivadas<500)return;ultimoToqueVerArquivadas=agora;verArquivadas=!verArquivadas;if(verArquivadas)desligarFiltroAguardando();assinaturaLista='';desenharLista(listaAtual);if(window.atualizarBotaoAguardando)window.atualizarBotaoAguardando();carregarLista()}
function formatarDuracao(ms){const min=Math.floor(Math.max(0,ms)/60000);if(min<1)return'menos de 1 min';if(min<60)return min+' min';const horas=Math.floor(min/60),restoMin=min%60;if(horas<24)return horas+'h'+(restoMin?' '+restoMin+'min':'');const dias=Math.floor(horas/24),restoHoras=horas%24;return dias+(dias===1?' dia':' dias')+(restoHoras?' e '+restoHoras+'h':'')}
function atualizarPrazos(){
document.querySelectorAll('.tarefaAgendada').forEach(function(el){const q=Number(el.dataset.quando);if(q&&q<=Date.now()){el.style.color='#c62828';el.style.animation='piscar .5s infinite alternate'}});
document.querySelectorAll('.cronometro').forEach(function(el){el.textContent='⏱ Parada há '+formatarDuracao(Date.now()-Number(el.dataset.ts))});
document.querySelectorAll('.contagem24').forEach(function(el){const f=Number(el.dataset.ts)+24*3600*1000-Date.now();
if(f<=0){el.textContent='⏰ 24h vencido';el.classList.remove('falta');el.classList.add('vencido')}
else{el.textContent='⏳ Faltam '+formatarDuracao(f)+' p/ 24h';el.style.color=f<3600*1000?'#c62828':''}})}
function opcoesEtiquetas(funcao,primeira){return primeira+nomesEtiquetas().map(function(n,i){return '<button class="opcaoEtiqueta" onclick="'+funcao+'('+i+')">'+bolinha(CORES[i])+esc(n)+'</button>'}).join('')}
/* Contagem do filtro de etiqueta: conta sobre TODAS as conversas
   carregadas (listaAtual inteira, nao so as 120 desenhadas), com os
   mesmos filtros combinados da lista (busca, arquivadas, fechadas e
   aguardando). Assim o numero do botao/opcao bate com o total que a
   lista mostra ao clicar, pra qualquer etiqueta. */
/* Uma passada so pela lista calcula TODAS as contagens (todas, sem,
   10 etiquetas, sub da 10, aguardando, abertas/fechadas): antes eram
   ~24 varreduras por tecla da busca. Mesmos filtros combinados da
   lista (busca, arquivadas, fechadas, aguardando), entao o numero do
   botao/opcao/resumo bate com o que a lista mostra ao clicar. */
let cacheContagensFiltro=null,chaveContagensFiltro='',versaoContagensFiltro=0;
function invalidarContagensFiltro(){versaoContagensFiltro++;cacheContagensFiltro=null}
function contagensFiltro(){
const campoBusca=document.getElementById('busca');
const busca=campoBusca?semAcento(campoBusca.value.trim()):'',buscaNum=busca.replace(/\D/g,'');
const chave=[versaoContagensFiltro,listaAtual.length,busca,verArquivadas,verFechadas,filtroAguardando,filtroValor,filtroSubValor].join('|');
if(cacheContagensFiltro&&chave===chaveContagensFiltro)return cacheContagensFiltro;
const arq=arquivadasConversas();
const cont={todas:0,sem:0,etiquetas:[0,0,0,0,0,0,0,0,0,0],subTodas:0,subSem:0,sub:[0,0,0,0,0,0,0,0,0,0],aguardando:0,abertas:0,fechadas:0};
for(const c of listaAtual){
const buscaOk=!busca||semAcento(c.nome).indexOf(busca)!==-1||(buscaNum&&c.telefone.indexOf(buscaNum)!==-1);
if(!buscaOk)continue;
const idx=cacheMapa[c.telefone],sub=cacheSub[c.telefone];
const fechada=!!(cacheFechadas[c.telefone]&&cacheFechadas[c.telefone].fechada);
const etiquetaOk=filtroValor==='sem'?idx===undefined:filtroValor!=='todas'?idx===Number(filtroValor):true;
const subOk=filtroValor!=='9'||filtroSubValor==='todas'||(filtroSubValor==='sem'?sub===undefined:sub===Number(filtroSubValor));
// Abertas/Fechadas: previsao do clique (sai de arquivadas/aguardando), com busca+etiqueta atuais
if(!arq[c.telefone]&&etiquetaOk&&subOk){if(fechada)cont.fechadas++;else cont.abertas++}
// Aguardando: previsao do clique (sai de fechadas/arquivadas), com busca+etiqueta atuais
if(etiquetaOk&&subOk&&conversaAguardando(c))cont.aguardando++;
// Contagens das opcoes de etiqueta: estado atual da lista
if(filtroAguardando){if(arq[c.telefone]||!conversaAguardando(c))continue}
else if(!!arq[c.telefone]!==verArquivadas)continue;
if(fechada!==verFechadas)continue;
cont.todas++;
if(idx===undefined)cont.sem++;else if(idx>=0&&idx<10)cont.etiquetas[idx]++;
if(idx===9){cont.subTodas++;if(sub===undefined)cont.subSem++;else if(sub>=0&&sub<10)cont.sub[sub]++}
}
cacheContagensFiltro=cont;chaveContagensFiltro=chave;return cont}
function contagemFiltroEtiqueta(v,subV){
const cont=contagensFiltro();
if(v==='todas')return cont.todas;
if(v==='sem')return cont.sem;
if(v==='9'&&subV!==undefined){
if(subV==='todas')return cont.subTodas;
if(subV==='sem')return cont.subSem;
return cont.sub[Number(subV)]||0}
return cont.etiquetas[Number(v)]||0}
let ultimaAtualizacaoEtiquetasFiltro=0;
function atualizarEtiquetasAoFiltrar(){
const agora=Date.now();
if(agora-ultimaAtualizacaoEtiquetasFiltro<5000)return;
ultimaAtualizacaoEtiquetasFiltro=agora;
/* Etiqueta marcada em outro aparelho entra sem recarregar a pagina. */
if(typeof carregarEtiquetasBanco==='function')carregarEtiquetasBanco()}
function montarFiltro(){const nomes=nomesEtiquetas(),btn=document.getElementById('filtroBtn');
btn.innerHTML=filtroValor==='todas'?'🏷️ Todas as conversas ('+contagemFiltroEtiqueta('todas')+') ▾':filtroValor==='sem'?bolinha('#ccc')+'Sem etiqueta ('+contagemFiltroEtiqueta('sem')+') ▾':bolinha(CORES[Number(filtroValor)])+esc(nomes[Number(filtroValor)])+' ('+contagemFiltroEtiqueta(filtroValor)+') ▾';
document.getElementById('listaFiltro').innerHTML='<button class="opcaoEtiqueta" onclick="escolherFiltro(\\'todas\\')">🏷️ Todas as conversas ('+contagemFiltroEtiqueta('todas')+')</button><button class="opcaoEtiqueta" onclick="escolherFiltro(\\'sem\\')">'+bolinha('#ccc')+'Sem etiqueta ('+contagemFiltroEtiqueta('sem')+')'+(filtroValor==='sem'?' ✔️':'')+'</button>'+nomes.map(function(n,i){return '<button class="opcaoEtiqueta" onclick="escolherFiltro('+i+')">'+bolinha(CORES[i])+esc(n)+' ('+contagemFiltroEtiqueta(String(i),i===9?'todas':undefined)+')'+(filtroValor===String(i)?' ✔️':'')+'</button>'}).join('');
montarFiltroSub10()}
function escolherFiltro(v){v=String(v);
/* Clicar de novo na etiqueta ja escolhida limpa o filtro. */
if(v!=='todas'&&v===filtroValor)v='todas';
filtroValor=v;filtroSubValor='todas';
/* Limpar a etiqueta nao desliga o Aguardando (ele continua filtrando,
   visivel no botao verde e no resumo da lista). */
document.getElementById('listaFiltro').classList.remove('aberta');
assinaturaLista='';montarFiltro();desenharLista(listaAtual);carregarLista();atualizarEtiquetasAoFiltrar()}
function montarFiltroSub10(){const nomes=nomesSub10(),btn=document.getElementById('filtroSub10Btn');
btn.innerHTML=filtroSubValor==='todas'?'↳ Todas de dentro da 10 ('+contagemFiltroEtiqueta('9','todas')+') ▾':filtroSubValor==='sem'?bolinha('#ccc')+'Sem marcação dentro da 10 ('+contagemFiltroEtiqueta('9','sem')+') ▾':bolinha(CORES[Number(filtroSubValor)])+esc(nomes[Number(filtroSubValor)])+' ('+contagemFiltroEtiqueta('9',filtroSubValor)+') ▾';
document.getElementById('listaFiltroSub10').innerHTML='<button class="opcaoEtiqueta" onclick="escolherFiltroSub10(\\'todas\\')">↳ Todas de dentro da 10 ('+contagemFiltroEtiqueta('9','todas')+')</button><button class="opcaoEtiqueta" onclick="escolherFiltroSub10(\\'sem\\')">'+bolinha('#ccc')+'Sem marcação dentro da 10 ('+contagemFiltroEtiqueta('9','sem')+')'+(filtroSubValor==='sem'?' ✔️':'')+'</button>'+nomes.map(function(n,i){return '<button class="opcaoEtiqueta" onclick="escolherFiltroSub10('+i+')">'+bolinha(CORES[i])+esc(n)+' ('+contagemFiltroEtiqueta('9',String(i))+')'+(filtroSubValor===String(i)?' ✔️':'')+'</button>'}).join('');
btn.style.display=filtroValor==='9'?'':'none';if(filtroValor!=='9')document.getElementById('listaFiltroSub10').classList.remove('aberta')}
function escolherFiltroSub10(v){v=String(v);
if(v!=='todas'&&v===filtroSubValor)v='todas';
filtroSubValor=v;document.getElementById('listaFiltroSub10').classList.remove('aberta');
assinaturaLista='';montarFiltro();desenharLista(listaAtual);carregarLista();atualizarEtiquetasAoFiltrar()}
function montarSelectConversa(){const btn=document.getElementById('etiquetaConversa'),idx=atual?cacheMapa[atual]:undefined;
btn.innerHTML=idx!==undefined?bolinha(CORES[idx])+'<span class="nomeEtiquetaChip">'+esc(nomesEtiquetas()[idx])+'</span><span class="setinhaEtiqueta">▾</span>':bolinha('#ccc')+'<span class="nomeEtiquetaChip">Etiqueta</span><span class="setinhaEtiqueta">▾</span>';btn.title=idx!==undefined?'Etiqueta: '+nomesEtiquetas()[idx]+' (toca pra trocar)':'Escolher etiqueta';btn.setAttribute('aria-label',btn.title);
btn.style.display=atual?'':'none';if(!atual)document.getElementById('listaEtiquetasConversa').classList.remove('aberta');
const chipTopo=document.getElementById('etiquetaTopo');
if(chipTopo){if(atual&&idx!==undefined){chipTopo.style.display='inline-flex';chipTopo.style.background=CORES[idx];chipTopo.style.color=idx===2?'#111b21':'#fff';chipTopo.innerHTML='<span class="nomeEtiquetaChip">'+esc(nomesEtiquetas()[idx])+'</span><span class="setinhaEtiqueta" style="color:inherit;opacity:.75">▾</span>';chipTopo.title='Etiqueta: '+nomesEtiquetas()[idx]+' (toca pra trocar)';chipTopo.setAttribute('aria-label',chipTopo.title)}else{chipTopo.style.display='none';document.getElementById('listaEtiquetasTopo').classList.remove('aberta')}}
document.getElementById('listaEtiquetasConversa').innerHTML=opcoesEtiquetas('escolherEtiqueta','<button class="opcaoEtiqueta" onclick="escolherEtiqueta(\\'\\')">'+bolinha('#ccc')+'Todas Etiquetas</button>');
document.getElementById('listaEtiquetasTopo').innerHTML=opcoesEtiquetas('escolherEtiqueta','<button class="opcaoEtiqueta" onclick="escolherEtiqueta(\\'\\')">'+bolinha('#ccc')+'Sem etiqueta</button>');
montarSelectSub10()}
function montarSelectSub10(){const btn=document.getElementById('sub10Conversa'),idx=atual?cacheSub[atual]:undefined;
btn.innerHTML=idx!==undefined?bolinha(CORES[idx])+'<span class="nomeEtiquetaChip">'+esc(nomesSub10()[idx])+'</span><span class="setinhaEtiqueta">▾</span>':bolinha('#ccc')+'<span class="nomeEtiquetaChip">Marcação</span><span class="setinhaEtiqueta">▾</span>';btn.title=idx!==undefined?'Marcação: '+nomesSub10()[idx]+' (toca pra trocar)':'Escolher marcação';btn.setAttribute('aria-label',btn.title);
const eh10=atual&&cacheMapa[atual]===9;btn.style.display=eh10?'':'none';if(!eh10)document.getElementById('listaSub10Conversa').classList.remove('aberta');
document.getElementById('listaSub10Conversa').innerHTML='<button class="opcaoEtiqueta" onclick="escolherSub10(\\'\\')">'+bolinha('#ccc')+'Sem marcação</button>'+nomesSub10().map(function(n,i){return '<button class="opcaoEtiqueta" onclick="escolherSub10('+i+')">'+bolinha(CORES[i])+esc(n)+'</button>'}).join('')}
function escolherEtiqueta(v){if(!atual)return;const tel=atual,anterior=cacheMapa[tel];
if(v==='')delete cacheMapa[tel];else cacheMapa[tel]=Number(v);backupEtiquetasLocal();
postEtiquetas('/api/etiquetas/conversa',{telefone:tel,etiqueta:v===''?null:Number(v)},function(){
if(anterior===undefined)delete cacheMapa[tel];else cacheMapa[tel]=anterior;
backupEtiquetasLocal();montarSelectConversa();assinaturaLista='';desenharLista(listaAtual);atualizarFichaCliente(true)});
document.getElementById('listaEtiquetasConversa').classList.remove('aberta');document.getElementById('listaEtiquetasTopo').classList.remove('aberta');montarSelectConversa();carregarLista()}
function escolherSub10(v){if(!atual)return;const tel=atual,anterior=cacheSub[tel];
if(v==='')delete cacheSub[tel];else cacheSub[tel]=Number(v);backupEtiquetasLocal();
postEtiquetas('/api/etiquetas/sub10',{telefone:tel,sub10:v===''?null:Number(v)},function(){
if(anterior===undefined)delete cacheSub[tel];else cacheSub[tel]=anterior;
backupEtiquetasLocal();montarSelectSub10();assinaturaLista='';desenharLista(listaAtual)});
document.getElementById('listaSub10Conversa').classList.remove('aberta');montarSelectSub10();carregarLista()}
function camposNomes(id,nomes){document.getElementById(id).innerHTML=nomes.map(function(n,i){return '<div class="linhaEtiqueta"><span class="bolinha" style="background:'+CORES[i]+'"></span><input id="'+id+i+'" value="'+esc(n)+'" maxlength="30"></div>'}).join('')}
function abrirEtiquetas(){camposNomes('camposEtiquetas',nomesEtiquetas());
document.getElementById('tituloSub10').textContent='Dentro da '+nomesEtiquetas()[9];
camposNomes('camposSub10',nomesSub10());document.getElementById('modalEtiquetas').style.display='flex'}
function fecharEtiquetas(){document.getElementById('modalEtiquetas').style.display='none'}
async function salvarEtiquetas(){
const nomesAntes=cacheNomes,nomesSubAntes=cacheNomesSub;
cacheNomes=CORES.map(function(_,i){return document.getElementById('camposEtiquetas'+i).value.trim()||('Etiqueta '+(i+1))});
cacheNomesSub=CORES.map(function(_,i){return document.getElementById('camposSub10'+i).value.trim()||('Mario Lopes '+(i+1))});
backupEtiquetasLocal();
const ok=await postEtiquetas('/api/etiquetas/nomes',{nomes:cacheNomes,nomesSub:cacheNomesSub},function(){
cacheNomes=nomesAntes;cacheNomesSub=nomesSubAntes;backupEtiquetasLocal();montarFiltro();montarSelectConversa()});
if(!ok)return; // modal continua aberto com os nomes digitados
fecharEtiquetas();montarFiltro();montarSelectConversa();carregarLista();
if(typeof avisoEmbaixo==='function')avisoEmbaixo('Etiquetas salvas!');else alert('Etiquetas salvas!')}
let limiteLista=120,totalFiltrada=0,assinaturaLista='',chaveFiltroLista='';
function mostrarMaisLista(){limiteLista+=120;assinaturaLista='';desenharLista(listaAtual)}
let timerBuscaConversas=null;
function buscarConversasDigitou(){assinaturaLista='';desenharLista(listaAtual);
if(timerBuscaConversas)clearTimeout(timerBuscaConversas);
timerBuscaConversas=setTimeout(function(){timerBuscaConversas=null;carregarLista()},700)}
let carregandoListaDesde=0,etagListaConversas='';
async function carregarLista(){montarFiltroSub10();
if(carregandoListaDesde&&Date.now()-carregandoListaDesde<15000)return;
carregandoListaDesde=Date.now();
try{
const ctrl=('AbortController' in window)?new AbortController():null;
const timer=ctrl?setTimeout(function(){ctrl.abort()},15000):null;
let lista;
try{const r=await fetch('/api/conversas',{cache:'no-store',signal:ctrl?ctrl.signal:undefined,headers:etagListaConversas?{'If-None-Match':etagListaConversas}:{}});
if(r.status===304){desenharLista(listaAtual);atualizarBotoesFechadas();atualizarBadgeMenu();if(window.atualizarBotaoAguardando)window.atualizarBotaoAguardando();atualizarPrazos();return}
etagListaConversas=r.headers.get('etag')||'';
lista=await r.json();
if(r.status===401){location.href='/login';return}
if(!r.ok||!Array.isArray(lista))throw new Error('resposta invalida');
}finally{if(timer)clearTimeout(timer)}
listaAtual=lista;sincronizarVistasLocais(lista);window.__listaConversasCarregada=true;if(typeof window.processarNotificacoesPC==='function')window.processarNotificacoesPC(lista);atualizarBotoesFechadas();desenharLista(lista);atualizarBadgeMenu();if(window.atualizarBotaoAguardando)window.atualizarBotaoAguardando();
}catch(e){
assinaturaLista='';
const el=document.getElementById('lista');
if(el&&!listaAtual.length)el.innerHTML='<div style="padding:18px 14px;color:#c62828;font-weight:600;text-align:center">⚠️ Não consegui carregar as conversas.<br>Tentando de novo...</div>';
}finally{carregandoListaDesde=0}}
function desenharLista(lista){
invalidarContagensFiltro();
const nomes=nomesEtiquetas(),lidas=lidasConversas(),arq=arquivadasConversas();
const busca=semAcento(document.getElementById('busca').value.trim()),buscaNum=busca.replace(/\\D/g,'');
let filtrada=lista.filter(function(c){
if(filtroAguardando&&arq[c.telefone])return false;
if(!filtroAguardando&&!!arq[c.telefone]!==verArquivadas)return false;
if(!!(cacheFechadas[c.telefone]&&cacheFechadas[c.telefone].fechada)!==verFechadas)return false;
if(busca&&semAcento(c.nome).indexOf(busca)===-1&&!(buscaNum&&c.telefone.indexOf(buscaNum)!==-1))return false;
if(filtroValor==='sem'&&cacheMapa[c.telefone]!==undefined)return false;
if(filtroValor!=='todas'&&filtroValor!=='sem'&&cacheMapa[c.telefone]!==Number(filtroValor))return false;
if(filtroValor==='9'){if(filtroSubValor==='sem'&&cacheSub[c.telefone]!==undefined)return false;
if(filtroSubValor!=='todas'&&filtroSubValor!=='sem'&&cacheSub[c.telefone]!==Number(filtroSubValor))return false}
return true});
window.__aguardandoFiltradas=contagensFiltro().aguardando;
if(filtroAguardando)filtrada=filtrada.filter(conversaAguardando);
filtrada=filtrada.slice().sort(function(a,b){const d=((b.ordenacaoTs!=null?b.ordenacaoTs:(b.ultima?b.ultima.ts:0))-(a.ordenacaoTs!=null?a.ordenacaoTs:(a.ultima?a.ultima.ts:0)));return d||String(a.telefone).localeCompare(String(b.telefone))});
const chaveFiltro=busca+'|'+filtroValor+'|'+filtroSubValor+'|'+verArquivadas+'|'+verFechadas+'|'+(filtroAguardando?'aguardando':'');
if(chaveFiltro!==chaveFiltroLista){chaveFiltroLista=chaveFiltro;limiteLista=120}
totalFiltrada=filtrada.length;
/* Contagens das etiquetas sempre junto com a lista (botao e opcoes). */
try{montarFiltro();atualizarBotoesFechadas()}catch(e){}
const visiveis=filtrada.slice(0,limiteLista);
const assinatura=chaveFiltro+'|'+limiteLista+'|'+filtrada.length+'|'+lista.length+'|'+atual+'|'+nomes.join(',')+'|'+nomesSub10().join(',')+'|'+visiveis.map(function(c){const fc=cacheFechadas[c.telefone];return c.telefone+':'+(c.ultima?c.ultima.ts+':'+c.ultima.de+':'+(c.ultima.status||'')+':'+(c.ultima.texto||''):'')+':'+(typeof c.qtdCliente==='number'?c.qtdCliente:(Array.isArray(c.clienteTs)?c.clienteTs.length:0))+':'+c.nome+':'+(c.operador||'')+':'+cacheMapa[c.telefone]+':'+cacheSub[c.telefone]+':'+(fc?(fc.fechada?1:0)+':'+(fc.tarefa||'')+':'+(fc.quando||''):'')+':'+(lidas[c.telefone]||0)+':'+vistoAteConversa(c)+':'+(c.ultima&&c.ultima.de==='cliente'&&Date.now()-c.ultimaClienteTs>2*60*1000?1:0)}).join(';');
if(assinatura===assinaturaLista){atualizarPrazos();return}
assinaturaLista=assinatura;
const itens=visiveis.map(function(c){const idx=cacheMapa[c.telefone];
let selo=idx!==undefined?'<br><span class="etiqueta" style="background:'+CORES[idx]+'">'+esc(nomes[idx])+'</span>':'';
if(idx===9&&cacheSub[c.telefone]!==undefined)selo+=' <span class="etiqueta" style="background:'+CORES[cacheSub[c.telefone]]+'">↳ '+esc(nomesSub10()[cacheSub[c.telefone]])+'</span>';
if(c.operador)selo+='<div class="prazo" style="color:#6a1b9a">👤 Atendido por '+esc(c.operador)+'</div>';
const fc=cacheFechadas[c.telefone];if(fc&&fc.tarefa)selo+='<div class="prazo tarefaAgendada" data-quando="'+(fc.quando||'')+'">📌 '+(fc.quando?new Date(fc.quando).toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})+' - ':'')+esc(fc.tarefa)+'</div>';
const vistoAteItem=Math.max(lidas[c.telefone]||0,vistoAteConversa(c));
const qtdNaoLidas=c.telefone===atual?0:((typeof c.naoLidas==='number'&&(lidas[c.telefone]||0)<=(c.vistoAteTs||0))?c.naoLidas:(Array.isArray(c.clienteTs)?c.clienteTs.filter(function(ts){return ts>vistoAteItem}).length:(c.ultimaClienteTs&&c.ultimaClienteTs>vistoAteItem?1:0)));
const naoLida=qtdNaoLidas>0;
const atrasada=c.ultima&&c.ultima.de==='cliente'&&vistoAteItem<c.ultima.ts&&Date.now()-c.ultimaClienteTs>2*60*1000;
let relogios='';if(c.ultimaClienteTs){if(c.ultima&&c.ultima.de==='cliente'&&naoLida)relogios+='<div class="prazo parada cronometro" data-ts="'+c.ultimaClienteTs+'"></div>';
relogios+='<div class="prazo falta contagem24" data-ts="'+c.ultimaClienteTs+'"></div>'}
return '<div class="item" tabindex="0" role="button" aria-label="Abrir conversa de '+esc(c.nome)+'" data-telefone="'+esc(c.telefone)+'" onclick="abrir(\\''+c.telefone+'\\')"><div class="avatar">'+esc((c.nome||'?').trim().charAt(0).toUpperCase())+'</div><div style="flex:1;min-width:0"><div class="nome">'+esc(c.nome)+'</div><div class="numero">'+esc(c.telefone)+'</div><div class="ultima">'+(c.ultima?esc(c.ultima.texto):'')+'</div>'+relogios+selo+'</div>'+(atrasada?'<div class="pontoEspera" title="Aguardando resposta"></div>':'')+(naoLida?'<div class="naoLida" title="Mensagens não lidas">'+(qtdNaoLidas>99?'99+':qtdNaoLidas)+'</div>':'')+'</div>'}).join('');
const qtdArq=lista.filter(function(c){return arq[c.telefone]}).length;
const filtrandoEtiqueta=filtroValor!=='todas'||filtroAguardando;
const elLista=document.getElementById('lista'),rolagemLista=elLista.scrollTop;
let ancoraTelLista='',ancoraDeltaLista=0;
if(rolagemLista>8){const itensAntes=elLista.querySelectorAll('.item[data-telefone]');
for(let i=0;i<itensAntes.length;i++){const it=itensAntes[i];
if(it.offsetTop+it.offsetHeight>rolagemLista){ancoraTelLista=it.getAttribute('data-telefone')||'';ancoraDeltaLista=rolagemLista-it.offsetTop;break}}}
const nomeFiltroEtiqueta=filtroValor==='sem'?'Sem etiqueta':filtroValor!=='todas'?nomes[Number(filtroValor)]:'';
const nomeFiltroSub=filtroValor==='9'&&filtroSubValor!=='todas'?(filtroSubValor==='sem'?'sem marcação dentro da 10':'↳ '+nomesSub10()[Number(filtroSubValor)]):'';
const textoResumoFiltro=filtrada.length+(filtrada.length===1?' cliente':' clientes')+(nomeFiltroEtiqueta?' com a etiqueta '+esc(nomeFiltroEtiqueta):'')+(nomeFiltroSub?' ('+esc(nomeFiltroSub)+')':'')+(filtroAguardando?' aguardando resposta':'');
const resumoFiltroEtiqueta=(filtroValor!=='todas'||filtroAguardando)?'<div class="item" style="cursor:default;background:#f0f2f5"><div style="flex:1;min-width:0"><div class="nome">'+textoResumoFiltro+'</div></div>'+(filtroValor!=='todas'?'<button type="button" onclick="escolherFiltro(\\'todas\\')" style="flex-shrink:0">Limpar etiqueta</button>':'')+'</div>':'';
elLista.innerHTML=resumoFiltroEtiqueta+(filtrandoEtiqueta?'':'<div class="item" onclick="alternarVerArquivadas()"><div class="iconeArquivadas">'+(verArquivadas?'⬅️':'🗄️')+'</div><div style="flex:1;min-width:0"><div class="nome">'+(verArquivadas?'Voltar pras conversas':'Arquivadas'+(qtdArq?' ('+qtdArq+')':''))+'</div></div></div>')+(itens||(filtroAguardando?'<div class="item"><div style="flex:1;min-width:0;text-align:center"><div class="nome">Nenhuma conversa aguardando resposta 🎉</div></div></div>':filtroValor!=='todas'?'<div class="item"><div style="flex:1;min-width:0;text-align:center"><div class="nome">Nenhum cliente com a etiqueta '+esc(nomeFiltroEtiqueta)+' aqui</div></div></div>':'<div class="item">'+(verArquivadas?'Nenhuma conversa arquivada':'Nenhuma conversa aqui')+'</div>'))+(filtrada.length>limiteLista?'<div class="item" onclick="mostrarMaisLista()"><div style="flex:1;min-width:0;text-align:center"><div class="nome">Mostrar mais ('+(filtrada.length-limiteLista)+' restantes)</div></div></div>':'');
if(ancoraTelLista){const alvoLista=elLista.querySelector('.item[data-telefone="'+ancoraTelLista+'"]');
elLista.scrollTop=alvoLista?Math.max(0,alvoLista.offsetTop+ancoraDeltaLista):rolagemLista}
else elLista.scrollTop=rolagemLista;
atualizarPrazos()}
${JS_BALAO}
let assinaturaAtual='';
let historicoCarregado={tel:'',mensagens:[],temMais:false,total:0,proximoCursor:null};
let carregandoAnteriores=false,etagConversaAberta={tel:'',etag:''};
async function carregarAnterioresConversa(){
  if(!atual||carregandoAnteriores||historicoCarregado.tel!==atual||!historicoCarregado.mensagens.length)return;
  const tel=atual,antes=historicoCarregado.mensagens[0].ts;
  const cursor=historicoCarregado.proximoCursor;
  carregandoAnteriores=true;
  // Cursor ts:seq do servidor: nao pula nem repete quem caiu no mesmo
  // segundo. Sem cursor (resposta antiga), volta pro antes+1.
  try{const d=await(await fetch('/api/conversas/'+tel+'?limite=200&'+(cursor?'cursor='+encodeURIComponent(cursor):'antes='+(antes+1)),{cache:'no-store'})).json();
  if(atual!==tel||historicoCarregado.tel!==tel)return; // trocou de conversa no meio
  const contagem={};
  historicoCarregado.mensagens.forEach(function(m){const k=chaveBalao(m);contagem[k]=(contagem[k]||0)+1});
  const novas=(d.mensagens||[]).filter(function(m){const k=chaveBalao(m);
    if(contagem[k]>0){contagem[k]--;return false}return true});
  historicoCarregado.mensagens=novas.concat(historicoCarregado.mensagens);
  historicoCarregado.temMais=!!d.temMais;historicoCarregado.total=d.totalMensagens||historicoCarregado.total;
  historicoCarregado.proximoCursor=d.proximoCursor||d.cursorAnterior||null;
  assinaturaAtual='';etagConversaAberta={tel:tel,etag:''};abrir(tel,false)}
  catch(e){if(atual===tel)avisoEmbaixo('Não consegui carregar as mensagens anteriores. Tenta de novo.')}
  finally{carregandoAnteriores=false}}
var seqAberturaConversa=0,rascunhosComposer={};
try{const rascunhosSalvos=JSON.parse(sessionStorage.getItem('rascunhosComposer')||'{}');
if(rascunhosSalvos&&typeof rascunhosSalvos==='object')rascunhosComposer=rascunhosSalvos}catch(e){}
function salvarRascunhosComposer(){try{sessionStorage.setItem('rascunhosComposer',JSON.stringify(rascunhosComposer))}catch(e){}}
function conversaAtualFechadaComposer(){return !!(typeof atual!=='undefined'&&atual&&typeof cacheFechadas!=='undefined'&&cacheFechadas[atual]&&cacheFechadas[atual].fechada)}
/* Libera botao do composer respeitando a trava de conversa fechada:
   upload/audio que termina nao reabilita botao em conversa fechada. */
var conversaCarregando='';
function liberarBotaoComposer(btn){if(!btn)return;
if(typeof conversaCarregando!=='undefined'&&conversaCarregando){btn.dataset.travaCarregando='1';btn.disabled=true;return}
delete btn.dataset.travaCarregando;
if(conversaAtualFechadaComposer()){btn.dataset.travaFechada='1';btn.disabled=true}
else{delete btn.dataset.travaFechada;btn.disabled=false}}
/* Troca de conversa: tela mostra NA HORA o cliente certo (nome, numero,
   etiqueta) em estado carregando e o composer fica travado ate as
   mensagens dele chegarem. Nunca da pra digitar/enviar olhando um
   cliente e mandar pra outro. */
function travarComposerCarregando(travado){
['texto','btnGravar','btnAnexar','btnEmoji','modeloBtn','btnEnviarModelo','btnAtualizarModelos'].forEach(function(id){
const el=document.getElementById(id);if(!el)return;
if(travado){el.dataset.travaCarregando='1';el.disabled=true}
else liberarBotaoComposer(el)});
document.querySelectorAll('#caixaVariaveisModelo input,#caixaVariaveisModelo button').forEach(function(el){
if(travado){el.dataset.travaCarregando='1';el.disabled=true}else liberarBotaoComposer(el)});
const campo=document.getElementById('texto');
if(campo)campo.placeholder=travado?'Carregando conversa...':(conversaAtualFechadaComposer()?'🔒 Conversa fechada. Reabre pra responder':'Mensagem')}
async function abrir(tel,marcar){
tel=String(tel||'').replace(/\D/g,'');if(!tel)return;
const minhaSeq=++seqAberturaConversa;
const campoTexto=document.getElementById('texto');
const telAnterior=atual,trocaConversaAbertura=telAnterior!==tel;
const precisaCarregar=trocaConversaAbertura||historicoCarregado.tel!==tel;
let snapshotAnterior=null;
if(precisaCarregar&&telAnterior&&conversaCarregando!==telAnterior&&historicoCarregado.tel===telAnterior){
const fotoAnt=document.getElementById('fotoTopo');
snapshotAnterior={tel:telAnterior,titulo:document.getElementById('titulo').textContent,
subtitulo:document.getElementById('subtituloTopo').textContent,
fotoTexto:fotoAnt?fotoAnt.textContent:'',fotoFundo:fotoAnt?fotoAnt.style.background:'',
fotoDisplay:fotoAnt?fotoAnt.style.display:'',msgs:document.getElementById('msgs').innerHTML,
assinatura:assinaturaAtual,historico:historicoCarregado,etag:etagConversaAberta,
rascunho:campoTexto?campoTexto.value:''}}
if(atual&&atual!==tel&&campoTexto){rascunhosComposer[atual]=campoTexto.value;salvarRascunhosComposer();campoTexto.value=rascunhosComposer[tel]||'';try{atualizarComposer()}catch(e){}}
if(atual!==tel){limparModeloAoTrocarConversa(tel);etagConversaAberta={tel:tel,etag:''}}
const anterioresAbertura=historicoCarregado.tel===tel?historicoCarregado.mensagens:[];
atual=tel;try{sessionStorage.setItem('conversaAbertaPainel',tel)}catch(e){}document.body.classList.remove('sem-conversa');if(marcar!==false)document.body.classList.add('chat-aberto');document.getElementById('telefone').value=tel;try{atualizarAbinhas()}catch(e){}
if(marcar!==false&&typeof ehCelularPainel==='function'&&ehCelularPainel()&&!window.__voltandoHistorico){
try{if(!(history.state&&history.state.conversa===tel))history.pushState({conversa:tel},'','#/atendimento')}catch(e){}}
if(precisaCarregar){
conversaCarregando=tel;
const itemLista=listaAtual.find(function(x){return x.telefone===tel});
const nomeCerto=(itemLista&&itemLista.nome)||tel;
document.getElementById('titulo').textContent=nomeCerto;
document.getElementById('subtituloTopo').textContent=tel;
const fotoCerta=document.getElementById('fotoTopo');
if(fotoCerta){const partes=String(nomeCerto).trim().split(/\s+/);
fotoCerta.textContent=(partes[0].charAt(0)+(partes.length>1?partes[partes.length-1].charAt(0):'')).toUpperCase();
let soma=0;for(const ch of String(nomeCerto))soma+=ch.charCodeAt(0);
fotoCerta.style.background=CORES[soma%CORES.length];fotoCerta.style.display='flex'}
assinaturaAtual='__carregando__'+tel;
document.getElementById('msgs').innerHTML='<div class="carregandoConversa" role="status" style="align-self:center;margin:auto;background:rgba(255,255,255,.94);color:#54656f;font-weight:600;padding:12px 20px;border-radius:999px;box-shadow:0 1px 4px rgba(11,20,26,.14)">Carregando conversa de '+esc(nomeCerto)+'...</div>';
try{montarSelectConversa()}catch(e){}
try{atualizarBtnArquivar();atualizarBtnFechar()}catch(e){}
try{atualizarFichaCliente(true)}catch(e){}
travarComposerCarregando(true);
}
let c=null;
try{
const respostaConversa=await fetch('/api/conversas/'+tel+'?limite=200',{cache:'no-store',
headers:etagConversaAberta.tel===tel&&etagConversaAberta.etag?{'If-None-Match':etagConversaAberta.etag}:{}});
if(respostaConversa.status===304){ // nada mudou: nem baixa as 200 de novo
if(conversaCarregando===tel){conversaCarregando='';travarComposerCarregando(false)}
atualizarBtnArquivar();atualizarBtnFechar();
if(typeof atualizarAcoesConversaMobile==='function')atualizarAcoesConversaMobile();
return}
etagConversaAberta={tel:tel,etag:respostaConversa.headers.get('etag')||''};
c=await respostaConversa.json().catch(function(){return null});
if(!respostaConversa.ok)throw new Error('resposta invalida');
}catch(e){
if(minhaSeq===seqAberturaConversa&&atual===tel){
etagConversaAberta={tel:tel,etag:''};
if(precisaCarregar){
conversaCarregando='';
if(snapshotAnterior){
atual=snapshotAnterior.tel;document.getElementById('telefone').value=atual;
try{sessionStorage.setItem('conversaAbertaPainel',atual)}catch(err){}
document.getElementById('titulo').textContent=snapshotAnterior.titulo;
document.getElementById('subtituloTopo').textContent=snapshotAnterior.subtitulo;
const fotoVolta=document.getElementById('fotoTopo');
if(fotoVolta){fotoVolta.textContent=snapshotAnterior.fotoTexto;fotoVolta.style.background=snapshotAnterior.fotoFundo;fotoVolta.style.display=snapshotAnterior.fotoDisplay}
document.getElementById('msgs').innerHTML=snapshotAnterior.msgs;
assinaturaAtual=snapshotAnterior.assinatura;historicoCarregado=snapshotAnterior.historico;
etagConversaAberta=snapshotAnterior.etag;
if(campoTexto){rascunhosComposer[tel]=campoTexto.value;campoTexto.value=snapshotAnterior.rascunho;salvarRascunhosComposer();try{atualizarComposer()}catch(err){}}
try{montarSelectConversa();atualizarBtnArquivar();atualizarBtnFechar();atualizarFichaCliente(true)}catch(err){}
}else{
atual='';document.getElementById('telefone').value='';
try{sessionStorage.removeItem('conversaAbertaPainel')}catch(err){}
document.getElementById('titulo').textContent='Selecione uma conversa';
document.getElementById('subtituloTopo').textContent='';
document.getElementById('msgs').innerHTML='';assinaturaAtual='';
document.body.classList.remove('chat-aberto');document.body.classList.add('sem-conversa');
try{montarSelectConversa();atualizarBtnArquivar();atualizarBtnFechar();atualizarFichaCliente(true)}catch(err){}
}
travarComposerCarregando(false);
}
if(marcar!==false)avisoEmbaixo('Não consegui carregar essa conversa. Toca nela de novo pra tentar.');}
return}
// Troca rapida: resposta velha nao pinta a tela de outro cliente.
if(minhaSeq!==seqAberturaConversa||atual!==tel||!c||!Array.isArray(c.mensagens))return;
if(conversaCarregando===tel){conversaCarregando='';travarComposerCarregando(false)}
// Junta a pagina recente com o historico antigo ja carregado (rolar pra
// cima), sem duplicar: antigo e tudo com ts menor que o inicio da pagina.
if(historicoCarregado.tel===tel&&c.mensagens.length){
  const contagemPagina={};
  c.mensagens.forEach(function(m){const k=chaveBalao(m);contagemPagina[k]=(contagemPagina[k]||0)+1});
  const antigas=historicoCarregado.mensagens.filter(function(m){const k=chaveBalao(m);
    if(contagemPagina[k]>0){contagemPagina[k]--;return false}
    return m.ts<=c.mensagens[0].ts});
  c.mensagens=antigas.concat(c.mensagens);
  c.temMais=historicoCarregado.temMais;
  c.proximoCursor=historicoCarregado.proximoCursor;
}
historicoCarregado={tel:tel,mensagens:c.mensagens,temMais:!!c.temMais,total:c.totalMensagens||c.mensagens.length,proximoCursor:c.proximoCursor||c.cursorAnterior||null};
document.getElementById('titulo').textContent=c.nome||c.telefone;document.getElementById('subtituloTopo').textContent=c.telefone;
const foto=document.getElementById('fotoTopo');const partesNome=String(c.nome||'?').trim().split(/\s+/);foto.textContent=(partesNome[0].charAt(0)+(partesNome.length>1?partesNome[partesNome.length-1].charAt(0):'')).toUpperCase();let somaNome=0;for(const ch of String(c.nome||c.telefone))somaNome+=ch.charCodeAt(0);foto.style.background=CORES[somaNome%CORES.length];foto.style.display='flex';
atualizarBtnArquivar();atualizarBtnFechar();
const caixaMsgsVista=document.getElementById('msgs');
const estavaNoFimVista=caixaMsgsVista?(caixaMsgsVista.scrollHeight-caixaMsgsVista.scrollTop-caixaMsgsVista.clientHeight<120):true;
const telaAtendimentoVista=!document.body.dataset.tela||document.body.dataset.tela==='atendimento';
const conversaVisivelVista=(typeof ehCelularPainel==='function'?!ehCelularPainel():window.innerWidth>768)||document.body.classList.contains('chat-aberto');
const podeMarcarVista=marcar!==false||(!document.hidden&&telaAtendimentoVista&&conversaVisivelVista&&estavaNoFimVista);
const ultimaTs=c.mensagens.length?c.mensagens[c.mensagens.length-1].ts:0,lidas=lidasConversas();
if(podeMarcarVista&&(lidas[tel]||0)<ultimaTs){lidas[tel]=ultimaTs;localStorage.setItem('lidasConversas',JSON.stringify(lidas));carregarLista()}
const ultimaClienteAberta=c.mensagens.filter(function(m){return m.de==='cliente'&&['system','unsupported','unknown','reaction','request_welcome'].indexOf(m.tipo)===-1}).pop();
if(podeMarcarVista&&ultimaClienteAberta)marcarConversaVista(tel,ultimaClienteAberta.ts);
const a=tel+':'+c.mensagens.length+':'+(c.mensagens[c.mensagens.length-1]?.ts||0)+':'+c.mensagens.map(function(m){return chaveBalao(m)+(m.status||'')+(m.erroStatus?'!':'')+(m.reacaoOperador||'')+(m.reacaoCliente||'')}).join(',');
const bMsgs=document.getElementById('msgs'),trocaConversa=!anterioresAbertura.length&&assinaturaAtual.split(':')[0]!==tel,estavaNoFim=bMsgs.scrollHeight-bMsgs.scrollTop-bMsgs.clientHeight<120,novasCliente=trocaConversa?0:novasClienteDesde(anterioresAbertura,c.mensagens),aberturaDireta=marcar!==false,foiProFim=trocaConversa||aberturaDireta||estavaNoFim;
if(a!==assinaturaAtual){const rolagem=bMsgs.scrollTop,ancoraMsgs=foiProFim?null:capturarAncoraRolagem(bMsgs);
assinaturaAtual=a;bMsgs.innerHTML=(c.temMais?'<button type="button" class="btnTentarDeNovo" style="align-self:center;margin:8px auto" onclick="carregarAnterioresConversa()">⬆ Carregar mensagens anteriores ('+c.mensagens.length+' de '+(c.totalMensagens||c.mensagens.length)+')</button>':'')+c.mensagens.map(function(m){return '<div class="balao '+m.de+((m.reacaoOperador||m.reacaoCliente)?' comReacao':'')+'"'+atributosBalao(m)+'>'+conteudoBalao(m)+'</div>'}).join('');
if(foiProFim)descerProFim(bMsgs);else restaurarAncoraRolagem(bMsgs,ancoraMsgs,rolagem)}
else if(foiProFim)descerProFim(bMsgs);
try{reaplicarBolhasOtistas(tel,c.mensagens);if(foiProFim)descerProFim(bMsgs)}catch(e){}
sincronizarSetaDescer('msgs','btnDescerFim',c.mensagens.length,{trocaConversa:trocaConversa,foiProFim:foiProFim,novas:novasCliente});
const assinaturaSelect=tel+'|'+cacheMapa[tel]+'|'+cacheSub[tel]+'|'+nomesEtiquetas().join(',')+'|'+nomesSub10().join(',');
if(assinaturaSelect!==window.__assinaturaSelect){window.__assinaturaSelect=assinaturaSelect;montarSelectConversa()}
const campoNomeModelo=document.querySelector('input[data-auto-nome="1"]');
if(campoNomeModelo&&modeloConversaTel===tel&&campoNomeModelo.dataset.editado!=='1'){const nomeAutoNovo=nomeClienteAtual();if(campoNomeModelo.value!==nomeAutoNovo){campoNomeModelo.value=nomeAutoNovo;atualizarPreviaModelo()}}
if(typeof atualizarAcoesConversaMobile==='function')atualizarAcoesConversaMobile()}
/* ===== Composer estilo WhatsApp: mic/enviar, Enter, emojis ===== */
const ICONE_MIC='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2h2v2a5 5 0 0 0 10 0v-2h2z"/><path d="M11 19h2v3h-2z"/></svg>';
const ICONE_ENVIAR='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.4 20.4 21.8 12 3.4 3.6l-.01 6.53L14 12 3.39 13.87z"/></svg>';
const ICONE_PARAR='<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
function pintarComposer(modo){const btn=document.getElementById('btnGravar'),icone=document.getElementById('iconeComposer'),campo=document.getElementById('texto');if(!btn||!icone)return;
let gravando=false;try{gravando=!!(gravador&&gravador.state==='recording')}catch(e){}
if(modo==='gravando'||gravando){icone.innerHTML=ICONE_PARAR;btn.setAttribute('aria-label','Parar e enviar áudio');btn.title='Parar e enviar áudio';return}
if(modo==='enviandoAudio'){icone.innerHTML=ICONE_MIC;btn.setAttribute('aria-label','Enviando áudio');btn.title='Enviando áudio';return}
if(campo&&campo.value.trim()){icone.innerHTML=ICONE_ENVIAR;btn.setAttribute('aria-label','Enviar mensagem');btn.title='Enviar'}
else{icone.innerHTML=ICONE_MIC;btn.setAttribute('aria-label','Gravar áudio');btn.title='Gravar áudio'}}
function atualizarComposer(){const campo=document.getElementById('texto');if(campo){campo.style.height='auto';campo.style.height=Math.min(Math.max(campo.scrollHeight,40),120)+'px'}pintarComposer()}
function acaoComposer(){let gravando=false;try{gravando=!!(gravador&&gravador.state==='recording')}catch(e){}
if(gravando)return alternarGravacao();
const campo=document.getElementById('texto');
if(campo&&campo.value.trim())return enviar();
return alternarGravacao()}
const CATEGORIAS_EMOJI=[
['Recentes',''],
['Carinhas','😀 😁 😂 🤣 😊 😍 😘 😎 🤩 🥳 😇 🙂 😉 😌 😴 🤔 🤨 😐 😑 🙄 😬 🤐 😷 🤒 🥵 🥶 😱 😨 😰 😢 😭 😤 😡 🤬 😳 🥺 😅 😆 😋 😜 🤪 😝 🤑 🤗 🤫 🤭 🧐 🤓 😈 👻 💀 🤖 🎃'],
['Gestos','👍 👎 👏 🙏 🤝 💪 ✌️ 🤞 👌 🤙 👋 ✋ 🖐️ 👆 👇 👈 👉 ☝️ ✍️ 🙌 👐 🤲 🫶 ❤️‍🔥 🔥 ⭐ ✨ 💯 ✅ ❌ ⚠️ ⏰ 📅'],
['Corações','❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟'],
['Imóveis','🏠 🏡 🏢 🏘️ 🏗️ 🔑 🚪 🛋️ 🛏️ 🛁 🚿 🍳 🌳 🌴 🏊 🚗 🅿️ 📍 📐 📏 💰 💵 📈 📉 📝 📄 ✍️ 🤝 🎉 🥂'],
['Objetos','📱 💻 📷 📸 🎥 📞 ☎️ 📧 📩 📦 🔔 🔕 💡 🔦 🛠️ 🔧 📊 📋 📌 📎 ✂️ 🎁 🎈 🏆 🥇 ⚽ 🏋️ 🚴 ✈️ 🚀'],
['Natureza','☀️ 🌤️ ⛅ 🌧️ ⛈️ 🌈 ❄️ 🌊 🌳 🌲 🌴 🌸 🌹 🌻 🍀 🐶 🐱 🐦 🦋 🐠'],
['Comida','☕ 🍵 🧃 🍺 🍷 🥂 🍕 🍔 🍟 🌮 🍣 🍰 🎂 🍫 🍓 🍎 🥑']];
let categoriaEmojiAtual=1;
function emojisRecentes(){try{const r=JSON.parse(localStorage.getItem('emojisRecentes')||'[]');return Array.isArray(r)?r.filter(function(e){return typeof e==='string'&&e}).slice(0,32):[]}catch(e){return[]}}
function renderizarEmojis(){const abas=document.getElementById('abasEmojis'),grade=document.getElementById('gradeEmojis');if(!abas||!grade)return;
abas.innerHTML=CATEGORIAS_EMOJI.map(function(c,i){return '<button type="button" class="'+(i===categoriaEmojiAtual?'ativa':'')+'" onclick="escolherCategoriaEmoji('+i+')">'+c[0]+'</button>'}).join('');
const lista=categoriaEmojiAtual===0?emojisRecentes():CATEGORIAS_EMOJI[categoriaEmojiAtual][1].split(' ');
grade.innerHTML=lista.length?lista.map(function(e){return '<button type="button" aria-label="Emoji '+e+'" onclick="inserirEmoji(this.textContent)">'+e+'</button>'}).join(''):'<div class="emojisVazio">Nenhum emoji recente ainda. Toque num emoji de outra aba que ele aparece aqui.</div>'}
function escolherCategoriaEmoji(i){categoriaEmojiAtual=i;renderizarEmojis()}
function alternarEmojis(ev){if(ev)ev.stopPropagation();const p=document.getElementById('painelEmojis');if(!p)return;
const abrir=!p.classList.contains('aberto');
if(abrir){if(emojisRecentes().length&&categoriaEmojiAtual===1)categoriaEmojiAtual=0;renderizarEmojis()}
p.classList.toggle('aberto',abrir)}
function fecharEmojis(){const p=document.getElementById('painelEmojis');if(p)p.classList.remove('aberto')}
function inserirEmoji(emoji){const campo=document.getElementById('texto');
if(!campo)return;
if(campo.disabled){avisoEmbaixo('Conversa fechada: reabre pra responder.');return}
if(campo.value.length+emoji.length>4096){avisoEmbaixo('Mensagem no limite de 4096 letras.');return}
const ini=campo.selectionStart==null?campo.value.length:campo.selectionStart,fim=campo.selectionEnd==null?ini:campo.selectionEnd;
campo.value=campo.value.slice(0,ini)+emoji+campo.value.slice(fim);
const pos=ini+emoji.length;campo.focus();try{campo.setSelectionRange(pos,pos)}catch(e){}
const recentes=[emoji].concat(emojisRecentes().filter(function(e){return e!==emoji})).slice(0,32);
try{localStorage.setItem('emojisRecentes',JSON.stringify(recentes))}catch(e){}
atualizarComposer()}
function iniciarComposer(){const campo=document.getElementById('texto');if(!campo)return;
campo.addEventListener('input',function(){atualizarComposer();if(typeof atual!=='undefined'&&atual){rascunhosComposer[atual]=campo.value;salvarRascunhosComposer()}});
campo.addEventListener('keydown',function(e){if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();enviar()}});
document.addEventListener('click',function(e){if(!e.target.closest('#painelEmojis,#btnEmoji'))fecharEmojis()});
document.addEventListener('keydown',function(e){
if(e.key!=='Escape')return;
const alvoEsc=e.target;
if(alvoEsc&&(alvoEsc.tagName==='TEXTAREA'||alvoEsc.tagName==='INPUT'||alvoEsc.tagName==='SELECT')&&alvoEsc.id==='texto'){fecharEmojis();return}
fecharEmojis();
if(typeof fecharFotoAmpliada==='function')fecharFotoAmpliada();
if(typeof window.dispensarBannerErroLocal==='function'&&document.getElementById('bannerErro'))window.dispensarBannerErroLocal();
if(!document.body.classList.contains('direita-fechada')||document.body.classList.contains('ficha-aberta')){document.body.classList.remove('ficha-aberta');try{definirAbinha('direita',true)}catch(err){}}
['listaModelos','listaModelosDisparo','listaModelosCampanha','listaEtiquetasConversa','listaEtiquetasTopo','listaSub10Conversa','listaFiltro','listaFiltroSub10'].forEach(function(id){const el=document.getElementById(id);if(el)el.classList.remove('aberta')});
try{esconderPrevia()}catch(err){}
const previaD=document.getElementById('previaModeloDisparo');if(previaD)previaD.style.display='none';
const previaC=document.getElementById('previaModeloCampanha');if(previaC)previaC.style.display='none';
try{fecharMenu()}catch(err){}
document.querySelectorAll('.modal').forEach(function(m){if(m.id!=='modal')m.style.display='none'});
const modalChatEsc=document.getElementById('modalChat');
if(modalChatEsc&&modalChatEsc.style.display&&modalChatEsc.style.display!=='none'&&typeof fecharChatFunil==='function')fecharChatFunil();
});
atualizarComposer()}
/* ===== Envio rapido: bolha otimista igual WhatsApp =====
   Tocou enviar: a bolha aparece NA HORA com reloginho, o campo limpa
   e ele ja pode digitar a proxima. Servidor/Meta confirmam depois:
   reloginho vira tick; se falhar, bolha vermelha com Tentar de novo
   (mesmo idLocal, sem duplicar no historico). Os envios da mesma
   conversa vao em fila por tras, pra ordem nao trocar, sem travar
   a tela. O polling de 3s reconhece a bolha pelo idLocal. */
var enviosOtistas={},filaEnvioPorTelefone={},contadorEnvioLocal=0;
function novoIdLocalEnvio(){contadorEnvioLocal++;return 'env'+Date.now().toString(36)+contadorEnvioLocal.toString(36)+Math.random().toString(36).slice(2,8)}
function elementoBolhaOtista(id){return document.querySelector('#msgs .balao[data-otimista="'+id+'"]')}
function aplicarAtributosBolhaOtista(el,entrada){
if(!el||!entrada)return;
el.setAttribute('data-id-local',entrada.id);
el.setAttribute('data-ts',String(Number(entrada.m.ts)||0));
if(entrada.m.wamid&&entrada.m.status!=='failed'){
el.setAttribute('data-wamid',entrada.m.wamid);
el.setAttribute('data-reacao',entrada.m.reacaoOperador||'');
el.setAttribute('data-encaminhavel','1');
}else{el.removeAttribute('data-wamid');el.removeAttribute('data-encaminhavel')}}
function pintarBolhaOtista(entrada){
var el=elementoBolhaOtista(entrada.id)||document.querySelector('#msgs .balao[data-id-local="'+entrada.id+'"]');
if(!el)return;
el.className='balao eu'+(entrada.m.status==='sending'?' enviando':'');
aplicarAtributosBolhaOtista(el,entrada);
el.innerHTML=conteudoBalao(entrada.m)}
function criarBolhaOtista(telefone,m,pedido){
var entrada={id:m.idLocal,telefone:telefone,m:m,pedido:pedido,estado:'enviando'};
enviosOtistas[m.idLocal]=entrada;
if(typeof atual!=='undefined'&&atual===telefone){
var caixa=document.getElementById('msgs');
if(caixa){var el=document.createElement('div');el.className='balao eu enviando';
el.setAttribute('data-otimista',m.idLocal);el.setAttribute('data-id-local',m.idLocal);aplicarAtributosBolhaOtista(el,entrada);
el.innerHTML=conteudoBalao(m);caixa.appendChild(el);descerProFim(caixa)}}
return entrada}
function enfileirarEnvio(telefone,tarefa){
var anterior=filaEnvioPorTelefone[telefone]||Promise.resolve();
var atualFila=anterior.then(tarefa,tarefa);
filaEnvioPorTelefone[telefone]=atualFila.catch(function(){});
return atualFila}
async function executarEnvioOtista(entrada){
entrada.estado='enviando';entrada.m.status='sending';entrada.m.erroStatus=null;pintarBolhaOtista(entrada);
try{
var ctrlEnvio=('AbortController' in window)?new AbortController():null;
var timerEnvio=ctrlEnvio?setTimeout(function(){ctrlEnvio.abort()},30000):null;
var r;
try{r=await fetch(entrada.pedido.url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(entrada.pedido.corpo),signal:ctrlEnvio?ctrlEnvio.signal:undefined})}
catch(eFetch){
  if(eFetch&&eFetch.name==='AbortError')throw new Error('O envio demorou demais e pode ter chegado. Confere a conversa antes de tentar de novo, pra não duplicar.');
  throw eFetch;
}finally{if(timerEnvio)clearTimeout(timerEnvio)}
var d=await r.json().catch(function(){return{}});
if(!r.ok||d.erro||d.ok===false)throw new Error(d.erro||('O servidor respondeu erro '+r.status+'. Tenta de novo.'));
entrada.estado='confirmada';
entrada.m.status=d.status||'sent';entrada.m.wamid=d.wamid||entrada.m.wamid||null;
if(d.ts)entrada.m.ts=d.ts;
if(d.texto)entrada.m.texto=d.texto;
if(d.modeloInfo)entrada.m.modeloInfo=d.modeloInfo;
pintarBolhaOtista(entrada);
try{carregarLista()}catch(e){}
return true;
}catch(e){
entrada.estado='falhou';entrada.m.status='failed';entrada.m.erroStatus=e.message;
pintarBolhaOtista(entrada);
var elServidor=document.querySelector('#msgs .balao[data-id-local="'+entrada.id+'"]:not([data-otimista])');
if(elServidor&&!elServidor.querySelector('.btnTentarDeNovo')){
var btn=document.createElement('button');btn.type='button';btn.className='btnTentarDeNovo';
btn.textContent='↻ Tentar de novo';
btn.onclick=(function(id){return function(){tentarDeNovoEnvio(id)}})(entrada.id);
elServidor.appendChild(btn)}
avisoEmbaixo(e.message);return false}}
function tentarDeNovoEnvio(id){
var msgsAtuais=(typeof historicoCarregado!=='undefined'&&historicoCarregado&&historicoCarregado.mensagens)||[];
var msgServidor=msgsAtuais.find(function(x){return x.idLocal===id});
if(msgServidor&&['sent','delivered','read'].indexOf(msgServidor.status)!==-1){
delete enviosOtistas[id];
var elDup=elementoBolhaOtista(id);if(elDup)elDup.remove();
avisoEmbaixo('Essa mensagem já entregou. Não vou mandar de novo.');
if(atual)abrir(atual,false);return}
var entrada=enviosOtistas[id];
if(!entrada){
  // Apos recarregar a pagina a fila em memoria some: reconstroi o pedido
  // da propria mensagem falhada (texto ja assinado nao assina de novo;
  // modelo usa nome/idioma/variaveis guardados no modeloInfo).
  var tel=(typeof atual!=='undefined'&&atual)?atual:'';
  var msgs=(typeof historicoCarregado!=='undefined'&&historicoCarregado&&historicoCarregado.mensagens)||[];
  var m=msgs.find(function(x){return x.idLocal===id});
  if(!tel||!m){avisoEmbaixo('Não achei essa mensagem pra tentar de novo. Atualiza a conversa.');return}
  var pedido=null;
  if(m.tipo==='template'&&m.modeloInfo&&m.modeloInfo.nome)
    pedido={url:'/api/modelo',corpo:{telefone:tel,modelo:m.modeloInfo.nome,idioma:m.modeloInfo.idioma||undefined,variaveis:m.modeloInfo.variaveis||{},idLocal:id}};
  else if(m.texto)
    pedido={url:'/api/enviar',corpo:{telefone:tel,texto:m.texto,idLocal:id}};
  if(!pedido){avisoEmbaixo('Essa mensagem não dá pra reenviar daqui. Manda de novo pelo campo de mensagem.');return}
entrada=criarBolhaOtista(tel,Object.assign({},m,{status:'sending',erroStatus:null}),pedido);
  entrada.estado='falhou'; // criarBolhaOtista nasce 'enviando'; aqui e retry
}
if(entrada.estado==='enviando'||entrada.estado==='enfileirada')return;
entrada.estado='enfileirada'; // trava ja no toque: segundo toque nao enfileira outro
enfileirarEnvio(entrada.telefone,function(){return executarEnvioOtista(entrada)})}
function reaplicarBolhasOtistas(tel,mensagensServidor){
var caixa=document.getElementById('msgs');if(!caixa)return;
Object.keys(enviosOtistas).forEach(function(id){
var entrada=enviosOtistas[id];if(entrada.telefone!==tel)return;
var msgServidor=(mensagensServidor||[]).find(function(m){
return m.idLocal===id||(entrada.m.wamid&&m.wamid===entrada.m.wamid)});
if(msgServidor){
var elOtista=elementoBolhaOtista(id);
if(['sent','delivered','read'].indexOf(msgServidor.status)!==-1){
/* Falhou aqui mas entregou no servidor: a bolha do servidor e a
   verdade; some a otimista e o retry nao existe mais. */
delete enviosOtistas[id];if(elOtista)elOtista.remove();return}
if(entrada.estado==='confirmada'){delete enviosOtistas[id];if(elOtista)elOtista.remove();return}
if(msgServidor.status==='failed'&&elOtista){
/* Servidor ja desenhou a falhada com Tentar de novo: nao duplica. */
elOtista.remove();return}
return}
if(!elementoBolhaOtista(id)){
var el=document.createElement('div');
el.className='balao eu'+(entrada.m.status==='sending'?' enviando':'');
el.setAttribute('data-otimista',id);el.setAttribute('data-id-local',id);aplicarAtributosBolhaOtista(el,entrada);
el.innerHTML=conteudoBalao(entrada.m);caixa.appendChild(el)}})}
function enviar(){if(typeof conversaCarregando!=='undefined'&&conversaCarregando)return avisoEmbaixo('Espera a conversa carregar pra enviar.');
if(conversaAtualFechadaComposer())return avisoEmbaixo('Conversa fechada: reabre pra responder.');
const telefoneBruto=(typeof atual!=='undefined'&&atual)?atual:document.getElementById('telefone').value.trim();
const telefone=String(telefoneBruto||'').replace(/\\D/g,''),campo=document.getElementById('texto'),texto=campo.value.trim();
if(!telefone||telefone.length<10||telefone.length>15)return avisoEmbaixo('Abre uma conversa primeiro.');
if(!texto)return avisoEmbaixo('Escreve a mensagem primeiro.');
if(texto.length>4096)return avisoEmbaixo('Mensagem muito longa (máximo 4096 letras). Encurta ou manda em duas.');
campo.value='';delete rascunhosComposer[telefone];salvarRascunhosComposer();atualizarComposer();fecharEmojis();campo.focus();
const idLocal=novoIdLocalEnvio();
const entrada=criarBolhaOtista(telefone,{de:'eu',texto:texto,ts:Date.now(),status:'sending',idLocal:idLocal},
{url:'/api/enviar',corpo:{telefone:telefone,texto:texto,idLocal:idLocal}});
enfileirarEnvio(telefone,function(){return executarEnvioOtista(entrada)})}
var avisoEmbaixoTimer=null;
function avisoEmbaixo(msg){
  var el=document.getElementById('avisoEmbaixoPainel');
  if(!el){el=document.createElement('div');el.id='avisoEmbaixoPainel';el.setAttribute('role','alert');document.body.appendChild(el)}
  el.textContent=msg;el.style.opacity='1';
  if(avisoEmbaixoTimer)clearTimeout(avisoEmbaixoTimer);
  const duracao=2000;
  avisoEmbaixoTimer=setTimeout(function(){el.style.opacity='0';
    avisoEmbaixoTimer=setTimeout(function(){if(el.parentNode)el.remove()},360)},duracao);
}
let modeloEnviandoAgora=false;
async function enviarModelo(){const telefone=String(((typeof atual!=='undefined'&&atual)?atual:document.getElementById('telefone').value.trim())||'').replace(/\D/g,'');
if(modeloEnviandoAgora)return;
if(typeof conversaCarregando!=='undefined'&&conversaCarregando)return avisoEmbaixo('Espera a conversa carregar pra enviar o modelo.');
if(!telefone||telefone.length<10||telefone.length>15)return avisoEmbaixo('Abre uma conversa primeiro.');
if(typeof conversaAtualFechadaComposer==='function'&&conversaAtualFechadaComposer())return avisoEmbaixo('Conversa fechada: reabre pra enviar modelo.');
if(!modeloEscolhido)return avisoEmbaixo('Escolhe o modelo primeiro.');
if(modeloObj&&modeloObj.naoSuportado)return alert(modeloObj.naoSuportado);
if(subindoMidiaModelo)return alert('Espera a foto terminar de subir e envia de novo.');
const valores=coletarValoresModelo('varModelo');
if(modeloObj){const faltando=faltandoModelo(modeloObj,valores);
if(faltando.length){renderizarVariaveisModelo();
return alert('Falta preencher: '+faltando.map(function(v){return v.rotulo}).join(', ')+'. O campo está logo acima da caixa de digitar.')}}
const previa=modeloObj?textoPreviaModelo(modeloObj,valores):'';
const nomeModelo=modeloEscolhido,idiomaModelo=modeloObj?modeloObj.idioma:undefined;
const idLocal=novoIdLocalEnvio();
const entrada=criarBolhaOtista(telefone,
{de:'eu',tipo:'template',texto:'[modelo: '+nomeModelo+'] '+previa,
modeloInfo:{nome:nomeModelo,texto:previa,botoes:[],cabecalho:null,idioma:idiomaModelo||null,variaveis:valores},
ts:Date.now(),status:'sending',idLocal:idLocal},
{url:'/api/modelo',corpo:{telefone:telefone,modelo:nomeModelo,idioma:idiomaModelo,variaveis:valores,idLocal:idLocal}});
modeloEnviandoAgora=true;
const btnEnvModelo=document.getElementById('btnEnviarModelo');
if(btnEnvModelo){btnEnvModelo.disabled=true;btnEnvModelo.textContent='Enviando modelo...'}
try{
const confirmou=await enfileirarEnvio(telefone,function(){return executarEnvioOtista(entrada)});
// So fecha depois que o servidor confirma; se falhar, a caixa continua
// aberta com tudo preenchido pra corrigir e tentar de novo.
if(confirmou&&atual===telefone&&modeloEscolhido===nomeModelo)fecharAreaModelo();
}catch(e){/* executarEnvioOtista ja avisou; mantem preenchido */}
finally{modeloEnviandoAgora=false;
if(btnEnvModelo){btnEnvModelo.disabled=false;btnEnvModelo.textContent='Enviar modelo'}}}
/* Enviou o modelo: a area do modelo (variaveis, previa, foto) fecha
   sozinha e volta ao composer normal. Se falhar, continua aberta com o
   erro na tela pra corrigir e tentar de novo. */
function fecharAreaModelo(){
try{if(typeof removerMidiaModelo==='function')removerMidiaModelo('varModelo')}catch(e){}
modeloEscolhido='';modeloObj=null;
const btnModelo=document.getElementById('modeloBtn');if(btnModelo)btnModelo.textContent='Modelo ▾';
const lista=document.getElementById('listaModelos');if(lista)lista.classList.remove('aberta');
try{esconderPrevia()}catch(e){}
const caixa=document.getElementById('caixaVariaveisModelo');
if(caixa){caixa.style.display='none';caixa.innerHTML=''}}
async function enviarArquivo(input){const arq=input.files[0];input.value='';if(!arq)return;
const btn=document.getElementById('btnAnexar');
if(btn&&(btn.disabled||btn.dataset.enviandoAnexo))return;
if(typeof conversaCarregando!=='undefined'&&conversaCarregando)return avisoEmbaixo('Espera a conversa carregar pra anexar.');
if(conversaAtualFechadaComposer())return avisoEmbaixo('Conversa fechada: reabre pra anexar.');
const telefone=document.getElementById('telefone').value.trim();if(!telefone)return alert('Abre uma conversa primeiro');
const legenda=document.getElementById('texto').value.trim();
if(!confirm('Enviar "'+arq.name+'" pra '+telefone+'?'+(legenda?'\\nLegenda: '+legenda:'')))return;
btn.dataset.enviandoAnexo='1';btn.disabled=true;btn.classList.add('enviando');btn.title='Enviando anexo...';btn.setAttribute('aria-label','Enviando anexo');
const chaveMidia=telefone+'|arquivo|'+arq.name+'|'+arq.size+'|'+(arq.lastModified||0)+'|'+legenda;
window.__idLocalMidiaPendente=window.__idLocalMidiaPendente||{};
if(!window.__idLocalMidiaPendente[chaveMidia])window.__idLocalMidiaPendente[chaveMidia]='mid'+Date.now().toString(36)+Math.random().toString(36).slice(2,10);
const idLocalMidia=window.__idLocalMidiaPendente[chaveMidia];
try{const url='/api/arquivo?telefone='+encodeURIComponent(telefone)+'&nome='+encodeURIComponent(arq.name)+'&legenda='+encodeURIComponent(legenda)+'&idLocal='+encodeURIComponent(idLocalMidia);
const d=await(await fetch(url,{method:'POST',headers:{'Content-Type':arq.type||'application/octet-stream'},body:arq})).json();
if(d.erro)avisoEmbaixo(d.erro);
else if(typeof atual!=='undefined'&&atual===telefone){delete window.__idLocalMidiaPendente[chaveMidia];
/* So limpa a legenda se ela ainda e o texto da tela; rascunho novo fica. */
const campoAnexo=document.getElementById('texto');
if(campoAnexo&&campoAnexo.value.trim()===legenda){campoAnexo.value='';delete rascunhosComposer[telefone];salvarRascunhosComposer();atualizarComposer()}
abrir(telefone,false);carregarLista()}
else{
/* Trocou de conversa durante o upload: conclui na origem sem puxar
   a tela de volta nem apagar o rascunho da conversa aberta. */
if(String(rascunhosComposer[telefone]||'').trim()===legenda){delete rascunhosComposer[telefone];salvarRascunhosComposer()}
delete window.__idLocalMidiaPendente[chaveMidia];carregarLista()}}catch(e){avisoEmbaixo(e.message)}
delete btn.dataset.enviandoAnexo;btn.classList.remove('enviando');btn.title='Anexar';btn.setAttribute('aria-label','Anexar arquivo');liberarBotaoComposer(btn)}
let gravador=null,pedacos=[],fluxoMic=null,inicioGravacao=0,relogio=null,abrindoMic=false,encerrandoGravacao=false;
async function alternarGravacao(){const btn=document.getElementById('btnGravar');
if(gravador&&gravador.state==='recording'){if(!encerrandoGravacao){encerrandoGravacao=true;gravador.stop()}return}
if(abrindoMic||encerrandoGravacao)return; // toque duplo: um microfone so
if(typeof conversaCarregando!=='undefined'&&conversaCarregando)return avisoEmbaixo('Espera a conversa carregar pra gravar.');
if(conversaAtualFechadaComposer())return avisoEmbaixo('Conversa fechada: reabre pra gravar áudio.');
const telefone=document.getElementById('telefone').value.trim();if(!telefone)return avisoEmbaixo('Abre uma conversa primeiro.');
abrindoMic=true;btn.disabled=true;
try{fluxoMic=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1}})}
catch(e){abrindoMic=false;liberarBotaoComposer(btn);return alert('Não consegui usar o microfone. Libera a permissão no navegador e tenta de novo.')}
abrindoMic=false;liberarBotaoComposer(btn);
pedacos=[];
try{if(window.MediaRecorder&&MediaRecorder.isTypeSupported&&MediaRecorder.isTypeSupported('audio/ogg;codecs=opus'))
gravador=new MediaRecorder(fluxoMic,{mimeType:'audio/ogg;codecs=opus',audioBitsPerSecond:24000});
else if(window.OpusMediaRecorder)gravador=new OpusMediaRecorder(fluxoMic,{mimeType:'audio/ogg',audioBitsPerSecond:24000},{encoderWorkerFactory:function(){return new Worker('/encoderWorker.js?v=0.8.0')},OggOpusEncoderWasmPath:'/OggOpusEncoder.wasm?v=0.8.0'});
else{fluxoMic.getTracks().forEach(function(t){t.stop()});fluxoMic=null;return alert(window.__opusFalhou?'A biblioteca de gravação de áudio não carregou. Recarrega a página ou anexa o áudio pelo botão +.':'Seu navegador não gravou no formato do WhatsApp. Tenta no Chrome ou no Firefox, ou anexa o áudio pelo botão +.')}}
catch(e){fluxoMic.getTracks().forEach(function(t){t.stop()});fluxoMic=null;return alert('Erro ao começar a gravar: '+e.message)}
gravador.ondataavailable=function(e){if(e.data&&e.data.size)pedacos.push(e.data)};
gravador.onstop=async function(){encerrandoGravacao=true;clearInterval(relogio);btn.classList.remove('gravando');pintarComposer('enviandoAudio');document.getElementById('tempoGravacao').textContent='...';
fluxoMic.getTracks().forEach(function(t){t.stop()});
const blob=new Blob(pedacos,{type:'audio/ogg'});if(!blob.size){encerrandoGravacao=false;atualizarComposer();return alert('Áudio vazio, tenta gravar de novo')}
if(!confirm('Enviar esse áudio pra '+telefone+'?')){encerrandoGravacao=false;atualizarComposer();return}
btn.dataset.enviandoAudio='1';btn.disabled=true;btn.classList.add('enviandoAudio');pintarComposer('enviandoAudio');document.getElementById('tempoGravacao').textContent='Enviando';
const chaveAudio=telefone+'|audio|'+blob.size;
window.__idLocalMidiaPendente=window.__idLocalMidiaPendente||{};
if(!window.__idLocalMidiaPendente[chaveAudio])window.__idLocalMidiaPendente[chaveAudio]='aud'+Date.now().toString(36)+Math.random().toString(36).slice(2,10);
try{const d=await(await fetch('/api/audio?telefone='+encodeURIComponent(telefone)+'&idLocal='+encodeURIComponent(window.__idLocalMidiaPendente[chaveAudio]),{method:'POST',headers:{'Content-Type':'audio/ogg'},body:blob})).json();
if(d.erro)alert(d.erro);
else{delete window.__idLocalMidiaPendente[chaveAudio];if(typeof atual!=='undefined'&&atual===telefone){abrir(telefone,false);carregarLista()}else carregarLista()}}catch(e){alert(e.message)}
delete btn.dataset.enviandoAudio;btn.classList.remove('enviandoAudio');encerrandoGravacao=false;liberarBotaoComposer(btn);atualizarComposer()};
try{gravador.start()}catch(e){fluxoMic.getTracks().forEach(function(t){t.stop()});fluxoMic=null;gravador=null;return alert('Erro ao começar a gravar: '+e.message)}
inicioGravacao=Date.now();btn.classList.add('gravando');pintarComposer('gravando');document.getElementById('tempoGravacao').textContent='0:00';
relogio=setInterval(function(){const s=Math.floor((Date.now()-inicioGravacao)/1000);document.getElementById('tempoGravacao').textContent=Math.floor(s/60)+':'+String(s%60).padStart(2,'0');if(s>=120&&gravador&&gravador.state==='recording'&&!encerrandoGravacao){encerrandoGravacao=true;gravador.stop()}},500)}
function pintarSelect(id){const sel=document.getElementById(id);if(!sel)return;
if(sel.value!==''&&!isNaN(Number(sel.value))){const i=Number(sel.value);sel.style.background=CORES[i];sel.style.color=i===2?'#333':'#fff';sel.style.fontWeight='bold'}
else{sel.style.background='';sel.style.color='';sel.style.fontWeight=''}}
async function montarDestino(){const nomes=nomesEtiquetas(),lista=await(await fetch('/api/conversas',{cache:'no-store'})).json(),sel=document.getElementById('destinoDisparo'),valor=sel.value||'manual';
sel.innerHTML='<option value="manual">Números colados / lista salva</option>'+nomes.map(function(n,i){
const q=lista.filter(function(c){return cacheMapa[c.telefone]===i}).length;
return '<option value="'+i+'" style="background:'+CORES[i]+';color:'+(i===2?'#333':'#fff')+';font-weight:bold">🏷️ '+esc(n)+' ('+q+' conversas)</option>'}).join('');
sel.value=valor;pintarSelect('destinoDisparo');mudouDestino()}
function mudouDestino(){const destino=document.getElementById('destinoDisparo').value;pintarSelect('destinoDisparo');
const manual=destino==='manual';document.getElementById('parteManual').style.display=manual?'':'none';
document.getElementById('avisoDestino').textContent=manual?'Usa os números colados abaixo ou uma lista salva.':'Vai disparar só pra quem tá com a etiqueta "'+nomesEtiquetas()[Number(destino)]+'" na conversa. Os números colados são ignorados.'}
/* Disparo antigo aposentado (auditoria): o modal que disparava pelo
   navegador podia duplicar envio e nao respeitava opt-out. Tudo agora
   e pela tela Campanhas (servidor, pausa, relatorio). As listas salvas
   do disparo antigo NAO sao apagadas: continuam guardadas neste
   navegador e aparecem na tela Campanhas pra copiar os numeros. */
function abrirDisparo(){if(typeof mostrarTela==='function')mostrarTela('campanhas');else location.hash='#/campanhas'}
function fecharDisparo(){const m=document.getElementById('modal');if(m)m.style.display='none'}
function lerArquivo(input){const arq=input.files[0];if(!arq)return;const leitor=new FileReader();
leitor.onload=function(){const achados=String(leitor.result).match(/\\d[\\d\\s()\\-]{8,}\\d/g)||[];
document.getElementById('numeros').value=achados.join('\\n');
document.getElementById('progresso').textContent=achados.length+' números encontrados no arquivo.'};leitor.readAsText(arq)}
function pegarListas(){return lerLocal('listasDisparo','{}')}
function renderizarListasAntigasCampanha(){
  const cartao=document.getElementById('cartaoListasAntigas'),caixa=document.getElementById('listaListasAntigas');
  if(!cartao||!caixa)return;
  const listas=pegarListas(),nomes=Object.keys(listas);
  if(!nomes.length){cartao.style.display='none';return}
  cartao.style.display='';
  caixa.innerHTML=nomes.map(function(n){
    const qtd=String(listas[n].numeros||'').split('\\n').filter(Boolean).length;
    return '<div class="linhaLista" style="align-items:center"><span style="flex:1"><b>'+esc(n)+'</b> — '+qtd+' números</span>'
      +'<button class="botaoTela secundario" style="margin:0" onclick="copiarListaAntiga(this.dataset.nome)" data-nome="'+esc(n)+'">Copiar números</button></div>';
  }).join('');
}
async function copiarListaAntiga(nome){
  const lista=pegarListas()[nome];if(!lista)return;
  try{await navigator.clipboard.writeText(lista.numeros);alert('Números da lista "'+nome+'" copiados. Cola em Contatos (importar) ou onde precisar.')}
  catch(e){prompt('Copia os números da lista "'+nome+'":',lista.numeros)}
}
function atualizarSelectListas(){const listas=pegarListas(),nomes=Object.keys(listas);
document.getElementById('listasSalvas').innerHTML=nomes.length?nomes.map(function(n){return '<option value="'+esc(n)+'">'+esc(n)+' ('+listas[n].numeros.split('\\n').filter(Boolean).length+' números)</option>'}).join(''):'<option value="">Nenhuma lista salva</option>'}
function salvarLista(){const nome=document.getElementById('nomeLista').value.trim(),numeros=document.getElementById('numeros').value.trim();
if(!nome)return alert('Dá um nome pra lista');if(!numeros)return alert('Cola os números primeiro');
const listas=pegarListas();if(listas[nome]&&!confirm('Já existe uma lista com esse nome. Substituir?'))return;
listas[nome]={numeros:numeros,modelo:modeloDisparoEscolhido};localStorage.setItem('listasDisparo',JSON.stringify(listas));
atualizarSelectListas();document.getElementById('listasSalvas').value=nome;
document.getElementById('progresso').textContent='💾 Lista "'+nome+'" salva.'}
function carregarListaSalva(){const nome=document.getElementById('listasSalvas').value;if(!nome)return alert('Escolhe uma lista');
const lista=pegarListas()[nome];if(!lista)return;document.getElementById('numeros').value=lista.numeros;
if(lista.modelo){const i=modelosLista.findIndex(function(m){return m.nome===lista.modelo});if(i>=0)escolherModeloDisparo(i)}
document.getElementById('nomeLista').value=nome;document.getElementById('progresso').textContent='📋 Lista "'+nome+'" carregada.'}
function apagarListaSalva(){const nome=document.getElementById('listasSalvas').value;if(!nome)return alert('Escolhe uma lista');
if(!confirm('Apagar a lista "'+nome+'"?'))return;const listas=pegarListas();delete listas[nome];
localStorage.setItem('listasDisparo',JSON.stringify(listas));atualizarSelectListas()}
function validarTelefoneBRCliente(bruto){
let d=String(bruto==null?'':bruto).replace(/\\D/g,'');
if(!d)return{erro:'telefone vazio'};
if(d.startsWith('00'))d=d.slice(2);
if(d.length===10||d.length===11)d='55'+d;
if(d.length!==12&&d.length!==13)return{erro:'telefone com '+d.length+' dígitos (esperado DDD + número, com ou sem 55)'};
if(!d.startsWith('55'))return{erro:'DDI diferente de 55 (só números do Brasil)'};
const ddd=d.slice(2,4),assinante=d.slice(4);
if(!('11 12 13 14 15 16 17 18 19 21 22 24 27 28 31 32 33 34 35 37 38 41 42 43 44 45 46 47 48 49 51 53 54 55 61 62 63 64 65 66 67 68 69 71 73 74 75 77 79 81 82 83 84 85 86 87 88 89 91 92 93 94 95 96 97 98 99').split(' ').includes(ddd))return{erro:'DDD inválido ('+ddd+')'};
if(assinante.length===9&&assinante[0]!=='9')return{erro:'celular de 9 dígitos precisa começar com 9'};
if(assinante.length===8&&!/^[2-5]/.test(assinante))return{erro:'telefone fixo de 8 dígitos precisa começar de 2 a 5'};
return{telefone:d}}
function limparNumero(n){const v=validarTelefoneBRCliente(n);return v.telefone||''}
const esperar=ms=>new Promise(r=>setTimeout(r,ms));
async function disparar(){abrirDisparo();return alert('O disparo antigo foi aposentado. Usa a tela Campanhas — suas listas salvas estão lá pra copiar.');if(!modeloDisparoEscolhido)return alert('Escolhe o modelo');
if(modeloDisparoObj&&modeloDisparoObj.naoSuportado)return alert(modeloDisparoObj.naoSuportado);
if(subindoMidiaModelo)return alert('Espera a foto terminar de subir e dispara de novo.');
const valoresDisparo=coletarValoresModelo('varDisparo');
if(modeloDisparoObj){const faltandoD=faltandoModelo(modeloDisparoObj,valoresDisparo);
if(faltandoD.length){renderizarVariaveisDisparo();
return alert('Falta preencher: '+faltandoD.map(function(v){return v.rotulo}).join(', ')+'. O campo está no formulário do disparo.')}}
const modelo=modeloDisparoEscolhido,destino=document.getElementById('destinoDisparo').value;
let numeros=[],paraQuem='';
if(destino==='manual'){numeros=[...new Set(document.getElementById('numeros').value.split('\\n').map(limparNumero).filter(Boolean))];
paraQuem=numeros.length+' números';if(!numeros.length)return alert('Cola pelo menos um número válido')}
else{const idx=Number(destino),lista=await(await fetch('/api/conversas',{cache:'no-store'})).json();
numeros=lista.filter(function(c){return cacheMapa[c.telefone]===idx}).map(function(c){return c.telefone});
paraQuem=numeros.length+' conversas da etiqueta "'+nomesEtiquetas()[idx]+'"';
if(!numeros.length)return alert('Ninguém tá com essa etiqueta ainda. Abre uma conversa e etiqueta ela primeiro.')}
if(!confirm('Disparar o modelo "'+modelo+'" pra '+paraQuem+'?'))return;
const btn=document.getElementById('btnDisparar'),prog=document.getElementById('progresso');
btn.disabled=true;document.getElementById('barraFundo').style.display='block';
let ok=0;const falhas=[];
for(let i=0;i<numeros.length;i++){prog.textContent='Enviando '+(i+1)+' de '+numeros.length+'... ('+ok+' enviados)';
document.getElementById('barra').style.width=((i+1)/numeros.length*100)+'%';
try{const d=await(await fetch('/api/modelo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:numeros[i],modelo:modelo,idioma:modeloDisparoObj?modeloDisparoObj.idioma:undefined,variaveis:valoresDisparo,disparo:true})})).json();
if(d.erro)falhas.push(numeros[i]+': '+d.erro);else ok++}catch(e){falhas.push(numeros[i]+': '+e.message)}
if(i<numeros.length-1)await esperar(1000)}
prog.textContent='✅ Terminou: '+ok+' de '+numeros.length+' enviados.'+(falhas.length?'\\n\\n❌ Falharam '+falhas.length+':\\n'+falhas.slice(0,10).join('\\n'):'');
btn.disabled=false;carregarLista();montarDestino()}
function carregarFotoOperador(){const s=localStorage.getItem('fotoOperador_'+OPERADOR)||(OPERADOR==='Guaraci Mariano'?localStorage.getItem('fotoOperador'):null),el=document.getElementById('fotoOperador');if(s){el.style.backgroundImage='url('+s+')';el.textContent=''}else{el.style.backgroundImage='';el.textContent=OPERADOR.charAt(0)}}
function trocarFotoOperador(input){const arq=input.files[0];input.value='';if(!arq)return;const leitor=new FileReader();leitor.onload=function(){const img=new Image();img.onload=function(){const tela=document.createElement('canvas');tela.width=200;tela.height=200;const lado=Math.min(img.width,img.height);tela.getContext('2d').drawImage(img,(img.width-lado)/2,(img.height-lado)/2,lado,lado,0,0,200,200);localStorage.setItem('fotoOperador_'+OPERADOR,tela.toDataURL('image/jpeg',0.85));carregarFotoOperador()};img.src=leitor.result};leitor.readAsDataURL(arq)}
montarFiltro();iniciarComposer();carregarEtiquetasBanco();carregarModelos();carregarLista();carregarQualidade();carregarFotoOperador();carregarFechadasBanco();carregarArquivadasBanco();
setInterval(function(){if(!document.hidden)carregarQualidade()},5*60*1000);
const telUrl=new URLSearchParams(window.location.search).get('tel');
if(telUrl)abrir(telUrl);
else{try{const telSessao=sessionStorage.getItem('conversaAbertaPainel');
/* Offline/reload nao perde a conversa aberta (nem o rascunho dela). */
if(telSessao){const campoSessao=document.getElementById('texto');if(campoSessao)campoSessao.value=rascunhosComposer[telSessao]||'';abrir(telSessao)}}catch(e){}}
if('serviceWorker' in navigator)navigator.serviceWorker.addEventListener('message',function(evento){
const dadosPush=evento.data||{};
if(dadosPush.tipo!=='abrir-conversa-push')return;
let telPush=String(dadosPush.telefone||'').replace(/\D/g,'');
if(!telPush&&dadosPush.url){try{telPush=new URLSearchParams(String(dadosPush.url).split('?')[1]||'').get('tel')||''}catch(e){}}
if(typeof mostrarTela==='function')mostrarTela('atendimento');
if(telPush)abrir(telPush)});
window.addEventListener('offline',function(){avisoEmbaixo('Sem internet agora. A conversa continua aberta aqui — quando voltar, atualiza sozinha.')});
/* Pagina velha no PWA: avisa e so atualiza se ele tocar (sem recarga automatica). */
const VERSAO_TELA_PAINEL='${VERSAO_PAINEL}';
let avisoVersaoMostrado=false;
async function verificarVersaoPainel(){
if(avisoVersaoMostrado||document.hidden)return;
try{const d=await(await fetch('/api/versao',{cache:'no-store'})).json();
if(d&&d.versao&&d.versao!==VERSAO_TELA_PAINEL){
avisoVersaoMostrado=true;
let el=document.getElementById('avisoVersaoNova');
if(!el){el=document.createElement('div');el.id='avisoVersaoNova';el.setAttribute('role','status');
el.style.cssText='position:fixed;left:50%;transform:translateX(-50%);bottom:calc(84px + env(safe-area-inset-bottom));z-index:100001;background:#4a0d10;color:#fff;font-weight:600;font-size:13.5px;padding:10px 14px;border-radius:999px;box-shadow:0 10px 32px rgba(11,20,26,.35);display:flex;gap:10px;align-items:center;max-width:calc(100vw - 24px)';
el.innerHTML='<span>Versão nova do painel disponível.</span>';
const btn=document.createElement('button');btn.type='button';btn.textContent='Atualizar agora';
btn.style.cssText='background:#dc2626;color:#fff;border:0;border-radius:999px;padding:8px 14px;font-weight:700;cursor:pointer;flex-shrink:0';
btn.onclick=function(){location.reload()};
const fechar=document.createElement('button');fechar.type='button';fechar.textContent='Depois';fechar.setAttribute('aria-label','Deixar pra depois');
fechar.style.cssText='background:transparent;color:#f3d9db;border:0;font-weight:600;cursor:pointer;flex-shrink:0';
fechar.onclick=function(){el.remove()};
el.appendChild(btn);el.appendChild(fechar);document.body.appendChild(el)}
}}catch(e){}}
setTimeout(verificarVersaoPainel,4000);
setInterval(verificarVersaoPainel,5*60*1000);
document.addEventListener('visibilitychange',function(){if(!document.hidden)verificarVersaoPainel()});
window.addEventListener('online',function(){carregarLista();carregarArquivadasBanco(true);carregarFechadasBanco(true);if(atual)abrir(atual,false)});
let ciclosRelogio=0;
function atualizarRelogio(){const a=new Date();
const relogioEl=document.getElementById('relogioDigital');
if(relogioEl&&relogioEl.offsetParent!==null)
relogioEl.textContent=String(a.getHours()).padStart(2,'0')+':'+String(a.getMinutes()).padStart(2,'0')+':'+String(a.getSeconds()).padStart(2,'0');
if(typeof atualizarTimerMobile==='function')atualizarTimerMobile();
// Varreduras de prazo/sirene a cada 5s, nao a cada segundo.
if(++ciclosRelogio%5===0){atualizarPrazos();verificarSirene()}}
atualizarRelogio();setInterval(function(){if(!document.hidden)atualizarRelogio()},1000);
let ciclosPollingOculto=0;
setInterval(function(){
if(document.hidden){
// Aba oculta: lista a cada ~15s so pra notificacao no PC nao morrer;
// conversa aberta nao recarrega escondida.
if(++ciclosPollingOculto%5===0)carregarLista();
return}
ciclosPollingOculto=0;
carregarLista();if(atual)abrir(atual,false)},3000);
setInterval(function(){if(!document.hidden){carregarArquivadasBanco();carregarFechadasBanco()}},15000);
document.addEventListener('visibilitychange',function(){if(!document.hidden){carregarLista();carregarArquivadasBanco(true);carregarFechadasBanco(true);if(atual)abrir(atual,false)}});
document.getElementById('lista').addEventListener('scroll',function(){const el=document.getElementById('lista');if(el.scrollTop+el.clientHeight>el.scrollHeight-400&&limiteLista<totalFiltrada)mostrarMaisLista()});
document.getElementById('lista').addEventListener('keydown',function(e){const item=e.target&&e.target.closest?e.target.closest('.item[data-telefone]'):null;if(item&&(e.key==='Enter'||e.key===' ')){e.preventDefault();abrir(item.dataset.telefone)}});
/* ===== Aplicativo instalável (PWA) ===== */
function fecharChatVisual(){
desativarSetaDescer('msgs');fecharSeletorReacao();
seqAberturaConversa++;if(conversaCarregando){conversaCarregando='';travarComposerCarregando(false)}
try{const campoVolta=document.getElementById('texto');if(atual&&campoVolta){rascunhosComposer[atual]=campoVolta.value;salvarRascunhosComposer()}sessionStorage.removeItem('conversaAbertaPainel')}catch(e){}
document.body.classList.remove('chat-aberto');document.body.classList.add('sem-conversa');try{atualizarAbinhas()}catch(e){}}
function voltarParaLista(){
/* Voltar do celular e o botao da tela usam a MESMA pilha: se a conversa
   entrou no historico, volta por ele (sem prender no hash). */
if(history.state&&history.state.conversa){history.back();return}
fecharChatVisual()}
window.addEventListener('popstate',function(e){
const estado=e.state||{};
if(estado.conversa){
window.__voltandoHistorico=true;
try{if(typeof mostrarTela==='function')mostrarTela('atendimento');abrir(estado.conversa)}finally{window.__voltandoHistorico=false}
return}
if(document.body.classList.contains('chat-aberto'))fecharChatVisual();
if(typeof mostrarTela==='function')mostrarTela(telaDoHash())});
let promptInstalarApp=null;
window.addEventListener('beforeinstallprompt',function(e){e.preventDefault();promptInstalarApp=e;const b=document.getElementById('btnInstalarApp');if(b)b.style.display='block'});
window.addEventListener('appinstalled',function(){promptInstalarApp=null;const b=document.getElementById('btnInstalarApp');if(b)b.style.display='none'});
async function instalarApp(){if(!promptInstalarApp)return;promptInstalarApp.prompt();try{await promptInstalarApp.userChoice}catch(e){}promptInstalarApp=null;const b=document.getElementById('btnInstalarApp');if(b)b.style.display='none'}
if('serviceWorker' in navigator&&window.isSecureContext){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js',{scope:'/'}).catch(function(){})})}

/* ===== Notificações push ===== */
function pushSuportado(){return 'serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window}
function appInstalado(){return window.matchMedia('(display-mode: standalone)').matches||window.navigator.standalone===true}
function ehIOS(){return /iphone|ipad|ipod/i.test(navigator.userAgent)}
function chaveParaBytes(b64){const p='='.repeat((4-b64.length%4)%4);const b=(b64+p).replace(/-/g,'+').replace(/_/g,'/');const r=atob(b);const a=new Uint8Array(r.length);for(let i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a}
async function registroSW(){return navigator.serviceWorker.register('/sw.js',{scope:'/'})}
async function inscricaoAtual(){if(!pushSuportado())return null;const reg=await navigator.serviceWorker.getRegistration('/');if(!reg)return null;return reg.pushManager.getSubscription()}
function chaveInscricaoPush(sub){
  try{
    const chave=sub&&sub.options&&sub.options.applicationServerKey;
    if(!chave)return '';
    const bytes=new Uint8Array(chave);let bin='';
    bytes.forEach(function(x){bin+=String.fromCharCode(x)});
    return btoa(bin).replace(/\\+/g,'-').replace(/\\\//g,'_').replace(/=+$/,'');
  }catch(e){return ''}
}
/* "Ativado" de verdade: permissao + inscricao local com a chave ATUAL
   do servidor + inscricao conferida no servidor. Quebrou qualquer elo,
   repara sozinho (reinscreve/salva) ou devolve false pro sininho voltar. */
let pushVerificacaoAndamento = null;
/* Quem desativou neste aparelho NAO e reinscrito pela verificacao:
   a escolha fica guardada e so o toque em Ativar limpa. */
function pushDesativadoNesteAparelho(){try{return localStorage.getItem('pushDesativadoNesteAparelho')==='1'}catch(e){return false}}
function marcarPushDesativado(v){try{if(v)localStorage.setItem('pushDesativadoNesteAparelho','1');else localStorage.removeItem('pushDesativadoNesteAparelho')}catch(e){}}
let pushVerificacaoCache = { em: 0, resultado: null };
function verificarPushAtivado(forcar) {
  if (pushVerificacaoAndamento) {
    return forcar
      ? pushVerificacaoAndamento.then(function() { return verificarPushAtivado(true); })
      : pushVerificacaoAndamento;
  }
  if (!forcar && pushVerificacaoCache.resultado !== null &&
      Date.now() - pushVerificacaoCache.em < 30000)
    return Promise.resolve(pushVerificacaoCache.resultado);
  const promessa = verificarPushAtivadoReal().then(function(resultado) {
    pushVerificacaoCache = { em: Date.now(), resultado: resultado };
    return resultado;
  });
  pushVerificacaoAndamento = promessa;
  const limpar = function() { if (pushVerificacaoAndamento === promessa) pushVerificacaoAndamento = null; };
  promessa.then(limpar, limpar);
  return promessa;
}
async function verificarPushAtivadoReal(){
  try{
    if(pushDesativadoNesteAparelho())return false;
    if(!pushSuportado()||Notification.permission!=='granted')return false;
    const reg=await registroSW();
    let sub=await reg.pushManager.getSubscription();
    const resp=await fetch('/api/push/chave-publica',{cache:'no-store'});
    const dados=await resp.json().catch(function(){return{}});
    if(!resp.ok||!dados.chavePublica)return false;
    let tinhaInscricao=!!sub;
    if(sub&&chaveInscricaoPush(sub)!==dados.chavePublica){
      await fetch('/api/push/desinscrever',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({endpoint:sub.endpoint})}).catch(function(){});
      await sub.unsubscribe().catch(function(){});
      sub=null;
    }
    if(!sub&&!tinhaInscricao)return false; // verificar nao inscreve quem nao ativou/desativou
    if(!sub)sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:chaveParaBytes(dados.chavePublica)});
    const estado=await fetch('/api/push/estado?endpoint='+encodeURIComponent(sub.endpoint),{cache:'no-store'});
    const dEstado=await estado.json().catch(function(){return{}});
    if(!estado.ok||!dEstado.inscrito||dEstado.chavePublica!==dados.chavePublica){
      await salvarInscricao(sub.toJSON());
      const conf=await fetch('/api/push/estado?endpoint='+encodeURIComponent(sub.endpoint),{cache:'no-store'});
      const dConf=await conf.json().catch(function(){return{}});
      if(!conf.ok||!dConf.inscrito)return false;
    }
    try{localStorage.setItem('pushAtivadoNesteAparelho','1')}catch(e){}
    return true;
  }catch(e){return false}
}
async function atualizarBotaoNotificacoes(forcar){
  const b=document.getElementById('btnNotificacoes'),t=document.getElementById('btnTestarNotificacao');
  if(!b)return;
  if(!pushSuportado()){b.textContent='🔔 Notificações: instale o app primeiro';if(t)t.style.display='none';return}
  if(Notification.permission==='denied'){b.textContent='🔔 Notificações bloqueadas';if(t)t.style.display='none';return}
  const ativado=await verificarPushAtivado(forcar);
  if(ativado){b.textContent='🔔 Notificações ativadas (tocar p/ desativar)';if(t)t.style.display='block'}
  else{b.textContent='🔔 Ativar notificações';if(t)t.style.display='none'}
}
async function salvarInscricao(sub){
  const r=await fetch('/api/push/inscrever',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(sub)});
  if(!r.ok)throw new Error('servidor recusou a inscrição');
}
async function alternarNotificacoes(){
  try{
    if(!pushSuportado()){
      alert(ehIOS()&&!appInstalado()
        ?'No iPhone, a notificação só funciona com o painel instalado: toque em Compartilhar → Adicionar à Tela de Início, abra pelo ícone Painel Guaraci e ative aqui.'
        :'Este navegador não suporta notificações push. Use o aplicativo instalado ou o Chrome.');
      return;
    }
    if(Notification.permission==='denied'){
      alert('As notificações estão bloqueadas para o painel. Libere nas configurações do celular (Notificações → Painel Guaraci) e tente de novo.');
      return;
    }
    const atual=await inscricaoAtual();
    if(Notification.permission==='granted'&&atual&&await verificarPushAtivado()){
      marcarPushDesativado(true);
      pushVerificacaoCache={em:Date.now(),resultado:false};
      try{localStorage.removeItem('pushAtivadoNesteAparelho')}catch(e){}
      await fetch('/api/push/desinscrever',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({endpoint:atual.endpoint})}).catch(function(){});
      await atual.unsubscribe().catch(function(){});
      const bDes=document.getElementById('btnNotificacoes');if(bDes)bDes.textContent='🔔 Ativar notificações';
      const tDes=document.getElementById('btnTestarNotificacao');if(tDes)tDes.style.display='none';
      atualizarSinoCelular(true);
      alert('Notificações desativadas neste aparelho.');
      return;
    }
    const permissao=await Notification.requestPermission();
    if(permissao!=='granted'){await atualizarBotaoNotificacoes();return}
    marcarPushDesativado(false);pushVerificacaoCache={em:0,resultado:null};
    const reg=await registroSW();
    await navigator.serviceWorker.ready;
    const resp=await fetch('/api/push/chave-publica');
    const dados=await resp.json();
    if(!dados.chavePublica)throw new Error('sem chave do servidor');
    let sub=await reg.pushManager.getSubscription();
    if(sub&&chaveInscricaoPush(sub)!==dados.chavePublica){await sub.unsubscribe().catch(function(){});sub=null}
    if(!sub)sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:chaveParaBytes(dados.chavePublica)});
    await salvarInscricao(sub.toJSON());
    await atualizarBotaoNotificacoes();
    await testarNotificacao();
  }catch(e){alert('Não consegui ativar as notificações: '+e.message)}
}
/* Sininho do celular: como Configuracoes some no mobile, o sininho no
   topo da lista ativa o push neste aparelho. Some pra sempre depois de
   ativado (permissao dada + inscricao ativa); desktop nunca ve. */
let sinoCelularAndamento=null;
function atualizarSinoCelular(forcar){
  if(sinoCelularAndamento&&!forcar)return sinoCelularAndamento;
  const promessa=(async function(){
    const linha=document.getElementById('linhaSinoCelular');
    if(!linha)return;
    if(typeof ehCelularPainel==='function'?!ehCelularPainel():window.innerWidth>768){linha.classList.remove('mostrar');return}
    const ativado=await verificarPushAtivado(forcar);
    linha.classList.toggle('mostrar',!ativado);
  })();
  sinoCelularAndamento=promessa;
  const limparSino=function(){if(sinoCelularAndamento===promessa)sinoCelularAndamento=null};
  promessa.then(limparSino,limparSino);
  return promessa;
}
async function ativarNotificacoesCelular(){
  try{
    if(!pushSuportado()){
      alert(ehIOS()&&!appInstalado()
        ?'Pra receber notificação no iPhone, instale o painel: toque em Compartilhar → Adicionar à Tela de Início, abra pelo ícone Painel Guaraci e toque no sininho de novo.'
        :'Este navegador não suporta notificações push. Abra o painel pelo aplicativo instalado ou pelo Chrome e toque no sininho de novo.');
      return;
    }
    if(Notification.permission==='denied'){
      alert('As notificações estão bloqueadas para o painel. Libere nas configurações do celular (Notificações → Painel Guaraci) e toque no sininho de novo.');
      return;
    }
    const permissao=await Notification.requestPermission();
    if(permissao!=='granted'){await atualizarSinoCelular();return}
    marcarPushDesativado(false);pushVerificacaoCache={em:0,resultado:null};
    const reg=await registroSW();
    await navigator.serviceWorker.ready;
    const resp=await fetch('/api/push/chave-publica');
    const dados=await resp.json();
    if(!dados.chavePublica)throw new Error('sem chave do servidor');
    let sub=await reg.pushManager.getSubscription();
    if(sub&&chaveInscricaoPush(sub)!==dados.chavePublica){await sub.unsubscribe().catch(function(){});sub=null}
    if(!sub)sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:chaveParaBytes(dados.chavePublica)});
    await salvarInscricao(sub.toJSON());
    try{localStorage.setItem('pushAtivadoNesteAparelho','1')}catch(e){}
    await atualizarSinoCelular(true);
    await atualizarBotaoNotificacoes(true);
    await testarNotificacao();
  }catch(e){alert('Não consegui ativar as notificações: '+e.message)}
}
let larguraSinoCelular=window.innerWidth,timerResizeSinoCelular=null;
window.addEventListener('resize',function(){
  if(window.innerWidth===larguraSinoCelular)return;
  larguraSinoCelular=window.innerWidth;
  if(timerResizeSinoCelular)clearTimeout(timerResizeSinoCelular);
  timerResizeSinoCelular=setTimeout(function(){timerResizeSinoCelular=null;atualizarSinoCelular()},300);
});
async function testarNotificacao(){
  try{
    const sub=await inscricaoAtual().catch(function(){return null});
    if(!sub){alert('Este aparelho ainda não está inscrito. Ativa as notificações aqui primeiro.');return}
    const r=await fetch('/api/push/teste',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({endpoint:sub.endpoint})});
    const d=await r.json().catch(function(){return{}});
    if(!r.ok||d.erro)alert(d.erro||'Não consegui testar neste aparelho. Ativa as notificações de novo aqui.');
    else if(!d.enviados)alert('O servidor não conseguiu entregar o teste neste aparelho. Ativa as notificações de novo aqui.');
  }catch(e){alert('Erro no teste: '+e.message)}
}
window.addEventListener('load',function(){
  atualizarBotaoNotificacoes();
  atualizarSinoCelular();
});
/* ===== ETAPA 1: navegacao da plataforma (SPA na pagina atual) =====
   Telas trocam por data-tela + hash (#/campanhas etc.), sem recarregar.
   Funil embute a pagina /funil existente num iframe (carrega so ao abrir).
   Ficha usa apenas dados ja existentes (listaAtual, etiquetas, fechadas).
   Cuidado: rotulos evitam os textos que os scripts injetados capturam
   (menu4/menuTopo), para nao duplicar nem sumir com botoes. */
const TELAS_PLATAFORMA = ['atendimento','campanhas','contatos','funil','relatorios','configuracoes'];
function ehCelularPaisagem() {
  try { return window.matchMedia('(max-height: 500px) and (max-width: 1024px) and (pointer: coarse)').matches; }
  catch (e) { return window.innerHeight <= 500 && window.innerWidth > 768 && window.innerWidth <= 1024; }
}
function ehCelularPainel() {
  try { return window.matchMedia('(max-width: 768px)').matches || ehCelularPaisagem(); }
  catch (e) { return window.innerWidth <= 768 || ehCelularPaisagem(); }
}
function atualizarClasseCelular() {
  document.body.classList.toggle('celular-paisagem', ehCelularPaisagem() && window.innerWidth > 768);
}
function atualizarTimerMobile() {
  const el = document.getElementById('timer24hMobile');
  if (!el) return;
  let texto, fundo = '#999';
  const c = atual ? listaAtual.find(function(x) { return x.telefone === atual; }) : null;
  if (!atual) texto = '⏳ 24h: --:--:--';
  else if (!c || !c.ultimaClienteTs) texto = '⏳ Sem mensagem do cliente';
  else {
    const restante = c.ultimaClienteTs + 86400000 - Date.now();
    if (restante <= 0) { texto = '⏰ Janela de 24h vencida'; fundo = '#c62828'; }
    else {
      const seg = Math.floor(restante / 1000);
      texto = '⏳ Faltam ' + String(Math.floor(seg / 3600)).padStart(2, '0') + ':' +
        String(Math.floor(seg % 3600 / 60)).padStart(2, '0') + ':' + String(seg % 60).padStart(2, '0');
      fundo = restante <= 2 * 60 * 60 * 1000 ? '#e65100' : '#c81e1e';
    }
  }
  if (el.textContent !== texto) el.textContent = texto;
  if (el.style.background !== fundo) el.style.background = fundo;
}
function atualizarAcoesConversaMobile() {
  const btnArq = document.getElementById('btnArquivarMobile');
  if (btnArq) {
    btnArq.disabled = !atual;
    btnArq.textContent = atual && arquivadasConversas()[atual] ? '🗄️ Desarquivar' : '🗄️ Arquivar';
  }
  const btnFechar = document.getElementById('btnFecharMobile');
  if (btnFechar) {
    const f = atual ? cacheFechadas[atual] : null;
    btnFechar.disabled = !atual;
    btnFechar.textContent = f && f.fechada ? '🔓 Reabrir conversa' : '🔒 Fechar conversa';
  }
  atualizarTimerMobile();
}
function mostrarTela(nome) {
  if (TELAS_PLATAFORMA.indexOf(nome) === -1) nome = 'atendimento';
  /* Celular so Atendimento: outras telas nao abrem nem carregam
     (campanhas/contatos/funil/relatorios/configuracoes ficam no
     computador). Rota/hash apontando pra outra volta pro Atendimento. */
  if (ehCelularPainel() && nome !== 'atendimento') nome = 'atendimento';
  document.body.dataset.tela = nome;
  TELAS_PLATAFORMA.forEach(function(t) {
    const b = document.getElementById('menu' + t.charAt(0).toUpperCase() + t.slice(1));
    if (!b) return;
    b.classList.toggle('ativo', t === nome);
    if (t === nome) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  if (nome === 'funil') {
    const q = document.getElementById('quadroFunil');
    if (q && !q.getAttribute('src')) q.setAttribute('src', '/funil');
  }
  if (nome === 'campanhas') { carregarCampanhasTela(); renderizarListasAntigasCampanha(); }
  if (nome === 'contatos') carregarContatosPlataforma();
  if (nome === 'relatorios') renderizarRelatorios();
  if (nome === 'atendimento') { atualizarFichaCliente(true); atualizarRoboFicha(true); }
  if (nome === 'configuracoes') { carregarRoboConfig(); carregarAssinatura(); carregarBackup(); atualizarA1(); if (atual) atualizarRoboFicha(true); }
  try {
    if (window.location.hash !== '#/' + nome)
      window.history.pushState(null, '', '#/' + nome);
  } catch (e) {}
}

/* ===== A1 (Configuracoes): tudo que saiu do topo da conversa =====
   Os elementos sao os mesmos de antes (mesmos ids e funcoes), so
   mudaram de lugar: menu, etiqueta, relogio/timer 24h e robo.
   Agem sempre sobre a conversa aberta (variavel atual). */
function alternarA1() {
  var painel = document.getElementById('a1Painel');
  var btn = document.getElementById('btnA1');
  if (!painel) return;
  var abrir = !painel.classList.contains('aberto');
  painel.classList.toggle('aberto', abrir);
  if (btn) btn.setAttribute('aria-expanded', abrir ? 'true' : 'false');
  if (abrir) { atualizarA1(); if (atual) atualizarRoboFicha(true); }
}
function atualizarA1() {
  var aviso = document.getElementById('a1AvisoConversa');
  if (!aviso) return;
  if (typeof atualizarBtnArquivar === 'function') atualizarBtnArquivar();
  if (typeof atualizarBtnFechar === 'function') atualizarBtnFechar();
  if (typeof montarSelectConversa === 'function') montarSelectConversa();
  if (!atual) {
    aviso.className = 'semConversa';
    aviso.textContent = 'Nenhuma conversa aberta. Volta no Atendimento, abre uma conversa e depois usa o A1: arquivar, fechar, etiqueta, janela de 24h e robô agem na conversa que estiver aberta. Os outros botões (funil, sirene, etiquetas, caixa de entrada e lista negra) funcionam mesmo sem conversa.';
    return;
  }
  var c = listaAtual.find(function(x) { return x.telefone === atual; });
  var nome = (c && c.nome) || document.getElementById('titulo').textContent || atual;
  aviso.className = '';
  aviso.textContent = 'Conversa selecionada: ' + nome + ' — ' + formatarTelefoneFicha(atual) + '. Os botões abaixo agem nesta conversa.';
}
function abrirFichaA1() {
  if (!atual) { atualizarA1(); alert('Nenhuma conversa aberta. Abre uma conversa no Atendimento primeiro.'); return; }
  mostrarTela('atendimento');
  definirAbinha('direita', false);
  document.body.classList.add('ficha-aberta');
  atualizarFichaCliente(true);
}
function telaDoHash() {
  const h = String(window.location.hash || '').replace('#/', '');
  return TELAS_PLATAFORMA.indexOf(h) !== -1 ? h : 'atendimento';
}
window.addEventListener('hashchange', function() { mostrarTela(telaDoHash()); });
window.addEventListener('resize', function() {
  atualizarClasseCelular();
  if (ehCelularPainel() && document.body.dataset.tela !== 'atendimento')
    mostrarTela('atendimento');
});
window.addEventListener('orientationchange', function() {
  setTimeout(function() {
    atualizarClasseCelular();
    if (ehCelularPainel() && document.body.dataset.tela !== 'atendimento')
      mostrarTela('atendimento');
    atualizarSinoCelular();
  }, 60);
});
function formatarTelefoneFicha(tel) {
  const d = String(tel || '');
  if (d.length === 13) return '+' + d.slice(0,2) + ' (' + d.slice(2,4) + ') ' + d.slice(4,9) + '-' + d.slice(9);
  if (d.length === 12) return '+' + d.slice(0,2) + ' (' + d.slice(2,4) + ') ' + d.slice(4,8) + '-' + d.slice(8);
  return d;
}
/* ===== ETAPA 2: ficha editavel + contatos completos =====
   Ficha: nome/interesse/anotacoes editaveis, etiqueta pelo seletor,
   historico resumido de /api/ficha. Trava anti-perda: enquanto o operador
   esta digitando (foco no campo ou alteracao nao salva), o polling NAO
   redesenha a ficha; o rascunho fica guardado por telefone mesmo trocando
   de conversa. Contatos: /api/contatos (conversas + importados), busca,
   filtro por etiqueta, importar CSV com relatorio (nao envia nada) e
   exportar CSV. Rotulos evitam os textos dos scripts injetados. */
let fichaDados = null, fichaCarregandoTel = '', fichaRenderizadaTel = '';
const fichaBuscaMarcador = {};
let fichaSuja = false, fichaFocoDentro = false, fichaSalvando = false;
const rascunhosFicha = {};
let contatosPlataforma = null, filtroEtiqContatos = 'todas', importandoContatos = false;
function camposFicha() {
  return {
    nome: document.getElementById('fichaNomeCampo'),
    interesse: document.getElementById('fichaInteresseCampo'),
    anotacoes: document.getElementById('fichaAnotacoesCampo'),
    feedback: document.getElementById('fichaFeedback'),
    botao: document.getElementById('btnSalvarFicha')
  };
}
function fichaDigitou() {
  if (!atual) return;
  const c = camposFicha();
  rascunhosFicha[atual] = {
    nome: c.nome ? c.nome.value : '',
    interesse: c.interesse ? c.interesse.value : '',
    anotacoes: c.anotacoes ? c.anotacoes.value : ''
  };
  fichaSuja = true;
  if (c.feedback) { c.feedback.textContent = '✏️ Alterações não salvas — toca em Salvar ficha.'; c.feedback.className = 'fichaFeedback aviso'; }
}
function fichaMudouFoco(dentro) {
  fichaFocoDentro = !!dentro;
  if (!dentro) setTimeout(function() {
    const caixa = document.getElementById('fichaConteudo');
    if (caixa && !caixa.contains(document.activeElement)) {
      fichaFocoDentro = false;
      if (!fichaSuja) atualizarFichaCliente(true);
    }
  }, 60);
}
function alternarFichaMobile() {
  if (!atual && !document.body.classList.contains('ficha-aberta')) {
    if (typeof avisoEmbaixo === 'function') avisoEmbaixo('Abre uma conversa primeiro pra ver a ficha.');
    return;
  }
  /* Aberta de verdade = overlay do celular OU abinha da direita aberta
     (tablet/desktop). Fechar pela ficha nao pode reabrir por engano. */
  var estavaAberta = document.body.classList.contains('ficha-aberta') ||
    !document.body.classList.contains('direita-fechada');
  var aberta = !estavaAberta;
  document.body.classList.toggle('ficha-aberta', aberta);
  /* Sincroniza o overlay do celular com a preferencia manual: fechar no
     botao Fechar grava fechada, pra proxima conversa nao mostrar a ficha
     sozinha; abrir explicitamente grava aberta. */
  try { definirAbinha('direita', !aberta); } catch (e) {}
  if (aberta) atualizarFichaCliente(true);
}
let fichaCarregandoDesde = 0;
async function carregarFicha(tel) {
  if (!tel) return;
  if (fichaCarregandoTel === tel && Date.now() - fichaCarregandoDesde < 15000) return;
  fichaCarregandoTel = tel; fichaCarregandoDesde = Date.now();
  const itemFichaBusca = listaAtual.find(function(x) { return x.telefone === tel; });
  fichaBuscaMarcador[tel] = itemFichaBusca && itemFichaBusca.ultima ? itemFichaBusca.ultima.ts : 0;
  try {
    const ctrlFicha = ('AbortController' in window) ? new AbortController() : null;
    const timerFicha = ctrlFicha ? setTimeout(function() { ctrlFicha.abort(); }, 12000) : null;
    let r;
    try { r = await fetch('/api/ficha/' + encodeURIComponent(tel), { cache: 'no-store', signal: ctrlFicha ? ctrlFicha.signal : undefined }); }
    finally { if (timerFicha) clearTimeout(timerFicha); }
    const d = await r.json();
    if (r.status === 401) { location.href = '/login'; return; }
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao carregar a ficha');
    if (atual === tel) { fichaDados = d; atualizarFichaCliente(true); }
  } catch (e) {
    if (atual === tel) {
      const msgFicha = e && e.name === 'AbortError' ? 'demorou demais pra carregar' : e.message;
      fichaDados = { telefone: tel, nome: tel, interesse: '', anotacoes: '', historico: null, erroCarregar: msgFicha };
      atualizarFichaCliente(true);
    }
  } finally { if (fichaCarregandoTel === tel) fichaCarregandoTel = ''; }
}
async function salvarFichaCliente() {
  if (!atual || fichaSalvando) return;
  const tel = atual, c = camposFicha();
  const corpo = {
    telefone: tel,
    nome: c.nome ? c.nome.value.trim() : '',
    interesse: c.interesse ? c.interesse.value : '',
    anotacoes: c.anotacoes ? c.anotacoes.value : ''
  };
  const invalido = corpo.nome.length > 120 ? 'Nome muito longo (máximo 120 letras).'
    : corpo.interesse.length > 500 ? 'Interesse muito longo (máximo 500 letras).'
    : corpo.anotacoes.length > 5000 ? 'Anotações muito longas (máximo 5000 letras).' : '';
  if (invalido) {
    if (c.feedback) { c.feedback.textContent = '⚠️ ' + invalido + ' O texto continua aqui.'; c.feedback.className = 'fichaFeedback erro'; }
    return;
  }
  fichaSalvando = true;
  if (c.botao) { c.botao.disabled = true; c.botao.textContent = 'Salvando...'; }
  if (c.feedback) { c.feedback.textContent = 'Salvando a ficha...'; c.feedback.className = 'fichaFeedback aviso'; }
  try {
    const r = await fetch('/api/ficha', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao salvar');
    delete rascunhosFicha[tel];
    if (atual === tel) {
      fichaSuja = false;
      fichaDados = d.ficha;
      const item = listaAtual.find(function(x) { return x.telefone === tel; });
      if (item && d.ficha.nome) { item.nome = d.ficha.nome; desenharLista(listaAtual); }
      if (d.ficha.nome) document.getElementById('titulo').textContent = d.ficha.nome;
      contatosPlataforma = null;
      assinaturaFicha = '';
      atualizarFichaCliente(true);
      const c2 = camposFicha();
      if (c2.feedback) {
        c2.feedback.textContent = '✅ Ficha salva às ' + new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) + (d.semBanco ? ' (sem banco: vale até o servidor reiniciar)' : '') + '.';
        c2.feedback.className = 'fichaFeedback ok';
      }
    }
  } catch (e) {
    const c3 = camposFicha();
    if (c3.feedback) { c3.feedback.textContent = '⚠️ Não salvou: ' + e.message + ' O texto continua aqui, tenta de novo.'; c3.feedback.className = 'fichaFeedback erro'; }
    if (c3.botao) { c3.botao.disabled = false; c3.botao.textContent = 'Salvar ficha'; }
  } finally { fichaSalvando = false; }
}
function escolherEtiquetaFicha(v) {
  if (!atual) return;
  const tel = atual, anterior = cacheMapa[tel];
  if (v === '') delete cacheMapa[tel]; else cacheMapa[tel] = Number(v);
  backupEtiquetasLocal();
  postEtiquetas('/api/etiquetas/conversa', { telefone: tel, etiqueta: v === '' ? null : Number(v) }, function() {
    if (anterior === undefined) delete cacheMapa[tel]; else cacheMapa[tel] = anterior;
    backupEtiquetasLocal(); montarSelectConversa(); assinaturaLista = ''; desenharLista(listaAtual); atualizarFichaCliente(true);
  });
  montarSelectConversa();
  desenharLista(listaAtual);
}
let assinaturaFicha = '';
function fichaEstaAberta() {
  return !document.body.classList.contains('direita-fechada') ||
    document.body.classList.contains('ficha-aberta');
}
function textoJanelaFicha(c) {
  if (!c || !c.ultimaClienteTs) return 'Sem mensagem do cliente ainda';
  const restante = c.ultimaClienteTs + 86400000 - Date.now();
  return restante > 0
    ? 'Aberta — faltam ' + Math.floor(restante / 3600000) + 'h' + String(Math.floor(restante % 3600000 / 60000)).padStart(2, '0')
    : 'Vencida — só modelo aprovado';
}
function htmlHistoricoFicha(dados) {
  if (dados && dados.historico) {
    const h = dados.historico;
    const fmtData = function(ts) { return ts ? new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' }) : '—'; };
    let html = '<div class="fichaValor">' + h.total + ' mensagem(ns) · ' + h.doCliente + ' do cliente · ' + h.doPainel + ' do painel</div>' +
      '<div class="fichaValor" style="color:#667781;font-size:13px">Primeira: ' + fmtData(h.primeiraTs) + ' · Última: ' + fmtData(h.ultimaTs) + '</div>';
    if (h.ultimas && h.ultimas.length) {
      html += h.ultimas.map(function(m) {
        return '<div class="fichaHistoricoItem"><b>' + (m.de === 'cliente' ? 'Cliente' : 'Painel') + '</b> ' +
          esc(m.texto || '') + (horaBalao(m) ? ' <span style="color:#8696a0">(' + horaBalao(m) + ')</span>' : '') + '</div>';
      }).join('');
    } else html += '<div class="fichaValor" style="color:#667781;font-size:13px">Nenhuma mensagem ainda — contato sem conversa.</div>';
    return html;
  }
  if (dados && dados.erroCarregar)
    return '<div class="fichaValor" style="color:#b3261e">Não consegui carregar: ' + esc(dados.erroCarregar) + '</div>' +
      '<button type="button" class="btnSalvarFicha" style="margin-top:8px" onclick="fichaDados=null;assinaturaFicha=\\'\\';atualizarFichaCliente(true)">↻ Tentar de novo</button>';
  return '<div class="fichaValor">Carregando histórico...</div>';
}
function atualizarHistoricoJanelaFicha(c, dados) {
  const elJanela = document.getElementById('fichaJanelaValor');
  if (elJanela) { const t = textoJanelaFicha(c); if (elJanela.textContent !== t) elJanela.textContent = t; }
  const elHist = document.getElementById('fichaHistoricoValor');
  if (elHist && dados) { const h = htmlHistoricoFicha(dados); if (elHist.innerHTML !== h) elHist.innerHTML = h; }
}
function atualizarFichaCliente(forcar) {
  const caixa = document.getElementById('fichaConteudo');
  if (!caixa) return;
  if (!atual) {
    if (fichaRenderizadaTel !== '') {
      fichaRenderizadaTel = ''; assinaturaFicha = ''; fichaDados = null; fichaSuja = false;
      caixa.innerHTML = '<div class="fichaVazia">Selecione uma conversa para ver os dados do cliente aqui.</div>';
    }
    return;
  }
  const c = listaAtual.find(function(x) { return x.telefone === atual; });
  const dados = (fichaDados && fichaDados.telefone === atual) ? fichaDados : null;
  // Ficha aberta se atualiza sozinha: mensagem nova (ultima.ts mudou)
  // busca historico de novo sem reabrir; janela anda com o relogio.
  if (!dados) carregarFicha(atual);
  else if (fichaEstaAberta() && c && c.ultima && fichaBuscaMarcador[atual] !== c.ultima.ts)
    carregarFicha(atual);
  // Trava: digitando ou com texto nao salvo, o polling nao redesenha
  // os campos — mas historico/janela atualizam no lugar.
  if (fichaRenderizadaTel === atual && (fichaFocoDentro || fichaSuja) && !fichaSalvando) {
    atualizarHistoricoJanelaFicha(c, dados);
    return;
  }
  const idx = cacheMapa[atual];
  const sub = cacheSub[atual];
  const fechada = !!(cacheFechadas[atual] && cacheFechadas[atual].fechada);
  const assinatura = [atual, c ? c.nome : '', dados ? dados.nome : '', dados ? dados.atualizadoEm : 'carregando',
    dados && dados.historico ? dados.historico.total : '', c && c.ultima ? c.ultima.ts : '',
    c ? c.ultimaClienteTs || '' : '', c && c.ultimaClienteTs ? Math.floor((c.ultimaClienteTs + 86400000 - Date.now()) / 60000) : '',
    c ? (c.operador || '') : '', idx, sub, fechada ? 1 : 0, nomesEtiquetas().join(',')].join('|');
  if (!forcar && assinatura === assinaturaFicha && fichaRenderizadaTel === atual) return;
  assinaturaFicha = assinatura;
  const fichaRenderizadaTelAnterior = fichaRenderizadaTel;
  fichaRenderizadaTel = atual;
  fichaSuja = !!rascunhosFicha[atual];
  const nome = (dados && dados.nome) || (c && c.nome) || atual;
  const rascunho = rascunhosFicha[atual] || {};
  const valorNome = rascunho.nome !== undefined ? rascunho.nome : (nome === atual ? '' : nome);
  const valorInteresse = rascunho.interesse !== undefined ? rascunho.interesse : (dados ? dados.interesse || '' : '');
  const valorAnotacoes = rascunho.anotacoes !== undefined ? rascunho.anotacoes : (dados ? dados.anotacoes || '' : '');
  const carregando = !dados;
  let etiquetaOpcoes = '<option value=""' + (idx === undefined ? ' selected' : '') + '>Sem etiqueta</option>';
  nomesEtiquetas().forEach(function(n, i) {
    etiquetaOpcoes += '<option value="' + i + '"' + (idx === i ? ' selected' : '') + '>' + esc(n) + '</option>';
  });
  let subHtml = '';
  if (idx === 9 && sub !== undefined)
    subHtml = ' <span class="fichaChip" style="background:' + CORES[sub] + '">' + esc(nomesSub10()[sub]) + '</span>';
  const janela = textoJanelaFicha(c);
  const historicoHtml = htmlHistoricoFicha(dados);
  const desabilitado = carregando ? ' disabled' : '';
  const fichaCaixaExterna = document.getElementById('fichaCliente');
  const rolagemFichaAntes = (fichaCaixaExterna && fichaRenderizadaTelAnterior === atual) ? fichaCaixaExterna.scrollTop : 0;
  caixa.innerHTML =
    '<div class="fichaAvatar">' + esc(String(nome).trim().charAt(0).toUpperCase() || '?') + '</div>' +
    '<label class="fichaRotulo" for="fichaNomeCampo">Nome</label>' +
    '<input id="fichaNomeCampo" class="fichaCampo" maxlength="120" placeholder="Nome do cliente" value="' + esc(valorNome) + '"' + desabilitado + ' oninput="fichaDigitou()" onfocus="fichaMudouFoco(true)" onblur="fichaMudouFoco(false)">' +
    '<div class="fichaTelefone">' + esc(formatarTelefoneFicha(atual)) + '</div>' +
    '<label class="fichaRotulo" for="fichaEtiquetaCampo">Etiqueta / etapa</label>' +
    '<select id="fichaEtiquetaCampo" class="fichaCampo" onchange="escolherEtiquetaFicha(this.value)">' + etiquetaOpcoes + '</select>' + subHtml +
    '<label class="fichaRotulo" for="fichaInteresseCampo" style="margin-top:12px">Interesse</label>' +
    '<input id="fichaInteresseCampo" class="fichaCampo" maxlength="500" placeholder="Ex.: 2 dorms na Mooca, até R$ 350 mil" value="' + esc(valorInteresse) + '"' + desabilitado + ' oninput="fichaDigitou()" onfocus="fichaMudouFoco(true)" onblur="fichaMudouFoco(false)">' +
    '<label class="fichaRotulo" for="fichaAnotacoesCampo" style="margin-top:12px">Anotações</label>' +
    '<textarea id="fichaAnotacoesCampo" class="fichaCampo fichaAnotacoes" maxlength="5000" rows="4" placeholder="Anotações sobre o cliente..."' + desabilitado + ' oninput="fichaDigitou()" onfocus="fichaMudouFoco(true)" onblur="fichaMudouFoco(false)">' + esc(valorAnotacoes) + '</textarea>' +
    '<button id="btnSalvarFicha" class="btnSalvarFicha" onclick="salvarFichaCliente()"' + desabilitado + '>Salvar ficha</button>' +
    '<div id="fichaFeedback" class="fichaFeedback ' + (fichaSuja ? 'aviso' : '') + '">' +
      (carregando ? 'Carregando ficha...' : (fichaSuja ? '✏️ Alterações não salvas — toca em Salvar ficha.' : '')) + '</div>' +
    '<div class="fichaLinha"><div class="fichaRotulo">Atendido por</div><div class="fichaValor">' + esc((c && c.operador) || (dados && dados.operador) || 'Ainda ninguém') + '</div></div>' +
    '<div class="fichaLinha"><div class="fichaRotulo">Situação</div><div class="fichaValor">' + (fechada ? 'Conversa fechada' : 'Conversa aberta') + '</div></div>' +
    '<div class="fichaLinha"><div class="fichaRotulo">Janela de 24h</div><div class="fichaValor" id="fichaJanelaValor">' + janela + '</div></div>' +
    '<div class="fichaLinha"><div class="fichaRotulo">Histórico resumido</div><div id="fichaHistoricoValor">' + historicoHtml + '</div></div>';
  if (fichaCaixaExterna && rolagemFichaAntes) fichaCaixaExterna.scrollTop = rolagemFichaAntes;
}
function atualizarBadgeMenu() {
  const badge = document.getElementById('badgeAguardando');
  if (!badge) return;
  const q = listaAtual.filter(conversaAguardando).length;
  badge.textContent = q > 99 ? '99+' : String(q);
  badge.style.display = q ? 'inline-flex' : 'none';
}
async function carregarContatosPlataforma() {
  try {
    const r = await fetch('/api/contatos', { cache: 'no-store' });
    const d = await r.json();
    if (r.status === 401) { location.href = '/login'; return; }
    if (!r.ok || !Array.isArray(d.contatos)) throw new Error(d.erro || 'resposta invalida');
    contatosPlataforma = d.contatos;
  } catch (e) { /* mantem o que tinha; render usa listaAtual como reserva */ }
  renderizarContatos();
}
function renderizarContatos() {
  const caixa = document.getElementById('listaContatos');
  const resumo = document.getElementById('resumoContatos');
  if (!caixa) return;
  const filtroEl = document.getElementById('filtroEtiquetaContatos');
  if (filtroEl) {
    let opcoes = '<option value="todas">🏷️ Todas as etiquetas</option><option value="sem">Sem etiqueta</option>';
    nomesEtiquetas().forEach(function(n, i) { opcoes += '<option value="' + i + '">' + esc(n) + '</option>'; });
    if (filtroEl.innerHTML !== opcoes) filtroEl.innerHTML = opcoes;
    filtroEl.value = filtroEtiqContatos;
  }
  const base = contatosPlataforma || listaAtual.map(function(c) {
    return { telefone: c.telefone, nome: c.nome, interesse: '', temConversa: !!(c.ultima), ultimaTexto: c.ultima ? c.ultima.texto : '' };
  });
  const buscaEl = document.getElementById('buscaContatos');
  const busca = semAcento(buscaEl ? buscaEl.value.trim() : '');
  const buscaNum = busca.replace(/[^0-9]/g, '');
  const filtrados = base.filter(function(c) {
    const idx = cacheMapa[c.telefone];
    if (filtroEtiqContatos === 'sem' && idx !== undefined) return false;
    if (filtroEtiqContatos !== 'todas' && filtroEtiqContatos !== 'sem' && idx !== Number(filtroEtiqContatos)) return false;
    if (!busca) return true;
    return semAcento(c.nome).indexOf(busca) !== -1 ||
      semAcento(c.interesse || '').indexOf(busca) !== -1 ||
      (buscaNum && c.telefone.indexOf(buscaNum) !== -1);
  });
  const visiveis = filtrados.slice(0, 300);
  if (resumo) resumo.textContent = filtrados.length + ' contato(s)' +
    (filtrados.length > visiveis.length ? ' — mostrando os primeiros ' + visiveis.length : '') +
    (contatosPlataforma ? '' : ' (carregando a lista completa...)');
  caixa.innerHTML = visiveis.length ? visiveis.map(function(c) {
    const idx = cacheMapa[c.telefone];
    const chip = idx !== undefined
      ? ' <span class="fichaChip" style="background:' + CORES[idx] + '">' + esc(nomesEtiquetas()[idx]) + '</span>' : '';
    const selo = c.temConversa ? '' : ' <span class="seloSemConversa">sem conversa ainda</span>';
    const extra = c.interesse ? '<div class="contatoInteresse">🎯 ' + esc(c.interesse) + '</div>' : '';
    return '<button class="linhaContato" onclick="abrirContatoPlataforma(\\'' + c.telefone + '\\',\\'' + esc(String(c.nome || '').replace(/['\\\\]/g, '')) + '\\')">' +
      '<span class="avatar">' + esc(String(c.nome || '?').trim().charAt(0).toUpperCase()) + '</span>' +
      '<span style="flex:1;min-width:0"><span class="contatoNome">' + esc(c.nome) + '</span>' + chip + selo +
      '<div class="contatoNumero">' + esc(formatarTelefoneFicha(c.telefone)) + '</div>' + extra + '</span></button>';
  }).join('') : '<p style="color:#667781">Nenhum contato encontrado.</p>';
}
async function abrirContatoPlataforma(tel, nome) {
  mostrarTela('atendimento');
  await abrir(tel);
  if (nome && nome !== tel) {
    const titulo = document.getElementById('titulo');
    if (titulo && titulo.textContent.indexOf(tel) === 0) titulo.textContent = nome;
  }
  atualizarFichaCliente(true);
}
function mostrarRelatorioImportacao(d) {
  const caixa = document.getElementById('relatorioImportacao');
  if (!caixa) return;
  const rotulos = { importado: '✅ Importado', atualizado: '🔄 Atualizado', duplicado: '♻️ Duplicado', ignorado: '⚠️ Ignorado' };
  let html = '<div class="relatorioResumo"><b>Importação concluída</b> — ' + d.totalLinhas + ' linha(s): ' +
    d.importados + ' importado(s), ' + d.atualizados + ' atualizado(s), ' +
    d.duplicados + ' duplicado(s), ' + d.ignorados + ' ignorado(s). Nenhuma mensagem foi enviada.</div>';
  const detalhes = (d.detalhes || []).slice(0, 100);
  if (detalhes.length) {
    html += '<div class="relatorioDetalhes">' + detalhes.map(function(x) {
      return '<div class="relatorioLinha"><span>' + (rotulos[x.status] || x.status) + '</span> ' +
        'linha ' + x.linha + ' · ' + esc(x.nome || '(sem nome)') + ' · ' + esc(x.telefone || '') +
        ' <span style="color:#667781">— ' + esc(x.motivo || '') + '</span></div>';
    }).join('') + '</div>';
    if ((d.detalhes || []).length > detalhes.length || d.detalhesOmitidos)
      html += '<div style="color:#667781;font-size:13px;margin-top:6px">Mostrando os primeiros ' + detalhes.length + ' detalhes.</div>';
  }
  caixa.innerHTML = html;
  caixa.style.display = 'block';
}
async function importarContatosCsv(input) {
  const arq = input.files && input.files[0];
  input.value = '';
  if (!arq || importandoContatos) return;
  const caixa = document.getElementById('relatorioImportacao');
  const btn = document.getElementById('btnImportarContatos');
  importandoContatos = true;
  if (btn) { btn.disabled = true; btn.textContent = 'Importando...'; }
  if (caixa) { caixa.style.display = 'block'; caixa.innerHTML = '<div class="relatorioResumo">Importando ' + esc(arq.name) + '... (nenhuma mensagem será enviada)</div>'; }
  try {
    const texto = arq.text ? await arq.text() : await new Promise(function(resolve, reject) {
      const leitor = new FileReader();
      leitor.onload = function() { resolve(String(leitor.result || '')); };
      leitor.onerror = reject;
      leitor.readAsText(arq);
    });
    const r = await fetch('/api/contatos/importar', { method: 'POST', headers: { 'Content-Type': 'text/csv; charset=utf-8' }, body: texto });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao importar');
    mostrarRelatorioImportacao(d);
    contatosPlataforma = null;
    await carregarContatosPlataforma();
    carregarLista();
  } catch (e) {
    if (caixa) caixa.innerHTML = '<div class="relatorioResumo" style="color:#b3261e">⚠️ Não consegui importar: ' + esc(e.message) + '</div>';
  } finally {
    importandoContatos = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Importar CSV'; }
  }
}
/* ===== ETAPA 5: relatorios (tela) =====
   Busca /api/relatorios (servidor calcula das mensagens/campanhas) e
   /api/qualidade (rota existente) em paralelo. Sem dado = "sem dados",
   nunca zero inventado para media/modelo/campanha/qualidade. */
let periodoRelatorio = '7d', relatorioSeq = 0;
function trocarPeriodoRelatorio(periodo) {
  periodoRelatorio = periodo;
  renderizarRelatorios();
}
function fmtDuracaoRelatorio(ms) {
  if (ms === null || ms === undefined) return 'sem dados';
  const seg = Math.round(ms / 1000);
  if (seg < 60) return seg + ' s';
  const min = Math.floor(seg / 60);
  if (min < 60) return min + ' min';
  const horas = Math.floor(min / 60), restoMin = min % 60;
  if (horas < 24) return horas + 'h' + (restoMin ? ' ' + restoMin + 'min' : '');
  const dias = Math.floor(horas / 24), restoHoras = horas % 24;
  return dias + (dias === 1 ? ' dia' : ' dias') + (restoHoras ? ' e ' + restoHoras + 'h' : '');
}
function fmtDataRelatorio(ts) {
  if (!ts) return 'sem dados';
  try {
    return new Date(ts).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo',
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return new Date(ts).toLocaleString('pt-BR'); }
}
function cartaoRelatorio(valor, rotulo, detalhe) {
  const semDados = valor === 'sem dados';
  return '<div class="numeroCartao"><div class="valor' + (semDados ? ' semDados' : '') + '">' +
    esc(valor) + '</div><div class="rotulo">' + esc(rotulo) + '</div>' +
    (detalhe ? '<div class="detalhe">' + esc(detalhe) + '</div>' : '') + '</div>';
}
async function carregarQualidadeRelatorio() {
  const caixa = document.getElementById('relatorioQualidade');
  if (!caixa) return;
  try {
    const r = await fetch('/api/qualidade', { cache: 'no-store' });
    const d = await r.json();
    if (d.aguardandoAte) {
      let horaRel = '';
      try { horaRel = new Date(d.aguardandoAte).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }); } catch (e2) {}
      caixa.innerHTML = '<div class="qualidadeRelatorio">⚪ aguardando a Meta liberar' +
        (horaRel ? ' (' + esc(horaRel) + ')' : '') + '</div>' +
        '<div class="qualidadeDetalhe">Limite de consultas da Meta; a qualidade volta sozinha depois desse horário.</div>';
      return;
    }
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao buscar qualidade');
    const nomes = { GREEN: '🟢 Alta', YELLOW: '🟡 Média', RED: '🔴 Baixa' };
    const nome = nomes[d.qualidade];
    caixa.innerHTML = '<div class="qualidadeRelatorio">' +
      (nome ? esc(nome) : '⚪ sem dados') + '</div>' +
      '<div class="qualidadeDetalhe">' +
      (d.numero ? 'Número ' + esc(d.numero) : 'Número não informado pela Meta') +
      (d.limite ? ' · limite de mensagens: ' + esc(d.limite) : '') +
      (d.atualizadoEm ? ' · conferida com a Meta em ' + esc(fmtDataRelatorio(d.atualizadoEm)) +
        (d.doCache ? ' (valor guardado, há ' + esc(fmtDuracaoRelatorio(d.idadeCacheMs)) + ')' : '') : '') +
      (nome ? '' : ' · a Meta não informou a qualidade agora') + '</div>';
  } catch (e) {
    caixa.innerHTML = '<div class="relatorioSemDados">Qualidade: <b>sem dados</b> agora ' +
      '(não consegui confirmar com a Meta). Toca em Atualizar daqui a pouco.</div>';
  }
}
async function renderizarRelatorios() {
  const grade = document.getElementById('gradeRelatorios');
  if (!grade) return;
  ['hoje', '7d', '30d'].forEach(function(p) {
    const b = document.getElementById('btnPeriodo' + (p === 'hoje' ? 'Hoje' : p));
    if (b) b.classList.toggle('ativo', p === periodoRelatorio);
  });
  const link = document.getElementById('linkExportarRelatorio');
  if (link) link.href = '/api/relatorios/exportar.csv?periodo=' + periodoRelatorio;
  const seq = ++relatorioSeq;
  carregarQualidadeRelatorio();
  try {
    const r = await fetch('/api/relatorios?periodo=' + periodoRelatorio, { cache: 'no-store' });
    if (r.status === 401) { location.href = '/login'; return; }
    const d = await r.json();
    if (!r.ok || !d.ok) throw new Error(d.erro || 'resposta invalida');
    if (seq !== relatorioSeq) return; // trocou de periodo no meio
    const resumo = d.resumo, base = d.base;
    const textoPeriodo = document.getElementById('relatorioPeriodoTexto');
    if (textoPeriodo) textoPeriodo.textContent =
      d.periodo.rotulo + ' · de ' + fmtDataRelatorio(d.periodo.inicio) +
      ' até agora (horário de Brasília). Base: ' + base.conversas + ' conversa(s), ' +
      base.mensagens + ' mensagem(ns) registrada(s)' +
      (base.primeiraMensagemEm ? ' desde ' + fmtDataRelatorio(base.primeiraMensagemEm) : '') +
      (base.semBanco ? '. Sem banco de dados agora: só vale o que está na memória do servidor.' : '.');
    if (!base.mensagens) {
      grade.innerHTML = '<div class="relatorioSemDados">Sem dados: ainda não há nenhuma ' +
        'mensagem registrada no painel para calcular o relatório.</div>';
    } else {
      grade.innerHTML =
        cartaoRelatorio(resumo.conversasNovas, 'Conversas novas',
          resumo.novasIniciadasCliente + ' começaram pelo cliente · ' +
          resumo.novasIniciadasPainel + ' pelo painel') +
        cartaoRelatorio(resumo.conversasRespondidas, 'Conversas respondidas',
          resumo.percentualRespondidas === null
            ? 'sem dados: nenhum cliente chamou no período'
            : resumo.percentualRespondidas + '% das ' + resumo.conversasComCliente +
              ' conversa(s) com mensagem do cliente') +
        cartaoRelatorio(resumo.aguardandoAgora, 'Aguardando resposta agora',
          resumo.esperaMaisAntigaMs === null ? 'ninguém esperando'
            : 'espera mais antiga: ' + fmtDuracaoRelatorio(resumo.esperaMaisAntigaMs)) +
        cartaoRelatorio(fmtDuracaoRelatorio(resumo.tempoMedioPrimeiraRespostaMs),
          'Tempo médio de primeira resposta',
          resumo.primeirasRespostas
            ? 'mediana ' + fmtDuracaoRelatorio(resumo.tempoMedianoPrimeiraRespostaMs) +
              ' · ' + resumo.primeirasRespostas + ' conversa(s) medida(s)'
            : 'nenhuma conversa nova respondida no período') +
        cartaoRelatorio(resumo.mensagensRecebidas, 'Mensagens recebidas', '') +
        cartaoRelatorio(resumo.mensagensEnviadas, 'Mensagens enviadas',
          resumo.mensagensFalhas ? resumo.mensagensFalhas + ' falha(s)' : 'sem falhas');
    }
    const caixaAguardando = document.getElementById('relatorioAguardando');
    if (caixaAguardando) {
      caixaAguardando.innerHTML = d.aguardandoLista.length
        ? d.aguardandoLista.map(function(a) {
            const tel = String(a.telefone || '').replace(/\\D/g, '');
            return '<button class="linhaAguardando" onclick="abrirContatoPlataforma(\\'' + tel + '\\')">' +
              '<span><span class="contatoNome">' + esc(a.nome) + '</span>' +
              '<div class="contatoNumero">' + esc(formatarTelefoneFicha(a.telefone)) +
              ' · desde ' + esc(fmtDataRelatorio(a.desde)) + '</div></span>' +
              '<span class="esperaAguardando">esperando há ' +
              esc(fmtDuracaoRelatorio(a.esperaMs)) + '</span></button>';
          }).join('') +
          (resumo.aguardandoAgora > d.aguardandoLista.length
            ? '<p class="roboDica">Mostrando as ' + d.aguardandoLista.length +
              ' mais antigas de ' + resumo.aguardandoAgora + ' aguardando.</p>' : '')
        : '<div class="relatorioSemDados">Ninguém aguardando resposta agora. 🎉</div>';
    }
    const caixaDia = document.getElementById('relatorioPorDia');
    if (caixaDia) {
      caixaDia.innerHTML = '<table class="tabelaRelatorio"><thead><tr>' +
        '<th>Dia</th><th class="num">Novas</th><th class="num">Respondidas</th>' +
        '<th class="num">Recebidas</th><th class="num">Enviadas</th></tr></thead><tbody>' +
        d.porDia.slice().reverse().map(function(dia) {
          return '<tr><td>' + esc(dia.rotulo) + '</td><td class="num">' + dia.novas +
            '</td><td class="num">' + dia.respondidas + '</td><td class="num">' +
            dia.recebidas + '</td><td class="num">' + dia.enviadas + '</td></tr>';
        }).join('') + '</tbody></table>';
    }
    const caixaOperadores = document.getElementById('relatorioOperadores');
    if (caixaOperadores) {
      caixaOperadores.innerHTML = '<table class="tabelaRelatorio"><thead><tr>' +
        '<th>Operador</th><th class="num">Mensagens</th><th class="num">Conversas</th>' +
        '<th class="num">Respondidas</th><th class="num">1ª resposta (média)</th>' +
        '<th class="num">Modelos</th><th class="num">Falhas</th></tr></thead><tbody>' +
        d.porOperador.map(function(op) {
          return '<tr><td><b>' + esc(op.operador) + '</b>' +
            (op.historicas ? '<div class="modeloDetalhe">inclui ' + op.historicas +
              ' antiga(s) sem registro</div>' : '') + '</td>' +
            '<td class="num">' + op.mensagens + '</td><td class="num">' + op.conversas +
            '</td><td class="num">' + (op.respondidas === null ? 'não conta' : op.respondidas) +
            '</td><td class="num">' + esc(fmtDuracaoRelatorio(op.tempoMedioPrimeiraRespostaMs)) +
            '</td><td class="num">' + op.modelos + '</td><td class="num">' + op.falhas +
            '</td></tr>';
        }).join('') + '</tbody></table>';
    }
    const caixaModelos = document.getElementById('relatorioModelos');
    if (caixaModelos) {
      if (!d.modelos.length) {
        caixaModelos.innerHTML = '<div class="relatorioSemDados">Sem dados: nenhum modelo ' +
          'foi enviado neste período.</div>';
      } else {
        const maior = d.modelos[0].total || 1;
        caixaModelos.innerHTML = d.modelos.map(function(m) {
          const partes = [];
          if (m.individual) partes.push(m.individual + ' individual(is)');
          if (m.campanha) partes.push(m.campanha + ' por campanha');
          if (m.robo) partes.push(m.robo + ' pelo robô');
          if (m.falhas) partes.push(m.falhas + ' falha(s)');
          return '<div class="linhaModelo"><div style="min-width:0">' +
            '<div class="modeloNome">' + esc(m.modelo) + '</div>' +
            '<div class="modeloDetalhe">' + esc(partes.join(' · ')) + '</div></div>' +
            '<div class="barraModeloFundo"><div class="barraModelo" style="width:' +
            Math.max(4, Math.round(m.total / maior * 100)) + '%"></div></div>' +
            '<div class="modeloTotal">' + m.total + '</div></div>';
        }).join('') +
        (d.modelosTotalTipos > d.modelos.length
          ? '<p class="roboDica">Mostrando os ' + d.modelos.length + ' mais usados de ' +
            d.modelosTotalTipos + ' modelo(s) (' + d.modelosTotalEnvios + ' envio(s) no período).</p>'
          : '');
      }
    }
    const caixaCampanhas = document.getElementById('relatorioCampanhas');
    if (caixaCampanhas) {
      caixaCampanhas.innerHTML = d.campanhasRecentes.length
        ? d.campanhasRecentes.map(function(c) {
            const rel = c.relatorio;
            return '<div class="linhaModelo"><div style="min-width:0;flex:1">' +
              '<div class="modeloNome">' + esc(c.nome || '(sem nome)') + '</div>' +
              '<div class="modeloDetalhe">' + esc(rotuloStatusCampanha(c)) +
              ' · modelo ' + esc(c.modelo) +
              (c.criadaEm ? ' · criada em ' + esc(fmtDataRelatorio(c.criadaEm)) : '') +
              '</div><div class="modeloDetalhe">' + rel.total + ' destinatário(s) · ' +
              rel.enviados + ' enviado(s) · ' + rel.entregues + ' entregue(s) · ' +
              rel.lidos + ' lido(s) · ' + rel.respondidos + ' respondido(s) · ' +
              rel.falhas + ' falha(s)</div></div></div>';
          }).join('')
        : '<div class="relatorioSemDados">Sem dados: nenhuma campanha foi criada ainda.</div>';
    }
  } catch (e) {
    if (seq !== relatorioSeq) return;
    grade.innerHTML = '<div class="relatorioSemDados">Não consegui carregar o relatório: ' +
      esc(e.message) + '. Toca em Atualizar para tentar de novo.</div>';
  }
}
/* ===== ETAPA 3: robo de atendimento (tela Configuracoes + ficha) =====
   O robo nasce DESLIGADO: esta tela so mostra/edita a config; nada e
   enviado automaticamente ate o Guaraci marcar "Ligar o robo" e salvar. */
let roboConfigAtual = null, roboRegrasEdit = [], roboSuja = false, roboSalvando = false;
let roboEstadoConversa = null, roboEstadoTel = '', roboEstadoTs = 0;
function roboDigitou() {
  roboSuja = true;
  const f = document.getElementById('roboFeedback');
  if (f) { f.textContent = '✏️ Alterações não salvas — toca em Salvar configuração do robô.'; f.className = 'fichaFeedback aviso'; }
}
function pintarAvisoRobo(ligado, dentroHorario) {
  const aviso = document.getElementById('roboAviso');
  if (!aviso) return;
  if (ligado) {
    aviso.className = 'roboAviso ligado';
    aviso.textContent = '🔴 Robô LIGADO — ele responde automaticamente quem chamar' +
      (dentroHorario === false ? ' (agora está fora do horário: manda a mensagem de fora de horário).' : '.');
  } else {
    aviso.className = 'roboAviso desligado';
    aviso.textContent = '⏸️ Robô DESLIGADO — nenhuma mensagem automática está sendo enviada. Edita os textos e liga aqui quando quiser.';
  }
}
function renderizarRegrasRobo() {
  const caixa = document.getElementById('roboRegras');
  if (!caixa) return;
  if (!roboRegrasEdit.length) {
    caixa.innerHTML = '<p class="roboDica">Nenhuma regra ainda. Ex.: palavra "preço" → resposta com os valores.</p>';
    return;
  }
  caixa.innerHTML = roboRegrasEdit.map(function(r, i) {
    return '<div class="roboRegra">' +
      '<input class="campoRobo" maxlength="60" placeholder="Palavra-chave" value="' + esc(r.palavra) + '" oninput="roboRegrasEdit[' + i + '].palavra=this.value;roboDigitou()">' +
      '<textarea class="campoRobo" rows="2" maxlength="1000" placeholder="Resposta automática" oninput="roboRegrasEdit[' + i + '].resposta=this.value;roboDigitou()">' + esc(r.resposta) + '</textarea>' +
      '<button onclick="removerRegraRobo(' + i + ')">Apagar</button></div>';
  }).join('');
}
function adicionarRegraRobo() { roboRegrasEdit.push({ palavra: '', resposta: '' }); roboDigitou(); renderizarRegrasRobo(); }
function removerRegraRobo(i) { roboRegrasEdit.splice(i, 1); roboDigitou(); renderizarRegrasRobo(); }
function preencherRoboConfig(cfg) {
  roboConfigAtual = cfg;
  const por = function(id, v) { const el = document.getElementById(id); if (el) el.value = v == null ? '' : v; };
  const ligado = document.getElementById('roboLigado');
  if (ligado) ligado.checked = cfg.ligado === true;
  por('roboBoasVindas', cfg.boasVindas);
  por('roboMenuTexto', cfg.menuTexto);
  por('roboTransferencia', cfg.transferencia);
  por('roboForaHorario', cfg.foraHorario);
  (cfg.opcoes || []).slice(0, 3).forEach(function(o, i) {
    por('roboOpTitulo' + i, o.titulo);
    if (i < 2) por('roboOpResposta' + i, o.resposta);
  });
  const horario = cfg.horario || { dias: [], inicio: '08:00', fim: '18:00' };
  for (let d = 0; d <= 6; d++) {
    const el = document.getElementById('roboDia' + d);
    if (el) el.checked = (horario.dias || []).indexOf(d) !== -1;
  }
  por('roboInicio', horario.inicio);
  por('roboFim', horario.fim);
  roboRegrasEdit = (cfg.regras || []).map(function(r) { return { palavra: r.palavra, resposta: r.resposta }; });
  renderizarRegrasRobo();
}
async function carregarRoboConfig() {
  if (roboSuja && roboConfigAtual) return; // nao perde edicao nao salva
  try {
    const r = await fetch('/api/robo/config', { cache: 'no-store' });
    const d = await r.json();
    if (r.status === 401) { location.href = '/login'; return; }
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao carregar');
    preencherRoboConfig(d.config);
    pintarAvisoRobo(d.config.ligado === true, d.dentroHorario);
    const f = document.getElementById('roboFeedback');
    if (f && d.semBanco) { f.textContent = '⚠️ Sem banco agora: se salvar, vale até o servidor reiniciar (e o robô volta desligado).'; f.className = 'fichaFeedback aviso'; }
  } catch (e) {
    const f = document.getElementById('roboFeedback');
    if (f) { f.textContent = '⚠️ Não consegui carregar a configuração do robô: ' + e.message; f.className = 'fichaFeedback erro'; }
  }
}
async function salvarRoboConfig() {
  if (roboSalvando) return;
  const val = function(id) { const el = document.getElementById(id); return el ? el.value : ''; };
  const ligadoEl = document.getElementById('roboLigado');
  const ligado = !!(ligadoEl && ligadoEl.checked);
  const estavaLigado = !!(roboConfigAtual && roboConfigAtual.ligado);
  if (ligado && !estavaLigado &&
      !confirm('Ligar o robô agora?\\n\\nEle vai responder AUTOMATICAMENTE quem chamar no WhatsApp: boas-vindas, menu, fora de horário e palavras-chave, com os textos desta tela.\\n\\nDá pra desligar aqui a qualquer momento.'))
    return;
  const dias = [];
  for (let d = 0; d <= 6; d++) { const el = document.getElementById('roboDia' + d); if (el && el.checked) dias.push(d); }
  const corpo = {
    ligado: ligado,
    boasVindas: val('roboBoasVindas'),
    menuTexto: val('roboMenuTexto'),
    opcoes: [
      { id: 'comprar', titulo: val('roboOpTitulo0'), resposta: val('roboOpResposta0') },
      { id: 'visita', titulo: val('roboOpTitulo1'), resposta: val('roboOpResposta1') },
      { id: 'corretor', titulo: val('roboOpTitulo2'), resposta: '' }
    ],
    transferencia: val('roboTransferencia'),
    foraHorario: val('roboForaHorario'),
    horario: { dias: dias, inicio: val('roboInicio') || '08:00', fim: val('roboFim') || '18:00' },
    regras: roboRegrasEdit.filter(function(r) { return r.palavra.trim() && r.resposta.trim(); })
  };
  roboSalvando = true;
  const btn = document.getElementById('btnSalvarRobo');
  if (btn) { btn.disabled = true; btn.textContent = 'Salvando...'; }
  try {
    const r = await fetch('/api/robo/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo) });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao salvar');
    roboSuja = false;
    preencherRoboConfig(d.config);
    pintarAvisoRobo(d.config.ligado === true);
    const f = document.getElementById('roboFeedback');
    if (f) {
      f.textContent = (d.config.ligado ? '🔴 Robô ligado e configuração salva.' : '⏸️ Configuração salva. Robô continua DESLIGADO.') +
        (d.semBanco ? ' (sem banco: vale até o servidor reiniciar)' : '');
      f.className = 'fichaFeedback ok';
    }
    roboEstadoTs = 0; atualizarRoboFicha(true);
  } catch (e) {
    const f = document.getElementById('roboFeedback');
    if (f) { f.textContent = '⚠️ Não salvou: ' + e.message + ' Os textos continuam aqui, tenta de novo.'; f.className = 'fichaFeedback erro'; }
  } finally {
    roboSalvando = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Salvar configuração do robô'; }
  }
}
function atualizarPreviaAssinatura() {
  const ligada = document.getElementById('assinaturaLigada');
  const nomeEl = document.getElementById('assinaturaNome');
  const previa = document.getElementById('previaAssinatura');
  if (!previa || !nomeEl) return;
  const nome = nomeEl.value.trim();
  if (ligada && !ligada.checked) { previa.textContent = 'Oi, tudo bem? (sem assinatura)'; return; }
  if (!nome) { previa.textContent = 'Escreve o nome da assinatura pra ver como fica.'; return; }
  previa.innerHTML = '<span style="font-size:12px;color:#667781">' + esc(nome) + ':</span>' +
    String.fromCharCode(10) + 'Oi, tudo bem?';
}
async function carregarAssinatura() {
  try {
    const r = await fetch('/api/assinatura', { cache: 'no-store' });
    const d = await r.json();
    if (r.status === 401) { location.href = '/login'; return; }
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao carregar');
    const ligada = document.getElementById('assinaturaLigada');
    const nomeEl = document.getElementById('assinaturaNome');
    if (ligada) ligada.checked = d.ligada !== false;
    if (nomeEl && d.nome) nomeEl.value = d.nome;
    atualizarPreviaAssinatura();
    if (d.erroCarga) {
      const f = document.getElementById('assinaturaFeedback');
      if (f) { f.textContent = '⚠️ Não consegui ler a assinatura guardada no banco (' + d.erroCarga + '). Mostrando a atual da memória; recarrega pra tentar de novo antes de salvar.'; f.className = 'fichaFeedback erro'; }
    }
  } catch (e) {
    const f = document.getElementById('assinaturaFeedback');
    if (f) { f.textContent = '⚠️ Não consegui carregar a assinatura: ' + e.message; f.className = 'fichaFeedback erro'; }
  }
}
async function salvarAssinatura() {
  const ligada = document.getElementById('assinaturaLigada');
  const nomeEl = document.getElementById('assinaturaNome');
  const btn = document.getElementById('btnSalvarAssinatura');
  const f = document.getElementById('assinaturaFeedback');
  if (nomeEl && !nomeEl.value.trim()) {
    if (f) { f.textContent = '⚠️ Escreve o nome da assinatura antes de salvar.'; f.className = 'fichaFeedback erro'; }
    nomeEl.focus();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = 'Salvando...'; }
  try {
    const r = await fetch('/api/assinatura', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ligada: !!(ligada && ligada.checked), nome: nomeEl ? nomeEl.value.trim() : '' }) });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao salvar');
    if (f) {
      f.textContent = (d.ligada ? '✍️ Assinatura ligada: ' + d.nome + ':' : '⏸️ Assinatura desligada.') +
        (d.semBanco ? ' (sem banco: vale até o servidor reiniciar)' : '');
      f.className = 'fichaFeedback ok';
    }
    atualizarPreviaAssinatura();
  } catch (e) {
    if (f) { f.textContent = '⚠️ Não salvou: ' + e.message + ' O que você digitou continua aqui.'; f.className = 'fichaFeedback erro'; }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Salvar assinatura'; }
  }
}

let arquivoBackupRestaurar = null;
function formatarTamanhoBackup(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace('.', ',') + ' KB';
  return (n / (1024 * 1024)).toFixed(1).replace('.', ',') + ' MB';
}
function formatarDataBackup(ts) {
  try { return new Date(Number(ts)).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }); }
  catch (e) { return new Date(Number(ts)).toLocaleString('pt-BR'); }
}
function rotuloTipoBackup(tipo) {
  if (tipo === 'automatico') return '🤖 Automático';
  if (tipo === 'pre-restauracao') return '🛟 Antes de restaurar';
  return '👆 Manual';
}
async function carregarBackup() {
  const ultimo = document.getElementById('backupUltimo');
  const lista = document.getElementById('backupLista');
  if (!ultimo || !lista) return;
  try {
    const r = await fetch('/api/backup', { cache: 'no-store' });
    const d = await r.json();
    if (r.status === 401) { location.href = '/login'; return; }
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao carregar');
    if (d.semBanco) { ultimo.textContent = '⚠️ Sem banco de dados conectado.'; lista.innerHTML = ''; return; }
    const diasSemBaixar = d.ultimoDownload ? Math.floor((Date.now() - d.ultimoDownload) / 86400000) : null;
    const lembreteDownload = !d.ultimoDownload
      ? '<div style="background:#fff8e6;border:1px solid #ecd9ae;border-radius:10px;padding:10px 12px;margin-top:10px">⚠️ Você ainda não baixou nenhum backup. O automático fica no <b>mesmo banco</b>: se o banco for perdido, ele vai junto. <b>Só o arquivo baixado e guardado fora do painel protege de verdade.</b> Toca em <b>Baixar backup agora</b> e guarda no celular ou computador.</div>'
      : (diasSemBaixar >= 7
        ? '<div style="background:#fff8e6;border:1px solid #ecd9ae;border-radius:10px;padding:10px 12px;margin-top:10px">⏰ Faz ' + diasSemBaixar + ' dias que você não baixa um backup (último download: <b>' + esc(formatarDataBackup(d.ultimoDownload)) + '</b>). O automático fica no mesmo banco; baixa um arquivo novo e guarda fora do painel.</div>'
        : '<div style="color:#667781;font-size:13px;margin-top:8px">Último download pra guardar fora: <b>' + esc(formatarDataBackup(d.ultimoDownload)) + '</b>. O automático fica no mesmo banco — o arquivo baixado é a proteção de verdade.</div>');
    ultimo.innerHTML = (d.ultimoAutomatico
      ? 'Último backup automático: <b>' + esc(formatarDataBackup(d.ultimoAutomatico.criadoEm)) + '</b> (' + esc(formatarTamanhoBackup(d.ultimoAutomatico.tamanho)) + ')'
      : 'Ainda não há backup automático. Ele é gerado de madrugada, ou na primeira abertura do dia.') + lembreteDownload;
    if (!d.backups.length) { lista.innerHTML = '<p>Nenhum backup guardado ainda. Toca em <b>Baixar backup agora</b> pra gerar o primeiro.</p>'; return; }
    lista.innerHTML = '<div class="roboRotulo">Backups guardados no painel</div>' + d.backups.map(function(b) {
      return '<div style="display:flex;gap:8px;align-items:center;justify-content:space-between;border:1px solid #e5e7eb;border-radius:10px;padding:10px 12px;margin-bottom:8px;flex-wrap:wrap">' +
        '<div style="min-width:0"><b>' + esc(rotuloTipoBackup(b.tipo)) + '</b><br><span style="color:#667781;font-size:13px">' + esc(formatarDataBackup(b.criadoEm)) + ' • ' + esc(formatarTamanhoBackup(b.tamanho)) + '</span></div>' +
        '<div style="display:flex;gap:8px"><button class="botaoTela secundario" onclick="baixarBackupGuardado(' + Number(b.id) + ')">⬇️ Baixar</button>' +
        '<button class="botaoTela secundario" onclick="excluirBackupGuardado(' + Number(b.id) + ')">Excluir</button></div></div>';
    }).join('');
  } catch (e) {
    ultimo.textContent = '⚠️ Não consegui carregar os backups: ' + e.message;
  }
}
async function baixarArquivoBackup(url, nomePadrao) {
  // POST: gerar/guardar/registrar backup e acao, nao leitura (GET).
  const r = await fetch(url, { method: 'POST', cache: 'no-store' });
  if (r.status === 401) { location.href = '/login'; throw new Error('sem login'); }
  if (!r.ok) { const d = await r.json().catch(function() { return {}; }); throw new Error(d.erro || 'erro ao baixar'); }
  const cab = r.headers.get('Content-Disposition') || '';
  const m = cab.match(/filename="([^"]+)"/);
  const blob = await r.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = m ? m[1] : nomePadrao;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function() { URL.revokeObjectURL(a.href); }, 4000);
}
async function baixarBackupAgora() {
  const btn = document.getElementById('btnBaixarBackup');
  const f = document.getElementById('backupFeedback');
  if (btn) { btn.disabled = true; btn.textContent = 'Gerando backup...'; }
  try {
    await baixarArquivoBackup('/api/backup/baixar', 'backup-painel.json');
    if (f) { f.textContent = '✅ Backup baixado. Guarda esse arquivo fora do painel (celular ou computador).'; f.className = 'fichaFeedback ok'; }
    carregarBackup();
  } catch (e) {
    if (f) { f.textContent = '⚠️ Não consegui baixar: ' + e.message; f.className = 'fichaFeedback erro'; }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '⬇️ Baixar backup agora'; }
  }
}
async function baixarBackupGuardado(id) {
  const f = document.getElementById('backupFeedback');
  try {
    await baixarArquivoBackup('/api/backup/' + id + '/baixar', 'backup-painel.json');
    if (f) { f.textContent = '✅ Backup baixado.'; f.className = 'fichaFeedback ok'; }
  } catch (e) {
    if (f) { f.textContent = '⚠️ Não consegui baixar: ' + e.message; f.className = 'fichaFeedback erro'; }
  }
}
async function excluirBackupGuardado(id) {
  if (!confirm('Excluir esse backup guardado? Isso não apaga conversa nenhuma, só a cópia de segurança.')) return;
  const f = document.getElementById('backupFeedback');
  try {
    const r = await fetch('/api/backup/' + id + '/excluir', { method: 'POST' });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao excluir');
    if (f) { f.textContent = '🗑️ Backup excluído.'; f.className = 'fichaFeedback ok'; }
    carregarBackup();
  } catch (e) {
    if (f) { f.textContent = '⚠️ Não consegui excluir: ' + e.message; f.className = 'fichaFeedback erro'; }
  }
}
function atualizarBotaoRestaurar() {
  const btn = document.getElementById('btnRestaurarBackup');
  const campo = document.getElementById('confirmacaoRestaurar');
  if (btn) btn.disabled = !(arquivoBackupRestaurar && campo && campo.value.trim() === 'RESTAURAR');
}
async function selecionarArquivoRestaurar(input) {
  const info = document.getElementById('backupRestaurarInfo');
  arquivoBackupRestaurar = null;
  atualizarBotaoRestaurar();
  const arquivo = input && input.files && input.files[0];
  if (!arquivo) { if (info) info.textContent = ''; return; }
  try {
    const texto = await arquivo.text();
    const dados = JSON.parse(texto);
    if (!dados || dados.formato !== 'backup-painel-guaraci' || !dados.tabelas)
      throw new Error('esse arquivo não é um backup do painel');
    arquivoBackupRestaurar = { texto: texto, dados: dados };
    const contagens = dados.contagens || {};
    const resumo = Object.keys(contagens).sort().map(function(t) { return t + ': ' + contagens[t]; }).join(' • ');
    if (info) info.innerHTML = 'Arquivo: <b>' + esc(arquivo.name) + '</b><br>Gerado em: <b>' +
      esc(formatarDataBackup(dados.geradoEmTs || Date.parse(dados.geradoEm))) + '</b><br>' + esc(resumo) +
      '<br>Se estiver certo, digita <b>RESTAURAR</b> aqui embaixo e toca no botão.';
  } catch (e) {
    if (info) info.textContent = '⚠️ Não consegui ler esse arquivo: ' + e.message;
  }
  atualizarBotaoRestaurar();
}
async function confirmarRestaurarBackup() {
  if (!arquivoBackupRestaurar) return;
  const campo = document.getElementById('confirmacaoRestaurar');
  if (!campo || campo.value.trim() !== 'RESTAURAR') return;
  if (!confirm('Tem certeza? Os dados atuais serão trocados pelos do arquivo. Uma cópia do estado atual fica guardada antes.')) return;
  const btn = document.getElementById('btnRestaurarBackup');
  const f = document.getElementById('backupFeedback');
  if (btn) { btn.disabled = true; btn.textContent = 'Restaurando...'; }
  try {
    let r = await fetch('/api/backup/restaurar', { method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-Confirmacao-Restaurar': 'RESTAURAR' },
      body: arquivoBackupRestaurar.texto });
    let d = await r.json();
    if (r.status === 409 && d && d.semChecksum) {
      if (!confirm(d.erro + '\\n\\nConfia 100% nesse arquivo e quer restaurar mesmo assim?')) throw new Error('Restauração cancelada: backup sem soma de verificação.');
      r = await fetch('/api/backup/restaurar', { method: 'POST',
        headers: { 'Content-Type': 'text/plain', 'X-Confirmacao-Restaurar': 'RESTAURAR', 'X-Confirmacao-Sem-Checksum': 'RESTAURAR-SEM-CHECKSUM' },
        body: arquivoBackupRestaurar.texto });
      d = await r.json();
    }
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao restaurar');
    if (f) { f.textContent = '✅ Backup restaurado! Tabelas: ' + Object.keys(d.restauradas || {}).join(', ') +
      ((d.criadas || []).length ? '. Criadas no banco novo: ' + d.criadas.join(', ') : '') +
      ((d.ignoradas || []).length ? '. Ignoradas: ' + d.ignoradas.join(', ') : '') +
      ((d.noBancoSemBackup || []).length ? '. No banco sem backup (mantidas): ' + d.noBancoSemBackup.join(', ') : '') +
      '. A cópia do estado anterior ficou guardada na lista. Fecha e abre o aplicativo pra ver tudo atualizado.'; f.className = 'fichaFeedback ok'; }
    campo.value = ''; arquivoBackupRestaurar = null;
    const info = document.getElementById('backupRestaurarInfo');
    if (info) info.textContent = '';
    carregarBackup();
  } catch (e) {
    if (f) { f.textContent = '⚠️ ' + e.message; f.className = 'fichaFeedback erro'; }
  } finally {
    if (btn) btn.textContent = '♻️ Restaurar este backup';
    atualizarBotaoRestaurar();
  }
}
function pintarRoboFicha() {
  const caixa = document.getElementById('roboFicha');
  const btnTopo = document.getElementById('btnRoboConversa');
  if (!atual || !roboEstadoConversa || roboEstadoTel !== atual) {
    if (caixa) caixa.innerHTML = '';
    if (btnTopo) btnTopo.style.display = 'none';
    return;
  }
  const e = roboEstadoConversa;
  let texto, rotuloBotao, classe = '';
  if (!e.ligado) {
    texto = '⏸️ Robô desligado no painel inteiro (Configurações).';
    rotuloBotao = e.pausado ? 'Reativar robô nesta conversa' : 'Pausar robô nesta conversa';
    classe = e.pausado ? ' reativar' : '';
  } else if (e.pausado) {
    texto = '⏸️ Robô pausado nesta conversa' + (e.motivo ? ' (' + e.motivo + ')' : '') + '. Ele não responde este cliente.';
    rotuloBotao = '▶️ Reativar robô nesta conversa';
    classe = ' reativar';
  } else {
    texto = '🤖 Robô ativo nesta conversa. Se você responder manualmente, ele pausa sozinho.';
    rotuloBotao = '⏸️ Pausar robô nesta conversa';
  }
  if (caixa) caixa.innerHTML = '<div class="fichaRotulo">Robô de atendimento</div>' +
    '<div class="roboFichaTexto">' + esc(texto) + '</div>' +
    '<button class="btnRoboFicha' + classe + '" onclick="alternarRoboConversa()">' + esc(rotuloBotao) + '</button>';
  if (btnTopo) {
    btnTopo.style.display = '';
    btnTopo.textContent = !e.ligado ? '🤖 Robô desligado' : (e.pausado ? '🤖 Pausado — reativar' : '🤖 Robô ativo');
    btnTopo.title = texto;
  }
}
async function atualizarRoboFicha(forcar) {
  if (!atual) { roboEstadoConversa = null; roboEstadoTel = ''; pintarRoboFicha(); return; }
  if (!forcar && roboEstadoTel === atual && Date.now() - roboEstadoTs < 10000) return;
  const tel = atual;
  roboEstadoTs = Date.now();
  try {
    const r = await fetch('/api/robo/conversa/' + encodeURIComponent(tel), { cache: 'no-store' });
    const d = await r.json();
    if (!r.ok || d.erro) return;
    if (atual !== tel) return;
    roboEstadoConversa = d; roboEstadoTel = tel;
    pintarRoboFicha();
  } catch (e) {}
}
async function alternarRoboConversa() {
  if (!atual || !roboEstadoConversa) return;
  const tel = atual, pausar = !roboEstadoConversa.pausado;
  try {
    const r = await fetch('/api/robo/conversa', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ telefone: tel, pausado: pausar }) });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro');
    roboEstadoConversa = d; roboEstadoTel = tel; roboEstadoTs = Date.now();
    pintarRoboFicha();
  } catch (e) { alert('Não consegui ' + (pausar ? 'pausar' : 'reativar') + ' o robô: ' + e.message); }
}
/* ===== ETAPA 4: campanhas (tela) =====
   Reaproveita o fluxo de modelos do disparo (campos, previa, Escolher
   foto/media id) com prefixo proprio (varCampanha), pra nao misturar
   com o modal de disparo. Criar exige confirmacao com o total exato de
   destinatarios; o servidor confere esse total de novo. */
let campanhaTotalPublico = null;
let campanhaDescricaoPublico = '';
let campanhaExcluidosPublico = null;
let campanhaContagemTimer = null;
let campanhaContagemSeq = 0;
let campanhaCriando = false;
let campanhasFalhasAbertas = {};
function alternarListaModelosCampanha() {
  document.getElementById('listaModelosCampanha').classList.toggle('aberta');
}
function mostrarPreviaCampanha(i) {
  const m = modelosLista[i]; if (!m) return;
  const c = document.getElementById('previaModeloCampanha');
  const valores = modeloCampanhaObj && modeloCampanhaObj.nome === m.nome ? coletarValoresModelo('varCampanha') : {};
  c.innerHTML = '<div class="previaTitulo">👀 Prévia: ' + esc(m.nome) + '</div>' + esc(textoPreviaModelo(m, valores));
  c.style.display = 'block';
}
function escolherModeloCampanha(i) {
  const m = modelosLista[i]; if (!m) return;
  modeloCampanhaEscolhido = m.nome; modeloCampanhaObj = m;
  document.getElementById('modeloCampanhaBtn').textContent = m.nome + ' ▾';
  document.getElementById('listaModelosCampanha').classList.remove('aberta');
  renderizarVariaveisCampanha(); mostrarPreviaCampanha(i);
}
function renderizarVariaveisCampanha() {
  const caixa = document.getElementById('variaveisModeloCampanha'); if (!caixa) return;
  if (!modeloCampanhaObj) { caixa.style.display = 'none'; caixa.innerHTML = ''; return; }
  caixa.innerHTML = camposVariaveisHtml(modeloCampanhaObj, 'varCampanha', true);
  caixa.style.display = 'block'; atualizarPreviaCampanha();
}
function atualizarPreviaCampanha() {
  if (!modeloCampanhaObj) return;
  const valores = coletarValoresModelo('varCampanha');
  const el = document.getElementById('varCampanhaPrevia');
  if (el) el.textContent = textoPreviaModelo(modeloCampanhaObj, valores);
  const caixa = document.getElementById('previaModeloCampanha');
  if (caixa && caixa.style.display !== 'none')
    caixa.innerHTML = '<div class="previaTitulo">👀 Prévia: ' + esc(modeloCampanhaObj.nome) + '</div>' +
      esc(textoPreviaModelo(modeloCampanhaObj, valores));
}
function valorPublicoCampanha() {
  const tipo = document.getElementById('campanhaPublicoTipo').value;
  if (tipo === 'etiqueta') return document.getElementById('campanhaPublicoEtiqueta').value;
  if (tipo === 'interesse') return document.getElementById('campanhaPublicoInteresse').value.trim();
  return '';
}
function mudouPublicoCampanha() {
  const tipo = document.getElementById('campanhaPublicoTipo').value;
  document.getElementById('campanhaPublicoEtiquetaCaixa').style.display = tipo === 'etiqueta' ? '' : 'none';
  document.getElementById('campanhaPublicoInteresseCaixa').style.display = tipo === 'interesse' ? '' : 'none';
  atualizarContagemCampanha();
}
function mudouQuandoCampanha() {
  const agendar = document.getElementById('campanhaAgendar').checked;
  const campo = document.getElementById('campanhaQuandoData');
  campo.style.display = agendar ? '' : 'none';
  if (agendar && !campo.value) {
    const daquiUmaHora = new Date(Date.now() + 60 * 60 * 1000);
    const partes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(daquiUmaHora);
    const p = {};
    partes.forEach(function(x) { p[x.type] = x.value; });
    campo.value = p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute;
  }
}
function atualizarContagemCampanha() {
  if (campanhaContagemTimer) clearTimeout(campanhaContagemTimer);
  const minhaSeqContagem = ++campanhaContagemSeq;
  campanhaTotalPublico = null; // trocar o publico invalida a contagem anterior na hora
  const caixaImediata = document.getElementById('campanhaContagem');
  if (caixaImediata) caixaImediata.textContent = 'Contando o público...';
  campanhaContagemTimer = setTimeout(async function() {
    const caixa = document.getElementById('campanhaContagem');
    if (!caixa) return;
    const tipo = document.getElementById('campanhaPublicoTipo').value;
    const valor = valorPublicoCampanha();
    if (tipo === 'interesse' && !valor) {
      campanhaTotalPublico = null;
      caixa.innerHTML = 'Escreve o interesse pra ver quantos contatos entram.';
      return;
    }
    caixa.textContent = 'Contando o público...';
    try {
      const r = await fetch('/api/campanhas/publico?tipo=' + encodeURIComponent(tipo) +
        '&valor=' + encodeURIComponent(valor), { cache: 'no-store' });
      const d = await r.json();
      if (minhaSeqContagem !== campanhaContagemSeq) return; // resposta velha nao sobrescreve a nova
      if (!r.ok || d.erro) throw new Error(d.erro || 'erro ao contar');
      campanhaTotalPublico = d.total;
      campanhaDescricaoPublico = d.descricao;
      campanhaExcluidosPublico = d.excluidos;
      const ex = d.excluidos || {};
      const fora = [];
      if (ex.optout) fora.push(ex.optout + ' descadastrado(s)');
      if (ex.listaNegra) fora.push(ex.listaNegra + ' na lista negra');
      if (ex.invalidos) fora.push(ex.invalidos + ' com número inválido');
      caixa.innerHTML = '<b>' + d.total + '</b> destinatário(s) — ' + esc(d.descricao) +
        (fora.length ? '<br><span style="color:#667781;font-size:13.5px">Fora da campanha: ' + esc(fora.join(', ')) + '.</span>' : '') +
        (d.amostra && d.amostra.length
          ? '<br><span style="color:#667781;font-size:13.5px">Ex.: ' +
            esc(d.amostra.slice(0, 5).map(function(a) { return a.nome || a.telefone; }).join(', ')) + '</span>' : '');
    } catch (e) {
      if (minhaSeqContagem !== campanhaContagemSeq) return;
      campanhaTotalPublico = null;
      caixa.textContent = 'Não consegui contar o público: ' + e.message;
    }
  }, 350);
}
async function carregarOpcoesCampanha() {
  try {
    const r = await fetch('/api/campanhas/opcoes', { cache: 'no-store' });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro');
    const sel = document.getElementById('campanhaPublicoEtiqueta');
    const atualSel = sel.value;
    sel.innerHTML = (d.etiquetas || []).map(function(e) {
      return '<option value="' + e.indice + '">' + esc(e.nome) + ' (' + e.total + ' contatos)</option>';
    }).join('');
    if (atualSel !== '') sel.value = atualSel;
    if (sel.value !== atualSel) atualizarContagemCampanha();
    document.getElementById('campanhaInteresses').innerHTML = (d.interesses || []).map(function(i) {
      return '<option value="' + esc(i.interesse) + '">';
    }).join('');
  } catch (e) { /* contagem abaixo mostra o erro se persistir */ }
}
let campanhaChaveIdempotencia = '';
async function criarCampanha() {
  if (campanhaCriando) return;
  const feedback = document.getElementById('campanhaFeedback');
  const mostrarErro = function(msg) { feedback.textContent = '⚠️ ' + msg; feedback.className = 'fichaFeedback erro'; };
  if (!modeloCampanhaEscolhido) return mostrarErro('Escolhe o modelo aprovado primeiro.');
  if (modeloCampanhaObj && modeloCampanhaObj.naoSuportado) return mostrarErro(modeloCampanhaObj.naoSuportado);
  if (subindoMidiaModelo) return mostrarErro('Espera a foto terminar de subir e tenta de novo.');
  const valores = coletarValoresModelo('varCampanha');
  if (modeloCampanhaObj) {
    const faltando = faltandoModelo(modeloCampanhaObj, valores);
    if (faltando.length) {
      renderizarVariaveisCampanha();
      return mostrarErro('Falta preencher: ' + faltando.map(function(v) { return v.rotulo; }).join(', ') + '.');
    }
  }
  if (campanhaTotalPublico === null) {
    atualizarContagemCampanha();
    return mostrarErro('Espera a contagem do público terminar e tenta de novo.');
  }
  if (!campanhaTotalPublico)
    return mostrarErro('Ninguém vai receber com esse público. Troca a etiqueta/interesse ou confere os descadastrados.');
  const agendar = document.getElementById('campanhaAgendar').checked;
  const quando = agendar ? document.getElementById('campanhaQuandoData').value : '';
  if (agendar && !quando) return mostrarErro('Escolhe a data e a hora do agendamento.');
  const ex = campanhaExcluidosPublico || {};
  const foraTotal = (ex.optout || 0) + (ex.listaNegra || 0) + (ex.invalidos || 0);
  const confirmado = confirm(
    'Criar a campanha com o modelo "' + modeloCampanhaEscolhido + '" para ' +
    campanhaTotalPublico + ' destinatário(s)?\\n\\nPúblico: ' + campanhaDescricaoPublico +
    (foraTotal ? '\\nFora: ' + foraTotal + ' (descadastrados, lista negra ou número inválido)' : '') +
    '\\nQuando: ' + (agendar ? 'agendada para ' + quando.replace('T', ' às ') + ' (horário de Brasília)' : 'enviar agora, em lotes com pausa entre as mensagens') +
    '\\n\\nQuem responder SAIR sai das próximas campanhas.');
  if (!confirmado) return;
  if (!campanhaChaveIdempotencia)
    campanhaChaveIdempotencia = 'campanha-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  campanhaCriando = true;
  const btn = document.getElementById('btnCriarCampanha');
  btn.disabled = true; btn.textContent = 'Criando...';
  try {
    const r = await fetch('/api/campanhas', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nome: document.getElementById('campanhaNome').value.trim(),
        modelo: modeloCampanhaEscolhido,
        idioma: modeloCampanhaObj ? modeloCampanhaObj.idioma : undefined,
        variaveis: valores,
        publicoTipo: document.getElementById('campanhaPublicoTipo').value,
        publicoValor: valorPublicoCampanha(),
        agendarPara: agendar ? quando : null,
        confirmadoTotal: campanhaTotalPublico,
        chaveIdempotencia: campanhaChaveIdempotencia
      }) });
    const d = await r.json();
    if (!r.ok || d.erro) {
      if (d.totalAtual !== undefined) atualizarContagemCampanha();
      throw new Error(d.erro || 'erro ao criar');
    }
    feedback.textContent = d.campanha.status === 'agendada'
      ? '🗓️ Campanha agendada para ' + formatarDataCampanha(d.campanha.agendadaPara) + ' com ' + d.campanha.relatorio.total + ' destinatário(s).'
      : '📣 Campanha criada e enviando para ' + d.campanha.relatorio.total + ' destinatário(s), em lotes. Acompanhe o progresso aqui embaixo.';
    feedback.className = 'fichaFeedback ok';
    document.getElementById('campanhaNome').value = '';
    campanhaChaveIdempotencia = '';
    carregarListaCampanhas();
  } catch (e) { mostrarErro('Não criou: ' + e.message); }
  finally { campanhaCriando = false; btn.disabled = false; btn.textContent = 'Criar campanha'; }
}
function formatarDataCampanha(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo',
      day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch (e) { return new Date(ts).toLocaleString('pt-BR'); }
}
function formatarAtrasoCampanha(ms) {
  if (!ms || ms < 60000) return 'menos de 1 minuto';
  const minutos = Math.round(ms / 60000);
  if (minutos < 60) return minutos + ' minuto(s)';
  const horas = Math.floor(minutos / 60), resto = minutos % 60;
  if (horas < 24) return horas + 'h' + (resto ? String(resto).padStart(2, '0') : '');
  return Math.floor(horas / 24) + ' dia(s) e ' + (horas % 24) + 'h';
}
function rotuloStatusCampanha(c) {
  const mapa = { agendada: '🗓️ Agendada', enviando: '📣 Enviando', pausada: '⏸️ Pausada',
    concluida: '✅ Concluída', cancelada: '🚫 Cancelada', atrasada: '⏰ Atrasada' };
  return mapa[c.statusExibicao] || c.statusExibicao;
}
function renderizarCampanhas(lista, semBanco) {
  const caixa = document.getElementById('listaCampanhas');
  if (!caixa) return;
  if (!lista.length) {
    caixa.innerHTML = '<p>Nenhuma campanha ainda. Cria a primeira aqui em cima — nada é enviado sem você confirmar o total.</p>';
    return;
  }
  caixa.innerHTML = (semBanco
    ? '<p style="color:#8a5a00"><b>Sem banco de dados agora:</b> as campanhas ficam só na memória e somem se o servidor reiniciar.</p>' : '') +
    lista.map(function(c) {
      const r = c.relatorio;
      const pct = r.total ? Math.round(r.processados / r.total * 100) : 0;
      const numeros = [
        ['Total', r.total], ['Enviados', r.enviados], ['Entregues', r.entregues],
        ['Lidos', r.lidos], ['Respondidos', r.respondidos], ['Falhas', r.falhas],
        ['Excluídos', r.excluidos], ['Pendentes', r.pendentes]
      ].map(function(n) {
        return '<div class="campanhaNumero"><div class="valor">' + n[1] + '</div><div class="rotulo">' + n[0] + '</div></div>';
      }).join('');
      let acoes = '';
      if (c.status === 'enviando' || c.status === 'agendada')
        acoes += '<button class="btnPausarCampanha" onclick="acaoCampanha(\\'' + c.id + '\\',\\'pausar\\')">⏸️ Pausar</button>';
      if (c.status === 'pausada')
        acoes += '<button class="btnRetomarCampanha" onclick="acaoCampanha(\\'' + c.id + '\\',\\'retomar\\')">▶️ Retomar</button>';
      if (c.status === 'agendada' || c.status === 'enviando' || c.status === 'pausada')
        acoes += '<button class="btnCancelarCampanha" onclick="acaoCampanha(\\'' + c.id + '\\',\\'cancelar\\')">Cancelar campanha</button>';
      if (r.falhas)
        acoes += '<button class="btnFalhasCampanha" onclick="alternarFalhasCampanha(\\'' + c.id + '\\')">Ver falhas (' + r.falhas + ')</button>';
      const falhasHtml = r.falhas
        ? '<div class="campanhaFalhas" id="falhas-' + c.id + '" style="' +
          (campanhasFalhasAbertas[c.id] ? 'display:block' : '') + '">' +
          (c.falhasAmostra || []).map(function(f) {
            return '<div><b>' + esc(f.nome || f.telefone) + '</b> (' + esc(f.telefone) + '): ' + esc(f.erro || 'falhou') + '</div>';
          }).join('') +
          (r.falhas > (c.falhasAmostra || []).length
            ? '<div>... e mais ' + (r.falhas - c.falhasAmostra.length) + ' falha(s).</div>' : '') + '</div>'
        : '';
      return '<div class="campanhaItem"><h3>' + esc(c.nome) +
        '<span class="seloCampanha ' + esc(c.statusExibicao) + '">' + esc(rotuloStatusCampanha(c)) + '</span></h3>' +
        '<div class="campanhaMeta">Modelo <b>' + esc(c.modelo) + '</b> · ' + esc(c.publicoDescricao || '') +
        '<br>Criada em ' + formatarDataCampanha(c.criadaEm) + ' por ' + esc(c.criadaPor || 'Guaraci') +
        (c.agendadaPara ? '<br>Agendada para ' + formatarDataCampanha(c.agendadaPara) + ' (horário de Brasília)' : '') +
        (c.iniciadaEm ? '<br>Começou em ' + formatarDataCampanha(c.iniciadaEm) : '') +
        (c.atrasada ? '<br><b style="color:#b3261e">⏰ Começou atrasada (' + formatarAtrasoCampanha(c.atrasoMs) + ' depois do horário) — o servidor estava dormindo ou desligado.</b>' : '') +
        (c.concluidaEm && c.status === 'concluida' ? '<br>Terminou em ' + formatarDataCampanha(c.concluidaEm) : '') +
        '</div>' +
        (c.motivoPausa ? '<div class="campanhaPausaMotivo">⏸️ ' + esc(c.motivoPausa) + '</div>' : '') +
        '<div class="barraCampanhaFundo"><div class="barraCampanha" style="width:' + pct + '%"></div></div>' +
        '<div class="campanhaMeta">' + r.processados + ' de ' + r.total + ' processados (' + pct + '%)</div>' +
        '<div class="campanhaNumeros">' + numeros + '</div>' +
        (acoes ? '<div class="campanhaAcoes">' + acoes + '</div>' : '') + falhasHtml + '</div>';
    }).join('');
}
let carregandoListaCampanhas = false;
async function carregarListaCampanhas() {
  if (carregandoListaCampanhas) return;
  carregandoListaCampanhas = true;
  try {
    const r = await fetch('/api/campanhas', { cache: 'no-store' });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro');
    renderizarCampanhas(d.campanhas || [], d.semBanco);
  } catch (e) {
    const caixa = document.getElementById('listaCampanhas');
    if (caixa && !caixa.querySelector('.campanhaItem'))
      caixa.innerHTML = '<p>Não consegui carregar as campanhas: ' + esc(e.message) + '</p>';
  } finally { carregandoListaCampanhas = false; }
}
async function acaoCampanha(id, acao) {
  if (acao === 'cancelar' && !confirm('Cancelar essa campanha? Quem ainda não recebeu não recebe mais. Quem já recebeu, já era.')) return;
  try {
    const r = await fetch('/api/campanhas/' + encodeURIComponent(id) + '/' + acao,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro');
    carregarListaCampanhas();
  } catch (e) { alert('Não consegui ' + acao + ' a campanha: ' + e.message); }
}
function alternarFalhasCampanha(id) {
  campanhasFalhasAbertas[id] = !campanhasFalhasAbertas[id];
  const el = document.getElementById('falhas-' + id);
  if (el) el.style.display = campanhasFalhasAbertas[id] ? 'block' : 'none';
}
async function carregarOptoutCampanha() {
  const caixa = document.getElementById('listaOptout');
  if (!caixa) return;
  try {
    const r = await fetch('/api/campanhas/optout', { cache: 'no-store' });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro');
    const lista = d.descadastrados || [];
    caixa.innerHTML = lista.length ? lista.map(function(o) {
      return '<div class="linhaOptout"><div><b>' + esc(formatarTelefoneFicha(o.telefone)) + '</b>' +
        '<div class="motivo">' + esc(o.motivo || '') + (o.origem ? ' · ' + esc(o.origem) : '') +
        (o.ts ? ' · ' + formatarDataCampanha(o.ts) : '') + '</div></div>' +
        '<button class="btnRemoverOptout" onclick="removerOptoutCampanha(\\'' + o.telefone + '\\')">Tirar do descadastro</button></div>';
    }).join('') : '<p>Ninguém descadastrado. Quem responder SAIR ou PARAR entra aqui sozinho.</p>';
  } catch (e) { caixa.innerHTML = '<p>Não consegui carregar os descadastrados: ' + esc(e.message) + '</p>'; }
}
async function adicionarOptoutCampanha() {
  const campo = document.getElementById('optoutTelefone');
  const validado = validarTelefoneBRCliente(campo.value.trim());
  if (validado.erro) return alert('Telefone inválido: ' + validado.erro + '. Escreve com DDD, ex.: 11999999999.');
  const telefone = validado.telefone;
  try {
    const r = await fetch('/api/campanhas/optout', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ telefone: telefone }) });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro');
    campo.value = '';
    carregarOptoutCampanha(); atualizarContagemCampanha();
  } catch (e) { alert('Não consegui descadastrar: ' + e.message); }
}
async function removerOptoutCampanha(telefone) {
  if (!confirm('Tirar ' + formatarTelefoneFicha(telefone) + ' do descadastro? Essa pessoa volta a poder receber campanhas.')) return;
  try {
    const r = await fetch('/api/campanhas/optout/remover', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ telefone: telefone }) });
    const d = await r.json();
    if (!r.ok || d.erro) throw new Error(d.erro || 'erro');
    carregarOptoutCampanha(); atualizarContagemCampanha();
  } catch (e) { alert('Não consegui tirar do descadastro: ' + e.message); }
}
function carregarCampanhasTela() {
  carregarOpcoesCampanha().then(atualizarContagemCampanha);
  carregarListaCampanhas();
  carregarOptoutCampanha();
  if (!modeloCampanhaEscolhido) carregarModelos();
}
setInterval(function() {
  if (document.hidden || document.body.dataset.tela !== 'campanhas') return;
  carregarListaCampanhas();
}, 5000);
(function iniciarPlataforma() {
  atualizarClasseCelular();
  aplicarAbinhas();
  atualizarAcoesConversaMobile();
  const temTel = new URLSearchParams(window.location.search).get('tel');
  mostrarTela(temTel ? 'atendimento' : telaDoHash());
  atualizarFichaCliente(true);
  atualizarBadgeMenu();
  setInterval(function() {
    if (document.hidden) return;
    const telaAtualTimer = document.body.dataset.tela || 'atendimento';
    if (telaAtualTimer === 'atendimento') atualizarFichaCliente(false);
    if (telaAtualTimer === 'atendimento' || telaAtualTimer === 'configuracoes') atualizarRoboFicha(false);
    atualizarBadgeMenu();
  }, 3000);
})();

</script></body></html>`));
// Erro de corpo grande/JSON quebrado responde limpo, sem derrubar o
// servidor nem vazar detalhe interno. Webhook acima de ~2MB: 413 e log
// (a Meta reenvia; nada e processado pela metade).
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const grande = err && (err.type === 'entity.too.large' || err.status === 413);
  if (grande) {
    console.log('corpo grande demais recusado', req.method, req.path);
    return res.status(413).json({ erro: 'Arquivo/corpo grande demais pra essa ação.' });
  }
  if (err && err.type === 'entity.parse.failed')
    return res.status(400).json({ erro: 'Não consegui ler os dados enviados. Tenta de novo.' });
  console.log('erro nao tratado', req.method, req.path, err && err.message);
  res.status(500).json({ erro: 'Erro interno do painel. Tenta de novo daqui a pouco.' });
});
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('servidor de memória rodando na porta', PORT));
