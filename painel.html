const express=require('express');const axios=require('axios');const path=require('path');const app=express();app.use(express.json());
const VERIFY_TOKEN=process.env.VERIFY_TOKEN;const WHATSAPP_TOKEN=process.env.WHATSAPP_TOKEN;const PHONE_NUMBER_ID=process.env.PHONE_NUMBER_ID;
let conversas={};
app.get('/',(req,res)=>res.sendFile(path.join(__dirname,'painel.html')));
app.get('/webhook',(req,res)=>{if(req.query['hub.mode']==='subscribe'&&req.query['hub.verify_token']===VERIFY_TOKEN)return res.status(200).send(req.query['hub.challenge']);res.sendStatus(403);});
app.post('/webhook',(req,res)=>{try{const v=req.body.entry?.[0]?.changes?.[0]?.value;const m=v?.messages?.[0];if(m){const de=m.from;const nome=v.contacts?.[0]?.profile?.name||de;const texto=m.text?.body||'[midia]';if(!conversas[de])conversas[de]={nome,mensagens:[]};conversas[de].nome=nome;conversas[de].mensagens.push({de:'cliente',texto,hora:Date.now()});}}catch(e){}res.sendStatus(200);});
app.get('/conversas',(req,res)=>res.json(conversas));app.get('/api/conversas',(req,res)=>res.json(conversas));
async function enviar(req,res){const{para,texto}=req.body;try{await axios.post(`https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`,{messaging_product:'whatsapp',to:para,type:'text',text:{body:texto}},{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}});if(!conversas[para])conversas[para]={nome:para,mensagens:[]};conversas[para].mensagens.push({de:'eu',texto,hora:Date.now()});res.json({ok:true});}catch(e){res.status(500).json({ok:false});}}
app.post('/enviar',enviar);app.post('/api/enviar',enviar);
async function enviarTemplate(req,res){const{para}=req.body;try{await axios.post(`https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`,{messaging_product:'whatsapp',to:para,type:'template',template:{name:'hello_world',language:{code:'en_US'}}},{headers:{Authorization:`Bearer ${WHATSAPP_TOKEN}`}});if(!conversas[para])conversas[para]={nome:para,mensagens:[]};conversas[para].mensagens.push({de:'eu',texto:'[modelo hello_world enviado]',hora:Date.now()});res.json({ok:true});}catch(e){console.log(e.response?.data||e.message);res.status(500).json({ok:false,erro:e.response?.data});}}
app.post('/enviar-template',enviarTemplate);app.post('/api/enviar-template',enviarTemplate);
app.listen(process.env.PORT||3000,()=>console.log('rodando'));
