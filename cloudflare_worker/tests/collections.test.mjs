import test from 'node:test';
import assert from 'node:assert/strict';
import {saveDrop,withDrops} from '../src/collections.js';
test('durable retries count one physical drop; simulator stays separate',async()=>{
  const rows=new Map(), catalog={paper:{paper_grams:5,plastic_grams:0,co2_grams:7.5}};
  const create=async (_,path,{body})=>{if(!rows.has(path)) rows.set(path,body); return rows.get(path)};
  const body={event_id:crypto.randomUUID(),source:'ESP32_HTTP',captured_ms:Date.now(),waste_type:'paper',
    drop_ack:'DONE:DROP',image_base64:'data:image/jpeg;base64,/9j/AA=='};
  assert.equal((await saveDrop({...body,drop_ack:'ERR'},'uid',catalog,create)).status,400);
  const inputs=[body,body,{...body,event_id:crypto.randomUUID(),source:'SIMULATOR'}];
  for(const r of await Promise.all(inputs.map(x=>saveDrop(x,'uid',catalog,create)))) assert.equal(r.status,200);
  const events=[...rows].filter(([key])=>key.startsWith('/drop_events/')).map(([,v])=>v);
  assert.equal(events.length,2);
  const stats=withDrops({total_items:4,by_type:{paper:2}},events);
  assert.equal(stats.total_items,5); assert.equal(stats.by_type.paper,3);
});
