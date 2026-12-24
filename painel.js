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
    ALTER TABLE contatos ADD COLUMN IF NOT EXISTS etapa TEXT DEFAULT 'Novo';
    ALTER TABLE contatos ADD COLUMN IF NOT EXISTS valor NUMERIC DEFAULT 0;
    ALTER TABLE contatos ADD COLUMN IF NOT EXISTS imovel TEXT DEFAULT '';
    ALTER TABLE contatos ADD COLUMN IF NOT EXISTS proximo_contato DATE;
    ALTER TABLE contatos ADD COLUMN IF NOT EXISTS observacoes TEXT DEFAULT '';
    ALTER TABLE contatos ADD COLUMN IF NOT EXISTS atualizado_em TIMESTAMP DEFAULT NOW();
    CREATE TABLE IF NOT EXISTS tarefas (
      id SERIAL PRIMARY KEY,
      numero TEXT REFERENCES contatos(numero),
      texto TEXT,
      data DATE,
      feita BOOLEAN DEFAULT false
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
  } catch (e) { console.log(e.message); }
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

app.get('/contatos', async (req, res) => {
  const busca = '%' + (req.query.busca || '') + '%';
  const r = await db.query(
    'SELECT * FROM contatos WHERE nome ILIKE $1 OR numero LIKE $1 ORDER BY nome LIMIT 100',
    [busca]);
  res.json(r.rows);
});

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

app.get('/crm/dados', async (req, res) => {
  const busca = '%' + (req.query.busca || '') + '%';
  const contatos = await db.query(
    'SELECT * FROM contatos WHERE nome ILIKE $1 OR numero LIKE $1 ORDER BY atualizado_em DESC LIMIT 1000',
    [busca]);
  const tarefas = await db.query(
    `SELECT t.*, c.nome FROM tarefas t JOIN contatos c ON c.numero = t.numero
     WHERE t.feita = false ORDER BY t.data NULLS LAST LIMIT 100`);
  const resumo = await db.query(
    `SELECT etapa, COUNT(*)::int AS qtd, COALESCE(SUM(valor),0) AS total
     FROM contatos GROUP BY etapa`);
  res.json({ contatos: contatos.rows, tarefas: tarefas.rows, resumo: resumo.rows });
});

app.post('/crm/atualizar', async (req, res) => {
  const b = req.body;
  await db.query(
    `UPDATE contatos SET etapa=$2, valor=$3, imovel=$4, proximo_contato=$5,
       observacoes=$6, etiqueta=$7, atualizado_em=NOW() WHERE numero=$1`,
    [b.numero, b.etapa, b.valor || 0, b.imovel || '', b.proximo_contato || null,
     b.observacoes || '', b.etiqueta || '']);
  res.json({ ok: true });
});

app.post('/crm/tarefa', async (req, res) => {
  const b = req.body;
  await db.query('INSERT INTO tarefas (numero, texto, data) VALUES ($1,$2,$3)',
    [b.numero, b.texto, b.data || null]);
  res.json({ ok: true });
});

app.post('/crm/tarefa/feita', async (req, res) => {
  await db.query('UPDATE tarefas SET feita=true WHERE id=$1', [req.body.id]);
  res.json({ ok: true });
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

const PAGINA_CRM = `
<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CRM</title>
<style>
body{font-family:Arial;margin:0;background:#f0f2f5;color:#222}
header{background:#008069;color:#fff;padding:14px 20px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header h1{font-size:20px;margin:0}
header a{color:#fff}
#busca{padding:9px 14px;border:0;border-radius:20px;width:260px;font-size:15px}
#resumo{display:flex;gap:10px;padding:14px 20px;flex-wrap:wrap}
.caixa{background:#fff;border-radius:10px;padding:10px 16px;box-shadow:0 1px 2px rgba(0,0,0,.12)}
.caixa b{font-size:20px;display:block}
#tarefas{padding:0 20px}
.tarefa{background:#fff8e1;border-left:4px solid #f0b429;border-radius:6px;padding:8px 12px;margin:6px 0}
.tarefa button{float:right;border:0;background:#00a884;color:#fff;border-radius:14px;padding:4px 12px;cursor:pointer}
#funil{display:flex;gap:12px;padding:16px 20px;overflow-x:auto;align-items:flex-start}
.coluna{background:#e9edef;border-radius:10px;min-width:250px;width:250px;padding:10px}
.coluna h2{font-size:15px;margin:4px 2px 10px}
.cartao{background:#fff;border-radius:8px;padding:10px;margin-bottom:8px;box-shadow:0 1px 2px rgba(0,0,0,.15)}
.nome{font-weight:700}
.tel{color:#667781;font-size:13px}
.etiq{display:inline-block;background:#d9fdd3;border-radius:10px;padding:1px 8px;font-size:12px;margin:4px 0}
.cartao select,.cartao input{width:100%;margin-top:6px;padding:6px;border:1px solid #ccc;border-radius:6px;box-sizing:border-box}
.botoes{display:flex;gap:6px;margin-top:8px}
.botoes button{flex:1;border:0;border-radius:16px;padding:7px;cursor:pointer;background:#e9edef}
.botoes .zap{background:#00a884;color:#fff;font-weight:700}
.vencido{color:#c0392b;font-weight:700;font-size:13px}
</style>
</head>
<body>
<header>
  <h1>CRM</h1>
  <input id="busca" placeholder="Buscar nome ou telefone" oninput="carregar()">
  <a href="/">Conversas</a>
  <a href="/importar">Importar</a>
</header>
<div id="resumo"></div>
<div id="tarefas"></div>
<div id="funil"></div>
<script>
const ETAPAS = ['Novo','Conversando','Visita marcada','Proposta','Fechado','Perdido'];
let contatos = [];

async function carregar() {
  const b = document.getElementById('busca').value;
  const resp = await fetch('/crm/dados?busca=' + encodeURIComponent(b));
  const d = await resp.json();
  contatos = d.contatos;

  document.getElementById('resumo').innerHTML = ETAPAS.map(e => {
    const r = d.resumo.find(x => x.etapa === e) || { qtd: 0, total: 0 };
    let html = '<div class="caixa"><b>' + r.qtd + '</b>' + e;
    if (Number(r.total) > 0)
      html += '<br>R$ ' + Number(r.total).toLocaleString('pt-BR');
    return html + '</div>';
  }).join('');

  if (d.tarefas.length) {
    document.getElementById('tarefas').innerHTML =
      '<h3>Tarefas pendentes</h3>' + d.tarefas.map(t => {
        let data = '';
        if (t.data) {
          const vencida = new Date(t.data) < new Date();
          data = ' <span class="' + (vencida ? 'vencido' : '') + '">' +
            new Date(t.data).toLocaleDateString('pt-BR') + '</span>';
        }
        return '<div class="tarefa">' +
          '<button onclick="feita(' + t.id + ')">Feita</button>' +
          '<b>' + t.nome + '</b>: ' + t.texto + data + '</div>';
      }).join('');
  } else {
    document.getElementById('tarefas').innerHTML = '';
  }

  const hoje = new Date().toISOString().slice(0, 10);
  document.getElementById('funil').innerHTML = ETAPAS.map(e => {
    const lista = contatos.filter(c => (c.etapa || 'Novo') === e);
    let html = '<div class="coluna"><h2>' + e + ' (' + lista.length + ')</h2>';
    html += lista.slice(0, 50).map(c => cartao(c, e, hoje)).join('');
    if (lista.length > 50)
      html += '<p>Mostrando 50 de ' + lista.length + '. Use a busca.</p>';
    return html + '</div>';
  }).join('');
}

function cartao(c, etapa, hoje) {
  const vencido = c.proximo_contato && c.proximo_contato.slice(0, 10) < hoje;
  const dataProx = c.proximo_contato ? c.proximo_contato.slice(0, 10) : '';
  let html = '<div class="cartao">';
  html += '<div class="nome">' + c.nome + '</div>';
  html += '<div class="tel">+' + c.numero + '</div>';
  if (c.etiqueta) html += '<span class="etiq">' + c.etiqueta + '</span>';
  if (vencido) html += '<div class="vencido">Contato atrasado</div>';
  html += '<select data-numero="' + c.numero + '" data-campo="etapa" onchange="mudar(this)">';
  html += ETAPAS.map(x =>
    '<option' + (x === etapa ? ' selected' : '') + '>' + x + '</option>').join('');
  html += '</select>';
  html += '<input placeholder="Imovel de interesse" value="' + (c.imovel || '') +
    '" data-numero="' + c.numero + '" data-campo="imovel" onchange="mudar(this)">';
  html += '<input type="number" placeholder="Valor" value="' + (c.valor || '') +
    '" data-numero="' + c.numero + '" data-campo="valor" onchange="mudar(this)">';
  html += '<input type="date" value="' + dataProx +
    '" data-numero="' + c.numero + '" data-campo="proximo_contato" onchange="mudar(this)">';
  html += '<div class="botoes">';
  html += '<button class="zap" onclick="location.href=\\'/\\'">Conversar</button>';
  html += '<button data-numero="' + c.numero + '" onclick="novaTarefa(this)">+ Tarefa</button>';
  html += '</div></div>';
  return html;
}

async function mudar(el) {
  const numero = el.dataset.numero;
  const campo = el.dataset.campo;
  const c = contatos.find(x => x.numero === numero);
  c[campo] = el.value;
  await fetch('/crm/atualizar', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      numero: numero,
      etapa: c.etapa || 'Novo',
      valor: c.valor || 0,
      imovel: c.imovel || '',
      proximo_contato: c.proximo_contato || null,
      observacoes: c.observacoes || '',
      etiqueta: c.etiqueta || ''
    })
  });
  if (campo === 'etapa') carregar();
}

async function novaTarefa(el) {
  const numero = el.dataset.numero;
  const texto = prompt('Qual a tarefa? Ex: ligar, mandar fotos, confirmar visita');
  if (!texto) return;
  const data = prompt('Pra que dia? Formato 2026-12-30. Deixe vazio se nao tiver.');
  await fetch('/crm/tarefa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ numero: numero, texto: texto, data: data || null })
  });
  carregar();
}

async function feita(id) {
  await fetch('/crm/tarefa/feita', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: id })
  });
  carregar();
}

carregar();
</script>
</body>
</html>
`;

app.get('/importar', (req, res) => res.send(PAGINA_IMPORTAR));
app.get('/crm', (req, res) => res.send(PAGINA_CRM));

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
    console.log(e.response ? e.response.data : e.message);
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
    console.log(e.response ? e.response.data : e.message);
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
      console.log(e.response ? e.response.data : e.message);
      res.status(500).json({ ok: false });
    }
  });

app.listen(process.env.PORT || 3000, () => console.log('rodando'));
