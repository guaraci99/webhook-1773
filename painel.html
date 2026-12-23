const express = require('express');
const axios = require('axios');
const app = express();
app.use(express.json());

let conversas = {}; // salva em memória

// Mostra a tela
app.get('/', (req, res) => {
  res.sendFile(__dirname + '/painel.html');
});

// Webhook recebe mensagem e salva
app.post('/webhook', (req, res) => {
  try {
    const msg = req.body.entry[0].changes[0].value.messages[0];
    const de = msg.from;
    const texto = msg.text.body;
    if (!conversas[de]) conversas[de] = [];
    conversas[de].push({ de: 'cliente', texto });
    console.log("De:", de, "Mensagem:", texto);
  } catch(e) {}
  res.sendStatus(200);
});

// Painel busca as conversas
app.get('/conversas', (req, res) => {
  res.json(conversas);
});

// Você envia resposta
app.post('/enviar', async (req, res) => {
  const { para, texto } = req.body;
  await axios.post(
    `https://graph.facebook.com/v21.0/${process.env.PHONE_NUMBER_ID}/messages`,
    { messaging_product: "whatsapp", to: para, type: "text", text: { body: texto } },
    { headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` } }
  );
  if (!conversas[para]) conversas[para] = [];
  conversas[para].push({ de: 'voce', texto });
  res.sendStatus(200);
});

app.listen(10000, () => console.log("Painel rodando"));
