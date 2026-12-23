const express = require('express');
const axios = require('axios');
const path = require('path');
const app = express();
app.use(express.json());

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;

let conversas = {};

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'painel.html'));
});

// Verificacao do webhook (Meta)
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('Webhook verificado!');
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// Recebe mensagens
app.post('/webhook', (req, res) => {
  try {
    const entry
