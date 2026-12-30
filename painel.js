const express = require('express');
const app = express();
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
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
  if (!req.headers.authorization) return res.status(401).json({});
  res.json({ atuais:errosMeta, historico:historicoErros });
});
app.post('/api/erros-meta/limpar', (req, res) => {
  if (!req.headers.authorization) return res.status(401).json({});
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
  const cab = req.headers.authorization || '';
  const dec = cab.startsWith('Basic ') ? Buffer.from(cab.slice(6), 'base64').toString() : '';
  const i = dec.indexOf(':');
  if (i < 0) return null;
  const u = dec.slice(0, i), s = dec.slice(i + 1);
  if (u === process.env.PANEL_USER && s === process.env.PANEL_PASSWORD) return 'Guaraci Mariano';
  if (process.env.PANEL_USER2 && u === process.env.PANEL_USER2 && s === process.env.PANEL_PASSWORD2) return 'Enzo';
  return null;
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
app.post('/api/modelo/previa', async (req, res) => {
  if (!operadorDoPedido(req)) return res.status(401).json({});
  const tel = String(req.body.telefone || '').replace(/\D/g, '');
  const nome = await resolverNome(tel, req.body.nome, req.body.nomeLista);
  const produto = String(req.body.produto || 'Apartamentos na Rua da Mooca com 1 e 2 dorms, com R$ 500,00 Reais de entrada').trim();
  res.json({ nome:nome, produto:produto, variaveis:[nome, produto], previa:'Olá ' + nome + ', ' + produto });
});
app.post('/api/modelo', async (req, res) => {
  const operador = operadorDoPedido(req);
  if (!operador) return res.status(401).json({ erro:'Sem login' });
  const tel = String(req.body.telefone || '').replace(/\D/g, '');
  try {
    if (banco && operador !== 'Guaraci Mariano') {
      const at = (await banco.query('SELECT operador FROM atribuicoes WHERE telefone=$1', [tel])).rows[0];
      if (!at || at.operador !== operador) return res.status(403).json({ erro:'Sem permissao para enviar nesta conversa' });
    }
    const nome = await resolverNome(tel, req.body.nome, req.body.nomeLista);
    const produto = String(req.body.produto || 'Apartamentos na Rua da Mooca com 1 e 2 dorms, com R$ 500,00 Reais de entrada').trim();
    const vars = produto ? [nome, produto] : [nome];
    await enviarWhats({ messaging_product:'whatsapp', to:tel, type:'template',
      template:{ name:req.body.modelo, language:{code:'pt_BR'},
        components:[{ type:'body', parameters:vars.map(v => ({ type:'text', text:v })) }] } });
    pegarConversa(tel).mensagens.push({ de:'eu', texto:'[modelo: ' + req.body.modelo + '] Ola ' + nome, ts:Date.now(), operador:operador });
    res.json({ ok:true, nome:nome });
  } catch (e) { res.status(400).json({ erro:e.message }); }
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
    res.set('WWW-Authenticate', 'Basic realm="Painel Vivaz"');
    return res.status(401).send('Acesso restrito');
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
    alert('🚨 QUALIDADE DO NÚMERO CAIU!\nEra ' + nome[antes] + ', agora é ' + nome[agora] + '.\nCuidado com os disparos!');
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
    for (const s of value?.statuses || [])
      leituras[s.recipient_id] = { status: s.status, ts: Number(s.timestamp) * 1000 };
  } catch (e) {}
  next();
});
app.get('/api/leitura', (req, res) => {
  const cab = req.headers.authorization || '';
  const dec = cab.startsWith('Basic ') ? Buffer.from(cab.slice(6), 'base64').toString() : '';
  const i = dec.indexOf(':');
  const ok = i >= 0 && ((dec.slice(0, i) === process.env.PANEL_USER && dec.slice(i + 1) === process.env.PANEL_PASSWORD) ||
    (process.env.PANEL_USER2 && dec.slice(0, i) === process.env.PANEL_USER2 && dec.slice(i + 1) === process.env.PANEL_PASSWORD2));
  if (!ok) return res.status(401).json({});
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
    var hora = new Date(atualDados.ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    var simbolo = (atualDados.status === 'read' || atualDados.status === 'delivered') ? '✓✓' : '✓';
    var cor = atualDados.status === 'read' ? '#53bdeb' : '#8696a0';
    var horas = document.querySelectorAll('#mensagens .minha .hora');
    horas.forEach(function(h, i){
      if (i === horas.length - 1) h.textContent = hora;
      var t = h.querySelector('.ticks');
      if (!t) { t = document.createElement('span'); t.className = 'ticks'; h.appendChild(t); }
      t.textContent = ' ' + simbolo;
      t.style.color = cor;
      t.style.fontWeight = 'bold';
    });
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
    const cab = req.headers.authorization || '';
    const dec = cab.startsWith('Basic ') ? Buffer.from(cab.slice(6), 'base64').toString() : '';
    const sep = dec.indexOf(':');
    const ehGuaraci = sep >= 0 && dec.slice(0, sep) === process.env.PANEL_USER &&
      dec.slice(sep + 1) === process.env.PANEL_PASSWORD;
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
  const auth = req.headers.authorization || '';
  const [tipo, base64] = auth.split(' ');
  if (tipo === 'Basic' && base64) {
    const texto = Buffer.from(base64, 'base64').toString();
    const i = texto.indexOf(':');
      const usuario = texto.slice(0, i), senha = texto.slice(i + 1);
    if (usuario === process.env.PANEL_USER && senha === process.env.PANEL_PASSWORD) { req.operador = 'Guaraci Mariano'; return next(); }
    if (process.env.PANEL_USER2 && usuario === process.env.PANEL_USER2 && senha === process.env.PANEL_PASSWORD2) { req.operador = 'Enzo'; return next(); }
  }
  res.set('WWW-Authenticate', 'Basic realm="Painel Vivaz"');
  return res.status(401).send('Acesso restrito');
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
let carregandoBanco = false;
const { Pool } = require('pg');
const banco = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } }) : null;
async function salvarNoBanco(telefone, nome, m) {
  if (!banco || carregandoBanco) return;
  try { await banco.query('INSERT INTO mensagens (telefone, nome, de, texto, tipo, midia_id, ts, operador) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [telefone, nome, m.de, m.texto, m.tipo || null, m.midiaId || null, m.ts || Date.now(), m.operador || null]); }
  catch (e) { console.log('erro salvando no banco', e.message); }
}
function pegarConversa(telefone, nome) {
  if (!conversas.has(telefone)) {
    const nova = { telefone, nome: nome || telefone, mensagens: [] };
    const pushOriginal = nova.mensagens.push.bind(nova.mensagens);
    nova.mensagens.push = function (...msgs) { const r = pushOriginal(...msgs); msgs.forEach(m => salvarNoBanco(nova.telefone, nova.nome, m)); return r; };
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
    await banco.query('CREATE TABLE IF NOT EXISTS etiquetas_conversas (telefone TEXT PRIMARY KEY, etiqueta INT, sub10 INT)');
    await banco.query('CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT)');
    const r = await banco.query('SELECT * FROM mensagens ORDER BY ts ASC');
    carregandoBanco = true;
    for (const l of r.rows) pegarConversa(l.telefone, l.nome).mensagens.push({ de: l.de, texto: l.texto, tipo: l.tipo, midiaId: l.midia_id, ts: Number(l.ts), operador: l.operador });
    carregandoBanco = false;
    console.log('banco carregado:', r.rows.length, 'mensagens');
  } catch (e) { carregandoBanco = false; console.log('erro carregando banco', e.message); }
}
carregarBanco();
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
      conversa.mensagens.push({ de: 'cliente', texto, tipo: msg.type, midiaId, ts: Date.now() });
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
  const dados = await r.json();
  if (!r.ok) throw new Error(dados.error?.message || 'erro ao enviar');
}
async function subirMidia(buffer, tipoMime, nomeArquivo) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp'); form.append('type', tipoMime);
  form.append('file', new Blob([buffer], { type: tipoMime }), nomeArquivo);
  const up = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/media', { method: 'POST', headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN }, body: form });
  const dados = await up.json();
  if (!up.ok) throw new Error(dados.error?.message || 'erro ao subir o arquivo');
  return dados.id;
}
app.post('/api/enviar', async (req, res) => {
  const c = pegarConversa(req.body.telefone);
const at = banco ? (await banco.query('SELECT operador FROM atribuicoes WHERE telefone=$1', [req.body.telefone])).rows[0] : null;
if (req.operador !== 'Guaraci Mariano' && (!at || at.operador !== req.operador)) return res.status(403).json({ erro: 'Sem permissao para enviar nesta conversa' });  try { await enviarWhats({ messaging_product: 'whatsapp', to: req.body.telefone, type: 'text', text: { body: req.body.texto } });
    c.mensagens.push({ de: 'eu', texto: req.body.texto, ts: Date.now(), operador: req.operador }); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/modelo', async (req, res) => {
  const at = banco ? (await banco.query('SELECT operador FROM atribuicoes WHERE telefone=$1', [req.body.telefone])).rows[0] : null;
  if (req.operador !== 'Guaraci Mariano' && (!at || at.operador !== req.operador))
    return res.status(403).json({ erro: 'Sem permissao para enviar nesta conversa' });
  try {
    await enviarWhats({
      messaging_product: 'whatsapp',
      to: req.body.telefone,
      type: 'template',
      template: {
        name: req.body.modelo,
        language: { code: 'pt_BR' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: (pegarConversa(req.body.telefone).nome && !/^\d+$/.test(pegarConversa(req.body.telefone).nome) ? pegarConversa(req.body.telefone).nome.split(' ')[0] + '.' : 'tudo bem?') }, { type: 'text', text: 'Apartamentos na Rua da Mooca com 1 e 2 dorms, com R$ 500,00 Reais de entrada' }] }]      }
    });
    pegarConversa(req.body.telefone).mensagens.push({ de: 'eu', texto: '[modelo: ' + req.body.modelo + ']', ts: Date.now(), operador: req.operador });
    res.json({ ok: true });
  } catch (e) {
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
    if (!process.env.WABA_ID) throw new Error('sem WABA_ID no Render');
    const r = await fetch('https://graph.facebook.com/v21.0/' + process.env.WABA_ID + '/message_templates?fields=name,language,status,category,components&limit=100', { headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN } });
    const dados = await r.json();
    if (!r.ok) throw new Error(dados.error?.message || 'erro ao buscar modelos');
    res.json((dados.data || []).map(m => {
      const cab = (m.components || []).find(c => c.type === 'HEADER');
      const corpo = (m.components || []).find(c => c.type === 'BODY');
      const rodape = (m.components || []).find(c => c.type === 'FOOTER');
      const botoes = (m.components || []).find(c => c.type === 'BUTTONS');
      let texto = '';
      if (cab && cab.text) texto += cab.text + '\n\n';
      if (corpo && corpo.text) texto += corpo.text;
      if (rodape && rodape.text) texto += '\n\n' + rodape.text;
      if (botoes && botoes.buttons) texto += '\n\n' + botoes.buttons.map(b => '[ ' + b.text + ' ]').join('  ');
      return { nome: m.name, idioma: m.language, categoria: m.category, status: m.status, texto };
    }));
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.post('/api/audio', express.raw({ type: 'audio/ogg', limit: '16mb' }), async (req, res) => {
  try {
    const telefone = req.query.telefone;
    if (!telefone) throw new Error('sem telefone');
    if (!req.body || !req.body.length) throw new Error('áudio vazio');
    const midiaId = await subirMidia(req.body, 'audio/ogg', 'audio.ogg');
    await enviarWhats({ messaging_product: 'whatsapp', to: telefone, type: 'audio', audio: { id: midiaId, voice: true } });
    pegarConversa(telefone).mensagens.push({ de: 'eu', texto: '🎤 Áudio enviado', tipo: 'audio', midiaId, ts: Date.now(), operador: req.operador });
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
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
    await enviarWhats(payload);
    const texto = tipo === 'image' ? (legenda || '📷 Foto enviada') : tipo === 'video' ? (legenda || '🎥 Vídeo enviado') : '📄 ' + nome;
    pegarConversa(telefone).mensagens.push({ de: 'eu', texto, tipo, midiaId, ts: Date.now(), operador: req.operador });
    res.json({ ok: true }); } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/encoderWorker.js', async (req, res) => { const r = await fetch('https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/encoderWorker.umd.js'); res.type('application/javascript').send(await r.text()); });
app.get('/OggOpusEncoder.wasm', async (req, res) => { const r = await fetch('https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/OggOpusEncoder.wasm'); res.type('application/wasm').send(Buffer.from(await r.arrayBuffer())); });
const CSS_BALAO = `.balao{max-width:min(65%,560px);width:fit-content;padding:7px 10px 8px;border-radius:8px;margin:3px 0;box-shadow:0 1px 1px rgba(11,20,26,.13);flex-shrink:0;overflow-wrap:anywhere;word-break:break-word;font-size:14.5px;line-height:1.42;color:#111b21;position:relative}.cliente{background:#fff;align-self:flex-start;border-top-left-radius:0}.eu{background:#d9fdd3;align-self:flex-end;border-top-right-radius:0}.balao audio{width:240px;max-width:100%}.balao img,.balao video{max-width:280px;border-radius:6px;display:block}.balao a{color:#027eb5}`;
const JS_BALAO = `function conteudoBalao(m){
  const cab=m.operador?'<div style="font-size:11px;font-weight:bold;color:#128c7e;margin-bottom:3px">👤 '+esc(m.operador)+'</div>':'';
  if(m.midiaId && m.tipo==='audio') return cab+'<audio controls src="/api/midia/'+m.midiaId+'"></audio>';
  if(m.midiaId && (m.tipo==='image'||m.tipo==='sticker')) return cab+'<img src="/api/midia/'+m.midiaId+'">'+esc(m.texto);
  if(m.midiaId && m.tipo==='video') return cab+'<video controls src="/api/midia/'+m.midiaId+'"></video>'+esc(m.texto);
  if(m.midiaId && m.tipo==='document') return cab+'<a href="/api/midia/'+m.midiaId+'" target="_blank">'+esc(m.texto)+'</a>';
  return cab+esc(m.texto);
}`;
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
const lista=await(await fetch('/api/conversas')).json(),nomes=nomesEtiquetas(),mapa=cacheMapaFunil,arq=arquivadasConversas();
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
async function carregarChatFunil(){if(!chatAtual)return;const c=await(await fetch('/api/conversas/'+chatAtual)).json();
document.getElementById('tituloChat').textContent=c.nome+' ('+c.telefone+')';
const a=chatAtual+':'+c.mensagens.length+':'+(c.mensagens[c.mensagens.length-1]?.ts||0);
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
app.get('/', (req, res) => res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Corretor Guaraci Mariano — Painel WhatsApp</title><style>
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
</style></head><body>
<div id="coluna"><div style="display:flex;gap:10px;align-items:center;padding:10px;border-bottom:1px solid #e9edef"><div id="fotoOperador" title="Clica pra trocar a foto" onclick="document.getElementById('arquivoFotoOperador').click()" style="width:56px;height:56px;border-radius:50%;background:#546e7a;color:#fff;font-size:24px;font-weight:bold;display:flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;background-size:cover;background-position:center">${req.operador.charAt(0)}</div><input type="file" id="arquivoFotoOperador" accept="image/*" style="display:none" onchange="trocarFotoOperador(this)"><div style="min-width:0"><div style="font-weight:bold">Operador: ${req.operador}</div><div style="color:#666;font-size:14px">Empresa: Vivaz House</div><div style="color:#128c7e;font-size:12px;cursor:pointer" onclick="document.getElementById('arquivoFotoOperador').click()">📷 Anexar foto</div></div></div><div id="filtroEtiqueta">
<button id="filtroBtn" onclick="alternarListaFiltro()"></button><span id="listaFiltro" class="listaEtiquetas"></span>
<button id="filtroSub10Btn" onclick="alternarListaFiltroSub10()" style="margin-top:8px;display:none"></button><span id="listaFiltroSub10" class="listaEtiquetas"></span>
<input id="busca" placeholder="🔍 Buscar pelo nome ou número de telefone" oninput="carregarLista()">
</div><div id="qualidadeNumero" style="padding:6px 10px;border-bottom:1px solid #e9edef;font-weight:bold;font-size:12px">🚨 Qualidade do número: carregando...</div><div style="display:flex;gap:6px;padding:6px 10px;border-bottom:1px solid #e9edef"><button id="btnOpTodos" onclick="alternarFiltroOperador('todos')" style="flex:1;background:#128c7e;font-weight:bold;padding:3px 4px;font-size:11px">👥 Todos</button><button id="btnOpGuaraci" onclick="alternarFiltroOperador('Guaraci Mariano')" style="flex:1;background:#999;font-weight:bold;padding:3px 4px;font-size:11px">Guaraci</button><button id="btnOpEnzo" onclick="alternarFiltroOperador('Enzo')" style="flex:1;background:#999;font-weight:bold;padding:3px 4px;font-size:11px">Enzo</button></div><div style="display:flex;gap:8px;padding:6px 10px;border-bottom:1px solid #e9edef"><button id="btnAbertas" onclick="alternarVerFechadas(false)" style="flex:1;background:#128c7e;font-weight:bold;padding:3px 4px;font-size:11px">🟢 Abertas</button><button id="btnFechadas" onclick="alternarVerFechadas(true)" style="flex:1;background:#999;font-weight:bold;padding:3px 4px;font-size:11px">🔴 Fechadas</button></div><div id="lista"></div></div>
<div id="chat">
<div id="topo"><span style="display:flex;align-items:center;gap:10px"><span id="fotoTopo" class="avatar" style="display:none;width:40px;height:40px"></span><span id="titulo">Selecione uma conversa</span></span>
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
<div id="rodape">
<input type="hidden" id="telefone"><input id="texto" placeholder="Digite a mensagem">
<button onclick="enviar()">Enviar</button>
<button id="btnAnexar" onclick="document.getElementById('arquivoAnexo').click()">📎 Anexar</button>
<input type="file" id="arquivoAnexo" style="display:none" onchange="enviarArquivo(this)">
<button id="btnGravar" onclick="alternarGravacao()">🎤 Gravar áudio</button>
<span id="caixaModelo" style="position:relative"><button id="modeloBtn" onclick="alternarListaModelos()">Carregando modelos... ▾</button><span id="listaModelos" class="listaEtiquetas listaModelosBox"></span><span id="previaModelo" class="previaModelo"></span></span>
<button onclick="enviarModelo()">Enviar modelo</button>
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
<label>Modelo aprovado</label><span id="caixaModeloDisparo"><button id="modeloDisparoBtn" onclick="alternarListaModelosDisparo()">Carregando modelos... ▾</button><span id="listaModelosDisparo" class="listaEtiquetas"></span><div id="previaModeloDisparo"></div></span>
<div id="barraFundo"><div id="barra"></div></div><div id="progresso"></div>
<div class="botoes"><button class="btnFechar" onclick="fecharDisparo()">Fechar</button><button id="btnDisparar" onclick="disparar()">Disparar</button></div></div></div>
<script src="https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/OpusMediaRecorder.umd.js"></script>
<script>
const OPERADOR='${req.operador}';
let atual='',listaAtual=[],verArquivadas=false,filtroValor='todas',filtroSubValor='todas',filtroOperador='todos',audioCtx=null,ultimaSirene=0;
let modelosLista=[],modeloEscolhido='',modeloDisparoEscolhido='';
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
function mostrarPrevia(i){const m=modelosLista[i];if(!m)return;const c=document.getElementById('previaModelo');c.innerHTML='<div class="previaTitulo">👀 Prévia: '+esc(m.nome)+'</div>'+esc(m.texto||'(sem texto)');c.style.display='block'}
function esconderPrevia(){document.getElementById('previaModelo').style.display='none'}
function mostrarPreviaDisparo(i){const m=modelosLista[i];if(!m)return;const c=document.getElementById('previaModeloDisparo');c.innerHTML='<div class="previaTitulo">👀 Prévia: '+esc(m.nome)+'</div>'+esc(m.texto||'(sem texto)');c.style.display='block'}
function escolherModelo(i){const m=modelosLista[i];if(!m)return;modeloEscolhido=m.nome;document.getElementById('modeloBtn').textContent=m.nome+' ▾';document.getElementById('listaModelos').classList.remove('aberta');esconderPrevia()}
function escolherModeloDisparo(i){const m=modelosLista[i];if(!m)return;modeloDisparoEscolhido=m.nome;document.getElementById('modeloDisparoBtn').textContent=m.nome+' ▾';document.getElementById('listaModelosDisparo').classList.remove('aberta');mostrarPreviaDisparo(i)}
function montarModelos(){
document.getElementById('listaModelos').innerHTML=modelosLista.length?modelosLista.map(function(m,i){return '<button class="opcaoEtiqueta" onmouseenter="mostrarPrevia('+i+')" onmouseleave="esconderPrevia()" onclick="escolherModelo('+i+')">'+esc(m.nome)+'</button>'}).join(''):'<button class="opcaoEtiqueta">Nenhum modelo aprovado</button>';
document.getElementById('listaModelosDisparo').innerHTML=modelosLista.length?modelosLista.map(function(m,i){return '<button class="opcaoEtiqueta" onmouseenter="mostrarPreviaDisparo('+i+')" onclick="escolherModeloDisparo('+i+')">'+esc(m.nome)+'</button>'}).join(''):'<button class="opcaoEtiqueta">Nenhum modelo aprovado</button>';
if(!modeloEscolhido)document.getElementById('modeloBtn').textContent='Escolhe o modelo ▾';
if(!modeloDisparoEscolhido)document.getElementById('modeloDisparoBtn').textContent='Escolhe o modelo ▾';}
async function carregarModelos(){try{const r=await fetch('/api/modelos'),lista=await r.json();
if(!r.ok||lista.erro)throw new Error(lista.erro||'erro ao buscar modelos');modelosLista=lista;montarModelos()}
catch(e){document.getElementById('modeloBtn').textContent='Erro: '+e.message;document.getElementById('modeloDisparoBtn').textContent='Erro: '+e.message}}
async function carregarQualidade(){try{const d=await(await fetch('/api/qualidade')).json(),el=document.getElementById('qualidadeNumero');
if(d.erro){el.textContent='🚨 Qualidade: erro';return}
const mapa={GREEN:'🟢 Alta',YELLOW:'🟡 Média, cuidado',RED:'🔴 Baixa, muita denúncia',UNKNOWN:'⚪ Ainda sem nota'};
el.textContent='🚨 Qualidade do número: '+(mapa[d.qualidade]||d.qualidade)}catch(e){}}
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
async function carregarLista(){montarFiltroSub10();
const lista=await(await fetch('/api/conversas')).json();listaAtual=lista;atualizarBotoesFechadas();desenharLista(lista)}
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
const assinatura=chaveFiltro+'|'+limiteLista+'|'+filtrada.length+'|'+lista.length+'|'+atual+'|'+nomes.join(',')+'|'+nomesSub10().join(',')+'|'+visiveis.map(function(c){const fc=cacheFechadas[c.telefone];return c.telefone+':'+(c.ultima?c.ultima.ts+':'+c.ultima.de:'')+':'+c.nome+':'+(c.operador||'')+':'+cacheMapa[c.telefone]+':'+cacheSub[c.telefone]+':'+(fc?(fc.fechada?1:0)+':'+(fc.tarefa||'')+':'+(fc.quando||''):'')+':'+(lidas[c.telefone]||0)+':'+(c.ultima&&c.ultima.de==='cliente'&&Date.now()-c.ultimaClienteTs>2*60*1000?1:0)}).join(';');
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
async function abrir(tel,marcar){atual=tel;document.getElementById('telefone').value=tel;
const c=await(await fetch('/api/conversas/'+tel)).json();
document.getElementById('titulo').textContent=c.nome+' ('+c.telefone+')';
const foto=document.getElementById('fotoTopo');foto.textContent=(c.nome||'?').trim().charAt(0).toUpperCase();foto.style.display='flex';
atualizarBtnArquivar();atualizarBtnFechar();
const ultimaTs=c.mensagens.length?c.mensagens[c.mensagens.length-1].ts:0,lidas=lidasConversas();
if((lidas[tel]||0)<ultimaTs){lidas[tel]=ultimaTs;localStorage.setItem('lidasConversas',JSON.stringify(lidas));carregarLista()}
const a=tel+':'+c.mensagens.length+':'+(c.mensagens[c.mensagens.length-1]?.ts||0);
if(a!==assinaturaAtual){const b=document.getElementById('msgs'),trocaConversa=assinaturaAtual.split(':')[0]!==tel,estavaNoFim=b.scrollHeight-b.scrollTop-b.clientHeight<120,rolagem=b.scrollTop;
assinaturaAtual=a;b.innerHTML=c.mensagens.map(function(m){return '<div class="balao '+m.de+'">'+conteudoBalao(m)+'</div>'}).join('');
b.scrollTop=(trocaConversa||estavaNoFim)?b.scrollHeight:rolagem}
const assinaturaSelect=tel+'|'+cacheMapa[tel]+'|'+cacheSub[tel]+'|'+nomesEtiquetas().join(',')+'|'+nomesSub10().join(',');
if(assinaturaSelect!==window.__assinaturaSelect){window.__assinaturaSelect=assinaturaSelect;montarSelectConversa()}}
async function enviar(){const telefone=document.getElementById('telefone').value.trim(),texto=document.getElementById('texto').value.trim();
if(!telefone)return alert('Abre uma conversa primeiro');if(!texto)return alert('Digite a mensagem');
const d=await(await fetch('/api/enviar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:telefone,texto:texto})})).json();
if(d.erro)return alert(d.erro);document.getElementById('texto').value='';abrir(telefone);carregarLista()}
async function enviarModelo(){const telefone=document.getElementById('telefone').value.trim();
if(!telefone)return alert('Abre uma conversa primeiro');if(!modeloEscolhido)return alert('Escolhe o modelo');
const d=await(await fetch('/api/modelo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:telefone,modelo:modeloEscolhido})})).json();
if(d.erro)return alert(d.erro);abrir(telefone);carregarLista()}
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
async function montarDestino(){const nomes=nomesEtiquetas(),lista=await(await fetch('/api/conversas')).json(),sel=document.getElementById('destinoDisparo'),valor=sel.value||'manual';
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
const modelo=modeloDisparoEscolhido,destino=document.getElementById('destinoDisparo').value;
let numeros=[],paraQuem='';
if(destino==='manual'){numeros=[...new Set(document.getElementById('numeros').value.split('\\n').map(limparNumero).filter(n=>n.length>=12&&n.length<=13))];
paraQuem=numeros.length+' números';if(!numeros.length)return alert('Cola pelo menos um número válido')}
else{const idx=Number(destino),lista=await(await fetch('/api/conversas')).json();
numeros=lista.filter(function(c){return cacheMapa[c.telefone]===idx}).map(function(c){return c.telefone});
paraQuem=numeros.length+' conversas da etiqueta "'+nomesEtiquetas()[idx]+'"';
if(!numeros.length)return alert('Ninguém tá com essa etiqueta ainda. Abre uma conversa e etiqueta ela primeiro.')}
if(!confirm('Disparar o modelo "'+modelo+'" pra '+paraQuem+'?'))return;
const btn=document.getElementById('btnDisparar'),prog=document.getElementById('progresso');
btn.disabled=true;document.getElementById('barraFundo').style.display='block';
let ok=0;const falhas=[];
for(let i=0;i<numeros.length;i++){prog.textContent='Enviando '+(i+1)+' de '+numeros.length+'... ('+ok+' enviados)';
document.getElementById('barra').style.width=((i+1)/numeros.length*100)+'%';
try{const d=await(await fetch('/api/modelo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:numeros[i],modelo:modelo})})).json();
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
</script></body></html>`));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('servidor de memória rodando na porta', PORT));
