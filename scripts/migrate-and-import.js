const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const projectRef = process.env.SUPABASE_PROJECT_REF;
const password = process.env.SUPABASE_DB_PASSWORD;
const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
const secretKey = process.env.SUPABASE_SECRET_KEY;
const sourceDir = process.env.UMA_SOURCE_DIR;
const adminPassword = process.env.UMA_ADMIN_PASSWORD;

if (!projectRef || !password || !supabaseUrl || !secretKey || !sourceDir || !adminPassword) {
  throw new Error('Defina SUPABASE_PROJECT_REF, SUPABASE_DB_PASSWORD, SUPABASE_URL, SUPABASE_SECRET_KEY, UMA_SOURCE_DIR e UMA_ADMIN_PASSWORD.');
}

const dbFile = path.join(sourceDir, 'db.json');
if (!fs.existsSync(dbFile)) throw new Error(`Banco local não encontrado: ${dbFile}`);

const connectionString = process.env.SUPABASE_DB_URL ||
  `postgresql://postgres:${encodeURIComponent(password)}@db.${projectRef}.supabase.co:5432/postgres`;

function hashPassword(value, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.pbkdf2Sync(value, salt, 120000, 32, 'sha256').toString('hex');
  return `${salt}:${hash}`;
}

async function uploadTree(folder) {
  const root = path.join(sourceDir, 'uploads', folder);
  if (!fs.existsSync(root)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(root, entry.name);
    const extension = path.extname(entry.name).toLowerCase();
    const contentTypes = {
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
      '.webp': 'image/webp', '.pdf': 'application/pdf'
    };
    const response = await fetch(`${supabaseUrl}/storage/v1/object/uma-files/${folder}/${encodeURIComponent(entry.name)}`, {
      method: 'POST',
      headers: {
        apikey: secretKey,
        'User-Agent': 'sistema-uma-migration',
        'Content-Type': contentTypes[extension] || 'application/octet-stream',
        'x-upsert': 'true'
      },
      body: fs.readFileSync(file)
    });
    if (!response.ok) throw new Error(`Falha ao enviar ${folder}/${entry.name}: ${response.status} ${await response.text()}`);
    count++;
  }
  return count;
}

async function main() {
  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 20000 });
  await client.connect();
  try {
    await client.query('begin');
    const migration = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'migrations', '001_initial.sql'), 'utf8');
    await client.query(migration);
    const existing = await client.query('select version from public.app_state where id = 1');
    if (existing.rowCount) {
      throw new Error('O Supabase já contém dados do Sistema UMA. A importação foi interrompida para evitar sobrescrita.');
    }
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    const administrator = db.usuarios.find(user => user.perfil === 'administrador');
    if (!administrator) throw new Error('Administrador não encontrado no banco local.');
    administrator.senha_hash = hashPassword(adminPassword);
    await client.query('insert into public.app_state (id, data, version) values (1, $1::jsonb, 0)', [JSON.stringify(db)]);
    await client.query('commit');
    const photos = await uploadTree('fotos');
    const documents = await uploadTree('docs');
    console.log(`Migração concluída: ${db.academicos.length} cadastros, ${db.presencas.length} presenças, ${photos} fotos e ${documents} documentos.`);
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
