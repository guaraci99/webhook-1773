const express = require('express');
const app = express();
app.use(express.json());
app.get('/webhook', (req, res) => {
  if (req.query['hub.verify_token'] === "meu_token_secreto_1773") {
    return res.send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});
app.post('/webhook', (req, res) => {
  res.sendStatus(200);
  console.log(req.body);
});
app.listen(3000, () => console.log("Rodando"));