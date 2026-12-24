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
<title>WhatsApp</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"Segoe UI",Helvetica,Arial,sans-serif;background:linear-gradient(#00a884 0 127px,#eae6df 127px);height:100vh;color:#111b21}
#app{display:flex;height:calc(100vh - 38px);margin:19px auto;max-width:1600px;background:#fff;box-shadow:0 6px 18px rgba(0,0,0,.15)}
#lado{width:30%;min-width:300px;max-width:450px;border-right:1px solid #e9edef;display:flex;flex-direction:column;background:#fff}
.topo{height:59px;background:#f0f2f5;display:flex;align-items:center;gap:14px;padding:10px 16px;flex-shrink:0}
.avatar{width:40px;height:40px;border-radius:50%;background:#00a884;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:17px;flex-shrink:0}
.topo .nome{font-size:16px;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.topo .sub{font-size:13px;color:#667781}
.icone{color:#54656f;font-size:21px;cursor:pointer;background:none;border:0}
#busca{padding:8px 12px;border-bottom:1px solid #e9edef}
#busca div{background:#f0f2f5;border-radius:8px;display:flex;align-items:center;padding:0 14px;gap:24px}
#busca input{border:0;background:none;outline:0;height:35px;flex:1;font-size:15px}
#lista{flex:1;overflow-y:auto}
.item{display:flex;gap:13px;padding:10px 14px;cursor:pointer;align-items:center}
.item:hover{background:#f5f6f6}.item.ativo{background:#f0f2f5}
.item .avatar{width:49px;height:49px;font-size:20px}
.item .meio{flex:1;min-width:0;border-bottom:1px solid #e9edef;padding-bottom:12px}
.item .linha{display:flex;justify-content:space-between;align-items:center}
.item .nome{font-size:17px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.item .hora{font-size:12px;color:#667781}
.item .previa{font-size:14px;color:#667781;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}
.vazio{padding:30px;text-align:center;color:#667781;font-size:14px}
#chat{flex:1;display:flex;flex-direction:column;background:#efeae2;min-width:0}
#msgs{flex:1;overflow-y:auto;padding:20px 8%;background-image:radial-gradient(rgba(0,0,0,.045) 1px,transparent 1px);background-size:18px 18px}
.balao{max-width:65%;width:fit-content;padding:6px 8px 5px 9px;border-radius:7.5px;margin:3px 0;box-shadow:0 1px .5px rgba(11,20,26,.13);font-size:14.5px;line-height:19px;position:relative;word-wrap:break-word}
.cliente{background:#fff;margin-right:auto;border-top-left-radius:0}
.eu{background:#d9fdd3;margin-left:auto;border-top-right-radius:0}
.meta{float:right;font-size:11px;color:#667781;margin:8px 0 0 10px}
.ticks{color:#53bdeb;font-weight:bold;letter-spacing:-3px}
#bemvindo{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#f0f2f5;border-bottom:6px solid #25d366;text-align:center;padding:30px}
#bemvindo h1{font-weight:300;font-size:32px;color:#41525d;margin:18px 0 14px}
#bemvindo p{color:#667781;font-size:14px;line-height:20px;max-width:520px}
#rodape{background:#f0f2f5;padding:10px 16px;display:flex;align-items:center;gap:12px}
#texto{flex:1;border:0;border-radius:8px;padding:12px 16px;font-size:15px;outline:0}
#enviar{width:46px;height:46px;border-radius:50%;border:0;background:#00a884;color:#fff;font-size:19px;cursor:pointer;flex-shrink:0}
#voltar{display:none}
@media(max-width:800px){
#app{margin:0;height:100vh}body{background:#fff}
#lado{width:100%;max-width:none}
#chat{display:none;position:fixed;inset:0;z-index:5}
#chat.aberto{display:flex}#voltar{display:block}
#msgs{padding:16px 5%}.balao{max-width:85%}
}
</style></head><body>
<div id="app">
  <div id="lado">
    <div class="topo">
      <div class="avatar">G</div><div class="nome">Guaraci</div>
      <button class="icone" title="Nova conversa" onclick="novaConversa()">💬</button>
      <button class="icone" title="Enviar modelo" onclick="enviarModelo()">⋮</button>
    </div>
    <div id="busca"><div><span style="color:#54656f">🔍</span><input id="filtro" placeholder="Pesquisar ou começar uma nova conversa" oninput="carregarLista()"></div></div>
    <div id="lista"></div>
  </div>
  <div id="chat">
    <div id="bemvindo">
      <div style="font-size:90px">💬</div>
      <h1>WhatsApp Web</h1>
      <p>Envie e receba mensagens sem precisar manter o celular conectado.<br>Selecione uma conversa ao lado para começar.</p>
    </div>
    <div id="conversa" style="display:none;flex-direction:column;flex:1;min-height:0">
      <div class="topo">
        <button class="icone" id="voltar" onclick="fecharChat()">←</button>
        <div class="avatar" id="chatAvatar">?</div>
        <div style="flex:1;min-width:0"><div class="nome" id="chatNome"></div><div class="sub" id="chatSub"></div></div>
        <span class="icone">🔍</span><span class="icone">⋮</span>
      </div>
      <div id="msgs"></div>
      <div id="rodape">
        <span class="icone">😊</span><span class="icone">📎</span>
        <input id="texto" placeholder="Digite uma mensagem" onkeydown="if(event.key==='Enter')enviar()">
        <button id="enviar" onclick="enviar()">➤</button>
      </div>
    </div>
  </div>
</div>
<script>
let atual='', dadosLista=[];
const cores=['#00a884','#7c4dff','#e91e63','#ff9800','#2196f3','#009688','#795548','#607d8b'];
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
function cor(t){let n=0;for(const c of t)n+=c.charCodeAt(0);return cores[n%cores.length]}
function hora(ts){return new Date(ts).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'})}
async function carregarLista(){
  dadosLista=await (await fetch('/api/conversas')).json();
  const f=document.getElementById('filtro').value.toLowerCase();
  const lista=dadosLista.filter(c=>c.nome.toLowerCase().includes(f)||c.telefone.includes(f));
  document.getElementById('lista').innerHTML=lista.map(c=>
    '<div class="item '+(c.telefone===atual?'ativo':'')+'" onclick="abrir(\\''+c.telefone+'\\')">'+
    '<div class="avatar" style="background:'+cor(c.telefone)+'">'+esc(c.nome[0].toUpperCase())+'</div>'+
    '<div class="meio"><div class="linha"><span class="nome">'+esc(c.nome)+'</span>'+
    '<span class="hora">'+(c.ultima?hora(c.ultima.ts):'')+'</span></div>'+
    '<div class="previa">'+(c.ultima?(c.ultima.de==='eu'?'<span class="ticks">✓✓</span> ':'')+esc(c.ultima.texto):'')+'</div></div></div>'
  ).join('')||'<div class="vazio">Nenhuma conversa ainda.<br>Mande um oi do seu celular pro número da loja.</div>';
}
async function abrir(tel){
  atual=tel;
  const c=await (await fetch('/api/conversas/'+tel)).json();
  document.getElementById('bemvindo').style.display='none';
  const conv=document.getElementById('conversa');
  conv.style.display='flex';
  document.getElementById('chat').classList.add('aberto');
  document.getElementById('chatNome').textContent=c.nome;
  document.getElementById('chatSub').textContent='+' + c.telefone;
  const av=document.getElementById('chatAvatar');
  av.textContent=c.nome[0].toUpperCase(); av.style.background=cor(c.telefone);
  document.getElementById('msgs').innerHTML=c.mensagens.map(m=>
    '<div class="balao '+m.de+'">'+esc(m.texto)+
    '<span class="meta">'+hora(m.ts)+(m.de==='eu'?' <span class="ticks">✓✓</span>':'')+'</span></div>'
  ).join('');
  const box=document.getElementById('msgs'); box.scrollTop=box.scrollHeight;
  carregarLista();
}
function fecharChat(){document.getElementById('chat').classList.remove('aberto')}
function novaConversa(){
  const tel=prompt('Número com DDI e DDD, só números. Ex: 5511999999999');
  if(tel) abrir(tel.replace(/\\D/g,''));
}
async function enviar(){
  const texto=document.getElementById('texto').value.trim();
  if(!atual||!texto)return;
  document.getElementById('texto').value='';
  const r=await fetch('/api/enviar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:atual,texto})});
  const d=await r.json();
  if(d.erro)alert(d.erro);
  abrir(atual);
}
async function enviarModelo(){
  const tel=atual||prompt('Número com DDI e DDD, só números');
  if(!tel)return;
  const modelo=prompt('Nome exato do modelo aprovado');
  if(!modelo)return;
  const r=await fetch('/api/modelo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({telefone:tel.replace(/\\D/g,''),modelo:modelo.trim()})});
  const d=await r.json();
  if(d.erro)alert(d.erro); else abrir(tel.replace(/\\D/g,''));
}
carregarLista();
setInterval(()=>{carregarLista(); if(atual)abrir(atual)},4000);
</script></body></html>`));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('servidor de memória rodando na porta', PORT));
