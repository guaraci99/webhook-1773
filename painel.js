const express = require('express');
const app = express();
app.use(express.json());

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const conversas = new Map();

function pegarConversa(telefone, nome) {
  if (!conversas.has(telefone)) conversas.set(telefone, { telefone, nome: nome || telefone, mensagens: [] });
  const c = conversas.get(telefone);
  if (nome) c.nome = nome;
  return c;
}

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
      if (msg.type === 'text') texto = msg.text.body;
      if (msg.type === 'image') texto = '📷 Foto';
      if (msg.type === 'audio') texto = '🎤 Áudio';
      if (msg.type === 'video') texto = '🎥 Vídeo';
      if (msg.type === 'document') texto = '📄 Documento';
      if (msg.type === 'sticker') texto = 'Figurinha';
      if (msg.type === 'location') texto = '📍 Localização';
      if (msg.type === 'button') texto = msg.button.text;
      if (msg.type === 'interactive') texto = msg.interactive.button_reply?.title || msg.interactive.list_reply?.title || texto;
      conversa.mensagens.push({ de: 'cliente', texto, ts: Date.now() });
      console.log('mensagem de', msg.from, texto);
    }
  } catch (e) { console.log('erro no webhook', e.message); }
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

app.get('/', (req, res) => res.send(`<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Painel 1773</title>
<style>
body{font-family:Arial,sans-serif;margin:0;display:flex;height:100vh}
#lista{width:320px;border-right:1px solid #ddd;overflow:auto}
#chat{flex:1;display:flex;flex-direction:column}
.item{padding:12px;border-bottom:1px solid #eee;cursor:pointer}
.item:hover{background:#f5f5f5}
.nome{font-weight:bold}
.ultima{color:#666;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#msgs{flex:1;overflow:auto;padding:16px;background:#ece5dd}
.balao{max-width:70%;padding:8px 12px;border-radius:8px;margin:6px 0;clear:both}
.cliente{background:#fff;float:left}
.eu{background:#dcf8c6;float:right}
#rodape{display:flex;gap:8px;padding:10px;border-top:1px solid #ddd;flex-wrap:wrap}
input,textarea{padding:10px;border:1px solid #ccc;border-radius:6px;font-family:Arial}
#texto{flex:1;min-width:160px}
button{padding:10px 16px;border:0;border-radius:6px;background:#25d366;color:#fff;cursor:pointer}
#topo{padding:12px;border-bottom:1px solid #ddd;font-weight:bold;display:flex;justify-content:space-between;align-items:center;gap:10px}
#btnDisparo{background:#128c7e}
#modal{display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:10;align-items:center;justify-content:center}
#caixa{background:#fff;border-radius:10px;padding:22px;width:min(520px,92vw);max-height:92vh;overflow:auto}
#caixa h2{margin:0 0 6px}
#caixa p{color:#666;font-size:14px;margin:0 0 14px}
#caixa label{display:block;font-weight:bold;font-size:14px;margin:14px 0 6px}
#numeros{width:100%;height:150px;box-sizing:border-box}
#modeloDisparo{width:100%;box-sizing:border-box}
#progresso{margin-top:14px;font-size:14px;white-space:pre-wrap}
#barraFundo{display:none;height:12px;background:#eee;border-radius:6px;margin-top:10px;overflow:hidden}
#barra{height:100%;width:0;background:#25d366;transition:width .3s}
.botoes{display:flex;gap:10px;margin-top:18px}
.botoes button{flex:1}
#btnFechar{background:#999}
button:disabled{opacity:.5;cursor:default}
@media(max-width:700px){#lista{width:140px}}
</style></head><body>
<div id="lista"></div>
<div id="chat">
<div id="topo"><span id="titulo">Selecione uma conversa ou digite um número abaixo</span>
<button id="btnDisparo" onclick="abrirDisparo()">📣 Disparo</button></div>
<div id="msgs"></div>
<div id="rodape">
<input id="telefone" placeholder="5511999999999" style="width:150px">
<input id="texto" placeholder="Digite a mensagem">
<button onclick="enviar()">Enviar</button>
<input id="modelo" placeholder="nome do modelo" style="width:140px">
<button onclick="enviarModelo()">Enviar modelo</button>
</div></div>

<div id="modal">
<div id="caixa">
<h2>📣 Disparo em massa</h2>
<p>Envia um modelo aprovado pra vários números, um por um, com 1 segundo de pausa entre cada.</p>
<label>Nome exato do modelo aprovado</label>
<input id="modeloDisparo" placeholder="ex: promo_julho">
<label>Números, um por linha (pode colar da planilha)</label>
<textarea id="numeros" placeholder="11999999999&#10;5511988888888&#10;21977777777"></textarea>
<label>Ou escolher arquivo CSV da planilha</label>
<input type="file" id="arquivo" accept=".csv,.txt" onchange="lerArquivo(this)">
<div id="barraFundo"><div id="barra"></div></div>
<div id="progresso"></div>
<div class="botoes">
<button id="btnFechar" onclick="fecharDisparo()">Fechar</button>
<button id="btnDisparar" onclick="disparar()">Disparar</button>
</div>
</div></div>

<script>
let atual = '';
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
async function carregarLista(){
  const lista = await (await fetch('/api/conversas')).json();
  document.getElementById('lista').innerHTML = lista.map(function(c){
    return '<div class="item" onclick="abrir(\\'' + c.telefone + '\\')">' +
      '<div class="nome">' + esc(c.nome) + '</div>' +
      '<div class="ultima">' + (c.ultima ? esc(c.ultima.texto) : '') + '</div></div>';
  }).join('') || '<div class="item">Nenhuma conversa ainda</div>';
}
async function abrir(tel){
  atual = tel;
  document.getElementById('telefone').value = tel;
  const c = await (await fetch('/api/conversas/' + tel)).json();
  document.getElementById('titulo').textContent = c.nome + ' (' + c.telefone + ')';
  document.getElementById('msgs').innerHTML = c.mensagens.map(function(m){
    return '<div class="balao ' + m.de + '">' + esc(m.texto) + '</div>';
  }).join('');
  const box = document.getElementById('msgs');
  box.scrollTop = box.scrollHeight;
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
function abrirDisparo(){ document.getElementById('modal').style.display = 'flex'; }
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
function limparNumero(n){
  let d = n.replace(/\\D/g,'');
  if(d.length === 10 || d.length === 11) d = '55' + d;
  return d;
}
const esperar = ms => new Promise(r => setTimeout(r, ms));
async function disparar(){
  const modelo = document.getElementById('modeloDisparo').value.trim();
  const linhas = document.getElementById('numeros').value.split('\\n');
  const numeros = [...new Set(linhas.map(limparNumero).filter(n => n.length >= 12 && n.length <= 13))];
  if(!modelo) return alert('Escreve o nome do modelo');
  if(!numeros.length) return alert('Cola pelo menos um número válido');
  if(!confirm('Disparar o modelo "' + modelo + '" pra ' + numeros.length + ' números?')) return;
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
}
carregarLista();
setInterval(function(){ carregarLista(); if(atual) abrir(atual); }, 3000);
</script></body></html>`));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('servidor de memória rodando na porta', PORT));
