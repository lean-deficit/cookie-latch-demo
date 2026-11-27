import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

const port = Number(process.env.PORT ?? 8750);
const origins = {
  ao: new URL('https://' + (process.env.AO_HOST ?? 'web.127-0-0-1.sslip.io') + ':' + port).origin,
  alfaId: new URL('https://' + (process.env.ALFA_ID_HOST ?? 'id.127-0-0-1.sslip.io') + ':' + port).origin,
  passport: new URL('https://' + (process.env.PASSPORT_HOST ?? 'passport.127-0-0-1.sslip.io') + ':' + port).origin,
  partner: new URL('https://' + (process.env.PARTNER_HOST ?? 'travel.127-0-0-1.nip.io') + ':' + port).origin,
};
const hosts = new Map(Object.entries(origins).map(([service, origin]) => [new URL(origin).host, service]));
if (hosts.size !== Object.keys(origins).length) throw new Error('Для сервисов нужны разные хосты');

const cookieLabels = {
  alfaId: 'AlfaID · транзакция входа',
  partnerStart: 'Туту · транзакция входа',
  partnerSession: 'Туту · сессия',
  passport: 'Паспорт · сессия',
};
const cookieKinds = Object.keys(cookieLabels);
const passportProbes = new Map([
  ['passport-direct', { service: 'passport', path: '/probe' }],
  ['passport-nested', { service: 'partner', path: '/embed-passport' }],
  ['passport-other-site', { service: 'partner', path: '/embed-passport', newTab: true }],
]);
const navigations = ['redirect', 'message', 'direct', 'tab', ...passportProbes.keys()];
const endings = ['login', 'partner'];
const passportModes = ['skip', 'existing', 'redirect', 'interactive'];
const sameSiteValues = ['None', 'Lax', 'Strict'];
const basic = { navigation: 'redirect', ending: 'login', passport: 'skip' };
const full = { ...basic, ending: 'partner' };
const plain = { partitioned: false, sameSite: 'None' };
const chips = { partitioned: true, sameSite: 'None' };
const lax = { partitioned: true, sameSite: 'Lax' };

function preset(label, options, cookie = plain, overrides = {}) {
  const cookies = Object.fromEntries(cookieKinds.map(kind => [kind, overrides[kind] ?? cookie]));
  return { label, options: { ...options, cookies } };
}

const presets = [
  preset('Обычная кука AlfaID · цепочка 302', basic),
  preset('Обычная кука AlfaID · новая навигация через postMessage', { ...basic, navigation: 'message' }),
  preset('Обычная кука AlfaID · прямой вход', { ...basic, navigation: 'direct' }),
  preset('CHIPS · полный вход и возврат к Туту', full, chips),
  preset('Lax · кука AlfaID', full, chips, { alfaId: lax }),
  preset('Lax · временная кука Туту', full, chips, { partnerStart: lax }),
  preset('Lax · кука сессии Туту', full, chips, { partnerSession: lax }),
  preset('Паспорт · ранее выданная CHIPS-кука', { ...full, passport: 'existing' }, chips),
  preset('Паспорт · ранее выданная обычная кука', { ...full, passport: 'existing' }, chips, { passport: plain }),
  preset('Паспорт · новая CHIPS-кука в цепочке 302', { ...full, passport: 'redirect' }, chips),
  preset('Паспорт · новая обычная кука в цепочке 302', { ...full, passport: 'redirect' }, chips, { passport: plain }),
  preset('Паспорт · обычная кука после отдельного запроса', { ...full, passport: 'interactive' }, chips, { passport: plain }),
  preset('Новая вкладка · обычные куки', { ...full, navigation: 'tab' }),
  preset('Паспорт · прямая загрузка в iframe АО', { ...full, navigation: 'passport-direct', passport: 'existing' }),
  preset('Паспорт · iframe внутри iframe Туту', { ...full, navigation: 'passport-nested', passport: 'existing' }, chips),
  preset('Паспорт · в iframe под другим верхним сайтом', { ...full, navigation: 'passport-other-site', passport: 'existing' }, chips),
];
const runs = new Map();
const runTtl = 30 * 60 * 1000;
const index = readFileSync(new URL('./index.html', import.meta.url));
const app = readFileSync(new URL('./app.mjs', import.meta.url));
const readPem = (variable, name) => readFileSync(process.env[variable] ?? new URL('./certs/' + name + '.pem', import.meta.url));

function send(response, status, content, type) {
  response.writeHead(status, { 'Content-Type': type });
  response.end(content);
}

function json(response, status, value) {
  send(response, status, JSON.stringify(value), 'application/json; charset=utf-8');
}

function page(response, status, heading, body) {
  send(response, status, '<!doctype html><html lang="ru"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style>:root{color-scheme:light dark;font:16px/1.5 system-ui}body{margin:1rem}a{color:LinkText}</style>' +
    '<title>' + heading + '</title><h1>' + heading + '</h1>' + body + '</html>', 'text/html; charset=utf-8');
}

function url(service, path, run) {
  const target = new URL(path, origins[service]);
  if (run) target.searchParams.set('run', run.id);
  return target.href;
}

function link(id, href, label, newTab = false) {
  const attributes = newTab ? ' target="_blank" rel="noopener"' : '';
  return '<a id="' + id + '" href="' + href + '"' + attributes + '>' + label + '</a>';
}

function redirect(response, service, path, run) {
  response.writeHead(302, { Location: url(service, path, run) }).end();
}

function readRun(id) {
  const run = runs.get(id);
  return run && run.expiresAt > Date.now() ? run : undefined;
}

async function createRun(request, response) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 8192) return json(response, 413, { error: 'Слишком большой запрос' });
  }

  const params = new URLSearchParams(body);
  const navigation = params.get('navigation');
  const ending = params.get('ending');
  const passport = params.get('passport');
  const cookies = Object.fromEntries(cookieKinds.map(kind => [kind, {
    partitioned: params.get(kind + 'Partitioned') === 'yes',
    sameSite: params.get(kind + 'SameSite'),
  }]));
  if (!navigations.includes(navigation) || !endings.includes(ending) ||
      !passportModes.includes(passport) || Object.values(cookies).some(cookie => !sameSiteValues.includes(cookie.sameSite))) {
    return json(response, 400, { error: 'Неизвестный вариант сценария' });
  }

  const now = Date.now();
  for (const [id, run] of runs) {
    if (run.expiresAt <= now) runs.delete(id);
  }
  if (runs.size >= 200) runs.delete(runs.keys().next().value);
  const probe = passportProbes.has(navigation);
  const options = {
    navigation,
    ending: probe ? 'passport-probe' : navigation === 'direct' ? 'login' : ending,
    passport: probe ? 'existing' : ending === 'login' || navigation === 'direct' ? 'skip' : passport,
    cookies,
  };
  const run = { id: randomUUID(), options, events: [], expiresAt: now + runTtl };
  runs.set(run.id, run);
  return json(response, 201, publicRun(run));
}

function publicRun(run) {
  return {
    id: run.id,
    options: run.options,
    frame: url('ao', '/miniapp', run),
    seed: run.options.passport === 'existing' ? url('passport', '/seed', run) : null,
  };
}

function cookieName(kind, run) {
  return '__Host-demo-' + kind + '-' + run.id;
}

function issueCookie(response, kind, run) {
  const { partitioned, sameSite } = run.options.cookies[kind];
  response.setHeader('Set-Cookie', cookieName(kind, run) +
    '=demo; Path=/; Secure; HttpOnly; SameSite=' + sameSite + '; Max-Age=1800' +
    (partitioned ? '; Partitioned' : ''));
}

function result(response, status, heading, description) {
  page(response, status, heading, '<p>' + description + '</p>');
}

function serveRun(request, response, service, path, run) {
  const { navigation, ending, passport } = run.options;
  const cookies = (request.headers.cookie ?? '').split(';').map(cookie => cookie.trim());
  const received = cookieKinds.filter(kind => cookies.includes(cookieName(kind, run) + '=demo'));
  response.once('finish', () => {
    const setCookie = response.getHeader('Set-Cookie');
    const event = {
      service, path, status: response.statusCode,
      destination: request.headers['sec-fetch-dest'] ?? null,
      fetchSite: request.headers['sec-fetch-site'] ?? null,
      received,
      setCookie: setCookie ? setCookie.replace('=demo;', '=<demo>;') : null,
      location: response.getHeader('Location') ?? null,
    };
    run.events.push(event);
    if (run.events.length > 100) run.events.shift();
    console.log(JSON.stringify({ run: run.id, ...event }));
  });

  switch (service + path) {
    case 'ao/miniapp': {
      const probe = passportProbes.get(navigation);
      const destination = probe ?? (navigation === 'direct'
        ? { service: 'alfaId', path: '/authorize' }
        : { service: 'partner', path: '/start', newTab: navigation === 'tab' });
      return page(response, 200, 'Миниапп АО',
        '<p>' + link('run-flow', url(destination.service, destination.path, run), 'Запустить сценарий', destination.newTab) + '</p>');
    }

    case 'partner/start':
      issueCookie(response, 'partnerStart', run);
      if (navigation !== 'message') return redirect(response, 'alfaId', '/authorize', run);
      return page(response, 200, 'Партнёр передаёт управление АО',
        '<script>parent.postMessage({ type: "OPEN_ID", run: ' + JSON.stringify(run.id) +
        ' }, ' + JSON.stringify(origins.ao) + ');</script>');

    case 'alfaId/authorize':
      issueCookie(response, 'alfaId', run);
      return redirect(response, 'alfaId', '/login', run);

    case 'alfaId/login':
      if (!received.includes('alfaId')) return result(response, 403, 'Кука AlfaID не пришла', 'Сервер /login не получил куку, выставленную на /authorize.');
      if (ending === 'login') return result(response, 200, 'Кука AlfaID пришла', 'Сервер /login получил куку, выставленную на /authorize.');
      if (passport === 'skip') return redirect(response, 'partner', '/callback', run);
      return redirect(response, 'passport', '/passport', run);

    case 'passport/seed':
      if (passport !== 'existing' || request.headers['sec-fetch-dest'] !== 'document') break;
      issueCookie(response, 'passport', run);
      return page(response, 200, 'Паспорт выдал куку в мейнфрейме', '<p>' + link('return-ao', url('ao', '/', run), 'Вернуться в АО') + '</p>');

    case 'partner/embed-passport':
      if (passportProbes.get(navigation)?.service !== 'partner') break;
      return page(response, 200, 'Туту встраивает Паспорт',
        '<iframe title="Проверка куки Паспорта" src="' + url('passport', '/probe', run) + '"></iframe>');

    case 'passport/probe':
      if (!passportProbes.has(navigation)) break;
      if (!received.includes('passport')) return result(response, 403, 'Кука Паспорта не пришла',
        'Сервер /probe не получил ранее выставленную куку.');
      return result(response, 200, 'Кука Паспорта пришла', 'Сервер /probe получил ранее выставленную куку.');

    case 'passport/passport':
      if (received.includes('passport')) return redirect(response, 'alfaId', '/finish', run);
      if (passport === 'existing') return result(response, 403, 'Ранее выданная кука Паспорта не пришла',
        'Сравни атрибуты куки и запрос /passport в трейсе АО.');
      if (passport === 'interactive') return page(response, 200, 'Тестовая страница входа Паспорта',
        '<p>' + link('sign-in', url('passport', '/complete', run), 'Имитировать успешный вход') + '</p>');
      if (passport === 'redirect') {
        issueCookie(response, 'passport', run);
        return redirect(response, 'passport', '/session', run);
      }
      break;

    case 'passport/complete':
      if (passport !== 'interactive') break;
      issueCookie(response, 'passport', run);
      return redirect(response, 'passport', '/session', run);

    case 'passport/session':
      if (!received.includes('passport')) return result(response, 403, 'Кука Паспорта не пришла', 'Сервер /session не получил куку с предыдущего шага.');
      return redirect(response, 'alfaId', '/finish', run);

    case 'alfaId/finish':
      if (!received.includes('alfaId')) return result(response, 403, 'Кука AlfaID пропала после Паспорта',
        'Сервер /finish не получил куку входа AlfaID.');
      return redirect(response, 'partner', '/callback', run);

    case 'partner/callback':
      if (!received.includes('partnerStart')) return result(response, 403, 'Кука входа Туту не пришла',
        'Сервер /callback не получил временную куку, выставленную на /start.');
      issueCookie(response, 'partnerSession', run);
      return redirect(response, 'partner', '/protected', run);

    case 'partner/protected':
      if (!received.includes('partnerSession')) return result(response, 403, 'Кука сессии Туту не пришла',
        'Сервер /protected не получил куку, выставленную на /callback.');
      return result(response, 200, 'Тестовая страница Туту открылась', 'Сервер /protected получил куку сессии.');
  }

  return result(response, 404, 'Неизвестный шаг', 'Вернись в АО и выбери сценарий.');
}

async function handle(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  const service = hosts.get(request.headers.host);
  if (!service) return response.writeHead(421).end();
  const { pathname, searchParams } = new URL(request.url, origins[service]);
  if (pathname === '/favicon.ico') return response.writeHead(204).end();

  if (service === 'ao' && pathname === '/runs' && request.method === 'POST') {
    return createRun(request, response);
  }
  if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();
  if (pathname === '/ready') return result(response, 200, 'HTTPS работает', 'Можно вернуться в АО.');

  const run = readRun(searchParams.get('run'));
  if (service === 'ao') {
    if (pathname === '/') return send(response, 200, index, 'text/html; charset=utf-8');
    if (pathname === '/app.mjs') return send(response, 200, app, 'text/javascript; charset=utf-8');
    if (pathname === '/settings') return json(response, 200, { origins, presets, cookieLabels, run: run ? publicRun(run) : null });
    if (pathname === '/trace') return run ? json(response, 200, run.events) : json(response, 404, { error: 'Прогон устарел' });
  }
  if (!run) return result(response, 404, 'Прогон не найден', 'Вернись в АО и подготовь новый сценарий.');

  return serveRun(request, response, service, pathname, run);
}

const server = createServer({ cert: readPem('TLS_CERT', 'local'), key: readPem('TLS_KEY', 'local-key') }, (request, response) => {
  handle(request, response).catch(error => {
    console.error(error);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
});
server.listen(port, '127.0.0.1', () => console.log('Открой ' + origins.ao + '/'));
