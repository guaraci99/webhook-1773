const express = require('express');
const app = express();
app.use(express.json());

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;

const conversas = new Map();

function pegarConversa(telefone, nome) {
  if (!conversas.has(telefone)) {
    conversas.set(telefone, { telefone, nome: nome || telefone, mensagens: [] });
  }
  const c = conversas.get(telefone);
  if (nome) c.nome = nome;
  return c;
}

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('webhook verificado');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  res.sendStatus(200);
  try {
    console.log('webhook recebido');
    const value = req.body.entry?.[0]?.changes?.[0]?.value;
    if (!value) return;
    const contatos = value.contacts || [];
    const mensagens = value.messages || [];
    for (const msg of mensagens) {
      const contato = contatos.find(c => c.wa_id === msg.from);
      const conversa = pegarConversa(msg.from, contato?.profile?.name);
      let texto = '';
      if (msg.type === 'text') texto = msg.text.body;
      else if (msg.type === 'image') texto = '[imagem]';
      else if (msg.type === 'audio') texto = '[áudio]';
      else if (msg.type === 'video') texto = '[vídeo]';
      else if (msg.type === 'document') texto = '[documento]';
      else if (msg.type === 'sticker') texto = '[figurinha]';
      else if (msg.type === 'location') texto = '[localização]';
      else if (msg.type === 'button') texto = msg.button.text;
      else if (msg.type === 'interactive') texto = msg.interactive.button_reply?.title || msg.interactive.list_reply?.title || '[resposta]';
      else texto = '[' + msg.type + ']';
      conversa.mensagens.push({ de: 'cliente', texto, ts: Date.now() });
      console.log('mensagem de', msg.from, texto);
    }
  } catch (e) {
    console.log('erro no webhook', e.message);
  }
});

app.get('/api/conversas', (req, res) => {
  const lista = [...conversas.values()].map(c => ({
    telefone: c.telefone,
    nome: c.nome,
    ultima: c.mensagens.length ? c.mensagens[c.mensagens.length - 1] : null,
    total: c.mensagens.length
  }));
  lista.sort((a, b) => (b.ultima?.ts || 0) - (a.ultima?.ts || 0));
  res.json(lista);
});

app.get('/api/conversas/:telefone', (req, res) => {
  const c = conversas.get(req.params.telefone);
  if (!c) return res.json({ telefone: req.params.telefone, nome: req.params.telefone, mensagens: [] });
  res.json(c);
});

async function enviarWhats(payload) {
  const r = await fetch('https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + WHATSAPP_TOKEN,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const dados = await r.json();
  if (!r.ok) throw new Error(dados.error?.message || 'erro ao enviar');
  return dados;
}

app.post('/api/enviar', async (req, res) => {
  try {
    const { telefone, texto } = req.body;
    await enviarWhats({
      messaging_product: 'whatsapp',
      to: telefone,
      type: 'text',
      text: { body: texto }
    });
    pegarConversa(telefone).mensagens.push({ de: 'eu', texto, ts: Date.now() });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

app.post('/api/modelo', async (req, res) => {
  try {
    const { telefone, modelo } = req.body;
    await enviarWhats({
      messaging_product: 'whatsapp',
      to: telefone,
      type: 'template',
      template: { name: modelo, language: { code: 'pt_BR' } }
    });
    pegarConversa(telefone).mensagens.push({ de: 'eu', texto: '[modelo: ' + modelo + ']', ts: Date.now() });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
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
input{padding:10px;border:1px solid #ccc;border-radius:6px}
#texto{flex:1;min-width:160px}
button{padding:10px 16px;border:0;border-radius:6px;background:#25d366;color:#fff;cursor:pointer}
#topo{padding:12px;border-bottom:1px solid #ddd;font-weight:bold}
@media(max-width:700px){#lista{width:140px}}
</style></head><body>
<div id="lista"></div>
<div id="chat">
<div id="topo">Selecione uma conversa ou digite um número abaixo</div>
<div id="msgs"></div>
<div id="rodape">
<input id="telefone" placeholder="5511999999999" style="width:150px">
<input id="texto" placeholder="Digite a mensagem">
<button onclick="enviar()">Enviar</button>
<input id="modelo" placeholder="nome do modelo" style="width:140px">
<button onclick="enviarModelo()">Enviar modelo</button>
</div></div>
<script>
let atual = '';
async function carregarLista(){
  const r = await fetch('/api/conversas');
  const lista = await r.json();
  document.getElementById('lista').innerHTML = lista.map(function(c){
    return '<div class="item" onclick="abrir(\\'' + c.telefone + '\\')">' +
      '<div class="nome">' + c.nome + '</div>' +
      '<div class="ultima">' + (c.ultima ? c.ultima.texto : '') + '</div></div>';
  }).join('') || '<div class="item">Nenhuma conversa ainda</div>';
}
async function abrir(tel){
  atual = tel;
  document.getElementById('telefone').value = tel;
  const r = await fetch('/api/conversas/' + tel);
  const c = await r.json();
  document.getElementById('topo').textContent = c.nome + ' (' + c.telefone + ')';
  document.getElementById('msgs').innerHTML = c.mensagens.map(function(m){
    return '<div class="balao ' + m.de + '">' + m.texto + '</div>';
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
carregarLista();
setInterval(function(){ carregarLista(); if(atual) abrir(atual); }, 3000);
</script></body></html>`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('servidor de memória rodando na porta', PORT));
