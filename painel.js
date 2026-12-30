const express = require('express');
const app = express();
// Versao da pagina: muda a cada deploy importante. O cliente compara com
// /api/versao e recarrega sozinho se estiver com a pagina antiga (PWA/iOS
// segura o HTML em memoria/cache e os pontinhos/horario nao apareciam).
const VERSAO_PAINEL = '2026-12-30-carrega-fix-2';
app.disable('etag');
// HTML do painel e dados de conversa NUNCA podem vir de cache: sem isso o
// aplicativo instalado no iPhone mostra a tela velha depois de um deploy.
app.use((req, res, next) => {
  const paginaHtml = ['/', '/funil', '/lista-negra', '/disparos', '/login'].includes(req.path);
  const dadosConversa = req.path === '/api/versao' || req.path.startsWith('/api/conversas');
  if (req.method === 'GET' && (paginaHtml || dadosConversa)) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  next();
});
app.get('/api/versao', (req, res) => res.json({ versao: VERSAO_PAINEL }));
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false }));

// ===== LOGIN PROPRIO (cookie de sessao) =====
// O iOS nao mostra a janelinha do Basic Auth dentro do PWA instalado e a
// tela fica branca no 401. Por isso o painel tem tela de login propria com
// cookie de sessao assinado. Basic Auth continua aceito (desktop/testes).
const cryptoLogin = require('crypto');
const COOKIE_SESSAO = 'painel_sessao';
const DURACAO_SESSAO_MS = 30 * 24 * 60 * 60 * 1000;
const tentativasLogin = new Map(); // ip -> [timestamps de falhas]

function igualSeguro(a, b) {
  const ha = cryptoLogin.createHash('sha256').update(String(a == null ? '' : a)).digest();
  const hb = cryptoLogin.createHash('sha256').update(String(b == null ? '' : b)).digest();
  return cryptoLogin.timingSafeEqual(ha, hb);
}
function operadorPorCredenciais(usuario, senha) {
  let operador = null;
  if (process.env.PANEL_USER && process.env.PANEL_PASSWORD &&
      igualSeguro(usuario, process.env.PANEL_USER) && igualSeguro(senha, process.env.PANEL_PASSWORD))
    operador = 'Guaraci Mariano';
  if (process.env.PANEL_USER2 && process.env.PANEL_PASSWORD2 &&
      igualSeguro(usuario, process.env.PANEL_USER2) && igualSeguro(senha, process.env.PANEL_PASSWORD2))
    operador = 'Enzo';
  return operador;
}
function segredoSessao() {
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
  const payload = Buffer.from(JSON.stringify({ op: operador, exp: Date.now() + DURACAO_SESSAO_MS })).toString('base64url');
  const assinatura = cryptoLogin.createHmac('sha256', segredoSessao()).update(payload).digest('base64url');
  return payload + '.' + assinatura;
}
function operadorDaSessao(req) {
  try {
    const bruto = req.headers.cookie || '';
    let token = '';
    for (const parte of bruto.split(';')) {
      const i = parte.indexOf('=');
      if (i > 0 && parte.slice(0, i).trim() === COOKIE_SESSAO) token = parte.slice(i + 1).trim();
    }
    if (!token) return null;
    const ponto = token.lastIndexOf('.');
    if (ponto < 1) return null;
    const payload = token.slice(0, ponto), assinatura = token.slice(ponto + 1);
    const esperada = cryptoLogin.createHmac('sha256', segredoSessao()).update(payload).digest('base64url');
    const a = Buffer.from(assinatura), b = Buffer.from(esperada);
    if (a.length !== b.length || !cryptoLogin.timingSafeEqual(a, b)) return null;
    const dados = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!dados || (dados.op !== 'Guaraci Mariano' && dados.op !== 'Enzo')) return null;
    if (!dados.exp || dados.exp < Date.now()) return null;
    return dados.op;
  } catch (e) { return null; }
}
function operadorBasic(req) {
  const cab = req.headers.authorization || '';
  if (!cab.startsWith('Basic ')) return null;
  const dec = Buffer.from(cab.slice(6), 'base64').toString();
  const i = dec.indexOf(':');
  if (i < 0) return null;
  return operadorPorCredenciais(dec.slice(0, i), dec.slice(i + 1));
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
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#008069">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Painel Guaraci">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">
<style>
*{box-sizing:border-box}
body{font-family:"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;margin:0;min-height:100dvh;background:#eae6df;color:#111b21;display:flex;align-items:center;justify-content:center;padding:calc(20px + env(safe-area-inset-top)) 16px calc(20px + env(safe-area-inset-bottom))}
.caixa{background:#fff;width:100%;max-width:380px;border-radius:16px;padding:32px 26px 26px;box-shadow:0 4px 24px rgba(11,20,26,.14);text-align:center}
.caixa img{width:84px;height:84px;border-radius:20px}
h1{margin:14px 0 4px;font-size:24px;color:#008069}
.sub{margin:0 0 22px;color:#667781;font-size:14px}
.erro{background:#fdecea;color:#b3261e;border:1px solid #f5c6c2;border-radius:10px;padding:11px 13px;font-size:14px;margin-bottom:16px;text-align:left}
label{display:block;text-align:left;font-size:13px;font-weight:700;color:#3b4a54;margin:14px 0 6px}
input{width:100%;padding:13px 14px;font-size:16px;border:1px solid #d1d7db;border-radius:10px;font-family:inherit;background:#fff;color:#111b21}
input:focus{outline:none;border-color:#00a884;box-shadow:0 0 0 2px #d9fdd3}
button{width:100%;margin-top:22px;padding:14px;border:0;border-radius:999px;background:#00a884;color:#fff;font-size:16px;font-weight:700;cursor:pointer;font-family:inherit}
button:hover{background:#008069}
.rodape{margin-top:18px;color:#8696a0;font-size:12px}
</style></head><body>
<main class="caixa">
<img src="/icon-192.png" alt="Painel Guaraci">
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
app.post('/login', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ip = String(req.headers['x-forwarded-for'] || req.ip || (req.socket && req.socket.remoteAddress) || 'desconhecido').split(',')[0].trim();
  const agora = Date.now();
  const falhas = (tentativasLogin.get(ip) || []).filter(t => agora - t < 15 * 60 * 1000);
  if (falhas.length >= 10) { tentativasLogin.set(ip, falhas); return res.redirect(302, '/login?erro=2'); }
  const corpo = req.body || {};
  const operador = operadorPorCredenciais(corpo.usuario || corpo.user || '', corpo.senha || corpo.password || '');
  if (!operador) {
    falhas.push(agora);
    tentativasLogin.set(ip, falhas);
    return res.redirect(302, '/login?erro=1');
  }
  tentativasLogin.delete(ip);
  res.set('Set-Cookie', COOKIE_SESSAO + '=' + criarTokenSessao(operador) +
    '; Path=/; Max-Age=' + Math.floor(DURACAO_SESSAO_MS / 1000) + '; HttpOnly; Secure; SameSite=Lax');
  res.redirect(302, '/');
});
function sairDoPainel(req, res) {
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
const ICONE_192_B64 = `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`;
const ICONE_512_B64 = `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`;
app.get('/manifest.webmanifest', (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.type('application/manifest+json').json({
    name: 'Corretor Guaraci Mariano — Painel WhatsApp',
    short_name: 'Painel Guaraci',
    description: 'Painel de atendimento do WhatsApp',
    lang: 'pt-BR',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#eae6df',
    theme_color: '#008069',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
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
app.get('/sw.js', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.set('Service-Worker-Allowed', '/');
  res.type('application/javascript').send(`
// versao: ${VERSAO_PAINEL}
self.addEventListener('install', function (event) { self.skipWaiting(); });
self.addEventListener('activate', function (event) {
  event.waitUntil(
    (self.caches ? caches.keys().then(function (nomes) {
      return Promise.all(nomes.map(function (n) { return caches.delete(n); }));
    }).catch(function () {}) : Promise.resolve())
    .then(function () { return self.clients.claim(); })
  );
});
// SEM handler de fetch: navegacao e API vao direto pra rede pelo
// navegador, sem SW no meio (no iOS pode quebrar a tela). SW so pra push;
// anti-cache da pagina e feito pelos headers no-store do servidor.
// Notificacao push de mensagem nova de cliente.
self.addEventListener('push', function (event) {
  var dados = {};
  try { dados = event.data ? event.data.json() : {}; } catch (e) { dados = { body: event.data ? event.data.text() : '' }; }
  var titulo = dados.title || 'Painel Guaraci';
  var opcoes = {
    body: dados.body || 'Mensagem nova no painel',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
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
      for (var i = 0; i < janelas.length; i++) {
        var j = janelas[i];
        if (j.url.indexOf(self.location.origin) === 0 && 'focus' in j) {
          if ('navigate' in j) { try { j.navigate(url); } catch (e) {} }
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
  368:'Conta bloqueada temporariamente por spam',130429:'Limite de velocidade, manda mais devagar',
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
  historicoErros.unshift({ telefone:telefone, codigo:codigo, erro:erro, ts:Date.now() });
  if (historicoErros.length > 500) historicoErros.pop();
  console.log('ERRO META', telefone, erro);
  return erro;
}
app.post('/webhook', (req, res, next) => {
  try {
    const v = req.body.entry?.[0]?.changes?.[0]?.value;
    for (const s of v?.statuses || []) {
      if (s.errors && s.errors.length) {
        for (const e of s.errors) registrarErro(s.recipient_id, e.code, e.title, (e.error_data && e.error_data.details) || e.message);
      } else if (s.status === 'delivered' || s.status === 'read') delete errosMeta[s.recipient_id];
    }
    if (v && v.errors) for (const e of v.errors) registrarErro('conta', e.code, e.title, e.message);
  } catch (e) {}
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
async function enviarWhats(payload) {
  const r = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages', {
    method:'POST', headers:{'Authorization':'Bearer '+WHATSAPP_TOKEN,'Content-Type':'application/json'},
    body:JSON.stringify(payload)
  });
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = dados.error || {};
    throw new Error(registrarErro(payload.to || 'conta', e.code, e.message,
      [e.error_subcode, e.error_data && e.error_data.details, e.fbtrace_id].filter(Boolean).join(' | ')));
  }
  return dados;
}
function arrumarPrimeiroNome(n) {
  n = String(n || '').trim();
  if (!n || /^\d+$/.test(n)) return 'tudo bem';
  const p = n.split(/\s+/)[0].replace(/[^\p{L}'-]/gu, '');
  return p ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : 'tudo bem';
}
async function garantirNomesSalvos() {
  if (banco) await banco.query('CREATE TABLE IF NOT EXISTS nomes_salvos (telefone TEXT PRIMARY KEY, nome TEXT)');
}
async function nomeSalvoDe(tel) {
  if (!banco) return '';
  try {
    await garantirNomesSalvos();
    const r = await banco.query('SELECT nome FROM nomes_salvos WHERE telefone=$1', [tel]);
    return r.rows.length ? r.rows[0].nome : '';
  } catch (e) { return ''; }
}
async function resolverNome(tel, nomeManual, nomeLista) {
  if (String(nomeManual || '').trim()) return arrumarPrimeiroNome(nomeManual);
  const salvo = await nomeSalvoDe(tel);
  if (salvo) return arrumarPrimeiroNome(salvo);
  if (String(nomeLista || '').trim()) return arrumarPrimeiroNome(nomeLista);
  return arrumarPrimeiroNome(pegarConversa(tel).nome);
}
function operadorDoPedido(req) {
  return operadorAutenticado(req);
}
app.get('/api/nomes-salvos', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  if (!banco) return res.json({});
  try {
    await garantirNomesSalvos();
    const r = await banco.query('SELECT telefone, nome FROM nomes_salvos');
    const mapa = {};
    for (const l of r.rows) mapa[l.telefone] = l.nome;
    res.json(mapa);
  } catch (e) { res.status(400).json({ erro:e.message }); }
});
app.post('/api/nome-salvo', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  const tel = String(req.body.telefone || '').replace(/\D/g, '');
  const nome = String(req.body.nome || '').trim();
  if (!tel || !nome) return res.status(400).json({ erro:'Faltou telefone ou nome' });
  try {
    if (banco) {
      await garantirNomesSalvos();
      await banco.query('INSERT INTO nomes_salvos (telefone,nome) VALUES ($1,$2) ON CONFLICT (telefone) DO UPDATE SET nome=$2', [tel, nome]);
    }
    pegarConversa(tel, nome);
    res.json({ ok:true, nome:arrumarPrimeiroNome(nome) });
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
  const amigavel = ERROS_META_AMIGAVEIS[cod] || TRADUCAO_ERRO[cod];
  if (amigavel) return amigavel + (cod ? ' (código ' + cod + ' da Meta)' : '');
  const original = String(mensagemOriginal || '').trim();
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
    // mesmo assim manda todos ate o maior, na ordem.
    const maior = achados.length ? Math.max(...achados.map(Number)) : 0;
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
let cacheModelos = { ts: 0, lista: [] };
async function buscarModelosMeta(forcar) {
  if (!forcar && cacheModelos.lista.length && Date.now() - cacheModelos.ts < 60000) return cacheModelos.lista;
  if (!process.env.WABA_ID) throw new Error('Não consegui conferir os modelos: falta o WABA_ID no Render.');
  let url = 'https://graph.facebook.com/v21.0/' + process.env.WABA_ID +
    '/message_templates?fields=name,language,status,category,components&limit=100';
  const todos = [];
  for (let pagina = 0; pagina < 5 && url; pagina++) {
    const r = await fetch(url, { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } });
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
  }
  cacheModelos = { ts: Date.now(), lista: todos.map(analisarModelo) };
  return cacheModelos.lista;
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
function erroEnvioModelo(e) {
  if (e && e.codigoMeta) return traduzirErroMeta(e.codigoMeta, e.message);
  const msg = String((e && e.message) || e || '');
  const achado = msg.match(/\(#(\d+)\)/) || msg.match(/^(\d{3,6})\b/);
  if (achado && ERROS_META_AMIGAVEIS[Number(achado[1])]) return traduzirErroMeta(Number(achado[1]), msg);
  return msg || 'Erro ao enviar o modelo. Tenta de novo.';
}
// Upload da foto/video/documento do cabecalho do modelo: o painel manda o
// arquivo cru (mesmo padrao de /api/arquivo), o servidor sobe pra Meta e
// devolve o media id, que o envio do modelo usa no parametro do cabecalho.
// No disparo, o upload e feito uma vez e o id e reutilizado pra todos.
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
              limite: 100 * 1024 * 1024,
              rotulo: 'documento', formatos: 'PDF, Word, Excel, PowerPoint ou TXT', limiteTexto: '100 MB' }
};
app.post('/api/modelo/midia', express.raw({ type: '*/*', limit: '100mb' }), async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'Sem login' });
  const tipo = String(req.query.tipo || 'image').toLowerCase();
  const regra = MIDIA_MODELO[tipo];
  if (!regra) return res.status(400).json({ erro: 'Tipo de mídia do modelo não reconhecido.' });
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const nome = String(req.query.nome || ('modelo.' + (tipo === 'image' ? 'jpg' : tipo === 'video' ? 'mp4' : 'pdf'))).slice(0, 120);
  if (!req.body || !req.body.length)
    return res.status(400).json({ erro: 'Nenhum arquivo chegou. Escolhe a ' + regra.rotulo + ' de novo.' });
  if (!regra.mimes.includes(mime))
    return res.status(400).json({ erro: 'Esse arquivo não serve como ' + regra.rotulo + ' do modelo. Escolhe um arquivo ' + regra.formatos + '.' });
  if (req.body.length > regra.limite)
    return res.status(400).json({ erro: 'A ' + regra.rotulo + ' passou de ' + regra.limiteTexto + ', que é o limite da Meta. Escolhe uma menor.' });
  try {
    const id = await subirMidia(req.body, mime, nome);
    res.json({ ok: true, id: id, tipo: tipo, nome: nome });
  } catch (e) { res.status(e.status || 400).json({ erro: erroEnvioModelo(e) }); }
});
app.post('/api/modelo/previa', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  const tel = String(req.body.telefone || '').replace(/\D/g, '');
  const nome = await resolverNome(tel, req.body.nome, req.body.nomeLista);
  const produto = String(req.body.produto || PRODUTO_PADRAO_MODELO).trim();
  if (req.body.modelo) {
    try {
      const info = acharModelo(await buscarModelosMeta(false), req.body.modelo, req.body.idioma);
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
  const tel = String(req.body.telefone || '').replace(/\D/g, '');
  const nomeModelo = String(req.body.modelo || '').trim();
  if (!tel) return res.status(400).json({ erro: 'Faltou o telefone do cliente.' });
  if (!nomeModelo) return res.status(400).json({ erro: 'Escolhe o modelo primeiro.' });
  try {
    if (banco && operador !== 'Guaraci Mariano') {
      const at = (await banco.query('SELECT operador FROM atribuicoes WHERE telefone=$1', [tel])).rows[0];
      if (!at || at.operador !== operador) return res.status(403).json({ erro: 'Sem permissao para enviar nesta conversa' });
    }
    const nome = await resolverNome(tel, req.body.nome, req.body.nomeLista);
    const produto = String(req.body.produto || PRODUTO_PADRAO_MODELO).trim();
    let idioma = String(req.body.idioma || 'pt_BR');
    let components = null;
    let textoFinal = '';
    if (Array.isArray(req.body.components)) {
      // Compatibilidade avancada: components prontos sao enviados como vieram.
      components = req.body.components;
    } else {
      const info = acharModelo(await buscarModelosMeta(false), nomeModelo, req.body.idioma);
      if (!info) return res.status(400).json({
        erro: 'Não achei o modelo "' + nomeModelo + '" na conta da Meta. Atualiza a lista de modelos e escolhe de novo. (código 132001 da Meta)'
      });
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
    }
    const template = { name: nomeModelo, language: { code: idioma } };
    if (components && components.length) template.components = components;
    const textoModelo = '[modelo: ' + nomeModelo + ']' + (textoFinal ? ' ' + textoFinal : ' Ola ' + nome);
    let resultadoModelo;
    try {
      resultadoModelo = await enviarWhats({ messaging_product: 'whatsapp', to: tel, type: 'template', template: template });
    } catch (e) {
      pegarConversa(tel).mensagens.push({
        de: 'eu', texto: textoModelo, ts: Date.now(), operador: operador,
        status: 'failed', erroStatus: erroEnvioModelo(e), statusTs: Date.now()
      });
      throw e;
    }
    const wamidModelo = (resultadoModelo && resultadoModelo.messages && resultadoModelo.messages[0] && resultadoModelo.messages[0].id) || null;
    pegarConversa(tel).mensagens.push({
      de: 'eu', texto: textoModelo, ts: Date.now(), operador: operador,
      wamid: wamidModelo, status: 'sent', statusTs: Date.now()
    });
    res.json({ ok: true, nome: nome, idioma: idioma, previa: textoFinal, status: 'sent', wamid: wamidModelo });
  } catch (e) { res.status(e.status || 400).json({ erro: erroEnvioModelo(e) }); }
});
const SCRIPT_TUDO = '<script>' +
'var somErroTocado={};' +
'setInterval(async function(){try{' +
'var d=await(await fetch("/api/erros-meta")).json();' +
'var tels=Object.keys(d.atuais||{});var el=document.getElementById("bannerErro");' +
'if(!tels.length){if(el)el.remove();}else{' +
'if(!el){el=document.createElement("div");el.id="bannerErro";' +
'el.style.cssText="position:fixed;top:0;left:0;right:0;background:#c62828;color:#fff;font-weight:bold;padding:12px;z-index:99999;font-family:Arial;font-size:15px";' +
'document.body.appendChild(el);}' +
'el.innerHTML="❌ ERRO META<br>"+tels.map(function(t){return t+" — "+d.atuais[t].erro}).join("<br>")+' +
'"<br><button onclick=\\"fetch(\'/api/erros-meta/limpar\',{method:\'POST\'}).then(function(){document.getElementById(\'bannerErro\').remove()})\\" style=\\"margin-top:8px;padding:8px 14px;font-weight:bold;cursor:pointer\\">Entendi, fechar</button>";' +
'tels.forEach(function(t){var chave=t+d.atuais[t].ts;if(!somErroTocado[chave]){somErroTocado[chave]=1;try{var ctx=new (window.AudioContext||window.webkitAudioContext)();var o=ctx.createOscillator();o.frequency.value=220;o.connect(ctx.destination);o.start();o.stop(ctx.currentTime+0.4);}catch(e){}}});' +
'}}catch(e){}},3000);' +
'async function mostrarNomesSalvos(){try{' +
'var mapa=await(await fetch("/api/nomes-salvos")).json();' +
'document.querySelectorAll("[data-telefone],.item").forEach(function(el){' +
'var tel=(el.getAttribute&&el.getAttribute("data-telefone"))||"";' +
'if(!tel){var m=el.textContent.match(/\\d{12,13}/);tel=m?m[0]:"";}' +
'if(tel&&mapa[tel]&&!el.querySelector(".nomeSalvoTopo")){' +
'var d=document.createElement("div");d.className="nomeSalvoTopo";' +
'd.style.cssText="font-weight:bold;color:#075e54";d.textContent=mapa[tel];el.prepend(d);}});' +
'}catch(e){}}' +
'setInterval(function(){if(!document.hidden)mostrarNomesSalvos()},5000);mostrarNomesSalvos();' +
'function criarCampoNomeManual(){' +
'if(document.getElementById("nomeManual1"))return;' +
'var numeros=document.getElementById("numeros");if(!numeros)return;' +
'var campo=document.createElement("input");campo.id="nomeManual1";' +
'campo.placeholder="Nome manual {{1}} (se o número não tiver nome)";' +
'campo.style.cssText="width:100%;padding:12px;margin:8px 0;font-size:16px;box-sizing:border-box";' +
'numeros.parentNode.insertBefore(campo,numeros);}' +
'setInterval(criarCampoNomeManual,2500);criarCampoNomeManual();' +
'var fetchOriginalTudo=window.fetch;' +
'window.fetch=function(url,opcoes){try{' +
'if(String(url).includes("/api/disparo/enviar")&&opcoes&&opcoes.body){' +
'var campo=document.getElementById("nomeManual1");' +
'var manual=campo?campo.value.trim():"";' +
'var corpo=JSON.parse(opcoes.body);' +
'var semNome=!corpo.nome||/^\\d+$/.test(String(corpo.nome).trim());' +
'if(manual&&semNome){corpo.nome=manual;opcoes.body=JSON.stringify(corpo);}' +
'}}catch(e){}return fetchOriginalTudo(url,opcoes);};' +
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
// ===== CAMPO NOME MANUAL VISIVEL =====
const SCRIPT_CAMPO_NOME = '<script>' +
'function porCampoNomeNoModelo(){' +
'var caixa=document.getElementById("caixaModeloDisparo");if(!caixa)return;' +
'var campo=document.getElementById("nomeManual1");' +
'if(!campo){campo=document.createElement("input");campo.id="nomeManual1";}' +
'campo.placeholder="Nome manual {{1}} (se não tiver nome)";' +
'campo.style.cssText="width:100%;padding:12px;margin:8px 0;font-size:16px;box-sizing:border-box;border:2px solid #00a884;border-radius:8px";' +
'if(campo.parentNode!==caixa.parentNode||campo.nextSibling!==caixa)' +
'caixa.parentNode.insertBefore(campo,caixa);}' +
'setInterval(porCampoNomeNoModelo,2500);porCampoNomeNoModelo();' +
'</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_CAMPO_NOME + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM CAMPO NOME MANUAL VISIVEL =====
// ===== LISTA NEGRA COMPLETA =====
// ===== LISTA NEGRA TRAVA TUDO =====
async function enviarWhats(payload) {
  const tel = String(payload.to || '').replace(/\D/g, '');
  if (banco && tel) {
    await garantirListaNegra();
    const neg = await banco.query('SELECT motivo FROM lista_negra WHERE telefone=$1', [tel]);
    if (neg.rows.length) {
      console.log('LISTA NEGRA bloqueou envio', tel, neg.rows[0].motivo);
      throw new Error('🚫 Lista negra: ' + tel + ' (' + (neg.rows[0].motivo || 'manual') + ')');
    }
  }
  const r = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = dados.error || {};
    throw new Error(registrarErro(payload.to || 'conta', e.code, e.message,
      [e.error_subcode, e.error_data && e.error_data.details, e.fbtrace_id].filter(Boolean).join(' | ')));
  }
  return dados;
}
const SCRIPT_NOME_MANUAL_MODELO = '<script>' +
'var fetchAntesModelo=window.fetch;' +
'window.fetch=function(url,opcoes){try{' +
'if(String(url).includes("/api/modelo")&&opcoes&&opcoes.body){' +
'var campo=document.getElementById("nomeManual1");' +
'var manual=campo?campo.value.trim():"";' +
'var corpo=JSON.parse(opcoes.body);' +
'if(manual&&!corpo.nome){corpo.nome=manual;opcoes.body=JSON.stringify(corpo);}' +
'}}catch(e){}return fetchAntesModelo(url,opcoes);};' +
'</' + 'script>';
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_NOME_MANUAL_MODELO + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM LISTA NEGRA TRAVA TUDO =====
// ===== LISTA NEGRA TRAVA 2 =====
const enviarWhatsOriginal2 = enviarWhats;
enviarWhats = async function (payload) {
  const tel = String(payload.to || '').replace(/\D/g, '');
  if (banco && tel) {
    await garantirListaNegra();
    const neg = await banco.query('SELECT motivo FROM lista_negra WHERE telefone=$1', [tel]);
    if (neg.rows.length) {
      console.log('LISTA NEGRA bloqueou envio', tel, neg.rows[0].motivo);
      throw new Error('🚫 Lista negra: ' + tel + ' (' + (neg.rows[0].motivo || 'manual') + ')');
    }
  }
  return enviarWhatsOriginal2(payload);
};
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
'botao("📥 Caixa de Entrada","#075e54",function(){location.href="/"});' +
'botao("📣 Disparo","#f57c00",function(){if(window.abrirDisparo)abrirDisparo();else location.href="/?disparo=1"});' +
'botao("🚫 Lista Negra","#c62828",function(){location.href="/lista-negra"});' +
'botao("🛟 Resgate Disparo","#1565c0",function(){location.href="/disparos"});' +
'if(coluna===document.body)document.body.prepend(barra);else coluna.prepend(barra);' +
'if(location.search.includes("disparo=1")&&window.abrirDisparo)setTimeout(abrirDisparo,500);' +
'}' +
'setInterval(criar,2500);criar();' +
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
'setInterval(arrumar,2500);arrumar();' +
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
'b.style.cssText+=";width:100%;display:block;margin:4px 0";topo.appendChild(b);});' +
'menu.style.display="none";}' +
'["btnFunil","btnDisparo","btnSirene","btnEtiquetas"].forEach(function(id){' +
'var b=document.getElementById(id);' +
'if(b){b.style.width="100%";b.style.display="block";b.style.margin="4px 0";topo.appendChild(b);}});' +
'topo.style.minWidth="240px";' +
'}' +
'setInterval(arrumar,2500);arrumar();' +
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
'setInterval(tirar,2000);tirar();' +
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
async function garantirListaNegra() {
  if (!banco) return;
  await banco.query('CREATE TABLE IF NOT EXISTS lista_negra (telefone TEXT PRIMARY KEY, motivo TEXT, ts BIGINT)');
}
async function porListaNegra(tel, motivo) {
  if (!banco || !tel) return;
  await garantirListaNegra();
  await banco.query('INSERT INTO lista_negra (telefone,motivo,ts) VALUES ($1,$2,$3) ON CONFLICT (telefone) DO UPDATE SET motivo=$2, ts=$3',
    [tel, motivo || 'manual', Date.now()]);
  console.log('LISTA NEGRA entrou', tel, motivo);
}
async function tirarListaNegra(tel, motivo) {
  if (!banco || !tel) return;
  await garantirListaNegra();
  const r = await banco.query('DELETE FROM lista_negra WHERE telefone=$1', [tel]);
  if (r.rowCount) console.log('LISTA NEGRA saiu', tel, motivo);
}
function semAcentoMinusculo(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}
const FRASES_LISTA_NEGRA = [
  'bloquear', 'bloquear e denunciar', 'nao tenho interesse',
  'nao quero mais receber mensagens', 'nao quero mais receber',
  'sair', 'nao quero', 'parar', 'pare', 'remover', 'descadastrar'
];
app.post('/webhook', (req, res, next) => {
  (async () => {
    try {
      const v = req.body.entry?.[0]?.changes?.[0]?.value;
      for (const msg of v?.messages || []) {
        const tel = String(msg.from || '').replace(/\D/g, '');
        let texto = '';
        if (msg.type === 'text') texto = msg.text.body;
        if (msg.type === 'button') texto = msg.button.text || msg.button.payload;
        if (msg.type === 'interactive')
          texto = msg.interactive.button_reply?.title || msg.interactive.list_reply?.title || '';
        const t = semAcentoMinusculo(texto);
        if (!t) continue;
        if (FRASES_LISTA_NEGRA.includes(t)) {
          await porListaNegra(tel, texto);
        } else if (t.includes('tenho interesse') || t.includes('quero saber') || t === 'sim') {
          await tirarListaNegra(tel, 'tenho interesse');
        } else {
          await tirarListaNegra(tel, 'respondeu: ' + texto);
        }
      }
    } catch (e) { console.log('erro lista negra webhook', e.message); }
  })();
  next();
});
app.get('/api/lista-negra', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  if (!banco) return res.json([]);
  try {
    await garantirListaNegra();
    const r = await banco.query('SELECT telefone, motivo, ts FROM lista_negra ORDER BY ts DESC');
    res.json(r.rows);
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/lista-negra', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  const tel = String(req.body.telefone || '').replace(/\D/g, '');
  const numero = (tel.length === 10 || tel.length === 11) ? '55' + tel : tel;
  if (numero.length < 12 || numero.length > 13)
    return res.status(400).json({ erro: 'Número inválido' });
  try {
    await porListaNegra(numero, req.body.motivo || 'manual');
    res.json({ ok: true, telefone: numero });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/lista-negra/remover', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  try {
    await tirarListaNegra(String(req.body.telefone || '').replace(/\D/g, ''), 'manual');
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
input:focus{outline:none;border-color:#00a884;box-shadow:0 0 0 2px #d9fdd3}
button{padding:12px 18px;border:0;border-radius:999px;background:#c62828;color:#fff;font-weight:700;cursor:pointer;font-family:inherit}
button:hover{filter:brightness(.95)}
.remover{background:#54656f;padding:8px 14px}.voltar{background:#008069}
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
async function carregar(){
 var dados=await(await fetch('/api/lista-negra')).json();
 document.getElementById('total').textContent=dados.length;
 document.getElementById('lista').innerHTML=dados.length?dados.map(function(p){
  return '<div class="linha"><div><b>'+esc(p.telefone)+'</b><div class="motivo">'+esc(p.motivo||'')+
  ' - '+new Date(Number(p.ts)).toLocaleString('pt-BR')+'</div></div>'+
  '<button class="remover" onclick="remover(\\''+p.telefone+'\\')">Tirar da lista</button></div>'}).join('')
  :'<p>Ninguém na lista negra.</p>';
}
async function adicionar(){
 var telefone=document.getElementById('telefone').value;
 var motivo=document.getElementById('motivo').value;
 var d=await(await fetch('/api/lista-negra',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({telefone:telefone,motivo:motivo})})).json();
 document.getElementById('aviso').textContent=d.ok?'✅ '+d.telefone+' entrou na lista negra':'❌ '+d.erro;
 if(d.ok){document.getElementById('telefone').value='';document.getElementById('motivo').value='';carregar()}
}
async function remover(tel){
 if(!confirm('Tirar '+tel+' da lista negra?'))return;
 await fetch('/api/lista-negra/remover',{method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({telefone:tel})});
 carregar();
}
carregar();setInterval(carregar,5000);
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
'setInterval(porListaNegraNoMenu,2500);porListaNegraNoMenu();' +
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
// ===== SINO AGUARDANDO RESPOSTA =====
const SCRIPT_SINO = `<script>
(function() {
  var aguardandoAtivo = false;
  var vistos = {};
  var primeiraVez = true;
  function aguardando(c) {
    return c.ultima && c.ultima.de === 'cliente' && (typeof lidasConversas === 'undefined' || (lidasConversas()[c.telefone] || 0) < c.ultima.ts) &&
      !(typeof cacheFechadas !== 'undefined' && cacheFechadas[c.telefone] && cacheFechadas[c.telefone].fechada);
  }
  function tocarSino() {
    try {
      if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'running') {
        var t = audioCtx.currentTime;
        [988, 1318].forEach(function(freq, i) {
          var o = audioCtx.createOscillator(), g = audioCtx.createGain();
          o.type = 'sine'; o.frequency.value = freq;
          g.gain.setValueAtTime(0.25, t + i * 0.18);
          g.gain.exponentialRampToValueAtTime(0.001, t + i * 0.18 + 0.5);
          o.connect(g); g.connect(audioCtx.destination);
          o.start(t + i * 0.18); o.stop(t + i * 0.18 + 0.55);
        });
      }
    } catch (e) {}
  }
  function criarBotao() {
    if (document.getElementById('btnAguardando')) return;
    var caixa = document.getElementById('filtroEtiqueta');
    if (!caixa) return;
    var b = document.createElement('button');
    b.id = 'btnAguardando';
    b.textContent = '🔔 Aguardando resposta (0)';
    b.style.cssText = 'width:100%;box-sizing:border-box;margin-bottom:8px;background:#fff;color:#333;border:1px solid #d1d7db;font-weight:bold;text-align:left';
    b.onclick = function() {
      aguardandoAtivo = !aguardandoAtivo;
      if (window.Notification && Notification.permission === 'default') Notification.requestPermission();
      atualizarSino();
    };
    caixa.insertBefore(b, caixa.firstChild);
  }
  function atualizarSino() {
    criarBotao();
    var b = document.getElementById('btnAguardando');
    if (!b || typeof listaAtual === 'undefined') return;
    var lista = listaAtual.filter(aguardando);
    b.textContent = '🔔 Aguardando resposta (' + lista.length + ')' + (aguardandoAtivo ? ' ✔️ filtrando' : '');
    b.style.background = aguardandoAtivo ? '#fb8c00' : (lista.length ? '#ffebee' : '#fff');
    b.style.color = aguardandoAtivo ? '#fff' : '#333';
    b.style.borderColor = lista.length ? '#e53935' : '#d1d7db';
    var novos = [];
    lista.forEach(function(c) {
      if (!primeiraVez && vistos[c.telefone] !== c.ultima.ts &&
          (typeof atual === 'undefined' || atual !== c.telefone)) novos.push(c);
      vistos[c.telefone] = c.ultima.ts;
    });
    primeiraVez = false;
    lista.forEach(function(c){var chave=c.telefone+c.ultima.ts;if(Date.now()-c.ultima.ts>120000&&(!vistos[chave]||Date.now()-vistos[chave]>60000)){vistos[chave]=Date.now();try{tocarSirene()}catch(e){}}});
    if (novos.length) {
      tocarSino();
      b.animate([
        { transform: 'rotate(0deg)' }, { transform: 'rotate(-3deg)' },
        { transform: 'rotate(3deg)' }, { transform: 'rotate(0deg)' }
      ], { duration: 500, iterations: 3 });
      if (window.Notification && Notification.permission === 'granted') {
        novos.slice(0, 3).forEach(function(c) {
          var n = new Notification('🔔 ' + c.nome, { body: c.ultima.texto, requireInteraction: true, tag: c.telefone });           n.onclick = function() { window.focus(); if (typeof abrir === 'function') abrir(c.telefone); n.close(); };
        });
      }
    }
    if (aguardandoAtivo) {
      var tels = {};
      lista.forEach(function(c) { tels[c.telefone] = true; });
      document.querySelectorAll('#lista .item').forEach(function(el) {
        var m = (el.getAttribute('onclick') || '').match(/\\d{10,}/);
        el.style.display = (m && tels[m[0]]) ? '' : 'none';
      });
    }
  }
  setInterval(atualizarSino, 2000);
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
  setInterval(verificar, 60000);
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
  var estiloTimer = document.createElement('style');
  estiloTimer.textContent = '.prazo{display:none!important}';
  document.head.appendChild(estiloTimer);
  var alertados = {};
  function som2Horas() {
    try {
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
    if (!relogio) return;
    var el = document.getElementById('timer24h');
    if (!el) {
      el = document.createElement('span');
      el.id = 'timer24h';
      el.style.cssText = 'font-size:16px;font-weight:bold;background:#128c7e;color:#fff;padding:6px 12px;border-radius:6px;white-space:nowrap';
      relogio.parentNode.insertBefore(el, relogio);
    }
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
        var ancora = Number(localStorage.getItem('janela24_' + atual) || 0);
    if (!ancora || Date.now() >= ancora + 86400000) { ancora = c.ultimaClienteTs; localStorage.setItem('janela24_' + atual, ancora); }
    var restante = ancora + 86400000 - Date.now();
    if (restante <= 0) {
      el.textContent = '⏰ Janela de 24h vencida';
      el.style.background = '#c62828';
      return;
    }
    el.textContent = '⏳ Faltam ' + formatar(restante);
    el.style.background = restante <= 2 * 60 * 60 * 1000 ? '#e65100' : '#128c7e';
    var chave = atual + ':' + c.ultimaClienteTs;
    if (restante <= 2 * 60 * 60 * 1000 && !alertados[chave]) {
      alertados[chave] = true;
      som2Horas();
      if (window.Notification && Notification.permission === 'granted')
        new Notification('⏳ Faltam menos de 2 horas', { body: c.nome + ' - janela de 24h acabando' });
    }
  }
  setInterval(atualizarTimer, 1000);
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
  estilo.textContent = '@keyframes piscarVermelho{from{background:#ffebee}to{background:#ffcdd2}}' +
    '.alerta2min{animation:piscarVermelho .6s infinite alternate;box-shadow:inset 4px 0 0 #e53935}';
  document.head.appendChild(estilo);
  function aguardando2min(c) {
    return c.ultima && c.ultima.de === 'cliente' &&
      Date.now() - c.ultima.ts >= 120000 &&
      (typeof atual === 'undefined' || atual !== c.telefone) &&
      (typeof lidasConversas === 'undefined' || (lidasConversas()[c.telefone] || 0) < c.ultima.ts) &&
      !(typeof cacheFechadas !== 'undefined' && cacheFechadas[c.telefone] && cacheFechadas[c.telefone].fechada);
  }
  function pintar() {
    if (typeof listaAtual === 'undefined') return;
    var tels = {};
    listaAtual.filter(aguardando2min).forEach(function(c) { tels[c.telefone] = true; });
      document.querySelectorAll('#lista .item').forEach(function(el) {
      var m = (el.getAttribute('onclick') || '').match(/\\d{10,}/);
      var tel = m ? m[0] : '';
      el.classList.toggle('alerta2min', !!tels[tel]);
      var c = listaAtual.find(function(x) { return x.telefone === tel; });
      var esperando = c && c.ultima && c.ultima.de === 'cliente' &&
        (typeof atual === 'undefined' || atual !== tel) &&
        (typeof lidasConversas === 'undefined' || (lidasConversas()[tel] || 0) < c.ultima.ts) &&
        !(typeof cacheFechadas !== 'undefined' && cacheFechadas[tel] && cacheFechadas[tel].fechada);
      var cron = el.querySelector('.cronometroEspera');
      if (!esperando) { if (cron) cron.remove(); return; }
      if (!cron) {
        cron = document.createElement('div');
        cron.className = 'cronometroEspera';
        cron.style.cssText = 'font-weight:bold;font-size:14px;margin-top:2px';
        (el.children[1] || el).appendChild(cron);
      }
      var seg = Math.max(0, Math.floor((Date.now() - c.ultima.ts) / 1000));
      var texto = '⏱️ ' + String(Math.floor(seg / 60)).padStart(2, '0') + ':' + String(seg % 60).padStart(2, '0');
      if (cron.textContent !== texto) cron.textContent = texto;
      cron.style.color = seg >= 120 ? '#c62828' : '#e65100';
    });
  }
  var pintando=false;
  new MutationObserver(function(){if(pintando||document.hidden)return;pintando=true;try{pintar()}finally{pintando=false}}).observe(document.body, { childList: true, subtree: true });
  setInterval(function(){if(!document.hidden)pintar()}, 1000);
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
    '#topo>span:last-child{margin-left:auto!important;justify-content:flex-end!important;gap:4px!important;flex-wrap:nowrap!important}' +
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
    verFechadas = false;
    verArquivadas = false;
    filtroValor = 'todas';
    filtroSubValor = 'todas';
    if (typeof alternarFiltroOperador === 'function') alternarFiltroOperador('todos');
    else if (typeof carregarLista === 'function') carregarLista();
  };
  function fechada(tel) { return typeof cacheFechadas !== 'undefined' && cacheFechadas[tel] && cacheFechadas[tel].fechada; }
  function aplicar() {
    if (typeof listaAtual === 'undefined' || typeof cacheFechadas === 'undefined') return;
    var mudou = false;
    listaAtual.forEach(function(c) {
      var naoLida = c.ultima && c.ultima.de === 'cliente' &&
        (typeof lidasConversas === 'undefined' || (lidasConversas()[c.telefone] || 0) < c.ultima.ts);
      if (fechada(c.telefone) && naoLida) { delete cacheFechadas[c.telefone]; mudou = true; }
    });
    if (mudou) {
      if (typeof salvarFechadas === 'function') salvarFechadas();
      if (typeof atualizarBtnFechar === 'function') atualizarBtnFechar();
      if (typeof carregarLista === 'function') carregarLista();
    }
    document.querySelectorAll('#lista .item').forEach(function(el) {
      var m = (el.getAttribute('onclick') || '').match(/\\d{10,}/);
      if (!m) return;
      var bolinha = el.querySelector('.bolinhaStatus');
      if (!bolinha) {
        bolinha = document.createElement('span');
        bolinha.className = 'bolinhaStatus';
        bolinha.textContent = '● ';
        var nome = el.querySelector('.nome');
        if (nome) nome.insertBefore(bolinha, nome.firstChild); else el.insertBefore(bolinha, el.firstChild);
      }
      var cor = fechada(m[0]) ? '#e53935' : '#25d366';
      if (bolinha.style.color !== cor) bolinha.style.color = cor;
    });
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
    rodape.querySelectorAll('button,input,select').forEach(function(e) {
      if (e.id !== 'btnReabrirConversa') e.disabled = travada;
    });
    var texto = document.getElementById('texto');
    var ph = travada ? '🔒 Conversa fechada. Reabre pra responder' : 'Digite a mensagem';
    if (texto && texto.placeholder !== ph) texto.placeholder = ph;
  }
  var aplicando=false;
  new MutationObserver(function(){if(aplicando||document.hidden)return;aplicando=true;try{aplicar()}finally{aplicando=false}}).observe(document.body, { childList: true, subtree: true });
  setInterval(function(){if(!document.hidden)aplicar()}, 2000);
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
  try {
    const value = req.body.entry?.[0]?.changes?.[0]?.value;
    for (const s of value?.statuses || []) {
      // Ultimo status por telefone (aviso "leu"), sem regredir read->delivered.
      const ordem = { sent: 1, delivered: 2, read: 3, failed: 4 };
      const anterior = leituras[s.recipient_id];
      if (!anterior || (ordem[s.status] || 0) >= (ordem[anterior.status] || 0) || anterior.status === 'failed')
        leituras[s.recipient_id] = { status: s.status, ts: Number(s.timestamp) * 1000 };
      // Status da mensagem certa, pelo wamid: ticks no balao.
      atualizarStatusMensagem(s).catch(e => console.log('erro atualizando status', e.message));
    }
  } catch (e) {}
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
  setInterval(function(){if(!document.hidden)verificar()}, 3000);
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
// ===== ATRIBUIR AO ENZO =====
let tabelaAtribuirPronta = false;
async function garantirTabelaAtribuir() {
  if (tabelaAtribuirPronta) return;
  await banco.query('CREATE TABLE IF NOT EXISTS atribuicoes (telefone TEXT PRIMARY KEY, operador TEXT)');
  tabelaAtribuirPronta = true;
}
app.get('/api/atribuicoes', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'nao autorizado', mapa: {} });
  try {
    await garantirTabelaAtribuir();
    const r = await banco.query('SELECT telefone, operador FROM atribuicoes');
    const mapa = {};
    r.rows.forEach(l => { mapa[l.telefone] = l.operador; });
    res.json({ mapa });
  } catch (e) { res.json({ erro: e.message, mapa: {} }); }
});
app.post('/api/atribuir', async (req, res) => {
  try {
    const ehGuaraci = operadorDoPedido(req) === 'Guaraci Mariano';
    if (!ehGuaraci)
      return res.json({ erro: 'Só o Guaraci pode atribuir conversa' });
    const telefone = String(req.body.telefone || '').replace(/\D/g, '');
    const operador = req.body.operador || null;
    if (!telefone) return res.json({ erro: 'Sem telefone' });
    await garantirTabelaAtribuir();
    if (operador)
      await banco.query(
        'INSERT INTO atribuicoes (telefone, operador) VALUES ($1,$2) ON CONFLICT (telefone) DO UPDATE SET operador=$2',
        [telefone, operador]);
    else
      await banco.query('DELETE FROM atribuicoes WHERE telefone=$1', [telefone]);
    res.json({ ok: true });
  } catch (e) { res.json({ erro: e.message }); }
});
const SCRIPT_ATRIBUIR = `<script>
(function() {
  var mapaAtribuidas = {};
  var souGuaraci = (typeof OPERADOR !== 'undefined' && OPERADOR === 'Guaraci Mariano');
  var fetchOriginal = window.fetch.bind(window);
  window.fetch = async function(url, opcoes) {
    var r = await fetchOriginal(url, opcoes);
    if (String(url) === '/api/conversas') {
      var lista = await r.clone().json().catch(function() { return null; });
      if (Array.isArray(lista)) {
        lista.forEach(function(c) {
          if (mapaAtribuidas[c.telefone]) {
            c.operador = mapaAtribuidas[c.telefone];
            c.atribuido = true;
          }
        });
        return new Response(JSON.stringify(lista), { headers: { 'Content-Type': 'application/json' } });
      }
    }
    return r;
  };
  async function carregarAtribuidas() {
    try {
      var d = await (await fetchOriginal('/api/atribuicoes')).json();
      mapaAtribuidas = d.mapa || {};
    } catch (e) {}
  }
  function criarBotao() {
    if (document.getElementById('btnAtribuir')) return;
    var menu = document.getElementById('menuTopo');
    if (!menu) return;
    var b = document.createElement('button');
    b.id = 'btnAtribuir';
    b.style.background = '#7c4dff';
    b.textContent = '📌 Atribuir ao Enzo';
    b.onclick = async function() {
      if (typeof atual === 'undefined' || !atual) return alert('Abre uma conversa primeiro');
      var tirar = mapaAtribuidas[atual] === 'Enzo';
      var d = await (await fetchOriginal('/api/atribuir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telefone: atual, operador: tirar ? null : 'Enzo' })
      })).json();
      if (d.erro) return alert(d.erro);
      if (tirar) delete mapaAtribuidas[atual]; else mapaAtribuidas[atual] = 'Enzo';
      if (typeof fecharMenu === 'function') fecharMenu();
      if (typeof carregarLista === 'function') carregarLista();
      alert(tirar ? 'Atribuição removida' : '📌 Conversa atribuída ao Enzo');
    };
    menu.appendChild(b);
    var b2 = document.createElement('button');
    b2.id = 'btnAtribuirG';
    b2.style.background = '#128c7e';
    b2.textContent = '📌 Atribuir ao Guaraci';
    b2.onclick = async function() {
      if (typeof atual === 'undefined' || !atual) return alert('Abre uma conversa primeiro');
      var tirar = mapaAtribuidas[atual] === 'Guaraci Mariano';
      var d = await (await fetchOriginal('/api/atribuir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ telefone: atual, operador: tirar ? null : 'Guaraci Mariano' })
      })).json();
      if (d.erro) return alert(d.erro);
      if (tirar) delete mapaAtribuidas[atual]; else mapaAtribuidas[atual] = 'Guaraci Mariano';
      if (typeof fecharMenu === 'function') fecharMenu();
      if (typeof carregarLista === 'function') carregarLista();
      alert(tirar ? 'Atribuição removida' : '📌 Conversa atribuída ao Guaraci');
    };
    menu.appendChild(b2);
  }
  function atualizarBotao() {
    criarBotao();
    var b = document.getElementById('btnAtribuir');
    if (!b) return;
    var mostrar = (souGuaraci && typeof atual !== 'undefined' && atual) ? '' : 'none';
    b.style.display = mostrar;
    b.textContent = (typeof atual !== 'undefined' && mapaAtribuidas[atual] === 'Enzo')
      ? '📌 Tirar do Enzo' : '📌 Atribuir ao Enzo';
    var b2 = document.getElementById('btnAtribuirG');
    if (b2) {
      b2.style.display = mostrar;
      b2.textContent = (typeof atual !== 'undefined' && mapaAtribuidas[atual] === 'Guaraci Mariano')
        ? '📌 Tirar do Guaraci' : '📌 Atribuir ao Guaraci';
    }
  }
  carregarAtribuidas().then(function() {
    if (typeof carregarLista === 'function') carregarLista();
  });
  setInterval(atualizarBotao, 2500);
  setInterval(function(){if(!document.hidden)carregarAtribuidas()}, 10000);
})();
<\/script>`;
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const sendOriginal = res.send.bind(res);
    res.send = (corpo) => {
      if (typeof corpo === 'string' && corpo.includes('</body>'))
        corpo = corpo.replace('</body>', SCRIPT_ATRIBUIR + '</body>');
      return sendOriginal(corpo);
    };
  }
  next();
});
// ===== FIM ATRIBUIR =====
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
app.use('/webhook', (req, res, next) => {
  if (req.method !== 'POST' || !process.env.APP_SECRET) return next();
  const assinatura = req.headers['x-hub-signature-256'] || '';
  const esperada = 'sha256=' + crypto.createHmac('sha256', process.env.APP_SECRET).update(req.rawBody || '').digest('hex');
  const valida = assinatura.length === esperada.length && crypto.timingSafeEqual(Buffer.from(assinatura), Buffer.from(esperada));
  if (!valida) { console.log('webhook recusado: assinatura invalida'); return res.sendStatus(200); }
  next();
});
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const conversas = new Map();
const mensagensPorWamid = new Map(); // wamid -> { telefone, mensagem }
let carregandoBanco = false;
const { Pool } = require('pg');
const banco = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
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
      await banco.query('CREATE INDEX IF NOT EXISTS mensagens_wamid_idx ON mensagens (wamid)');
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
async function atualizarStatusMensagem(s) {
  const wamid = s && s.id;
  const novo = String((s && s.status) || '').toLowerCase();
  if (!wamid || !['sent', 'delivered', 'read', 'failed'].includes(novo)) return;
  const tsStatus = Number(s.timestamp) * 1000 || Date.now();
  const erroInfo = (s.errors || [])[0] || {};
  const erro = novo === 'failed'
    ? traduzirErroMeta(erroInfo.code, (erroInfo.error_data && erroInfo.error_data.details) || erroInfo.title || erroInfo.message)
    : null;
  const achada = mensagensPorWamid.get(wamid);
  if (achada) {
    const m = achada.mensagem;
    if (!podeAvancarStatus(m.status, novo)) return;
    m.status = novo;
    m.statusTs = tsStatus;
    m.erroStatus = novo === 'failed' ? erro : null;
  }
  // Grava mesmo se a mensagem nao estiver na memoria (ex.: restart): o
  // UPDATE acha a linha pelo wamid. Wamid desconhecido nao quebra nada.
  if (banco) await gravarStatusNoBanco({ wamid: wamid, status: novo, erroStatus: erro, statusTs: tsStatus });
  try { cacheConversas.ts = 0; } catch (e) {}
}
async function salvarNoBanco(telefone, nome, m) {
  if (!banco || carregandoBanco) return;
  let inseriu = false;
  try {
    await garantirColunasStatus();
    const statusCapturado = m.status || null, erroCapturado = m.erroStatus || null;
    await banco.query('INSERT INTO mensagens (telefone, nome, de, texto, tipo, midia_id, ts, operador, wamid, status, erro_status, status_ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
      [telefone, nome, m.de, m.texto, m.tipo || null, m.midiaId || null, m.ts || Date.now(), m.operador || null,
       m.wamid || null, statusCapturado, erroCapturado, m.statusTs || null]);
    inseriu = true;
    // O status pode ter avancado (webhook) enquanto o INSERT rodava.
    if (m.wamid && ((m.status || null) !== statusCapturado || (m.erroStatus || null) !== erroCapturado))
      await gravarStatusNoBanco(m).catch(e => console.log('erro gravando status', e.message));
  } catch (e) {
    if (inseriu) return;
    try { await banco.query('INSERT INTO mensagens (telefone, nome, de, texto, tipo, midia_id, ts, operador) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [telefone, nome, m.de, m.texto, m.tipo || null, m.midiaId || null, m.ts || Date.now(), m.operador || null]); }
    catch (e2) { console.log('erro salvando no banco', e2.message); }
  }
}
function pegarConversa(telefone, nome) {
  if (!conversas.has(telefone)) {
    const nova = { telefone, nome: nome || telefone, mensagens: [] };
    const pushOriginal = nova.mensagens.push.bind(nova.mensagens);
    nova.mensagens.push = function (...msgs) {
      const r = pushOriginal(...msgs);
      msgs.forEach(m => {
        if (m.wamid) mensagensPorWamid.set(m.wamid, { telefone: nova.telefone, mensagem: m });
        salvarNoBanco(nova.telefone, nova.nome, m);
      });
      return r;
    };
    conversas.set(telefone, nova);
  }
  const c = conversas.get(telefone);
  if (nome) c.nome = nome;
  return c;
}
async function carregarBanco() {
  if (!banco) { console.log('sem DATABASE_URL, rodando so na memoria'); return; }
  try {
    await banco.query('CREATE TABLE IF NOT EXISTS mensagens (id SERIAL PRIMARY KEY, telefone TEXT, nome TEXT, de TEXT, texto TEXT, tipo TEXT, midia_id TEXT, ts BIGINT)');
    await banco.query('ALTER TABLE mensagens ADD COLUMN IF NOT EXISTS operador TEXT');
    await garantirColunasStatus();
    await banco.query('CREATE TABLE IF NOT EXISTS etiquetas_conversas (telefone TEXT PRIMARY KEY, etiqueta INT, sub10 INT)');
    await banco.query('CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT)');
    const r = await banco.query('SELECT * FROM mensagens ORDER BY ts ASC');
    carregandoBanco = true;
    for (const l of r.rows) pegarConversa(l.telefone, l.nome).mensagens.push({
      de: l.de, texto: l.texto, tipo: l.tipo, midiaId: l.midia_id, ts: Number(l.ts), operador: l.operador,
      wamid: l.wamid || null, status: l.status || null, erroStatus: l.erro_status || null,
      statusTs: l.status_ts ? Number(l.status_ts) : null
    });
    carregandoBanco = false;
    console.log('banco carregado:', r.rows.length, 'mensagens');
  } catch (e) { carregandoBanco = false; console.log('erro carregando banco', e.message); }
}
carregarBanco();

// ===== NOTIFICACOES PUSH (Web Push, sem dependencia nova) =====
// Avisa no celular quando chega mensagem de cliente. Chaves VAPID: usa
// VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY (base64url) se existirem; senao gera
// uma vez e guarda na tabela push_config do Postgres (sobrevive a deploy).
// Sem banco, gera em memoria: inscricoes caem no restart e o painel
// reinscreve sozinho ao abrir (se a permissao ja estiver concedida).
// Notifica TODOS os operadores inscritos (Guaraci e Enzo).
const pushSubsMemoria = new Map();
const pushDedup = new Map();
let pushVapid = null;
let pushProntoPromise = null;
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
async function garantirPush() {
  if (pushVapid) return pushVapid;
  if (pushProntoPromise) return pushProntoPromise;
  pushProntoPromise = (async () => {
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      pushVapid = montarVapid(process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
      if (!pushVapid) console.log('push: VAPID_PUBLIC_KEY/PRIVATE_KEY invalidas, gerando novas');
    }
    if (banco) {
      try {
        await banco.query('CREATE TABLE IF NOT EXISTS push_config (chave TEXT PRIMARY KEY, valor TEXT)');
        await banco.query('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT, auth TEXT, operador TEXT, criado_em BIGINT)');
        if (!pushVapid) {
          const r = await banco.query("SELECT chave, valor FROM push_config WHERE chave IN ('vapid_publica','vapid_privada')");
          const mapa = {}; for (const l of r.rows) mapa[l.chave] = l.valor;
          if (mapa.vapid_publica && mapa.vapid_privada) pushVapid = montarVapid(mapa.vapid_publica, mapa.vapid_privada);
        }
        if (!pushVapid) {
          pushVapid = gerarVapid();
          await banco.query("INSERT INTO push_config (chave, valor) VALUES ('vapid_publica',$1),('vapid_privada',$2) ON CONFLICT (chave) DO UPDATE SET valor=EXCLUDED.valor", [pushVapid.publicaB64, pushVapid.privadaB64]);
          console.log('push: chaves VAPID geradas e salvas no banco');
        }
        const s = await banco.query('SELECT endpoint, p256dh, auth, operador FROM push_subs');
        for (const l of s.rows) pushSubsMemoria.set(l.endpoint, { endpoint: l.endpoint, p256dh: l.p256dh, auth: l.auth, operador: l.operador });
      } catch (e) { console.log('push: erro acessando banco', e.message); }
    }
    if (!pushVapid) { pushVapid = gerarVapid(); console.log('push: chaves VAPID em memoria (sem banco, inscricoes caem no restart)'); }
    return pushVapid;
  })();
  pushProntoPromise.catch(() => { pushProntoPromise = null; });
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
  await garantirPush();
  const corpo = criptografarPush(JSON.stringify(payload), sub);
  const topic = bufferParaB64url(crypto.createHash('sha256').update(String(payload.tag || 'painel')).digest()).slice(0, 32);
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': 'vapid t=' + jwtVapid(sub.endpoint) + ', k=' + pushVapid.publicaB64,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '43200',
      'Urgency': 'high',
      'Topic': topic
    },
    body: corpo,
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
    const nome = String(m.nome || '').trim();
    await enviarPushOperadores({
      title: '💬 ' + (nome && nome !== m.telefone ? nome : m.telefone),
      body: previaPush(m.tipo, m.texto),
      tag: 'conversa-' + m.telefone,
      telefone: m.telefone,
      url: '/?tel=' + encodeURIComponent(m.telefone)
    }, null);
  } catch (e) { console.log('push: erro notificando', e.message); }
}
app.get('/api/push/chave-publica', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'Sem login' });
  try { const v = await garantirPush(); res.json({ chavePublica: v.publicaB64 }); }
  catch (e) { res.status(400).json({ erro: e.message }); }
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
    const u = new URL(endpoint);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if ((u.protocol !== 'https:' && !local) || b64urlParaBuffer(p256dh).length !== 65 || b64urlParaBuffer(auth).length < 16)
      return res.status(400).json({ erro: 'Inscricao invalida' });
    pushSubsMemoria.set(endpoint, { endpoint, p256dh, auth, operador });
    if (banco) await banco.query('INSERT INTO push_subs (endpoint, p256dh, auth, operador, criado_em) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (endpoint) DO UPDATE SET p256dh=$2, auth=$3, operador=$4', [endpoint, p256dh, auth, operador, Date.now()]);
    res.json({ ok: true, operador });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/push/desinscrever', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({ erro: 'Sem login' });
  try { await garantirPush(); await removerInscricaoPush(String((req.body || {}).endpoint || '')); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/push/teste', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro: 'Sem login' });
  try {
    const r = await enviarPushOperadores({
      title: '🔔 Painel Guaraci',
      body: 'Notificação de teste — está funcionando!',
      tag: 'teste-' + Date.now(),
      url: '/'
    }, operador);
    res.json({ ok: true, enviados: r.enviados, total: r.total });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
// ===== FIM PUSH =====
app.get('/api/etiquetas', async (req, res) => {
  if (!banco) return res.json({ semBanco: true, mapa: {}, sub: {}, nomes: [], nomesSub: [] });
  try {
    await banco.query('CREATE TABLE IF NOT EXISTS etiquetas_conversas (telefone TEXT PRIMARY KEY, etiqueta INT, sub10 INT)');
    await banco.query('CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT)');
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
  try { const t = String(req.body.telefone || ''); if (!t) throw new Error('sem telefone');
    await banco.query('INSERT INTO etiquetas_conversas (telefone, etiqueta) VALUES ($1,$2) ON CONFLICT (telefone) DO UPDATE SET etiqueta = $2', [t, indiceValido(req.body.etiqueta)]);
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/etiquetas/sub10', async (req, res) => {
  if (!banco) return res.json({ ok: true, semBanco: true });
  try { const t = String(req.body.telefone || ''); if (!t) throw new Error('sem telefone');
    await banco.query('INSERT INTO etiquetas_conversas (telefone, sub10) VALUES ($1,$2) ON CONFLICT (telefone) DO UPDATE SET sub10 = $2', [t, indiceValido(req.body.sub10)]);
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/etiquetas/nomes', async (req, res) => {
  if (!banco) return res.json({ ok: true, semBanco: true });
  try {
    const nomes = (Array.isArray(req.body.nomes) ? req.body.nomes : []).slice(0, 10).map(n => String(n).slice(0, 30));
    const nomesSub = (Array.isArray(req.body.nomesSub) ? req.body.nomesSub : []).slice(0, 10).map(n => String(n).slice(0, 30));
    await banco.query("INSERT INTO config (chave, valor) VALUES ('nomesEtiquetas',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1", [JSON.stringify(nomes)]);
    await banco.query("INSERT INTO config (chave, valor) VALUES ('nomesSub10',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1", [JSON.stringify(nomesSub)]);
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/etiquetas/importar', async (req, res) => {
  if (!banco) return res.json({ ok: true, semBanco: true });
  try {
    const mapa = req.body.mapa || {}, sub = req.body.sub || {};
    for (const t of [...new Set([...Object.keys(mapa), ...Object.keys(sub)])])
      await banco.query('INSERT INTO etiquetas_conversas (telefone, etiqueta, sub10) VALUES ($1,$2,$3) ON CONFLICT (telefone) DO NOTHING', [t, indiceValido(mapa[t]), indiceValido(sub[t])]);
    const nomes = (Array.isArray(req.body.nomes) ? req.body.nomes : []).slice(0, 10).map(n => String(n).slice(0, 30));
    const nomesSub = (Array.isArray(req.body.nomesSub) ? req.body.nomesSub : []).slice(0, 10).map(n => String(n).slice(0, 30));
    if (nomes.length) await banco.query("INSERT INTO config (chave, valor) VALUES ('nomesEtiquetas',$1) ON CONFLICT (chave) DO NOTHING", [JSON.stringify(nomes)]);
    if (nomesSub.length) await banco.query("INSERT INTO config (chave, valor) VALUES ('nomesSub10',$1) ON CONFLICT (chave) DO NOTHING", [JSON.stringify(nomesSub)]);
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === VERIFY_TOKEN) return res.status(200).send(req.query['hub.challenge']);
  res.sendStatus(403);
});
app.post('/webhook', (req, res) => {
  res.sendStatus(200);
  try {
    const value = req.body.entry?.[0]?.changes?.[0]?.value;
    if (!value) return;
    for (const msg of value.messages || []) {
      const contato = (value.contacts || []).find(c => c.wa_id === msg.from);
      const conversa = pegarConversa(msg.from, contato?.profile?.name);
      let texto = '[' + msg.type + ']', midiaId = null;
      if (msg.type === 'text') texto = msg.text.body;
      if (msg.type === 'image') { texto = msg.image.caption || '📷 Foto'; midiaId = msg.image.id; }
      if (msg.type === 'audio') { texto = '🎤 Áudio'; midiaId = msg.audio.id; }
      if (msg.type === 'video') { texto = msg.video.caption || '🎥 Vídeo'; midiaId = msg.video.id; }
      if (msg.type === 'document') { texto = '📄 ' + (msg.document.filename || 'Documento'); midiaId = msg.document.id; }
      if (msg.type === 'sticker') { texto = 'Figurinha'; midiaId = msg.sticker.id; }
      if (msg.type === 'location') texto = '📍 Localização';
      if (msg.type === 'button') texto = msg.button.text;
      if (msg.type === 'interactive') texto = msg.interactive.button_reply?.title || msg.interactive.list_reply?.title || texto;
      conversa.mensagens.push({ de: 'cliente', texto, tipo: msg.type, midiaId, ts: Number(msg.timestamp) * 1000 || Date.now() });
      notificarPushCliente({ id: msg.id, telefone: msg.from, nome: contato?.profile?.name || conversa.nome, texto, tipo: msg.type });
    }
  } catch (e) { console.log('erro no webhook', e.message); }
});
app.get('/api/midia/:id', async (req, res) => {
  try {
    const r = await fetch('https://graph.facebook.com/v21.0/' + req.params.id, { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } });
    const dados = await r.json();
    if (!r.ok || !dados.url) throw new Error(dados.error?.message || 'mídia não encontrada');
    const arquivo = await fetch(dados.url, { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } });
    if (!arquivo.ok) throw new Error('erro ao baixar a mídia');
    res.type(dados.mime_type || arquivo.headers.get('content-type') || 'application/octet-stream');
    res.send(Buffer.from(await arquivo.arrayBuffer()));
  } catch (e) { res.status(400).send(e.message); }
});
let cacheConversas = { ts: 0, json: '', gz: null };
app.get('/api/conversas', (req, res) => {
  const agora = Date.now();
  if (agora - cacheConversas.ts > 1500) {
    const lista = [...conversas.values()].map(c => {
      let ultimaClienteTs = null, operador = null;
      for (let i = c.mensagens.length - 1; i >= 0 && (ultimaClienteTs === null || operador === null); i--) {
        const m = c.mensagens[i];
        if (ultimaClienteTs === null && m.de === 'cliente') ultimaClienteTs = m.ts;
        if (operador === null && m.de === 'eu') operador = m.operador || 'Guaraci Mariano';
      }
      return { telefone: c.telefone, nome: c.nome, ultima: c.mensagens[c.mensagens.length - 1] || null, ultimaClienteTs, operador };
    });
    lista.sort((a, b) => (b.ultima?.ts || 0) - (a.ultima?.ts || 0));
    cacheConversas = { ts: agora, json: JSON.stringify(lista), gz: null };
  }
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Vary', 'Accept-Encoding');
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    if (!cacheConversas.gz) cacheConversas.gz = require('zlib').gzipSync(cacheConversas.json);
    res.set('Content-Encoding', 'gzip');
    return res.send(cacheConversas.gz);
  }
  res.send(cacheConversas.json);
});
app.get('/api/conversas/:telefone', (req, res) => res.json(conversas.get(req.params.telefone) || { telefone: req.params.telefone, nome: req.params.telefone, mensagens: [] }));
async function enviarWhats(payload) {
  const r = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages', { method: 'POST', headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = dados.error || {};
    const erro = new Error(traduzirErroMeta(e.code, e.message));
    erro.codigoMeta = e.code;
    throw erro;
  }
  return dados;
}
async function subirMidia(buffer, tipoMime, nomeArquivo) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp'); form.append('type', tipoMime);
  form.append('file', new Blob([buffer], { type: tipoMime }), nomeArquivo);
  const up = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/media', { method: 'POST', headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN }, body: form });
  const dados = await up.json().catch(() => ({}));
  if (!up.ok) {
    const e = dados.error || {};
    const erro = new Error(traduzirErroMeta(e.code, e.message || 'erro ao subir o arquivo'));
    erro.codigoMeta = e.code;
    throw erro;
  }
  return dados.id;
}
app.post('/api/enviar', async (req, res) => {
  const c = pegarConversa(req.body.telefone);
const at = banco ? (await banco.query('SELECT operador FROM atribuicoes WHERE telefone=$1', [req.body.telefone])).rows[0] : null;
if (req.operador !== 'Guaraci Mariano' && (!at || at.operador !== req.operador)) return res.status(403).json({ erro: 'Sem permissao para enviar nesta conversa' });  try {
    const resultado = await enviarWhats({ messaging_product: 'whatsapp', to: req.body.telefone, type: 'text', text: { body: req.body.texto } });
    const wamid = (resultado && resultado.messages && resultado.messages[0] && resultado.messages[0].id) || null;
    c.mensagens.push({ de: 'eu', texto: req.body.texto, ts: Date.now(), operador: req.operador, wamid: wamid, status: 'sent', statusTs: Date.now() });
    res.json({ ok: true, status: 'sent', wamid: wamid });
  } catch (e) {
    c.mensagens.push({ de: 'eu', texto: req.body.texto, ts: Date.now(), operador: req.operador, status: 'failed', erroStatus: e.message, statusTs: Date.now() });
    res.status(400).json({ erro: e.message });
  }
});
app.get('/api/fechadas', async (req, res) => {
  if (!banco) return res.json({ semBanco: true, mapa: {} });
  try {
    await banco.query('CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT)');
    const r = await banco.query("SELECT valor FROM config WHERE chave = 'fechadasConversas'");
    let mapa = {};
    try { mapa = r.rows.length ? JSON.parse(r.rows[0].valor) : {}; } catch (e) {}
    res.json({ mapa, souGuaraci: req.operador === 'Guaraci Mariano' });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/fechadas', async (req, res) => {
  if (!banco) return res.json({ ok: true, semBanco: true });
  try {
    await banco.query('CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT)');
    await banco.query("INSERT INTO config (chave, valor) VALUES ('fechadasConversas',$1) ON CONFLICT (chave) DO UPDATE SET valor = $1", [JSON.stringify(req.body.mapa || {})]);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/api/qualidade', async (req, res) => {
  try {
    const r = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '?fields=quality_rating,display_phone_number,messaging_limit_tier', { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } });
    const dados = await r.json();
    if (!r.ok) throw new Error(dados.error?.message || 'erro ao buscar qualidade');
    res.json({ qualidade: dados.quality_rating || 'UNKNOWN', numero: dados.display_phone_number || '', limite: dados.messaging_limit_tier || '' });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/api/modelos', async (req, res) => {
  try {
    res.json(await buscarModelosMeta(true));
  } catch (e) { res.status(400).json({ erro: erroEnvioModelo(e) }); }
});
app.post('/api/audio', express.raw({ type: 'audio/ogg', limit: '16mb' }), async (req, res) => {
  try {
    const telefone = req.query.telefone;
    if (!telefone) throw new Error('sem telefone');
    if (!req.body || !req.body.length) throw new Error('áudio vazio');
    const midiaId = await subirMidia(req.body, 'audio/ogg', 'audio.ogg');
    let resultado;
    try {
      resultado = await enviarWhats({ messaging_product: 'whatsapp', to: telefone, type: 'audio', audio: { id: midiaId, voice: true } });
    } catch (e) {
      pegarConversa(telefone).mensagens.push({ de: 'eu', texto: '🎤 Áudio enviado', tipo: 'audio', midiaId, ts: Date.now(), operador: req.operador, status: 'failed', erroStatus: e.message, statusTs: Date.now() });
      throw e;
    }
    const wamid = (resultado && resultado.messages && resultado.messages[0] && resultado.messages[0].id) || null;
    pegarConversa(telefone).mensagens.push({ de: 'eu', texto: '🎤 Áudio enviado', tipo: 'audio', midiaId, ts: Date.now(), operador: req.operador, wamid: wamid, status: 'sent', statusTs: Date.now() });
    res.json({ ok: true, status: 'sent', wamid: wamid }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/arquivo', express.raw({ type: '*/*', limit: '100mb' }), async (req, res) => {
  try {
    const telefone = req.query.telefone, nome = req.query.nome || 'arquivo', legenda = req.query.legenda || '';
    const tipoMime = req.headers['content-type'] || 'application/octet-stream';
    if (!telefone) throw new Error('sem telefone');
    if (!req.body || !req.body.length) throw new Error('arquivo vazio');
    const tipo = (tipoMime === 'image/jpeg' || tipoMime === 'image/png') ? 'image' : (tipoMime === 'video/mp4' || tipoMime === 'video/3gpp') ? 'video' : 'document';
    const midiaId = await subirMidia(req.body, tipoMime, nome);
    const payload = { messaging_product: 'whatsapp', to: telefone, type: tipo };
    payload[tipo] = { id: midiaId };
    if (legenda && tipo !== 'document') payload[tipo].caption = legenda;
    if (tipo === 'document') payload[tipo].filename = nome;
    const texto = tipo === 'image' ? (legenda || '📷 Foto enviada') : tipo === 'video' ? (legenda || '🎥 Vídeo enviado') : '📄 ' + nome;
    let resultado;
    try {
      resultado = await enviarWhats(payload);
    } catch (e) {
      pegarConversa(telefone).mensagens.push({ de: 'eu', texto, tipo, midiaId, ts: Date.now(), operador: req.operador, status: 'failed', erroStatus: e.message, statusTs: Date.now() });
      throw e;
    }
    const wamid = (resultado && resultado.messages && resultado.messages[0] && resultado.messages[0].id) || null;
    pegarConversa(telefone).mensagens.push({ de: 'eu', texto, tipo, midiaId, ts: Date.now(), operador: req.operador, wamid: wamid, status: 'sent', statusTs: Date.now() });
    res.json({ ok: true, status: 'sent', wamid: wamid }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/encoderWorker.js', async (req, res) => { const r = await fetch('https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/encoderWorker.umd.js'); res.type('application/javascript').send(await r.text()); });
app.get('/OggOpusEncoder.wasm', async (req, res) => { const r = await fetch('https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/OggOpusEncoder.wasm'); res.type('application/wasm').send(Buffer.from(await r.arrayBuffer())); });
const CSS_BALAO = `.balao{max-width:min(65%,560px);width:fit-content;padding:7px 10px 8px;border-radius:8px;margin:3px 0;box-shadow:0 1px 1px rgba(11,20,26,.13);flex-shrink:0;overflow-wrap:anywhere;word-break:break-word;font-size:14.5px;line-height:1.42;color:#111b21;position:relative}.cliente{background:#fff;align-self:flex-start;border-top-left-radius:0}.eu{background:#d9fdd3;align-self:flex-end;border-top-right-radius:0}.balao audio{width:240px;max-width:100%}.balao img,.balao video{max-width:280px;border-radius:6px;display:block}.balao a{color:#027eb5}.metaBalao{display:flex;justify-content:flex-end;align-items:center;gap:5px;font-size:11.5px;color:#5b6b73;margin-top:4px;line-height:1.15;min-height:14px}.metaBalao .hora{white-space:nowrap}.ticks{font-size:12.5px;font-weight:700;color:#8696a0;letter-spacing:-2.5px;padding-right:2.5px;white-space:nowrap}.ticksLido{color:#53bdeb}.ticksFalha{color:#c62828;letter-spacing:0;padding-right:0}.erroEnvio{color:#c62828;font-size:11.5px;font-weight:600;margin-top:4px;line-height:1.35}`;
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
  return '';
}
function rodapeBalao(m){
  const hora=horaBalao(m),ticks=ticksBalao(m);
  let html='';
  if(hora||ticks)html+='<div class="metaBalao"><span class="hora">'+hora+'</span>'+ticks+'</div>';
  if(m.de==='eu'&&m.status==='failed')html+='<div class="erroEnvio">⚠️ Não entregou'+(m.erroStatus?': '+esc(m.erroStatus):'')+'</div>';
  return html;
}
function conteudoBalao(m){
  const cab=m.operador?'<div style="font-size:11px;font-weight:bold;color:#128c7e;margin-bottom:3px">👤 '+esc(m.operador)+'</div>':'';
  const rodape=rodapeBalao(m);
  if(m.midiaId && m.tipo==='audio') return cab+'<audio controls src="/api/midia/'+m.midiaId+'"></audio>'+rodape;
  if(m.midiaId && (m.tipo==='image'||m.tipo==='sticker')) return cab+'<img src="/api/midia/'+m.midiaId+'">'+esc(m.texto)+rodape;
  if(m.midiaId && m.tipo==='video') return cab+'<video controls src="/api/midia/'+m.midiaId+'"></video>'+esc(m.texto)+rodape;
  if(m.midiaId && m.tipo==='document') return cab+'<a href="/api/midia/'+m.midiaId+'" target="_blank">'+esc(m.texto)+'</a>'+rodape;
  return cab+esc(m.texto)+rodape;
}
// SEM recarga automatica por versao: recarregar em loop no PWA do
// iOS pode deixar a tela branca. Pagina nova chega pelos headers
// anti-cache (no-store) ao fechar/reabrir o aplicativo.`;
app.get('/funil', (req, res) => res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Funil de vendas</title><style>
*{box-sizing:border-box}
body{font-family:"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;margin:0;background:#eae6df;color:#111b21}
#topoFunil{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 18px;background:#008069;color:#fff;box-shadow:0 2px 8px rgba(11,20,26,.18)}
#topoFunil h1{font-size:20px;margin:0;font-weight:600}
#topoFunil button{padding:10px 16px;border:0;border-radius:999px;background:#fff;color:#008069;cursor:pointer;font-weight:700;font-family:inherit}
#topoFunil button:hover{background:#d9fdd3}
#quadro{display:flex;gap:14px;padding:16px;overflow-x:auto;align-items:flex-start;height:calc(100vh - 66px)}
.coluna{background:#f0f2f5;border:1px solid #d1d7db;border-radius:12px;width:272px;flex-shrink:0;display:flex;flex-direction:column;max-height:100%;box-shadow:0 1px 3px rgba(11,20,26,.08)}
.coluna.sobre{outline:3px dashed #00a884;outline-offset:-3px}
.cabecalho{padding:13px 14px;font-weight:600;display:flex;align-items:center;gap:8px;border-bottom:1px solid #e9edef}
.bolinha{width:14px;height:14px;border-radius:50%;flex-shrink:0}
.qtd{margin-left:auto;background:#d9fdd3;color:#008069;border-radius:999px;padding:2px 10px;font-size:13px;font-weight:700}
.cartoes{padding:10px;overflow-y:auto;display:flex;flex-direction:column;gap:9px;min-height:60px}
.cartao{background:#fff;border-radius:10px;padding:11px 12px;cursor:grab;box-shadow:0 1px 2px rgba(11,20,26,.14);border:1px solid #e9edef}
.cartao:hover{box-shadow:0 3px 8px rgba(11,20,26,.16)}
.cartao.arrastando{opacity:.4}
.nome{font-weight:600}.numero{color:#667781;font-size:12px;margin-top:1px}
.ultima{color:#667781;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:4px}
.vazio{color:#8696a0;font-size:13px;text-align:center;padding:14px 0}
#modalChat{display:none;position:fixed;inset:0;background:rgba(11,20,26,.55);z-index:30;align-items:center;justify-content:center;padding:16px}
#caixaChat{background:#fff;border-radius:14px;width:min(560px,96vw);height:min(640px,94vh);display:flex;flex-direction:column;overflow:hidden;box-shadow:0 12px 40px rgba(11,20,26,.3)}
#topoChat{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:13px 16px;background:#f0f2f5;border-bottom:1px solid #d1d7db;font-weight:600}
#btnFecharChat{border:0;background:#e53935;color:#fff;width:34px;height:34px;border-radius:50%;cursor:pointer;font-size:16px;font-weight:bold;flex-shrink:0}
#msgsFunil{flex:1;overflow-y:auto;overflow-x:hidden;padding:18px 6%;display:flex;flex-direction:column;background-color:#efeae2;background-image:url("https://static.whatsapp.net/rsrc.php/v4/yl/r/gi_DckOUM5a.png");background-repeat:repeat;background-size:412px}
#msgsFunil>.balao:first-child{margin-top:auto}
#msgsFunil::-webkit-scrollbar{width:6px}#msgsFunil::-webkit-scrollbar-track{background:transparent}#msgsFunil::-webkit-scrollbar-thumb{background:rgba(11,20,26,.22);border-radius:3px;border:0}
${CSS_BALAO}
#rodapeChat{display:flex;gap:8px;padding:10px 12px;background:#f0f2f5;border-top:1px solid #e9edef}
#textoFunil{flex:1;padding:12px 18px;border:0;border-radius:24px;font-family:inherit;font-size:15px;box-shadow:0 1px 2px rgba(11,20,26,.08);min-width:0}
#textoFunil:focus{outline:none;box-shadow:0 0 0 2px #00a884}
#btnEnviarFunil{padding:10px 18px;border:0;border-radius:999px;background:#00a884;color:#fff;cursor:pointer;font-weight:700;font-family:inherit}
</style></head><body>
<div id="topoFunil"><h1>📊 Funil de vendas</h1><span><button onclick="carregarFunil()">🔄 Atualizar</button> <button onclick="window.location.href='/'">💬 Voltar pras conversas</button></span></div>
<div id="quadro"></div>
<div id="modalChat"><div id="caixaChat"><div id="topoChat"><span id="tituloChat"></span><button id="btnFecharChat" onclick="fecharChatFunil()">✕</button></div>
<div id="msgsFunil"></div><div id="rodapeChat"><input id="textoFunil" placeholder="Digite a mensagem" onkeydown="if(event.key==='Enter')enviarFunil()"><button id="btnEnviarFunil" onclick="enviarFunil()">Enviar</button></div></div></div>
<script>
const CORES=['#e53935','#fb8c00','#fdd835','#43a047','#00acc1','#1e88e5','#5e35b1','#d81b60','#6d4c41','#546e7a'];
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function lerLocal(c,p){try{return JSON.parse(localStorage.getItem(c)||p)}catch(e){return JSON.parse(p)}}
let cacheNomesFunil=lerLocal('nomesEtiquetas','[]'),cacheMapaFunil=lerLocal('etiquetasConversas','{}');
function nomesEtiquetas(){return CORES.map(function(_,i){return cacheNomesFunil[i]||('Etiqueta '+(i+1))})}
function arquivadasConversas(){return lerLocal('arquivadasConversas','{}')}
async function carregarEtiquetasBancoFunil(){try{const d=await(await fetch('/api/etiquetas')).json();if(d.semBanco||d.erro)return;
if(Object.keys(d.mapa||{}).length||(d.nomes||[]).length){cacheMapaFunil=d.mapa||{};if((d.nomes||[]).length)cacheNomesFunil=d.nomes;
localStorage.setItem('etiquetasConversas',JSON.stringify(cacheMapaFunil));localStorage.setItem('nomesEtiquetas',JSON.stringify(cacheNomesFunil));}}catch(e){}}
let arrastandoTel='',chatAtual='',assinaturaChat='';
async function carregarFunil(){if(arrastandoTel)return;await carregarEtiquetasBancoFunil();
let lista;
try{const r=await fetch('/api/conversas',{cache:'no-store'});lista=await r.json();
if(r.status===401){location.href='/login';return}
if(!r.ok||!Array.isArray(lista))throw new Error('resposta invalida');
}catch(e){const q=document.getElementById('quadro');
if(q&&!q.children.length)q.innerHTML='<div style="padding:18px;color:#c62828;font-weight:600">⚠️ Não consegui carregar. Tentando de novo...</div>';
return}
const nomes=nomesEtiquetas(),mapa=cacheMapaFunil,arq=arquivadasConversas();
const ativas=lista.filter(function(c){return !arq[c.telefone]});
const colunas=[{idx:-1,nome:'Sem etiqueta',cor:'#ccc'}].concat(nomes.map(function(n,i){return{idx:i,nome:n,cor:CORES[i]}}));
document.getElementById('quadro').innerHTML=colunas.map(function(col){
const clientes=ativas.filter(function(c){return col.idx===-1?mapa[c.telefone]===undefined:mapa[c.telefone]===col.idx});
const cartoes=clientes.map(function(c){return '<div class="cartao" draggable="true" data-tel="'+c.telefone+'" onclick="abrirCliente(\\''+c.telefone+'\\')"><div class="nome">'+esc(c.nome)+'</div><div class="numero">'+esc(c.telefone)+'</div><div class="ultima">'+(c.ultima?esc(c.ultima.texto):'')+'</div></div>'}).join('');
return '<div class="coluna" data-idx="'+col.idx+'"><div class="cabecalho"><span class="bolinha" style="background:'+col.cor+'"></span>'+esc(col.nome)+'<span class="qtd">'+clientes.length+'</span></div><div class="cartoes">'+(cartoes||'<div class="vazio">Ninguém aqui</div>')+'</div></div>'}).join('');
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
arrastandoTel='';carregarFunil()})});}
${JS_BALAO}
async function carregarChatFunil(){if(!chatAtual)return;const c=await(await fetch('/api/conversas/'+chatAtual,{cache:'no-store'})).json();
document.getElementById('tituloChat').textContent=c.nome+' ('+c.telefone+')';
const a=chatAtual+':'+c.mensagens.length+':'+(c.mensagens[c.mensagens.length-1]?.ts||0)+':'+c.mensagens.map(function(m){return (m.status||'')+(m.erroStatus?'!':'')}).join(',');
if(a!==assinaturaChat){assinaturaChat=a;document.getElementById('msgsFunil').innerHTML=c.mensagens.map(function(m){return '<div class="balao '+m.de+'">'+conteudoBalao(m)+'</div>'}).join('');
const b=document.getElementById('msgsFunil');b.scrollTop=b.scrollHeight;}}
function abrirCliente(t){chatAtual=t;assinaturaChat='';document.getElementById('modalChat').style.display='flex';carregarChatFunil();document.getElementById('textoFunil').focus()}
function fecharChatFunil(){chatAtual='';document.getElementById('modalChat').style.display='none';carregarFunil()}
document.getElementById('modalChat').addEventListener('click',function(e){if(e.target===this)fecharChatFunil()});
async function enviarFunil(){const texto=document.getElementById('textoFunil').value.trim();if(!chatAtual||!texto)return;
const d=await(await fetch('/api/enviar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:chatAtual,texto:texto})})).json();
if(d.erro)return alert(d.erro);document.getElementById('textoFunil').value='';carregarChatFunil()}
carregarFunil();setInterval(function(){if(document.hidden)return;carregarFunil();carregarChatFunil()},5000);
</script></body></html>`));
app.get('/', (req, res) => res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Corretor Guaraci Mariano — Painel WhatsApp</title><link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#008069"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="apple-mobile-web-app-title" content="Painel Guaraci"><link rel="apple-touch-icon" href="/icon-192.png"><link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png"><style>
*{box-sizing:border-box}
body{font-family:"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif;margin:0;display:flex;height:100vh;background:#eae6df;color:#111b21;-webkit-font-smoothing:antialiased}
button{font-family:inherit;transition:background .15s,box-shadow .15s,transform .05s}
button:hover{filter:brightness(.96)}button:active{transform:scale(.98)}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid #00a884;outline-offset:1px}
#coluna{width:390px;max-width:42vw;flex-shrink:0;background:#fff;border-right:1px solid #d1d7db;display:flex;flex-direction:column;box-shadow:2px 0 8px rgba(11,20,26,.06);z-index:2}
#coluna>div:has(>#fotoOperador){background:#f0f2f5;padding:12px 16px!important;gap:12px!important}
#fotoOperador{background:#008069!important;box-shadow:0 1px 3px rgba(11,20,26,.25)}
#filtroEtiqueta{padding:12px 14px 10px;border-bottom:1px solid #e9edef;background:#fff}
#filtroEtiqueta button{width:100%;box-sizing:border-box}
#filtroBtn,#filtroSub10Btn{background:#f0f2f5;color:#111b21;border:1px solid transparent;font-weight:600;text-align:left;border-radius:10px;padding:11px 14px;font-size:14px}
#filtroBtn:hover,#filtroSub10Btn:hover{background:#e9edef}
#listaFiltro,#listaFiltroSub10{margin-top:6px}
#busca{width:100%;box-sizing:border-box;margin-top:10px;background:#f0f2f5;border:1px solid transparent;border-radius:10px;padding:11px 14px;font-size:14px}
#busca:focus{background:#fff;border-color:#00a884;outline:none}
#btnAguardando{width:100%;box-sizing:border-box;border:1px solid #f3c2c2!important;border-radius:10px;padding:11px 14px;font-weight:700;font-size:14px;text-align:left;cursor:pointer;margin-bottom:10px}
#qualidadeNumero{padding:8px 14px!important;background:#f7f8fa;color:#3b4a54}
#coluna>div:has(>#btnOpTodos),#coluna>div:has(>#btnAbertas){padding:8px 14px!important;gap:8px!important;background:#fff}
#btnOpTodos,#btnOpGuaraci,#btnOpEnzo,#btnAbertas,#btnFechadas{padding:8px 6px!important;font-size:13px!important;border-radius:999px!important;letter-spacing:.2px}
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
.naoLida{width:19px;height:19px;border-radius:50%;background:#25d366;flex-shrink:0;margin-top:6px;margin-left:6px;box-shadow:0 0 0 3px #d9fdd3}
.sirene{font-size:22px;flex-shrink:0;animation:piscar .5s infinite alternate}
@keyframes piscar{from{opacity:1;transform:scale(1)}to{opacity:.2;transform:scale(1.25)}}
.prazo{font-size:12px;font-weight:600;margin-top:3px}.parada{color:#e65100}.falta{color:#2e7d32}.vencido{color:#c62828}
.etiqueta{display:inline-block;color:#fff;font-size:11px;font-weight:700;padding:2px 9px;border-radius:999px;margin-top:5px;letter-spacing:.2px}
#msgs{flex:1;overflow-y:auto;overflow-x:hidden;padding:20px 7% 14px;display:flex;flex-direction:column;background-color:#efeae2;background-image:url("https://static.whatsapp.net/rsrc.php/v4/yl/r/gi_DckOUM5a.png");background-repeat:repeat;background-size:412px}
#msgs>.balao:first-child{margin-top:auto}
#msgs::-webkit-scrollbar,#lista::-webkit-scrollbar{width:6px}
#msgs::-webkit-scrollbar-track,#lista::-webkit-scrollbar-track{background:transparent}
#msgs::-webkit-scrollbar-thumb,#lista::-webkit-scrollbar-thumb{background:rgba(11,20,26,.22);border-radius:3px;border:0}
#msgs::-webkit-scrollbar-thumb:hover,#lista::-webkit-scrollbar-thumb:hover{background:rgba(11,20,26,.38)}
${CSS_BALAO}
#rodape{display:flex;gap:8px;padding:10px 14px;background:#f0f2f5;border-top:1px solid #e9edef;flex-wrap:wrap;align-items:center}
input,textarea,select{padding:10px;border:1px solid #d1d7db;border-radius:8px;font-family:inherit;font-size:14px;color:#111b21;background:#fff}
#texto{flex:1;min-width:180px;border:0;border-radius:24px;padding:12px 18px!important;font-size:15px!important;box-shadow:0 1px 2px rgba(11,20,26,.08)}
#texto:focus{outline:none;box-shadow:0 0 0 2px #00a884}
button{padding:10px 16px;border:0;border-radius:8px;background:#00a884;color:#fff;cursor:pointer;font-weight:600}
#rodape button,#rodape input{padding:10px 14px;font-size:13.5px}
#rodape button{border-radius:999px}
#btnGravar{background:#008069}#btnGravar.gravando{background:#e53935;animation:piscar .6s infinite alternate}
#btnAnexar{background:#54656f}
#btnSirene{background:#e53935}#btnArquivar{background:#54656f}#btnMenu{background:#54656f;font-size:14px;font-weight:700;border-radius:999px;padding:9px 16px}
#btnFunil{background:#00897b}#btnDisparo{background:#008069}#btnEtiquetas{background:#7c4dff}
#btnReabrirConversa{background:#008069}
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
.previaModelo{display:none;position:absolute;right:280px;bottom:0;width:320px;max-width:80vw;background:#d9fdd3;color:#111b21;border-radius:10px;border-top-right-radius:0;box-shadow:0 6px 20px rgba(11,20,26,.25);padding:14px;z-index:26;white-space:pre-wrap;font-size:14px;line-height:1.45}
#previaModeloDisparo{display:none;background:#d9fdd3;color:#111b21;border-radius:10px;padding:14px;margin-top:10px;white-space:pre-wrap;font-size:14px;line-height:1.45}
.caixaVariaveisModelo{display:none;flex:0 0 auto;position:relative;z-index:5;background:#fff;border-top:2px solid #00a884;box-shadow:0 -4px 14px rgba(11,20,26,.12);padding:12px 14px;max-height:45vh;max-height:45dvh;overflow-y:auto;-webkit-overflow-scrolling:touch}
#msgs{min-height:0}
.campoMidiaModelo{border:1px dashed #00a884;border-radius:12px;padding:12px;background:#f0f2f5}
.caixaVariaveisModelo label.btnEscolherMidia,#variaveisModeloDisparo label.btnEscolherMidia{display:inline-block;color:#fff;margin:0}
.btnEscolherMidia{display:inline-block;background:#008069;color:#fff;font-weight:700;border-radius:999px;padding:12px 18px;font-size:15px;cursor:pointer}
.previaMidiaModelo{margin-top:10px}
.previaMidiaModelo img,.previaMidiaModelo video{max-width:min(280px,100%);max-height:220px;border-radius:10px;display:block}
.statusMidiaModelo{font-size:13px;color:#3b4a54;margin-top:8px}
.acoesMidiaModelo{display:none;gap:8px;margin-top:10px}
.acoesMidiaModelo button{flex:1;border-radius:999px;padding:10px 12px;font-size:13.5px}
.btnRemoverMidia{background:#e53935}
.linkMidiaModelo{margin-top:10px;font-size:13px;color:#667781}
.linkMidiaModelo summary{cursor:pointer}
.linkMidiaModelo input{margin-top:8px}
.caixaVariaveisModelo .tituloVariaveis{font-weight:700;font-size:13px;color:#008069;margin-bottom:8px}
.caixaVariaveisModelo label{display:block;font-weight:600;font-size:13px;color:#3b4a54;margin:8px 0 4px}
.caixaVariaveisModelo input{width:100%;box-sizing:border-box;padding:11px 12px;font-size:15px;border:1px solid #d1d7db;border-radius:10px;background:#fff}
.caixaVariaveisModelo input:focus{outline:none;border-color:#00a884;box-shadow:0 0 0 2px #d9fdd3}
.previaVariaveis{background:#d9fdd3;color:#111b21;border-radius:10px;border-top-right-radius:0;padding:12px;margin-top:10px;white-space:pre-wrap;font-size:14px;line-height:1.45}
#variaveisModeloDisparo{display:none;margin-top:10px;background:#fff;border:2px solid #00a884;border-radius:12px;padding:12px}
#variaveisModeloDisparo .tituloVariaveis{font-weight:700;font-size:13px;color:#008069;margin-bottom:8px}
#variaveisModeloDisparo label{display:block;font-weight:600;font-size:13px;color:#3b4a54;margin:8px 0 4px}
#variaveisModeloDisparo input{width:100%;box-sizing:border-box;padding:11px 12px;font-size:15px;border:1px solid #d1d7db;border-radius:10px;background:#fff}
.previaTitulo{font-weight:700;font-size:12px;color:#008069;margin-bottom:8px}
.opcaoEtiqueta{background:#fff;color:#111b21;border:1px solid #e9edef;text-align:left !important;display:flex;align-items:center;border-radius:8px;font-weight:500}
.opcaoEtiqueta:hover{background:#f5f6f6}
#topo{padding:10px 16px;background:#f0f2f5;border-bottom:1px solid #d1d7db;font-weight:600;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;min-height:64px}
#titulo{font-size:16px;color:#111b21}
#fotoTopo{background:#dfe5e7;color:#54656f}
#relogioDigital{font-size:17px!important;font-weight:700;background:#111b21!important;color:#fff;padding:7px 13px!important;border-radius:999px!important;font-variant-numeric:tabular-nums;letter-spacing:.5px}
#timer24h,#statusLeitura{font-size:13px;font-weight:700;background:#fff;border:1px solid #d1d7db;color:#3b4a54;padding:7px 12px;border-radius:999px;white-space:nowrap}
#bannerErro{box-shadow:0 6px 20px rgba(11,20,26,.25);border-radius:10px}
.modal{display:none;position:fixed;inset:0;background:rgba(11,20,26,.55);z-index:10;align-items:center;justify-content:center;padding:16px}
.caixa{background:#fff;border-radius:14px;padding:24px;width:min(540px,94vw);max-height:92vh;overflow:auto;box-shadow:0 12px 40px rgba(11,20,26,.3)}
.caixa h2{margin:0 0 6px;font-size:20px}.caixa p{color:#667781;font-size:14px;margin:0 0 14px;line-height:1.5}
.caixa label{display:block;font-weight:600;font-size:14px;margin:14px 0 6px}
#numeros{width:100%;height:140px;box-sizing:border-box}#destinoDisparo{width:100%;box-sizing:border-box}
.linhaLista{display:flex;gap:8px}.linhaLista input,.linhaLista select{flex:1;min-width:0}
.linhaEtiqueta{display:flex;gap:10px;align-items:center;margin:8px 0}.bolinha{width:22px;height:22px;border-radius:50%;flex-shrink:0}.linhaEtiqueta input{flex:1}
#progresso{margin-top:14px;font-size:14px;white-space:pre-wrap}
#barraFundo{display:none;height:12px;background:#e9edef;border-radius:6px;margin-top:10px;overflow:hidden}#barra{height:100%;width:0;background:#25d366;transition:width .3s}
.botoes{display:flex;gap:10px;margin-top:18px}.botoes button{flex:1;border-radius:999px;padding:12px}.btnFechar{background:#8696a0}#btnApagarLista{background:#e53935}
button:disabled{opacity:.5;cursor:default}
@media(max-width:900px){#coluna{width:300px;max-width:46vw}#msgs{padding:16px 4% 12px}.balao{max-width:82%}}
@media(max-width:640px){#coluna{width:210px;max-width:52vw}.previaModelo{right:0;bottom:calc(100% + 8px)}#relogioDigital{display:none}#titulo{font-size:14px}}
/* ===== Aplicativo no celular (PWA) ===== */
#btnVoltarMobile{display:none;align-items:center;justify-content:center;width:40px;height:40px;padding:0;border-radius:50%;background:transparent;color:#008069;font-size:24px;line-height:1;flex-shrink:0}
#btnInstalarApp{display:none;width:100%;box-sizing:border-box;margin-top:10px;background:#008069;border-radius:10px;padding:11px 14px;font-size:14px;text-align:center}
#btnNotificacoes{width:100%;box-sizing:border-box;margin-top:8px;background:#fff;color:#008069;border:1px solid #008069;border-radius:10px;padding:10px 14px;font-size:14px;font-weight:bold;text-align:center;cursor:pointer}
#btnSair{width:100%;box-sizing:border-box;margin-top:6px;background:transparent;color:#8696a0;border:0;border-radius:10px;padding:8px 14px;font-size:13px;text-align:center;cursor:pointer}
#btnTestarNotificacao{display:none;width:100%;box-sizing:border-box;margin-top:6px;background:#e7f6f0;color:#008069;border:0;border-radius:10px;padding:9px 14px;font-size:13px;text-align:center;cursor:pointer}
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
</style></head><body>
<div id="coluna"><div style="display:flex;gap:10px;align-items:center;padding:10px;border-bottom:1px solid #e9edef"><div id="fotoOperador" title="Clica pra trocar a foto" onclick="document.getElementById('arquivoFotoOperador').click()" style="width:56px;height:56px;border-radius:50%;background:#546e7a;color:#fff;font-size:24px;font-weight:bold;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;background-size:cover;background-position:center">${req.operador.charAt(0)}</div><input type="file" id="arquivoFotoOperador" accept="image/*" style="display:none" onchange="trocarFotoOperador(this)"><div style="min-width:0"><div style="font-weight:bold">Operador: ${req.operador}</div><div style="color:#666;font-size:14px">Empresa: Vivaz House</div><div style="color:#128c7e;font-size:12px;cursor:pointer" onclick="document.getElementById('arquivoFotoOperador').click()">📷 Anexar foto</div></div></div><div id="filtroEtiqueta">
<button id="filtroBtn" onclick="alternarListaFiltro()"></button><span id="listaFiltro" class="listaEtiquetas"></span>
<button id="filtroSub10Btn" onclick="alternarListaFiltroSub10()" style="margin-top:8px;display:none"></button><span id="listaFiltroSub10" class="listaEtiquetas"></span>
<input id="busca" placeholder="🔍 Buscar pelo nome ou número de telefone" oninput="carregarLista()">
<button id="btnInstalarApp" onclick="instalarApp()">📲 Instalar aplicativo</button>
<button id="btnNotificacoes" onclick="alternarNotificacoes()">🔔 Ativar notificações</button>
<button id="btnTestarNotificacao" onclick="testarNotificacao()">🔔 Testar notificação</button>
<button id="btnSair" onclick="location.href='/logout'">Sair</button>
</div><div id="qualidadeNumero" style="padding:6px 10px;border-bottom:1px solid #e9edef;font-weight:bold;font-size:12px">🚨 Qualidade do número: carregando...</div><div style="display:flex;gap:6px;padding:6px 10px;border-bottom:1px solid #e9edef"><button id="btnOpTodos" onclick="alternarFiltroOperador('todos')" style="flex:1;background:#128c7e;font-weight:bold;padding:3px 4px;font-size:11px">👥 Todos</button><button id="btnOpGuaraci" onclick="alternarFiltroOperador('Guaraci Mariano')" style="flex:1;background:#999;font-weight:bold;padding:3px 4px;font-size:11px">Guaraci</button><button id="btnOpEnzo" onclick="alternarFiltroOperador('Enzo')" style="flex:1;background:#999;font-weight:bold;padding:3px 4px;font-size:11px">Enzo</button></div><div style="display:flex;gap:8px;padding:6px 10px;border-bottom:1px solid #e9edef"><button id="btnAbertas" onclick="alternarVerFechadas(false)" style="flex:1;background:#128c7e;font-weight:bold;padding:3px 4px;font-size:11px">🟢 Abertas</button><button id="btnFechadas" onclick="alternarVerFechadas(true)" style="flex:1;background:#999;font-weight:bold;padding:3px 4px;font-size:11px">🔴 Fechadas</button></div><div id="lista"></div></div>
<div id="chat">
<div id="topo"><span style="display:flex;align-items:center;gap:10px"><button id="btnVoltarMobile" onclick="voltarParaLista()" aria-label="Voltar para a lista de conversas">←</button><span id="fotoTopo" class="avatar" style="display:none;width:40px;height:40px"></span><span id="titulo">Selecione uma conversa</span></span>
<span style="position:relative;display:flex;gap:8px;align-items:center">
<span id="caixaEtiqueta" style="position:relative"><button id="etiquetaConversa" onclick="alternarListaEtiquetas()" style="display:none"></button><span id="listaEtiquetasConversa" class="listaEtiquetas listaTopo"></span></span>
<span id="caixaSub10" style="position:relative"><button id="sub10Conversa" onclick="alternarListaSub10()" style="display:none"></button><span id="listaSub10Conversa" class="listaEtiquetas listaTopo"></span></span>
<span id="relogioDigital" style="font-size:20px;font-weight:bold;background:#000;color:#fff;padding:6px 12px;border-radius:6px">00:00:00</span>
<button id="btnMenu" onclick="alternarMenu(event)">☰ Menu</button>
<span id="menuTopo">
<button id="btnArquivar" onclick="fecharMenu();alternarArquivar()" style="display:none">🗄️ Arquivar</button>
<button id="btnFecharConversa" onclick="fecharMenu();abrirFecharConversa()" style="display:none;background:#e53935">🔒 Fechar conversa</button>
<button id="btnConcluirTarefa" onclick="fecharMenu();concluirTarefa()" style="display:none;background:#fb8c00">✔️ Concluir tarefa</button>
<button id="btnFunil" onclick="fecharMenu();window.open('/funil','_blank')">📊 Funil de vendas</button>
<button id="btnDisparo" onclick="fecharMenu();abrirDisparo()">📣 Disparo</button>
<button id="btnSirene" onclick="fecharMenu();testarSirene()">🔊 Testar sirene</button>
<button id="btnEtiquetas" onclick="fecharMenu();abrirEtiquetas()">🏷️ Renomear etiquetas</button>
</span></span></div>
<div id="msgs"></div>
<div id="caixaVariaveisModelo" class="caixaVariaveisModelo"></div>
<div id="rodape">
<input type="hidden" id="telefone"><input id="texto" placeholder="Digite a mensagem">
<button onclick="enviar()">Enviar</button>
<button id="btnAnexar" onclick="document.getElementById('arquivoAnexo').click()">📎 Anexar</button>
<input type="file" id="arquivoAnexo" style="display:none" onchange="enviarArquivo(this)">
<button id="btnGravar" onclick="alternarGravacao()">🎤 Gravar áudio</button>
<span id="caixaModelo" style="position:relative"><button id="modeloBtn" onclick="alternarListaModelos()">Carregando modelos... ▾</button><span id="listaModelos" class="listaEtiquetas listaModelosBox"></span><span id="previaModelo" class="previaModelo"></span></span>
<button id="btnEnviarModelo" onclick="enviarModelo()">Enviar modelo</button>
</div></div>
<div id="modalFechar" class="modal"><div class="caixa"><h2>🔒 Fechar conversa</h2>
<p>Quer deixar uma próxima tarefa agendada pra essa conversa? É opcional.</p>
<label>📌 Próxima tarefa</label><input id="tarefaFechar" style="width:100%;box-sizing:border-box" placeholder="ex: ligar pra falar do apartamento">
<label>🕐 Data e horário pra executar</label><input type="datetime-local" id="quandoFechar" style="width:100%;box-sizing:border-box">
<div class="botoes"><button class="btnFechar" onclick="document.getElementById('modalFechar').style.display='none'">Cancelar</button>
<button style="background:#999" onclick="executarFechar('','')">Fechar sem tarefa</button>
<button onclick="fecharComTarefa()">Fechar e agendar</button></div></div></div>
<div id="modalEtiquetas" class="modal"><div class="caixa"><h2>🏷️ Minhas 10 etiquetas</h2>
<p>Escreve o nome que você quiser em cada uma e salva. Pra etiquetar alguém, abre a conversa e clica no botão de etiquetas no topo, do lado do relógio.</p>
<div id="camposEtiquetas"></div><label id="tituloSub10">Dentro da etiqueta 10</label>
<p>Essas 10 só aparecem quando a conversa tá marcada com a etiqueta 10.</p><div id="camposSub10"></div>
<div class="botoes"><button class="btnFechar" onclick="fecharEtiquetas()">Fechar</button><button onclick="salvarEtiquetas()">Salvar nomes</button></div></div></div>
<div id="modal" class="modal"><div class="caixa"><h2>📣 Disparo em massa</h2>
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
<script src="https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/OpusMediaRecorder.umd.js"></script>
<script>
const OPERADOR='${req.operador}';
let atual='',listaAtual=[],verArquivadas=false,filtroValor='todas',filtroSubValor='todas',filtroOperador='todos',audioCtx=null,ultimaSirene=0;
let modelosLista=[],modeloEscolhido='',modeloDisparoEscolhido='',modeloObj=null,modeloDisparoObj=null;
const CORES=['#e53935','#fb8c00','#fdd835','#43a047','#00acc1','#1e88e5','#5e35b1','#d81b60','#6d4c41','#546e7a'];
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function semAcento(s){return String(s).normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase()}
function bolinha(cor){return '<span class="bolinhaEtiqueta" style="background:'+cor+'"></span>'}
function lerLocal(c,p){try{return JSON.parse(localStorage.getItem(c)||p)}catch(e){return JSON.parse(p)}}
let cacheNomes=lerLocal('nomesEtiquetas','[]'),cacheNomesSub=lerLocal('nomesSub10','[]'),cacheMapa=lerLocal('etiquetasConversas','{}'),cacheSub=lerLocal('sub10Conversas','{}');
function nomesEtiquetas(){return CORES.map(function(_,i){return cacheNomes[i]||('Etiqueta '+(i+1))})}
function nomesSub10(){return CORES.map(function(_,i){return cacheNomesSub[i]||('Mario Lopes '+(i+1))})}
function lidasConversas(){return lerLocal('lidasConversas','{}')}
function arquivadasConversas(){return lerLocal('arquivadasConversas','{}')}
let verFechadas=false,cacheFechadas=lerLocal('fechadasConversas','{}');
async function carregarFechadasBanco(){try{const d=await(await fetch('/api/fechadas')).json();if(d.semBanco||d.erro)return;
if(Object.keys(d.mapa||{}).length){cacheFechadas=d.mapa;localStorage.setItem('fechadasConversas',JSON.stringify(cacheFechadas))}
else if(Object.keys(cacheFechadas).length)salvarFechadas();carregarLista()}catch(e){}}
function salvarFechadas(){localStorage.setItem('fechadasConversas',JSON.stringify(cacheFechadas));
fetch('/api/fechadas',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mapa:cacheFechadas})}).catch(function(){})}
function alternarVerFechadas(v){verFechadas=v;carregarLista()}
function alternarFiltroOperador(v){filtroOperador=v;
document.getElementById('btnOpTodos').style.background=v==='todos'?'#128c7e':'#999';
document.getElementById('btnOpGuaraci').style.background=v==='Guaraci Mariano'?'#128c7e':'#999';
document.getElementById('btnOpEnzo').style.background=v==='Enzo'?'#7c4dff':'#999';carregarLista()}
function atualizarBotoesFechadas(){const q=listaAtual.filter(function(c){return cacheFechadas[c.telefone]&&cacheFechadas[c.telefone].fechada}).length;
document.getElementById('btnAbertas').textContent='🟢 Abertas ('+(listaAtual.length-q)+')';
document.getElementById('btnFechadas').textContent='🔴 Fechadas ('+q+')';
document.getElementById('btnAbertas').style.background=verFechadas?'#999':'#128c7e';
document.getElementById('btnFechadas').style.background=verFechadas?'#e53935':'#999'}
function atualizarBtnFechar(){const f=atual?cacheFechadas[atual]:null,b=document.getElementById('btnFecharConversa');
b.style.display=atual?'':'none';b.textContent=f&&f.fechada?'🔓 Reabrir conversa':'🔒 Fechar conversa';
b.style.background=f&&f.fechada?'#128c7e':'#e53935';
const bt=document.getElementById('btnConcluirTarefa');bt.style.display=f&&f.tarefa?'':'none'}
function abrirFecharConversa(){if(!atual)return;const f=cacheFechadas[atual];
if(f&&f.fechada){delete cacheFechadas[atual];salvarFechadas();atualizarBtnFechar();carregarLista();return}
document.getElementById('tarefaFechar').value='';document.getElementById('quandoFechar').value='';
document.getElementById('modalFechar').style.display='flex'}
function fecharComTarefa(){const t=document.getElementById('tarefaFechar').value.trim(),q=document.getElementById('quandoFechar').value;
if(!t)return alert('Escreve a próxima tarefa, ou clica em Fechar sem tarefa');
if(!q)return alert('Escolhe a data e o horário da tarefa');
executarFechar(t,new Date(q).getTime())}
function executarFechar(tarefa,quando){cacheFechadas[atual]={fechada:true,tarefa:tarefa,quando:quando||null};
salvarFechadas();document.getElementById('modalFechar').style.display='none';atualizarBtnFechar();carregarLista()}
function concluirTarefa(){const f=cacheFechadas[atual];if(!f)return;f.tarefa='';f.quando=null;salvarFechadas();atualizarBtnFechar();carregarLista()}
function backupEtiquetasLocal(){localStorage.setItem('nomesEtiquetas',JSON.stringify(cacheNomes));localStorage.setItem('nomesSub10',JSON.stringify(cacheNomesSub));localStorage.setItem('etiquetasConversas',JSON.stringify(cacheMapa));localStorage.setItem('sub10Conversas',JSON.stringify(cacheSub))}
function postEtiquetas(rota,corpo){fetch(rota,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(corpo)}).catch(function(){})}
document.addEventListener('click',function(e){
if(!audioCtx)audioCtx=new(window.AudioContext||window.webkitAudioContext)();
if(audioCtx.state==='suspended')audioCtx.resume();
const menu=document.getElementById('menuTopo');
if(menu.classList.contains('aberto')&&!e.target.closest('#menuTopo')&&!e.target.closest('#btnMenu'))menu.classList.remove('aberto');
if(!e.target.closest('#filtroEtiqueta')){document.getElementById('listaFiltro').classList.remove('aberta');document.getElementById('listaFiltroSub10').classList.remove('aberta')}
if(!e.target.closest('#caixaEtiqueta'))document.getElementById('listaEtiquetasConversa').classList.remove('aberta');
if(!e.target.closest('#caixaSub10'))document.getElementById('listaSub10Conversa').classList.remove('aberta');
if(!e.target.closest('#caixaModelo')){document.getElementById('listaModelos').classList.remove('aberta');esconderPrevia()}
if(!e.target.closest('#caixaModeloDisparo'))document.getElementById('listaModelosDisparo').classList.remove('aberta');});
function alternarMenu(e){e.stopPropagation();document.getElementById('menuTopo').classList.toggle('aberto')}
function fecharMenu(){document.getElementById('menuTopo').classList.remove('aberto');document.getElementById('listaEtiquetasConversa').classList.remove('aberta');document.getElementById('listaSub10Conversa').classList.remove('aberta')}
function alternarListaEtiquetas(){document.getElementById('listaSub10Conversa').classList.remove('aberta');document.getElementById('listaEtiquetasConversa').classList.toggle('aberta')}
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
const midiaModeloEscolhida={varModelo:null,varDisparo:null};
let subindoMidiaModelo=false;
function midiaDoModelo(m){return (m.variaveis||[]).find(function(v){return v.chave==='header:midia'})}
function acceptMidiaModelo(tipo){return tipo==='image'?'image/jpeg,image/png':tipo==='video'?'video/mp4,video/3gpp':'.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,application/pdf'}
function rotuloMidiaModelo(tipo){return tipo==='image'?'📷 Escolher foto':tipo==='video'?'🎥 Escolher vídeo':'📄 Escolher documento'}
function limiteMidiaModelo(tipo){return tipo==='image'?5*1024*1024:tipo==='video'?16*1024*1024:100*1024*1024}
function camposVariaveisHtml(m,prefixo,disparo){const vars=m.variaveis||[];
const estadoMidia=midiaModeloEscolhida[prefixo];
if(estadoMidia&&estadoMidia.modelo!==m.nome)midiaModeloEscolhida[prefixo]=null;
let html='<div class="tituloVariaveis">📋 Modelo: '+esc(m.nome)+'</div>';
if(m.naoSuportado)html+='<div style="color:#b3261e;font-size:14px">'+esc(m.naoSuportado)+'</div>';
else if(!vars.length)html+='<div style="font-size:13px;color:#667781">Esse modelo não tem variáveis: é só enviar.</div>';
vars.forEach(function(v,i){const primeiroTexto=v.componente==='body'&&vars.findIndex(function(x){return x.componente==='body'})===i;
let valor='',dica=v.exemplo?'Ex.: '+v.exemplo:'Preenche aqui';
if(primeiroTexto&&disparo){valor='{{nome}}';dica='{{nome}} vira o nome de cada cliente'}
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
(primeiroTexto&&!disparo?' data-auto-nome="1"':'')+' value="'+esc(valor)+'" placeholder="'+esc(dica)+'"'+
' oninput="'+(disparo?'atualizarPreviaDisparo()':'atualizarPreviaModelo()')+'">'});
html+='<div class="previaVariaveis" id="'+prefixo+'Previa"></div>';return html}
function atualizarCaixaMidia(prefixo){
const est=midiaModeloEscolhida[prefixo];
const oculto=document.querySelector('input[data-modelo-campo="'+prefixo+'"][data-chave="header:midia"]');
const ocultoNome=document.querySelector('input[data-modelo-campo="'+prefixo+'"][data-chave="header:midia:nome"]');
if(oculto)oculto.value=est&&est.id?'id:'+est.id:(est&&est.link?est.link:'');
if(ocultoNome)ocultoNome.value=est?est.nome||'':'';
const acoes=document.getElementById(prefixo+'AcoesMidia');
if(acoes)acoes.style.display=est&&(est.id||est.link)?'flex':'none';
if(prefixo==='varModelo')atualizarPreviaModelo();else atualizarPreviaDisparo()}
async function selecionarMidiaModelo(input,prefixo,tipo){
const arq=input.files&&input.files[0];input.value='';if(!arq)return;
const nomeTipo=tipo==='image'?'foto':tipo==='video'?'vídeo':'documento';
const mimes=tipo==='image'?['image/jpeg','image/png']:tipo==='video'?['video/mp4','video/3gpp']:null;
if(mimes&&arq.type&&!mimes.includes(arq.type))
return alert('Esse arquivo não serve como '+nomeTipo+' do modelo. Escolhe '+(tipo==='image'?'uma foto JPG ou PNG':'um vídeo MP4')+'.');
if(arq.size>limiteMidiaModelo(tipo))
return alert('A '+nomeTipo+' passou de '+(tipo==='image'?'5 MB':tipo==='video'?'16 MB':'100 MB')+', que é o limite da Meta. Escolhe uma menor.');
const modelo=prefixo==='varModelo'?modeloObj:modeloDisparoObj;
const anterior=midiaModeloEscolhida[prefixo];
if(anterior&&anterior.url)URL.revokeObjectURL(anterior.url);
const url=URL.createObjectURL(arq);
midiaModeloEscolhida[prefixo]={modelo:modelo?modelo.nome:'',id:'',link:'',nome:arq.name,url:url,tipo:tipo};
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
midiaModeloEscolhida[prefixo].id=d.id;
if(status)status.textContent='✅ '+(tipo==='image'?'Foto':tipo==='video'?'Vídeo':'Documento')+' pronto pra enviar';
}catch(e){
midiaModeloEscolhida[prefixo]=null;URL.revokeObjectURL(url);
if(previa)previa.innerHTML='';
if(status)status.textContent='Toca no botão e escolhe do seu aparelho';
alert('Não consegui subir a '+nomeTipo+': '+e.message);
}
subindoMidiaModelo=false;atualizarCaixaMidia(prefixo)}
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
const modelo=prefixo==='varModelo'?modeloObj:modeloDisparoObj;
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
function escolherModelo(i){const m=modelosLista[i];if(!m)return;modeloEscolhido=m.nome;modeloObj=m;
document.getElementById('modeloBtn').textContent=m.nome+' ▾';
document.getElementById('listaModelos').classList.remove('aberta');esconderPrevia();renderizarVariaveisModelo()}
function escolherModeloDisparo(i){const m=modelosLista[i];if(!m)return;modeloDisparoEscolhido=m.nome;modeloDisparoObj=m;
document.getElementById('modeloDisparoBtn').textContent=m.nome+' ▾';
document.getElementById('listaModelosDisparo').classList.remove('aberta');renderizarVariaveisDisparo();mostrarPreviaDisparo(i)}
function montarModelos(){
document.getElementById('listaModelos').innerHTML=modelosLista.length?modelosLista.map(function(m,i){return '<button class="opcaoEtiqueta" onmouseenter="mostrarPrevia('+i+')" onmouseleave="esconderPrevia()" onclick="escolherModelo('+i+')">'+esc(m.nome)+'</button>'}).join(''):'<button class="opcaoEtiqueta">Nenhum modelo aprovado</button>';
document.getElementById('listaModelosDisparo').innerHTML=modelosLista.length?modelosLista.map(function(m,i){return '<button class="opcaoEtiqueta" onmouseenter="mostrarPreviaDisparo('+i+')" onclick="escolherModeloDisparo('+i+')">'+esc(m.nome)+'</button>'}).join(''):'<button class="opcaoEtiqueta">Nenhum modelo aprovado</button>';
if(!modeloEscolhido)document.getElementById('modeloBtn').textContent='Escolhe o modelo ▾';
if(!modeloDisparoEscolhido)document.getElementById('modeloDisparoBtn').textContent='Escolhe o modelo ▾';}
async function carregarModelos(){try{const r=await fetch('/api/modelos'),lista=await r.json();
if(!r.ok||lista.erro)throw new Error(lista.erro||'erro ao buscar modelos');modelosLista=lista;montarModelos();
if(modeloEscolhido){const i=modelosLista.findIndex(function(m){return m.nome===modeloEscolhido});if(i>=0)modeloObj=modelosLista[i]}
if(modeloDisparoEscolhido){const j=modelosLista.findIndex(function(m){return m.nome===modeloDisparoEscolhido});if(j>=0)modeloDisparoObj=modelosLista[j]}}
catch(e){document.getElementById('modeloBtn').textContent='Erro: '+e.message;document.getElementById('modeloDisparoBtn').textContent='Erro: '+e.message}}
let qualidadeRetry=null;
async function carregarQualidade(){const el=document.getElementById('qualidadeNumero');
try{
const ctrl=('AbortController' in window)?new AbortController():null;
const timer=ctrl?setTimeout(function(){ctrl.abort()},10000):null;
let d;
try{d=await(await fetch('/api/qualidade',{signal:ctrl?ctrl.signal:undefined})).json()}finally{if(timer)clearTimeout(timer)}
if(d.erro)throw new Error(d.erro);
const mapa={GREEN:'🟢 Alta',YELLOW:'🟡 Média, cuidado',RED:'🔴 Baixa, muita denúncia',UNKNOWN:'⚪ Ainda sem nota'};
el.textContent='🚨 Qualidade do número: '+(mapa[d.qualidade]||d.qualidade);
}catch(e){
if(el)el.textContent='🚨 Qualidade do número: não consegui buscar, tentando de novo...';
if(!qualidadeRetry)qualidadeRetry=setTimeout(function(){qualidadeRetry=null;carregarQualidade()},30000);
}}
function tocarSirene(){if(!audioCtx||audioCtx.state!=='running')return;const t0=audioCtx.currentTime,osc=audioCtx.createOscillator(),g=audioCtx.createGain();
osc.type='sine';g.gain.value=0.25;osc.connect(g);g.connect(audioCtx.destination);
for(let i=0;i<6;i++)osc.frequency.setValueAtTime(i%2?700:1200,t0+i*0.5);osc.start(t0);osc.stop(t0+3)}
function testarSirene(){if(!audioCtx)audioCtx=new(window.AudioContext||window.webkitAudioContext)();audioCtx.resume().then(tocarSirene)}
function verificarSirene(){const arq=arquivadasConversas();
const tarefaVencida=Object.values(cacheFechadas).some(function(f){return f.fechada&&f.tarefa&&f.quando&&f.quando<=Date.now()});
const atrasada=tarefaVencida||listaAtual.some(function(c){return !arq[c.telefone]&&c.ultima&&c.ultima.de==='cliente'&&(lidasConversas()[c.telefone]||0)<c.ultima.ts&&Date.now()-c.ultimaClienteTs>2*60*1000});
if(atrasada&&Date.now()-ultimaSirene>30*1000){ultimaSirene=Date.now();tocarSirene()}}
async function carregarEtiquetasBanco(){try{const d=await(await fetch('/api/etiquetas')).json();if(d.semBanco||d.erro)return;
const vazio=!Object.keys(d.mapa||{}).length&&!Object.keys(d.sub||{}).length&&!(d.nomes||[]).length&&!(d.nomesSub||[]).length;
const localTem=Object.keys(cacheMapa).length||Object.keys(cacheSub).length||cacheNomes.length||cacheNomesSub.length;
if(vazio&&localTem)await fetch('/api/etiquetas/importar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mapa:cacheMapa,sub:cacheSub,nomes:cacheNomes,nomesSub:cacheNomesSub})});
else if(!vazio){cacheMapa=d.mapa||{};cacheSub=d.sub||{};if((d.nomes||[]).length)cacheNomes=d.nomes;if((d.nomesSub||[]).length)cacheNomesSub=d.nomesSub;backupEtiquetasLocal()}
montarFiltro();montarSelectConversa();carregarLista()}catch(e){}}
function atualizarBtnArquivar(){const b=document.getElementById('btnArquivar');b.style.display=atual?'':'none';b.textContent=arquivadasConversas()[atual]?'🗄️ Desarquivar':'🗄️ Arquivar'}
function alternarArquivar(){if(!atual)return;const a=arquivadasConversas();if(a[atual])delete a[atual];else a[atual]=true;localStorage.setItem('arquivadasConversas',JSON.stringify(a));atualizarBtnArquivar();carregarLista()}
function alternarVerArquivadas(){verArquivadas=!verArquivadas;carregarLista()}
function formatarDuracao(ms){const s=Math.max(0,Math.floor(ms/1000));return String(Math.floor(s/3600)).padStart(2,'0')+':'+String(Math.floor(s%3600/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0')}
function atualizarPrazos(){
document.querySelectorAll('.tarefaAgendada').forEach(function(el){const q=Number(el.dataset.quando);if(q&&q<=Date.now()){el.style.color='#c62828';el.style.animation='piscar .5s infinite alternate'}});
document.querySelectorAll('.cronometro').forEach(function(el){el.textContent='⏱ Parada há '+formatarDuracao(Date.now()-Number(el.dataset.ts))});
document.querySelectorAll('.contagem24').forEach(function(el){const f=Number(el.dataset.ts)+24*3600*1000-Date.now();
if(f<=0){el.textContent='⏰ 24h vencido';el.classList.remove('falta');el.classList.add('vencido')}
else{el.textContent='⏳ Faltam '+formatarDuracao(f)+' p/ 24h';el.style.color=f<3600*1000?'#c62828':''}})}
function opcoesEtiquetas(funcao,primeira){return primeira+nomesEtiquetas().map(function(n,i){return '<button class="opcaoEtiqueta" onclick="'+funcao+'('+i+')">'+bolinha(CORES[i])+esc(n)+'</button>'}).join('')}
function montarFiltro(){const nomes=nomesEtiquetas(),btn=document.getElementById('filtroBtn');
btn.innerHTML=filtroValor==='todas'?'🏷️ Todas as conversas ▾':filtroValor==='sem'?bolinha('#ccc')+'Sem etiqueta ▾':bolinha(CORES[Number(filtroValor)])+esc(nomes[Number(filtroValor)])+' ▾';
document.getElementById('listaFiltro').innerHTML=opcoesEtiquetas('escolherFiltro','<button class="opcaoEtiqueta" onclick="escolherFiltro(\\'todas\\')">🏷️ Todas as conversas</button><button class="opcaoEtiqueta" onclick="escolherFiltro(\\'sem\\')">'+bolinha('#ccc')+'Sem etiqueta</button>');
montarFiltroSub10()}
function escolherFiltro(v){filtroValor=String(v);document.getElementById('listaFiltro').classList.remove('aberta');montarFiltro();carregarLista()}
function montarFiltroSub10(){const nomes=nomesSub10(),btn=document.getElementById('filtroSub10Btn');
btn.innerHTML=filtroSubValor==='todas'?'↳ Todas de dentro da 10 ▾':filtroSubValor==='sem'?bolinha('#ccc')+'Sem marcação dentro da 10 ▾':bolinha(CORES[Number(filtroSubValor)])+esc(nomes[Number(filtroSubValor)])+' ▾';
document.getElementById('listaFiltroSub10').innerHTML='<button class="opcaoEtiqueta" onclick="escolherFiltroSub10(\\'todas\\')">↳ Todas de dentro da 10</button><button class="opcaoEtiqueta" onclick="escolherFiltroSub10(\\'sem\\')">'+bolinha('#ccc')+'Sem marcação dentro da 10</button>'+nomes.map(function(n,i){return '<button class="opcaoEtiqueta" onclick="escolherFiltroSub10('+i+')">'+bolinha(CORES[i])+esc(n)+'</button>'}).join('');
btn.style.display=filtroValor==='9'?'':'none';if(filtroValor!=='9')document.getElementById('listaFiltroSub10').classList.remove('aberta')}
function escolherFiltroSub10(v){filtroSubValor=String(v);document.getElementById('listaFiltroSub10').classList.remove('aberta');montarFiltroSub10();carregarLista()}
function montarSelectConversa(){const btn=document.getElementById('etiquetaConversa'),idx=atual?cacheMapa[atual]:undefined;
btn.innerHTML=idx!==undefined?bolinha(CORES[idx])+esc(nomesEtiquetas()[idx])+' ▾':bolinha('#ccc')+'Todas Etiquetas ▾';
btn.style.display=atual?'':'none';if(!atual)document.getElementById('listaEtiquetasConversa').classList.remove('aberta');
document.getElementById('listaEtiquetasConversa').innerHTML=opcoesEtiquetas('escolherEtiqueta','<button class="opcaoEtiqueta" onclick="escolherEtiqueta(\\'\\')">'+bolinha('#ccc')+'Todas Etiquetas</button>');
montarSelectSub10()}
function montarSelectSub10(){const btn=document.getElementById('sub10Conversa'),idx=atual?cacheSub[atual]:undefined;
btn.innerHTML=idx!==undefined?bolinha(CORES[idx])+esc(nomesSub10()[idx])+' ▾':bolinha('#ccc')+'Sem marcação ▾';
const eh10=atual&&cacheMapa[atual]===9;btn.style.display=eh10?'':'none';if(!eh10)document.getElementById('listaSub10Conversa').classList.remove('aberta');
document.getElementById('listaSub10Conversa').innerHTML='<button class="opcaoEtiqueta" onclick="escolherSub10(\\'\\')">'+bolinha('#ccc')+'Sem marcação</button>'+nomesSub10().map(function(n,i){return '<button class="opcaoEtiqueta" onclick="escolherSub10('+i+')">'+bolinha(CORES[i])+esc(n)+'</button>'}).join('')}
function escolherEtiqueta(v){if(!atual)return;if(v==='')delete cacheMapa[atual];else cacheMapa[atual]=Number(v);backupEtiquetasLocal();
postEtiquetas('/api/etiquetas/conversa',{telefone:atual,etiqueta:v===''?null:Number(v)});
document.getElementById('listaEtiquetasConversa').classList.remove('aberta');montarSelectConversa();carregarLista()}
function escolherSub10(v){if(!atual)return;if(v==='')delete cacheSub[atual];else cacheSub[atual]=Number(v);backupEtiquetasLocal();
postEtiquetas('/api/etiquetas/sub10',{telefone:atual,sub10:v===''?null:Number(v)});
document.getElementById('listaSub10Conversa').classList.remove('aberta');montarSelectSub10();carregarLista()}
function camposNomes(id,nomes){document.getElementById(id).innerHTML=nomes.map(function(n,i){return '<div class="linhaEtiqueta"><span class="bolinha" style="background:'+CORES[i]+'"></span><input id="'+id+i+'" value="'+esc(n)+'" maxlength="30"></div>'}).join('')}
function abrirEtiquetas(){camposNomes('camposEtiquetas',nomesEtiquetas());
document.getElementById('tituloSub10').textContent='Dentro da '+nomesEtiquetas()[9];
camposNomes('camposSub10',nomesSub10());document.getElementById('modalEtiquetas').style.display='flex'}
function fecharEtiquetas(){document.getElementById('modalEtiquetas').style.display='none'}
function salvarEtiquetas(){
cacheNomes=CORES.map(function(_,i){return document.getElementById('camposEtiquetas'+i).value.trim()||('Etiqueta '+(i+1))});
cacheNomesSub=CORES.map(function(_,i){return document.getElementById('camposSub10'+i).value.trim()||('Mario Lopes '+(i+1))});
backupEtiquetasLocal();postEtiquetas('/api/etiquetas/nomes',{nomes:cacheNomes,nomesSub:cacheNomesSub});
fecharEtiquetas();montarFiltro();montarSelectConversa();carregarLista();alert('Etiquetas salvas!')}
let limiteLista=120,totalFiltrada=0,assinaturaLista='',chaveFiltroLista='';
function mostrarMaisLista(){limiteLista+=120;assinaturaLista='';desenharLista(listaAtual)}
let carregandoListaDesde=0;
async function carregarLista(){montarFiltroSub10();
if(carregandoListaDesde&&Date.now()-carregandoListaDesde<15000)return;
carregandoListaDesde=Date.now();
try{
const ctrl=('AbortController' in window)?new AbortController():null;
const timer=ctrl?setTimeout(function(){ctrl.abort()},15000):null;
let lista;
try{const r=await fetch('/api/conversas',{cache:'no-store',signal:ctrl?ctrl.signal:undefined});
lista=await r.json();
if(r.status===401){location.href='/login';return}
if(!r.ok||!Array.isArray(lista))throw new Error('resposta invalida');
}finally{if(timer)clearTimeout(timer)}
listaAtual=lista;atualizarBotoesFechadas();desenharLista(lista);
}catch(e){
assinaturaLista='';
const el=document.getElementById('lista');
if(el&&!listaAtual.length)el.innerHTML='<div style="padding:18px 14px;color:#c62828;font-weight:600;text-align:center">⚠️ Não consegui carregar as conversas.<br>Tentando de novo...</div>';
}finally{carregandoListaDesde=0}}
function desenharLista(lista){
const nomes=nomesEtiquetas(),lidas=lidasConversas(),arq=arquivadasConversas();
const busca=semAcento(document.getElementById('busca').value.trim()),buscaNum=busca.replace(/\\D/g,'');
const filtrada=lista.filter(function(c){
if(!!arq[c.telefone]!==verArquivadas)return false;
if(!!(cacheFechadas[c.telefone]&&cacheFechadas[c.telefone].fechada)!==verFechadas)return false;
if(filtroOperador!=='todos'&&c.operador!==filtroOperador)return false;
if(busca&&semAcento(c.nome).indexOf(busca)===-1&&!(buscaNum&&c.telefone.indexOf(buscaNum)!==-1))return false;
if(filtroValor==='sem'&&cacheMapa[c.telefone]!==undefined)return false;
if(filtroValor!=='todas'&&filtroValor!=='sem'&&cacheMapa[c.telefone]!==Number(filtroValor))return false;
if(filtroValor==='9'){if(filtroSubValor==='sem'&&cacheSub[c.telefone]!==undefined)return false;
if(filtroSubValor!=='todas'&&filtroSubValor!=='sem'&&cacheSub[c.telefone]!==Number(filtroSubValor))return false}
return true});
const chaveFiltro=busca+'|'+filtroValor+'|'+filtroSubValor+'|'+filtroOperador+'|'+verArquivadas+'|'+verFechadas;
if(chaveFiltro!==chaveFiltroLista){chaveFiltroLista=chaveFiltro;limiteLista=120}
totalFiltrada=filtrada.length;
const visiveis=filtrada.slice(0,limiteLista);
const assinatura=chaveFiltro+'|'+limiteLista+'|'+filtrada.length+'|'+lista.length+'|'+atual+'|'+nomes.join(',')+'|'+nomesSub10().join(',')+'|'+visiveis.map(function(c){const fc=cacheFechadas[c.telefone];return c.telefone+':'+(c.ultima?c.ultima.ts+':'+c.ultima.de+':'+(c.ultima.status||''):'')+':'+c.nome+':'+(c.operador||'')+':'+cacheMapa[c.telefone]+':'+cacheSub[c.telefone]+':'+(fc?(fc.fechada?1:0)+':'+(fc.tarefa||'')+':'+(fc.quando||''):'')+':'+(lidas[c.telefone]||0)+':'+(c.ultima&&c.ultima.de==='cliente'&&Date.now()-c.ultimaClienteTs>2*60*1000?1:0)}).join(';');
if(assinatura===assinaturaLista){atualizarPrazos();return}
assinaturaLista=assinatura;
const itens=visiveis.map(function(c){const idx=cacheMapa[c.telefone];
let selo=idx!==undefined?'<br><span class="etiqueta" style="background:'+CORES[idx]+'">'+esc(nomes[idx])+'</span>':'';
if(idx===9&&cacheSub[c.telefone]!==undefined)selo+=' <span class="etiqueta" style="background:'+CORES[cacheSub[c.telefone]]+'">↳ '+esc(nomesSub10()[cacheSub[c.telefone]])+'</span>';
if(c.operador)selo+='<div class="prazo" style="color:#6a1b9a">👤 Atendido por '+esc(c.operador)+'</div>';
const fc=cacheFechadas[c.telefone];if(fc&&fc.tarefa)selo+='<div class="prazo tarefaAgendada" data-quando="'+(fc.quando||'')+'">📌 '+(fc.quando?new Date(fc.quando).toLocaleString('pt-BR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})+' - ':'')+esc(fc.tarefa)+'</div>';
const naoLida=c.ultima&&c.ultima.de==='cliente'&&c.telefone!==atual&&(lidas[c.telefone]||0)<c.ultima.ts;
const atrasada=c.ultima&&c.ultima.de==='cliente'&&(lidasConversas()[c.telefone]||0)<c.ultima.ts&&Date.now()-c.ultimaClienteTs>2*60*1000;
let relogios='';if(c.ultimaClienteTs){if(c.ultima&&c.ultima.de==='cliente'&&naoLida)relogios+='<div class="prazo parada cronometro" data-ts="'+c.ultimaClienteTs+'"></div>';
relogios+='<div class="prazo falta contagem24" data-ts="'+c.ultimaClienteTs+'"></div>'}
return '<div class="item" onclick="abrir(\\''+c.telefone+'\\')"><div class="avatar">'+esc((c.nome||'?').trim().charAt(0).toUpperCase())+'</div><div style="flex:1;min-width:0"><div class="nome">'+esc(c.nome)+'</div><div class="numero">'+esc(c.telefone)+'</div><div class="ultima">'+(c.ultima?esc(c.ultima.texto):'')+'</div>'+relogios+selo+'</div>'+(atrasada?'<div class="sirene">🚨</div>':'')+(naoLida?'<div class="naoLida"></div>':'')+'</div>'}).join('');
const qtdArq=lista.filter(function(c){return arq[c.telefone]}).length;
const filtrandoEtiqueta=filtroValor!=='todas';
const elLista=document.getElementById('lista'),rolagemLista=elLista.scrollTop;
elLista.innerHTML=(filtrandoEtiqueta?'':'<div class="item" onclick="alternarVerArquivadas()"><div class="iconeArquivadas">'+(verArquivadas?'⬅️':'🗄️')+'</div><div style="flex:1;min-width:0"><div class="nome">'+(verArquivadas?'Voltar pras conversas':'Arquivadas'+(qtdArq?' ('+qtdArq+')':''))+'</div></div></div>')+(itens||(filtrandoEtiqueta?'':'<div class="item">'+(verArquivadas?'Nenhuma conversa arquivada':'Nenhuma conversa aqui')+'</div>'))+(filtrada.length>limiteLista?'<div class="item" onclick="mostrarMaisLista()"><div style="flex:1;min-width:0;text-align:center"><div class="nome">Mostrar mais ('+(filtrada.length-limiteLista)+' restantes)</div></div></div>':'');
elLista.scrollTop=rolagemLista;
atualizarPrazos()}
${JS_BALAO}
let assinaturaAtual='';
async function abrir(tel,marcar){atual=tel;if(marcar!==false)document.body.classList.add('chat-aberto');document.getElementById('telefone').value=tel;
const c=await(await fetch('/api/conversas/'+tel,{cache:'no-store'})).json();
document.getElementById('titulo').textContent=c.nome+' ('+c.telefone+')';
const foto=document.getElementById('fotoTopo');foto.textContent=(c.nome||'?').trim().charAt(0).toUpperCase();foto.style.display='flex';
atualizarBtnArquivar();atualizarBtnFechar();
const ultimaTs=c.mensagens.length?c.mensagens[c.mensagens.length-1].ts:0,lidas=lidasConversas();
if((lidas[tel]||0)<ultimaTs){lidas[tel]=ultimaTs;localStorage.setItem('lidasConversas',JSON.stringify(lidas));carregarLista()}
const a=tel+':'+c.mensagens.length+':'+(c.mensagens[c.mensagens.length-1]?.ts||0)+':'+c.mensagens.map(function(m){return (m.status||'')+(m.erroStatus?'!':'')}).join(',');
if(a!==assinaturaAtual){const b=document.getElementById('msgs'),trocaConversa=assinaturaAtual.split(':')[0]!==tel,estavaNoFim=b.scrollHeight-b.scrollTop-b.clientHeight<120,rolagem=b.scrollTop;
assinaturaAtual=a;b.innerHTML=c.mensagens.map(function(m){return '<div class="balao '+m.de+'">'+conteudoBalao(m)+'</div>'}).join('');
b.scrollTop=(trocaConversa||estavaNoFim)?b.scrollHeight:rolagem}
const assinaturaSelect=tel+'|'+cacheMapa[tel]+'|'+cacheSub[tel]+'|'+nomesEtiquetas().join(',')+'|'+nomesSub10().join(',');
if(assinaturaSelect!==window.__assinaturaSelect){window.__assinaturaSelect=assinaturaSelect;montarSelectConversa()}
const campoNomeModelo=document.querySelector('input[data-auto-nome="1"]');
if(campoNomeModelo){campoNomeModelo.value=nomeClienteAtual();atualizarPreviaModelo()}}
async function enviar(){const telefone=document.getElementById('telefone').value.trim(),texto=document.getElementById('texto').value.trim();
if(!telefone)return alert('Abre uma conversa primeiro');if(!texto)return alert('Digite a mensagem');
const d=await(await fetch('/api/enviar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:telefone,texto:texto})})).json();
if(d.erro)return alert(d.erro);document.getElementById('texto').value='';abrir(telefone);carregarLista()}
async function enviarModelo(){const telefone=document.getElementById('telefone').value.trim();
if(!telefone)return alert('Abre uma conversa primeiro');if(!modeloEscolhido)return alert('Escolhe o modelo');
if(modeloObj&&modeloObj.naoSuportado)return alert(modeloObj.naoSuportado);
if(subindoMidiaModelo)return alert('Espera a foto terminar de subir e envia de novo.');
const valores=coletarValoresModelo('varModelo');
if(modeloObj){const faltando=faltandoModelo(modeloObj,valores);
if(faltando.length){renderizarVariaveisModelo();
return alert('Falta preencher: '+faltando.map(function(v){return v.rotulo}).join(', ')+'. O campo está logo acima da caixa de digitar.')}}
const btn=document.getElementById('btnEnviarModelo');btn.disabled=true;btn.textContent='Enviando...';
try{const d=await(await fetch('/api/modelo',{method:'POST',headers:{'Content-Type':'application/json'},
body:JSON.stringify({telefone:telefone,modelo:modeloEscolhido,idioma:modeloObj?modeloObj.idioma:undefined,variaveis:valores})})).json();
if(d.erro)alert(d.erro);else{abrir(telefone);carregarLista()}}
catch(e){alert('Erro ao enviar o modelo: '+e.message)}
btn.disabled=false;btn.textContent='Enviar modelo'}
async function enviarArquivo(input){const arq=input.files[0];input.value='';if(!arq)return;
const telefone=document.getElementById('telefone').value.trim();if(!telefone)return alert('Abre uma conversa primeiro');
const legenda=document.getElementById('texto').value.trim();
if(!confirm('Enviar "'+arq.name+'" pra '+telefone+'?'+(legenda?'\\nLegenda: '+legenda:'')))return;
const btn=document.getElementById('btnAnexar');btn.disabled=true;btn.textContent='Enviando...';
try{const url='/api/arquivo?telefone='+encodeURIComponent(telefone)+'&nome='+encodeURIComponent(arq.name)+'&legenda='+encodeURIComponent(legenda);
const d=await(await fetch(url,{method:'POST',headers:{'Content-Type':arq.type||'application/octet-stream'},body:arq})).json();
if(d.erro)alert(d.erro);else{document.getElementById('texto').value='';abrir(telefone);carregarLista()}}catch(e){alert(e.message)}
btn.disabled=false;btn.textContent='📎 Anexar'}
let gravador=null,pedacos=[],fluxoMic=null,inicioGravacao=0,relogio=null;
async function alternarGravacao(){const btn=document.getElementById('btnGravar');
if(gravador&&gravador.state==='recording'){gravador.stop();return}
const telefone=document.getElementById('telefone').value.trim();if(!telefone)return alert('Abre uma conversa primeiro');
try{fluxoMic=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1}})}
catch(e){return alert('Não consegui usar o microfone. Libera a permissão no navegador e tenta de novo.')}
pedacos=[];
try{if(window.MediaRecorder&&MediaRecorder.isTypeSupported&&MediaRecorder.isTypeSupported('audio/ogg;codecs=opus'))
gravador=new MediaRecorder(fluxoMic,{mimeType:'audio/ogg;codecs=opus',audioBitsPerSecond:24000});
else if(window.OpusMediaRecorder)gravador=new OpusMediaRecorder(fluxoMic,{mimeType:'audio/ogg',audioBitsPerSecond:24000},{encoderWorkerFactory:function(){return new Worker('/encoderWorker.js')},OggOpusEncoderWasmPath:'/OggOpusEncoder.wasm'});
else{fluxoMic.getTracks().forEach(function(t){t.stop()});return alert('Seu navegador não gravou no formato do WhatsApp. Tenta no Chrome ou no Firefox.')}}
catch(e){fluxoMic.getTracks().forEach(function(t){t.stop()});return alert('Erro ao começar a gravar: '+e.message)}
gravador.ondataavailable=function(e){if(e.data&&e.data.size)pedacos.push(e.data)};
gravador.onstop=async function(){clearInterval(relogio);btn.classList.remove('gravando');btn.textContent='🎤 Gravar áudio';
fluxoMic.getTracks().forEach(function(t){t.stop()});
const blob=new Blob(pedacos,{type:'audio/ogg'});if(!blob.size)return alert('Áudio vazio, tenta gravar de novo');
if(!confirm('Enviar esse áudio pra '+telefone+'?'))return;
btn.disabled=true;btn.textContent='Enviando áudio...';
try{const d=await(await fetch('/api/audio?telefone='+encodeURIComponent(telefone),{method:'POST',headers:{'Content-Type':'audio/ogg'},body:blob})).json();
if(d.erro)alert(d.erro);else{abrir(telefone);carregarLista()}}catch(e){alert(e.message)}
btn.disabled=false;btn.textContent='🎤 Gravar áudio'};
gravador.start();inicioGravacao=Date.now();btn.classList.add('gravando');btn.textContent='⏹ Parar (0s)';
relogio=setInterval(function(){const s=Math.floor((Date.now()-inicioGravacao)/1000);btn.textContent='⏹ Parar ('+s+'s)';if(s>=120)gravador.stop()},500)}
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
function abrirDisparo(){document.getElementById('modal').style.display='flex';atualizarSelectListas();montarDestino()}
function fecharDisparo(){document.getElementById('modal').style.display='none'}
function lerArquivo(input){const arq=input.files[0];if(!arq)return;const leitor=new FileReader();
leitor.onload=function(){const achados=String(leitor.result).match(/\\d[\\d\\s()\\-]{8,}\\d/g)||[];
document.getElementById('numeros').value=achados.join('\\n');
document.getElementById('progresso').textContent=achados.length+' números encontrados no arquivo.'};leitor.readAsText(arq)}
function pegarListas(){return lerLocal('listasDisparo','{}')}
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
function limparNumero(n){let d=n.replace(/\\D/g,'');if(d.length===10||d.length===11)d='55'+d;return d}
const esperar=ms=>new Promise(r=>setTimeout(r,ms));
async function disparar(){if(!modeloDisparoEscolhido)return alert('Escolhe o modelo');
if(modeloDisparoObj&&modeloDisparoObj.naoSuportado)return alert(modeloDisparoObj.naoSuportado);
if(subindoMidiaModelo)return alert('Espera a foto terminar de subir e dispara de novo.');
const valoresDisparo=coletarValoresModelo('varDisparo');
if(modeloDisparoObj){const faltandoD=faltandoModelo(modeloDisparoObj,valoresDisparo);
if(faltandoD.length){renderizarVariaveisDisparo();
return alert('Falta preencher: '+faltandoD.map(function(v){return v.rotulo}).join(', ')+'. O campo está no formulário do disparo.')}}
const modelo=modeloDisparoEscolhido,destino=document.getElementById('destinoDisparo').value;
let numeros=[],paraQuem='';
if(destino==='manual'){numeros=[...new Set(document.getElementById('numeros').value.split('\\n').map(limparNumero).filter(n=>n.length>=12&&n.length<=13))];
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
try{const d=await(await fetch('/api/modelo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:numeros[i],modelo:modelo,idioma:modeloDisparoObj?modeloDisparoObj.idioma:undefined,variaveis:valoresDisparo})})).json();
if(d.erro)falhas.push(numeros[i]+': '+d.erro);else ok++}catch(e){falhas.push(numeros[i]+': '+e.message)}
if(i<numeros.length-1)await esperar(1000)}
prog.textContent='✅ Terminou: '+ok+' de '+numeros.length+' enviados.'+(falhas.length?'\\n\\n❌ Falharam '+falhas.length+':\\n'+falhas.slice(0,10).join('\\n'):'');
btn.disabled=false;carregarLista();montarDestino()}
function carregarFotoOperador(){const s=localStorage.getItem('fotoOperador_'+OPERADOR)||(OPERADOR==='Guaraci Mariano'?localStorage.getItem('fotoOperador'):null),el=document.getElementById('fotoOperador');if(s){el.style.backgroundImage='url('+s+')';el.textContent=''}else{el.style.backgroundImage='';el.textContent=OPERADOR.charAt(0)}}
function trocarFotoOperador(input){const arq=input.files[0];input.value='';if(!arq)return;const leitor=new FileReader();leitor.onload=function(){const img=new Image();img.onload=function(){const tela=document.createElement('canvas');tela.width=200;tela.height=200;const lado=Math.min(img.width,img.height);tela.getContext('2d').drawImage(img,(img.width-lado)/2,(img.height-lado)/2,lado,lado,0,0,200,200);localStorage.setItem('fotoOperador_'+OPERADOR,tela.toDataURL('image/jpeg',0.85));carregarFotoOperador()};img.src=leitor.result};leitor.readAsDataURL(arq)}
montarFiltro();carregarEtiquetasBanco();carregarModelos();carregarLista();carregarQualidade();carregarFotoOperador();carregarFechadasBanco();
setInterval(carregarQualidade,5*60*1000);
const telUrl=new URLSearchParams(window.location.search).get('tel');if(telUrl)abrir(telUrl);
function atualizarRelogio(){const a=new Date();
document.getElementById('relogioDigital').textContent=String(a.getHours()).padStart(2,'0')+':'+String(a.getMinutes()).padStart(2,'0')+':'+String(a.getSeconds()).padStart(2,'0');
atualizarPrazos();verificarSirene()}
atualizarRelogio();setInterval(atualizarRelogio,1000);
setInterval(function(){if(document.hidden)return;carregarLista();if(atual)abrir(atual,false)},3000);
document.addEventListener('visibilitychange',function(){if(!document.hidden){carregarLista();if(atual)abrir(atual,false)}});
document.getElementById('lista').addEventListener('scroll',function(){const el=document.getElementById('lista');if(el.scrollTop+el.clientHeight>el.scrollHeight-400&&limiteLista<totalFiltrada)mostrarMaisLista()});
/* ===== Aplicativo instalável (PWA) ===== */
function voltarParaLista(){document.body.classList.remove('chat-aberto')}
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
async function atualizarBotaoNotificacoes(){
  const b=document.getElementById('btnNotificacoes'),t=document.getElementById('btnTestarNotificacao');
  if(!b)return;
  if(!pushSuportado()){b.textContent='🔔 Notificações: instale o app primeiro';if(t)t.style.display='none';return}
  if(Notification.permission==='denied'){b.textContent='🔔 Notificações bloqueadas';if(t)t.style.display='none';return}
  const sub=await inscricaoAtual().catch(function(){return null});
  if(Notification.permission==='granted'&&sub){b.textContent='🔔 Notificações ativadas (tocar p/ desativar)';if(t)t.style.display='block'}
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
    if(Notification.permission==='granted'&&atual){
      await fetch('/api/push/desinscrever',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({endpoint:atual.endpoint})}).catch(function(){});
      await atual.unsubscribe();
      await atualizarBotaoNotificacoes();
      alert('Notificações desativadas neste aparelho.');
      return;
    }
    const permissao=await Notification.requestPermission();
    if(permissao!=='granted'){await atualizarBotaoNotificacoes();return}
    const reg=await registroSW();
    await navigator.serviceWorker.ready;
    const resp=await fetch('/api/push/chave-publica');
    const dados=await resp.json();
    if(!dados.chavePublica)throw new Error('sem chave do servidor');
    let sub=await reg.pushManager.getSubscription();
    if(!sub)sub=await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:chaveParaBytes(dados.chavePublica)});
    await salvarInscricao(sub.toJSON());
    await atualizarBotaoNotificacoes();
    await testarNotificacao();
  }catch(e){alert('Não consegui ativar as notificações: '+e.message)}
}
async function testarNotificacao(){
  try{
    const r=await fetch('/api/push/teste',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    const d=await r.json();
    if(!d.enviados)alert('Nenhum aparelho inscrito para o seu login ainda. Ative as notificações primeiro.');
  }catch(e){alert('Erro no teste: '+e.message)}
}
window.addEventListener('load',async function(){
  atualizarBotaoNotificacoes();
  try{
    if(pushSuportado()&&Notification.permission==='granted'){
      const sub=await inscricaoAtual();
      if(sub)await salvarInscricao(sub.toJSON());
    }
  }catch(e){}
});
</script></body></html>`));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('servidor de memória rodando na porta', PORT));
