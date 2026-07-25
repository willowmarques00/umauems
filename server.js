const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { URL } = require('url');

const ROOT = __dirname;
const STORAGE = path.join(ROOT, 'storage-local');
const UPLOADS = path.join(STORAGE, 'uploads');
const BACKUPS = path.join(STORAGE, 'backups');
const DB_FILE = path.join(STORAGE, 'db.json');
const DB_PREVIOUS = path.join(BACKUPS, 'db-anterior.json');
const DB_LATEST_BACKUP = path.join(BACKUPS, 'db-backup-recente.json');
const PORT = Number(process.env.PORT || 8080);
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || '';
const SESSION_SECRET = process.env.SESSION_SECRET || 'uma-local-session-secret';
const IS_CLOUD = Boolean(SUPABASE_URL && SUPABASE_SECRET_KEY);
const STORAGE_BUCKET = 'uma-files';

if (!IS_CLOUD) {
  for (const dir of [STORAGE, UPLOADS, BACKUPS, path.join(UPLOADS, 'fotos'), path.join(UPLOADS, 'docs')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function now() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Cuiaba', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day} ${value.hour}:${value.minute}:${value.second}`;
}

function presenceEntry(p) {
  return p.hora_entrada || p.data_hora_registro || '';
}

function presenceExit(p) {
  return p.hora_saida || '';
}

function presenceMinutes(p) {
  const entry = presenceEntry(p);
  const exit = presenceExit(p);
  if (!entry || !exit) return '';
  const start = new Date(entry.replace(' ', 'T'));
  const end = new Date(exit.replace(' ', 'T'));
  return Math.max(0, Math.round((end - start) / 60000));
}

function presenceStatus(p) {
  if (presenceExit(p)) return 'presença concluída';
  if (presenceEntry(p)) return p.hora_entrada ? 'aguardando saída' : (p.status || 'registro anterior');
  return p.status || 'pendente';
}

function emptyDb() {
  return {
    seq: { usuarios: 1, academicos: 1, documentos: 1, atividades: 1, presencas: 1, eventos: 1, logs: 1 },
    usuarios: [],
    academicos: [],
    documentos: [],
    atividades: [],
    presencas: [],
    eventos: [],
    logs: []
  };
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  return hashPassword(password, salt) === stored;
}

async function supabaseRequest(resource, options = {}) {
  const response = await fetch(`${SUPABASE_URL}${resource}`, {
    ...options,
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      'User-Agent': 'sistema-uma-server',
      ...(options.headers || {})
    }
  });
  if (!response.ok) throw new Error(`Supabase ${response.status}: ${await response.text()}`);
  return response;
}

async function loadDb() {
  if (IS_CLOUD) {
    const response = await supabaseRequest('/rest/v1/app_state?id=eq.1&select=data,version', {
      headers: { Accept: 'application/json' }
    });
    const [row] = await response.json();
    if (!row) throw new Error('Banco UMA ainda não foi inicializado no Supabase.');
    const db = row.data;
    Object.defineProperty(db, '_stateVersion', { value: Number(row.version), writable: true, enumerable: false });
    return db;
  }
  if (!fs.existsSync(DB_FILE)) {
    for (const backup of [DB_PREVIOUS, DB_LATEST_BACKUP]) {
      if (fs.existsSync(backup)) {
        const restored = JSON.parse(fs.readFileSync(backup, 'utf8'));
        await saveDb(restored);
        return restored;
      }
    }
    const db = emptyDb();
    db.usuarios.push({
      id: db.seq.usuarios++,
      nome: 'Administrador UMA',
      email: 'admin@uma.local',
      senha_hash: hashPassword('admin123'),
      perfil: 'administrador',
      status: 'ativo',
      data_criacao: now()
    });
    await saveDb(db);
    return db;
  }
  try {
    return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (error) {
    for (const backup of [DB_PREVIOUS, DB_LATEST_BACKUP]) {
      if (fs.existsSync(backup)) return JSON.parse(fs.readFileSync(backup, 'utf8'));
    }
    throw error;
  }
}

async function saveDb(db) {
  if (IS_CLOUD) {
    const expectedVersion = Number(db._stateVersion || 0);
    const response = await supabaseRequest(`/rest/v1/app_state?id=eq.1&version=eq.${expectedVersion}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ data: db, version: expectedVersion + 1, updated_at: new Date().toISOString() })
    });
    const rows = await response.json();
    if (!rows.length) throw new Error('Os dados foram atualizados por outra pessoa. Tente novamente.');
    db._stateVersion = expectedVersion + 1;
    return;
  }
  const temporary = path.join(STORAGE, `db-${process.pid}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(db, null, 2), 'utf8');
  if (fs.existsSync(DB_FILE)) {
    fs.copyFileSync(DB_FILE, DB_LATEST_BACKUP);
    const dailyBackup = path.join(BACKUPS, `db-${new Date().toISOString().slice(0, 10)}.json`);
    if (!fs.existsSync(dailyBackup)) fs.copyFileSync(DB_FILE, dailyBackup);
    if (fs.existsSync(DB_PREVIOUS)) fs.unlinkSync(DB_PREVIOUS);
    fs.renameSync(DB_FILE, DB_PREVIOUS);
  }
  fs.renameSync(temporary, DB_FILE);
}

function id(db, table) {
  const value = db.seq[table] || 1;
  db.seq[table] = value + 1;
  return value;
}

const sessions = new Map();

function parseCookies(req) {
  return Object.fromEntries(String(req.headers.cookie || '').split(';').filter(Boolean).map(part => {
    const index = part.indexOf('=');
    return [decodeURIComponent(part.slice(0, index).trim()), decodeURIComponent(part.slice(index + 1).trim())];
  }));
}

function currentUser(req) {
  const sid = parseCookies(req).uma_sid;
  if (!sid) return null;
  if (!IS_CLOUD) return sessions.get(sid) || null;
  const [payload, signature] = sid.split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const left = Buffer.from(signature);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return session.exp > Date.now() ? session.user : null;
  } catch {
    return null;
  }
}

function createSession(user) {
  if (!IS_CLOUD) {
    const sid = crypto.randomBytes(24).toString('hex');
    sessions.set(sid, user);
    return sid;
  }
  const payload = Buffer.from(JSON.stringify({ user, exp: Date.now() + 12 * 60 * 60 * 1000 })).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function ownAcademic(db, user) {
  if (!user) return null;
  return db.academicos.find(a => a.usuario_id === user.id || String(a.email || '').toLowerCase() === String(user.email || '').toLowerCase()) || null;
}

function send(res, status, body, type = 'text/html; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

function redirect(res, location) {
  res.writeHead(302, { Location: location });
  res.end();
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
}

function cpfDigits(value) {
  return String(value || '').replace(/\D+/g, '');
}

function maskCpf(value) {
  const d = cpfDigits(value);
  return d.length >= 11 ? `${d.slice(0, 3)}.***.***-${d.slice(-2)}` : '***';
}

function lanAddresses() {
  const entries = Object.entries(os.networkInterfaces()).flatMap(([name, addrs]) =>
    (addrs || []).filter(a => a.family === 'IPv4' && !a.internal).map(a => ({ name, address: a.address }))
  );
  return entries.sort((a, b) => {
    const aw = /wi-?fi|wireless|wlan/i.test(a.name) ? 0 : 1;
    const bw = /wi-?fi|wireless|wlan/i.test(b.name) ? 0 : 1;
    return aw - bw;
  });
}

function publicBaseUrl(req) {
  const urlFile = path.join(STORAGE, 'public-url.txt');
  if (fs.existsSync(urlFile)) {
    const savedUrl = fs.readFileSync(urlFile, 'utf8').trim();
    if (/^https?:\/\//i.test(savedUrl)) return savedUrl.replace(/\/$/, '');
  }
  if (process.env.APP_PUBLIC_URL) return process.env.APP_PUBLIC_URL.replace(/\/$/, '');
  const host = req.headers.host || `localhost:${PORT}`;
  if (!/^localhost(?::|$)|^127\.0\.0\.1(?::|$)/.test(host)) return `${req.headers['x-forwarded-proto'] || 'https'}://${host}`;
  const firstLan = lanAddresses()[0]?.address;
  return `http://${firstLan || 'localhost'}:${PORT}`;
}

function age(date) {
  if (!date) return '';
  const birth = new Date(date);
  if (Number.isNaN(birth.getTime())) return '';
  const today = new Date();
  let years = today.getFullYear() - birth.getFullYear();
  const month = today.getMonth() - birth.getMonth();
  if (month < 0 || (month === 0 && today.getDate() < birth.getDate())) years--;
  return years;
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const buffer = Buffer.concat(chunks);
      const type = req.headers['content-type'] || '';
      if (type.startsWith('multipart/form-data')) return resolve(parseMultipart(buffer, type));
      const params = new URLSearchParams(buffer.toString());
      resolve({ fields: Object.fromEntries(params), files: {} });
    });
    req.on('error', reject);
  });
}

function parseMultipart(buffer, contentType) {
  const boundary = '--' + (contentType.match(/boundary=(.+)$/) || [])[1];
  const result = { fields: {}, files: {} };
  if (!boundary || boundary === '--undefined') return result;
  const raw = buffer.toString('binary');
  for (const part of raw.split(boundary).slice(1, -1)) {
    const clean = part.replace(/^\r\n/, '').replace(/\r\n$/, '');
    const sep = clean.indexOf('\r\n\r\n');
    if (sep < 0) continue;
    const head = clean.slice(0, sep);
    const body = clean.slice(sep + 4);
    const name = (head.match(/name="([^"]+)"/) || [])[1];
    const filename = (head.match(/filename="([^"]*)"/) || [])[1];
    if (!name) continue;
    if (filename) {
      const contentTypeLine = (head.match(/Content-Type:\s*([^\r\n]+)/i) || [])[1] || 'application/octet-stream';
      result.files[name] = { filename, contentType: contentTypeLine, data: Buffer.from(body, 'binary') };
    } else {
      result.fields[name] = Buffer.from(body, 'binary').toString('utf8');
    }
  }
  return result;
}

async function saveUpload(file, folder) {
  if (!file || !file.filename || !file.data.length) return '';
  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
  if (!allowed.includes(file.contentType) || file.data.length > 8 * 1024 * 1024) return '';
  const ext = path.extname(file.filename).toLowerCase() || '.bin';
  const name = `${crypto.randomBytes(10).toString('hex')}${ext}`;
  if (IS_CLOUD) {
    await supabaseRequest(`/storage/v1/object/${STORAGE_BUCKET}/${folder}/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': file.contentType, 'x-upsert': 'false' },
      body: file.data
    });
    return `/uploads/${folder}/${name}`;
  }
  const disk = path.join(UPLOADS, folder, name);
  fs.writeFileSync(disk, file.data);
  return `/uploads/${folder}/${name}`;
}

function layout(req, title, content) {
  const user = currentUser(req);
  const nav = [
    ['/', 'Painel', true],
    ['/academicos', 'Acadêmicos', ['administrador', 'professor'].includes(user?.perfil)],
    ['/minha-ficha', 'Minha ficha', user?.perfil === 'academico'],
    ['/matricula', 'Nova matrícula', user?.perfil === 'administrador'],
    ['/atividades', 'QR Presença', ['administrador', 'professor'].includes(user?.perfil)],
    ['/historico-presenca', 'Histórico', ['administrador', 'professor'].includes(user?.perfil)],
    ['/eventos', 'Eventos/viagens', user?.perfil === 'administrador'],
    ['/relatorios', 'Relatórios', user?.perfil === 'administrador'],
    ['/usuarios', 'Usuários', user?.perfil === 'administrador']
  ];
  const navHtml = nav.filter(([, , ok]) => ok).map(([href, label]) => `<a href="${href}">${label}</a>`).join('');
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><link rel="stylesheet" href="/assets/app.css"></head><body>
  <div class="app"><aside class="sidebar"><div class="brand"><div class="brand-mark">UMA</div><div><h1>Sistema UMA</h1><p>Matrícula e presença</p></div></div><nav>${navHtml}<a href="/sair">Sair</a></nav></aside><main><div class="mobile-nav">${navHtml}</div><div class="topbar"><strong>Sistema de Matrícula e Presença UMA</strong><span>${esc(user?.nome)} - ${esc(user?.perfil)}</span></div><section class="content">${content}<p class="footer-note">Dados pessoais e documentos devem ser tratados com sigilo, finalidade institucional e respeito à LGPD.</p></section></main></div><script src="/assets/app.js"></script></body></html>`;
}

function loginPage(message = '') {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Login UMA</title><link rel="stylesheet" href="/assets/app.css"></head><body><div class="login-page"><form class="login-card" method="post" action="/login"><div class="brand"><div class="brand-mark">UMA</div><div><h1>Sistema de Matrícula e Presença UMA</h1><p>Acesso administrativo, docente e acadêmico</p></div></div>${message ? `<div class="error">${esc(message)}</div>` : ''}<label>E-mail ou nome de usuário</label><input name="login" required autocomplete="username"><label>Senha</label><input name="senha" type="password" required autocomplete="current-password"><button class="btn" style="width:100%;margin-top:18px">Entrar</button><p><a href="/recuperar">Esqueci minha senha</a></p></form></div></body></html>`;
}

function ensure(req, res, profiles = null) {
  const user = currentUser(req);
  if (!user) {
    redirect(res, '/login');
    return null;
  }
  if (profiles && !profiles.includes(user.perfil)) {
    send(res, 403, 'Acesso restrito.');
    return null;
  }
  return user;
}

async function dashboard(req, res) {
  const user = ensure(req, res);
  if (!user) return;
  const db = await loadDb();
  if (user.perfil === 'academico') {
    const ac = ownAcademic(db, user);
    if (ac) return redirect(res, `/minha-ficha`);
    return send(res, 200, layout(req, 'Minha ficha', '<div class="card"><h2>Cadastro acadêmico não vinculado</h2><p>Procure a secretaria da UMA para vincular seu acesso à matrícula.</p></div>'));
  }
  const month = now().slice(0, 7);
  const stats = [
    ['Acadêmicos matriculados', db.academicos.length],
    ['Matrículas ativas', db.academicos.filter(a => a.situacao === 'ativa').length],
    ['Matrículas pendentes', db.academicos.filter(a => a.situacao === 'pendente').length],
    ['Documentos pendentes', db.documentos.filter(d => ['pendente', 'reenviar'].includes(d.status)).length],
    ['Presenças no mês', db.presencas.filter(p => presenceEntry(p).startsWith(month)).length]
  ];
  const cards = stats.map(([label, value]) => `<div class="card stat"><strong>${value}</strong><span>${esc(label)}</span></div>`).join('');
  const shortcuts = [['Nova matrícula','/matricula'],['Buscar acadêmico','/academicos'],['Criar lista QR','/atividade-nova'],['Histórico geral','/historico-presenca'],['Relatórios','/relatorios'],['Usuários','/usuarios']]
    .filter(([, href]) => user.perfil === 'administrador' || !['/matricula','/relatorios','/usuarios'].includes(href))
    .map(([label, href]) => `<a class="card" href="${href}"><h3>${label}</h3><p>Acessar módulo</p></a>`).join('');
  send(res, 200, layout(req, 'Painel', `<div class="page-title"><div><h2>Painel administrativo</h2><p>Visão geral das matrículas, documentos e presenças.</p></div></div><div class="grid stats">${cards}</div><div class="grid three" style="margin-top:16px">${shortcuts}</div>`));
}

const academicFields = ['tipo_vinculo','nome_completo','nome_social','data_nascimento','cpf','rg','orgao_expedidor','estado_civil','genero','nacionalidade','naturalidade','nome_mae','nome_pai','telefone','whatsapp','email','contato_emergencia','telefone_emergencia','parentesco_emergencia','cep','rua','numero','complemento','bairro','cidade','estado','referencia','turma','ano_ingresso','turno','situacao','unidade','professor_responsavel','observacoes_admin','acessibilidade','medicamento','condicao_saude','alergias','observacoes_cuidado'];

function field(name, label, value = '', type = 'text') {
  return `<div><label>${esc(label)}</label><input type="${type}" name="${esc(name)}" value="${esc(value)}"></div>`;
}

function selectField(name, label, value, options) {
  const current = String(value || '');
  const values = current && !options.includes(current) ? [current, ...options] : options;
  const items = ['<option value="">Selecione...</option>', ...values.map(option => `<option value="${esc(option)}" ${current === option ? 'selected' : ''}>${esc(option)}</option>`)].join('');
  return `<div><label>${esc(label)}</label><select name="${esc(name)}">${items}</select></div>`;
}

function academicForm(a = {}) {
  const sel = value => ['ativa','pendente','trancada','concluída','arquivada'].map(o => `<option value="${o}" ${String(a.situacao || 'pendente') === o ? 'selected' : ''}>${o}</option>`).join('');
  const tipo = ['aluno','professor'].map(o => `<option value="${o}" ${String(a.tipo_vinculo || 'aluno') === o ? 'selected' : ''}>${o === 'aluno' ? 'Aluno/acadêmico' : 'Professor/monitor'}</option>`).join('');
  const submitLabel = a.id ? 'Salvar alterações' : 'Salvar matrícula';
  return `<form method="post" enctype="multipart/form-data" class="card" data-autosave-matricula><div class="hint"><strong>Salvamento automático:</strong> o rascunho deste formulário fica protegido neste navegador. Clique em <strong>${submitLabel}</strong> para gravar definitivamente no sistema.</div><div class="hint"><strong>Consentimento LGPD:</strong> dados pessoais, documentos e informações de saúde serão usados apenas para fins institucionais da UMA.</div><h3>Dados pessoais</h3><div class="form-grid">
  <div><label>Tipo de cadastro/acesso</label><select name="tipo_vinculo">${tipo}</select></div>${field('nome_completo','Nome completo',a.nome_completo)}${field('nome_social','Nome social',a.nome_social)}${field('data_nascimento','Data de nascimento',a.data_nascimento,'date')}${field('cpf','CPF',a.cpf)}${field('rg','RG',a.rg)}${field('orgao_expedidor','Órgão expedidor',a.orgao_expedidor)}${selectField('estado_civil','Estado civil',a.estado_civil,['Solteiro(a)','Casado(a)','União estável','Separado(a)','Divorciado(a)','Viúvo(a)'])}${selectField('genero','Sexo/gênero',a.genero,['Feminino','Masculino','Não binário','Outro','Prefiro não informar'])}${field('nacionalidade','Nacionalidade',a.nacionalidade)}${field('naturalidade','Naturalidade',a.naturalidade)}${field('nome_mae','Nome da mãe',a.nome_mae)}${field('nome_pai','Nome do pai',a.nome_pai)}<div><label>Foto do acadêmico</label><input type="file" name="foto" accept="image/*"></div><div><label>Idade calculada</label><input disabled value="${esc(age(a.data_nascimento))}"></div></div>
  <h3>Contatos e endereço</h3><div class="form-grid">${field('telefone','Telefone principal',a.telefone)}${field('whatsapp','WhatsApp',a.whatsapp)}${field('email','E-mail',a.email)}${field('telefone_emergencia','Telefone de emergência',a.telefone_emergencia)}${field('contato_emergencia','Nome do contato',a.contato_emergencia)}${field('parentesco_emergencia','Grau de parentesco',a.parentesco_emergencia)}${field('cep','CEP',a.cep)}${field('rua','Rua',a.rua)}${field('numero','Número',a.numero)}${field('complemento','Complemento',a.complemento)}${field('bairro','Bairro',a.bairro)}${field('cidade','Cidade',a.cidade)}${field('estado','Estado',a.estado)}${field('referencia','Ponto de referência',a.referencia)}</div>
  <h3>Informações acadêmicas</h3><div class="form-grid"><div><label>Situação da matrícula</label><select name="situacao">${sel()}</select></div>${selectField('turma','Turma',a.turma,['Educador Político Social do Envelhecimento Humano','Gestor de Projetos de Educação Intergeracional'])}${field('ano_ingresso','Ano de ingresso',a.ano_ingresso)}${selectField('turno','Turno',a.turno,['Matutino','Vespertino'])}${selectField('unidade','Unidade/polo',a.unidade,['Campo Grande','Moreninha','UMA Quilombola','UMA Indígena'])}${field('professor_responsavel','Professor ou responsável',a.professor_responsavel)}<div class="wide"><label>Observações administrativas</label><textarea name="observacoes_admin">${esc(a.observacoes_admin)}</textarea></div></div>
  <h3>Saúde e acessibilidade</h3><div class="form-grid"><div class="wide"><label>Necessidade específica de acessibilidade</label><textarea name="acessibilidade">${esc(a.acessibilidade)}</textarea></div><div class="wide"><label>Usa medicamento contínuo</label><textarea name="medicamento">${esc(a.medicamento)}</textarea></div><div class="wide"><label>Condição de saúde</label><textarea name="condicao_saude">${esc(a.condicao_saude)}</textarea></div><div class="wide"><label>Alergias</label><textarea name="alergias">${esc(a.alergias)}</textarea></div><div class="wide"><label>Observações de cuidado</label><textarea name="observacoes_cuidado">${esc(a.observacoes_cuidado)}</textarea></div><div class="wide"><label><input type="checkbox" name="consentimento_lgpd" value="1" ${a.consentimento_lgpd ? 'checked' : ''}> Aceite de consentimento para coleta e uso dos dados</label></div></div><button class="btn">${submitLabel}</button></form>
  <script>
  (() => {
    const form = document.querySelector('[data-autosave-matricula]');
    if (!form) return;
    const key = 'uma-rascunho:' + location.pathname + location.search;
    try {
      const draft = JSON.parse(localStorage.getItem(key) || 'null');
      if (draft) {
        for (const [name, saved] of Object.entries(draft)) {
          const control = form.elements.namedItem(name);
          if (!control || control.type === 'file') continue;
          if (control.type === 'checkbox') control.checked = saved === true;
          else control.value = saved;
        }
      }
    } catch {}
    const saveDraft = () => {
      const draft = {};
      for (const control of form.elements) {
        if (!control.name || control.type === 'file') continue;
        draft[control.name] = control.type === 'checkbox' ? control.checked : control.value;
      }
      localStorage.setItem(key, JSON.stringify(draft));
    };
    form.addEventListener('input', saveDraft);
    form.addEventListener('change', saveDraft);
    form.addEventListener('submit', () => localStorage.removeItem(key));
  })();
  </script>`;
}

async function saveAcademic(req, res, existingId = null) {
  const db = await loadDb();
  const { fields, files } = await parseBody(req);
  const actor = currentUser(req);
  const existing = existingId ? db.academicos.find(item => item.id === Number(existingId)) : null;
  if (existingId && !existing) return send(res, 404, 'Acadêmico não encontrado.');
  const a = existing || { id: id(db, 'academicos'), data_matricula: now() };
  const before = { ...a };
  for (const f of academicFields) a[f] = fields[f] || '';
  if (existing && actor?.perfil === 'academico') {
    a.tipo_vinculo = before.tipo_vinculo || 'aluno';
    a.situacao = before.situacao || 'pendente';
    a.turma = before.turma || '';
    a.ano_ingresso = before.ano_ingresso || '';
    a.unidade = before.unidade || '';
    a.professor_responsavel = before.professor_responsavel || '';
    a.observacoes_admin = before.observacoes_admin || '';
  }
  a.consentimento_lgpd = fields.consentimento_lgpd === '1';
  a.consentimento_data = a.consentimento_lgpd ? now() : '';
  const photo = await saveUpload(files.foto, 'fotos');
  if (photo) a.foto = photo;
  if (!existing) db.academicos.push(a);
  if (!existing && (a.email || a.cpf)) {
    const login = a.email || `${cpfDigits(a.cpf)}@academico.uma`;
    const senha = `uma${cpfDigits(a.cpf).slice(-4) || Math.floor(1000 + Math.random() * 9000)}`;
    if (!db.usuarios.some(u => u.email === login)) {
      const perfil = a.tipo_vinculo === 'professor' ? 'professor' : 'academico';
      const u = { id: id(db, 'usuarios'), nome: a.nome_completo, email: login, senha_hash: hashPassword(senha), perfil, status: 'ativo', data_criacao: now() };
      db.usuarios.push(u);
      a.usuario_id = u.id;
      a.acesso_gerado = { login, senha };
    }
  }
  db.logs.push({ id: id(db, 'logs'), usuario_id: actor.id, acao_realizada: existing ? 'editar_academico' : 'criar_academico', data_hora: now(), descricao: `Acadêmico ${a.id}` });
  await saveDb(db);
  redirect(res, `/ficha?id=${a.id}`);
}

async function excluirAcademico(req, res) {
  const actor = ensure(req, res, ['administrador']);
  if (!actor) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const academicoId = Number(url.searchParams.get('id'));
  const academico = db.academicos.find(a => a.id === academicoId);
  if (!academico) return send(res, 404, 'Cadastro não encontrado.');

  db.academicos = db.academicos.filter(a => a.id !== academicoId);
  db.documentos = db.documentos.filter(d => d.academico_id !== academicoId);
  db.presencas = db.presencas.filter(p => p.academico_id !== academicoId);
  if (academico.usuario_id) {
    db.usuarios = db.usuarios.filter(u => u.id !== academico.usuario_id);
  }
  db.logs.push({ id: id(db, 'logs'), usuario_id: actor.id, acao_realizada: 'excluir_academico', data_hora: now(), descricao: `Acadêmico ${academicoId} - ${academico.nome_completo}` });
  await saveDb(db);
  redirect(res, '/academicos');
}

async function academics(req, res) {
  if (!ensure(req, res, ['administrador', 'professor'])) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const query = Object.fromEntries(url.searchParams);
  const rows = db.academicos.filter(a => ['nome','cpf','turma','cidade','bairro','situacao'].every(k => !query[k] || String(a[k === 'nome' ? 'nome_completo' : k] || '').toLowerCase().includes(query[k].toLowerCase())));
  const user = currentUser(req);
  const table = rows.map(a => `<tr><td><img class="avatar" src="${esc(a.foto || '/assets/avatar.svg')}"></td><td>${esc(a.nome_completo)}</td><td>${maskCpf(a.cpf)}</td><td>${esc(a.turma)}</td><td><span class="badge ${esc(a.situacao)}">${esc(a.situacao)}</span></td><td class="actions"><a class="btn small" href="/ficha?id=${a.id}">Ver ficha</a>${user.perfil === 'administrador' ? `<a class="btn small secondary" href="/editar?id=${a.id}">Editar</a>` : ''}</td></tr>`).join('');
  send(res, 200, layout(req, 'Acadêmicos', `<div class="page-title"><div><h2>Busca de acadêmicos</h2><p>Consulte por nome, CPF, turma, cidade, bairro e situação.</p></div><a class="btn" href="/matricula">Nova matrícula</a></div><form class="card form-grid"><div><label>Nome</label><input name="nome" value="${esc(query.nome)}"></div><div><label>CPF</label><input name="cpf" value="${esc(query.cpf)}"></div><div><label>Turma</label><input name="turma" value="${esc(query.turma)}"></div><div><label>Situação</label><input name="situacao" value="${esc(query.situacao)}"></div><div><label>Cidade</label><input name="cidade" value="${esc(query.cidade)}"></div><div><label>Bairro</label><input name="bairro" value="${esc(query.bairro)}"></div><div><label>&nbsp;</label><button class="btn">Buscar</button></div></form><div class="table-wrap" style="margin-top:16px"><table><tr><th>Foto</th><th>Nome</th><th>CPF</th><th>Turma</th><th>Situação</th><th>Ações</th></tr>${table}</table></div>`));
}

async function ficha(req, res) {
  const user = ensure(req, res, ['administrador', 'professor', 'academico']);
  if (!user) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const a = db.academicos.find(x => x.id === Number(url.searchParams.get('id')));
  if (!a) return send(res, 404, 'Acadêmico não encontrado.');
  const isOwner = user.perfil === 'academico' && (a.usuario_id === user.id || String(a.email || '').toLowerCase() === String(user.email || '').toLowerCase());
  if (user.perfil === 'academico' && !isOwner) return send(res, 403, 'Aluno só pode acessar a própria ficha.');
  const canEdit = user.perfil === 'administrador' || isOwner;
  const canSendDocs = user.perfil === 'administrador' || isOwner;
  const docs = db.documentos.filter(d => d.academico_id === a.id);
  const presencas = db.presencas.filter(p => p.academico_id === a.id).map(p => ({ ...p, atividade: db.atividades.find(at => at.id === p.atividade_id) })).sort((x, y) => presenceEntry(y).localeCompare(presenceEntry(x)));
  const docsHtml = docs.map(d => `<tr><td>${esc(d.tipo_documento)}</td><td><span class="badge ${esc(d.status)}">${esc(d.status)}</span></td><td>${d.arquivo_url ? `<a href="${esc(d.arquivo_url)}" target="_blank">Abrir</a>` : '-'}</td><td>${esc(d.observacao)}</td></tr>`).join('');
  const presHtml = presencas.map(p => `<tr><td>${esc(presenceEntry(p).slice(0,10))}</td><td>${esc(p.atividade?.evento_nome || p.atividade?.nome)}</td><td>${esc(p.atividade?.nome)}</td><td>${esc(p.atividade?.tipo)}</td><td>${esc(p.atividade?.local)}</td><td>${esc(presenceEntry(p))}</td><td>${esc(presenceExit(p) || 'Pendente')}</td><td>${esc(presenceMinutes(p) === '' ? '-' : presenceMinutes(p) + ' min')}</td><td><span class="badge presente">${esc(presenceStatus(p))}</span></td></tr>`).join('');
  const acesso = a.acesso_gerado ? `<div class="hint"><strong>Acesso acadêmico gerado:</strong> login ${esc(a.acesso_gerado.login)} / senha provisória ${esc(a.acesso_gerado.senha)}</div>` : '';
  const actions = `<a class="btn secondary" href="javascript:window.print()">Imprimir/PDF</a>${canEdit ? `<a class="btn secondary" href="/editar?id=${a.id}">Editar</a>` : ''}`;
  const docForm = canSendDocs ? `<form method="post" action="/documento?id=${a.id}" enctype="multipart/form-data" class="form-grid"><div><label>Tipo</label><select name="tipo_documento"><option>RG</option><option>CPF</option><option>Comprovante de residência</option><option>Foto 3x4 ou atual</option><option>Cartão do SUS</option><option>Termo de autorização de uso de imagem</option><option>Termo de matrícula assinado</option><option>Outros documentos</option></select></div><div><label>Arquivo</label><input type="file" name="arquivo"></div>${user.perfil === 'administrador' ? '<div><label>Status</label><select name="status"><option>pendente</option><option>enviado</option><option>aprovado</option><option>reenviar</option></select></div><div class="wide"><label>Observação</label><textarea name="observacao"></textarea></div>' : '<input type="hidden" name="status" value="enviado"><div class="wide"><label>Observação</label><textarea name="observacao" placeholder="Observação opcional"></textarea></div>'}<button class="btn">Adicionar documento</button></form>` : '<div class="hint">Professor/monitor pode consultar os documentos listados, mas não pode enviar ou editar arquivos.</div>';
  const tabs = '<div class="tabs"><a class="active" href="#dados">Dados do aluno</a><a href="#documentos">Documentos</a><a href="#presenca">Histórico de presença</a><a href="#observacoes">Observações</a></div>';
  send(res, 200, layout(req, 'Ficha individual', `${acesso}<div class="page-title"><div><h2>Ficha individual</h2><p>${esc(a.nome_completo)} - CPF ${maskCpf(a.cpf)}</p></div><div class="actions">${actions}</div></div>${tabs}<div id="dados" class="grid two"><div class="card"><img class="avatar" style="width:120px;height:120px" src="${esc(a.foto || '/assets/avatar.svg')}"><h3>${esc(a.nome_completo)}</h3><p>Tipo: ${esc(a.tipo_vinculo || 'aluno')}</p><p>Nome social: ${esc(a.nome_social)}</p><p>Nascimento: ${esc(a.data_nascimento)} (${age(a.data_nascimento)} anos)</p><p>Turma: ${esc(a.turma)}</p><p>Situação: <span class="badge ${esc(a.situacao)}">${esc(a.situacao)}</span></p><p>Consentimento LGPD: ${a.consentimento_lgpd ? 'sim' : 'não registrado'}</p></div><div class="card"><h3>Contato e endereço</h3><p>${esc(a.telefone)} / ${esc(a.whatsapp)}</p><p>${esc(a.email)}</p><p>${esc(a.rua)}, ${esc(a.numero)} - ${esc(a.bairro)}, ${esc(a.cidade)}-${esc(a.estado)}</p><p>Emergência: ${esc(a.contato_emergencia)} - ${esc(a.telefone_emergencia)}</p></div></div><div id="documentos" class="card" style="margin-top:16px"><h3>Documentos</h3>${docForm}<div class="table-wrap"><table><tr><th>Tipo</th><th>Status</th><th>Arquivo</th><th>Observação</th></tr>${docsHtml}</table></div></div><div id="presenca" class="card" style="margin-top:16px"><h3>Histórico de presença do aluno</h3><div class="table-wrap"><table><tr><th>Data</th><th>Evento</th><th>Atividade/dia</th><th>Tipo</th><th>Local</th><th>Entrada</th><th>Saída</th><th>Permanência</th><th>Status</th></tr>${presHtml}</table></div></div><div id="observacoes" class="card" style="margin-top:16px"><h3>Observações pedagógicas e administrativas</h3><p>${esc(a.observacoes_admin)}</p><h3>Saúde e acessibilidade</h3><p>${esc([a.acessibilidade,a.medicamento,a.condicao_saude,a.alergias,a.observacoes_cuidado].filter(Boolean).join(' | '))}</p></div>`));
}

async function documento(req, res) {
  const user = ensure(req, res, ['administrador', 'academico']);
  if (!user) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const academicoId = Number(url.searchParams.get('id'));
  const acad = db.academicos.find(a => a.id === academicoId);
  const isOwner = user.perfil === 'academico' && acad && (acad.usuario_id === user.id || String(acad.email || '').toLowerCase() === String(user.email || '').toLowerCase());
  if (user.perfil !== 'administrador' && !isOwner) return send(res, 403, 'Aluno só pode enviar documentos para a própria ficha.');
  const { fields, files } = await parseBody(req);
  const status = user.perfil === 'administrador' ? (fields.status || 'pendente') : 'enviado';
  const arquivoUrl = await saveUpload(files.arquivo, 'docs');
  db.documentos.push({ id: id(db, 'documentos'), academico_id: academicoId, tipo_documento: fields.tipo_documento, arquivo_url: arquivoUrl, status, observacao: fields.observacao || '', data_envio: now(), data_aprovacao: status === 'aprovado' ? now() : '' });
  await saveDb(db);
  redirect(res, `/ficha?id=${academicoId}`);
}

async function atividades(req, res) {
  if (!ensure(req, res, ['administrador', 'professor'])) return;
  const db = await loadDb();
  const rows = db.atividades
    .sort((a, b) => String(a.semestre || '').localeCompare(String(b.semestre || '')) || String(a.evento_nome || '').localeCompare(String(b.evento_nome || '')) || String(a.data || '').localeCompare(String(b.data || '')))
    .map(a => `<tr><td>${esc(a.semestre || '-')}</td><td>${esc(a.evento_nome || a.nome)}</td><td>${esc(a.nome)}</td><td>${esc(a.professor_dia || a.responsavel)}</td><td>${esc(a.data)}</td><td>${db.presencas.filter(p => p.atividade_id === a.id).length}</td><td class="actions"><a class="btn small" href="/atividade?id=${a.id}">Abrir</a><a class="btn small secondary" href="/atividade-editar?id=${a.id}">Editar dia</a></td></tr>`).join('');
  send(res, 200, layout(req, 'QR Presença', `<div class="page-title"><div><h2>Presença por QR Code</h2><p>Eventos unificados por semestre, com listas editáveis por dia e professor.</p></div><a class="btn" href="/atividade-nova">Criar lista do evento</a></div><div class="table-wrap"><table><tr><th>Semestre</th><th>Evento</th><th>Lista/dia</th><th>Professor</th><th>Data</th><th>Registros</th><th>Ações</th></tr>${rows}</table></div>`));
}

function atividadeForm(a = {}) {
  return `<form method="post" class="card form-grid"><div><label>Semestre</label><select name="semestre"><option ${a.semestre === '1º semestre' ? 'selected' : ''}>1º semestre</option><option ${a.semestre === '2º semestre' ? 'selected' : ''}>2º semestre</option></select></div><div class="wide"><label>Nome do evento ou programa</label><input name="evento_nome" value="${esc(a.evento_nome)}" placeholder="Ex.: Aulas regulares 2026/1, Semana Cultural UMA" required></div><div class="wide"><label>Nome da aula/atividade</label><input name="nome" value="${esc(a.nome)}" placeholder="Ex.: Aula 03, Oficina de memória, Viagem Palmas" required></div><div><label>Tipo</label><select name="tipo">${['aula','oficina','viagem','evento','reunião','palestra','intervenção','ensaio','apresentação cultural','outro'].map(o => `<option ${a.tipo === o ? 'selected' : ''}>${o}</option>`).join('')}</select></div>${field('data','Data',a.data,'date')}${field('horario_inicio','Horário previsto de início',a.horario_inicio,'time')}${field('horario_fim','Horário previsto de término',a.horario_fim,'time')}${field('local','Local',a.local)}${field('responsavel','Responsável geral',a.responsavel)}${field('professor_dia','Professor do dia/lista',a.professor_dia)}${field('turma','Turma ou grupo',a.turma)}<div><label><input type="checkbox" name="certificavel" value="1" ${a.certificavel === '1' || a.certificavel === true ? 'checked' : ''}> Atividade válida para certificado</label></div>${field('carga_horaria_certificado','Carga horária prevista (horas)',a.carga_horaria_certificado,'number')}<div class="wide"><label>Observações</label><textarea name="observacoes">${esc(a.observacoes)}</textarea></div><button class="btn">Salvar e gerar QR Code</button></form>`;
}

function atividadeNova(req, res) {
  if (!ensure(req, res, ['administrador', 'professor'])) return;
  send(res, 200, layout(req, 'Criar lista de presença', `<div class="page-title"><div><h2>Criar lista de presença</h2><p>Vincule a lista a um evento semestral e informe o professor do dia.</p></div></div>${atividadeForm()}`));
}

async function saveAtividade(req, res) {
  if (!ensure(req, res, ['administrador', 'professor'])) return;
  const db = await loadDb();
  const { fields } = await parseBody(req);
  fields.certificavel = fields.certificavel === '1';
  const activity = { id: id(db, 'atividades'), ...fields, qr_code: crypto.randomBytes(12).toString('hex'), status: 'aberta' };
  db.atividades.push(activity);
  await saveDb(db);
  redirect(res, `/atividade?id=${activity.id}`);
}

async function updateAtividade(req, res) {
  if (!ensure(req, res, ['administrador', 'professor'])) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const activity = db.atividades.find(x => x.id === Number(url.searchParams.get('id')));
  if (!activity) return send(res, 404, 'Atividade não encontrada.');
  const { fields } = await parseBody(req);
  fields.certificavel = fields.certificavel === '1';
  Object.assign(activity, fields);
  activity.qr_code ||= crypto.randomBytes(12).toString('hex');
  activity.status ||= 'aberta';
  await saveDb(db);
  redirect(res, `/atividade?id=${activity.id}`);
}

async function atividade(req, res) {
  if (!ensure(req, res, ['administrador', 'professor'])) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const a = db.atividades.find(x => x.id === Number(url.searchParams.get('id')));
  if (!a) return send(res, 404, 'Atividade não encontrada.');
  const base = publicBaseUrl(req);
  const link = `${base}/presenca?code=${a.qr_code}`;
  const alternativeLinks = lanAddresses()
    .map(item => `http://${item.address}:${PORT}/presenca?code=${a.qr_code}`)
    .filter((value, index, arr) => arr.indexOf(value) === index);
  const alternatives = alternativeLinks.map(value => `<li><a href="${esc(value)}">${esc(value)}</a></li>`).join('');
  const qr = `https://api.qrserver.com/v1/create-qr-code/?size=260x260&data=${encodeURIComponent(link)}`;
  const rows = db.presencas.filter(p => p.atividade_id === a.id).map(p => {
    const ac = db.academicos.find(x => x.id === p.academico_id);
    return `<tr><td>${esc(ac?.nome_completo)}</td><td>${maskCpf(ac?.cpf)}</td><td>${esc(presenceEntry(p))}</td><td>${esc(presenceExit(p) || 'Pendente')}</td><td>${esc(presenceMinutes(p) === '' ? '-' : presenceMinutes(p) + ' min')}</td><td><span class="badge presente">${esc(presenceStatus(p))}</span></td></tr>`;
  }).join('');
  send(res, 200, layout(req, 'Atividade', `<div class="page-title"><div><h2>${esc(a.evento_nome || a.nome)}</h2><p>${esc(a.semestre || '')} - ${esc(a.nome)} - ${esc(a.tipo)} em ${esc(a.data)} - professor: ${esc(a.professor_dia || a.responsavel)}</p></div><a class="btn secondary" href="/atividade-editar?id=${a.id}">Editar lista</a></div><div class="card qrbox"><img src="${qr}" alt="QR Code"><div><h3>QR Code de entrada e saída</h3><p>Use o mesmo QR no início e no final. O aluno escolhe a ação, informa CPF e nascimento e o sistema registra os dois horários.</p><p><a href="${esc(link)}">${esc(link)}</a></p>${a.certificavel ? `<p><strong>Válida para certificado:</strong> ${esc(a.carga_horaria_certificado || 'carga calculada pela permanência')} hora(s).</p>` : ''}${alternatives ? `<details><summary>Links alternativos da rede local</summary><ul>${alternatives}</ul></details>` : ''}</div></div><h3>Presenças registradas</h3><div class="table-wrap"><table><tr><th>Acadêmico</th><th>CPF</th><th>Entrada</th><th>Saída</th><th>Permanência</th><th>Status</th></tr>${rows}</table></div>`));
}

async function historicoPresenca(req, res) {
  if (!ensure(req, res, ['administrador', 'professor'])) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const filtros = Object.fromEntries(url.searchParams);
  let rows = db.presencas.map(p => {
    const ac = db.academicos.find(a => a.id === p.academico_id) || {};
    const at = db.atividades.find(a => a.id === p.atividade_id) || {};
    return { ...p, aluno: ac.nome_completo || '', cpf: ac.cpf || '', turma: ac.turma || '', evento: at.evento_nome || at.nome || '', lista: at.nome || '', semestre: at.semestre || '', professor: at.professor_dia || at.responsavel || '', data: at.data || '', tipo: at.tipo || '', local: at.local || '' };
  });
  rows = rows.filter(r =>
    (!filtros.aluno || r.aluno.toLowerCase().includes(filtros.aluno.toLowerCase())) &&
    (!filtros.evento || r.evento.toLowerCase().includes(filtros.evento.toLowerCase())) &&
    (!filtros.semestre || r.semestre === filtros.semestre) &&
    (!filtros.professor || r.professor.toLowerCase().includes(filtros.professor.toLowerCase())) &&
    (!filtros.data || r.data === filtros.data) &&
    (!filtros.turma || r.turma.toLowerCase().includes(filtros.turma.toLowerCase()))
  ).sort((a, b) => presenceEntry(b).localeCompare(presenceEntry(a)));
  const table = rows.map(r => `<tr><td>${esc(r.data)}</td><td>${esc(r.aluno)}</td><td>${maskCpf(r.cpf)}</td><td>${esc(r.turma)}</td><td>${esc(r.semestre)}</td><td>${esc(r.evento)}</td><td>${esc(r.lista)}</td><td>${esc(r.professor)}</td><td>${esc(presenceEntry(r))}</td><td>${esc(presenceExit(r) || 'Pendente')}</td><td>${esc(presenceMinutes(r) === '' ? '-' : presenceMinutes(r) + ' min')}</td><td><span class="badge presente">${esc(presenceStatus(r))}</span></td></tr>`).join('');
  const form = `<form class="card form-grid"><div><label>Aluno</label><input name="aluno" value="${esc(filtros.aluno)}"></div><div><label>Evento</label><input name="evento" value="${esc(filtros.evento)}"></div><div><label>Semestre</label><select name="semestre"><option value="">Todos</option><option ${filtros.semestre === '1º semestre' ? 'selected' : ''}>1º semestre</option><option ${filtros.semestre === '2º semestre' ? 'selected' : ''}>2º semestre</option></select></div><div><label>Professor</label><input name="professor" value="${esc(filtros.professor)}"></div><div><label>Turma</label><input name="turma" value="${esc(filtros.turma)}"></div><div><label>Data do evento</label><input type="date" name="data" value="${esc(filtros.data)}"></div><div><label>&nbsp;</label><button class="btn">Filtrar</button></div></form>`;
  send(res, 200, layout(req, 'Histórico geral de presença', `<div class="page-title"><div><h2>Histórico geral de presença</h2><p>Consulta unificada por aluno, semestre, aula, evento e professor, com entrada, saída e permanência.</p></div><a class="btn secondary" href="/relatorio.csv?tipo=presenca">Exportar CSV</a></div>${form}<div class="table-wrap" style="margin-top:16px"><table><tr><th>Data</th><th>Aluno</th><th>CPF</th><th>Turma</th><th>Semestre</th><th>Evento</th><th>Lista/dia</th><th>Professor</th><th>Entrada</th><th>Saída</th><th>Permanência</th><th>Status</th></tr>${table}</table></div>`));
}

async function registrarPresenca(req, res, code) {
  const db = await loadDb();
  const a = db.atividades.find(x => x.qr_code === code);
  let message = '';
  if (req.method === 'POST' && a) {
    const { fields } = await parseBody(req);
    const ac = db.academicos.find(x => cpfDigits(x.cpf) === cpfDigits(fields.cpf) && x.data_nascimento === fields.data_nascimento && x.situacao !== 'arquivada');
    if (!ac) {
      message = '<div class="error">Não encontramos sua matrícula com esses dados.</div>';
    } else {
      const registro = db.presencas.find(p => p.atividade_id === a.id && p.academico_id === ac.id);
      if (fields.acao === 'entrada') {
        if (registro) {
          message = `<div class="hint">Sua entrada já foi registrada em ${esc(presenceEntry(registro))}.</div>`;
        } else {
          const entrada = now();
          db.presencas.push({ id: id(db, 'presencas'), atividade_id: a.id, academico_id: ac.id, data_hora_registro: entrada, hora_entrada: entrada, hora_saida: '', status: 'aguardando saída', observacao: 'Entrada via QR Code' });
          await saveDb(db);
          message = `<div class="success">Entrada registrada com sucesso às ${esc(entrada.slice(11, 16))}.</div>`;
        }
      } else if (fields.acao === 'saida') {
        if (!registro) {
          message = '<div class="error">Não há entrada registrada. Registre a entrada antes da saída.</div>';
        } else if (presenceExit(registro)) {
          message = `<div class="hint">Sua saída já foi registrada em ${esc(presenceExit(registro))}.</div>`;
        } else {
          registro.hora_entrada ||= registro.data_hora_registro || now();
          registro.hora_saida = now();
          registro.status = 'presença concluída';
          registro.observacao = 'Entrada e saída registradas via QR Code';
          registro.duracao_minutos = presenceMinutes(registro);
          await saveDb(db);
          message = `<div class="success">Saída registrada às ${esc(registro.hora_saida.slice(11, 16))}. Permanência: ${esc(registro.duracao_minutos)} minutos.</div>`;
        }
      } else {
        message = '<div class="error">Escolha registrar entrada ou registrar saída.</div>';
      }
    }
  }
  if (!a) return send(res, 404, loginShell('QR Code inválido ou expirado.'));
  send(res, 200, loginShell(`${message}<div class="brand"><div class="brand-mark">UMA</div><div><h1>Controle de presença</h1><p>${esc(a.evento_nome || '')} — ${esc(a.nome)} — ${esc(a.data)}</p></div></div><form method="post"><label>CPF</label><input name="cpf" required inputmode="numeric"><label>Data de nascimento</label><input type="date" name="data_nascimento" required><p class="footer-note">Na chegada, registre a entrada. Ao final da aula ou evento, leia o mesmo QR novamente e registre a saída.</p><div class="actions" style="margin-top:16px"><button class="btn" name="acao" value="entrada">Registrar entrada</button><button class="btn secondary" name="acao" value="saida">Registrar saída</button></div></form>`));
}

function loginShell(content) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>UMA</title><link rel="stylesheet" href="/assets/app.css"></head><body><div class="login-page"><div class="login-card">${content}</div></div></body></html>`;
}

function relatorios(req, res) {
  if (!ensure(req, res, ['administrador'])) return;
  const links = [['geral','Lista geral de acadêmicos'],['ativos','Acadêmicos ativos'],['docs','Documentos pendentes'],['presenca','Presença por atividade'],['emergencia','Contatos de emergência'],['pendentes','Matrículas pendentes']].map(([k,l]) => `<a class="card" href="/relatorio.csv?tipo=${k}"><h3>${l}</h3><p>Baixar CSV</p></a>`).join('');
  send(res, 200, layout(req, 'Relatórios', `<div class="page-title"><div><h2>Relatórios</h2><p>Arquivos CSV compatíveis com Excel. PDF pela opção Imprimir.</p></div></div><div class="grid three">${links}</div>`));
}

async function csv(req, res) {
  if (!ensure(req, res, ['administrador'])) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const tipo = url.searchParams.get('tipo') || 'geral';
  let rows = db.academicos;
  if (tipo === 'ativos') rows = rows.filter(a => a.situacao === 'ativa');
  if (tipo === 'pendentes') rows = rows.filter(a => a.situacao === 'pendente');
  if (tipo === 'docs') rows = db.documentos.map(d => ({ ...d, academico: db.academicos.find(a => a.id === d.academico_id)?.nome_completo })).filter(d => ['pendente', 'reenviar'].includes(d.status));
  if (tipo === 'presenca') rows = db.presencas.map(p => {
    const atividade = db.atividades.find(a => a.id === p.atividade_id) || {};
    const academico = db.academicos.find(a => a.id === p.academico_id) || {};
    return {
      academico: academico.nome_completo,
      cpf: academico.cpf,
      evento: atividade.evento_nome || atividade.nome,
      atividade: atividade.nome,
      tipo: atividade.tipo,
      data: atividade.data,
      entrada: presenceEntry(p),
      saida: presenceExit(p),
      permanencia_minutos: presenceMinutes(p),
      certificavel: atividade.certificavel ? 'sim' : 'não',
      status: presenceStatus(p)
    };
  });
  const keys = rows[0] ? Object.keys(rows[0]).filter(k => !['senha_hash','acesso_gerado'].includes(k)) : ['sem_dados'];
  const lines = [keys.join(';'), ...rows.map(r => keys.map(k => `"${String(r[k] ?? '').replace(/"/g, '""')}"`).join(';'))];
  send(res, 200, lines.join('\n'), 'text/csv; charset=utf-8');
}

function simpleModule(req, res, title) {
  if (!ensure(req, res, ['administrador'])) return;
  send(res, 200, layout(req, title, `<div class="page-title"><div><h2>${title}</h2><p>Módulo preparado para a próxima etapa de detalhamento.</p></div></div><div class="card"><p>Use os módulos de matrícula, ficha, QR Code e relatórios para a operação principal. Esta área já está reservada para expansão.</p></div>`));
}

async function usuarios(req, res) {
  if (!ensure(req, res, ['administrador'])) return;
  const db = await loadDb();
  const rows = db.usuarios.map(u => `<tr><td>${esc(u.nome)}</td><td>${esc(u.email)}</td><td>${u.perfil === 'academico' ? 'aluno' : esc(u.perfil)}</td><td><span class="badge">${esc(u.status)}</span></td><td>${esc(u.data_criacao)}</td><td class="actions"><a class="btn small secondary" href="/usuario-editar?id=${u.id}">Editar</a><form method="post" action="/usuario-excluir?id=${u.id}" onsubmit="return confirm('Excluir este usuário?')" style="display:inline"><button class="btn small danger">Excluir</button></form></td></tr>`).join('');
  send(res, 200, layout(req, 'Usuários', `<div class="page-title"><div><h2>Cadastro de usuários</h2><p>Defina se o acesso será de aluno ou professor. Administrador mantém controle total.</p></div></div><form method="post" class="card form-grid"><div><label>Tipo de usuário</label><select name="perfil"><option value="academico">Aluno/acadêmico</option><option value="professor">Professor/monitor</option><option value="administrador">Administrador</option></select></div><div><label>Nome</label><input name="nome" required></div><div><label>E-mail ou usuário</label><input name="email" required></div><div><label>Senha provisória</label><input name="senha" required></div><div><label>Status</label><select name="status"><option>ativo</option><option>inativo</option></select></div><button class="btn">Criar usuário</button></form><div class="table-wrap" style="margin-top:16px"><table><tr><th>Nome</th><th>E-mail/usuário</th><th>Tipo</th><th>Status</th><th>Criação</th><th>Ações</th></tr>${rows}</table></div>`));
}

async function salvarUsuario(req, res) {
  if (!ensure(req, res, ['administrador'])) return;
  const db = await loadDb();
  const { fields } = await parseBody(req);
  if (db.usuarios.some(u => String(u.email).toLowerCase() === String(fields.email).toLowerCase())) {
    return send(res, 200, layout(req, 'Usuários', '<div class="error">Já existe usuário com esse e-mail/nome de acesso.</div><p><a class="btn secondary" href="/usuarios">Voltar</a></p>'));
  }
  db.usuarios.push({ id: id(db, 'usuarios'), nome: fields.nome, email: fields.email, senha_hash: hashPassword(fields.senha), perfil: fields.perfil, status: fields.status || 'ativo', data_criacao: now() });
  await saveDb(db);
  redirect(res, '/usuarios');
}

function userForm(u) {
  const opt = value => `<option value="${value}" ${u.perfil === value ? 'selected' : ''}>${value === 'academico' ? 'Aluno/acadêmico' : value === 'professor' ? 'Professor/monitor' : 'Administrador'}</option>`;
  return `<form method="post" class="card form-grid"><div><label>Tipo de usuário</label><select name="perfil">${opt('academico')}${opt('professor')}${opt('administrador')}</select></div><div><label>Nome</label><input name="nome" value="${esc(u.nome)}" required></div><div><label>E-mail ou usuário</label><input name="email" value="${esc(u.email)}" required></div><div><label>Nova senha</label><input name="senha" placeholder="Deixe em branco para manter"></div><div><label>Status</label><select name="status"><option ${u.status === 'ativo' ? 'selected' : ''}>ativo</option><option ${u.status === 'inativo' ? 'selected' : ''}>inativo</option></select></div><button class="btn">Salvar alterações</button><a class="btn secondary" href="/usuarios">Cancelar</a></form>`;
}

async function editarUsuario(req, res) {
  if (!ensure(req, res, ['administrador'])) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const u = db.usuarios.find(item => item.id === Number(url.searchParams.get('id')));
  if (!u) return send(res, 404, 'Usuário não encontrado.');
  send(res, 200, layout(req, 'Editar usuário', `<div class="page-title"><div><h2>Editar usuário</h2><p>${esc(u.nome)}</p></div></div>${userForm(u)}`));
}

async function salvarEdicaoUsuario(req, res) {
  const actor = ensure(req, res, ['administrador']);
  if (!actor) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const u = db.usuarios.find(item => item.id === Number(url.searchParams.get('id')));
  if (!u) return send(res, 404, 'Usuário não encontrado.');
  const { fields } = await parseBody(req);
  const duplicate = db.usuarios.find(item => item.id !== u.id && String(item.email).toLowerCase() === String(fields.email).toLowerCase());
  if (duplicate) return send(res, 200, layout(req, 'Editar usuário', '<div class="error">Já existe outro usuário com esse e-mail/nome de acesso.</div><p><a class="btn secondary" href="/usuarios">Voltar</a></p>'));
  u.nome = fields.nome || u.nome;
  u.email = fields.email || u.email;
  u.perfil = fields.perfil || u.perfil;
  u.status = fields.status || u.status;
  if (fields.senha) u.senha_hash = hashPassword(fields.senha);
  db.logs.push({ id: id(db, 'logs'), usuario_id: actor.id, acao_realizada: 'editar_usuario', data_hora: now(), descricao: `Usuário ${u.id}` });
  await saveDb(db);
  if (actor.id === u.id) {
    for (const [sid, sessionUser] of sessions.entries()) {
      if (sessionUser.id === u.id) sessions.set(sid, { id: u.id, nome: u.nome, email: u.email, perfil: u.perfil });
    }
  }
  redirect(res, '/usuarios');
}

async function excluirUsuario(req, res) {
  const actor = ensure(req, res, ['administrador']);
  if (!actor) return;
  const db = await loadDb();
  const url = new URL(req.url, 'http://localhost');
  const userId = Number(url.searchParams.get('id'));
  if (actor.id === userId) return send(res, 200, layout(req, 'Usuários', '<div class="error">Você não pode excluir o próprio usuário enquanto está logado.</div><p><a class="btn secondary" href="/usuarios">Voltar</a></p>'));
  const before = db.usuarios.length;
  db.usuarios = db.usuarios.filter(u => u.id !== userId);
  if (db.usuarios.length === before) return send(res, 404, 'Usuário não encontrado.');
  for (const [sid, sessionUser] of sessions.entries()) if (sessionUser.id === userId) sessions.delete(sid);
  db.logs.push({ id: id(db, 'logs'), usuario_id: actor.id, acao_realizada: 'excluir_usuario', data_hora: now(), descricao: `Usuário ${userId}` });
  await saveDb(db);
  redirect(res, '/usuarios');
}

async function router(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = decodeURIComponent(url.pathname);
  if (pathname === '/health') {
    const db = await loadDb();
    return send(res, 200, JSON.stringify({
      status: 'ok',
      storage: IS_CLOUD ? 'supabase' : 'local',
      academicos: db.academicos.length,
      updated_at: now()
    }), 'application/json; charset=utf-8');
  }
  if (pathname.startsWith('/assets/')) return serveFile(res, path.join(ROOT, pathname));
  if (pathname.startsWith('/uploads/')) return serveUpload(res, pathname.replace('/uploads/', ''));
  if (pathname === '/login' && req.method === 'GET') return send(res, 200, loginPage());
  if (pathname === '/login' && req.method === 'POST') {
    const { fields } = await parseBody(req);
    const db = await loadDb();
    const u = db.usuarios.find(x => x.status === 'ativo' && (x.email === fields.login || x.nome === fields.login));
    if (!u || !verifyPassword(fields.senha, u.senha_hash)) return send(res, 200, loginPage('E-mail, usuário ou senha inválidos.'));
    const sid = createSession({ id: u.id, nome: u.nome, email: u.email, perfil: u.perfil });
    res.writeHead(302, { Location: '/', 'Set-Cookie': `uma_sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${IS_CLOUD ? '; Secure' : ''}` });
    return res.end();
  }
  if (pathname === '/sair') {
    const sid = parseCookies(req).uma_sid;
    if (!IS_CLOUD) sessions.delete(sid);
    res.writeHead(302, { Location: '/login', 'Set-Cookie': 'uma_sid=; Max-Age=0; Path=/' });
    return res.end();
  }
  if (pathname === '/recuperar') return send(res, 200, loginShell('<h1>Recuperação de senha</h1><p>Peça ao administrador para criar uma senha provisória no módulo de usuários.</p><p><a class="btn secondary" href="/login">Voltar</a></p>'));
  if (pathname === '/') return dashboard(req, res);
  if (pathname === '/academicos') return academics(req, res);
  if (pathname === '/matricula' && req.method === 'GET') { if (!ensure(req, res, ['administrador'])) return; return send(res, 200, layout(req, 'Nova matrícula', `<div class="page-title"><div><h2>Cadastro/matrícula de acadêmico</h2><p>Formulário completo em português do Brasil.</p></div></div>${academicForm()}`)); }
  if (pathname === '/matricula' && req.method === 'POST') return saveAcademic(req, res);
  if (pathname === '/editar' && req.method === 'GET') {
    const user = ensure(req, res, ['administrador', 'academico']); if (!user) return;
    const db = await loadDb(); const a = db.academicos.find(x => x.id === Number(url.searchParams.get('id')));
    if (!a) return send(res, 404, 'Cadastro não encontrado.');
    const isOwner = user.perfil === 'academico' && a && (a.usuario_id === user.id || String(a.email || '').toLowerCase() === String(user.email || '').toLowerCase());
    if (user.perfil !== 'administrador' && !isOwner) return send(res, 403, 'Aluno só pode editar o próprio cadastro.');
    const excluir = user.perfil === 'administrador' ? `<form method="post" action="/academico-excluir?id=${a.id}" onsubmit="return confirm('Excluir definitivamente este cadastro e seus documentos e presenças?')" style="margin-top:16px"><button class="btn danger">Excluir cadastro</button></form>` : '';
    return send(res, 200, layout(req, 'Editar matrícula', `<div class="page-title"><div><h2>Editar cadastro</h2><p>${esc(a.nome_completo)}</p></div></div>${academicForm(a)}${excluir}`));
  }
  if (pathname === '/editar' && req.method === 'POST') {
    const user = ensure(req, res, ['administrador', 'academico']); if (!user) return;
    const db = await loadDb(); const a = db.academicos.find(x => x.id === Number(url.searchParams.get('id')));
    const isOwner = user.perfil === 'academico' && a && (a.usuario_id === user.id || String(a.email || '').toLowerCase() === String(user.email || '').toLowerCase());
    if (user.perfil !== 'administrador' && !isOwner) return send(res, 403, 'Aluno só pode editar o próprio cadastro.');
    await saveAcademic(req, res, a.id); return;
  }
  if (pathname === '/academico-excluir' && req.method === 'POST') return excluirAcademico(req, res);
  if (pathname === '/minha-ficha') { const user = ensure(req, res, ['academico']); if (!user) return; const db = await loadDb(); const a = ownAcademic(db, user); if (!a) return send(res, 404, 'Cadastro acadêmico não vinculado.'); req.url = `/ficha?id=${a.id}`; return ficha(req, res); }
  if (pathname === '/ficha') return ficha(req, res);
  if (pathname === '/documento' && req.method === 'POST') return documento(req, res);
  if (pathname === '/atividades') return atividades(req, res);
  if (pathname === '/historico-presenca') return historicoPresenca(req, res);
  if (pathname === '/atividade-nova' && req.method === 'GET') return atividadeNova(req, res);
  if (pathname === '/atividade-nova' && req.method === 'POST') return saveAtividade(req, res);
  if (pathname === '/atividade-editar' && req.method === 'GET') { if (!ensure(req, res, ['administrador', 'professor'])) return; const db = await loadDb(); const a = db.atividades.find(x => x.id === Number(url.searchParams.get('id'))); if (!a) return send(res, 404, 'Atividade não encontrada.'); return send(res, 200, layout(req, 'Editar lista de presença', `<div class="page-title"><div><h2>Editar lista do evento</h2><p>Atualize o dia, professor ou dados do evento semestral.</p></div></div>${atividadeForm(a)}`)); }
  if (pathname === '/atividade-editar' && req.method === 'POST') return updateAtividade(req, res);
  if (pathname === '/atividade') return atividade(req, res);
  if (pathname === '/presenca') return registrarPresenca(req, res, url.searchParams.get('code'));
  if (pathname === '/relatorios') return relatorios(req, res);
  if (pathname === '/relatorio.csv') return csv(req, res);
  if (pathname === '/eventos') return simpleModule(req, res, 'Eventos, viagens e ações externas');
  if (pathname === '/usuarios' && req.method === 'GET') return usuarios(req, res);
  if (pathname === '/usuarios' && req.method === 'POST') return salvarUsuario(req, res);
  if (pathname === '/usuario-editar' && req.method === 'GET') return editarUsuario(req, res);
  if (pathname === '/usuario-editar' && req.method === 'POST') return salvarEdicaoUsuario(req, res);
  if (pathname === '/usuario-excluir' && req.method === 'POST') return excluirUsuario(req, res);
  send(res, 404, 'Página não encontrada.');
}

function serveFile(res, file) {
  const resolved = path.resolve(file);
  if (!resolved.startsWith(ROOT) && !resolved.startsWith(UPLOADS)) return send(res, 403, 'Acesso negado.');
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) return send(res, 404, 'Arquivo não encontrado.');
  const ext = path.extname(resolved).toLowerCase();
  const types = { '.css': 'text/css', '.js': 'application/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.pdf': 'application/pdf' };
  send(res, 200, fs.readFileSync(resolved), types[ext] || 'application/octet-stream');
}

async function serveUpload(res, relativePath) {
  const safePath = relativePath.split('/').filter(part => part && part !== '..').join('/');
  if (!safePath || safePath !== relativePath.replace(/^\/+/, '')) return send(res, 400, 'Arquivo inválido.');
  if (!IS_CLOUD) return serveFile(res, path.join(UPLOADS, safePath));
  const response = await supabaseRequest(`/storage/v1/object/${STORAGE_BUCKET}/${safePath}`);
  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  send(res, 200, Buffer.from(await response.arrayBuffer()), contentType);
}

function handleRequest(req, res) {
  router(req, res).catch(error => {
    console.error(error);
    send(res, 500, 'Erro interno do sistema.');
  });
}

module.exports = handleRequest;

if (require.main === module) {
  http.createServer(handleRequest).listen(PORT, '0.0.0.0', () => {
    console.log(`Sistema UMA rodando em http://localhost:${PORT}`);
    for (const item of lanAddresses()) console.log(`Acesso na rede local: http://${item.address}:${PORT}`);
    console.log('Login inicial: admin@uma.local / admin123');
  });
}
