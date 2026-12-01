import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const workerDir = path.resolve(__dirname, '..');

function loadDevVars() {
  const devVarsPath = path.join(workerDir, '.dev.vars');
  const raw = fs.readFileSync(devVarsPath, 'utf8');
  const vars = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    let val = trimmed.slice(idx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

export async function runE2ETests(baseUrl, secret, dbUrl) {
  const api = baseUrl.replace(/\/+$/, '');
  console.log(`\n=== KIỂM THỬ E2E TẠI: ${api} ===`);

  // 1. GET /api/health
  {
    const res = await fetch(`${api}/api/health`);
    assert.equal(res.status, 200, 'GET /api/health phải trả về 200');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'ecorover-ai-api');
    console.log('[PASS] 1. GET /api/health -> 200 OK');
  }

  // 2. Kiểm tra CORS cho localhost, 127.0.0.1, *.netlify.app và chặn domain lạ
  {
    for (const goodOrigin of [
      'http://localhost:5500',
      'http://127.0.0.1:5500',
      'https://ecorover-ai-stem.netlify.app'
    ]) {
      const res = await fetch(`${api}/api/logs`, {
        method: 'OPTIONS',
        headers: { Origin: goodOrigin }
      });
      assert.equal(res.status, 204, `CORS preflight cho ${goodOrigin} phải trả 204`);
      assert.equal(res.headers.get('access-control-allow-origin'), goodOrigin);
    }
    const badRes = await fetch(`${api}/api/logs`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://malicious-site.example.com' }
    });
    assert.equal(badRes.status, 403, 'CORS phải chặn domain lạ bằng 403');
    console.log('[PASS] 2. CORS Preflight (localhost, 127.0.0.1, *.netlify.app & chặn domain lạ)');
  }

  // 3. Kiểm tra chặn ghi trái phép 401 trên cả 3 endpoint POST
  {
    const r1 = await fetch(`${api}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hack Session' })
    });
    assert.equal(r1.status, 401, 'POST /api/sessions thiếu secret phải bị chặn 401');

    const r2 = await fetch(`${api}/api/logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-ecorover-secret': '00000000000000000000000000000000'
      },
      body: JSON.stringify({ waste_type: 'plastic_bottle' })
    });
    assert.equal(r2.status, 401, 'POST /api/logs sai secret phải bị chặn 401');

    const r3 = await fetch(`${api}/api/reset-demo`, {
      method: 'POST',
      headers: { 'x-ecorover-secret': 'wrong-token' }
    });
    assert.equal(r3.status, 401, 'POST /api/reset-demo sai secret phải bị chặn 401');
    console.log('[PASS] 3. Chặn ghi trái phép 401 trên /api/sessions, /api/logs, /api/reset-demo');
  }

  // 4. Kiểm tra trực tiếp Security Rules trên Firebase RTDB (.read: true, .write: false)
  {
    const writeAttempt = await fetch(`${dbUrl}/unauthorized_probe.json`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hacked: true })
    });
    assert.equal(writeAttempt.status, 401, 'Ghi trực tiếp lên Firebase RTDB không token phải bị chặn 401');

    const readAttempt = await fetch(`${dbUrl}/live_summary.json`);
    assert.equal(readAttempt.status, 200, 'Đọc công khai từ Firebase RTDB phải trả 200');
    console.log('[PASS] 4. Firebase RTDB Rules (.read: true -> 200, .write: false -> 401)');
  }

  // 5. POST /api/reset-demo trước khi chạy luồng mẫu
  {
    const res = await fetch(`${api}/api/reset-demo`, {
      method: 'POST',
      headers: { 'x-ecorover-secret': secret }
    });
    assert.equal(res.status, 200, 'POST /api/reset-demo hợp lệ phải trả 200');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.summary.total_items, 0);
    console.log('[PASS] 5. POST /api/reset-demo khởi tạo sạch dữ liệu');
  }

  // 6. POST /api/sessions tạo phiên nhiệm vụ mới
  let sessionId = null;
  {
    const res = await fetch(`${api}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-ecorover-secret': secret
      },
      body: JSON.stringify({
        title: 'Phiên Kiểm Thử E2E Tự Động',
        mode: 'e2e_test'
      })
    });
    assert.equal(res.status, 201, 'POST /api/sessions hợp lệ phải trả 201');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(body.session.session_id.startsWith('ses_'));
    sessionId = body.session.session_id;
    console.log(`[PASS] 6. POST /api/sessions -> 201 (${sessionId})`);
  }

  // 7. POST /api/logs (2 chai nhựa liên tiếp -> kiểm tra 18g nhựa & 27g CO2 + cộng dồn 36g / 54g)
  const tinyJpegBase64 =
    'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

  {
    const res1 = await fetch(`${api}/api/logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-ecorover-secret': secret
      },
      body: JSON.stringify({
        session_id: sessionId,
        waste_type: 'plastic_bottle',
        confidence: 0.98,
        source: 'mock',
        image_base64: tinyJpegBase64
      })
    });
    assert.equal(res1.status, 201, 'POST /api/logs #1 phải trả 201');
    const b1 = await res1.json();
    assert.equal(b1.log.plastic_grams, 18);
    assert.equal(b1.log.co2_grams, 27);
    assert.equal(b1.session.total_items, 1);
    assert.equal(b1.session.total_plastic_grams, 18);
    assert.equal(b1.session.total_co2_grams, 27);

    const res2 = await fetch(`${api}/api/logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-ecorover-secret': secret
      },
      body: JSON.stringify({
        session_id: sessionId,
        waste_type: 'plastic_bottle',
        confidence: 0.95,
        source: 'mock',
        image_base64: tinyJpegBase64
      })
    });
    assert.equal(res2.status, 201, 'POST /api/logs #2 phải trả 201');
    const b2 = await res2.json();
    assert.equal(b2.session.total_items, 2);
    assert.equal(b2.session.total_plastic_grams, 36);
    assert.equal(b2.session.total_co2_grams, 54);
    console.log('[PASS] 7. POST /api/logs x2 -> Cộng dồn chuẩn (2 chai = 36g nhựa, 54g CO2)');
  }

  // 8. POST /api/logs chặn ảnh vượt 150KB (413)
  {
    const oversizedImg = 'data:image/jpeg;base64,' + 'A'.repeat(155 * 1024);
    const resBig = await fetch(`${api}/api/logs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-ecorover-secret': secret
      },
      body: JSON.stringify({
        session_id: sessionId,
        waste_type: 'plastic_bottle',
        image_base64: oversizedImg
      })
    });
    assert.equal(resBig.status, 413, 'Ảnh vượt quá 150KB phải bị từ chối với mã 413');
    console.log('[PASS] 8. POST /api/logs chặn ảnh > 150KB (413 Payload Too Large)');
  }

  // 9. GET /api/live tổng hợp + danh sách tối đa 20 log mới nhất
  {
    const resLive = await fetch(`${api}/api/live`);
    assert.equal(resLive.status, 200, 'GET /api/live phải trả 200');
    const liveData = await resLive.json();
    assert.equal(liveData.ok, true);
    assert.equal(liveData.summary.total_items, 2);
    assert.equal(liveData.summary.total_plastic_grams, 36);
    assert.equal(liveData.summary.total_co2_grams, 54);
    assert.equal(liveData.recent_logs.length, 2);
    console.log('[PASS] 9. GET /api/live trả đúng số liệu tổng hợp và 2 ảnh bằng chứng');
  }

  // 10. Dọn dẹp lại bằng POST /api/reset-demo để sẵn sàng sử dụng thực tế
  {
    const resClean = await fetch(`${api}/api/reset-demo`, {
      method: 'POST',
      headers: { 'x-ecorover-secret': secret }
    });
    assert.equal(resClean.status, 200);
    console.log('[PASS] 10. POST /api/reset-demo dọn sạch dữ liệu sau kiểm thử');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const vars = loadDevVars();
  const targetUrl = process.argv[2] || 'http://localhost:8787';
  runE2ETests(
    targetUrl,
    vars.ECOROVER_SECRET,
    vars.FIREBASE_DATABASE_URL || 'https://ecorover-ai-default-rtdb.asia-southeast1.firebasedatabase.app'
  ).catch((err) => {
    console.error('[FAIL]', err);
    process.exit(1);
  });
}
