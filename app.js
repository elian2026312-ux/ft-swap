'use strict';
const RPCS = ['https://rpc.anubispace.org', 'https://rpc2.anubispace.org'];
const CHAIN = '0x1a3a';
const FT = '0xfff115a7a3c811108ec4e1a7d2272a5e862e1111';
const FL = '0xffffbe730e2cde54d8928d36f547e41deb66aaaa';
const PAIR = '0xa6234b0cbf351d0a92c3a24305e018d4311d266f';
const ROUTER = '0x3e412e02b6157fbe80b6c6697f3ce1142e629019';

const $ = id => document.getElementById(id);
const word = v => BigInt(v).toString(16).padStart(64, '0');
const words = hex => (hex.slice(2).match(/.{64}/g) || []).map(w => BigInt('0x' + w));
const fmt = v => {
  const [i, d = ''] = [v / 10n ** 18n, (v % 10n ** 18n).toString().padStart(18, '0').slice(0, 4).replace(/0+$/, '')];
  return i.toLocaleString('en-US') + (d && '.' + d);
};
const plain = v => `${v / 10n ** 18n}.${(v % 10n ** 18n).toString().padStart(18, '0')}`.replace(/\.?0+$/, '');
function parse(id, decimals = 18) {
  const s = $(id).value.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [i, d = ''] = s.split('.');
  return d.length > decimals ? null : BigInt(i + d.padEnd(decimals, '0'));
}
function log(text, bad) {
  const p = document.createElement('div');
  p.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  if (bad) p.className = 'bad';
  $('log').prepend(p);
}

async function rpcAt(url, method, params) {
  const r = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(6000),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const rpc = (method, params) => Promise.any(RPCS.map(u => rpcAt(u, method, params))).catch(e => { throw e.errors?.[0] || e; });
const call = async (to, data) => words(await rpc('eth_call', [{ to, data }, 'latest']));
const balanceOf = async (t, a) => (await call(t, '0x70a08231' + word(a)))[0];
const allowance = async (t, a) => (await call(t, '0xdd62ed3e' + word(a) + word(ROUTER)))[0];
const quote = async (amount, path) => (await call(ROUTER, '0xd06ca61f' + word(amount) + word(64) + word(2) + path.map(word).join('')))[3];

let provider, account, open = false, busy = false, tax = 500n, bal = {}, allowed = {};
const sides = {
  buy: { token: FL, path: [FL, FT], name: 'fLGNS', out: 'FT' },
  sell: { token: FT, path: [FT, FL], name: 'FT', out: 'fLGNS' },
};
const net = (side, amount) => side === 'sell' ? amount * (10000n - tax) / 10000n : amount;

async function plan(side) {
  const s = sides[side], amount = parse(side + 'Amt');
  if (!amount) throw new Error('请填写正确的数量');
  const slip = parse('slip', 2);
  if (slip === null || slip >= 10000n) throw new Error('滑点要在 0 到 100 之间，最多两位小数');
  const expected = await quote(net(side, amount), s.path);
  let min = expected * (10000n - slip) / 10000n;
  if (side === 'buy') {
    const floor = parse('floor');
    if (floor === null) throw new Error('请填写最低接受比例，不限制就填 0');
    const least = amount * floor / 10n ** 18n;
    if (expected < least) throw new Error(`当前只能换 ${fmt(expected)} FT，低于最低接受比例`);
    if (least > min) min = least;
  }
  if (!min) throw new Error('预计得到的数量为 0');
  return { amount, expected, min };
}

async function send(to, data, from) {
  if (Number(await provider.request({ method: 'eth_chainId' })) !== Number(CHAIN)) await switchChain();
  const mul = parse('gasMul', 2);
  if (!mul || mul < 100n || mul > 10000n) throw new Error('Gas 倍数要在 1 到 100 之间');
  const [gas, price] = await Promise.all([rpc('eth_estimateGas', [{ from, to, data }]), rpc('eth_gasPrice', [])]);
  if (from !== account) throw new Error('钱包账号已切换，请重新操作');
  const hash = await provider.request({
    method: 'eth_sendTransaction',
    params: [{ from, to, data, value: '0x0', gas: '0x' + (BigInt(gas) * 13n / 10n).toString(16), gasPrice: '0x' + (BigInt(price) * mul / 100n).toString(16) }],
  });
  log('已提交 ' + hash);
  for (let i = 0; i < 90; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]).catch(() => null);
    if (r) {
      if (r.status !== '0x1') throw new Error('链上执行失败 ' + hash);
      return;
    }
    await new Promise(f => setTimeout(f, 1000));
  }
  throw new Error('90 秒还没确认，请先在钱包里查看，不要重复提交');
}

const reason = e => /main pool locked/.test(e.message) || /TRANSFER(_FROM)?_FAILED/.test(e.message) ? '合约拒绝转账，主池可能还没解锁' : e.message || String(e);
async function run(label, action) {
  if (busy) return;
  if (!account) return log('请先连接钱包', true);
  busy = true; buttons();
  try {
    await action();
    log(label + '成功');
  } catch (e) {
    log(`${label}失败：${e.code === 4001 ? '你在钱包里取消了' : reason(e)}`, true);
  }
  busy = false;
  refresh();
}
const approve = side => run('授权', async () => {
  const amount = parse(side + 'Amt');
  if (!amount) throw new Error('请先填写数量，只授权这个数量');
  await send(sides[side].token, '0x095ea7b3' + word(ROUTER) + word(amount), account);
});
const swap = side => run(side === 'buy' ? '买入' : '卖出', async () => {
  const who = account, s = sides[side], { amount, min } = await plan(side);
  if (await balanceOf(s.token, who) < amount) throw new Error(s.name + ' 余额不足');
  if (await allowance(s.token, who) < amount) throw new Error('授权额度不够，请先授权 ' + s.name);
  const deadline = Math.floor(Date.now() / 1000) + 180;
  log(`最少得到 ${fmt(min)} ${s.out}，请在钱包确认`);
  await send(ROUTER, '0x5c11d795' + word(amount) + word(min) + word(160) + word(who) + word(deadline) + word(2) + s.path.map(word).join(''), who);
});

function buttons() {
  for (const side of ['buy', 'sell']) {
    const amount = parse(side + 'Amt'), enough = amount && allowed[side] >= amount;
    $(side + 'Approve').disabled = busy || !account || !amount || enough;
    $(side + 'Approve').textContent = enough ? '已授权' : '授权 ' + sides[side].name;
    $(side + 'Go').disabled = busy || !account || !open || !enough;
  }
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const who = account;
  try {
    const [[rFT, rFL], [t]] = await Promise.all([call(PAIR, '0x0902f1ac'), call(FT, '0x45f43302' + word(PAIR))]);
    tax = t; open = rFT > 0n && rFL > 0n;
    $('tax').textContent = Number(tax) / 100 + '%';
    $('pool').textContent = open ? '已有流动性' : '未开盘，流动性为 0';
    $('pool').className = open ? 'ok' : 'bad';
    $('reserves').textContent = `${fmt(rFL)} / ${fmt(rFT)}`;
    $('price').textContent = open ? fmt(rFT * 10n ** 18n / rFL) + ' FT' : '-';
    if (who) {
      const [fl, ft, gas, aFL, aFT] = await Promise.all([balanceOf(FL, who), balanceOf(FT, who), rpc('eth_getBalance', [who, 'latest']), allowance(FL, who), allowance(FT, who)]);
      if (who === account) {
        bal = { buy: fl, sell: ft }; allowed = { buy: aFL, sell: aFT };
        $('balances').textContent = `${fmt(fl)} / ${fmt(ft)}`;
        $('gas').textContent = fmt(BigInt(gas));
      }
    }
    await Promise.all(['buy', 'sell'].map(async side => {
      const amount = parse(side + 'Amt');
      const out = open && amount ? await quote(net(side, amount), sides[side].path).catch(() => null) : null;
      $(side + 'Out').textContent = out === null ? '-' : `${fmt(out)} ${sides[side].out}`;
    }));
  } catch (e) {
    open = false;
    $('pool').textContent = '节点读取失败，正在重试'; $('pool').className = 'bad';
  }
  refreshing = false;
  buttons();
  if ($('auto').checked && !$('buyGo').disabled) await autoBuy();
}

let lastWait = '';
async function autoBuy() {
  try {
    const { amount, min } = await plan('buy');
    await rpc('eth_estimateGas', [{ from: account, to: ROUTER, data: '0x5c11d795' + word(amount) + word(min) + word(160) + word(account) + word(Math.floor(Date.now() / 1000) + 180) + word(2) + word(FL) + word(FT) }]);
  } catch (e) {
    if (reason(e) !== lastWait) log('自动买入等待中：' + (lastWait = reason(e)), true);
    return;
  }
  if (!$('auto').checked || busy) return;
  $('auto').checked = false;
  swap('buy');
}

async function switchChain() {
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN }] });
  } catch (e) {
    if (e.code === 4001) throw e;
    await provider.request({ method: 'wallet_addEthereumChain', params: [{ chainId: CHAIN, chainName: 'Anubis', nativeCurrency: { name: 'DAI', symbol: 'DAI', decimals: 18 }, rpcUrls: RPCS }] });
  }
  if (Number(await provider.request({ method: 'eth_chainId' })) !== Number(CHAIN)) throw new Error('钱包没有切换到 Anubis 链');
}

const found = new Map();
function setAccount(a) {
  account = a?.toLowerCase(); bal = {}; allowed = {};
  $('balances').textContent = $('gas').textContent = '-';
  $('auto').checked = false;
  drawWallets(); buttons(); refresh();
}
function drawWallets() {
  $('wallets').replaceChildren(...(account ? [['已连接 ' + account.slice(0, 6) + '…' + account.slice(-4), null]] : found.size ? [...found].map(([n, p]) => ['连接 ' + n, p]) : [['请在钱包 App 的浏览器里打开', null]]).map(([text, p]) => {
    const b = document.createElement('button');
    b.textContent = text; b.disabled = !p;
    b.onclick = () => connect(p);
    return b;
  }));
}
async function connect(p) {
  try {
    provider = p;
    const [a] = await p.request({ method: 'eth_requestAccounts' });
    await switchChain();
    p.on?.('accountsChanged', ([x]) => setAccount(x));
    setAccount(a);
  } catch (e) { log('连接失败：' + (e.message || e), true); }
}
addEventListener('eip6963:announceProvider', e => { found.set(e.detail.info.name, e.detail.provider); drawWallets(); });
dispatchEvent(new Event('eip6963:requestProvider'));
const detect = () => { if (!found.size && window.ethereum) { found.set('钱包', window.ethereum); drawWallets(); } };
addEventListener('ethereum#initialized', detect);
[500, 1500, 3000, 6000].forEach(ms => setTimeout(detect, ms));

for (const side of ['buy', 'sell']) {
  $(side + 'Max').onclick = () => { if (bal[side] !== undefined) { $(side + 'Amt').value = plain(bal[side]); buttons(); } };
  $(side + 'Amt').oninput = buttons;
  $(side + 'Approve').onclick = () => approve(side);
  $(side + 'Go').onclick = () => swap(side);
}
drawWallets(); buttons();
(async function loop() { await refresh(); setTimeout(loop, 1000); })();
