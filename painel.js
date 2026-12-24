const express = require('express');
const axios = require('axios');
const path = require('path');
const { Pool } = require('pg');
const { spawn } = require('child_process');
const ffmpeg = require('ffmpeg-static');

const app = express();
app.use(express.json({ limit: '5mb' }));

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;

const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function criarTabelas() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS contatos (
      numero TEXT PRIMARY KEY,
      nome TEXT,
      etiqueta TEXT DEFAULT '',
      origem TEXT DEFAULT '',
      aceita BOOLEAN DEFAULT false
    );
    CREATE TABLE IF NOT EXISTS mensagens (
      id SERIAL PRIMARY KEY,
      numero TEXT REFERENCES contatos(numero),
      de TEXT,
      texto TEXT,
      hora BIGINT
    );
  `);
  console.log('banco pronto');
}
criarTabelas().catch(e => console.log('erro no banco', e.message));

function limparNumero(n) {
  let d = String(n || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = d.slice(1);
  if (d.length === 10 || d.length === 11) d = '55' + d;
  return d;
}

async function salvarContato(numero, nome, etiqueta, origem, aceita) {
  etiqueta = etiqueta || '';
  origem = origem || '';
  aceita = aceita || false;
  await db.query(
    `INSERT INTO contatos (numero, nome, etiqueta, origem, aceita)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (numero) DO UPDATE SET
       nome = COALESCE(NULLIF(EXCLUDED.nome,''), contatos.nome),
       etiqueta = CASE WHEN EXCLUDED.etiqueta <> '' THEN EXCLUDED.etiqueta ELSE contatos.etiqueta END,
       aceita = contatos.aceita OR EXCLUDED.aceita`,
    [numero, nome || numero, etiqueta, origem, aceita]
  );
}

async function salvarMensagem(numero, de, texto) {
  await salvarContato(numero, numero);
  await db.query(
    'INSERT INTO mensagens (numero, de, texto, hora) VALUES ($1,$2,$3,$4)',
    [numero, de, texto, Date.now()]
  );
}

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'painel.html')));

app.get('/webhook', (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' &&
      req.query['hub.verify_token'] === VERIFY_TOKEN)
    return res.status(200).send(req.query['hub.challenge']);
  res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  console.log('webhook recebido:', JSON.stringify(req.body).slice(0, 300));
  try {
    const v = req.body.entry[0].changes[0].value;
    const m = v.messages && v.messages[0];
    if (!m) return;
    const de = m.from;
    const nome = (v.contacts && v.contacts[0].profile.name) || de;
    let texto = '[midia recebida]';
    if (m.text) texto = m.text.body;
    else if (m.type === 'audio') texto = '[audio recebido]';
    else if (m.type === 'image') texto = '[imagem recebida]';
    await salvarContato(de, nome, '', 'whatsapp', true);
    await salvarMensagem(de, 'cliente', texto);
    console.log('mensagem salva de', de);
  } catch (e) { console.log('erro no webhook', e.message); }
});

async function listarConversas(req, res) {
  try {
    const contatos = await db.query('SELECT * FROM contatos');
    const msgs = await db.query('SELECT * FROM mensagens ORDER BY hora');
    const conversas = {};
    for (const c of contatos.rows)
      conversas[c.numero] = { nome: c.nome, etiqueta: c.etiqueta, mensagens: [] };
    for (const m of msgs.rows)
      if (conversas[m.numero])
        conversas[m.numero].mensagens.push({ de: m.de, texto: m.texto, hora: Number(m.hora) });
    res.json(conversas);
  } catch (e) { res.status(500).json({ erro: e.message }); }
}
app.get('/conversas', listarConversas);
app.get('/api/conversas', listarConversas);

app.post('/contatos/importar', async (req, res) => {
  const lista = req.body.contatos || [];
  let novos = 0, repetidos = 0, invalidos = 0;
  for (const c of lista) {
    const numero = limparNumero(c.telefone);
    if (numero.length < 12 || numero.length > 13) { invalidos++; continue; }
    const existe = await db.query('SELECT 1 FROM contatos WHERE numero=$1', [numero]);
    const aceita = String(c.aceita || '').toLowerCase().startsWith('s');
    await salvarContato(numero, c.nome, c.etiqueta || '', 'excel', aceita);
    if (existe.rowCount) repetidos++; else novos++;
  }
  res.json({ ok: true, novos: novos, repetidos: repetidos, invalidos: invalidos });
});

const PAGINA_IMPORTAR = `
<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<title>Importar contatos</title>
<style>
body{font-family:Arial;max-width:640px;margin:60px auto;padding:20px;color:#222}
button{background:#00a884;color:#fff;border:0;padding:14px 26px;border-radius:24px;font-size:16px;cursor:pointer;font-weight:700}
#resultado{margin-top:24px;font-size:17px;line-height:1.7}
</style>
</head>
<body>
<h1>Importar contatos do Excel</h1>
<p>Escolha o arquivo CSV que voce salvou. Ele precisa ter as colunas Nome e Telefone.</p>
<p><input type="file" id="arquivo" accept=".csv"></p>
<button onclick="importar()">Importar</button>
<div id="resultado"></div>
<script>
async function importar() {
  const arq = document.getElementById('arquivo').files[0];
  if (!arq) { alert('Escolha o arquivo primeiro.'); return; }
  const texto = await arq.text();
  const linhas = texto.split(/\\r?\\n/).filter(l => l.trim());
  const sep = linhas[0].includes(';') ? ';' : ',';
  const cab = linhas[0].split(sep).map(c => c.trim().toLowerCase()
    .normalize('NFD').replace(/[\\u0300-\\u036f]/g, ''));
  const iNome = cab.findIndex(c => c.includes('nome'));
  const iTel = cab.findIndex(c => c.includes('telefone') || c.includes('celular') || c.includes('numero'));
  const iEti = cab.findIndex(c => c.includes('etiqueta'));
  const iAce = cab.findIndex(c => c.includes('aceita'));
  if (iNome < 0 || iTel < 0) { alert('Nao achei as colunas Nome e Telefone.'); return; }
  const contatos = linhas.slice(1).map(l => {
    const p = l.split(sep).map(x => x.trim().replace(/^"|"$/g, ''));
    return {
      nome: p[iNome],
      telefone: p[iTel],
      etiqueta: iEti >= 0 ? p[iEti] : '',
      aceita: iAce >= 0 ? p[iAce] : ''
    };
  });
  document.getElementById('resultado').textContent =
    'Importando ' + contatos.length + ' contatos...';
  const r = await fetch('/contatos/importar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contatos: contatos })
  });
  const d = await r.json();
  document.getElementById('resultado').innerHTML =
    'Pronto!<br>Novos: <b>' + d.novos + '</b>' +
    '<br>Repetidos juntados: <b>' + d.repetidos + '</b>' +
    '<br>Telefone invalido: <b>' + d.invalidos + '</b>' +
    '<br><br><a href="/">Voltar pro painel</a>';
}
</script>
</body>
</html>
`;

app.get('/importar', (req, res) => res.send(PAGINA_IMPORTAR));

async function enviarTexto(req, res) {
  const para = req.body.para;
  const texto = req.body.texto;
  try {
    await axios.post(
      'https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages',
      { messaging_product: 'whatsapp', to: para, type: 'text', text: { body: texto } },
      { headers: { Authorization: 'Bearer ' + WHATSAPP_TOKEN } });
    await salvarMensagem(para, 'eu', texto);
    res.json({ ok: true });
  } catch (e) {
    console.log('erro ao enviar', e.response ? JSON.stringify(e.response.data) : e.message);
    res.status(500).json({ ok: false });
  }
}
app.post('/enviar', enviarTexto);
app.post('/api/enviar', enviarTexto);

async function enviarTemplate(req, res) {
  const para = req.body.para;
  const modelo = req.body.modelo || 'hello_world';
  const idioma = req.body.idioma || 'en_US';
  try {
    await axios.post(
      'https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages',
      { messaging_product: 'whatsapp', to: para, type: 'template',
        template: { name: modelo, language: { code: idioma } } },
      { headers: { Authorization: 'Bearer ' + WHATSAPP_TOKEN } });
    await salvarMensagem(para, 'eu', '[modelo ' + modelo + ' enviado]');
    res.json({ ok: true });
  } catch (e) {
    console.log('erro no modelo', e.response ? JSON.stringify(e.response.data) : e.message);
    res.status(500).json({ ok: false });
  }
}
app.post('/enviar-template', enviarTemplate);
app.post('/api/enviar-template', enviarTemplate);

function converterAudio(buffer) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-i', 'pipe:0', '-vn', '-c:a', 'libopus',
      '-ac', '1', '-b:a', '32k', '-f', 'ogg', 'pipe:1']);
    const pedacos = [];
    p.stdout.on('data', d => pedacos.push(d));
    p.on('error', reject);
    p.on('close', code => {
      if (code === 0) resolve(Buffer.concat(pedacos));
      else reject(new Error('ffmpeg falhou'));
    });
    p.stdin.end(buffer);
  });
}

app.post('/enviar-audio',
  express.raw({ type: () => true, limit: '16mb' }),
  async (req, res) => {
    const para = req.query.para;
    try {
      const ogg = await converterAudio(req.body);
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', 'audio/ogg; codecs=opus');
      form.append('file', new Blob([ogg], { type: 'audio/ogg; codecs=opus' }), 'audio.ogg');
      const up = await axios.post(
        'https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/media', form,
        { headers: { Authorization: 'Bearer ' + WHATSAPP_TOKEN } });
      await axios.post(
        'https://graph.facebook.com/v21.0/' + PHONE_NUMBER_ID + '/messages',
        { messaging_product: 'whatsapp', to: para, type: 'audio',
          audio: { id: up.data.id, voice: true } },
        { headers: { Authorization: 'Bearer ' + WHATSAPP_TOKEN } });
      await salvarMensagem(para, 'eu', '[audio enviado]');
      res.json({ ok: true });
    } catch (e) {
      console.log('erro no audio', e.response ? JSON.stringify(e.response.data) : e.message);
      res.status(500).json({ ok: false });
    }
  });

app.listen(process.env.PORT || 3000, () => console.log('rodando'));
