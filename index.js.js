const express = require('express');
const app = express();
app.use(express.json());

// Guarda os tempos de conversa
const conversas = {};

app.get('/webhook', (req, res) => {
  if (req.query['hub.verify_token'] === "meu_token_secreto_1773") {
    return res.send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

app.post('/webhook', (req, res) => {
  res.sendStatus(200);

  // Pega a mensagem
  const entry = req.body.entry[0];
  if (!entry || !entry.changes) return;

  const mensagem = entry.changes[0].value.messages?.[0];
  if (!mensagem) return;

  const contato = mensagem.from;
  const agora = Date.now();

  // Inicia o timer se não existir
  if (!conversas[contato]) {
    conversas[contato] = { inicio: agora };
  }

  // Verifica se passou 24h
  const tempoRestante = 24 * 60 * 60 * 1000 - (agora - conversas[contato].inicio);
  if (tempoRestante <= 0) {
    console.log(`Conversa com ${contato} expirou!`);
    // Fecha a conversa ou faz algo aqui
    delete conversas[contato];
  } else if (tempoRestante <= 2 * 60 * 60 * 1000 && !conversas[contato].alerta) {
    console.log(`🚨 2 horas restantes para ${contato}`);
    conversas[contato].alerta = true;
  }

  // Mostra o tempo restante
  const horas = Math.floor(tempoRestante / (60 * 60 * 1000));
  const minutos = Math.floor((tempoRestante % (60 * 60 * 1000)) / (60 * 1000));
  const segundos = Math.floor((tempoRestante % (60 * 1000)) / 1000);
  console.log(`Tempo restante para ${contato}: ${horas.toString().padStart(2, '0')}:${minutos.toString().padStart(2, '0')}:${segundos.toString().padStart(2, '0')}`);
});

app.listen(3000, () => console.log("Rodando"));
