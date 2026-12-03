// Copyright (C) 2026 Weekend Web. GPL-3.0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { TransferService, MAX_BYTES, LEGACY_MAX_BYTES, CHUNK_BYTES, CAPACITY, DAILY_EGRESS, boundedBody, storageFor, safeError } from '../worker/service.js';
import worker from '../worker/index.js';
import { presignR2 } from '../worker/sigv4.js';
import { encryptBlob, decryptBlob, randomTempKey, createChunkedEncryptContext, createChunkedDecryptContext } from '../frontend/assets/crypto.js';
import * as upstream from '../upstream/crypto.js';
class MemoryStorage {
  rows = new Map(); queue = Promise.resolve();
  async get(k) { return structuredClone(this.rows.get(k)); }
  async put(k,v) { this.rows.set(k, structuredClone(v)); }
  async delete(k) { this.rows.delete(k); }
  async list({prefix,limit=Infinity}) { return new Map([...this.rows].filter(([k])=>k.startsWith(prefix)).slice(0,limit)); }
  async setAlarm(time) { this.alarm = time; }
  transaction(fn) { const next = this.queue.then(()=>fn(this)); this.queue=next.catch(()=>{}); return next; }
}
function fixture() {
  const storage = new MemoryStorage(), objects = new Map(); let failDelete = false;
  const bucket = { put: async(k,v)=>objects.set(k,v.slice()), get:async k=>({body:objects.get(k)}), delete:async k=>{if(failDelete) throw Error('offline'); objects.delete(k);} };
  const env = { STORAGE_MODE:'local', LOCAL_BUCKET:bucket, UPLOADS_ENABLED:'true' };
  const service = new TransferService({storage},env);
  const request = (path,method='GET',body,owner) => service.fetch(new Request('https://test'+path,{method,body,headers:{'X-Client-Hash':'test',...(owner?{Authorization:`Bearer ${owner}`}:{})}}));
  return {storage,objects,env,service,request,setFailDelete:v=>{failDelete=v;}};
}
const plain = new TextEncoder().encode('Weekend Send — private bytes\0\xff');
async function upload(f,password='') {
  const key=randomTempKey(), cipher=await encryptBlob(plain,password,key);
  const created=await f.request('/api/transfers','POST',JSON.stringify({size:cipher.length,ttl:3600}));
  assert.equal(created.status,201); const t=await created.json();
  const put=await f.request(`/api/transfers/${t.id}/data`,'PUT',cipher,t.owner); assert.equal(put.status,200);
  return {...t,key,cipher};
}
test('RSv1 interoperability with exact upstream; wrong password, key, tampering, truncation rejected',async()=>{
  const key=randomTempKey(); assert.match(key,/^[a-f0-9]{32}$/);
  const ours=await encryptBlob(plain,'correct',key);
  assert.deepEqual(await upstream.decryptBlob(ours,'correct',key),plain);
  const theirs=await upstream.encryptBlob(plain,'correct',key);
  assert.deepEqual(await decryptBlob(theirs,'correct',key),plain);
  await assert.rejects(decryptBlob(ours,'wrong',key));
  await assert.rejects(decryptBlob(ours,'correct',randomTempKey()));
  const altered=ours.slice(); altered[altered.length-1]^=1;
  await assert.rejects(decryptBlob(altered,'correct',key));
  await assert.rejects(decryptBlob(ours.slice(0,-1),'correct',key));
  assert.notDeepEqual(ours,theirs);
});
test('complete transfer, one-use upload and sender-only deletion',async()=>{
  const f=fixture(),t=await upload(f,'secret');
  assert.equal((await f.request(`/api/transfers/${t.id}`)).status,200);
  const download=await f.request(`/api/transfers/${t.id}/data`);
  assert.deepEqual(await decryptBlob(new Uint8Array(await download.arrayBuffer()),'secret',t.key),plain);
  assert.equal((await f.request(`/api/transfers/${t.id}/data`,'PUT',t.cipher,t.owner)).status,409);
  assert.equal((await f.request(`/api/transfers/${t.id}`,'DELETE')).status,403);
  assert.equal((await f.request(`/api/transfers/${t.id}`,'DELETE',undefined,t.owner)).status,200);
  assert.equal((await f.request(`/api/transfers/${t.id}`)).status,410);
  assert.equal(f.objects.size,0); assert.equal((await f.storage.get('stats')).bytes,0);
});
test('expired transfers deny metadata and bytes before physical cleanup; failures retain quota and retry',async()=>{
  const f=fixture(),t=await upload(f),row=await f.storage.get(`t:${t.id}`);
  row.deadline=Date.now()-1; row.expires=row.deadline; await f.storage.put(`t:${t.id}`,row);
  assert.equal((await f.request(`/api/transfers/${t.id}`)).status,410);
  assert.equal((await f.request(`/api/transfers/${t.id}/data`)).status,410);
  f.setFailDelete(true); await f.service.cleanup(); assert.equal(f.objects.size,1);
  assert.ok((await f.storage.get('stats')).bytes>0);
  f.setFailDelete(false); await f.service.alarm(); assert.equal(f.objects.size,0);
  assert.equal((await f.storage.get('stats')).bytes,0);
});
test('abandoned reservations expire and cleanup releases quota',async()=>{
  const f=fixture(); const r=await f.request('/api/transfers','POST',JSON.stringify({size:100,ttl:3600})); const {id}=await r.json();
  const row=await f.storage.get(`t:${id}`); row.deadline=0; await f.storage.put(`t:${id}`,row);
  await f.service.cleanup(); assert.equal((await f.storage.get('stats')).count,0);
});
test('upload limits, invalid expiry, authorization, pending privacy and length validation',async()=>{
  const f=fixture();
  for(const input of [{size:MAX_BYTES+53,ttl:3600},{size:100,ttl:999}]) assert.equal((await f.request('/api/transfers','POST',JSON.stringify(input))).status,400);
  const t=await(await f.request('/api/transfers','POST',JSON.stringify({size:100,ttl:3600}))).json();
  assert.equal((await f.request(`/api/transfers/${t.id}`)).status,410);
  assert.equal((await f.request(`/api/transfers/${t.id}/data`,'PUT',new Uint8Array(100))).status,403);
  assert.equal((await f.request(`/api/transfers/${t.id}/data`,'PUT',new Uint8Array(101),t.owner)).status,413);
  assert.equal(f.objects.size,0); assert.equal((await f.storage.get('stats')).count,0);
});
test('bounded chunked bodies cannot bypass limits without Content-Length',async()=>{
  const body=new ReadableStream({start(c){c.enqueue(new Uint8Array(60));c.enqueue(new Uint8Array(60));c.close();}});
  await assert.rejects(boundedBody(new Request('https://test',{method:'PUT',body,duplex:'half'}),100),{status:413});
});
test('concurrent reservations respect global capacity and per-IP upload rate',async()=>{
  const f=fixture(); await f.storage.put('stats',{bytes:CAPACITY-100,count:0});
  const results=await Promise.all(Array.from({length:101},()=>f.request('/api/transfers','POST',JSON.stringify({size:100,ttl:3600}))));
  assert.equal(results.filter(r=>r.status===201).length,1);
  assert.ok(results.some(r=>r.status===429)); assert.equal((await f.storage.get('stats')).bytes,CAPACITY);
});
test('daily egress budget and upload kill switch',async()=>{
  const f=fixture(),t=await upload(f); await f.storage.put('egress',{day:Math.floor(Date.now()/86400000),bytes:DAILY_EGRESS});
  assert.equal((await f.request(`/api/transfers/${t.id}/data`)).status,429);
  f.env.UPLOADS_ENABLED='false'; assert.equal((await f.request('/api/transfers','POST','{}')).status,503);
});
test('exact origin matching, internal-route isolation, production fails closed',async()=>{
  const env={FRONTEND_ORIGIN:'https://send.example',STORAGE_MODE:'linode'};
  const r=await worker.fetch(new Request('https://api.example/api/transfers',{headers:{Origin:'https://send.example.evil'}}),env); assert.equal(r.status,403);
  assert.equal((await worker.fetch(new Request('https://api.example/internal/cleanup'),env)).status,404);
  assert.equal((await worker.fetch(new Request('https://api.example/api/transfers'),env)).status,503);
  assert.throws(()=>storageFor(env),{status:503});
});
test('Linode SigV4 signature verified independently with node crypto; secret absent in URL',async()=>{
  const secret='test-secret', endpoint='https://us-east-1.linodeobjects.com';
  const {url}=await presignR2({method:'PUT',endpoint,region:'us-east-1',bucket:'send',key:'weekend-send/abc',accessKeyId:'test-id',secretAccessKey:secret,expiresIn:60,signedHeaders:{'content-type':'application/octet-stream'}});
  const u=new URL(url),q=u.searchParams,signature=q.get('X-Amz-Signature'); q.delete('X-Amz-Signature');
  const credential=q.get('X-Amz-Credential').split('/'), date=credential[1],scope=credential.slice(1).join('/');
  const canonical=['PUT',u.pathname,q.toString().replaceAll('+','%20'),'content-type:application/octet-stream\nhost:us-east-1.linodeobjects.com\n','content-type;host','UNSIGNED-PAYLOAD'].join('\n');
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonical));
  const hex=Buffer.from(digest).toString('hex'); let key=Buffer.from('AWS4'+secret);
  for(const value of [date,'us-east-1','s3','aws4_request']) key=createHmac('sha256',key).update(value).digest();
  assert.equal(signature,createHmac('sha256',key).update(['AWS4-HMAC-SHA256',q.get('X-Amz-Date'),scope,hex].join('\n')).digest('hex'));
  assert.ok(!url.includes(secret)); assert.equal(u.hostname,'us-east-1.linodeobjects.com');
  await assert.rejects(presignR2({endpoint:'http://unsafe.example'}));
});
test('maximum-size real encrypted transfer succeeds with exact bytes', async()=>{
  const f=fixture(),key=randomTempKey(),large=new Uint8Array(LEGACY_MAX_BYTES); large[0]=42; large[LEGACY_MAX_BYTES-1]=99;
  const cipher=await encryptBlob(large,'',key);
  const t=await(await f.request('/api/transfers','POST',JSON.stringify({size:cipher.length,ttl:86400}))).json();
  assert.equal((await f.request(`/api/transfers/${t.id}/data`,'PUT',cipher,t.owner)).status,200);
  const data=new Uint8Array(await(await f.request(`/api/transfers/${t.id}/data`)).arrayBuffer());
  assert.deepEqual(await decryptBlob(data,'',key),large);
});
test('ambiguous storage PUT retains tombstone/quota until delayed cleanup succeeds',async()=>{
  const f=fixture(),key=randomTempKey(),cipher=await encryptBlob(plain,'',key);
  const t=await(await f.request('/api/transfers','POST',JSON.stringify({size:cipher.length,ttl:3600}))).json();
  f.env.LOCAL_BUCKET.put=async(k,bytes)=>{f.objects.set(k,bytes);throw Error('connection lost after write');};
  assert.equal((await f.request(`/api/transfers/${t.id}/data`,'PUT',cipher,t.owner)).status,500);
  assert.equal((await f.request(`/api/transfers/${t.id}/data`)).status,410);
  await f.service.cleanup(); assert.equal(f.objects.size,1); assert.ok((await f.storage.get('stats')).bytes>0);
  const row=await f.storage.get(`t:${t.id}`);row.deadline=0;await f.storage.put(`t:${t.id}`,row);
  await f.service.cleanup();assert.equal(f.objects.size,0);assert.equal((await f.storage.get('stats')).bytes,0);
});
test('active upload concurrency cap and bounded cleanup batches',async()=>{
  const f=fixture();
  for(let i=0;i<2;i++)await f.storage.put(`t:busy${i}`,{status:'uploading',deadline:Date.now()+60000});
  const t=await(await f.request('/api/transfers','POST',JSON.stringify({size:100,ttl:3600}))).json();
  assert.equal((await f.request(`/api/transfers/${t.id}/data`,'PUT',new Uint8Array(100),t.owner)).status,429);
  await f.storage.delete('t:busy0');await f.storage.delete('t:busy1');
  for(let i=0;i<12;i++)await f.storage.put(`t:expired${i}`,{id:`expired${i}`,size:100,status:'ready',deadline:0});
  await f.storage.put('stats',{bytes:1300,count:13});await f.service.cleanup();
  assert.equal((await f.storage.get('stats')).count,3);assert.ok(f.storage.alarm>Date.now());
  await f.service.cleanup();assert.equal((await f.storage.get('stats')).count,1);
});

test('S3 adapter uses Workers-compatible manual redirect handling and rejects redirects', async()=>{
  const originalFetch=globalThis.fetch;
  const env={STORAGE_MODE:'linode',S3_ENDPOINT:'https://us-east-1.linodeobjects.com',S3_REGION:'us-east-1',S3_BUCKET:'test-bucket',S3_ACCESS_KEY_ID:'test-key-id',S3_SECRET_ACCESS_KEY:'test-secret'};
  const requests=[];
  globalThis.fetch=async(url,init)=>{
    assert.equal(init.redirect,'manual');
    requests.push(init.method);
    return new Response(null,{status:307,headers:{Location:'https://unexpected.example/'}});
  };
  try {
    const store=storageFor(env);
    await assert.rejects(store.put('test',new Uint8Array([1])),{status:503});
    await assert.rejects(store.get('test'),{status:503});
    await assert.rejects(store.delete('test'),{status:503});
    assert.deepEqual(requests,['PUT','GET','DELETE']);
  } finally { globalThis.fetch=originalFetch; }
});

test('unexpected-error diagnostics redact keys, tokens and storage URLs',()=>{
  const env={S3_ACCESS_KEY_ID:'private-id',S3_SECRET_ACCESS_KEY:'private-secret',IP_HASH_SECRET:'private-hash'};
  const error={name:'TypeError',message:'Failed private-id private-secret private-hash https://storage.example/file?signature=private-query Bearer private-token'};
  const report=safeError(error,env), text=JSON.stringify(report);
  for(const value of [...Object.values(env),'private-query','private-token','https://storage.example']) assert.ok(!text.includes(value));
  assert.equal(report.name,'TypeError');
});

const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
async function chunkedReservation(f, size, ttl=432000, password='secret') {
  const key = randomTempKey();
  const context = await createChunkedEncryptContext(password, key, CHUNK_BYTES, size);
  const response = await f.request('/api/transfers', 'POST', JSON.stringify({ format: 2, plainSize: size, header: hex(context.header), ttl }));
  assert.equal(response.status, 201);
  return { ...await response.json(), key, context };
}
test('2 GB boundary, five-day expiry, server header validation, no allocation of whole files', async () => {
  const f=fixture(), t=await chunkedReservation(f, MAX_BYTES);
  const row=await f.storage.get(`t:${t.id}`);
  assert.equal(row.plainSize,2_000_000_000); assert.equal(row.parts,239);
  assert.ok(row.expires-Date.now()>432000000-5000);
  for (const value of [MAX_BYTES+1, 0, 1.5]) {
    const response=await f.request('/api/transfers','POST',JSON.stringify({format:2,plainSize:value,header:hex(t.context.header),ttl:432000}));
    assert.equal(response.status,400);
  }
  const header=t.context.header.slice(); header[8]=1;
  assert.equal((await f.request('/api/transfers','POST',JSON.stringify({format:2,plainSize:MAX_BYTES,header:hex(header),ttl:432000}))).status,400);
});
test('chunk upload order, authentication, completion, exact bytes, scanner-safe reads, unlimited downloads', async () => {
  const f=fixture(), size=CHUNK_BYTES+23, t=await chunkedReservation(f,size);
  assert.equal((await f.request(`/api/transfers/${t.id}/complete`,'POST',undefined,t.owner)).status,409);
  const first=new Uint8Array(CHUNK_BYTES); first[0]=42; first[first.length-1]=77;
  const last=new Uint8Array(23).fill(99);
  const records=[await t.context.encryptChunk(first,0),await t.context.encryptChunk(last,1)];
  assert.equal((await f.request(`/api/transfers/${t.id}/parts/1`,'PUT',records[1],t.owner)).status,409);
  assert.equal((await f.request(`/api/transfers/${t.id}/parts/0`,'PUT',records[0])).status,403);
  for(let i=0;i<2;i++) assert.equal((await f.request(`/api/transfers/${t.id}/parts/${i}`,'PUT',records[i],t.owner)).status,200);
  assert.equal((await f.request(`/api/transfers/${t.id}/parts/0`,'PUT',records[0],t.owner)).status,409);
  assert.equal((await f.request(`/api/transfers/${t.id}`)).status,410);
  assert.equal((await f.request(`/api/transfers/${t.id}/complete`,'POST',undefined,t.owner)).status,200);
  const info=await(await f.request(`/api/transfers/${t.id}`)).json(); assert.equal(info.format,2);
  assert.equal((await f.request(`/api/transfers/${t.id}/parts/0`,'HEAD')).status,200);
  assert.equal(await f.storage.get('egress'),undefined);
  const decrypt=await createChunkedDecryptContext(t.context.header,'secret',t.key,size,CHUNK_BYTES);
  for(let i=0;i<2;i++) {
    const r=await f.request(`/api/transfers/${t.id}/parts/${i}`);
    assert.deepEqual(await decrypt(new Uint8Array(await r.arrayBuffer()),i),i?last:first);
  }
  // More than five downloads remain available; visits and HEAD do not consume bytes.
  for(let i=0;i<7;i++) assert.equal((await f.request(`/api/transfers/${t.id}/parts/1`)).status,200);
  const wrong=await createChunkedDecryptContext(t.context.header,'wrong',t.key,size,CHUNK_BYTES);
  await assert.rejects(wrong(records[0],0));
  await assert.rejects(decrypt(records[1].slice(0,-1),1));
  const tampered=records[0].slice(); tampered[20]^=1; await assert.rejects(decrypt(tampered,0));
  assert.equal((await f.request(`/api/transfers/${t.id}/parts/2`)).status,404);
  assert.equal((await f.request(`/api/transfers/${t.id}/data`)).status,404);
  assert.equal((await f.request(`/api/transfers/${t.id}`,'DELETE',undefined,t.owner)).status,200);
  assert.equal(f.objects.size,0);assert.equal((await f.storage.get('stats')).bytes,0);
});
test('chunk cleanup is bounded, retries retain quota, expiry closes access before deletion', async () => {
  const f=fixture(),t=await chunkedReservation(f,12*CHUNK_BYTES);
  const row=await f.storage.get(`t:${t.id}`);row.nextPart=12;row.status='ready';row.deadline=row.expires=Date.now()-1;
  await f.storage.put(`t:${t.id}`,row);
  for(let i=0;i<12;i++) f.objects.set(`weekend-send/${t.id}/parts/${i}`,new Uint8Array([i]));
  assert.equal((await f.request(`/api/transfers/${t.id}/parts/0`)).status,410);
  f.setFailDelete(true);await f.service.cleanup();assert.equal(f.objects.size,12);
  f.setFailDelete(false);await f.service.cleanup();assert.equal(f.objects.size,2);
  assert.ok((await f.storage.get('stats')).bytes>0);
  await f.service.cleanup();assert.equal(f.objects.size,0);assert.equal((await f.storage.get('stats')).bytes,0);
});
test('chunk upload ambiguous storage failure retains in-flight object until delayed cleanup', async () => {
  const f=fixture(),t=await chunkedReservation(f,20),bytes=await t.context.encryptChunk(new Uint8Array(20),0);
  f.env.LOCAL_BUCKET.put=async(k,v)=>{f.objects.set(k,v);throw Error('lost after write');};
  assert.equal((await f.request(`/api/transfers/${t.id}/parts/0`,'PUT',bytes,t.owner)).status,500);
  await f.service.cleanup();assert.equal(f.objects.size,1);
  const row=await f.storage.get(`t:${t.id}`);row.deadline=0;await f.storage.put(`t:${t.id}`,row);
  await f.service.cleanup();assert.equal(f.objects.size,0);assert.equal((await f.storage.get('stats')).bytes,0);
});
