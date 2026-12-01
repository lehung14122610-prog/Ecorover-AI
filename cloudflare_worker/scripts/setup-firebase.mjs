import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const workerDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(workerDir, '..');

const DATABASE_URL = 'https://ecorover-ai-default-rtdb.asia-southeast1.firebasedatabase.app';

function findServiceAccountPath() {
  const files = fs.readdirSync(rootDir);
  const match = files.find((f) => f.includes('firebase-adminsdk') && f.endsWith('.json'));
  if (!match) {
    throw new Error('Không tìm thấy file *firebase-adminsdk*.json ở thư mục gốc dự án.');
  }
  return path.join(rootDir, match);
}

function base64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function getAccessToken(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: serviceAccount.client_email,
    sub: serviceAccount.client_email,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
    scope: 'https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/firebase.database'
  };

  const unsignedJwt = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsignedJwt);
  signer.end();
  const signature = signer.sign(serviceAccount.private_key);
  const assertion = `${unsignedJwt}.${base64url(signature)}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    })
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Lỗi lấy OAuth2 token (${tokenRes.status}): ${errText}`);
  }

  const tokenData = await tokenRes.json();
  return tokenData.access_token;
}

function readExistingSecret(devVarsPath) {
  if (!fs.existsSync(devVarsPath)) return null;
  const content = fs.readFileSync(devVarsPath, 'utf8');
  const match = content.match(/^ECOROVER_SECRET="?([a-fA-F0-9]{32})"?$/m);
  return match ? match[1] : null;
}

async function main() {
  const saPath = findServiceAccountPath();
  const sa = JSON.parse(fs.readFileSync(saPath, 'utf8'));

  if (!sa.project_id || !sa.client_email || !sa.private_key) {
    throw new Error('File Service Account JSON thiếu thông tin bắt buộc (project_id, client_email, private_key).');
  }

  const devVarsPath = path.join(workerDir, '.dev.vars');
  const forceNewSecret = process.argv.includes('--rotate-secret');
  const existingSecret = forceNewSecret ? null : readExistingSecret(devVarsPath);
  const ecoroverSecret = existingSecret || crypto.randomBytes(16).toString('hex');

  const escapedPrivateKey = sa.private_key.replace(/\r?\n/g, '\\n');
  const devVarsContent = [
    `ECOROVER_SECRET="${ecoroverSecret}"`,
    `FIREBASE_DATABASE_URL="${DATABASE_URL}"`,
    `FIREBASE_PROJECT_ID="${sa.project_id}"`,
    `FIREBASE_CLIENT_EMAIL="${sa.client_email}"`,
    `FIREBASE_PRIVATE_KEY="${escapedPrivateKey}"`
  ].join('\n') + '\n';

  fs.writeFileSync(devVarsPath, devVarsContent, { encoding: 'utf8' });
  console.log(`[OK] Đã ghi file cấu hình: ${devVarsPath}`);
  console.log(`[OK] ECOROVER_SECRET (32 hex): ${ecoroverSecret}`);

  // Đẩy Security Rules lên Firebase Realtime Database
  const accessToken = await getAccessToken(sa);
  const rulesPayload = {
    rules: {
      '.read': true,
      '.write': false
    }
  };

  const rulesUrl = `${DATABASE_URL}/.settings/rules.json`;
  const putRes = await fetch(rulesUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(rulesPayload, null, 2)
  });

  const putBody = await putRes.text();
  if (!putRes.ok) {
    throw new Error(`PUT Firebase RTDB Rules thất bại (${putRes.status}): ${putBody}`);
  }

  console.log(`[OK] Đã PUT Security Rules lên Firebase RTDB (${putRes.status}): ${putBody.trim()}`);
}

main().catch((err) => {
  console.error('[ERROR]', err.message);
  process.exit(1);
});
