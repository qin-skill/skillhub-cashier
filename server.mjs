#!/usr/bin/env node
/**
 * SkillHub 中文技能铺 · 扫码收银台
 *
 * 流程：页面填需求 → 向 FC 取 402 账单 → ECS 上的 alipay-bot 生成支付宝收银台链接
 *      → 页面展示二维码 → 后台每 5 秒用 CLI 查询付款并带回 Payment-Proof
 *      → FC 验付、生成成品 → 页面展示结果。
 *
 * 只读调用 C:\relay-agent\alipay-bot-cli\alipay-bot.exe，不改中转平台的任何文件、端口或计划任务。
 * 端口：8787（可用环境变量 PORT 覆盖）。数据：./data/orders/<id>/。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const FC_BASE = process.env.FC_BASE || 'https://payskil-service-hpdbytzvro.cn-hangzhou.fcapp.run';
const BOT = process.env.ALIPAY_BOT || 'C:\\relay-agent\\alipay-bot-cli\\alipay-bot.exe';
const DATA_DIR = path.join(ROOT, 'data');
const ORDERS_DIR = path.join(DATA_DIR, 'orders');
const PUBLIC_DIR = path.join(ROOT, 'public');
fs.mkdirSync(ORDERS_DIR, { recursive: true });

const skills = JSON.parse(fs.readFileSync(path.join(ROOT, 'skills.json'), 'utf8'));
const skillMap = new Map(skills.map((s) => [s.slug, s]));

const QR_TTL_MS = 15 * 60 * 1000; // 二维码有效期 15 分钟
const MAX_WAIT_MS = 20 * 60 * 1000; // 结账轮询上限 20 分钟
const POLL_INTERVAL_MS = 5000;

/** @type {Map<string, any>} */
const orders = new Map();

function log(...args) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(DATA_DIR, 'cashier.log'), line + '\n', 'utf8');
  } catch {}
}

function httpErr(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function saveOrder(o) {
  const { lastPollAt, ...keep } = o;
  fs.writeFileSync(path.join(ORDERS_DIR, o.id, 'meta.json'), JSON.stringify(keep, null, 1), 'utf8');
}

function loadOrders() {
  for (const name of fs.readdirSync(ORDERS_DIR)) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(ORDERS_DIR, name, 'meta.json'), 'utf8'));
      if (meta && meta.id) orders.set(meta.id, meta);
    } catch {}
  }
}

function runCli(args, timeoutMs = 90000) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(BOT, args, { windowsHide: true, env: process.env });
    } catch (e) {
      return resolve({ code: -1, out: String((e && e.message) || e) });
    }
    const timer = setTimeout(() => {
      out += '\n[timeout]';
      try {
        child.kill();
      } catch {}
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, out: out + '\n' + e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

function parsePayOut(out) {
  const link = ((out.match(/https:\/\/u\.alipay\.cn\/\S+/) || [''])[0] || '').replace(/[>)\]}\],.;:，。；、"']+$/, '');
  let trade = (out.match(/交易号[\s*]*[：:]\s*(\d{10,})/) || [])[1] || '';
  if (!trade) trade = (out.match(/\b20\d{20,}\b/) || [''])[0] || '';
  return { link, trade };
}

async function createOrder(slug, input, ip) {
  const skill = skillMap.get(slug);
  if (!skill) throw httpErr(404, '没有这个技能');
  const text = String(input || '').trim();
  if (!text) throw httpErr(400, '请先填写你的需求');
  if (text.length > 4000) throw httpErr(400, '需求文字最多 4000 字');

  // 每 IP 10 分钟最多建 5 单；全局同时待付最多 30 单
  const now = Date.now();
  const hist = (ipHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (hist.length >= 5) throw httpErr(429, '下单太频繁，请 10 分钟后再试');
  let pending = 0;
  for (const o of orders.values()) if (o.status === 'pending') pending += 1;
  if (pending >= 30) throw httpErr(503, '当前排队付款的人较多，请稍后再试');
  hist.push(now);
  ipHits.set(ip, hist);

  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(ORDERS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const apiUrl = `${FC_BASE}/api/${slug}`;
  const body = JSON.stringify({ input: text });
  fs.writeFileSync(path.join(dir, 'body.json'), body, 'utf8');

  // 1) 向 FC 取 402 账单
  let res;
  let billText = '';
  try {
    res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(90000),
    });
    billText = await res.text();
  } catch (e) {
    log('取账单失败', id, slug, (e && e.message) || e);
    throw httpErr(502, '生成账单失败，请稍后重试');
  }
  const pn = res.headers.get('payment-needed') || '';
  if (res.status !== 402 || !pn) {
    log('账单异常', id, slug, res.status, billText.slice(0, 200));
    throw httpErr(502, `生成账单失败（HTTP ${res.status}）`);
  }
  let bill = {};
  try {
    bill = JSON.parse(billText);
  } catch {}
  fs.writeFileSync(path.join(dir, 'challenge.b64'), pn, 'utf8');
  const amount = String(bill.amount || skill.price.toFixed(2));
  const goodsName = bill.goods_name || skill.name;

  // 2) 用 alipay-bot 生成收银台链接
  const r = await runCli(
    [
      '402-buyer-pay',
      '-f', path.join(dir, 'challenge.b64'),
      '-r', apiUrl,
      '-m', 'POST',
      '-d', body,
      '-H', 'Content-Type: application/json',
      '-i', `购买「${goodsName}」${amount} 元`,
      '-s', bill.out_trade_no || `sk-${Date.now()}`,
      '-o', 'text',
    ],
    120000
  );
  const { link, trade } = parsePayOut(r.out);
  if (!link || !trade) {
    fs.writeFileSync(path.join(dir, 'pay-error.txt'), r.out, 'utf8');
    log('生成付款码失败', id, slug, r.out.replace(/\s+/g, ' ').slice(0, 300));
    throw httpErr(502, '生成付款二维码失败，请稍后重试');
  }
  const meta = {
    id,
    slug,
    name: goodsName,
    amount,
    apiUrl,
    outTradeNo: bill.out_trade_no || '',
    tradeNo: trade,
    payLink: link,
    status: 'pending',
    createdAt: Date.now(),
    paidAt: 0,
    error: '',
    lastNote: '',
  };
  orders.set(id, meta);
  saveOrder(meta);
  log('新建订单', id, slug, amount, trade);
  return { id, amount, name: goodsName, payLink: link, qrUrl: `/qr/${id}.png` };
}

async function ensureQr(o) {
  const f = path.join(ORDERS_DIR, o.id, 'qr.png');
  if (fs.existsSync(f)) return fs.readFileSync(f);
  const u = 'https://api.qrserver.com/v1/create-qr-code/?size=380x380&margin=14&data=' + encodeURIComponent(o.payLink);
  const r = await fetch(u, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('QR HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(f, buf);
  return buf;
}

async function pollOne(o) {
  const dir = path.join(ORDERS_DIR, o.id);
  let body;
  try {
    body = fs.readFileSync(path.join(dir, 'body.json'), 'utf8');
  } catch {
    o.status = 'failed';
    o.error = '订单数据缺失';
    saveOrder(o);
    return;
  }
  const r = await runCli(
    [
      '402-query-payment-status',
      '-t', o.tradeNo,
      '-r', o.apiUrl,
      '-m', 'POST',
      '-d', body,
      '-H', 'Content-Type: application/json',
      '-o', 'json',
    ],
    150000
  );
  const txt = (r.out || '').trim();
  let j = null;
  try {
    j = JSON.parse(txt);
  } catch {
    const k = txt.indexOf('{');
    if (k >= 0) {
      try {
        j = JSON.parse(txt.slice(k));
      } catch {}
    }
  }
  if (j) {
    const rr = j.resourceResponse || {};
    const content = rr.body && (rr.body.content || rr.body.text);
    if (content) {
      fs.writeFileSync(path.join(dir, 'result.md'), String(content), 'utf8');
      o.status = 'paid';
      o.paidAt = Date.now();
      o.error = '';
      o.lastNote = '';
      saveOrder(o);
      log('已到账并出成品', o.id, o.slug, String(content).length);
      return;
    }
    if (j.paymentCompleted === true || j.active === true) o.lastNote = '支付已完成，等待商户交付';
    else o.lastNote = '等待付款';
    return;
  }
  // CLI 可能输出中文提示（如「支付已完成，但商户资源尚未交付」）
  if (/尚未交付|RESOURCE_REQUEST_FAILED|商户资源/.test(txt)) {
    o.lastNote = '支付已完成，等待商户交付';
  } else if (txt) {
    o.lastNote = txt.replace(/\s+/g, ' ').slice(0, 80);
  }
}

let polling = false;
async function pollAll() {
  if (polling) return;
  polling = true;
  try {
    const now = Date.now();
    for (const o of orders.values()) {
      if (o.status !== 'pending') continue;
      if (now - o.createdAt > MAX_WAIT_MS) {
        o.status = 'expired';
        o.error = '等待超时或付款码已过期';
        saveOrder(o);
        continue;
      }
      if (o.lastPollAt && now - o.lastPollAt < 4500) continue;
      o.lastPollAt = now;
      try {
        await pollOne(o);
      } catch (e) {
        log('查询异常', o.id, (e && e.message) || e);
      }
    }
  } finally {
    polling = false;
  }
}

const ipHits = new Map();

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function sendFile(res, file, type) {
  try {
    const buf = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(httpErr(413, '请求过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const p = url.pathname;

    if (req.method === 'GET' && p === '/healthz') {
      return sendJson(res, 200, {
        ok: true,
        skills: skills.length,
        orders: orders.size,
        pending: [...orders.values()].filter((o) => o.status === 'pending').length,
        time: new Date().toISOString(),
      });
    }
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      return sendFile(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && p.startsWith('/pay/')) {
      return sendFile(res, path.join(PUBLIC_DIR, 'pay.html'), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && p === '/api/skills') {
      return sendJson(res, 200, skills);
    }
    if (req.method === 'POST' && p === '/api/orders') {
      const raw = await readBody(req);
      let data = {};
      try {
        data = JSON.parse(raw || '{}');
      } catch {}
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const out = await createOrder(data.slug, data.input, ip);
      return sendJson(res, 200, out);
    }
    if (req.method === 'GET' && p.startsWith('/api/orders/')) {
      const id = p.slice('/api/orders/'.length);
      const o = orders.get(id);
      if (!o) return sendJson(res, 404, { error: '订单不存在或已清理' });
      const out = { id: o.id, status: o.status, amount: o.amount, name: o.name, slug: o.slug };
      if (o.status === 'paid') {
        try {
          out.result = fs.readFileSync(path.join(ORDERS_DIR, o.id, 'result.md'), 'utf8');
        } catch {}
      }
      if (o.error) out.error = o.error;
      return sendJson(res, 200, out);
    }
    if (req.method === 'GET' && p.startsWith('/qr/')) {
      const id = p.slice('/qr/'.length).replace(/\.png$/i, '');
      const o = orders.get(id);
      if (!o) {
        res.writeHead(404);
        return res.end('not found');
      }
      try {
        const buf = await ensureQr(o);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        return res.end(buf);
      } catch (e) {
        log('二维码生成失败', id, (e && e.message) || e);
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('二维码生成失败，请直接使用付款链接');
      }
    }
    if (p === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    const code = e.status || 500;
    if (!e.status || e.status >= 500) log('请求异常', req.method, req.url, (e && e.stack) || e);
    return sendJson(res, code, { error: (e && e.message) || '服务器错误' });
  }
});

loadOrders();
server.listen(PORT, '0.0.0.0', () => {
  log(`SkillHub 收银台启动：http://0.0.0.0:${PORT}  技能 ${skills.length} 个  FC ${FC_BASE}`);
});
setInterval(() => {
  pollAll().catch((e) => log('轮询异常', (e && e.message) || e));
}, POLL_INTERVAL_MS);
// 启动后先把上次遗留的待付款订单查一遍
setTimeout(() => pollAll().catch(() => {}), 3000);
