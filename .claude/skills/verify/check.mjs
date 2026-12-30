// 사이트를 새로 켜고 steps.mjs의 순서를 휴대폰 크기 화면에서 처음부터 끝까지 해 본 뒤 끈다.
// 끝나는 값: 0 = 적어 둔 순서 모두 통과, 1 = 안 되는 것이 있음, 2 = 확인 못 함
import { spawn } from 'node:child_process';
import { createWriteStream, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const START_LIMIT = 90_000; // 사이트가 켜질 때까지
const STEP_LIMIT = 60_000; // 한 단계가 끝날 때까지
const SEND_LIMIT = 30_000; // 저장, 주문처럼 보내는 요청의 답이 올 때까지
const WAIT = 10_000; // 버튼이나 글자가 나타날 때까지

const root = fileURLToPath(new URL('../../../', import.meta.url));
const stepsFile = process.argv[2] ? pathToFileURL(resolve(process.argv[2])) : new URL('./steps.mjs', import.meta.url);

const passed = [];
const failed = [];
const unknown = [];
let complete = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isWeb = (u) => /^https?:/.test(u);
const isLocal = (u) => /^(localhost|.+\.localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(u).hostname);
const isSend = (request) => !['GET', 'HEAD'].includes(request.method());
const short = (e) => String(e?.message ?? e).replace(/\x1b\[\d+m/g, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 4).join('\n');

function loadPlaywright() {
  let reason;
  for (const from of [import.meta.url, join(root, 'package.json')]) {
    for (const name of ['playwright', '@playwright/test']) {
      try {
        const require = createRequire(from);
        const found = require(name);
        return { ...found, expect: found.expect ?? require(`${name}/test`).expect };
      } catch (e) {
        reason ??= e;
      }
    }
  }
  throw new Error(`브라우저 도구(playwright)를 불러오지 못해서 사이트를 열지 못했다: ${short(reason).split('\n')[0]}`);
}

function badSteps(steps) {
  const known = ['name', 'act', 'check', 'dialog'];
  return steps.flatMap((s, i) => {
    const wrong = Object.keys(s).filter((k) => !known.includes(k)).map((k) => `모르는 칸 ${k}`);
    if (typeof s.name !== 'string') wrong.push('name 없음');
    if (typeof s.act !== 'function') wrong.push('act 없음');
    if (typeof s.check !== 'function') wrong.push('check 없음');
    return wrong.length ? [`${i + 1}번째 단계(${s.name ?? '이름 없음'}): ${wrong.join(', ')}`] : [];
  });
}

function portOpen(url) {
  const { hostname, port, protocol } = new URL(url);
  return new Promise((done) => {
    const socket = connect({ host: hostname.replace(/[[\]]/g, ''), port: port || (protocol === 'https:' ? 443 : 80) });
    const end = (open) => (socket.destroy(), done(open));
    socket.once('connect', () => end(true)).once('error', () => end(false)).setTimeout(3000, () => end(true));
  });
}

// 실제로 확인(toBeVisible 등)을 불렀는지 세고, await를 빠뜨려도 결과를 놓치지 않게 모아 둔다.
function watchExpect(original, seen) {
  const watch = (assertion) =>
    new Proxy(assertion, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value === 'object' && value) return watch(value);
        if (typeof value !== 'function') return value;
        return (...args) => {
          const result = value.apply(target, args);
          seen.count++;
          if (typeof result?.then === 'function') {
            result.then(null, () => {});
            seen.results.push(result);
          }
          return result;
        };
      },
    });
  return new Proxy(original, {
    apply: (target, _, args) => watch(target(...args)),
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key === 'poll' || key === 'soft') return (...args) => watch(value(...args));
      if (key === 'configure') return (...args) => watchExpect(value(...args), seen);
      return value;
    },
  });
}

async function startSite(start, url, logFile) {
  const log = createWriteStream(logFile);
  const server = spawn(start, { cwd: root, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const out of [server.stdout, server.stderr]) out.pipe(log, { end: false });
  const kill = (signal) => {
    try {
      process.kill(-server.pid, signal);
    } catch {
      server.kill(signal);
    }
  };
  const killNow = () => kill('SIGKILL');
  process.on('exit', killNow);

  const stop = async () => {
    kill('SIGTERM'); // 스스로 정리할 시간을 먼저 준다
    for (let i = 0; i < 50 && (await portOpen(url)); i++) await sleep(100);
    killNow();
    await sleep(200);
    if (await portOpen(url)) unknown.push(`사이트가 꺼지지 않고 남아 있다. 다음에 돌리기 전에 꺼야 한다: ${url}`);
  };

  let last = '답이 없다';
  for (const deadline = Date.now() + START_LIMIT; Date.now() < deadline; await sleep(300)) {
    if (server.exitCode) {
      last = `켜는 명령이 바로 끝났다 (${server.exitCode})`;
      break;
    }
    const status = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) }).then((r) => r.status, () => 0);
    if (status && status < 500) return { stop };
    if (status) last = `${status} 응답만 온다`;
  }
  return { stop, error: `${last}. 켜는 명령: ${start}` };
}

async function walk({ playwright, browser, url, steps, expected, sendOk, folder }) {
  const context = await browser.newContext({
    ...playwright.devices['iPhone 13'],
    locale: 'ko-KR',
    timezoneId: 'Asia/Seoul',
    serviceWorkers: 'block', // 이쪽으로 나가는 요청은 아래에서 막을 수 없다
  });
  context.setDefaultTimeout(WAIT);

  const problems = []; // 화면은 멀쩡해 보여도 뒤에서 난 고장
  const blocks = []; // 위험해서 하지 않은 일
  const outside = new Set(); // 이 고장이 사이트 탓인지 여기 연결 탓인지 모르는 것
  const pending = new Set();
  const stopped = new Set();
  let current;
  let halt = () => {};
  let before; // 막기 전에 난 고장. 막은 탓에 생긴 고장과 섞지 않는다
  let dialogSeen = false;
  const block = (why) => {
    before ??= [...problems];
    blocks.push(why);
    halt(new Error(why));
  };

  await context.route((u) => isWeb(u.href) && !isLocal(u.href), (route, request) => {
    const { host } = new URL(request.url());
    if (!isSend(request) || sendOk.includes(host)) return route.continue();
    stopped.add(request);
    if (request.resourceType() === 'ping') outside.add(`${host} (방문 기록이라 보내지 않음)`);
    else block(`바깥 서비스로 진짜 나갈 수 있어서 보내지 않았다: ${request.method()} ${host}`);
    return route.abort('blockedbyclient');
  });
  await context.routeWebSocket((u) => !isLocal(u.href), (socket) => {
    const { host } = new URL(socket.url());
    if (sendOk.includes(host)) socket.connectToServer();
    else outside.add(`${host} (실시간 연결이라 열지 않음)`);
  });
  context.on('weberror', (e) => problems.push(`화면 코드 오류: ${short(e.error())}`));
  context.on('dialog', async (d) => {
    const expectedOne = Boolean(current.dialog) && d.message().includes(current.dialog);
    dialogSeen ||= expectedOne;
    const ok = expectedOne || d.type() === 'beforeunload';
    if (!ok) problems.push(`steps.mjs에 적지 않은 알림창이 떴다: "${d.message()}"`);
    await (ok ? d.accept() : d.dismiss()).catch(() => {});
  });
  context.on('request', (r) => {
    pending.add(r);
    // 우리 서버가 받은 것을 바깥으로 넘기면 막을 틈이 없다. 나갔다는 것만이라도 알린다.
    if (r.redirectedFrom() && isSend(r) && !isLocal(r.url()) && !sendOk.includes(new URL(r.url()).host)) block(`막지 못하고 바깥으로 나갔을 수 있다. 진짜로 들어갔는지 봐야 한다: ${r.method()} ${new URL(r.url()).host}`);
  });
  context.on('requestfinished', (r) => pending.delete(r));
  context.on('requestfailed', (r) => {
    pending.delete(r);
    const why = r.failure()?.errorText ?? '';
    if (stopped.has(r) || !isWeb(r.url()) || why.includes('ERR_ABORTED')) return;
    const { host, pathname } = new URL(r.url());
    const noConnection = /TUNNEL|PROXY|NAME_NOT_RESOLVED|CONNECTION|INTERNET|ADDRESS|TIMED_OUT|CERT|SSL/.test(why);
    if (!isLocal(r.url()) && noConnection) outside.add(`${host} (여기서 연결이 안 됨)`);
    else problems.push(`불러오기 실패: ${r.method()} ${host}${pathname} ${why}`);
  });
  context.on('response', (r) => {
    if (isSend(r.request())) pending.delete(r.request()); // 답이 온 뒤 바로 화면이 바뀌면 requestfinished가 오지 않는다
    if (r.status() < 400 || !isWeb(r.url())) return;
    const { host, pathname } = new URL(r.url());
    const what = `${r.status()} ${pathname}`;
    if (isLocal(r.url()) ? !expected.includes(what) : sendOk.includes(host)) problems.push(`오류 응답: ${r.request().method()} ${host} ${what}`);
    else if (!isLocal(r.url())) outside.add(`${host} (${r.status()} 응답)`);
  });

  const page = await context.newPage();
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() && isWeb(frame.url()) && !isLocal(frame.url())) block(`내 컴퓨터의 사이트가 아니라 ${new URL(frame.url()).host}로 넘어가서 멈췄다`);
  });

  // 늦게 나는 고장도 잡는다. 0.5초 조용하면 끝. 3초가 지나면 보내는 요청의 답만 더 기다린다.
  const settle = async () => {
    const begin = Date.now();
    for (let quiet = 0; quiet < 500; ) {
      await sleep(100);
      const waited = Date.now() - begin;
      const left = [...pending].filter((r) => waited < 3000 || (isSend(r) && r.resourceType() !== 'ping'));
      if (left.length && waited > SEND_LIMIT) return left.map((r) => `${r.method()} ${new URL(r.url()).pathname}`);
      quiet = left.length ? 0 : quiet + 100;
    }
    return [];
  };

  const seen = { count: 0, results: [] };
  const expect = watchExpect(playwright.expect.configure({ timeout: WAIT }), seen);
  const tools = { page, context, expect, url, id: Date.now().toString(36) };
  const stray = [];
  process.on('unhandledRejection', (e) => stray.push(e));

  const first = {
    name: '첫 화면이 열린다',
    act: async () => {
      const response = await page.goto(url);
      if (response && !response.ok()) throw new Error(`첫 화면이 ${response.status()} 응답을 준다`);
    },
    check: () =>
      expect
        .poll(() => page.evaluate(() => Boolean(document.body.innerText.trim()) || [...document.querySelectorAll('img, svg, canvas, video')].some((e) => e.getBoundingClientRect().height > 1)), { message: '첫 화면이 비어 있다' })
        .toBe(true),
  };

  const todo = [first, ...steps];
  let photos = true;
  for (const [i, step] of todo.entries()) {
    current = step;
    seen.count = 0;
    seen.results = [];
    stray.length = 0;
    dialogSeen = false;
    let error;
    let timer;
    const work = (async () => {
      await step.act(tools);
      await step.check(tools);
      await Promise.all(seen.results);
    })();
    const giveUp = new Promise((_, no) => {
      halt = no;
      timer = setTimeout(() => no(new Error(`${STEP_LIMIT / 1000}초가 지나도 끝나지 않는다`)), STEP_LIMIT);
    });
    let waiting = [];
    try {
      await Promise.race([work, giveUp]);
      waiting = await settle();
      if (step.dialog && !dialogSeen) problems.push(`떠야 할 알림창이 뜨지 않았다: "${step.dialog}"`);
    } catch (e) {
      error = short(e);
    }
    clearTimeout(timer);
    error ??= stray.length ? short(stray[0]) : undefined;

    const photo = await page.screenshot({ path: join(folder, `${String(i).padStart(2, '0')}.png`), fullPage: true, scale: 'css' }).catch(() => null);
    if (!photo) {
      photos = false;
      unknown.push(`"${step.name}" 화면 사진을 찍지 못했다`);
    }

    const say = (lines) => [step.name, ...lines.filter(Boolean).flatMap((l) => l.split('\n'))].join('\n      ');
    if (blocks.length) {
      unknown.push(say(blocks));
      if (before.length) failed.push(say(before));
    } else if (error || problems.length) failed.push(say([error, ...problems]));
    else if (waiting.length) unknown.push(say([`${SEND_LIMIT / 1000}초를 기다려도 답이 안 온 요청이 있다: ${waiting.join(', ')}`]));
    else if (!seen.count) unknown.push(say(['눌러는 봤지만 check가 아무것도 확인하지 않는다']));
    else {
      passed.push(step.name);
      continue;
    }
    unknown.push(...todo.slice(i + 1).map((s) => `${s.name} (앞에서 막혀서)`));
    break;
  }
  if (outside.size) unknown.push(`바깥에서 불러오는 것: ${[...outside].join(', ')}`);
  complete = photos && passed.length === todo.length;
}

async function main() {
  const { start, url, steps = [], expected = [], sendOk = [], cannotCheck = [] } = await import(stepsFile);
  unknown.push(...cannotCheck);

  const missing = [!start && '켜는 명령(start)', !url && '주소(url)', !steps.length && '제일 중요한 순서(steps)'].filter(Boolean);
  if (missing.length) throw new Error(`steps.mjs가 비어 있어서 아무것도 해 보지 못했다. 적어야 할 것: ${missing.join(', ')}`);
  const wrong = badSteps(steps);
  if (wrong.length) throw new Error(`steps.mjs를 잘못 적어서 해 보지 못했다. ${wrong.join(' / ')}`);
  if (!isLocal(url)) throw new Error(`실제 사이트라서 누르지 않았다. 진짜 주문이나 문의가 들어갈 수 있다: ${url}`);
  const playwright = loadPlaywright();
  // 예전에 켜 둔 것이 남아 있으면 고치기 전 코드를 보고 통과라고 할 수 있다.
  if (await portOpen(url)) throw new Error(`이미 켜져 있는 것이 있다. 그것을 끄고 다시 돌린다: ${url}`);

  // 저장소가 공개라서 화면 사진과 켜는 기록은 저장소 밖에 둔다.
  const folder = mkdtempSync(join(tmpdir(), 'verify-'));
  console.log(`화면 사진과 켜는 기록(site.log): ${folder}`);

  const browser = await playwright.chromium.launch();
  let site;
  try {
    site = await startSite(start, url, join(folder, 'site.log'));
    if (site.error) {
      failed.push(`사이트가 켜지지 않는다: ${site.error}\n      까닭은 site.log에 있다`);
      unknown.push(...steps.map((s) => `${s.name} (사이트가 안 켜져서)`));
    } else {
      await walk({ playwright, browser, url, steps, expected, sendOk, folder });
    }
  } finally {
    await browser.close();
    await site?.stop();
  }
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(2));
try {
  await main();
} catch (e) {
  complete = false;
  unknown.unshift(short(e));
}

for (const [title, items] of [['통과', passed], ['안 됨', failed], ['확인 못 함', unknown]]) {
  if (items.length) console.log(`\n${title}\n${items.map((i) => `  - ${i}`).join('\n')}`);
}
if (failed.length) console.log('\n결과: 안 되는 것이 있다. 고치고 처음부터 다시 돌린다.');
else if (!complete) console.log('\n결과: 확인 못 함. 됐다고 말하지 않는다.');
else console.log(`\n결과: 적어 둔 순서는 모두 통과.${unknown.length ? ' 위의 "확인 못 함"은 따로 알린다.' : ''}`);
process.exit(failed.length ? 1 : complete ? 0 : 2);
