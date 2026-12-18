import test from 'node:test';
import assert from 'node:assert/strict';
import {onRequestPost} from '../pages-backend/functions/api/recognize-daily.js';
import {signToken} from '../pages-backend/functions/_lib/shared.js';
const env={DB:{prepare(){return {bind(){return {first:async()=>({count:1}),all:async()=>({results:[]})}}}}},TOKEN_SECRET:'test-only',DOUBAO_API_KEY:'test-d',QWEN_API_KEY:'test-q'};
const token=await signToken({sub:'sample',exp:Date.now()/1000+90,scope:'recognize',ver:'1'},env.TOKEN_SECRET);
const sheet={east:['005'],west:[],count:1,returns:['005 1A 23:45:00'],extra:[],out:[],marks:[],warnings:[],moves:[],changes:[]};
function run(mode,auth=true){
 const request=new Request('https://example.org/api/recognize-daily',{method:'POST',headers:auth?{Authorization:'Bearer '+token}:{},body:JSON.stringify({mode,image:'data:image/jpeg;base64,YQ=='})});
 return onRequestPost({request,env}).then(r=>r.json());
}
test('未授权不能识别',async()=>assert.rejects(run('smart',false),{status:401}));
for(const [mode,fail,expected] of [['smart',false,2],['fast',false,1],['smart',true,2]]){
 test(mode+' 复核服务异常 '+fail,async t=>{
   let count=0;
   t.mock.method(globalThis,'fetch',async (url,args)=>{
     count++;
     if(fail&&args.headers.Authorization==='Bearer test-q')return new Response('error',{status:503});
     return Response.json({choices:[{message:{content:JSON.stringify(sheet)}}]});
   });
   const r=await run(mode);assert.equal(count,expected);assert.deepEqual(r.sheet,sheet);
   assert.deepEqual(r.review,mode==='smart'&&!fail?sheet:null);
 });
}
for(const mode of ['fast','smart','both']){
 test('豆包429 '+mode,async t=>{
   let calls=0,charges=0;
   t.mock.method(env.DB,'prepare',sql=>({bind(){return {first:async()=>{if(sql.includes('daily_usage'))charges++;return {count:1}},all:async()=>({results:[]})}}}));
   t.mock.method(globalThis,'fetch',async (url,args)=>{
     calls++;
     if(mode==='both'||args.headers.Authorization==='Bearer test-d')return new Response('{}',{status:429});
     return Response.json({choices:[{message:{content:JSON.stringify(sheet)}}]});
   });
   if(mode==='smart'){
     const r=await run(mode);
     assert.equal(r.provider,'qwen');assert.equal(r.review,null);
     assert.match(r.sheet.warnings[0],/仅使用千问/);assert.equal(charges,2);
   }else{
     await assert.rejects(run(mode==='both'?'smart':mode),{status:429});
     assert.equal(charges,0);
   }
   assert.equal(calls,mode==='fast'?1:2);
 });
}
