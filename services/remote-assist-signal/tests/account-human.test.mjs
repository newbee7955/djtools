import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyWidget, humanOptions } from '../src/account/human.ts'
test('widget can only mint proofs for the configured hostname and matching action',async()=>{
 const options=humanOptions({ACCOUNT_HUMAN_SITEKEY:'test-public',ACCOUNT_HUMAN_SECRET:'test-secret',ACCOUNT_HUMAN_HOST:'accounts.example.test'})
 const check=(response,status=200)=>verifyWidget(options,'register','fake-widget-response','127.0.0.1',async (url,req)=>{
   assert.equal(url,'https://challenges.cloudflare.com/turnstile/v0/siteverify')
   assert.equal(req.redirect,'error')
   assert.equal(new URLSearchParams(req.body).get('secret'),'test-secret')
   return new Response(JSON.stringify(response),{status})
 })
 const good={success:true,hostname:'accounts.example.test',action:'doujiao_register'}
 assert.equal(await check(good),true)
 assert.equal(await check({...good,action:'doujiao_login'}),false)
 assert.equal(await check({...good,hostname:'other.invalid'}),false)
 assert.equal(await check({...good,success:false}),false)
 assert.equal(await check(good,503),false)
 assert.equal(humanOptions({}),undefined)
 assert.throws(()=>humanOptions({ACCOUNT_HUMAN_SECRET:'partial'}))
})
