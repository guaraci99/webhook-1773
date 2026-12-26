const express = require('express');
const app = express();
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

const crypto = require('crypto');

function exigirSenha(req, res, next) {
  if (req.path.startsWith('/webhook')) return next();

  const auth = req.headers.authorization || '';
  const [tipo, base64] = auth.split(' ');

  if (tipo === 'Basic' && base64) {
    const texto = Buffer.from(base64, 'base64').toString();
    const i = texto.indexOf(':');
    const usuario = texto.slice(0, i);
    const senha = texto.slice(i + 1);
    if (usuario === process.env.PANEL_USER && senha === process.env.PANEL_PASSWORD) {
      return next();
    }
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
  try {
    await banco.query('INSERT INTO mensagens (telefone, nome, de, texto, tipo, midia_id, ts) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [telefone, nome, m.de, m.texto, m.tipo || null, m.midiaId || null, m.ts || Date.now()]);
  } catch (e) { console.log('erro salvando no banco', e.message); }
}
function pegarConversa(telefone, nome) {
  if (!conversas.has(telefone)) {
    const nova = { telefone, nome: nome || telefone, mensagens: [] };
    const pushOriginal = nova.mensagens.push.bind(nova.mensagens);
    nova.mensagens.push = function (...msgs) {
      const resultado = pushOriginal(...msgs);
      msgs.forEach(m => salvarNoBanco(nova.telefone, nova.nome, m));
      return resultado;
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
    const r = await banco.query('SELECT * FROM mensagens ORDER BY ts ASC');
    carregandoBanco = true;
    for (const linha of r.rows) {
      pegarConversa(linha.telefone, linha.nome).mensagens.push({
        de: linha.de, texto: linha.texto, tipo: linha.tipo, midiaId: linha.midia_id, ts: Number(linha.ts)
      });
    }
    carregandoBanco = false;
    console.log('banco carregado:', r.rows.length, 'mensagens');
  } catch (e) { carregandoBanco = false; console.log('erro carregando banco', e.message); }
}
carregarBanco();

app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === VERIFY_TOKEN) {
    console.log('webhook verificado');
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  res.sendStatus(200);
  try {
    console.log('webhook recebido');
    const value = req.body.entry?.[0]?.changes?.[0]?.value;
    if (!value) return;
    for (const msg of value.messages || []) {
      const contato = (value.contacts || []).find(c => c.wa_id === msg.from);
      const conversa = pegarConversa(msg.from, contato?.profile?.name);
      let texto = '[' + msg.type + ']';
      let midiaId = null;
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
      console.log('mensagem de', msg.from, texto);
    }
  } catch (e) { console.log('erro no webhook', e.message); }
});

app.get('/api/midia/:id', async (req, res) => {
  try {
    const r = await fetch('https://graph.facebook.com/v21.0/' + req.params.id, {
      headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN }
    });
    const dados = await r.json();
    if (!r.ok || !dados.url) throw new Error(dados.error?.message || 'mídia não encontrada');
    const arquivo = await fetch(dados.url, {
      headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN }
    });
    if (!arquivo.ok) throw new Error('erro ao baixar a mídia');
    res.type(dados.mime_type || arquivo.headers.get('content-type') || 'application/octet-stream');
    res.send(Buffer.from(await arquivo.arrayBuffer()));
  } catch (e) { res.status(400).send(e.message); }
});

app.get('/api/conversas', (req, res) => {
  const lista = [...conversas.values()].map(c => ({
    telefone: c.telefone, nome: c.nome,
    ultima: c.mensagens[c.mensagens.length - 1] || null
  }));
  lista.sort((a, b) => (b.ultima?.ts || 0) - (a.ultima?.ts || 0));
  res.json(lista);
});

app.get('/api/conversas/:telefone', (req, res) => {
  res.json(conversas.get(req.params.telefone) || { telefone: req.params.telefone, nome: req.params.telefone, mensagens: [] });
});

async function enviarWhats(payload) {
  const r = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const dados = await r.json();
  if (!r.ok) throw new Error(dados.error?.message || 'erro ao enviar');
}

async function subirMidia(buffer, tipoMime, nomeArquivo) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', tipoMime);
  form.append('file', new Blob([buffer], { type: tipoMime }), nomeArquivo);
  const up = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/media', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN },
    body: form
  });
  const dados = await up.json();
  if (!up.ok) throw new Error(dados.error?.message || 'erro ao subir o arquivo');
  return dados.id;
}

app.post('/api/enviar', async (req, res) => {
  try {
    await enviarWhats({ messaging_product: 'whatsapp', to: req.body.telefone, type: 'text', text: { body: req.body.texto } });
    pegarConversa(req.body.telefone).mensagens.push({ de: 'eu', texto: req.body.texto, ts: Date.now() });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});

app.post('/api/modelo', async (req, res) => {
  try {
    await enviarWhats({ messaging_product: 'whatsapp', to: req.body.telefone, type: 'template', template: { name: req.body.modelo, language: { code: 'pt_BR' } } });
    pegarConversa(req.body.telefone).mensagens.push({ de: 'eu', texto: '[modelo: ' + req.body.modelo + ']', ts: Date.now() });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});
app.get('/api/modelos', async (req, res) => {
  try {
    if (!process.env.WABA_ID) throw new Error('sem WABA_ID no Render');
    const r = await fetch('https://graph.facebook.com/v21.0/' + process.env.WABA_ID + '/message_templates?fields=name,language,status,category,components&limit=100', {
      headers: { 'Authorization': 'Bearer ' + WHATSAPP_TOKEN }
    });
    const dados = await r.json();
      const aprovados = (dados.data || []).map(m => ({
      nome: m.name,
      idioma: m.language,
      categoria: m.category,
      status: m.status,
      texto: (m.components || []).find(c => c.type === 'BODY')?.text || ''
    }));
    res.json(aprovados);
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});
app.post('/api/audio', express.raw({ type: 'audio/ogg', limit: '16mb' }), async (req, res) => {
  try {
    const telefone = req.query.telefone;
    if (!telefone) throw new Error('sem telefone');
    if (!req.body || !req.body.length) throw new Error('áudio vazio');
    const midiaId = await subirMidia(req.body, 'audio/ogg', 'audio.ogg');
    await enviarWhats({
      messaging_product: 'whatsapp', to: telefone, type: 'audio',
      audio: { id: midiaId, voice: true }
    });
    pegarConversa(telefone).mensagens.push({ de: 'eu', texto: '🎤 Áudio enviado', tipo: 'audio', midiaId, ts: Date.now() });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});

app.post('/api/arquivo', express.raw({ type: '*/*', limit: '100mb' }), async (req, res) => {
  try {
    const telefone = req.query.telefone;
    const nome = req.query.nome || 'arquivo';
    const legenda = req.query.legenda || '';
    const tipoMime = req.headers['content-type'] || 'application/octet-stream';
    if (!telefone) throw new Error('sem telefone');
    if (!req.body || !req.body.length) throw new Error('arquivo vazio');
    const ehFoto = tipoMime === 'image/jpeg' || tipoMime === 'image/png';
    const ehVideo = tipoMime === 'video/mp4' || tipoMime === 'video/3gpp';
    const tipo = ehFoto ? 'image' : (ehVideo ? 'video' : 'document');
    const midiaId = await subirMidia(req.body, tipoMime, nome);
    const payload = { messaging_product: 'whatsapp', to: telefone, type: tipo };
    payload[tipo] = { id: midiaId };
    if (legenda && tipo !== 'document') payload[tipo].caption = legenda;
    if (tipo === 'document') payload[tipo].filename = nome;
    await enviarWhats(payload);
    const texto = tipo === 'image' ? (legenda || '📷 Foto enviada')
      : tipo === 'video' ? (legenda || '🎥 Vídeo enviado')
      : '📄 ' + nome;
    pegarConversa(telefone).mensagens.push({ de: 'eu', texto, tipo, midiaId, ts: Date.now() });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ erro: e.message }); }
});

app.get('/encoderWorker.js', async (req, res) => {
  const r = await fetch('https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/encoderWorker.umd.js');
  res.type('application/javascript').send(await r.text());
});

app.get('/OggOpusEncoder.wasm', async (req, res) => {
  const r = await fetch('https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/OggOpusEncoder.wasm');
  res.type('application/wasm').send(Buffer.from(await r.arrayBuffer()));
});

app.get('/', (req, res) => res.send(`<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Painel 1773</title>
<style>
body{font-family:Arial,sans-serif;margin:0;display:flex;height:100vh}
#coluna{width:320px;border-right:1px solid #ddd;display:flex;flex-direction:column}
#filtroEtiqueta{padding:10px;border-bottom:1px solid #ddd}
#filtroEtiqueta select{width:100%}
#lista{flex:1;overflow:auto}
#chat{flex:1;display:flex;flex-direction:column}
.item{padding:12px;border-bottom:1px solid #eee;cursor:pointer}
.item:hover{background:#f5f5f5}
.nome{font-weight:bold}
.ultima{color:#666;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.etiqueta{display:inline-block;color:#fff;font-size:11px;font-weight:bold;padding:2px 8px;border-radius:10px;margin-top:4px;margin-right:4px}
#msgs{flex:1;overflow:auto;padding:16px;background:#ece5dd}
.balao{max-width:70%;padding:8px 12px;border-radius:8px;margin:6px 0;clear:both}
.cliente{background:#fff;float:left}
.eu{background:#dcf8c6;float:right}
.balao audio{width:240px;max-width:100%}
.balao img,.balao video{max-width:260px;border-radius:6px;display:block}
#rodape{display:flex;gap:8px;padding:10px;border-top:1px solid #ddd;flex-wrap:wrap;align-items:center}
input,textarea,select{padding:10px;border:1px solid #ccc;border-radius:6px;font-family:Arial}
#texto{flex:1;min-width:160px}
button{padding:10px 16px;border:0;border-radius:6px;background:#25d366;color:#fff;cursor:pointer}
#btnGravar{background:#128c7e}
#btnGravar.gravando{background:#e53935}
#btnAnexar{background:#546e7a}
#topo{padding:12px;border-bottom:1px solid #ddd;font-weight:bold;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
#btnDisparo{background:#128c7e}
#btnEtiquetas{background:#7c4dff}
#btnEtiquetas2{background:#00897b}
.modal{display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:10;align-items:center;justify-content:center}
.caixa{background:#fff;border-radius:10px;padding:22px;width:min(540px,92vw);max-height:92vh;overflow:auto}
.caixa h2{margin:0 0 6px}
.caixa p{color:#666;font-size:14px;margin:0 0 14px}
.caixa label{display:block;font-weight:bold;font-size:14px;margin:14px 0 6px}
#numeros{width:100%;height:140px;box-sizing:border-box}
#modeloDisparo,#destinoDisparo{width:100%;box-sizing:border-box}
.linhaLista{display:flex;gap:8px}
.linhaLista input,.linhaLista select{flex:1;min-width:0}
.linhaEtiqueta{display:flex;gap:10px;align-items:center;margin:8px 0}
.bolinha{width:22px;height:22px;border-radius:50%;flex-shrink:0}
.linhaEtiqueta input{flex:1}
#progresso{margin-top:14px;font-size:14px;white-space:pre-wrap}
#barraFundo{display:none;height:12px;background:#eee;border-radius:6px;margin-top:10px;overflow:hidden}
#barra{height:100%;width:0;background:#25d366;transition:width .3s}
.botoes{display:flex;gap:10px;margin-top:18px}
.botoes button{flex:1}
.btnFechar{background:#999}
#btnApagarLista{background:#e53935}
button:disabled{opacity:.5;cursor:default}
@media(max-width:700px){#coluna{width:170px}}
</style></head><body>
<div id="coluna">
<div id="filtroEtiqueta">
<select id="filtro" onchange="carregarLista()"></select>
<select id="filtroGrupo2" onchange="carregarLista()" style="margin-top:8px"></select>
<select id="filtroSub2" onchange="carregarLista()" style="margin-top:8px"></select>
</div>
<div id="lista"></div>
</div>
<div id="chat">
<div id="topo"><span id="titulo">Selecione uma conversa ou digite um número abaixo</span>
<span>
<select id="etiquetaConversa" onchange="trocarEtiquetaConversa()" style="display:none"></select>
<select id="grupoConversa" onchange="trocarGrupo2()" style="display:none"></select>
<select id="subConversa" onchange="trocarSub2()" style="display:none"></select>
<button id="btnEtiquetas" onclick="abrirEtiquetas()">🏷️ Etiquetas</button>
<button id="btnEtiquetas2" onclick="abrirEtiquetas2()">🏷️ Etiquetas 2</button>
<button id="btnDisparo" onclick="abrirDisparo()">📣 Disparo</button>
</span></div>
<div id="msgs"></div>
<div id="rodape">
<input id="telefone" placeholder="5511999999999" style="width:150px">
<input id="texto" placeholder="Digite a mensagem">
<button onclick="enviar()">Enviar</button>
<button id="btnAnexar" onclick="document.getElementById('arquivoAnexo').click()">📎 Anexar</button>
<input type="file" id="arquivoAnexo" style="display:none" onchange="enviarArquivo(this)">
<button id="btnGravar" onclick="alternarGravacao()">🎤 Gravar áudio</button>
<select id="modelo" style="max-width:230px"><option value="">Carregando modelos...</option></select>
<button onclick="enviarModelo()">Enviar modelo</button>
</div></div>

<div id="modalEtiquetas" class="modal">
<div class="caixa">
<h2>🏷️ Minhas 10 etiquetas</h2>
<p>Escreve o nome que você quiser em cada uma e salva. Pra etiquetar alguém, abre a conversa e escolhe a etiqueta lá no topo.</p>
<div id="camposEtiquetas"></div>
<div class="botoes">
<button class="btnFechar" onclick="fecharEtiquetas()">Fechar</button>
<button onclick="salvarEtiquetas()">Salvar nomes</button>
</div>
</div></div>

<div id="modalEtiquetas2" class="modal">
<div class="caixa">
<h2>🏷️ Segundo grupo de etiquetas</h2>
<p>Renomeia os 10 grupos e as 10 sub-etiquetas. Pra marcar alguém, abre a conversa e escolhe nos menus lá no topo.</p>
<label>Grupos</label>
<div id="camposGrupos2"></div>
<label>Sub-etiquetas</label>
<div id="camposSubs2"></div>
<div class="botoes">
<button class="btnFechar" onclick="fecharEtiquetas2()">Fechar</button>
<button onclick="salvarEtiquetas2()">Salvar nomes</button>
</div>
</div></div>

<div id="modal" class="modal">
<div class="caixa">
<h2>📣 Disparo em massa</h2>
<p>Envia um modelo aprovado pra vários números, um por um, com 1 segundo de pausa entre cada.</p>
<label>🎯 Disparar para</label>
<select id="destinoDisparo" onchange="mudouDestino()"></select>
<p id="avisoDestino" style="margin-top:6px"></p>
<div id="parteManual">
<label>📋 Minhas listas salvas</label>
<div class="linhaLista">
<select id="listasSalvas"><option value="">Nenhuma lista salva</option></select>
<button onclick="carregarListaSalva()">Carregar</button>
<button id="btnApagarLista" onclick="apagarListaSalva()">Apagar</button>
</div>
<label>Números, um por linha (pode colar da planilha)</label>
<textarea id="numeros" placeholder="11999999999&#10;5511988888888&#10;21977777777"></textarea>
<label>Ou escolher arquivo CSV da planilha</label>
<input type="file" id="arquivo" accept=".csv,.txt" onchange="lerArquivo(this)">
<label>Salvar esses números como lista</label>
<div class="linhaLista">
<input id="nomeLista" placeholder="ex: Clientes julho">
<button onclick="salvarLista()">💾 Salvar lista</button>
</div>
</div>
<label>Modelo aprovado</label>
<select id="modeloDisparo"><option value="">Carregando modelos...</option></select>
<div id="barraFundo"><div id="barra"></div></div>
<div id="progresso"></div>
<div class="botoes">
<button class="btnFechar" onclick="fecharDisparo()">Fechar</button>
<button id="btnDisparar" onclick="disparar()">Disparar</button>
</div>
</div></div>

<script src="https://cdn.jsdelivr.net/npm/opus-media-recorder@0.8.0/OpusMediaRecorder.umd.js"></script>
<script>
let atual = '';
const CORES = ['#e53935','#fb8c00','#fdd835','#43a047','#00acc1','#1e88e5','#5e35b1','#d81b60','#6d4c41','#546e7a'];
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function nomesEtiquetas(){
  try{
    const n = JSON.parse(localStorage.getItem('nomesEtiquetas') || '[]');
    return CORES.map(function(_, i){ return n[i] || ('Etiqueta ' + (i + 1)); });
  }catch(e){ return CORES.map(function(_, i){ return 'Etiqueta ' + (i + 1); }); }
}
function etiquetasConversas(){
  try{ return JSON.parse(localStorage.getItem('etiquetasConversas') || '{}'); }catch(e){ return {}; }
}
function nomesGrupos2(){
  try{
    const n = JSON.parse(localStorage.getItem('nomesGrupos2') || '[]');
    return CORES.map(function(_, i){ return n[i] || ('Grupo ' + (i + 1)); });
  }catch(e){ return CORES.map(function(_, i){ return 'Grupo ' + (i + 1); }); }
}
function nomesSubs2(){
  try{
    const n = JSON.parse(localStorage.getItem('nomesSubs2') || '[]');
    return CORES.map(function(_, i){ return n[i] || ('Sub ' + (i + 1)); });
  }catch(e){ return CORES.map(function(_, i){ return 'Sub ' + (i + 1); }); }
}
function etiquetas2Conversas(){
  try{ return JSON.parse(localStorage.getItem('etiquetas2Conversas') || '{}'); }catch(e){ return {}; }
}
function montarFiltro(){
  const nomes = nomesEtiquetas();
  const sel = document.getElementById('filtro');
  const valor = sel.value || 'todas';
  sel.innerHTML = '<option value="todas">🏷️ Todas as conversas</option>' +
    '<option value="sem">Sem etiqueta</option>' +
    nomes.map(function(n, i){ return '<option value="' + i + '">' + esc(n) + '</option>'; }).join('');
  sel.value = valor;
}
function montarFiltro2(){
  const g = document.getElementById('filtroGrupo2');
  const s = document.getElementById('filtroSub2');
  const vg = g.value || 'todos', vs = s.value || 'todas';
  g.innerHTML = '<option value="todos">🏷️ Todos os grupos</option>' +
    '<option value="sem">Sem grupo</option>' +
    nomesGrupos2().map(function(n, i){ return '<option value="' + i + '">' + esc(n) + '</option>'; }).join('');
  s.innerHTML = '<option value="todas">Todas as sub</option>' +
    '<option value="sem">Sem sub</option>' +
    nomesSubs2().map(function(n, i){ return '<option value="' + i + '">' + esc(n) + '</option>'; }).join('');
  g.value = vg; s.value = vs;
}
function montarSelectConversa(){
  const nomes = nomesEtiquetas();
  const sel = document.getElementById('etiquetaConversa');
  sel.innerHTML = '<option value="">Sem etiqueta</option>' +
    nomes.map(function(n, i){ return '<option value="' + i + '">' + esc(n) + '</option>'; }).join('');
  const mapa = etiquetasConversas();
  sel.value = (atual && mapa[atual] !== undefined) ? String(mapa[atual]) : '';
  sel.style.display = atual ? '' : 'none';
  montarSelects2();
}
function montarSelects2(){
  const mapa = etiquetas2Conversas();
  const e = (atual && mapa[atual]) || {};
  const g = document.getElementById('grupoConversa');
  const s = document.getElementById('subConversa');
  g.innerHTML = '<option value="">Sem grupo</option>' +
    nomesGrupos2().map(function(n, i){ return '<option value="' + i + '">' + esc(n) + '</option>'; }).join('');
  s.innerHTML = '<option value="">Sem sub</option>' +
    nomesSubs2().map(function(n, i){ return '<option value="' + i + '">' + esc(n) + '</option>'; }).join('');
  g.value = e.grupo !== undefined ? String(e.grupo) : '';
  s.value = e.sub !== undefined ? String(e.sub) : '';
  s.disabled = g.value === '';
  g.style.display = atual ? '' : 'none';
  s.style.display = atual ? '' : 'none';
}
function trocarEtiquetaConversa(){
  if(!atual) return;
  const mapa = etiquetasConversas();
  const v = document.getElementById('etiquetaConversa').value;
  if(v === '') delete mapa[atual]; else mapa[atual] = Number(v);
  localStorage.setItem('etiquetasConversas', JSON.stringify(mapa));
  carregarLista();
}
function trocarGrupo2(){
  if(!atual) return;
  const mapa = etiquetas2Conversas();
  const v = document.getElementById('grupoConversa').value;
  if(v === '') delete mapa[atual];
  else mapa[atual] = { grupo: Number(v) };
  localStorage.setItem('etiquetas2Conversas', JSON.stringify(mapa));
  montarSelects2();
  carregarLista();
}
function trocarSub2(){
  if(!atual) return;
  const mapa = etiquetas2Conversas();
  if(!mapa[atual]) return;
  const v = document.getElementById('subConversa').value;
  if(v === '') delete mapa[atual].sub;
  else mapa[atual].sub = Number(v);
  localStorage.setItem('etiquetas2Conversas', JSON.stringify(mapa));
  carregarLista();
}
function abrirEtiquetas(){
  const nomes = nomesEtiquetas();
  document.getElementById('camposEtiquetas').innerHTML = nomes.map(function(n, i){
    return '<div class="linhaEtiqueta"><span class="bolinha" style="background:' + CORES[i] + '"></span>' +
      '<input id="etiquetaNome' + i + '" value="' + esc(n) + '" maxlength="30"></div>';
  }).join('');
  document.getElementById('modalEtiquetas').style.display = 'flex';
}
function fecharEtiquetas(){ document.getElementById('modalEtiquetas').style.display = 'none'; }
function salvarEtiquetas(){
  const nomes = CORES.map(function(_, i){
    return document.getElementById('etiquetaNome' + i).value.trim() || ('Etiqueta ' + (i + 1));
  });
  localStorage.setItem('nomesEtiquetas', JSON.stringify(nomes));
  fecharEtiquetas();
  montarFiltro();
  montarSelectConversa();
  carregarLista();
  alert('Etiquetas salvas!');
}
function abrirEtiquetas2(){
  document.getElementById('camposGrupos2').innerHTML = nomesGrupos2().map(function(n, i){
    return '<div class="linhaEtiqueta"><span class="bolinha" style="background:' + CORES[i] + '"></span>' +
      '<input id="grupoNome' + i + '" value="' + esc(n) + '" maxlength="30"></div>';
  }).join('');
  document.getElementById('camposSubs2').innerHTML = nomesSubs2().map(function(n, i){
    return '<div class="linhaEtiqueta"><span class="bolinha" style="background:#b0bec5"></span>' +
      '<input id="subNome' + i + '" value="' + esc(n) + '" maxlength="30"></div>';
  }).join('');
  document.getElementById('modalEtiquetas2').style.display = 'flex';
}
function fecharEtiquetas2(){ document.getElementById('modalEtiquetas2').style.display = 'none'; }
function salvarEtiquetas2(){
  const grupos = CORES.map(function(_, i){
    return document.getElementById('grupoNome' + i).value.trim() || ('Grupo ' + (i + 1));
  });
  const subs = CORES.map(function(_, i){
    return document.getElementById('subNome' + i).value.trim() || ('Sub ' + (i + 1));
  });
  localStorage.setItem('nomesGrupos2', JSON.stringify(grupos));
  localStorage.setItem('nomesSubs2', JSON.stringify(subs));
  fecharEtiquetas2();
  montarFiltro2();
  montarSelects2();
  carregarLista();
  alert('Etiquetas 2 salvas!');
}
async function carregarLista(){
  const lista = await (await fetch('/api/conversas')).json();
  const nomes = nomesEtiquetas();
  const mapa = etiquetasConversas();
  const mapa2 = etiquetas2Conversas();
  const filtro = document.getElementById('filtro').value || 'todas';
  const filtroG = document.getElementById('filtroGrupo2').value || 'todos';
  const filtroS = document.getElementById('filtroSub2').value || 'todas';
  const filtrada = lista.filter(function(c){
    if(filtro === 'sem' && mapa[c.telefone] !== undefined) return false;
    if(filtro !== 'todas' && filtro !== 'sem' && mapa[c.telefone] !== Number(filtro)) return false;
    const e2 = mapa2[c.telefone];
    if(filtroG === 'sem' && e2) return false;
    if(filtroG !== 'todos' && filtroG !== 'sem' && (!e2 || e2.grupo !== Number(filtroG))) return false;
    if(filtroS === 'sem' && e2 && e2.sub !== undefined) return false;
    if(filtroS !== 'todas' && filtroS !== 'sem' && (!e2 || e2.sub !== Number(filtroS))) return false;
    return true;
  });
  document.getElementById('lista').innerHTML = filtrada.map(function(c){
    const idx = mapa[c.telefone];
    const selo = idx !== undefined
      ? '<br><span class="etiqueta" style="background:' + CORES[idx] + '">' + esc(nomes[idx]) + '</span>' : '';
    const e2 = mapa2[c.telefone];
    const selo2 = e2
      ? (idx !== undefined ? '' : '<br>') + '<span class="etiqueta" style="background:' + CORES[e2.grupo] + '">' +
        esc(nomesGrupos2()[e2.grupo]) + (e2.sub !== undefined ? ' › ' + esc(nomesSubs2()[e2.sub]) : '') + '</span>' : '';
    return '<div class="item" onclick="abrir(\\'' + c.telefone + '\\')">' +
      '<div class="nome">' + esc(c.nome) + '</div>' +
      '<div class="ultima">' + (c.ultima ? esc(c.ultima.texto) : '') + '</div>' + selo + selo2 + '</div>';
  }).join('') || '<div class="item">Nenhuma conversa aqui</div>';
}
function conteudoBalao(m){
  if(m.midiaId && m.tipo === 'audio') return '<audio controls src="/api/midia/' + m.midiaId + '"></audio>';
  if(m.midiaId && (m.tipo === 'image' || m.tipo === 'sticker')) return '<img src="/api/midia/' + m.midiaId + '">' + esc(m.texto);
  if(m.midiaId && m.tipo === 'video') return '<video controls src="/api/midia/' + m.midiaId + '"></video>' + esc(m.texto);
  if(m.midiaId && m.tipo === 'document') return '<a href="/api/midia/' + m.midiaId + '" target="_blank">' + esc(m.texto) + '</a>';
  return esc(m.texto);
}
let assinaturaAtual = '';
async function abrir(tel){
  atual = tel;
  document.getElementById('telefone').value = tel;
  const c = await (await fetch('/api/conversas/' + tel)).json();
  document.getElementById('titulo').textContent = c.nome + ' (' + c.telefone + ')';
  const assinatura = tel + ':' + c.mensagens.length + ':' + (c.mensagens[c.mensagens.length - 1]?.ts || 0);
  if(assinatura !== assinaturaAtual){
    assinaturaAtual = assinatura;
    document.getElementById('msgs').innerHTML = c.mensagens.map(function(m){
      return '<div class="balao ' + m.de + '">' + conteudoBalao(m) + '</div>';
    }).join('');
    const box = document.getElementById('msgs');
    box.scrollTop = box.scrollHeight;
  }
  montarSelectConversa();
}
async function enviar(){
  const telefone = document.getElementById('telefone').value.trim();
  const texto = document.getElementById('texto').value.trim();
  if(!telefone || !texto) return alert('Preenche número e mensagem');
  const r = await fetch('/api/enviar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:telefone,texto:texto})});
  const d = await r.json();
  if(d.erro) return alert(d.erro);
  document.getElementById('texto').value = '';
  abrir(telefone); carregarLista();
}
async function enviarModelo(){
  const telefone = document.getElementById('telefone').value.trim();
  const modelo = document.getElementById('modelo').value.trim();
  if(!telefone || !modelo) return alert('Preenche número e nome do modelo');
  const r = await fetch('/api/modelo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:telefone,modelo:modelo})});
  const d = await r.json();
  if(d.erro) return alert(d.erro);
  abrir(telefone); carregarLista();
}
async function enviarArquivo(input){
  const arq = input.files[0];
  input.value = '';
  if(!arq) return;
  const telefone = document.getElementById('telefone').value.trim();
  if(!telefone) return alert('Abre uma conversa ou digita o número primeiro');
  const legenda = document.getElementById('texto').value.trim();
  if(!confirm('Enviar "' + arq.name + '" pra ' + telefone + '?' + (legenda ? '\\nLegenda: ' + legenda : ''))) return;
  const btn = document.getElementById('btnAnexar');
  btn.disabled = true;
  btn.textContent = 'Enviando...';
  try{
    const url = '/api/arquivo?telefone=' + encodeURIComponent(telefone) +
      '&nome=' + encodeURIComponent(arq.name) +
      '&legenda=' + encodeURIComponent(legenda);
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': arq.type || 'application/octet-stream' },
      body: arq
    });
    const d = await r.json();
    if(d.erro) alert(d.erro);
    else {
      document.getElementById('texto').value = '';
      abrir(telefone); carregarLista();
    }
  }catch(e){ alert(e.message); }
  btn.disabled = false;
  btn.textContent = '📎 Anexar';
}
let gravador = null;
let pedacos = [];
let fluxoMic = null;
let inicioGravacao = 0;
let relogio = null;
async function alternarGravacao(){
  const btn = document.getElementById('btnGravar');
  if(gravador && gravador.state === 'recording'){
    gravador.stop();
    return;
  }
  const telefone = document.getElementById('telefone').value.trim();
  if(!telefone) return alert('Abre uma conversa ou digita o número primeiro');
  try{
    fluxoMic = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
  }catch(e){
    return alert('Não consegui usar o microfone. Libera a permissão no navegador e tenta de novo.');
  }
  pedacos = [];
  try{
    if(window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')){
      gravador = new MediaRecorder(fluxoMic, { mimeType: 'audio/ogg;codecs=opus', audioBitsPerSecond: 24000 });
    }else if(window.OpusMediaRecorder){
      gravador = new OpusMediaRecorder(fluxoMic, { mimeType: 'audio/ogg', audioBitsPerSecond: 24000 }, {
        encoderWorkerFactory: function(){
          return new Worker('/encoderWorker.js');
        },
        OggOpusEncoderWasmPath: '/OggOpusEncoder.wasm'
      });
    }else{
      fluxoMic.getTracks().forEach(function(t){ t.stop(); });
      return alert('Seu navegador não gravou no formato do WhatsApp. Tenta no Chrome ou no Firefox.');
    }
  }catch(e){
    fluxoMic.getTracks().forEach(function(t){ t.stop(); });
    return alert('Erro ao começar a gravar: ' + e.message);
  }
  gravador.ondataavailable = function(e){ if(e.data && e.data.size) pedacos.push(e.data); };
  gravador.onstop = async function(){
    clearInterval(relogio);
    btn.classList.remove('gravando');
    btn.textContent = '🎤 Gravar áudio';
    fluxoMic.getTracks().forEach(function(t){ t.stop(); });
    const blob = new Blob(pedacos, { type: 'audio/ogg' });
    if(!blob.size) return alert('Áudio vazio, tenta gravar de novo');
    if(!confirm('Enviar esse áudio pra ' + telefone + '?')) return;
    btn.disabled = true;
    btn.textContent = 'Enviando áudio...';
    try{
      const r = await fetch('/api/audio?telefone=' + encodeURIComponent(telefone), {
        method: 'POST',
        headers: { 'Content-Type': 'audio/ogg' },
        body: blob
      });
      const d = await r.json();
      if(d.erro) alert(d.erro);
      else { abrir(telefone); carregarLista(); }
    }catch(e){ alert(e.message); }
    btn.disabled = false;
    btn.textContent = '🎤 Gravar áudio';
  };
  gravador.start();
  inicioGravacao = Date.now();
  btn.classList.add('gravando');
  btn.textContent = '⏹ Parar (0s)';
  relogio = setInterval(function(){
    const seg = Math.floor((Date.now() - inicioGravacao) / 1000);
    btn.textContent = '⏹ Parar (' + seg + 's)';
    if(seg >= 120) gravador.stop();
  }, 500);
}
async function montarDestino(){
  const nomes = nomesEtiquetas();
  const mapa = etiquetasConversas();
  const lista = await (await fetch('/api/conversas')).json();
  const sel = document.getElementById('destinoDisparo');
  const valor = sel.value || 'manual';
  sel.innerHTML = '<option value="manual">Números colados / lista salva</option>' +
    nomes.map(function(n, i){
      const qtd = lista.filter(function(c){ return mapa[c.telefone] === i; }).length;
      return '<option value="' + i + '">🏷️ ' + esc(n) + ' (' + qtd + ' conversas)</option>';
    }).join('');
  sel.value = valor;
  mudouDestino();
}
function mudouDestino(){
  const destino = document.getElementById('destinoDisparo').value;
  const manual = destino === 'manual';
  document.getElementById('parteManual').style.display = manual ? '' : 'none';
  document.getElementById('avisoDestino').textContent = manual
    ? 'Usa os números colados abaixo ou uma lista salva.'
    : 'Vai disparar só pra quem tá com a etiqueta "' + nomesEtiquetas()[Number(destino)] + '" na conversa. Os números colados são ignorados.';
}
function abrirDisparo(){
  document.getElementById('modal').style.display = 'flex';
  atualizarSelectListas();
  montarDestino();
}
function fecharDisparo(){ document.getElementById('modal').style.display = 'none'; }
function lerArquivo(input){
  const arq = input.files[0];
  if(!arq) return;
  const leitor = new FileReader();
  leitor.onload = function(){
    const achados = String(leitor.result).match(/\\d[\\d\\s()\\-]{8,}\\d/g) || [];
    document.getElementById('numeros').value = achados.join('\\n');
    document.getElementById('progresso').textContent = achados.length + ' números encontrados no arquivo.';
  };
  leitor.readAsText(arq);
}
function pegarListas(){
  try{ return JSON.parse(localStorage.getItem('listasDisparo') || '{}'); }catch(e){ return {}; }
}
function gravarListas(l){ localStorage.setItem('listasDisparo', JSON.stringify(l)); }
function atualizarSelectListas(){
  const listas = pegarListas();
  const nomes = Object.keys(listas);
  document.getElementById('listasSalvas').innerHTML = nomes.length
    ? nomes.map(function(n){ return '<option value="' + esc(n) + '">' + esc(n) + ' (' + listas[n].numeros.split('\\n').filter(Boolean).length + ' números)</option>'; }).join('')
    : '<option value="">Nenhuma lista salva</option>';
}
function salvarLista(){
  const nome = document.getElementById('nomeLista').value.trim();
  const numeros = document.getElementById('numeros').value.trim();
  if(!nome) return alert('Dá um nome pra lista');
  if(!numeros) return alert('Cola os números primeiro');
  const listas = pegarListas();
  if(listas[nome] && !confirm('Já existe uma lista com esse nome. Substituir?')) return;
  listas[nome] = { numeros: numeros, modelo: document.getElementById('modeloDisparo').value.trim() };
  gravarListas(listas);
  atualizarSelectListas();
  document.getElementById('listasSalvas').value = nome;
  document.getElementById('progresso').textContent = '💾 Lista "' + nome + '" salva.';
}
function carregarListaSalva(){
  const nome = document.getElementById('listasSalvas').value;
  if(!nome) return alert('Escolhe uma lista');
  const lista = pegarListas()[nome];
  if(!lista) return;
  document.getElementById('numeros').value = lista.numeros;
  if(lista.modelo) document.getElementById('modeloDisparo').value = lista.modelo;
  document.getElementById('nomeLista').value = nome;
  document.getElementById('progresso').textContent = '📋 Lista "' + nome + '" carregada.';
}
function apagarListaSalva(){
  const nome = document.getElementById('listasSalvas').value;
  if(!nome) return alert('Escolhe uma lista');
  if(!confirm('Apagar a lista "' + nome + '"?')) return;
  const listas = pegarListas();
  delete listas[nome];
  gravarListas(listas);
  atualizarSelectListas();
}
function limparNumero(n){
  let d = n.replace(/\\D/g,'');
  if(d.length === 10 || d.length === 11) d = '55' + d;
  return d;
}
const esperar = ms => new Promise(r => setTimeout(r, ms));
async function disparar(){
  const modelo = document.getElementById('modeloDisparo').value.trim();
  if(!modelo) return alert('Escreve o nome do modelo');
  const destino = document.getElementById('destinoDisparo').value;
  let numeros = [];
  let paraQuem = '';
  if(destino === 'manual'){
    numeros = [...new Set(document.getElementById('numeros').value.split('\\n').map(limparNumero).filter(n => n.length >= 12 && n.length <= 13))];
    paraQuem = numeros.length + ' números';
    if(!numeros.length) return alert('Cola pelo menos um número válido');
  }else{
    const idx = Number(destino);
    const mapa = etiquetasConversas();
    const lista = await (await fetch('/api/conversas')).json();
    numeros = lista.filter(function(c){ return mapa[c.telefone] === idx; }).map(function(c){ return c.telefone; });
    paraQuem = numeros.length + ' conversas da etiqueta "' + nomesEtiquetas()[idx] + '"';
    if(!numeros.length) return alert('Ninguém tá com essa etiqueta ainda. Abre uma conversa e etiqueta ela primeiro.');
  }
  if(!confirm('Disparar o modelo "' + modelo + '" pra ' + paraQuem + '?')) return;
  const btn = document.getElementById('btnDisparar');
  const prog = document.getElementById('progresso');
  btn.disabled = true;
  document.getElementById('barraFundo').style.display = 'block';
  let ok = 0; const falhas = [];
  for(let i = 0; i < numeros.length; i++){
    prog.textContent = 'Enviando ' + (i + 1) + ' de ' + numeros.length + '... (' + ok + ' enviados)';
    document.getElementById('barra').style.width = ((i + 1) / numeros.length * 100) + '%';
    try{
      const r = await fetch('/api/modelo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:numeros[i],modelo:modelo})});
      const d = await r.json();
      if(d.erro) falhas.push(numeros[i] + ': ' + d.erro); else ok++;
    }catch(e){ falhas.push(numeros[i] + ': ' + e.message); }
    if(i < numeros.length - 1) await esperar(1000);
  }
  prog.textContent = '✅ Terminou: ' + ok + ' de ' + numeros.length + ' enviados.' +
    (falhas.length ? '\\n\\n❌ Falharam ' + falhas.length + ':\\n' + falhas.slice(0,10).join('\\n') : '');
  btn.disabled = false;
  carregarLista();
  montarDestino();
}
montarFiltro();
montarFiltro2();
async function carregarModelos(){
  try{
    const r = await fetch('/api/modelos');
    const lista = await r.json();
    if(!r.ok || lista.erro) throw new Error(lista.erro || 'erro ao buscar modelos');
    const opcoes = lista.length
      ? '<option value="">Escolhe o modelo</option>' + lista.map(function(m){
          return '<option value="' + esc(m.nome) + '" title="' + esc(m.texto) + '">' + esc(m.nome) + '</option>';
        }).join('')
      : '<option value="">Nenhum modelo aprovado</option>';
    document.getElementById('modelo').innerHTML = opcoes;
    document.getElementById('modeloDisparo').innerHTML = opcoes;
  }catch(e){
    const erro = '<option value="">Erro: ' + esc(e.message) + '</option>';
    document.getElementById('modelo').innerHTML = erro;
    document.getElementById('modeloDisparo').innerHTML = erro;
  }
}
carregarModelos();
carregarLista();
setInterval(function(){ carregarLista(); if(atual) abrir(atual); }, 3000);
</script></body></html>`));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('servidor de memória rodando na porta', PORT));
