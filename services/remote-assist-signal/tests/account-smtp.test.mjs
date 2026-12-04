import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import tls from 'node:tls'
import { readFileSync } from 'node:fs'
import { configuredAccounts } from '../src/account/http.ts'

async function mailbox(t,secureContext){
 let data='',secure=false,dataMode=false
 const server=net.createServer(sock=>{
   const attach=(s,encrypted)=>{
    s.on('error',()=>{})
    let buf=''
    const receive=b=>{
     buf+=b.toString()
     while(buf.includes('\r\n')){
      const n=buf.indexOf('\r\n'),line=buf.slice(0,n);buf=buf.slice(n+2)
      if(dataMode){if(line==='.'){dataMode=false;s.write('250 queued\r\n')}else data+=line+'\n';continue}
      if(/^EHLO /.test(line))s.write(!encrypted&&secureContext?'250-localhost\r\n250 STARTTLS\r\n':'250 localhost\r\n')
      else if(line==='STARTTLS'&&secureContext){s.removeListener('data',receive);s.write('220 Ready\r\n',()=>attach(new tls.TLSSocket(s,{isServer:true,secureContext}),true));return}
      else if(/^MAIL |^RCPT /.test(line)&&encrypted)s.write('250 OK\r\n')
      else if(line==='DATA'&&encrypted){secure=true;dataMode=true;s.write('354 End with dot\r\n')}
      else if(line==='QUIT')s.end('221 Bye\r\n')
      else s.write('502 unsupported\r\n')
     }
    }
    s.on('data',receive)
   }
   attach(sock,false);sock.write('220 localhost test ESMTP\r\n')
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close())
 const svc=configuredAccounts({ACCOUNT_ENABLED:'1',ACCOUNT_SECRET:'local-test-'.repeat(4),ACCOUNT_SMTP_HOST:'127.0.0.1',ACCOUNT_SMTP_PORT:String(server.address().port),ACCOUNT_SMTP_FROM:'no-reply@example.invalid'})
 t.after(()=>svc.options.db.end())
 return {send:()=>svc.options.sendCode('test@example.invalid','register','123456'),read:()=>({data,secure})}
}
test('SMTP refuses to send a registration code over plaintext',async t=>{
 const m=await mailbox(t,null);await assert.rejects(m.send());assert.deepEqual(m.read(),{data:'',secure:false})
})
test('configured SMTP sender delivers a verification message through an actual loopback STARTTLS handshake',{
 skip:!process.env.ACCOUNT_TEST_SMTP_KEY||!process.env.ACCOUNT_TEST_SMTP_CERT||!process.env.NODE_EXTRA_CA_CERTS
},async t=>{
 const m=await mailbox(t,tls.createSecureContext({key:readFileSync(process.env.ACCOUNT_TEST_SMTP_KEY),cert:readFileSync(process.env.ACCOUNT_TEST_SMTP_CERT)}))
 await m.send()
 assert.equal(m.read().secure,true);assert.match(m.read().data,/To: test@example.invalid/);assert.match(m.read().data,/From: no-reply@example.invalid/)
 assert.match(m.read().data,/Subject:/)
})
