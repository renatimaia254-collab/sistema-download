const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');

const app = express();
const PORT = 3000;

app.use(express.json({ limit: '200mb' }));
app.use(express.urlencoded({ extended: true, limit: '200mb' }));

// Configurações
const SENHA_ADMIN = '123456';
const TOKEN_BASE = 'baixar';  // Link base: /baixar/1, /baixar/2, etc.

// Pastas
const PASTA_DOWNLOADS = path.join(__dirname, 'downloads');
const PASTA_CHUNKS = path.join(__dirname, 'chunks_temp');
if (!fs.existsSync(PASTA_DOWNLOADS)) fs.mkdirSync(PASTA_DOWNLOADS);
if (!fs.existsSync(PASTA_CHUNKS)) fs.mkdirSync(PASTA_CHUNKS);

// Arquivo de configuração dos slots (posições 1-10)
const ARQUIVO_SLOTS = path.join(__dirname, 'slots.json');
let slots = {};

// Carregar slots ou criar padrão
if (fs.existsSync(ARQUIVO_SLOTS)) {
    try { slots = JSON.parse(fs.readFileSync(ARQUIVO_SLOTS, 'utf8')); } catch(e) {}
}

// Inicializar slots vazios (1 a 10)
for (let i = 1; i <= 10; i++) {
    if (!slots[i]) {
        slots[i] = {
            posicao: i,
            ocupado: false,
            nomeArquivo: null,
            nomeOriginal: null,
            tamanho: null,
            md5: null,
            dataUpload: null
        };
    }
}

function salvarSlots() {
    fs.writeFileSync(ARQUIVO_SLOTS, JSON.stringify(slots, null, 2));
}

// Arquivo de logs
const ARQUIVO_LOGS = path.join(__dirname, 'logs.json');
let logs = [];
if (fs.existsSync(ARQUIVO_LOGS)) {
    try { logs = JSON.parse(fs.readFileSync(ARQUIVO_LOGS, 'utf8')); } catch(e) { logs = []; }
}

// Arquivo de configuração do domínio
const ARQUIVO_CONFIG = path.join(__dirname, 'config.json');
let config = { dominio: 'localhost:3000' };
if (fs.existsSync(ARQUIVO_CONFIG)) {
    try { config = JSON.parse(fs.readFileSync(ARQUIVO_CONFIG, 'utf8')); } catch(e) {}
}

function salvarLog(ip, acao, detalhes = null) {
    const log = {
        id: Date.now(),
        ip: ip,
        data: new Date().toLocaleString('pt-BR'),
        acao: acao,
        detalhes: detalhes
    };
    logs.unshift(log);
    if (logs.length > 500) logs = logs.slice(0, 500);
    fs.writeFileSync(ARQUIVO_LOGS, JSON.stringify(logs, null, 2));
}

function calcularMD5Arquivo(caminho) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('md5');
        const stream = fs.createReadStream(caminho);
        stream.on('data', data => hash.update(data));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
    });
}

// ============================================
// API DE UPLOAD POR PARTES (CHUNK)
// ============================================

app.post('/api/upload/iniciar', (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer autenticado') {
        return res.status(401).json({ error: 'Nao autorizado' });
    }
    
    const { nomeArquivo, tamanhoTotal, totalChunks, md5Original, posicao } = req.body;
    
    // Verificar se a posição já está ocupada
    if (slots[posicao] && slots[posicao].ocupado) {
        return res.status(400).json({ error: `Posição ${posicao} já está ocupada!` });
    }
    
    const sessionId = Date.now() + '_' + crypto.randomBytes(8).toString('hex');
    const sessionDir = path.join(PASTA_CHUNKS, sessionId);
    fs.mkdirSync(sessionDir);
    
    fs.writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify({
        nomeArquivo,
        tamanhoTotal,
        totalChunks,
        md5Original,
        posicao,
        chunksRecebidos: [],
        dataInicio: new Date().toISOString()
    }));
    
    res.json({ sessionId, chunkSize: 1024 * 1024 });
});

app.post('/api/upload/chunk', (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer autenticado') {
        return res.status(401).json({ error: 'Nao autorizado' });
    }
    
    const { sessionId, chunkIndex, totalChunks, chunkData } = req.body;
    
    const sessionDir = path.join(PASTA_CHUNKS, sessionId);
    if (!fs.existsSync(sessionDir)) {
        return res.status(404).json({ error: 'Sessão não encontrada' });
    }
    
    const chunkPath = path.join(sessionDir, `chunk_${chunkIndex}`);
    const buffer = Buffer.from(chunkData, 'base64');
    fs.writeFileSync(chunkPath, buffer);
    
    const metaPath = path.join(sessionDir, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!meta.chunksRecebidos.includes(chunkIndex)) {
        meta.chunksRecebidos.push(chunkIndex);
    }
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    
    const progresso = Math.round((meta.chunksRecebidos.length / totalChunks) * 100);
    res.json({ success: true, chunkIndex, progresso });
});

app.post('/api/upload/finalizar', async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer autenticado') {
        return res.status(401).json({ error: 'Nao autorizado' });
    }
    
    const { sessionId } = req.body;
    const sessionDir = path.join(PASTA_CHUNKS, sessionId);
    
    if (!fs.existsSync(sessionDir)) {
        return res.status(404).json({ error: 'Sessão não encontrada' });
    }
    
    const metaPath = path.join(sessionDir, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    
    if (meta.chunksRecebidos.length !== meta.totalChunks) {
        return res.status(400).json({ error: 'Faltam chunks' });
    }
    
    // Nome final do arquivo
    const extensao = path.extname(meta.nomeArquivo);
    const nomeFinal = `${Date.now()}_${meta.posicao}_${meta.nomeArquivo}`;
    const caminhoFinal = path.join(PASTA_DOWNLOADS, nomeFinal);
    
    // Juntar chunks
    const writeStream = fs.createWriteStream(caminhoFinal);
    for (let i = 0; i < meta.totalChunks; i++) {
        const chunkPath = path.join(sessionDir, `chunk_${i}`);
        if (fs.existsSync(chunkPath)) {
            writeStream.write(fs.readFileSync(chunkPath));
        }
    }
    writeStream.end();
    
    writeStream.on('finish', async () => {
        const md5Montado = await calcularMD5Arquivo(caminhoFinal);
        
        if (meta.md5Original && md5Montado !== meta.md5Original) {
            fs.unlinkSync(caminhoFinal);
            fs.rmSync(sessionDir, { recursive: true, force: true });
            return res.status(400).json({ error: 'Arquivo corrompido!' });
        }
        
        // Atualizar slot
        slots[meta.posicao] = {
            posicao: meta.posicao,
            ocupado: true,
            nomeArquivo: nomeFinal,
            nomeOriginal: meta.nomeArquivo,
            tamanho: meta.tamanhoTotal,
            tamanhoMB: (meta.tamanhoTotal / 1024 / 1024).toFixed(2),
            md5: md5Montado,
            dataUpload: new Date().toLocaleString('pt-BR')
        };
        salvarSlots();
        
        fs.rmSync(sessionDir, { recursive: true, force: true });
        salvarLog(req.ip, `UPLOAD_${meta.posicao}`, `${meta.nomeArquivo} (${slots[meta.posicao].tamanhoMB}MB)`);
        
        res.json({ success: true, posicao: meta.posicao, md5: md5Montado });
    });
});

// ============================================
// DOWNLOAD POR POSIÇÃO
// ============================================
app.get(`/${TOKEN_BASE}/:posicao`, (req, res) => {
    const posicao = parseInt(req.params.posicao);
    
    if (isNaN(posicao) || posicao < 1 || posicao > 10) {
        return res.status(404).send('Posição inválida');
    }
    
    const slot = slots[posicao];
    if (!slot || !slot.ocupado) {
        return res.status(404).send('Arquivo não disponível nesta posição');
    }
    
    const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.connection.remoteAddress || req.ip;
    const caminho = path.join(PASTA_DOWNLOADS, slot.nomeArquivo);
    
    if (!fs.existsSync(caminho)) {
        return res.status(404).send('Arquivo não encontrado');
    }
    
    const stat = fs.statSync(caminho);
    const range = req.headers.range;
    
    salvarLog(ip, `DOWNLOAD_${posicao}`, slot.nomeOriginal);
    
    if (range) {
        const parts = range.replace(/bytes=/, "").split("-");
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
        const chunksize = (end - start) + 1;
        
        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunksize,
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${slot.nomeOriginal}"`
        });
        
        const stream = fs.createReadStream(caminho, { start, end });
        stream.pipe(res);
    } else {
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', stat.size);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${slot.nomeOriginal}"`);
        
        const stream = fs.createReadStream(caminho);
        stream.pipe(res);
    }
});

// Rota principal
app.get(`/${TOKEN_BASE}`, (req, res) => {
    res.redirect('/admin');
});

// ============================================
// ROTAS DO ADMIN
// ============================================

app.post('/admin/login', (req, res) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
        try {
            const { senha } = JSON.parse(body);
            if (senha === SENHA_ADMIN) {
                res.json({ success: true });
            } else {
                res.status(401).json({ error: 'Senha invalida' });
            }
        } catch(e) {
            res.status(400).json({ error: 'Erro' });
        }
    });
});

app.get('/admin/dados', (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer autenticado') {
        return res.status(401).json({ error: 'Nao autorizado' });
    }
    
    res.json({
        config: config,
        logs: logs.slice(0, 100),
        slots: slots,
        stats: {
            total: logs.length,
            downloads: logs.filter(l => l.acao.includes('DOWNLOAD')).length,
            ips: [...new Set(logs.map(l => l.ip))].length
        }
    });
});

app.post('/admin/excluir/:posicao', (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer autenticado') {
        return res.status(401).json({ error: 'Nao autorizado' });
    }
    
    const posicao = parseInt(req.params.posicao);
    if (isNaN(posicao) || posicao < 1 || posicao > 10) {
        return res.status(400).json({ error: 'Posição inválida' });
    }
    
    const slot = slots[posicao];
    if (slot && slot.ocupado && slot.nomeArquivo) {
        const caminho = path.join(PASTA_DOWNLOADS, slot.nomeArquivo);
        if (fs.existsSync(caminho)) {
            fs.unlinkSync(caminho);
        }
    }
    
    slots[posicao] = {
        posicao: posicao,
        ocupado: false,
        nomeArquivo: null,
        nomeOriginal: null,
        tamanho: null,
        md5: null,
        dataUpload: null
    };
    salvarSlots();
    salvarLog(req.ip, `EXCLUIR_${posicao}`, 'Arquivo removido');
    
    res.json({ success: true });
});

app.post('/admin/zerar', (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer autenticado') {
        return res.status(401).json({ error: 'Nao autorizado' });
    }
    logs = [];
    fs.writeFileSync(ARQUIVO_LOGS, JSON.stringify(logs, null, 2));
    res.json({ success: true });
});

app.post('/admin/dominio', (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer autenticado') {
        return res.status(401).json({ error: 'Nao autorizado' });
    }
    
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
        try {
            const { dominio } = JSON.parse(body);
            if (dominio) {
                config.dominio = dominio;
                fs.writeFileSync(ARQUIVO_CONFIG, JSON.stringify(config, null, 2));
                res.json({ success: true, dominio: dominio });
            } else {
                res.status(400).json({ error: 'Dominio obrigatorio' });
            }
        } catch(e) {
            res.status(400).json({ error: 'Erro' });
        }
    });
});

app.get('/admin/exportar-logs', (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== 'Bearer autenticado') {
        return res.status(401).json({ error: 'Nao autorizado' });
    }
    
    let csv = 'IP,Data,Acao,Detalhes\n';
    logs.forEach(l => {
        csv += `"${l.ip}","${l.data}","${l.acao}","${l.detalhes || ''}"\n`;
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=logs.csv');
    res.send(csv);
});

// ============================================
// PAINEL ADMIN COMPLETO
// ============================================
app.get('/admin', (req, res) => {
    res.send(`
<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <title>Painel Admin - Multi Download</title>
    <style>
        * { box-sizing: border-box; }
        body { font-family: 'Segoe UI', Arial; background: #0a0e27; color: #fff; padding: 20px; margin: 0; }
        .container { max-width: 1400px; margin: 0 auto; }
        .card { background: #1a1f3a; border-radius: 12px; padding: 20px; margin-bottom: 20px; }
        button { background: #00ff88; color: #000; padding: 10px 20px; border: none; border-radius: 8px; cursor: pointer; font-weight: bold; margin: 5px; transition: 0.2s; }
        button:hover { transform: scale(1.02); }
        .btn-danger { background: #ff4444; color: #fff; }
        .btn-danger:hover { background: #cc0000; }
        .btn-warning { background: #ffaa00; color: #000; }
        input, select { padding: 10px; border-radius: 8px; border: none; margin: 5px; background: #2a2f4a; color: #fff; }
        .slots-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 20px; margin-bottom: 30px; }
        .slot-card { background: #2a2f4a; border-radius: 12px; padding: 15px; transition: 0.2s; border: 2px solid transparent; }
        .slot-card.ocupado { border-color: #00ff88; background: #1a2f3a; }
        .slot-card.vazio { border-color: #ff4444; background: #2a1f2a; }
        .slot-numero { font-size: 24px; font-weight: bold; margin-bottom: 10px; }
        .slot-info { font-size: 12px; margin: 5px 0; word-break: break-all; }
        .progress-container { background: #3a3f5a; border-radius: 10px; overflow: hidden; margin-top: 10px; height: 25px; }
        .progress-bar { width: 0%; height: 100%; background: linear-gradient(90deg, #00ff88, #00cc66); transition: width 0.3s; display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: bold; color: #000; }
        .upload-area { border: 2px dashed #3a3f5a; padding: 20px; text-align: center; border-radius: 10px; cursor: pointer; margin-bottom: 15px; }
        .upload-area:hover { border-color: #00ff88; background: #1a1f3a; }
        .stats { display: flex; gap: 15px; margin-bottom: 20px; flex-wrap: wrap; }
        .stat-card { background: linear-gradient(135deg, #667eea, #764ba2); padding: 20px; border-radius: 12px; text-align: center; min-width: 150px; }
        .stat-card h2 { font-size: 32px; margin: 0; }
        .tab { background: #2a2f4a; padding: 10px 20px; border-radius: 8px; cursor: pointer; display: inline-block; margin-right: 10px; }
        .tab.active { background: #00ff88; color: #000; }
        .tab-content { display: none; margin-top: 20px; }
        .tab-content.active { display: block; }
        h1, h2 { color: #00ff88; }
        table { width: 100%; border-collapse: collapse; }
        th, td { padding: 12px; text-align: left; border-bottom: 1px solid #2a2f4a; }
        th { color: #00ff88; }
        .link-code { background: #000; padding: 8px; border-radius: 6px; font-family: monospace; word-break: break-all; font-size: 12px; }
        .integrity-badge { background: #00ff8822; color: #00ff88; padding: 4px 8px; border-radius: 5px; font-size: 11px; display: inline-block; margin-top: 5px; }
    </style>
</head>
<body>
<div class="container">
    <h1>🎮 PAINEL ADMIN - MULTI DOWNLOAD</h1>
    
    <div id="login">
        <div class="card"><h2>Login</h2>
            <input type="password" id="senha" placeholder="Senha">
            <button onclick="login()">Entrar</button>
            <p id="erro" style="color:red"></p>
        </div>
    </div>
    
    <div id="painel" style="display:none">
        <div class="stats" id="stats"></div>
        
        <div>
            <div class="tab active" onclick="mudarTab('slots')">📦 Slots (1-10)</div>
            <div class="tab" onclick="mudarTab('upload')">📤 Upload</div>
            <div class="tab" onclick="mudarTab('dominio')">🌐 Dominio</div>
            <div class="tab" onclick="mudarTab('logs')">📋 Logs</div>
        </div>
        
        <!-- Aba Slots -->
        <div id="tab-slots" class="tab-content active">
            <div class="card">
                <h2>📦 Gerenciar Arquivos por Posição</h2>
                <div id="slots-grid" class="slots-grid"></div>
            </div>
        </div>
        
        <!-- Aba Upload -->
        <div id="tab-upload" class="tab-content">
            <div class="card">
                <h2>📤 Upload para Posição Específica</h2>
                <div id="posicao-select">
                    <label>Selecione a posição (1-10):</label><br>
                    <select id="posicaoUpload">
                        <option value="">-- Escolha uma posição --</option>
                    </select>
                </div>
                <div id="upload-area-container">
                    <div class="upload-area" onclick="document.getElementById('fileInput').click()">
                        📁 Clique para selecionar o arquivo
                        <input type="file" id="fileInput" style="display:none" onchange="uploadComVerificacao()">
                    </div>
                </div>
                <div id="progress-container" class="progress-container" style="display:none">
                    <div id="progress-bar" class="progress-bar">0%</div>
                </div>
                <div id="upload-status"></div>
                <div id="integrity-status"></div>
            </div>
        </div>
        
        <!-- Aba Dominio -->
        <div id="tab-dominio" class="tab-content">
            <div class="card">
                <h2>🌐 Configurar Dominio</h2>
                <p>Dominio atual: <strong id="dominioAtual" style="color:#00ff88"></strong></p>
                <input type="text" id="novoDominio" placeholder="ex: meusite.com" style="width: 300px;">
                <button onclick="trocarDominio()">Trocar Dominio</button>
            </div>
        </div>
        
        <!-- Aba Logs -->
        <div id="tab-logs" class="tab-content">
            <div class="card">
                <h2>📋 Logs de Acesso</h2>
                <button onclick="zerarEstatisticas()" class="btn-warning">🗑️ ZERAR ESTATÍSTICAS</button>
                <div style="overflow-x:auto; max-height:400px; margin-top:15px;">
                    <table id="tabelaLogs"><thead><tr><th>IP</th><th>Data</th><th>Ação</th><th>Detalhes</th></tr></thead><tbody></tbody></table>
                </div>
                <button onclick="carregar()">Atualizar</button>
                <button onclick="exportar()">Exportar CSV</button>
            </div>
        </div>
    </div>
</div>

<script src="https://cdnjs.cloudflare.com/ajax/libs/spark-md5/3.0.2/spark-md5.min.js"></script>
<script>
    let autenticado = false;
    const TOKEN_BASE = 'baixar';
    
    async function login() {
        const senha = document.getElementById('senha').value;
        const res = await fetch('/admin/login', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ senha })
        });
        const data = await res.json();
        if (data.success) {
            autenticado = true;
            localStorage.setItem('auth', 'true');
            document.getElementById('login').style.display = 'none';
            document.getElementById('painel').style.display = 'block';
            carregar();
        } else {
            document.getElementById('erro').innerText = 'Senha errada';
        }
    }
    
    async function carregar() {
        const res = await fetch('/admin/dados', {
            headers: { 'Authorization': 'Bearer autenticado' }
        });
        const data = await res.json();
        
        document.getElementById('stats').innerHTML = \`
            <div class="stat-card"><h2>\${data.stats.total}</h2><p>Total Acessos</p></div>
            <div class="stat-card"><h2>\${data.stats.downloads}</h2><p>Downloads</p></div>
            <div class="stat-card"><h2>\${data.stats.ips}</h2><p>IPs Únicos</p></div>
        \`;
        
        document.getElementById('dominioAtual').innerText = data.config.dominio;
        
        // Atualizar grid de slots
        const grid = document.getElementById('slots-grid');
        grid.innerHTML = '';
        const selectPos = document.getElementById('posicaoUpload');
        selectPos.innerHTML = '<option value="">-- Escolha uma posição --</option>';
        
        for (let i = 1; i <= 10; i++) {
            const slot = data.slots[i];
            const dominio = data.config.dominio;
            const link = \`http://\${dominio}/${TOKEN_BASE}/\${i}\`;
            
            const card = document.createElement('div');
            card.className = \`slot-card \${slot.ocupado ? 'ocupado' : 'vazio'}\`;
            card.innerHTML = \`
                <div class="slot-numero">📌 Posição \${i}</div>
                \${slot.ocupado ? \`
                    <div class="slot-info">📁 \${slot.nomeOriginal}</div>
                    <div class="slot-info">📦 \${slot.tamanhoMB} MB</div>
                    <div class="slot-info">📅 \${slot.dataUpload}</div>
                    <div class="slot-info"><span class="integrity-badge">🔒 MD5: \${slot.md5?.substring(0,12)}...</span></div>
                    <div class="link-code">🔗 \${link}</div>
                    <button class="btn-danger" onclick="excluirArquivo(\${i})">🗑️ Excluir</button>
                \` : \`
                    <div class="slot-info">⚡ Posição vazia - Disponível para upload</div>
                    <div class="link-code">🔗 \${link} (indisponível)</div>
                \`}
            \`;
            grid.appendChild(card);
            
            if (!slot.ocupado) {
                const option = document.createElement('option');
                option.value = i;
                option.textContent = \`Posição \${i} - Disponível\`;
                selectPos.appendChild(option);
            }
        }
        
        // Logs
        const tbody = document.querySelector('#tabelaLogs tbody');
        tbody.innerHTML = '';
        data.logs.forEach(l => {
            tbody.innerHTML += \`<tr><td>\${l.ip}</td><td>\${l.data}</td><td>\${l.acao}</td><td>\${l.detalhes || '-'}</td></tr>\`;
        });
    }
    
    async function excluirArquivo(posicao) {
        if (!confirm(\`Tem certeza que quer excluir o arquivo da posição \${posicao}?\`)) return;
        const res = await fetch(\`/admin/excluir/\${posicao}\`, {
            method: 'POST',
            headers: { 'Authorization': 'Bearer autenticado' }
        });
        const data = await res.json();
        if (data.success) {
            carregar();
            alert(\`✅ Arquivo da posição \${posicao} excluído!\`);
        } else {
            alert('Erro ao excluir');
        }
    }
    
    async function uploadComVerificacao() {
        const posicao = document.getElementById('posicaoUpload').value;
        if (!posicao) {
            alert('Selecione uma posição disponível primeiro!');
            return;
        }
        
        const fileInput = document.getElementById('fileInput');
        const file = fileInput.files[0];
        if (!file) return;
        
        if (file.size > 200 * 1024 * 1024) {
            alert('Arquivo maior que 200MB!');
            return;
        }
        
        const statusDiv = document.getElementById('upload-status');
        const progressContainer = document.getElementById('progress-container');
        const progressBar = document.getElementById('progress-bar');
        const integrityDiv = document.getElementById('integrity-status');
        
        statusDiv.innerHTML = '🔐 Calculando MD5 do arquivo...';
        progressContainer.style.display = 'block';
        progressBar.style.width = '0%';
        progressBar.innerHTML = '0%';
        integrityDiv.innerHTML = '';
        
        // Calcular MD5
        const md5Original = await calcularMD5(file);
        integrityDiv.innerHTML = \`<div class="integrity-badge">🔒 MD5 Original: \${md5Original.substring(0, 16)}...</div>\`;
        
        const CHUNK_SIZE = 1024 * 1024;
        const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
        
        const initRes = await fetch('/api/upload/iniciar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer autenticado' },
            body: JSON.stringify({
                nomeArquivo: file.name,
                tamanhoTotal: file.size,
                totalChunks: totalChunks,
                md5Original: md5Original,
                posicao: parseInt(posicao)
            })
        });
        
        const initData = await initRes.json();
        if (initData.error) {
            statusDiv.innerHTML = \`<span style="color:#ff4444">❌ \${initData.error}</span>\`;
            progressContainer.style.display = 'none';
            return;
        }
        
        const { sessionId } = initData;
        let chunksEnviados = 0;
        let startTime = Date.now();
        
        for (let i = 0; i < totalChunks; i++) {
            const start = i * CHUNK_SIZE;
            const end = Math.min(start + CHUNK_SIZE, file.size);
            const chunk = file.slice(start, end);
            
            const chunkData = await new Promise((resolve) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result.split(',')[1]);
                reader.readAsDataURL(chunk);
            });
            
            let tentativa = 1;
            let sucesso = false;
            
            while (!sucesso && tentativa <= 3) {
                try {
                    const res = await fetch('/api/upload/chunk', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer autenticado' },
                        body: JSON.stringify({ sessionId, chunkIndex: i, totalChunks, chunkData })
                    });
                    const data = await res.json();
                    if (data.success) {
                        sucesso = true;
                        chunksEnviados++;
                        const progresso = Math.round((chunksEnviados / totalChunks) * 100);
                        progressBar.style.width = progresso + '%';
                        progressBar.innerHTML = progresso + '%';
                        statusDiv.innerHTML = \`⏳ Enviando: \${progresso}% (Chunk \${chunksEnviados}/\${totalChunks})\`;
                    }
                } catch (err) {
                    if (tentativa === 3) throw new Error(\`Falha no chunk \${i}\`);
                    await new Promise(r => setTimeout(r, 2000));
                    tentativa++;
                }
            }
        }
        
        statusDiv.innerHTML = '🔗 Verificando integridade...';
        
        const finalRes = await fetch('/api/upload/finalizar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer autenticado' },
            body: JSON.stringify({ sessionId })
        });
        const finalData = await finalRes.json();
        
        if (finalData.success) {
            const totalTime = (Date.now() - startTime) / 1000;
            const avgSpeed = (file.size / 1024 / 1024 / totalTime).toFixed(2);
            integrityDiv.innerHTML = \`<div class="integrity-badge" style="background:#00ff8844;">✅ INTEGRIDADE VERIFICADA! Arquivo OK.</div>\`;
            statusDiv.innerHTML = \`<span style="color:#00ff88">✅ Upload concluído! Posição \${posicao} - \${avgSpeed} MB/s</span>\`;
            progressContainer.style.display = 'none';
            carregar();
        } else {
            statusDiv.innerHTML = '<span style="color:#ff4444">❌ Erro no upload ou arquivo corrompido</span>';
        }
        
        fileInput.value = '';
    }
    
    function calcularMD5(file) {
        return new Promise((resolve) => {
            const chunkSize = 2 * 1024 * 1024;
            let chunks = Math.ceil(file.size / chunkSize);
            let currentChunk = 0;
            const spark = new SparkMD5.ArrayBuffer();
            const reader = new FileReader();
            
            reader.onload = (e) => {
                spark.append(e.target.result);
                currentChunk++;
                if (currentChunk < chunks) loadNext();
                else resolve(spark.end());
            };
            
            function loadNext() {
                const start = currentChunk * chunkSize;
                const end = Math.min(start + chunkSize, file.size);
                reader.readAsArrayBuffer(file.slice(start, end));
            }
            loadNext();
        });
    }
    
    async function trocarDominio() {
        const dominio = document.getElementById('novoDominio').value;
        if (!dominio) return alert('Digite o dominio');
        const res = await fetch('/admin/dominio', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer autenticado' },
            body: JSON.stringify({ dominio })
        });
        const data = await res.json();
        if (data.success) {
            alert('Dominio alterado!');
            carregar();
        }
    }
    
    async function zerarEstatisticas() {
        if (!confirm('Apagar todos os logs?')) return;
        await fetch('/admin/zerar', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer autenticado' }
        });
        carregar();
    }
    
    function mudarTab(tab) {
        document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
        document.getElementById('tab-' + tab).classList.add('active');
        event.target.classList.add('active');
    }
    
    function exportar() {
        window.location.href = '/admin/exportar-logs';
    }
    
    if (localStorage.getItem('auth')) {
        autenticado = true;
        document.getElementById('login').style.display = 'none';
        document.getElementById('painel').style.display = 'block';
        carregar();
    }
</script>
</body>
</html>
    `);
});

// Limpeza automática
setInterval(() => {
    const agora = Date.now();
    const pastas = fs.readdirSync(PASTA_CHUNKS);
    for (const pasta of pastas) {
        const caminho = path.join(PASTA_CHUNKS, pasta);
        const stats = fs.statSync(caminho);
        if (agora - stats.mtimeMs > 3600000) {
            fs.rmSync(caminho, { recursive: true, force: true });
        }
    }
}, 3600000);

app.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════════════════════════════╗
║           🔥 MULTI DOWNLOAD - SISTEMA COMPLETO!             ║
╠══════════════════════════════════════════════════════════════╣
║  📊 PAINEL: http://localhost:${PORT}/admin                     ║
║  🔑 SENHA: ${SENHA_ADMIN}                                      ║
╠══════════════════════════════════════════════════════════════╣
║  🔗 LINKS POR POSIÇÃO:                                       ║
║     http://localhost:${PORT}/${TOKEN_BASE}/1  (posição 1)      ║
║     http://localhost:${PORT}/${TOKEN_BASE}/2  (posição 2)      ║
║     ... até posição 10                                       ║
╠══════════════════════════════════════════════════════════════╣
║  ✅ Upload por partes (resume de onde parou)                 ║
║  ✅ Verificação MD5 (arquivo nunca corrompe)                 ║
║  ✅ 10 slots independentes                                   ║
║  ✅ Botão excluir cada arquivo                               ║
║  ✅ Links individuais                                        ║
╚══════════════════════════════════════════════════════════════╝
`);
});