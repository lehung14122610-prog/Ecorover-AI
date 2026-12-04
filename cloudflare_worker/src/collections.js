const classes = new Set(['plastic_bottle','aluminum_can','paper']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const validEventId = id => typeof id === 'string' && uuid.test(id);

async function digest(value) {
  const h = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(h),b=>b.toString(16).padStart(2,'0')).join('');
}

export async function saveDrop(body,uid,catalog,db) {
  if (!body || !validEventId(body.event_id) || body.drop_ack !== 'DONE:DROP' ||
      !classes.has(body.waste_type) || !['SIMULATOR','ESP32_HTTP'].includes(body.source) ||
      (body.session_id != null && !/^[a-zA-Z0-9_-]{1,80}$/.test(body.session_id)) ||
      !Number.isSafeInteger(body.captured_ms) || body.captured_ms<=0 || body.captured_ms>Date.now()+300000 ||
      typeof body.image_base64 !== 'string' || body.image_base64.length>150*1024 ||
      !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(body.image_base64)) {
    return {status:400,ok:false};
  }
  const id=body.event_id;
  const hash=await digest(body.image_base64);
  const item=catalog[body.waste_type];
  const record={
    log_id:'log_event_'+id,event_id:id,session_id:body.session_id || null,
    waste_type:body.waste_type,waste_label_vi:item.vi,waste_label_en:item.en,quantity:1,
    weight_grams:item.weight_grams,plastic_grams:item.plastic_grams,paper_grams:item.paper_grams,
    co2_grams:item.co2_grams,confidence:Math.min(1,Math.max(0,Number(body.confidence)||0)),
    source:body.source, note:String(body.note || '').slice(0,240),timestamp_ms:body.captured_ms,
    created_at:new Date(body.captured_ms).toISOString(),image_hash:hash,owner:uid
  };
  // Content-addressed evidence is durable before the event becomes visible.
  await db('PUT','/drop_images/'+hash,{body:body.image_base64,createOnly:true});
  const saved=await db('PUT','/drop_events/'+id,{body:record,createOnly:true});
  if (saved.owner!==uid || saved.image_hash!==hash || saved.waste_type!==record.waste_type ||
      saved.source!==record.source || saved.timestamp_ms!==record.timestamp_ms || (saved.session_id ?? null)!==record.session_id) {
    return {status:409,ok:false};
  }
  return {status:200,ok:true,event_id:id};
}

export function withDrops(summary,events,session) {
  const result={...summary,by_type:{...summary.by_type}};
  for (const e of events) {
    if (e.deleted || e.source!=='ESP32_HTTP' || (session && e.session_id!==session)) continue;
    result.total_items=(result.total_items || 0)+1;
    result.by_type[e.waste_type]=(result.by_type[e.waste_type] || 0)+1;
    for (const name of ['plastic_grams','paper_grams','co2_grams']) {
      const key='total_'+name;
      result[key]=(result[key] || 0)+e[name];
    }
  }
  return result;
}

export async function recentEvidence(legacy,events,db,limit=20) {
  const rows=[...legacy,...events.filter(e=>!e.deleted)].sort((a,b)=>b.timestamp_ms-a.timestamp_ms).slice(0,limit);
  return Promise.all(rows.map(async row=>{
    const {owner, operator_email, image_hash, ...publicRow}=row;
    if (image_hash) publicRow.image_base64=await db('GET','/drop_images/'+image_hash);
    return publicRow;
  }));
}
