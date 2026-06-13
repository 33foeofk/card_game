const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const bcrypt = require('bcryptjs');

const app = express();
const server = http.createServer(app);

// ========== 安全配置 ==========
const SALT_ROUNDS = 10;
const MAX_USERNAME_LEN = 20;
const MAX_PASSWORD_LEN = 30;
const MAX_MESSAGE_LEN = 200;
const MAX_ROOMS = 100;
const RATE_LIMIT_WINDOW = 10000;
const RATE_LIMIT_MAX = 30;

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',')
    : '*';

const io = new Server(server, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
    maxHttpBufferSize: 1e5,
    pingTimeout: 30000,
    pingInterval: 15000,
    connectTimeout: 10000,
    transports: ['websocket', 'polling'],
    allowUpgrades: true
});

app.use((req, res, next) => {
    // 下载路由跳过安全头限制
    if (req.path.startsWith('/downloads/')) {
        return next();
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
});

app.use(express.json({ limit: '10kb' }));

// ========== 下载路由（APK / EXE）==========
const downloadsDir = path.join(__dirname, 'downloads');
const fs = require('fs');

app.get('/downloads/:file', (req, res) => {
    const file = req.params.file;
    const filePath = path.join(downloadsDir, file);
    
    if (!fs.existsSync(filePath)) {
        return res.status(404).send('File not found');
    }

    // 绕过代理限制：手动设置完整响应头
    if (file.endsWith('.apk')) {
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader('Content-Disposition', 'attachment; filename=restart.apk');
    } else if (file.endsWith('.exe')) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', 'attachment; filename=restart.exe');
    } else {
        return res.status(404).send('Unknown file type');
    }
    
    res.setHeader('Content-Length', fs.statSync(filePath).size);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    
    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
});

// ========== 手机端重启 API（纯 HTTP，无需 WebSocket）==========
app.post('/api/restart', async (req, res) => {
    try {
        await dbAddLog('warn', '管理员通过 HTTP API 重启服务器');
        io.emit('server:restart', { message: '服务器正在重启...' });
        rooms.clear();
        for (const lv in arenaQueues) arenaQueues[lv] = null;
        for (const [id, s] of io.sockets.sockets.entries()) {
            s.disconnect(true);
        }
        await dbAddLog('info', '服务器已重启（HTTP API）');
        res.json({ success: true, message: '服务器已重启，所有玩家已断开' });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'deny', index: 'landing.html', setHeaders: (res) => { res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'); } }));
app.disable('x-powered-by');

// ========== 数据库抽象层（PostgreSQL / SQLite 双模式） ==========
const DATABASE_URL = process.env.DATABASE_URL || '';
const isPG = !!DATABASE_URL;

let db;

if (isPG) {
    const { Pool } = require('pg');
    const pool = new Pool({
        connectionString: DATABASE_URL,
        ssl: { rejectUnauthorized: false }
    });

    db = {
        type: 'pg',
        pool,
        async get(sql, params = []) {
            const r = await pool.query(sql, params);
            return r.rows[0] || null;
        },
        async run(sql, params = []) {
            await pool.query(sql, params);
        },
        async all(sql, params = []) {
            const r = await pool.query(sql, params);
            return r.rows;
        },
        async init() {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS users (
                    id SERIAL PRIMARY KEY,
                    username TEXT UNIQUE NOT NULL,
                    password TEXT NOT NULL,
                    level INTEGER DEFAULT 1,
                    exp INTEGER DEFAULT 0,
                    coins INTEGER DEFAULT 0,
                    cards TEXT DEFAULT '["火花","水滴","小盾"]',
                    created_at TIMESTAMP DEFAULT NOW()
                );
                CREATE TABLE IF NOT EXISTS game_records (
                    id SERIAL PRIMARY KEY,
                    room_id TEXT NOT NULL,
                    player1 TEXT NOT NULL,
                    player2 TEXT NOT NULL,
                    winner TEXT,
                    arena TEXT,
                    rounds INTEGER DEFAULT 0,
                    created_at TIMESTAMP DEFAULT NOW()
                );
                CREATE TABLE IF NOT EXISTS server_logs (
                    id SERIAL PRIMARY KEY,
                    type TEXT NOT NULL,
                    message TEXT NOT NULL,
                    created_at TIMESTAMP DEFAULT NOW()
                );
                CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
                CREATE INDEX IF NOT EXISTS idx_logs_created ON server_logs(created_at);
                CREATE INDEX IF NOT EXISTS idx_games_created ON game_records(created_at);
                ALTER TABLE users ADD COLUMN IF NOT EXISTS last_signin TEXT;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS signin_days INTEGER DEFAULT 0;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS login_days INTEGER DEFAULT 0;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login TEXT;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS daily_wins INTEGER DEFAULT 0;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS last_win_date TEXT;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS claimed_win_rewards TEXT DEFAULT '[]';
                ALTER TABLE users ADD COLUMN IF NOT EXISTS claimed_login_rewards TEXT DEFAULT '[]';
                ALTER TABLE users ADD COLUMN IF NOT EXISTS items TEXT DEFAULT '[]';
                ALTER TABLE users ADD COLUMN IF NOT EXISTS last_daily_item TEXT;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS card_levels TEXT DEFAULT '{}';
                ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_until TEXT;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_count INTEGER DEFAULT 0;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS atk_lv INTEGER DEFAULT 0;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS def_lv INTEGER DEFAULT 0;
                ALTER TABLE users ADD COLUMN IF NOT EXISTS hp_lv INTEGER DEFAULT 0;
            `);
            console.log('📦 数据库: PostgreSQL');
        },
        async close() { await pool.end(); }
    };
} else {
    const Database = require('better-sqlite3');
    const DB_PATH = path.join(__dirname, 'data.db');
    const sqlite = new Database(DB_PATH);
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');

    sqlite.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            level INTEGER DEFAULT 1,
            exp INTEGER DEFAULT 0,
            coins INTEGER DEFAULT 0,
            cards TEXT DEFAULT '["火花","水滴","小盾"]',
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS game_records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            room_id TEXT NOT NULL,
            player1 TEXT NOT NULL,
            player2 TEXT NOT NULL,
            winner TEXT,
            arena TEXT,
            rounds INTEGER DEFAULT 0,
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS server_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            type TEXT NOT NULL,
            message TEXT NOT NULL,
            created_at TEXT DEFAULT (datetime('now','localtime'))
        );
        CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
        CREATE INDEX IF NOT EXISTS idx_logs_created ON server_logs(created_at);
        CREATE INDEX IF NOT EXISTS idx_games_created ON game_records(created_at);
    `);

    // 兼容旧数据库
    try { sqlite.exec('ALTER TABLE users ADD COLUMN level INTEGER DEFAULT 1'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN exp INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN coins INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN cards TEXT DEFAULT \'["火花","水滴","小盾"]\''); } catch(e) {}
    try { sqlite.exec('ALTER TABLE game_records ADD COLUMN arena TEXT'); } catch(e) {}
    // 福利系统
    try { sqlite.exec('ALTER TABLE users ADD COLUMN last_signin TEXT'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN signin_days INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN login_days INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN last_login TEXT'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN daily_wins INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN last_win_date TEXT'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN claimed_win_rewards TEXT DEFAULT \'[]\''); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN claimed_login_rewards TEXT DEFAULT \'[]\''); } catch(e) {}
    // 道具系统
    try { sqlite.exec('ALTER TABLE users ADD COLUMN items TEXT DEFAULT \'[]\''); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN last_daily_item TEXT'); } catch(e) {}
    // 卡牌升级系统
    try { sqlite.exec('ALTER TABLE users ADD COLUMN card_levels TEXT DEFAULT \'{}\''); } catch(e) {}
    // 反作弊封禁
    try { sqlite.exec('ALTER TABLE users ADD COLUMN banned_until TEXT'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN ban_count INTEGER DEFAULT 0'); } catch(e) {}
    // 基础属性升级
    try { sqlite.exec('ALTER TABLE users ADD COLUMN atk_lv INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN def_lv INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN hp_lv INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN coins INTEGER DEFAULT 0'); } catch(e) {}
    try { sqlite.exec('ALTER TABLE users ADD COLUMN cards TEXT DEFAULT \'["火花","水滴","小盾"]\''); } catch(e) {}
    try { sqlite.exec('ALTER TABLE game_records ADD COLUMN arena TEXT'); } catch(e) {}

    db = {
        type: 'sqlite',
        _convert(sql) {
            // PostgreSQL $1,$2,... → SQLite ?
            return sql.replace(/\$\d+/g, '?');
        },
        async get(sql, params = []) {
            const stmt = sqlite.prepare(this._convert(sql));
            return params.length > 0 ? stmt.get(...params) : stmt.get();
        },
        async run(sql, params = []) {
            const stmt = sqlite.prepare(this._convert(sql));
            return params.length > 0 ? stmt.run(...params) : stmt.run();
        },
        async all(sql, params = []) {
            const stmt = sqlite.prepare(this._convert(sql));
            return params.length > 0 ? stmt.all(...params) : stmt.all();
        },
        async init() {
            console.log(`📦 数据库: ${DB_PATH}`);
        },
        async close() { sqlite.close(); }
    };
}

// 同步包装器（SQLite 本来就是同步的，但统一接口后都用 await）
async function dbGet(sql, params = []) { return db.get(sql, params); }
async function dbRun(sql, params = []) { return db.run(sql, params); }
async function dbAll(sql, params = []) { return db.all(sql, params); }

// ========== 竞技场定义 ==========
const ARENAS = {
    1: { name: '青铜', emoji: '🟤', hp: 50, coinsPerWin: 10, expPerWin: 10, expToUnlock: 0 },
    2: { name: '白银', emoji: '⚪', hp: 40, coinsPerWin: 20, expPerWin: 20, expToUnlock: 100 },
    3: { name: '黄金', emoji: '🟡', hp: 35, coinsPerWin: 35, expPerWin: 35, expToUnlock: 300 },
    4: { name: '钻石', emoji: '💎', hp: 30, coinsPerWin: 50, expPerWin: 50, expToUnlock: 600 }
};

// ========== 属性系统 ==========
const ELEMENTS = {
    fire:   { name:'火', emoji:'🔥', color:'#e74c3c' },
    poison: { name:'毒', emoji:'☠️', color:'#a371f7' },
    wood:   { name:'木', emoji:'🌿', color:'#27ae60' },
    water:  { name:'水', emoji:'💧', color:'#3498db' },
    metal:  { name:'金', emoji:'⚜️', color:'#f1c40f' },
    void:   { name:'无', emoji:'⚪', color:'#888' },
    earth:  { name:'土', emoji:'🪨', color:'#cd7f32' },
    spring: { name:'春', emoji:'🌸', color:'#f5a0c0' },
    summer: { name:'夏', emoji:'☀️', color:'#f39c12' },
    autumn: { name:'秋', emoji:'🍂', color:'#e67e22' },
    winter: { name:'冬', emoji:'❄️', color:'#85c1e9' }
};

// 克制倍率表：attackerElement -> { defenderElement: multiplier }
const ELEMENT_MULTIPLIER = {
    // 火克木
    fire:   { wood: 1.25 },
    // 木克土
    wood:   { earth: 1.25 },
    // 土克水
    earth:  { water: 1.25 },
    // 水克火
    water:  { fire: 1.25 },
    // 金克木
    metal:  { wood: 1.25 },
    // 春生火
    spring: { fire: 1.25 },
    // 夏克冬
    summer: { winter: 1.25 },
    // 秋克春
    autumn: { spring: 1.25 },
    // 冬克秋
    winter: { autumn: 1.25 },
    // 毒克所有（除毒、无）
    poison: {}
};

// 毒克所有非毒非无属性
for (const el of Object.keys(ELEMENTS)) {
    if (el !== 'poison' && el !== 'void') {
        ELEMENT_MULTIPLIER.poison[el] = 1.2;
    }
}

function getElementMultiplier(attackerEl, defenderEl) {
    if (!attackerEl || !defenderEl) return { mult: 1.0, type: '' };
    if (attackerEl === 'void' || defenderEl === 'void') return { mult: 1.0, type: '' };
    if (attackerEl === defenderEl) return { mult: 1.0, type: '' };

    // 攻击方克制防守方
    if (ELEMENT_MULTIPLIER[attackerEl] && ELEMENT_MULTIPLIER[attackerEl][defenderEl]) {
        return { mult: ELEMENT_MULTIPLIER[attackerEl][defenderEl], type: 'advantage' };
    }
    // 防守方属性克制攻击方 → 攻击方被克制
    if (ELEMENT_MULTIPLIER[defenderEl] && ELEMENT_MULTIPLIER[defenderEl][attackerEl]) {
        return { mult: 0.75, type: 'disadvantage' };
    }
    return { mult: 1.0, type: '' };
}

// ========== 卡牌定义 ==========
// quality: 1=白 2=绿 3=蓝 4=紫 5=橙, minArena: 最低可用竞技场
const ALL_CARDS = {
    // ================================================================
    // 白卡（15张，青铜~钻石可用）minArena=1
    // 3火2毒2木2水1金2无1春1夏1冬
    // ================================================================
    '火花':   { name:'火花', emoji:'🔥', element:'fire', quality:1, damage:3, minArena:1, maxArena:4, desc:'造成3点伤害' },
    '火苗':   { name:'火苗', emoji:'🕯️', element:'fire', quality:1, damage:2, burn:1, minArena:1, maxArena:4, desc:'造成2点伤害+灼烧1点' },
    '毒刺':   { name:'毒刺', emoji:'🦂', element:'poison', quality:1, damage:1, poison:3, minArena:1, maxArena:4, desc:'造成1点伤害+中毒3点（2回合）' },
    '瘴气':   { name:'瘴气', emoji:'💨', element:'poison', quality:1, damage:2, weaken:1, minArena:1, maxArena:4, desc:'造成2点伤害，对手下回合伤害-1' },
    '木剑':   { name:'木剑', emoji:'🗡️', element:'wood', quality:1, damage:3, minArena:1, maxArena:4, desc:'造成3点伤害' },
    '缠绕':   { name:'缠绕', emoji:'🌱', element:'wood', quality:1, damage:2, weaken:1, minArena:1, maxArena:4, desc:'造成2点伤害+弱化1' },
    '水滴':   { name:'水滴', emoji:'💧', element:'water', quality:1, damage:2, heal:1, minArena:1, maxArena:4, desc:'造成2点伤害+回复1点HP' },
    '小盾':   { name:'小盾', emoji:'🛡️', element:'water', quality:1, damage:0, block:2, minArena:1, maxArena:4, desc:'格挡2点伤害' },
    '铜片':   { name:'铜片', emoji:'🪙', element:'metal', quality:1, damage:2, pierce:true, minArena:1, maxArena:4, desc:'造成2点伤害，无视护盾' },
    '石子':   { name:'石子', emoji:'🪨', element:'earth', quality:1, damage:2, minArena:1, maxArena:4, desc:'造成2点伤害' },
    '砂砾':   { name:'砂砾', emoji:'🏜️', element:'earth', quality:1, damage:0, block:2, minArena:1, maxArena:4, desc:'格挡2点伤害' },
    '绷带':   { name:'绷带', emoji:'🩹', element:'void', quality:1, damage:0, heal:2, minArena:1, maxArena:4, desc:'回复2点HP' },
    '春风':   { name:'春风', emoji:'🌬️', element:'spring', quality:1, damage:0, heal:2, block:1, minArena:1, maxArena:4, desc:'回复2点HP+格挡1点' },
    '烈日':   { name:'烈日', emoji:'☀️', element:'summer', quality:1, damage:3, burn:1, minArena:1, maxArena:4, desc:'造成3点伤害+灼烧1点' },
    '寒霜':   { name:'寒霜', emoji:'❄️', element:'winter', quality:1, damage:2, weaken:1, minArena:1, maxArena:4, desc:'造成2点伤害，对手下回合伤害-1' },

    // ================================================================
    // 绿卡（22张，青铜~钻石可用）minArena=1
    // 3火3毒3木3水2金3无2春2秋1夏
    // ================================================================
    '火球术': { name:'火球术', emoji:'🔥', element:'fire', quality:2, damage:5, burn:2, minArena:1, maxArena:4, desc:'造成5点伤害+灼烧2点' },
    '烈焰风暴':{ name:'烈焰风暴',emoji:'🌪️', element:'fire', quality:2, damage:4, burn:2, minArena:1, maxArena:4, desc:'造成4点伤害+灼烧2点' },
    '灼热光环':{ name:'灼热光环',emoji:'💫', element:'fire', quality:2, damage:3, burn:3, minArena:1, maxArena:4, desc:'造成3点伤害+灼烧3点' },
    '毒刃':   { name:'毒刃', emoji:'🗡️', element:'poison', quality:2, damage:2, poison:3, minArena:1, maxArena:4, desc:'造成2点伤害+中毒3点（2回合）' },
    '毒雾':   { name:'毒雾', emoji:'🌫️', element:'poison', quality:2, damage:1, poison:4, weaken:1, minArena:1, maxArena:4, desc:'造成1点伤害+中毒4点+弱化1' },
    '荆棘鞭': { name:'荆棘鞭', emoji:'🌿', element:'wood', quality:2, damage:4, weaken:1, minArena:1, maxArena:4, desc:'造成4点伤害+弱化1' },
    '生命种子':{ name:'生命种子',emoji:'🌰', element:'wood', quality:2, damage:0, heal:4, block:2, minArena:1, maxArena:4, desc:'回复4点HP+格挡2点' },
    '藤蔓':   { name:'藤蔓', emoji:'🎋', element:'wood', quality:2, damage:3, block:2, minArena:1, maxArena:4, desc:'造成3点伤害+格挡2点' },
    '冰锥':   { name:'冰锥', emoji:'🧊', element:'water', quality:2, damage:4, weaken:1, minArena:1, maxArena:4, desc:'造成4点伤害，对手下回合伤害-1' },
    '涌泉':   { name:'涌泉', emoji:'⛲', element:'water', quality:2, damage:0, heal:5, minArena:1, maxArena:4, desc:'回复5点HP' },
    '水盾':   { name:'水盾', emoji:'🫧', element:'water', quality:2, damage:0, block:4, heal:1, minArena:1, maxArena:4, desc:'格挡4点+回复1点HP' },
    '铁剑':   { name:'铁剑', emoji:'⚔️', element:'metal', quality:2, damage:5, minArena:1, maxArena:4, desc:'造成5点伤害' },
    '飞镖':   { name:'飞镖', emoji:'🎯', element:'metal', quality:2, damage:4, pierce:true, minArena:1, maxArena:4, desc:'造成4点伤害，无视护盾' },
    '圆盾':   { name:'圆盾', emoji:'🔰', element:'earth', quality:2, damage:0, block:3, reflect:2, minArena:1, maxArena:4, desc:'格挡3点+反伤2点' },
    '岩壁':   { name:'岩壁', emoji:'🧱', element:'earth', quality:2, damage:0, block:4, reflect:1, minArena:1, maxArena:4, desc:'格挡4点+反伤1点' },
    '连弩':   { name:'连弩', emoji:'🏹', element:'void', quality:2, damage:4, weaken:1, minArena:1, maxArena:4, desc:'造成4点伤害+弱化1' },
    '回复术': { name:'回复术', emoji:'💚', element:'void', quality:2, damage:0, heal:3, minArena:1, maxArena:4, desc:'回复3点HP' },
    '春之愈': { name:'春之愈', emoji:'🌸', element:'spring', quality:2, damage:0, heal:4, block:2, minArena:1, maxArena:4, desc:'回复4点HP+格挡2点' },
    '花雨':   { name:'花雨', emoji:'🌺', element:'spring', quality:2, damage:3, heal:2, minArena:1, maxArena:4, desc:'造成3点伤害+回复2点HP' },
    '秋风':   { name:'秋风', emoji:'🍂', element:'autumn', quality:2, damage:3, weaken:2, minArena:1, maxArena:4, desc:'造成3点伤害，对手下回合伤害-2' },
    '秋收':   { name:'秋收', emoji:'🌾', element:'autumn', quality:2, damage:2, lifesteal:0.5, minArena:1, maxArena:4, desc:'造成2点伤害，50%吸血' },
    '热浪':   { name:'热浪', emoji:'🌡️', element:'summer', quality:2, damage:4, burn:1, minArena:1, maxArena:4, desc:'造成4点伤害+灼烧1点' },

    // ================================================================
    // 蓝卡（22张，白银~钻石可用）minArena=2
    // 3火3毒3木3水2金3无2夏2冬2秋
    // ================================================================
    '火焰剑': { name:'火焰剑', emoji:'🔥', element:'fire', quality:3, damage:7, burn:2, minArena:2, maxArena:4, desc:'造成7点伤害+灼烧2点' },
    '陨石':   { name:'陨石', emoji:'☄️', element:'fire', quality:3, damage:8, selfDamage:2, minArena:2, maxArena:4, desc:'造成8点伤害，自身受伤2点' },
    '火龙卷': { name:'火龙卷', emoji:'🌪️', element:'fire', quality:3, damage:5, burn:3, minArena:2, maxArena:4, desc:'造成5点伤害+灼烧3点' },
    '蛇毒瓶': { name:'蛇毒瓶', emoji:'🧪', element:'poison', quality:3, damage:3, poison:5, minArena:2, maxArena:4, desc:'造成3点伤害+中毒5点（2回合）' },
    '剧毒之牙':{ name:'剧毒之牙',emoji:'🐍', element:'poison', quality:3, damage:4, poison:4, minArena:2, maxArena:4, desc:'造成4点伤害+中毒4点（2回合）' },
    '诅咒娃娃':{ name:'诅咒娃娃',emoji:'👹', element:'poison', quality:3, damage:0, weaken:3, burn:2, minArena:2, maxArena:4, desc:'对手伤害-3+灼烧2点' },
    '森林之力':{ name:'森林之力',emoji:'🌳', element:'wood', quality:3, damage:6, weaken:2, minArena:2, maxArena:4, desc:'造成6点伤害+弱化2' },
    '蔓藤缠绕':{ name:'蔓藤缠绕',emoji:'🌿', element:'wood', quality:3, damage:4, weaken:2, minArena:2, maxArena:4, desc:'造成4点伤害+弱化2' },
    '寒冰箭': { name:'寒冰箭', emoji:'❄️', element:'water', quality:3, damage:5, weaken:2, minArena:2, maxArena:4, desc:'造成5点伤害，对手下回合伤害-2' },
    '治疗术': { name:'治疗术', emoji:'✨', element:'water', quality:3, damage:0, heal:5, minArena:2, maxArena:4, desc:'回复5点HP' },
    '冰霜护甲':{ name:'冰霜护甲',emoji:'🛡️', element:'water', quality:3, damage:0, block:5, reflect:2, minArena:2, maxArena:4, desc:'格挡5点+反伤2点' },
    '钢刃':   { name:'钢刃', emoji:'⚔️', element:'metal', quality:3, damage:7, pierce:true, minArena:2, maxArena:4, desc:'造成7点伤害，无视护盾' },
    '金钟罩': { name:'金钟罩', emoji:'🔔', element:'metal', quality:3, damage:0, block:6, reflect:1, minArena:2, maxArena:4, desc:'格挡6点+反伤1点' },
    '旋风斩': { name:'旋风斩', emoji:'🌪️', element:'earth', quality:3, damage:6, weaken:2, minArena:2, maxArena:4, desc:'造成6点伤害+弱化2' },
    '地裂':   { name:'地裂', emoji:'🏔️', element:'earth', quality:3, damage:7, weaken:2, minArena:2, maxArena:4, desc:'造成7点伤害+弱化2' },
    '虚空护盾':{ name:'虚空护盾',emoji:'🛡️', element:'void', quality:3, damage:0, block:5, heal:1, minArena:2, maxArena:4, desc:'格挡5点+回复1点' },
    '夏之炎': { name:'夏之炎', emoji:'☀️', element:'summer', quality:3, damage:6, burn:3, minArena:2, maxArena:4, desc:'造成6点伤害+灼烧3点' },
    '酷暑':   { name:'酷暑', emoji:'🥵', element:'summer', quality:3, damage:5, burn:2, weaken:1, minArena:2, maxArena:4, desc:'造成5点伤害+灼烧2+弱化1' },
    '冬之怒': { name:'冬之怒', emoji:'❄️', element:'winter', quality:3, damage:5, weaken:2, minArena:2, maxArena:4, desc:'造成5点伤害+弱化2' },
    '冰雪风暴':{ name:'冰雪风暴',emoji:'🌨️', element:'winter', quality:3, damage:4, weaken:3, minArena:2, maxArena:4, desc:'造成4点伤害+弱化3' },
    '秋叶落': { name:'秋叶落', emoji:'🍁', element:'autumn', quality:3, damage:5, lifesteal:0.5, weaken:1, minArena:2, maxArena:4, desc:'造成5点伤害，50%吸血+弱化1' },

    // ================================================================
    // 紫卡（22张，黄金~钻石可用）minArena=3
    // 3火3毒3木3水2金3无2春2夏2冬
    // ================================================================
    '龙炎剑': { name:'龙炎剑', emoji:'🐉', element:'fire', quality:4, damage:10, pierce:true, minArena:3, maxArena:4, desc:'造成10点伤害，无视护盾' },
    '焚天':   { name:'焚天', emoji:'💥', element:'fire', quality:4, damage:9, burn:4, minArena:3, maxArena:4, desc:'造成9点伤害+灼烧4点' },
    '地狱火': { name:'地狱火', emoji:'👿', element:'fire', quality:4, damage:8, burn:3, selfDamage:2, minArena:3, maxArena:4, desc:'造成8点伤害+灼烧3点，自身受伤2点' },
    '万毒噬心':{ name:'万毒噬心',emoji:'☠️', element:'poison', quality:4, damage:4, poison:6, minArena:3, maxArena:4, desc:'造成4点伤害+中毒6点（2回合）' },
    '生命汲取':{ name:'生命汲取',emoji:'💀', element:'poison', quality:4, damage:4, lifesteal:1.0, heal:2, minArena:3, maxArena:4, desc:'造成4点伤害，100%吸血+回复2点' },
    '毒爆':   { name:'毒爆', emoji:'🫧', element:'poison', quality:4, damage:6, poison:3, minArena:3, maxArena:4, desc:'造成6点伤害+中毒3点（2回合）' },
    '生命之树':{ name:'生命之树',emoji:'🌳', element:'wood', quality:4, damage:0, fullHeal:true, minArena:3, maxArena:4, desc:'回满HP！' },
    '森林之怒':{ name:'森林之怒',emoji:'🌲', element:'wood', quality:4, damage:8, weaken:2, minArena:3, maxArena:4, desc:'造成8点伤害+弱化2' },
    '万木生长':{ name:'万木生长',emoji:'🌱', element:'wood', quality:4, damage:4, heal:5, weaken:1, minArena:3, maxArena:4, desc:'造成4点伤害+回复5点HP+弱化1' },
    '冰封':   { name:'冰封', emoji:'🧊', element:'water', quality:4, damage:6, weaken:3, minArena:3, maxArena:4, desc:'造成6点伤害+弱化3' },
    '神圣盾': { name:'神圣盾', emoji:'✝️', element:'water', quality:4, damage:0, block:7, heal:2, minArena:3, maxArena:4, desc:'格挡7点+回复2点' },
    '潮汐之力':{ name:'潮汐之力',emoji:'🌊', element:'water', quality:4, damage:5, heal:4, weaken:1, minArena:3, maxArena:4, desc:'造成5点伤害+回复4点+弱化1' },
    '金刚钻': { name:'金刚钻', emoji:'💎', element:'metal', quality:4, damage:9, pierce:true, minArena:3, maxArena:4, desc:'造成9点伤害，无视护盾' },
    '黄金甲': { name:'黄金甲', emoji:'🛡️', element:'metal', quality:4, damage:0, block:8, reflect:3, minArena:3, maxArena:4, desc:'格挡8点+反伤3点' },
    '雷霆':   { name:'雷霆', emoji:'⚡', element:'void', quality:4, damage:8, weaken:2, minArena:3, maxArena:4, desc:'造成8点伤害+弱化2' },
    '暗杀':   { name:'暗杀', emoji:'🗡️', element:'earth', quality:4, damage:12, selfDamage:3, minArena:3, maxArena:4, desc:'造成12点伤害，自身受伤3点' },
    '山崩地裂':{ name:'山崩地裂',emoji:'⛰️', element:'earth', quality:4, damage:9, block:3, weaken:2, minArena:3, maxArena:4, desc:'造成9点+3护盾+弱化2' },
    '春回大地':{ name:'春回大地',emoji:'🌸', element:'spring', quality:4, damage:0, heal:7, block:4, minArena:3, maxArena:4, desc:'回复7点HP+格挡4点' },
    '夏日烈焰':{ name:'夏日烈焰',emoji:'☀️', element:'summer', quality:4, damage:9, burn:4, minArena:3, maxArena:4, desc:'造成9点伤害+灼烧4点' },
    '烈阳':   { name:'烈阳', emoji:'🌞', element:'summer', quality:4, damage:8, burn:3, pierce:true, minArena:3, maxArena:4, desc:'造成8点伤害+灼烧3点，无视护盾' },
    '冰河世纪':{ name:'冰河世纪',emoji:'🧊', element:'winter', quality:4, damage:7, weaken:4, minArena:3, maxArena:4, desc:'造成7点伤害+弱化4' },
    '暴风雪': { name:'暴风雪', emoji:'🌨️', element:'winter', quality:4, damage:6, weaken:4, minArena:3, maxArena:4, desc:'造成6点伤害+弱化4' },

    // ================================================================
    // 橙卡（14张，钻石专属）minArena=4, maxArena=4
    // 2火2毒2木2水1金2无1春1夏1冬
    // ================================================================
    '末日审判':{ name:'末日审判',emoji:'💀', element:'fire', quality:5, damage:15, selfDamage:5, minArena:4, maxArena:4, desc:'造成15点伤害，自身受伤5点' },
    '凤凰涅槃':{ name:'凤凰涅槃',emoji:'🔥', element:'fire', quality:5, damage:8, burn:4, heal:5, minArena:4, maxArena:4, desc:'造成8点伤害+灼烧4点+回复5点' },
    '终极毒素':{ name:'终极毒素',emoji:'☣️', element:'poison', quality:5, damage:6, poison:8, minArena:4, maxArena:4, desc:'造成6点伤害+中毒8点（2回合）' },
    '毒龙':   { name:'毒龙', emoji:'🐲', element:'poison', quality:5, damage:10, poison:4, pierce:true, minArena:4, maxArena:4, desc:'造成10点伤害+中毒4点，无视护盾' },
    '生命之泉':{ name:'生命之泉',emoji:'🏞️', element:'wood', quality:5, damage:0, fullHeal:true, heal:5, minArena:4, maxArena:4, desc:'回满HP+额外回复5点' },
    '世界树': { name:'世界树', emoji:'🌍', element:'wood', quality:5, damage:8, heal:6, weaken:2, minArena:4, maxArena:4, desc:'造成8点伤害+回复6点HP+弱化2' },
    '绝对零度':{ name:'绝对零度',emoji:'❄️', element:'water', quality:5, damage:8, weaken:5, minArena:4, maxArena:4, desc:'造成8点伤害+弱化5' },
    '深海之怒':{ name:'深海之怒',emoji:'🌊', element:'water', quality:5, damage:9, heal:4, block:5, minArena:4, maxArena:4, desc:'造成9点伤害+回复4点+格挡5点' },
    '王者之剑':{ name:'王者之剑',emoji:'👑', element:'metal', quality:5, damage:18, pierce:true, minArena:4, maxArena:4, desc:'造成18点伤害，无视护盾' },
    '虚空行者':{ name:'虚空行者',emoji:'🌌', element:'void', quality:5, damage:10, weaken:3, minArena:4, maxArena:4, desc:'造成10点伤害+弱化3' },
    '大地之母':{ name:'大地之母',emoji:'🌍', element:'earth', quality:5, damage:8, block:6, heal:4, minArena:4, maxArena:4, desc:'造成8点+6护盾+回复4' },
    '时间回溯':{ name:'时间回溯',emoji:'⏳', element:'void', quality:5, damage:0, fullHeal:true, minArena:4, maxArena:4, desc:'回满HP' },
    '春神降临':{ name:'春神降临',emoji:'🌸', element:'spring', quality:5, damage:0, fullHeal:true, heal:3, block:5, minArena:4, maxArena:4, desc:'回满HP+额外回复3点+格挡5点' },
    '凛冬之怒':{ name:'凛冬之怒',emoji:'❄️', element:'winter', quality:5, damage:10, weaken:4, minArena:4, maxArena:4, desc:'造成10点伤害+弱化4' }
};

const QUALITY_NAMES = { 1:'普通', 2:'优秀', 3:'稀有', 4:'史诗', 5:'传说' };
const QUALITY_COLORS = { 1:'#aaa', 2:'#3fb950', 3:'#58a6ff', 4:'#a371f7', 5:'#f0883e' };
const QUALITY_COINS = { 1:1, 2:2, 3:3, 4:5, 5:10 };

const GACHA_WEIGHTS = [
    { q:1, w:50 }, { q:2, w:30 }, { q:3, w:13 }, { q:4, w:5 }, { q:5, w:2 }
];
const GACHA_COST = 5;
const CARD_MAX_LEVEL = 3;

// 获取升级后的卡牌属性（level 1=原始，每升一级核心属性+30%并取整）
function getCardStats(cardName, level) {
    const base = ALL_CARDS[cardName];
    if (!base || level <= 1) return base;
    const mult = 1 + (level - 1) * 0.3;
    const upgraded = { ...base };
    if (upgraded.damage) upgraded.damage = Math.round(upgraded.damage * mult);
    if (upgraded.heal) upgraded.heal = Math.round(upgraded.heal * mult);
    if (upgraded.block) upgraded.block = Math.round(upgraded.block * mult);
    if (upgraded.burn) upgraded.burn = Math.round(upgraded.burn * mult);
    if (upgraded.poison) upgraded.poison = Math.round(upgraded.poison * mult);
    if (upgraded.weaken) upgraded.weaken = Math.round(upgraded.weaken * mult);
    if (upgraded.reflect) upgraded.reflect = Math.round(upgraded.reflect * mult);
    if (upgraded.selfDamage) upgraded.selfDamage = Math.round(upgraded.selfDamage * mult);
    if (upgraded.lifesteal) upgraded.lifesteal = Math.min(1.0, upgraded.lifesteal * mult);
    upgraded.level = level;
    return upgraded;
}

// ========== 道具定义 ==========
// 道具用于战斗中临时增强，每日可随机获得一个，每个道具可使用3次
const ALL_ITEMS = {
    '力量药水':   { name:'力量药水', emoji:'🧪', desc:'本回合伤害+3', effect:'dmg_boost', value:3 },
    '铁壁护符':   { name:'铁壁护符', emoji:'🛡️', desc:'本回合格挡+4', effect:'block_boost', value:4 },
    '生命药水':   { name:'生命药水', emoji:'❤️', desc:'立即回复5点HP', effect:'heal', value:5 },
    '淬毒匕首':   { name:'淬毒匕首', emoji:'🗡️', desc:'本回合附加中毒3点', effect:'add_poison', value:3 },
    '火焰之石':   { name:'火焰之石', emoji:'🔥', desc:'本回合附加灼烧3点', effect:'add_burn', value:3 },
    '弱化诅咒':   { name:'弱化诅咒', emoji:'👁️', desc:'对手下回合伤害-3', effect:'weaken_foe', value:3 },
    '吸血之刃':   { name:'吸血之刃', emoji:'🩸', desc:'本回合伤害50%吸血', effect:'lifesteal', value:0.5 },
    '穿甲箭':     { name:'穿甲箭', emoji:'🏹', desc:'本回合无视护盾', effect:'pierce', value:1 },
    '回复之泉':   { name:'回复之泉', emoji:'💚', desc:'立即回复8点HP', effect:'heal', value:8 },
    '荆棘甲':     { name:'荆棘甲', emoji:'🌿', desc:'本回合反伤4点', effect:'reflect', value:4 },
};
const ITEM_MAX_USES = 3; // 每个道具可使用次数

// ========== 基础属性升级 ==========
const ATTR_COST_BASE = 50;   // 攻击/防御基础金币消耗
const ATTR_COST_HP = 80;     // 血量基础金币消耗
const ATTR_ATK_PER_LV = 5;   // 每级攻击+5
const ATTR_DEF_PER_LV = 3;   // 每级防御+3
const ATTR_HP_PER_LV = 15;   // 每级最大生命+15

// ========== 频率限制 ==========
const rateLimitMap = new Map();
const ipRequestCount = new Map();

app.use((req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress;
    const now = Date.now();
    const record = ipRequestCount.get(ip) || { count:0, reset:now+15000 };
    if (now > record.reset) { record.count=1; record.reset=now+15000; }
    else { record.count++; }
    ipRequestCount.set(ip, record);
    if (record.count > 100) return res.status(429).send('Too Many Requests');
    next();
});

function checkRateLimit(socketId) {
    const now = Date.now();
    const record = rateLimitMap.get(socketId);
    if (!record || now > record.resetTime) { rateLimitMap.set(socketId, { count:1, resetTime:now+RATE_LIMIT_WINDOW }); return true; }
    record.count++;
    if (record.count > RATE_LIMIT_MAX) return false;
    return true;
}

setInterval(() => {
    const now = Date.now();
    for (const [k,v] of rateLimitMap) { if (now > v.resetTime) rateLimitMap.delete(k); }
    for (const [k,v] of ipRequestCount) { if (now > v.reset) ipRequestCount.delete(k); }
}, 60000);

function sanitize(str, maxLen) {
    if (typeof str !== 'string') return '';
    return str.replace(/[<>]/g, '').substring(0, maxLen).trim();
}

async function dbAddLog(type, message) {
    await dbRun('INSERT INTO server_logs (type, message) VALUES ($1, $2)', [type, message]);
}

async function dbAddGameRecord(roomId, player1, player2, winner, arena, rounds) {
    await dbRun('INSERT INTO game_records (room_id, player1, player2, winner, arena, rounds) VALUES ($1, $2, $3, $4, $5, $6)', [roomId, player1, player2, winner, arena, rounds]);
}

function gachaDraw() {
    const total = GACHA_WEIGHTS.reduce((s, x) => s + x.w, 0);
    let r = Math.random() * total;
    for (const g of GACHA_WEIGHTS) {
        r -= g.w;
        if (r <= 0) {
            const cards = Object.values(ALL_CARDS).filter(c => c.quality === g.q);
            return cards[Math.floor(Math.random() * cards.length)].name;
        }
    }
    return '木剑';
}

// ========== 游戏状态 ==========
let waitingPlayer = null;
const arenaQueues = { 1: null, 2: null, 3: null, 4: null };
const rooms = new Map();
const onlineUsers = new Map();
const userSockets = new Map();
const bannedDevices = new Map(); // deviceFingerprint -> bannedUntil timestamp
let serverStartTime = Date.now();
const SEASON_DURATION = 90 * 24 * 60 * 60 * 1000; // 90天

// 从数据库读取赛季开始时间，没有则用当前时间
let seasonStartTime = null;
(async () => {
    try {
        const log = await dbGet("SELECT created_at FROM server_logs WHERE type='season_start' ORDER BY id DESC LIMIT 1");
        if (log) {
            seasonStartTime = new Date(log.created_at).getTime();
            console.log(`📅 赛季已运行 ${Math.floor((Date.now()-seasonStartTime)/86400000)} 天`);
        } else {
            seasonStartTime = Date.now();
            await dbRun("INSERT INTO server_logs (type, message) VALUES ($1, $2)", ['season_start', '赛季开始']);
            console.log('📅 新赛季开始！');
        }
    } catch(e) {
        seasonStartTime = Date.now();
    }
})();

function generateRoomId() {
    return Math.random().toString(36).substring(2, 8).toUpperCase();
}

function newPlayerState(hp) {
    return { hp, maxHp: hp, lastAction:null, shieldActive:false, shieldBlock:0, reflectDmg:0, weaken:false, weakenAmount:0, doubleNext:false, invincible:false, burn:0, poison:null };
}

// 清理玩家在所有房间中的记录
function cleanPlayerRooms(socketId, exceptRoomId) {
    for (const [rid, room] of rooms.entries()) {
        if (exceptRoomId && rid === exceptRoomId) continue;
        if (room.players.includes(socketId)) {
            const other = room.players.find(id => id !== socketId);
            if (other && !other.startsWith('ai_')) io.to(other).emit('player:disconnected', { message: '对手离开了房间' });
            if (room._aiTimer) clearTimeout(room._aiTimer);
            rooms.delete(rid);
        }
    }
}

// ========== AI 系统 ==========
const AI_NAMES = ['暗影刺客','光明骑士','元素使者','深渊领主','风暴之灵','虚空行者','烈焰魔导师','冰霜女皇','自然守护者','时空旅人'];
const AI_DIFFICULTIES = { easy: 0.4, normal: 0.7, hard: 0.9 };

// AI 评估卡牌强度（基于当前游戏状态）
function aiScoreCard(cardName, card, aiState, enemyState, arenaHp) {
    let score = 0;
    // 基础伤害分
    score += (card.damage || 0) * 3;
    // 穿透无视护盾 — 对护盾目标价值更高
    if (card.pierce && enemyState.shieldActive) score += 15;
    else if (card.pierce) score += 5;
    // 灼烧价值
    if (card.burn) score += card.burn * 2;
    // 中毒持续伤害
    if (card.poison) score += card.poison * 2.5;
    // 弱化对手
    if (card.weaken) score += card.weaken * 2;
    // 回复
    if (card.heal) {
        const needHeal = arenaHp - aiState.hp;
        score += Math.min(card.heal, needHeal) * 2.5;
    }
    // 回满
    if (card.fullHeal) {
        const needHeal = arenaHp - aiState.hp;
        score += needHeal * 2;
    }
    // 护盾
    if (card.block) score += card.block * 1.5;
    // 反伤
    if (card.reflect) score += card.reflect * 1;
    // 吸血
    if (card.lifesteal) score += (card.damage || 0) * card.lifesteal * 1.5;
    // 自伤 — 扣分（除非能斩杀）
    if (card.selfDamage) {
        if ((card.damage || 0) >= enemyState.hp) score += 8; // 能斩杀就不扣
        else score -= card.selfDamage * 2;
    }
    // 属性克制
    const aiEl = card.element || null;
    const enemyLastCardName = enemyState.lastAction;
    if (aiEl && enemyLastCardName) {
        const enemyCard = ALL_CARDS[enemyLastCardName];
        if (enemyCard && enemyCard.element) {
            const mult = getElementMultiplier(aiEl, enemyCard.element);
            if (mult.mult > 1.0) score += (card.damage || 0) * 3; // 克制加分
            else if (mult.mult < 1.0) score -= (card.damage || 0) * 2; // 被克扣分
        }
    }
    // 毒属性对无属性目标有加成
    if (aiEl === 'poison' && (!enemyLastCardName || !ALL_CARDS[enemyLastCardName] || !ALL_CARDS[enemyLastCardName].element)) {
        score += (card.damage || 0) * 1.5;
    }
    // 濒死时优先回复/护盾
    if (aiState.hp < arenaHp * 0.3) {
        if (card.heal) score += 10;
        if (card.fullHeal) score += 20;
        if (card.block) score += 8;
    }
    // 能斩杀时大幅加分
    if ((card.damage || 0) + (card.burn || 0) + (card.poison || 0) >= enemyState.hp) {
        score += 25;
    }
    return score;
}

// AI 选牌：根据玩家卡牌强度匹配，避免AI过强
function aiPickCards(arenaLevel, playerCards) {
    // 分析玩家卡牌品质
    let playerMaxQuality = 1;
    if (playerCards && playerCards.length > 0) {
        for (const cn of playerCards) {
            const c = ALL_CARDS[cn];
            if (c && c.quality > playerMaxQuality) playerMaxQuality = c.quality;
        }
    }
    // AI 最高品质不超过玩家最高品质（同品质对战）
    const aiMaxQuality = playerMaxQuality;
    
    // 筛选竞技场可用 + 品质不超过上限的卡
    const available = Object.values(ALL_CARDS).filter(c => 
        c.minArena <= arenaLevel && c.maxArena >= arenaLevel && c.quality <= aiMaxQuality
    );
    
    // 按综合强度排序
    const sorted = available.sort((a, b) => {
        const sA = a.quality * 10 + (a.damage || 0) * 2 + (a.heal || 0) + (a.block || 0);
        const sB = b.quality * 10 + (b.damage || 0) * 2 + (b.heal || 0) + (b.block || 0);
        return sB - sA;
    });
    
    // 分析玩家属性（避免AI选克制玩家的属性）
    const playerElements = new Set();
    if (playerCards) {
        for (const cn of playerCards) {
            const c = ALL_CARDS[cn];
            if (c && c.element) playerElements.add(c.element);
        }
    }
    // 找出哪些属性克制玩家
    const counterPlayerElements = new Set();
    for (const pel of playerElements) {
        for (const [el, targets] of Object.entries(ELEMENT_MULTIPLIER)) {
            if (targets[pel]) counterPlayerElements.add(el);
        }
    }
    
    // 确保卡牌多样性：伤害卡 + 防御卡 + 特殊卡
    const picks = [];
    // 选一张伤害卡（damage≤3，不克制玩家属性）
    let dmgCards = sorted.filter(c => (c.damage || 0) >= 2 && (c.damage || 0) <= 3);
    // 优先选不克制玩家的
    const safeDmg = dmgCards.filter(c => !c.element || !counterPlayerElements.has(c.element));
    if (safeDmg.length > 0) picks.push(safeDmg[0].name);
    else if (dmgCards.length > 0) picks.push(dmgCards[0].name);
    // 选一张防御/回复卡
    const defCards = sorted.filter(c => c.heal || c.block || c.fullHeal);
    if (defCards.length > 0 && !picks.includes(defCards[0].name)) picks.push(defCards[0].name);
    // 选一张特殊效果卡（也避免克制玩家）
    let spCards = sorted.filter(c => c.weaken || c.poison || c.burn || c.pierce);
    const safeSp = spCards.filter(c => !c.element || !counterPlayerElements.has(c.element));
    if (safeSp.length > 0 && !picks.includes(safeSp[0].name)) picks.push(safeSp[0].name);
    else if (spCards.length > 0 && !picks.includes(spCards[0].name)) picks.push(spCards[0].name);
    // 补充到3张
    for (const c of sorted) {
        if (picks.length >= 3) break;
        if (!picks.includes(c.name)) picks.push(c.name);
    }
    return picks.slice(0, 3);
}

// AI 回合决策
function aiDecideAction(aiState, enemyState, aiCards, arenaHp) {
    // 评分所有可用卡牌
    const scored = aiCards.map(cn => {
        const card = ALL_CARDS[cn];
        if (!card) return { name: cn, score: -999 };
        return { name: cn, score: aiScoreCard(cn, card, aiState, enemyState, arenaHp) };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0].name;
}

// AI 回合执行（服务器自动处理）
async function aiTakeTurn(roomId, room) {
    const gs = room.gameState;
    if (!gs || gs.winner) return;

    const aiId = room.aiPlayer;
    const humanId = room.players[0];
    const aiState = gs[aiId];
    const humanState = gs[humanId];
    const arena = ARENAS[room.arenaLevel];
    const aiMaxHp = room.aiHp || 25;

    // AI 选择最优卡牌
    const action = aiDecideAction(aiState, humanState, room.aiCards, aiMaxHp);
    const card = ALL_CARDS[action];
    if (!card) return;

    // ===== 以下逻辑与 game:action 完全相同 =====
    // 灼烧
    let burnDmg = aiState.burn || 0;
    if (burnDmg > 0) {
        aiState.hp = Math.max(0, aiState.hp - burnDmg);
        aiState.burn = 0;
    }
    // 中毒
    if (aiState.poison) {
        aiState.hp = Math.max(0, aiState.hp - aiState.poison.dmg);
        aiState.poison.turns--;
        if (aiState.poison.turns <= 0) aiState.poison = null;
    }

    aiState.lastAction = action;
    let damage = card.damage || 0;
    let logMsg = '';

    // 属性克制
    const aiElement = card.element || null;
    let humanElement = null;
    const humanLastCardName = humanState.lastAction;
    if (humanLastCardName) {
        const humanLastCard = ALL_CARDS[humanLastCardName];
        if (humanLastCard) humanElement = humanLastCard.element || null;
    }
    if (aiElement && humanElement) {
        const mult = getElementMultiplier(aiElement, humanElement);
        if (mult.mult !== 1.0) {
            const oldDamage = damage;
            damage = Math.floor(damage * mult.mult);
            if (mult.mult > 1.0) {
                logMsg = `🤖 ${ELEMENTS[aiElement].emoji} ${card.emoji} ${card.name}（${ELEMENTS[aiElement].name}克${ELEMENTS[humanElement].name} +${Math.round((mult.mult-1)*100)}% 伤害 ${oldDamage}→${damage}）`;
            } else {
                logMsg = `🤖 ${ELEMENTS[aiElement].emoji} ${card.emoji} ${card.name}（${ELEMENTS[aiElement].name}被${ELEMENTS[humanElement].name}克制 -${Math.round((1-mult.mult)*100)}% 伤害 ${oldDamage}→${damage}）`;
            }
        } else {
            logMsg = `🤖 ${card.emoji} ${card.name}`;
        }
    } else if (aiElement && !humanElement) {
        if (aiElement === 'poison') {
            damage = Math.floor(damage * 1.2);
            logMsg = `🤖 ☠️ ${card.emoji} ${card.name}（毒属性+20%）`;
        } else {
            logMsg = `🤖 ${card.emoji} ${card.name}`;
        }
    } else {
        logMsg = `🤖 ${card.emoji} ${card.name}`;
    }

    // 弱化
    if (aiState.weaken) {
        damage = Math.max(0, damage - (aiState.weakenAmount || 2));
        aiState.weaken = false;
        aiState.weakenAmount = 0;
    }
    if (aiState.doubleNext) {
        damage *= 2;
        aiState.doubleNext = false;
    }

    // 伤害结算
    // === 属性加成：防御减伤 ===
    const attrDefBonus = (room.playerAttr && room.playerAttr.defLv || 0) * ATTR_DEF_PER_LV;
    if (attrDefBonus > 0) {
        damage = Math.max(0, damage - attrDefBonus);
        logMsg += `（防御-${attrDefBonus}）`;
    }
    if (card.pierce) {
        logMsg += `（无视护盾）！造成 ${damage} 点伤害`;
    } else if (humanState.shieldActive) {
        const block = humanState.shieldBlock || 0;
        damage = Math.max(0, damage - block);
        logMsg += `！被护盾格挡 ${block} 点，实际伤害 ${damage}`;
        humanState.shieldActive = false;
        humanState.shieldBlock = 0;
        if (humanState.reflectDmg) {
            aiState.hp = Math.max(0, aiState.hp - humanState.reflectDmg);
            logMsg += `，反伤 ${humanState.reflectDmg} 点`;
            humanState.reflectDmg = 0;
        }
    } else if (humanState.invincible) {
        damage = 0;
        logMsg += ' 🏰 被绝对防御挡下！';
        humanState.invincible = false;
    } else {
        logMsg += `！造成 ${damage} 点伤害`;
    }

    // 效果结算
    if (card.block) { aiState.shieldActive = true; aiState.shieldBlock = card.block; logMsg += `，获得 ${card.block} 点护盾`; }
    if (card.reflect) { aiState.reflectDmg = card.reflect; }
    if (card.heal) { aiState.hp = Math.min(aiMaxHp, aiState.hp + card.heal); logMsg += `，回复 ${card.heal} 点HP`; }
    if (card.fullHeal) { aiState.hp = aiMaxHp; logMsg += '，回满HP！'; }
    if (card.lifesteal) { const steal = Math.floor(damage * card.lifesteal); aiState.hp = Math.min(aiMaxHp, aiState.hp + steal); logMsg += `，吸血 ${steal} 点`; }
    if (card.burn) { humanState.burn = (humanState.burn || 0) + card.burn; logMsg += `，灼烧 ${card.burn} 点`; }
    if (card.weaken) { humanState.weaken = true; humanState.weakenAmount = card.weaken; logMsg += `，弱化${card.weaken}`; }
    if (card.invincible) { aiState.invincible = true; }
    if (card.doubleNext) { aiState.doubleNext = true; }
    if (card.selfDamage) { aiState.hp = Math.max(0, aiState.hp - card.selfDamage); logMsg += `，自身受伤 ${card.selfDamage} 点`; }
    if (card.poison) { humanState.poison = { dmg: card.poison, turns: 2 }; logMsg += `，中毒 ${card.poison} 点（持续2回合）`; }

    humanState.hp = Math.max(0, humanState.hp - damage);
    gs.log.push({ round: gs.round, attacker: aiId, action, damage, p1hp: gs[room.players[0]].hp, p2hp: gs[aiId].hp, msg: logMsg });

    // 胜负判定
    if (humanState.hp <= 0) {
        gs.winner = aiId;
        io.to(roomId).emit('game:over', { winner: aiId, loser: humanId, gameState: gs, log: gs.log });
        const humanName = onlineUsers.get(humanId);
        if (humanName) {
            const hUser = await dbGet('SELECT exp, coins FROM users WHERE username=$1', [humanName]);
            if (hUser) {
                await dbRun('UPDATE users SET exp=$1 WHERE username=$2', [hUser.exp + Math.floor(arena.expPerWin / 2), humanName]);
            }
        }
        await dbAddGameRecord(roomId, room.player1Name || humanId.substring(0, 8), room.player2Name || 'AI-'+room.aiName, room.aiName, arena.name, gs.round);
        await dbAddLog('game', `${arena.name}房间 ${roomId} 结束，胜者 AI(${room.aiName})`);
        room._ended = true;
        setTimeout(() => { if (rooms.get(roomId) && rooms.get(roomId)._ended) rooms.delete(roomId); }, 10000);
        return;
    }
    if (aiState.hp <= 0) {
        gs.winner = humanId;
        io.to(roomId).emit('game:over', { winner: humanId, loser: aiId, gameState: gs, log: gs.log });
        const humanName = onlineUsers.get(humanId);
        if (humanName) {
            const hUser = await dbGet('SELECT exp, coins, level FROM users WHERE username=$1', [humanName]);
            if (hUser) {
                // 奖励 = 基础奖励 + 血量加成（每多1血+10金币）
                const aiHpBonus = Math.max(0, (room.aiHp || 25) - 25) * 10;
                const totalCoins = arena.coinsPerWin + aiHpBonus;
                await dbRun('UPDATE users SET exp=$1, coins=$2 WHERE username=$3', [hUser.exp + arena.expPerWin, hUser.coins + totalCoins, humanName]);
            }
            // AI对战胜利也计入每日胜场
            const today = new Date().toISOString().split('T')[0];
            const wd = await dbGet('SELECT daily_wins, last_win_date FROM users WHERE username=$1', [humanName]);
            let dw = (wd && wd.last_win_date === today) ? (wd.daily_wins || 0) + 1 : 1;
            await dbRun('UPDATE users SET daily_wins=$1, last_win_date=$2 WHERE username=$3', [dw, today, humanName]);
        }
        await dbAddGameRecord(roomId, room.player1Name || humanId.substring(0, 8), room.player2Name || 'AI-'+room.aiName, room.player1Name || humanId.substring(0, 8), arena.name, gs.round);
        await dbAddLog('game', `${arena.name}房间 ${roomId} 结束，胜者 ${room.player1Name}`);
        room._ended = true;
        setTimeout(() => { if (rooms.get(roomId) && rooms.get(roomId)._ended) rooms.delete(roomId); }, 10000);
        return;
    }

    room.turn = humanId;
    gs.round++;
    io.to(roomId).emit('game:update', { turn: room.turn, gameState: gs, lastAction: { player: aiId, action, msg: logMsg } });
}

// ========== Socket.io ==========
io.on('connection', (socket) => {
    console.log(`新连接: ${socket.id.substring(0, 8)}`);

    // ========== 登录/注册 ==========
    socket.on('auth:register', async ({ username, password, deviceFingerprint }) => {
        if (!checkRateLimit(socket.id)) { socket.emit('auth:error', { message: '操作过于频繁' }); return; }
        username = sanitize(username, MAX_USERNAME_LEN);
        password = sanitize(password, MAX_PASSWORD_LEN);
        if (!username || !password || username.length < 2 || password.length < 2) { socket.emit('auth:error', { message: '账号和密码至少2个字符' }); return; }
        // 检查设备封禁
        if (deviceFingerprint) {
            const devBan = bannedDevices.get(deviceFingerprint);
            if (devBan && Date.now() < devBan) {
                const remain = Math.ceil((devBan - Date.now()) / 1000);
                const days = Math.floor(remain / 86400);
                const hours = Math.floor((remain % 86400) / 3600);
                const mins = Math.floor((remain % 3600) / 60);
                const timeStr = days > 0 ? `${days}天${hours}小时${mins}分钟` : `${hours}小时${mins}分钟`;
                socket.emit('auth:error', { message: `此设备已被封禁～剩余封禁时间:${timeStr}～` });
                return;
            }
        }
        const existing = await dbGet('SELECT username FROM users WHERE username = $1', [username]);
        if (existing) { socket.emit('auth:error', { message: '该账号已被注册' }); return; }
        try {
            const hash = await bcrypt.hash(password, SALT_ROUNDS);
            await dbRun('INSERT INTO users (username, password) VALUES ($1, $2)', [username, hash]);
            onlineUsers.set(socket.id, username);
            userSockets.set(username, socket.id);
            socket.emit('auth:success', { username, message: '注册成功！', level:1, exp:0, coins:0, cards:['火花','水滴','小盾'] });
            await dbAddLog('info', `新用户注册: ${username}`);
        } catch(e) { socket.emit('auth:error', { message: '服务器错误' }); }
    });

    socket.on('auth:login', async ({ username, password }) => {
        if (!checkRateLimit(socket.id)) { socket.emit('auth:error', { message: '操作过于频繁' }); return; }
        username = sanitize(username, MAX_USERNAME_LEN);
        password = sanitize(password, MAX_PASSWORD_LEN);
        const user = await dbGet('SELECT username, password, level, exp, coins, cards, banned_until, ban_count FROM users WHERE username = $1', [username]);
        if (!user) { socket.emit('auth:error', { message: '账号不存在' }); return; }
        // 检查封禁
        if (user.banned_until) {
            const banEnd = new Date(user.banned_until).getTime();
            if (Date.now() < banEnd) {
                const remain = Math.ceil((banEnd - Date.now()) / 1000);
                const days = Math.floor(remain / 86400);
                const hours = Math.floor((remain % 86400) / 3600);
                const mins = Math.floor((remain % 3600) / 60);
                const timeStr = days > 0 ? `${days}天${hours}小时${mins}分钟` : `${hours}小时${mins}分钟`;
                socket.emit('auth:error', { message: `您当前处于封号中～剩余封禁时间:${timeStr}～` });
                return;
            }
            // 封禁已过期，清除
            await dbRun('UPDATE users SET banned_until=NULL WHERE username=$1', [username]);
        }
        try {
            if (!(await bcrypt.compare(password, user.password))) { socket.emit('auth:error', { message: '密码错误' }); return; }
            // 顶号
            const oldSid = userSockets.get(username);
            if (oldSid && oldSid !== socket.id) {
                const oldSock = io.sockets.sockets.get(oldSid);
                if (oldSock) {
                    oldSock.emit('auth:kicked', { message: '您的账号在其他设备登录，当前设备已被迫下线' });
                    onlineUsers.delete(oldSid);
                    for (const [rid, room] of rooms.entries()) {
                        if (room.players.includes(oldSid)) {
                            const other = room.players.find(id => id !== oldSid);
                            if (other) io.to(other).emit('player:disconnected', { message: '对手已断开连接' });
                            rooms.delete(rid);
                        }
                    }
                    setTimeout(() => oldSock.disconnect(true), 500);
                }
            }
            onlineUsers.set(socket.id, username);
            userSockets.set(username, socket.id);
            let cards = [];
            try { cards = JSON.parse(user.cards); } catch(e) { cards = ['火花','水滴','小盾']; }

            // 累计登录
            const today = new Date().toISOString().split('T')[0];
            const fullUser = await dbGet('SELECT last_login, login_days, last_signin, signin_days, daily_wins, last_win_date, claimed_win_rewards, claimed_login_rewards, items, last_daily_item, card_levels, atk_lv, def_lv, hp_lv FROM users WHERE username=$1', [username]);
            let loginDays = (fullUser && fullUser.login_days) || 0;
            let lastLogin = fullUser ? fullUser.last_login : null;
            if (lastLogin !== today) {
                loginDays++;
                await dbRun('UPDATE users SET login_days=$1, last_login=$2 WHERE username=$3', [loginDays, today, username]);
            }
            const canSignin = (!fullUser || fullUser.last_signin !== today);
            const signinDays = (fullUser && fullUser.signin_days) || 0;
            let dailyWins = 0;
            let claimedWinRewards = [];
            let claimedLoginRewards = [];
            let items = [];
            let lastDailyItem = null;
            let cardLevels = {};
            if (fullUser) {
                if (fullUser.last_win_date === today) {
                    dailyWins = fullUser.daily_wins || 0;
                    try { claimedWinRewards = JSON.parse(fullUser.claimed_win_rewards || '[]'); } catch(e) {}
                } else {
                    // 新的一天，重置胜场和奖励领取状态
                    dailyWins = 0;
                    claimedWinRewards = [];
                    await dbRun('UPDATE users SET daily_wins=0, claimed_win_rewards=$1 WHERE username=$2', ['[]', username]);
                }
                try { claimedLoginRewards = JSON.parse(fullUser.claimed_login_rewards || '[]'); } catch(e) {}
                try { items = JSON.parse(fullUser.items || '[]'); } catch(e) {}
                try { cardLevels = JSON.parse(fullUser.card_levels || '{}'); } catch(e) {}
                lastDailyItem = fullUser.last_daily_item || null;
            }

            socket.emit('auth:success', {
                username, message: '登录成功！',
                level: user.level, exp: user.exp, coins: user.coins, cards,
                cardLevels,
                atkLv: (fullUser && fullUser.atk_lv) || 0,
                defLv: (fullUser && fullUser.def_lv) || 0,
                hpLv: (fullUser && fullUser.hp_lv) || 0,
                canSignin, signinDays, loginDays,
                dailyWins, claimedWinRewards, claimedLoginRewards,
                items, canDailyItem: lastDailyItem !== today
            });
            await dbAddLog('info', `用户登录: ${username}`);
        } catch(e) { socket.emit('auth:error', { message: '服务器错误' }); }
    });

    socket.on('auth:logout', async () => {
        const u = onlineUsers.get(socket.id);
        if (u) { if (userSockets.get(u) === socket.id) userSockets.delete(u); await dbAddLog('info', `用户登出: ${u}`); }
        onlineUsers.delete(socket.id);
        socket.emit('auth:loggedOut');
    });

    // ========== 福利系统 ==========
    // 每日签到
    socket.on('welfare:signin', async () => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const today = new Date().toISOString().split('T')[0];
        const user = await dbGet('SELECT last_signin, signin_days, coins FROM users WHERE username=$1', [username]);
        if (user && user.last_signin === today) {
            socket.emit('welfare:signinResult', { success: false, message: '今日已签到' });
            return;
        }
        const newDays = (user ? user.signin_days : 0) + 1;
        const coins = 30 + Math.floor(newDays / 7) * 20; // 基础30，每7天+20
        await dbRun('UPDATE users SET last_signin=$1, signin_days=$2, coins=coins+$3 WHERE username=$4', [today, newDays, coins, username]);
        socket.emit('welfare:signinResult', { success: true, message: `签到成功！+${coins}金币`, coins, signinDays: newDays });
        await dbAddLog('info', `${username} 签到第${newDays}天，获得${coins}金币`);
    });

    // 每日胜场奖励（前3胜）
    socket.on('welfare:claimWinReward', async ({ tier }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const today = new Date().toISOString().split('T')[0];
        const user = await dbGet('SELECT daily_wins, last_win_date, coins, exp, level, claimed_win_rewards FROM users WHERE username=$1', [username]);
        if (!user) return;
        let claimed = [];
        try { claimed = JSON.parse(user.claimed_win_rewards || '[]'); } catch(e) {}
        if (claimed.includes(tier)) {
            socket.emit('welfare:claimResult', { success: false, message: '该档位奖励已领取' });
            return;
        }
        const winNeeded = [1, 2, 3][tier];
        if (!winNeeded || (user.last_win_date !== today) || (user.daily_wins || 0) < winNeeded) {
            socket.emit('welfare:claimResult', { success: false, message: `需要今日胜利${winNeeded}场` });
            return;
        }
        // 奖励：1胜=20金币+10经验，2胜=40金币+20经验，3胜=60金币+30经验+随机卡牌
        const rewards = [
            { coins: 20, exp: 10 },
            { coins: 40, exp: 20 },
            { coins: 60, exp: 30, card: true }
        ];
        const r = rewards[tier];
        claimed.push(tier);
        let extraMsg = '';
        if (r.card) {
            // 随机给一张品质1-2的卡
            const pool = Object.entries(ALL_CARDS).filter(([n, c]) => c.quality <= 2);
            const pick = pool[Math.floor(Math.random() * pool.length)];
            let userCards = [];
            try { userCards = JSON.parse((await dbGet('SELECT cards FROM users WHERE username=$1', [username])).cards || '[]'); } catch(e) {}
            if (!userCards.includes(pick[0])) userCards.push(pick[0]); else userCards.push(pick[0]);
            await dbRun('UPDATE users SET coins=coins+$1, exp=exp+$2, claimed_win_rewards=$3, cards=$4 WHERE username=$5', [r.coins, r.exp, JSON.stringify(claimed), JSON.stringify(userCards), username]);
            extraMsg = ` + 随机卡牌「${pick[1].name}」`;
        } else {
            await dbRun('UPDATE users SET coins=coins+$1, exp=exp+$2, claimed_win_rewards=$3 WHERE username=$4', [r.coins, r.exp, JSON.stringify(claimed), username]);
        }
        socket.emit('welfare:claimResult', { success: true, message: `领取成功！+${r.coins}金币 +${r.exp}经验${extraMsg}`, tier });
        await dbAddLog('info', `${username} 领取第${tier+1}档胜场奖励`);
    });

    // 累计登录奖励
    socket.on('welfare:claimLoginReward', async ({ day }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const user = await dbGet('SELECT login_days, coins, exp, claimed_login_rewards FROM users WHERE username=$1', [username]);
        if (!user) return;
        let claimed = [];
        try { claimed = JSON.parse(user.claimed_login_rewards || '[]'); } catch(e) {}
        if (claimed.includes(day)) {
            socket.emit('welfare:claimResult', { success: false, message: '该奖励已领取' });
            return;
        }
        if (user.login_days < day) {
            socket.emit('welfare:claimResult', { success: false, message: `需要累计登录${day}天` });
            return;
        }
        // 奖励阶梯：3天=50金币，7天=100金币+随机卡牌，14天=200金币，30天=500金币+随机卡牌
        const rewards = {
            3: { coins: 50, exp: 0 },
            7: { coins: 100, exp: 50, card: true },
            14: { coins: 200, exp: 0 },
            30: { coins: 500, exp: 100, card: true }
        };
        const r = rewards[day];
        if (!r) { socket.emit('welfare:claimResult', { success: false, message: '无效奖励档位' }); return; }
        claimed.push(day);
        let extraMsg = '';
        if (r.card) {
            const pool = Object.entries(ALL_CARDS).filter(([n, c]) => c.quality <= 2);
            const pick = pool[Math.floor(Math.random() * pool.length)];
            let userCards = [];
            try { userCards = JSON.parse((await dbGet('SELECT cards FROM users WHERE username=$1', [username])).cards || '[]'); } catch(e) {}
            if (!userCards.includes(pick[0])) userCards.push(pick[0]); else userCards.push(pick[0]);
            await dbRun('UPDATE users SET coins=coins+$1, exp=exp+$2, claimed_login_rewards=$3, cards=$4 WHERE username=$5', [r.coins, r.exp, JSON.stringify(claimed), JSON.stringify(userCards), username]);
            extraMsg = ` + 随机卡牌「${pick[1].name}」`;
        } else {
            await dbRun('UPDATE users SET coins=coins+$1, exp=exp+$2, claimed_login_rewards=$3 WHERE username=$4', [r.coins, r.exp, JSON.stringify(claimed), username]);
        }
        socket.emit('welfare:claimResult', { success: true, message: `领取成功！+${r.coins}金币 +${r.exp}经验${extraMsg}`, day });
        await dbAddLog('info', `${username} 领取累计${day}天登录奖励`);
    });

    // 获取福利状态
    socket.on('welfare:status', async () => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const today = new Date().toISOString().split('T')[0];
        const user = await dbGet('SELECT last_signin, signin_days, login_days, daily_wins, last_win_date, claimed_win_rewards, claimed_login_rewards, items, last_daily_item FROM users WHERE username=$1', [username]);
        if (!user) return;
        let claimedWin = [], claimedLogin = [], items = [];
        if (user.last_win_date === today) {
            try { claimedWin = JSON.parse(user.claimed_win_rewards || '[]'); } catch(e) {}
        } else {
            // 新的一天，重置胜场奖励
            await dbRun('UPDATE users SET daily_wins=0, claimed_win_rewards=$1 WHERE username=$2', ['[]', username]);
        }
        try { claimedLogin = JSON.parse(user.claimed_login_rewards || '[]'); } catch(e) {}
        try { items = JSON.parse(user.items || '[]'); } catch(e) {}
        socket.emit('welfare:status', {
            canSignin: user.last_signin !== today,
            signinDays: user.signin_days || 0,
            loginDays: user.login_days || 0,
            dailyWins: (user.last_win_date === today) ? (user.daily_wins || 0) : 0,
            claimedWinRewards: claimedWin,
            claimedLoginRewards: claimedLogin,
            canDailyItem: user.last_daily_item !== today,
            items: items
        });
    });

    // 每日随机道具+卡牌
    socket.on('welfare:claimDailyItem', async () => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const today = new Date().toISOString().split('T')[0];
        const user = await dbGet('SELECT last_daily_item, items, cards FROM users WHERE username=$1', [username]);
        if (!user) return;
        if (user.last_daily_item === today) {
            socket.emit('welfare:claimResult', { success: false, message: '今日已领取每日道具' });
            return;
        }
        // 随机选一个道具
        const itemKeys = Object.keys(ALL_ITEMS);
        const pickedItem = itemKeys[Math.floor(Math.random() * itemKeys.length)];
        // 随机选一张任意品质的卡牌
        const cardPool = Object.entries(ALL_CARDS);
        const pickedCard = cardPool[Math.floor(Math.random() * cardPool.length)];
        // 更新道具列表
        let items = [];
        try { items = JSON.parse(user.items || '[]'); } catch(e) {}
        items.push({ name: pickedItem, uses: ITEM_MAX_USES });
        // 更新卡牌列表
        let userCards = [];
        try { userCards = JSON.parse(user.cards || '[]'); } catch(e) {}
        if (!userCards.includes(pickedCard[0])) userCards.push(pickedCard[0]); else userCards.push(pickedCard[0]);
        await dbRun('UPDATE users SET last_daily_item=$1, items=$2, cards=$3 WHERE username=$4', [today, JSON.stringify(items), JSON.stringify(userCards), username]);
        const itemInfo = ALL_ITEMS[pickedItem];
        const cardInfo = pickedCard[1];
        socket.emit('welfare:claimResult', {
            success: true,
            message: `获得道具「${itemInfo.emoji} ${pickedItem}」(${ITEM_MAX_USES}次) + 卡牌「${cardInfo.emoji} ${cardInfo.name}」(${QUALITY_NAMES[cardInfo.quality]})`,
            dailyItem: { item: pickedItem, emoji: itemInfo.emoji, desc: itemInfo.desc, uses: ITEM_MAX_USES },
            dailyCard: { name: cardInfo.name, emoji: cardInfo.emoji, quality: cardInfo.quality }
        });
        await dbAddLog('info', `${username} 领取每日道具「${pickedItem}」+ 卡牌「${cardInfo.name}」`);
    });

    // ========== 基础属性升级 ==========
    socket.on('attr:upgrade', async ({ attr }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        if (!['atk','def','hp'].includes(attr)) {
            socket.emit('attr:upgradeResult', { success: false, message: '无效的属性类型' });
            return;
        }
        const col = attr + '_lv';
        const user = await dbGet(`SELECT coins, ${col} FROM users WHERE username=$1`, [username]);
        if (!user) return;
        const curLv = user[col] || 0;
        const baseCost = attr === 'hp' ? ATTR_COST_HP : ATTR_COST_BASE;
        // 每级消耗递增：基础消耗 × (当前等级+1)
        const cost = baseCost * (curLv + 1);
        if (user.coins < cost) {
            socket.emit('attr:upgradeResult', { success: false, message: `金币不足，需要${cost}金币` });
            return;
        }
        const newLv = curLv + 1;
        await dbRun(`UPDATE users SET coins=coins-$1, ${col}=$2 WHERE username=$3`, [cost, newLv, username]);
        // 返回最新属性值
        const perLv = attr === 'atk' ? ATTR_ATK_PER_LV : attr === 'def' ? ATTR_DEF_PER_LV : ATTR_HP_PER_LV;
        socket.emit('attr:upgradeResult', {
            success: true,
            attr,
            level: newLv,
            value: newLv * perLv,
            cost,
            message: `升级成功！${attr==='atk'?'攻击':attr==='def'?'防御':'血量'} Lv.${newLv}（+${perLv}）`
        });
        // 更新用户金币
        const updated = await dbGet('SELECT coins FROM users WHERE username=$1', [username]);
        if (updated) socket.emit('user:data', { coins: updated.coins });
        await dbAddLog('info', `${username} 升级${attr}属性至Lv.${newLv}，消耗${cost}金币`);
    });

    // 获取属性信息
    socket.on('attr:info', async () => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const user = await dbGet('SELECT atk_lv, def_lv, hp_lv, coins FROM users WHERE username=$1', [username]);
        if (!user) return;
        socket.emit('attr:info', {
            atkLv: user.atk_lv || 0,
            defLv: user.def_lv || 0,
            hpLv: user.hp_lv || 0,
            atkVal: (user.atk_lv || 0) * ATTR_ATK_PER_LV,
            defVal: (user.def_lv || 0) * ATTR_DEF_PER_LV,
            hpVal: (user.hp_lv || 0) * ATTR_HP_PER_LV,
            coins: user.coins || 0
        });
    });

    // 战斗中使用道具
    socket.on('game:useItem', async ({ roomId, itemName }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const room = rooms.get(roomId);
        if (!room || !room.gameState || room.gameState.winner) {
            socket.emit('game:error', { message: '游戏状态无效' });
            return;
        }
        if (room.turn !== socket.id) {
            socket.emit('game:error', { message: '不是你的回合' });
            return;
        }
        const itemDef = ALL_ITEMS[itemName];
        if (!itemDef) {
            socket.emit('game:error', { message: '无效的道具' });
            return;
        }
        // 检查用户道具库存
        const user = await dbGet('SELECT items FROM users WHERE username=$1', [username]);
        if (!user) return;
        let items = [];
        try { items = JSON.parse(user.items || '[]'); } catch(e) {}
        const itemIdx = items.findIndex(i => i.name === itemName);
        if (itemIdx < 0 || items[itemIdx].uses <= 0) {
            socket.emit('game:error', { message: '道具不足或已用完' });
            return;
        }
        // 消耗一次使用次数
        items[itemIdx].uses--;
        if (items[itemIdx].uses <= 0) items.splice(itemIdx, 1);
        await dbRun('UPDATE users SET items=$1 WHERE username=$2', [JSON.stringify(items), username]);

        // 应用道具效果
        const gs = room.gameState;
        const attackerState = gs[socket.id];
        const defender = room.players.find(id => id !== socket.id) || room.aiPlayer;
        const defenderState = gs[defender];
        let effectMsg = '';

        if (itemDef.effect === 'dmg_boost') {
            attackerState.itemDmgBoost = (attackerState.itemDmgBoost || 0) + itemDef.value;
            effectMsg = `伤害+${itemDef.value}`;
        } else if (itemDef.effect === 'block_boost') {
            attackerState.block = (attackerState.block || 0) + itemDef.value;
            effectMsg = `护盾+${itemDef.value}`;
        } else if (itemDef.effect === 'heal') {
            const isAI = attackerId === room.aiPlayer;
            const maxHp = isAI ? (room.aiHp || 25) : (ARENAS[room.arenaLevel] ? ARENAS[room.arenaLevel].hp : 25);
            attackerState.hp = Math.min(maxHp, attackerState.hp + itemDef.value);
            effectMsg = `回复${itemDef.value}HP`;
        } else if (itemDef.effect === 'add_poison') {
            defenderState.poison = { dmg: itemDef.value, turns: 2 };
            effectMsg = `对手中毒${itemDef.value}点（2回合）`;
        } else if (itemDef.effect === 'add_burn') {
            defenderState.burn = (defenderState.burn || 0) + itemDef.value;
            effectMsg = `对手灼烧+${itemDef.value}`;
        } else if (itemDef.effect === 'weaken_foe') {
            defenderState.itemWeaken = (defenderState.itemWeaken || 0) + itemDef.value;
            effectMsg = `对手下回合伤害-${itemDef.value}`;
        } else if (itemDef.effect === 'lifesteal') {
            attackerState.itemLifesteal = (attackerState.itemLifesteal || 0) + itemDef.value;
            effectMsg = `本回合${Math.round(itemDef.value*100)}%吸血`;
        } else if (itemDef.effect === 'pierce') {
            attackerState.itemPierce = true;
            effectMsg = `本回合无视护盾`;
        } else if (itemDef.effect === 'reflect') {
            attackerState.reflect = (attackerState.reflect || 0) + itemDef.value;
            effectMsg = `反伤+${itemDef.value}`;
        }

        io.to(roomId).emit('game:itemUsed', {
            player: socket.id,
            playerName: username,
            item: itemName,
            itemEmoji: itemDef.emoji,
            effectMsg
        });
        await dbAddLog('info', `${username} 使用道具「${itemName}」(剩余${items.length>0&&items[itemIdx]?items[itemIdx].uses:0}次)`);
    });

    // 获取玩家道具列表
    socket.on('items:get', async () => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const user = await dbGet('SELECT items FROM users WHERE username=$1', [username]);
        let items = [];
        try { items = JSON.parse(user.items || '[]'); } catch(e) {}
        // 附带道具定义信息
        const detailed = items.map(i => {
            const def = ALL_ITEMS[i.name];
            return { name: i.name, uses: i.uses, emoji: def ? def.emoji : '❓', desc: def ? def.desc : '', effect: def ? def.effect : '', value: def ? def.value : 0 };
        });
        socket.emit('items:list', { items: detailed, maxUses: ITEM_MAX_USES });
    });

    socket.on('cards:getInfo', () => {
        socket.emit('cards:info', { cards: ALL_CARDS, elements: ELEMENTS });
    });

    // 卡牌升级
    socket.on('cards:upgrade', async ({ cardName }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const cardDef = ALL_CARDS[cardName];
        if (!cardDef) { socket.emit('cards:upgradeResult', { success: false, message: '无效卡牌' }); return; }
        const user = await dbGet('SELECT cards, card_levels FROM users WHERE username=$1', [username]);
        if (!user) return;
        let cards = [];
        try { cards = JSON.parse(user.cards || '[]'); } catch(e) {}
        let levels = {};
        try { levels = JSON.parse(user.card_levels || '{}'); } catch(e) {}
        const currentLevel = levels[cardName] || 1;
        if (currentLevel >= CARD_MAX_LEVEL) {
            socket.emit('cards:upgradeResult', { success: false, message: '已达到最高等级' });
            return;
        }
        // 需要消耗1张同名卡（不算第一张）
        const count = cards.filter(c => (typeof c === 'string' ? c : c.name) === cardName).length;
        if (count < 2) {
            socket.emit('cards:upgradeResult', { success: false, message: '需要1张同名卡牌来升级（至少拥有2张）' });
            return;
        }
        // 移除一张
        let removed = false;
        cards = cards.filter(c => {
            const cn = typeof c === 'string' ? c : c.name;
            if (!removed && cn === cardName) { removed = true; return false; }
            return true;
        });
        levels[cardName] = currentLevel + 1;
        await dbRun('UPDATE users SET cards=$1, card_levels=$2 WHERE username=$3', [JSON.stringify(cards), JSON.stringify(levels), username]);
        const newCard = getCardStats(cardName, levels[cardName]);
        socket.emit('cards:upgradeResult', {
            success: true,
            message: `「${cardName}」升级成功！Lv.${levels[cardName]}`,
            cardName, newLevel: levels[cardName], cards,
            cardLevels: levels,
            upgraded: {
                damage: newCard.damage, heal: newCard.heal, block: newCard.block,
                burn: newCard.burn, poison: newCard.poison, weaken: newCard.weaken,
                reflect: newCard.reflect, selfDamage: newCard.selfDamage, lifesteal: newCard.lifesteal
            }
        });
        await dbAddLog('info', `${username} 升级卡牌「${cardName}」至 Lv.${levels[cardName]}`);
    });

    // 赛季信息
    socket.on('season:info', () => {
        socket.emit('season:info', {
            seasonStart: seasonStartTime,
            seasonEnd: seasonStartTime + SEASON_DURATION,
            seasonDuration: SEASON_DURATION
        });
    });

    // ========== 用户数据 ==========
    socket.on('user:getData', async () => {
        const u = onlineUsers.get(socket.id);
        if (!u) return;
        const user = await dbGet('SELECT level, exp, coins, cards, card_levels, daily_wins, last_win_date, claimed_win_rewards FROM users WHERE username=$1', [u]);
        if (!user) return;
        let cards = [];
        try { cards = JSON.parse(user.cards); } catch(e) {}
        let cardLevels = {};
        try { cardLevels = JSON.parse(user.card_levels || '{}'); } catch(e) {}
        let claimedWinRewards = [];
        try { claimedWinRewards = JSON.parse(user.claimed_win_rewards || '[]'); } catch(e) {}
        const today = new Date().toISOString().split('T')[0];
        const dailyWins = (user.last_win_date === today) ? (user.daily_wins || 0) : 0;
        socket.emit('user:data', { level:user.level, exp:user.exp, coins:user.coins, cards, cardLevels, dailyWins, claimedWinRewards });
    });

    // ========== 抽卡 ==========
    socket.on('gacha:draw', async () => {
        const u = onlineUsers.get(socket.id);
        if (!u) return;
        const user = await dbGet('SELECT coins, cards FROM users WHERE username=$1', [u]);
        if (!user) return;
        if (user.coins < GACHA_COST) { socket.emit('gacha:result', { error: '金币不足！需要5金币' }); return; }
        let cards = [];
        try { cards = JSON.parse(user.cards); } catch(e) { cards = ['火花','水滴','小盾']; }
        const drawn = gachaDraw();
        const cardInfo = ALL_CARDS[drawn];
        // 始终保留卡牌（升级系统需要重复卡牌），重复时不给补偿
        cards.push(drawn);
        const count = cards.filter(c => (typeof c === 'string' ? c : c.name) === drawn).length;
        const resultMsg = `🎉 获得卡牌：${cardInfo.emoji} ${drawn}（${QUALITY_NAMES[cardInfo.quality]}）×${count}`;
        const newCoins = user.coins - GACHA_COST;
        await dbRun('UPDATE users SET coins=$1, cards=$2 WHERE username=$3', [newCoins, JSON.stringify(cards), u]);
        socket.emit('gacha:result', {
            success: true, cardName: drawn, cardInfo,
            isNew: count === 1,
            coins: newCoins, cards, message: resultMsg
        });
        await dbAddLog('info', `${u} 抽卡获得 ${drawn}`);
    });

    // ========== 转赠金币 ==========
    socket.on('coins:donate', async ({ target, amount }) => {
        const fromUser = onlineUsers.get(socket.id);
        if (!fromUser) return;
        if (!target || typeof target !== 'string') { socket.emit('coins:donateResult', { success: false, message: '无效的目标用户' }); return; }
        target = target.trim();
        if (target === fromUser) { socket.emit('coins:donateResult', { success: false, message: '不能转赠给自己' }); return; }
        amount = parseInt(amount);
        if (!amount || amount <= 0) { socket.emit('coins:donateResult', { success: false, message: '无效的金币数量' }); return; }
        const fromUserData = await dbGet('SELECT coins FROM users WHERE username=$1', [fromUser]);
        if (!fromUserData) { socket.emit('coins:donateResult', { success: false, message: '用户数据异常' }); return; }
        if (fromUserData.coins < amount) { socket.emit('coins:donateResult', { success: false, message: '金币不足' }); return; }
        const toUserData = await dbGet('SELECT username FROM users WHERE username=$1', [target]);
        if (!toUserData) { socket.emit('coins:donateResult', { success: false, message: '目标用户「' + target + '」不存在' }); return; }
        // 扣减转赠方金币
        await dbRun('UPDATE users SET coins = coins - $1 WHERE username = $2', [amount, fromUser]);
        // 增加接收方金币
        await dbRun('UPDATE users SET coins = coins + $1 WHERE username = $2', [amount, target]);
        const newCoins = fromUserData.coins - amount;
        socket.emit('coins:donateResult', { success: true, message: '成功转赠 ' + amount + ' 🪙 给 ' + target, coins: newCoins });
        // 如果接收方在线，通知对方
        const targetSid = userSockets.get(target);
        if (targetSid) {
            const toUserFull = await dbGet('SELECT coins FROM users WHERE username=$1', [target]);
            io.to(targetSid).emit('user:data', {
                level: (await dbGet('SELECT level, exp, cards, card_levels FROM users WHERE username=$1', [target])) || {},
                coins: toUserFull ? toUserFull.coins : 0
            });
            io.to(targetSid).emit('coins:received', { from: fromUser, amount: amount });
        }
        await dbAddLog('info', `${fromUser} 转赠 ${amount} 金币给 ${target}`);
    });

    // ========== 切换竞技场 ==========
    socket.on('arena:switch', async ({ level }) => {
        const u = onlineUsers.get(socket.id);
        if (!u) return;
        level = parseInt(level);
        if (!ARENAS[level]) { socket.emit('arena:error', { message: '无效的竞技场' }); return; }
        const user = await dbGet('SELECT exp FROM users WHERE username=$1', [u]);
        if (!user) return;
        if (user.exp < ARENAS[level].expToUnlock) { socket.emit('arena:error', { message: '经验不足，尚未解锁该竞技场' }); return; }
        await dbRun('UPDATE users SET level=$1 WHERE username=$2', [level, u]);
        socket.emit('arena:switched', { level });
        await dbAddLog('info', `${u} 切换到${ARENAS[level].name}竞技场`);
    });

    // ========== 匹配（同竞技场） ==========
    socket.on('match:start', async () => {
        if (!checkRateLimit(socket.id)) { socket.emit('match:error', { message: '操作过于频繁' }); return; }
        if (rooms.size >= MAX_ROOMS) { socket.emit('match:error', { message: '服务器繁忙' }); return; }
        const u = onlineUsers.get(socket.id);
        if (!u) { socket.emit('match:error', { message: '请先登录' }); return; }
        cleanPlayerRooms(socket.id);
        const user = await dbGet('SELECT level FROM users WHERE username=$1', [u]);
        const arenaLevel = user.level || 1;

        const waiting = arenaQueues[arenaLevel];
        if (!waiting || waiting === socket.id || !io.sockets.sockets.has(waiting)) {
            arenaQueues[arenaLevel] = socket.id;
            socket.emit('match:waiting', { message: `正在${ARENAS[arenaLevel].name}竞技场匹配中...` });
            return;
        }

        const roomId = generateRoomId();
        const p1 = waiting;
        const p2 = socket.id;
        const p1name = onlineUsers.get(p1) || p1.substring(0,8);
        const p2name = onlineUsers.get(p2) || p2.substring(0,8);
        const arena = ARENAS[arenaLevel];

        rooms.set(roomId, {
            players: [p1, p2],
            turn: p1,
            arenaLevel,
            player1Name: p1name,
            player2Name: p2name,
            gameState: {
                [p1]: newPlayerState(arena.hp),
                [p2]: newPlayerState(arena.hp),
                round: 1, winner: null, log: []
            }
        });

        socket.join(roomId);
        io.sockets.sockets.get(p1).join(roomId);
        io.to(p1).emit('match:success', { roomId, role:'host', opponentId:p2, arena:arenaLevel });
        io.to(p2).emit('match:success', { roomId, role:'guest', opponentId:p1, arena:arenaLevel });
        arenaQueues[arenaLevel] = null;
        await dbAddLog('match', `${ARENAS[arenaLevel].name}房间 ${roomId}：${p1name} vs ${p2name}`);
    });

    socket.on('match:cancel', async () => {
        const u = onlineUsers.get(socket.id);
        if (!u) return;
        const user = await dbGet('SELECT level FROM users WHERE username=$1', [u]);
        const lv = user ? user.level : 1;
        if (arenaQueues[lv] === socket.id) { arenaQueues[lv] = null; socket.emit('match:cancelled'); }
    });

    // 主动离开房间
    socket.on('room:leave', () => {
        cleanPlayerRooms(socket.id);
        // 同时清理匹配队列
        for (const lv in arenaQueues) { if (arenaQueues[lv] === socket.id) arenaQueues[lv] = null; }
    });

    // ========== AI 对战 ==========
    socket.on('match:ai', async ({ difficulty, hp }) => {
        if (!checkRateLimit(socket.id)) { socket.emit('match:error', { message: '操作过于频繁' }); return; }
        if (rooms.size >= MAX_ROOMS) { socket.emit('match:error', { message: '服务器繁忙' }); return; }
        const u = onlineUsers.get(socket.id);
        if (!u) { socket.emit('match:error', { message: '请先登录' }); return; }
        cleanPlayerRooms(socket.id);
        const user = await dbGet('SELECT level, cards FROM users WHERE username=$1', [u]);
        const arenaLevel = user.level || 1;
        let playerCards = [];
        try { playerCards = JSON.parse(user.cards); } catch(e) { playerCards = ['火花','水滴','小盾']; }

        const roomId = generateRoomId();
        const aiId = 'ai_' + roomId;
        const aiName = AI_NAMES[Math.floor(Math.random() * AI_NAMES.length)];
        const arena = ARENAS[arenaLevel];
        const humanName = u;

        // 自定义AI血量，默认25
        const aiHpVal = Math.max(1, Math.min(999, parseInt(hp) || 25));
        const humanHp = arena.hp;

        // AI 选牌（根据玩家卡牌强度匹配）
        const aiCards = aiPickCards(arenaLevel, playerCards);

        const room = {
            players: [socket.id],
            aiPlayer: aiId,
            aiName,
            aiCards,
            aiDifficulty: difficulty || 'normal',
            turn: socket.id, // 人类先手
            arenaLevel,
            player1Name: humanName,
            player2Name: 'AI-' + aiName,
            aiHp: aiHpVal,
            gameState: {
                [socket.id]: newPlayerState(humanHp),
                [aiId]: newPlayerState(aiHpVal),
                round: 1, winner: null, log: []
            }
        };
        rooms.set(roomId, room);
        socket.join(roomId);

        socket.emit('match:ai:success', {
            roomId, arena: arenaLevel, aiName, aiDifficulty: difficulty || 'normal',
            opponentId: aiId, role: 'host', aiHp: aiHpVal
        });
        await dbAddLog('match', `${arena.name}AI对战 ${roomId}：${humanName} vs AI(${aiName}) HP=${aiHpVal}`);
    });

    // AI 选牌确认（人类选好后，AI自动出牌）
    socket.on('game:aiCardsReady', async ({ roomId, cards }) => {
        const room = rooms.get(roomId);
        if (!room || !room.aiPlayer) return;
        room.selectedCards = room.selectedCards || {};
        // AI 卡牌已预设
        room.selectedCards[room.aiPlayer] = room.aiCards;
        // 加载玩家卡牌等级和属性（每次选牌都重新加载，确保属性最新）
        const u = onlineUsers.get(socket.id);
        if (u) {
            try {
                const user = await dbGet('SELECT card_levels, atk_lv, def_lv, hp_lv, cards FROM users WHERE username=$1', [u]);
                if (user) {
                    // 验证选牌：必须是玩家拥有的卡牌，且符合竞技场等级
                    const playerCards = JSON.parse(user.cards || '[]');
                    const playerCardNames = playerCards.map(c => typeof c === 'string' ? c : c.name);
                    const validCards = cards.slice(0, 3).filter(cn => {
                        if (!playerCardNames.includes(cn)) return false;
                        const cardDef = ALL_CARDS[cn];
                        if (!cardDef) return false;
                        if (cardDef.minArena > room.arenaLevel || cardDef.maxArena < room.arenaLevel) return false;
                        return true;
                    });
                    if (validCards.length < 3) {
                        socket.emit('game:error', { message: '选牌无效，请选择你拥有的符合竞技场等级的卡牌' });
                        return;
                    }
                    room.selectedCards[socket.id] = validCards;
                    room.playerCardLevels = JSON.parse(user.card_levels || '{}');
                    room.playerAttr = { atkLv: user.atk_lv || 0, defLv: user.def_lv || 0, hpLv: user.hp_lv || 0 };
                } else {
                    room.playerCardLevels = {};
                    room.playerAttr = { atkLv: 0, defLv: 0, hpLv: 0 };
                }
            } catch(e) { room.playerCardLevels = {}; room.playerAttr = { atkLv: 0, defLv: 0, hpLv: 0 }; }
        }
        // 双方都就绪
        io.to(roomId).emit('game:cardsReady', {
            p1Cards: room.selectedCards[room.players[0]],
            p2Cards: room.selectedCards[room.aiPlayer]
        });
        // 应用血量属性加成
        if (room.playerAttr && room.playerAttr.hpLv > 0) {
            const hpBonus = room.playerAttr.hpLv * ATTR_HP_PER_LV;
            const humanState = room.gameState[room.players[0]];
            if (humanState) {
                humanState.hp += hpBonus;
                humanState.maxHp = (humanState.maxHp || ARENAS[room.arenaLevel].hp) + hpBonus;
            }
        }
        // 开始游戏
        const arena = ARENAS[room.arenaLevel];
        io.to(roomId).emit('game:start', {
            roomId, turn: room.turn, players: [room.players[0], room.aiPlayer],
            gameState: room.gameState, arena: room.arenaLevel, hp: arena.hp,
            aiName: room.aiName
        });
    });
    socket.on('room:create', async () => {
        if (!checkRateLimit(socket.id)) { socket.emit('room:error', { message: '操作过于频繁' }); return; }
        if (rooms.size >= MAX_ROOMS) { socket.emit('room:error', { message: '服务器繁忙' }); return; }
        cleanPlayerRooms(socket.id);
        const u = onlineUsers.get(socket.id);
        const user = await dbGet('SELECT level FROM users WHERE username=$1', [u]);
        const arenaLevel = user ? user.level : 1;
        const roomId = generateRoomId();
        socket.join(roomId);
        rooms.set(roomId, { players:[socket.id], turn:null, arenaLevel, player1Name:u||socket.id.substring(0,8), player2Name:null, gameState:null });
        socket.emit('room:created', { roomId, arena:arenaLevel });
    });

    socket.on('room:join', ({ roomId }) => {
        const room = rooms.get(roomId);
        if (!room) { socket.emit('room:error', { message:'房间不存在' }); return; }
        if (room.players.length >= 2) { socket.emit('room:error', { message:'房间已满' }); return; }
        if (room.players.includes(socket.id)) { socket.emit('room:error', { message:'不能加入自己的房间' }); return; }
        // 清理该玩家在其他房间
        cleanPlayerRooms(socket.id, roomId);
        // 清理匹配队列
        for (const lv in arenaQueues) { if (arenaQueues[lv] === socket.id) arenaQueues[lv] = null; }
        room.players.push(socket.id);
        room.player2Name = onlineUsers.get(socket.id) || socket.id.substring(0,8);
        socket.join(roomId);
        if (arenaQueues[room.arenaLevel] === socket.id || arenaQueues[room.arenaLevel] === room.players[0]) arenaQueues[room.arenaLevel] = null;
        const hostId = room.players[0];
        const guestId = socket.id;
        room.turn = hostId;
        const arena = ARENAS[room.arenaLevel];
        room.gameState = {
            [hostId]: newPlayerState(arena.hp),
            [guestId]: newPlayerState(arena.hp),
            round:1, winner:null, log:[]
        };
        // 通知双方选牌（不立即开始游戏）
        io.to(hostId).emit('match:success', { roomId, role:'host', opponentId:guestId, arena:room.arenaLevel });
        io.to(guestId).emit('match:success', { roomId, role:'guest', opponentId:hostId, arena:room.arenaLevel });
    });

    // ========== 选牌 ==========
    socket.on('game:selectCards', async ({ roomId, cards }) => {
        const room = rooms.get(roomId);
        if (!room) return;
        if (!room.selectedCards) room.selectedCards = {};
        // 加载玩家卡牌等级和属性
        const u = onlineUsers.get(socket.id);
        if (u) {
            const user = await dbGet('SELECT card_levels, atk_lv, def_lv, hp_lv, cards FROM users WHERE username=$1', [u]);
            if (user) {
                // 验证选牌：必须是玩家拥有的卡牌，且符合竞技场等级
                const playerCards = JSON.parse(user.cards || '[]');
                const playerCardNames = playerCards.map(c => typeof c === 'string' ? c : c.name);
                const validCards = cards.slice(0, 3).filter(cn => {
                    if (!playerCardNames.includes(cn)) return false;
                    const cardDef = ALL_CARDS[cn];
                    if (!cardDef) return false;
                    if (cardDef.minArena > room.arenaLevel || cardDef.maxArena < room.arenaLevel) return false;
                    return true;
                });
                if (validCards.length < 3) {
                    socket.emit('game:error', { message: '选牌无效，请选择你拥有的符合竞技场等级的卡牌' });
                    return;
                }
                room.selectedCards[socket.id] = validCards;
                if (!room.playerCardLevels) room.playerCardLevels = {};
                try { Object.assign(room.playerCardLevels, JSON.parse(user.card_levels || '{}')); } catch(e) {}
                // PVP 也加载属性
                if (!room.playerAttr) room.playerAttr = {};
                room.playerAttr[socket.id] = { atkLv: user.atk_lv || 0, defLv: user.def_lv || 0, hpLv: user.hp_lv || 0 };
            }
        }
        if (room.selectedCards[room.players[0]] && room.selectedCards[room.players[1]]) {
            io.to(roomId).emit('game:cardsReady', {
                p1Cards: room.selectedCards[room.players[0]],
                p2Cards: room.selectedCards[room.players[1]]
            });
            // PVP 应用血量属性加成
            for (const pid of room.players) {
                const attr = room.playerAttr && room.playerAttr[pid];
                if (attr && attr.hpLv > 0) {
                    const hpBonus = attr.hpLv * ATTR_HP_PER_LV;
                    const ps = room.gameState[pid];
                    if (ps) {
                        ps.hp += hpBonus;
                        ps.maxHp = (ps.maxHp || ARENAS[room.arenaLevel].hp) + hpBonus;
                    }
                }
            }
            // 双方都选好后开始游戏
            const arena = ARENAS[room.arenaLevel];
            io.to(roomId).emit('game:start', {
                roomId, turn: room.players[0], players: room.players,
                gameState: room.gameState, arena: room.arenaLevel, hp: arena.hp
            });
        }
    });

    // ========== 游戏行动 ==========
    socket.on('game:action', async ({ roomId, action }) => {
        if (!checkRateLimit(socket.id)) return;
        const room = rooms.get(roomId);
        if (!room) return;
        if (socket.id !== room.turn) { socket.emit('game:error', { message:'还没到你的回合' }); return; }
        const gs = room.gameState;
        if (gs.winner) return;

        // 使用升级后的卡牌属性
        const cardLevel = (room.playerCardLevels && room.playerCardLevels[action]) || 1;
        const card = getCardStats(action, cardLevel);
        if (!card) { socket.emit('game:error', { message:'无效的卡牌' }); return; }

        const attacker = socket.id;
        const defender = room.players.find(id => id !== attacker) || room.aiPlayer;

        // 灼烧
        let burnDmg = gs[attacker].burn || 0;
        if (burnDmg > 0) {
            gs[attacker].hp = Math.max(0, gs[attacker].hp - burnDmg);
            gs[attacker].burn = 0;
        }

        // 中毒
        if (gs[attacker].poison) {
            gs[attacker].hp = Math.max(0, gs[attacker].hp - gs[attacker].poison.dmg);
            gs[attacker].poison.turns--;
            if (gs[attacker].poison.turns <= 0) gs[attacker].poison = null;
        }

        gs[attacker].lastAction = action;
        let damage = card.damage || 0;
        let logMsg = '';

        // === 属性克制计算 ===
        const attackerElement = card.element || null;
        let defenderElement = null;
        const defenderLastCardName = gs[defender].lastAction;
        if (defenderLastCardName) {
            const defenderLastCard = ALL_CARDS[defenderLastCardName];
            if (defenderLastCard) {
                defenderElement = defenderLastCard.element || null;
            }
        }
        if (attackerElement && defenderElement) {
            const emResult = getElementMultiplier(attackerElement, defenderElement);
            const mult = emResult.mult;
            if (mult !== 1.0) {
                const oldDamage = damage;
                damage = Math.floor(damage * mult);
                if (mult > 1.0) {
                    logMsg = `${ELEMENTS[attackerElement].emoji} ${card.emoji} ${card.name}（${ELEMENTS[attackerElement].name}克${ELEMENTS[defenderElement].name} +${Math.round((mult-1)*100)}% 伤害 ${oldDamage}→${damage}）`;
                } else {
                    logMsg = `${ELEMENTS[attackerElement].emoji} ${card.emoji} ${card.name}（${ELEMENTS[attackerElement].name}被${ELEMENTS[defenderElement].name}克制 -${Math.round((1-mult)*100)}% 伤害 ${oldDamage}→${damage}）`;
                }
            } else {
                logMsg = `${card.emoji} ${card.name}`;
            }
        } else if (attackerElement && !defenderElement) {
            if (attackerElement === 'poison') {
                damage = Math.floor(damage * 1.2);
                logMsg = `☠️ ${card.emoji} ${card.name}（毒属性对所有非毒目标+20%）`;
            } else {
                logMsg = `${card.emoji} ${card.name}`;
            }
        } else {
            logMsg = `${card.emoji} ${card.name}`;
        }

        // 弱化
        if (gs[attacker].weaken) {
            damage = Math.max(0, damage - (gs[attacker].weakenAmount || 2));
            gs[attacker].weaken = false;
            gs[attacker].weakenAmount = 0;
        }

        // 下回合伤害翻倍
        if (gs[attacker].doubleNext) {
            damage *= 2;
            gs[attacker].doubleNext = false;
        }

        // === 属性加成：攻击（AI对战和PVP都生效） ===
        const playerAtkAttr = room.aiPlayer 
            ? (room.playerAttr && room.playerAttr.atkLv || 0)
            : (room.playerAttr && room.playerAttr[attacker] && room.playerAttr[attacker].atkLv || 0);
        const attrAtkBonus = playerAtkAttr * ATTR_ATK_PER_LV;
        if (attrAtkBonus > 0 && damage > 0) {
            damage += attrAtkBonus;
            logMsg += `（攻击+${attrAtkBonus}）`;
        }

        // === 道具效果：伤害加成 ===
        if (gs[attacker].itemDmgBoost) {
            damage += gs[attacker].itemDmgBoost;
            logMsg += `（道具伤害+${gs[attacker].itemDmgBoost}）`;
            gs[attacker].itemDmgBoost = 0;
        }

        // === 道具效果：弱化对手（对手伤害降低）===
        if (gs[defender].itemWeaken) {
            damage = Math.max(0, damage - gs[defender].itemWeaken);
            logMsg += `（道具弱化-${gs[defender].itemWeaken}）`;
            gs[defender].itemWeaken = 0;
        }

        // 伤害结算
        // 道具效果：穿甲（无视护盾）
        const itemPierce = gs[attacker].itemPierce;
        if (card.pierce || itemPierce) {
            gs[attacker].itemPierce = false;
            logMsg = `${card.emoji} ${card.name}（无视护盾）！造成 ${damage} 点伤害`;
        } else if (gs[defender].shieldActive) {
            const block = gs[defender].shieldBlock || 0;
            damage = Math.max(0, damage - block);
            logMsg = `${card.emoji} ${card.name}！被护盾格挡 ${block} 点，实际伤害 ${damage}`;
            gs[defender].shieldActive = false;
            gs[defender].shieldBlock = 0;
            if (gs[defender].reflectDmg) {
                gs[attacker].hp = Math.max(0, gs[attacker].hp - gs[defender].reflectDmg);
                logMsg += `，反伤 ${gs[defender].reflectDmg} 点`;
                gs[defender].reflectDmg = 0;
            }
        } else if (gs[defender].invincible) {
            damage = 0;
            logMsg = `🏰 ${card.name} 被绝对防御挡下！`;
            gs[defender].invincible = false;
        } else {
            logMsg = `${card.emoji} ${card.name}！造成 ${damage} 点伤害`;
        }

        // === 属性加成：防御减伤（AI对战和PVP都生效） ===
        const defenderAttr = room.aiPlayer
            ? (room.playerAttr && room.playerAttr.defLv || 0)
            : (room.playerAttr && room.playerAttr[defender] && room.playerAttr[defender].defLv || 0);
        const attrDefBonus = defenderAttr * ATTR_DEF_PER_LV;
        if (attrDefBonus > 0 && damage > 0) {
            damage = Math.max(0, damage - attrDefBonus);
            logMsg += `（防御-${attrDefBonus}，实际${damage}）`;
        }

        // 效果结算
        if (card.block) { gs[attacker].shieldActive = true; gs[attacker].shieldBlock = card.block; logMsg += `，获得 ${card.block} 点护盾`; }
        if (card.reflect) { gs[attacker].reflectDmg = card.reflect; }
        if (card.heal) { const mh = gs[attacker].maxHp || ARENAS[room.arenaLevel].hp; gs[attacker].hp = Math.min(mh, gs[attacker].hp + card.heal); logMsg += `，回复 ${card.heal} 点HP`; }
        if (card.fullHeal) { const mh = gs[attacker].maxHp || ARENAS[room.arenaLevel].hp; gs[attacker].hp = mh; logMsg += '，回满HP！'; }
        if (card.lifesteal) { const steal = Math.floor(damage * card.lifesteal); const mh = gs[attacker].maxHp || ARENAS[room.arenaLevel].hp; gs[attacker].hp = Math.min(mh, gs[attacker].hp + steal); logMsg += `，吸血 ${steal} 点`; }
        // 道具吸血效果
        if (gs[attacker].itemLifesteal) {
            const steal = Math.floor(damage * gs[attacker].itemLifesteal);
            const mh = gs[attacker].maxHp || ARENAS[room.arenaLevel].hp;
            gs[attacker].hp = Math.min(mh, gs[attacker].hp + steal);
            logMsg += `，道具吸血 ${steal} 点`;
            gs[attacker].itemLifesteal = 0;
        }
        if (card.burn) { gs[defender].burn = (gs[defender].burn || 0) + card.burn; logMsg += `，灼烧 ${card.burn} 点`; }
        if (card.weaken) { gs[defender].weaken = true; gs[defender].weakenAmount = card.weaken; logMsg += `，对手下回合伤害-${card.weaken}`; }
        if (card.invincible) { gs[attacker].invincible = true; }
        if (card.doubleNext) { gs[attacker].doubleNext = true; }
        if (card.selfDamage) { gs[attacker].hp = Math.max(0, gs[attacker].hp - card.selfDamage); logMsg += `，自身受伤 ${card.selfDamage} 点`; }
        // 中毒：持续2回合扣血
        if (card.poison) { gs[defender].poison = { dmg: card.poison, turns: 2 }; logMsg += `，中毒 ${card.poison} 点（持续2回合）`; }

        gs[defender].hp = Math.max(0, gs[defender].hp - damage);
        gs.log.push({ round:gs.round, attacker, action, damage, p1hp:gs[room.players[0]].hp, p2hp:gs[room.players[1] || room.aiPlayer].hp, msg:logMsg });

        // 胜负判定
        if (gs[defender].hp <= 0) {
            gs.winner = attacker;
            io.to(roomId).emit('game:over', { winner:attacker, loser:defender, gameState:gs, log:gs.log });

            const wName = onlineUsers.get(attacker);
            const lName = onlineUsers.get(defender);
            const arena = ARENAS[room.arenaLevel];
            if (wName) {
                const wUser = await dbGet('SELECT exp, coins, level FROM users WHERE username=$1', [wName]);
                if (wUser) {
                    await dbRun('UPDATE users SET exp=$1, coins=$2 WHERE username=$3', [wUser.exp + arena.expPerWin, wUser.coins + arena.coinsPerWin, wName]);
                }
                // 每日胜场计数
                const today = new Date().toISOString().split('T')[0];
                const wd = await dbGet('SELECT daily_wins, last_win_date FROM users WHERE username=$1', [wName]);
                let dw = (wd && wd.last_win_date === today) ? (wd.daily_wins || 0) + 1 : 1;
                await dbRun('UPDATE users SET daily_wins=$1, last_win_date=$2 WHERE username=$3', [dw, today, wName]);
            }
            if (lName) {
                const lUser = await dbGet('SELECT exp, coins FROM users WHERE username=$1', [lName]);
                if (lUser) {
                    await dbRun('UPDATE users SET exp=$1 WHERE username=$2', [lUser.exp + Math.floor(arena.expPerWin / 2), lName]);
                }
            }

            const w = onlineUsers.get(attacker) || attacker.substring(0,8);
            const p2Name = room.player2Name || (room.aiPlayer ? 'AI-'+room.aiName : (room.players[1]||'').substring(0,8));
            await dbAddGameRecord(roomId, room.player1Name||room.players[0].substring(0,8), p2Name, w, ARENAS[room.arenaLevel].name, gs.round);
            await dbAddLog('game', `${ARENAS[room.arenaLevel].name}房间 ${roomId} 结束，胜者 ${w}`);
            return;
        }

        room.turn = defender;
        gs.round++;
        io.to(roomId).emit('game:update', { turn:room.turn, gameState:gs, lastAction:{ player:attacker, action, msg:logMsg } });

        // AI 回合触发
        if (room.aiPlayer && room.turn === room.aiPlayer && !gs.winner) {
            // 防止重复设置 AI 计时器
            if (room._aiTimer) clearTimeout(room._aiTimer);
            room._aiTimer = setTimeout(() => {
                room._aiTimer = null;
                const r = rooms.get(roomId);
                if (r && r.gameState && !r.gameState.winner && r.turn === r.aiPlayer) {
                    aiTakeTurn(roomId, r);
                }
            }, 600 + Math.random() * 800);
        }
    });

    // ========== 聊天系统 ==========
    // 私人聊天室存储: { roomId: { key, name, messages: [], createdBy, createdAt, members: Map<socketId, username> } }
    const chatRooms = new Map();
    // 聊天历史上限
    const CHAT_HISTORY_MAX = 200;

    function generateChatRoomId() {
        return 'cr_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 6);
    }

    // 追踪用户当前所在的聊天室
    const userChatRoom = new Map(); // socketId -> roomId

    // 加入聊天房间（获取历史消息）
    socket.on('chat:join', async ({ roomId }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        
        // 离开旧房间
        const oldRoom = userChatRoom.get(socket.id);
        if (oldRoom && oldRoom !== roomId) {
            leaveChatRoom(socket.id, oldRoom);
        }

        if (roomId === 'global') {
            userChatRoom.set(socket.id, 'global');
            const logs = await dbAll(
                "SELECT message, created_at FROM server_logs WHERE type='chat_global' ORDER BY id DESC LIMIT 50"
            );
            const history = logs.reverse().map(l => {
                try {
                    const m = JSON.parse(l.message);
                    return { username: m.username, message: m.message, time: m.time, system: false };
                } catch(e) {
                    return { message: l.message, system: true };
                }
            });
            socket.emit('chat:joinResult', { success: true, roomId, history });
        } else {
            const cr = chatRooms.get(roomId);
            if (!cr) {
                socket.emit('chat:joinResult', { success: false, error: '房间不存在' });
                return;
            }
            // 加入成员列表
            if (!cr.members) cr.members = new Map();
            cr.members.set(socket.id, username);
            userChatRoom.set(socket.id, roomId);
            const history = cr.messages.slice(-100);
            socket.emit('chat:joinResult', { success: true, roomId, history });
            // 通知房间内其他人
            broadcastRoomMembers(roomId);
        }
    });

    function leaveChatRoom(socketId, roomId) {
        if (roomId === 'global') return;
        const cr = chatRooms.get(roomId);
        if (cr && cr.members) {
            cr.members.delete(socketId);
            broadcastRoomMembers(roomId);
        }
        userChatRoom.delete(socketId);
    }

    function broadcastRoomMembers(roomId) {
        const cr = chatRooms.get(roomId);
        if (!cr) return;
        const members = [];
        if (cr.members) {
            for (const [sid, uname] of cr.members.entries()) {
                members.push({ socketId: sid, username: uname });
            }
        }
        // 只发给该房间的成员
        if (cr.members) {
            for (const sid of cr.members.keys()) {
                const s = io.sockets.sockets.get(sid);
                if (s) {
                    s.emit('chat:members', { roomId, members, owner: cr.createdBy });
                }
            }
        }
    }

    // 创建私人聊天室
    socket.on('chat:createRoom', ({ key, name }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        if (!key || !key.trim()) {
            socket.emit('chat:createResult', { success: false, error: '密钥不能为空' });
            return;
        }
        const roomId = generateChatRoomId();
        chatRooms.set(roomId, {
            key: key.trim(),
            name: (name || '').trim() || roomId,
            messages: [],
            members: new Map(),
            createdBy: username,
            createdAt: new Date().toISOString()
        });
        // 广播房间列表更新
        broadcastChatRoomList();
        socket.emit('chat:createResult', { success: true, roomId, name: name || roomId });
    });

    // 加入私人聊天室（验证密钥）
    socket.on('chat:joinRoom', ({ roomId, key }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const cr = chatRooms.get(roomId);
        if (!cr) {
            socket.emit('chat:joinResult', { success: false, error: '房间不存在' });
            return;
        }
        if (cr.key !== key.trim()) {
            socket.emit('chat:joinResult', { success: false, error: '密钥错误' });
            return;
        }
        // 离开旧房间
        const oldRoom = userChatRoom.get(socket.id);
        if (oldRoom && oldRoom !== roomId) {
            leaveChatRoom(socket.id, oldRoom);
        }
        // 加入新房间
        if (!cr.members) cr.members = new Map();
        cr.members.set(socket.id, username);
        userChatRoom.set(socket.id, roomId);
        const history = cr.messages.slice(-100);
        socket.emit('chat:joinResult', { success: true, roomId, history });
        broadcastRoomMembers(roomId);
    });

    // 发送消息
    socket.on('chat:send', ({ roomId, message }) => {
        if (!checkRateLimit(socket.id)) return;
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        message = sanitize(message, 500);
        if (!message) return;
        const time = new Date().toLocaleTimeString('zh-CN', { hour:'2-digit', minute:'2-digit' });

        if (roomId === 'global') {
            // 大厅消息：广播 + 存数据库
            io.emit('chat:receive', { roomId: 'global', username, message, time });
            dbAddLog('chat_global', JSON.stringify({ username, message, time }));
        } else {
            // 私人房间消息
            const cr = chatRooms.get(roomId);
            if (!cr) return;
            const msgObj = { username, message, time };
            cr.messages.push(msgObj);
            if (cr.messages.length > CHAT_HISTORY_MAX) {
                cr.messages = cr.messages.slice(-CHAT_HISTORY_MAX);
            }
            // 广播给所有在线用户（只有加入该房间的能收到，前端会过滤）
            io.emit('chat:receive', { roomId, username, message, time });
        }
    });

    // 获取聊天室列表
    socket.on('chat:listRooms', () => {
        broadcastChatRoomList();
    });

    // 删除私人聊天室（仅创建者可删，踢出所有人包括房主）
    socket.on('chat:deleteRoom', ({ roomId }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const cr = chatRooms.get(roomId);
        if (!cr) {
            socket.emit('chat:deleteResult', { success: false, error: '房间不存在' });
            return;
        }
        if (cr.createdBy !== username) {
            socket.emit('chat:deleteResult', { success: false, error: '只有创建者可以删除房间' });
            return;
        }
        // 踢出所有成员（包括房主）
        if (cr.members) {
            for (const [sid] of cr.members.entries()) {
                const s = io.sockets.sockets.get(sid);
                if (s) {
                    s.emit('chat:kicked', { roomId, reason: '房间已被房主删除' });
                }
                userChatRoom.delete(sid);
            }
        }
        chatRooms.delete(roomId);
        broadcastChatRoomList();
        io.emit('chat:deleteResult', { success: true, roomId });
    });

    // 获取房间成员列表
    socket.on('chat:getMembers', ({ roomId }) => {
        const cr = chatRooms.get(roomId);
        if (!cr) return;
        const members = [];
        if (cr.members) {
            for (const [sid, uname] of cr.members.entries()) {
                members.push({ socketId: sid, username: uname });
            }
        }
        socket.emit('chat:members', { roomId, members, owner: cr.createdBy });
    });

    // 踢出成员（仅房主可操作）
    socket.on('chat:kick', ({ roomId, targetSocketId }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        const cr = chatRooms.get(roomId);
        if (!cr) return;
        if (cr.createdBy !== username) {
            socket.emit('chat:kickResult', { success: false, error: '只有房主可以踢人' });
            return;
        }
        if (socket.id === targetSocketId) {
            socket.emit('chat:kickResult', { success: false, error: '不能踢自己' });
            return;
        }
        if (!cr.members || !cr.members.has(targetSocketId)) {
            socket.emit('chat:kickResult', { success: false, error: '该用户不在房间内' });
            return;
        }
        const kickedName = cr.members.get(targetSocketId);
        cr.members.delete(targetSocketId);
        userChatRoom.delete(targetSocketId);
        // 通知被踢者
        const targetSocket = io.sockets.sockets.get(targetSocketId);
        if (targetSocket) {
            targetSocket.emit('chat:kicked', { roomId, reason: '你被房主踢出了房间' });
        }
        broadcastRoomMembers(roomId);
        socket.emit('chat:kickResult', { success: true, kickedName });
    });

    // 语音状态广播
    socket.on('chat:voiceActive', ({ roomId, active }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        // 广播语音状态给同一房间的人
        socket.broadcast.emit('chat:voiceStatus', { roomId, username, active });
    });

    function broadcastChatRoomList() {
        const list = [];
        for (const [id, cr] of chatRooms.entries()) {
            list.push({ id, name: cr.name, createdBy: cr.createdBy, memberCount: cr.members ? cr.members.size : 0 });
        }
        io.emit('chat:roomList', { rooms: list });
    }

    // 旧聊天兼容
    socket.on('chat:message', ({ roomId, message }) => {
        if (!checkRateLimit(socket.id)) return;
        message = sanitize(message, MAX_MESSAGE_LEN);
        const room = rooms.get(roomId);
        if (!room) return;
        socket.to(roomId).emit('chat:message', { from:socket.id, message });
    });

    socket.on('chat:global', ({ message }) => {
        if (!checkRateLimit(socket.id)) return;
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        message = sanitize(message, 500);
        if (!message) return;
        const time = new Date().toLocaleTimeString('zh-CN', { hour:'2-digit', minute:'2-digit' });
        io.emit('chat:global', { username, message, time });
        // 同时发到新系统
        io.emit('chat:receive', { roomId: 'global', username, message, time });
    });

    // ========== Admin ==========
    socket.on('admin:stats', async () => {
        const roomList = [];
        for (const [rid, room] of rooms.entries()) {
            roomList.push({
                roomId:rid, playerCount:room.players.length,
                players:room.players.map(id => onlineUsers.get(id) || id.substring(0,8)),
                turn:room.turn ? (onlineUsers.get(room.turn)||room.turn.substring(0,8)) : null,
                round:room.gameState ? room.gameState.round : 0,
                arena: ARENAS[room.arenaLevel] ? ARENAS[room.arenaLevel].name : '?',
                player1Hp:room.gameState&&room.gameState[room.players[0]]?room.gameState[room.players[0]].hp:'—',
                player2Hp:room.gameState&&(room.gameState[room.players[1]||room.aiPlayer])?room.gameState[room.players[1]||room.aiPlayer].hp:'—'
            });
        }
        const serverLogs = await dbAll('SELECT type, message, created_at as time FROM server_logs ORDER BY id DESC LIMIT 50');
        const gameRecords = await dbAll('SELECT room_id as roomId, player1, player2, winner, arena, rounds, created_at as time FROM game_records ORDER BY id DESC LIMIT 30');
        const allUsers = await dbAll('SELECT username, level, exp, coins, created_at FROM users ORDER BY id DESC');
        const connectionLogs = [];
        for (const [sid, uname] of onlineUsers.entries()) {
            connectionLogs.push({ time: new Date().toISOString(), event:'online', socketId:uname });
        }
        socket.emit('admin:stats', {
            roomCount:rooms.size, clientCount:io.engine.clientsCount,
            waitingPlayer:null, uptime:Math.floor((Date.now()-serverStartTime)/1000),
            rooms:roomList, serverLogs, connectionLogs, gameRecords, users: allUsers
        });
    });

    socket.on('admin:deleteUser', async ({ username }) => {
        if (!username) return;
        const sid = userSockets.get(username);
        if (sid) {
            const sock = io.sockets.sockets.get(sid);
            if (sock) {
                sock.emit('auth:kicked', { message: '您的账号已被管理员删除' });
                setTimeout(() => sock.disconnect(true), 500);
            }
            onlineUsers.delete(sid);
            userSockets.delete(username);
        }
        await dbRun('DELETE FROM users WHERE username = $1', [username]);
        await dbAddLog('warn', `管理员删除用户: ${username}`);
        console.log(`管理员删除用户: ${username}`);
        socket.emit('admin:userDeleted', { username });
    });

    socket.on('admin:restart', async () => {
        await dbAddLog('warn', '管理员重启服务器');
        io.emit('server:restart', { message:'服务器正在重启...' });
        rooms.clear();
        for (const lv in arenaQueues) arenaQueues[lv] = null;
        for (const [id, s] of io.sockets.sockets.entries()) { if (id !== socket.id) s.disconnect(true); }
        await dbAddLog('info', '服务器已重启');
        socket.emit('server:restarted', { message:'服务器已重启' });
    });

    // ========== 重开 ==========
    socket.on('game:rematch', async ({ roomId }) => {
        const room = rooms.get(roomId);
        if (!room) return;
        const arena = ARENAS[room.arenaLevel];
        room.turn = room.players[0];
        // AI 房间重新选牌（匹配玩家卡牌强度）
        if (room.aiPlayer) {
            const u = onlineUsers.get(socket.id);
            if (u) {
                const user = await dbGet('SELECT cards FROM users WHERE username=$1', [u]);
                let playerCards = [];
                try { playerCards = JSON.parse(user.cards); } catch(e) {}
                room.aiCards = aiPickCards(room.arenaLevel, playerCards);
            }
        }
        room.gameState = {
            [room.players[0]]: newPlayerState(arena.hp),
            [room.players[1] || room.aiPlayer]: newPlayerState(room.aiPlayer ? 25 : arena.hp),
            round:1, winner:null, log:[]
        };
        room._ended = false; // 清除结束标记，防止延迟删除
        // 应用属性加成（血量），AI和PVP都支持
        if (room.aiPlayer) {
            if (room.playerAttr && room.playerAttr.hpLv > 0) {
                const hpBonus = room.playerAttr.hpLv * ATTR_HP_PER_LV;
                const humanState = room.gameState[room.players[0]];
                if (humanState) {
                    humanState.hp += hpBonus;
                    humanState.maxHp = (humanState.maxHp || arena.hp) + hpBonus;
                }
            }
        } else {
            // PVP：双方各自应用血量加成
            for (const pid of room.players) {
                const attr = room.playerAttr && room.playerAttr[pid];
                if (attr && attr.hpLv > 0) {
                    const hpBonus = attr.hpLv * ATTR_HP_PER_LV;
                    const ps = room.gameState[pid];
                    if (ps) {
                        ps.hp += hpBonus;
                        ps.maxHp = (ps.maxHp || arena.hp) + hpBonus;
                    }
                }
            }
        }
        const players = room.aiPlayer ? [room.players[0], room.aiPlayer] : room.players;
        io.to(roomId).emit('game:start', {
            roomId, turn: room.turn, players,
            gameState: room.gameState, arena: room.arenaLevel, hp: arena.hp,
            aiName: room.aiName || null
        });
    });

    // ========== 反作弊上报 ==========
    socket.on('antiCheat:report', async ({ deviceFingerprint }) => {
        const username = onlineUsers.get(socket.id);
        if (!username) return;
        // 读取当前封禁次数，累加：每次+3天，第N次=N×3天
        const user = await dbGet('SELECT ban_count FROM users WHERE username=$1', [username]);
        const banCount = (user && user.ban_count || 0) + 1;
        const banDays = banCount * 3;
        const banUntil = new Date(Date.now() + banDays * 24 * 60 * 60 * 1000).toISOString();
        await dbRun('UPDATE users SET banned_until=$1, ban_count=$2 WHERE username=$3', [banUntil, banCount, username]);
        // 封禁设备
        if (deviceFingerprint) {
            bannedDevices.set(deviceFingerprint, Date.now() + banDays * 24 * 60 * 60 * 1000);
        }
        // 踢下线
        const msg = banCount === 1
            ? '⚠️ 威虫反作弊检测到连点器！您已被封禁3天！'
            : `⚠️ 威虫反作弊检测到连点器！累计第${banCount}次，您已被封禁${banDays}天！`;
        socket.emit('auth:kicked', { message: msg });
        await dbAddLog('warn', `反作弊封禁: ${username} (第${banCount}次, ${banDays}天)`);
        setTimeout(() => socket.disconnect(true), 500);
        // 清理该玩家房间
        cleanPlayerRooms(socket.id);
    });

    // ========== 断开 ==========
    socket.on('disconnect', async () => {
        const u = onlineUsers.get(socket.id);
        if (u) {
            console.log(`玩家 ${u} 断开`);
            await dbAddLog('info', `玩家 ${u} 断开`);
            if (userSockets.get(u) === socket.id) userSockets.delete(u);
        } else {
            console.log(`访客 ${socket.id.substring(0,8)} 断开`);
        }
        onlineUsers.delete(socket.id);
        // 清理聊天室成员
        const chatRoom = userChatRoom.get(socket.id);
        if (chatRoom && chatRoom !== 'global') {
            leaveChatRoom(socket.id, chatRoom);
        }
        userChatRoom.delete(socket.id);
        for (const lv in arenaQueues) { if (arenaQueues[lv] === socket.id) arenaQueues[lv] = null; }
        cleanPlayerRooms(socket.id);
    });
});

// ========== 启动 ==========
(async () => {
    await db.init();
    await dbAddLog('info', '服务器启动');

    const PORT = process.env.PORT || 8000;
    server.listen(PORT, '0.0.0.0', async () => {
        console.log(`🎮 服务器运行在端口 ${PORT} (${db.type})`);
        const uc = await dbGet('SELECT COUNT(*) as c FROM users');
        const gc = await dbGet('SELECT COUNT(*) as c FROM game_records');
        console.log(`👥 用户: ${uc.c} | 🎮 对局: ${gc.c}`);
    });

    process.on('SIGTERM', async () => { await db.close(); process.exit(0); });
    process.on('SIGINT', async () => { await db.close(); process.exit(0); });

    // ========== 自保活 (Render 等平台防休眠) ==========
    const SELF_URL = process.env.SELF_URL;
    if (SELF_URL) {
        console.log('🔄 保活已启用, 目标:', SELF_URL);
        setInterval(() => {
            fetch(SELF_URL, { signal: AbortSignal.timeout(10000) })
                .then(() => console.log(new Date().toLocaleTimeString(), '✅ 保活 ping 成功'))
                .catch(err => console.log(new Date().toLocaleTimeString(), '❌ ping 失败:', err.message));
        }, 5000);
    }
})();
