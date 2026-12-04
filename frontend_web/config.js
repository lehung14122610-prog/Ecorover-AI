/**
 * EcoRover AI — Cấu hình Frontend công khai (KHÔNG chứa khóa bí mật)
 * - WORKER_URL sẽ được tự động trỏ tới Cloudflare Worker ecorover-ai-api khi deploy.
 * - Khi chạy ở localhost/127.0.0.1, hệ thống ưu tiên Worker nội bộ 8787 nếu đang bật,
 *   và tự động chuyển sang WORKER_URL trên đám mây nếu cổng 8787 không chạy.
 * - FIREBASE_CONFIG chỉ gồm định danh Web SDK công khai; quyền ghi đã bị khóa cứng
 *   bằng Security Rules (.write: false) trên Firebase Realtime Database.
 */
window.ECOROVER_CONFIG = {
  WORKER_URL: 'https://ecorover-ai-api.lehung14122610.workers.dev',
  STAGING_WORKER_URL: 'https://ecorover-ai-api-staging.lehung14122610.workers.dev',
  LOCAL_WORKER_URL: 'http://localhost:8787',
  PREFER_CONFIGURED_WORKER: false,
  ENVIRONMENT: 'production',
  BACKEND_AI_URL: 'http://127.0.0.1:8000',
  BACKEND_AI_WS: 'ws://127.0.0.1:8000/ws/telemetry',
  FIREBASE_CONFIG: {
    apiKey: 'AIzaSyAkcqIILM-wsntEZtmfUNNkVCw4mj7a4Vk',
    authDomain: 'ecorover-ai.firebaseapp.com',
    databaseURL: 'https://ecorover-ai-default-rtdb.asia-southeast1.firebasedatabase.app',
    projectId: 'ecorover-ai',
    storageBucket: 'ecorover-ai.firebasestorage.app',
    messagingSenderId: '650612248691',
    appId: '1:650612248691:web:059f268039de52a7051a06',
    measurementId: 'G-JZ6BB864ZW'
  },
  CONVERSION: {
    PLASTIC_GRAMS_PER_BOTTLE: 18,
    CO2_GRAMS_PER_BOTTLE: 27
  }
};
(function () {
  try {
    const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    const envParam = new URLSearchParams(location.search).get('env');
    if (isLocal && envParam === 'staging' && window.ECOROVER_CONFIG.STAGING_WORKER_URL) {
      window.ECOROVER_CONFIG.WORKER_URL = window.ECOROVER_CONFIG.STAGING_WORKER_URL;
      window.ECOROVER_CONFIG.PREFER_CONFIGURED_WORKER = true;
      window.ECOROVER_CONFIG.ENVIRONMENT = 'staging';
    }
  } catch {}
})();
