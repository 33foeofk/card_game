// 卡牌对战 - 服务器重启工具 (Windows EXE)
// 双击运行，输入服务器地址，一键重启

const http = require('http');
const https = require('https');

const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const BLUE = '\x1b[36m';
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';

function printBanner() {
    console.clear();
    console.log('');
    console.log(`${RED}${BOLD}  ╔══════════════════════════════════╗${RESET}`);
    console.log(`${RED}${BOLD}  ║   🎮 卡牌对战 · 服务器重启工具  ║${RESET}`);
    console.log(`${RED}${BOLD}  ╚══════════════════════════════════╝${RESET}`);
    console.log('');
}

function httpPost(urlStr) {
    return new Promise((resolve, reject) => {
        const lib = urlStr.startsWith('https') ? https : http;
        const u = new URL(urlStr);
        const req = lib.request({
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: 'POST',
            timeout: 15000,
            rejectUnauthorized: false
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
                catch { resolve({ status: res.statusCode, data }); }
            });
        });
        req.on('error', (e) => reject(e));
        req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
        req.end();
    });
}

function httpGet(urlStr) {
    return new Promise((resolve, reject) => {
        const lib = urlStr.startsWith('https') ? https : http;
        const u = new URL(urlStr);
        const req = lib.request({
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: 'GET',
            timeout: 10000,
            rejectUnauthorized: false
        }, (res) => resolve({ status: res.statusCode }));
        req.on('error', (e) => reject(e));
        req.on('timeout', () => { req.destroy(); reject(new Error('超时')); });
        req.end();
    });
}

async function main() {
    printBanner();

    const readline = require('readline').createInterface({
        input: process.stdin,
        output: process.stdout
    });

    let serverUrl = process.argv[2];
    if (!serverUrl) {
        serverUrl = await new Promise(resolve => {
            readline.question(`${YELLOW}请输入服务器地址: ${RESET}`, (ans) => {
                resolve(ans.trim());
            });
        });
    }

    readline.close();
    serverUrl = serverUrl.replace(/\/+$/, '');
    if (!serverUrl.startsWith('http')) serverUrl = 'http://' + serverUrl;

    // 1. 检查状态
    process.stdout.write(`${BLUE}🔍 检查服务器状态...${RESET} `);
    try {
        const r = await httpGet(serverUrl + '/');
        if (r.status === 200) console.log(`${GREEN}在线 ✅${RESET}`);
        else console.log(`${YELLOW}异常 (HTTP ${r.status})${RESET}`);
    } catch(e) {
        console.log(`${RED}无法连接 ❌${RESET}`);
    }

    // 2. 确认重启
    console.log('');
    console.log(`${RED}${BOLD}⚠️  即将重启服务器：${serverUrl}${RESET}`);
    console.log(`${YELLOW}   所有对局将被清除，所有玩家将被断开${RESET}`);
    console.log('');
    process.stdout.write(`${YELLOW}   确认？(y/n): ${RESET}`);

    const rl2 = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(resolve => rl2.question('', ans => { rl2.close(); resolve(ans.trim().toLowerCase()); }));
    if (answer !== 'y' && answer !== 'yes') { console.log(`${BLUE}已取消${RESET}`); return; }

    // 3. 重启
    console.log('');
    process.stdout.write(`${BLUE}🚀 正在重启...${RESET} `);
    try {
        const r = await httpPost(serverUrl + '/api/restart');
        if (r.status === 200 && r.data?.success) {
            console.log(`${GREEN}成功！✅${RESET}`);
            console.log(`${GREEN}   ${r.data.message}${RESET}`);
        } else {
            console.log(`${RED}失败 ❌${RESET}`);
            console.log(`${RED}   ${r.data?.message || '未知错误'}${RESET}`);
        }
    } catch(e) {
        console.log(`${RED}失败 ❌${RESET}`);
        console.log(`${RED}   ${e.message}${RESET}`);
    }

    console.log('');
    console.log(`${BLUE}按 Enter 退出...${RESET}`);
    process.stdin.setRawMode && process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.once('data', () => process.exit(0));
    setTimeout(() => process.exit(0), 30000);
}

main().catch(e => {
    console.error(`${RED}错误: ${e.message}${RESET}`);
    process.exit(1);
});
