const form = document.querySelector('#scenario');
const presetSelect = document.querySelector('#preset');
const prepare = document.querySelector('#prepare');
const seed = document.querySelector('#seed');
const status = document.querySelector('#status');
const sheet = document.querySelector('#sheet');
const sheetEmpty = document.querySelector('#sheet-empty');
const events = document.querySelector('#events');
const services = { ao: 'АО', alfaId: 'AlfaID', partner: 'Туту', passport: 'Паспорт' };
let currentRun;
let pollTimer;

async function request(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Запрос не выполнен');
  return data;
}

function appendCell(row, value, element = 'td') {
  const cell = document.createElement(element);
  cell.textContent = value;
  row.append(cell);
  return cell;
}

function addCookieControls(labels) {
  const body = document.querySelector('#cookies');
  for (const [kind, label] of Object.entries(labels)) {
    const row = body.insertRow();
    appendCell(row, label, 'th').scope = 'row';

    const partition = document.createElement('input');
    partition.type = 'checkbox';
    partition.name = kind + 'Partitioned';
    partition.value = 'yes';
    partition.setAttribute('aria-label', label + ' Partitioned');
    row.insertCell().append(partition);

    const sameSite = document.createElement('select');
    sameSite.name = kind + 'SameSite';
    sameSite.setAttribute('aria-label', label + ' SameSite');
    for (const value of ['None', 'Lax', 'Strict']) sameSite.add(new Option(value, value));
    row.insertCell().append(sameSite);
  }
}

function fillForm(options) {
  for (const name of ['navigation', 'ending', 'passport']) form.elements.namedItem(name).value = options[name];
  for (const [kind, cookie] of Object.entries(options.cookies)) {
    form.elements.namedItem(kind + 'Partitioned').checked = cookie.partitioned;
    form.elements.namedItem(kind + 'SameSite').value = cookie.sameSite;
  }
  syncControls();
}

function syncControls() {
  const { navigation, ending, passport } = form.elements;
  const probe = navigation.value.startsWith('passport-');
  const direct = navigation.value === 'direct';
  ending.disabled = direct || probe;
  if (probe) ending.value = 'passport-probe';
  else if (direct || ending.value === 'passport-probe') ending.value = 'login';
  passport.disabled = probe || ending.value === 'login';
  if (passport.disabled) passport.value = probe ? 'existing' : 'skip';
}

function renderTrace(rows, cookieLabels) {
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const element = document.createElement('tr');
    appendCell(element, services[row.service] + ' ' + row.path);
    appendCell(element, String(row.status));
    appendCell(element, [row.destination, row.fetchSite].filter(Boolean).join(' · ') || '—');
    appendCell(element, row.received.map(kind => cookieLabels[kind]).join(', ') || '—');
    const response = [row.setCookie && 'Set-Cookie: ' + row.setCookie,
      row.location && 'Location: ' + new URL(row.location).host + new URL(row.location).pathname].filter(Boolean);
    const cell = document.createElement('td');
    for (const line of response.length ? response : ['—']) {
      const detail = document.createElement('div');
      detail.textContent = line;
      cell.append(detail);
    }
    element.append(cell);
    fragment.append(element);
  }
  events.replaceChildren(fragment);
}

async function initialize() {
  const savedRun = new URL(location.href).searchParams.get('run');
  const settings = await request('/settings' + (savedRun ? '?run=' + encodeURIComponent(savedRun) : ''));
  const { cookieLabels, origins, presets } = settings;
  document.querySelector('#origins').textContent = 'АО — ' + new URL(origins.ao).host +
    ' · AlfaID — ' + new URL(origins.alfaId).hostname +
    ' · Паспорт — ' + new URL(origins.passport).hostname +
    ' · Туту — ' + new URL(origins.partner).hostname;
  addCookieControls(cookieLabels);
  presets.forEach(({ label }, index) => presetSelect.add(new Option(label, String(index))));
  presetSelect.add(new Option('Свои настройки', 'custom'));
  fillForm(presets[0].options);

  presetSelect.addEventListener('change', () => {
    if (presetSelect.value !== 'custom') fillForm(presets[Number(presetSelect.value)].options);
  });
  form.addEventListener('change', event => {
    if (event.target === presetSelect) return;
    presetSelect.value = 'custom';
    syncControls();
  });

  async function refreshTrace(run) {
    try {
      const rows = await request('/trace?run=' + run.id);
      if (currentRun === run) renderTrace(rows, cookieLabels);
    } catch (error) {
      if (currentRun === run) {
        clearInterval(pollTimer);
        status.textContent = error.message;
      }
    }
  }

  function openRun(run) {
    clearInterval(pollTimer);
    currentRun = run;
    events.replaceChildren();
    sheet.src = run.frame;
    sheet.hidden = false;
    sheetEmpty.hidden = true;
    seed.hidden = !run.seed;
    if (run.seed) seed.href = run.seed;
    status.textContent = run.seed
      ? 'Можно сначала выдать куку Паспорта или запустить сценарий без неё для сравнения.'
      : 'Нажми «Запустить сценарий» внутри iframe.';
    refreshTrace(run);
    pollTimer = setInterval(() => refreshTrace(run), 600);
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    prepare.disabled = true;
    try {
      const body = new URLSearchParams(new FormData(form));
      if (!body.has('ending')) body.set('ending', 'login');
      if (!body.has('passport')) body.set('passport', 'skip');
      const run = await request('/runs', { method: 'POST', body });
      history.replaceState(null, '', '/?run=' + run.id);
      openRun(run);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      prepare.disabled = false;
    }
  });

  window.addEventListener('message', event => {
    if (!currentRun || currentRun.options.navigation !== 'message' ||
        event.origin !== origins.partner || event.source !== sheet.contentWindow ||
        event.data?.type !== 'OPEN_ID' || event.data.run !== currentRun.id) return;

    const authorize = new URL('/authorize', origins.alfaId);
    authorize.searchParams.set('run', currentRun.id);
    sheet.src = authorize.href;
  });

  status.textContent = 'Выбери пресет или настрой сценарий вручную.';
  prepare.disabled = false;
  if (settings.run) {
    presetSelect.value = 'custom';
    fillForm(settings.run.options);
    openRun(settings.run);
  } else if (savedRun) {
    status.textContent = 'Этот прогон устарел. Подготовь новый.';
  }
}

initialize().catch(error => { status.textContent = error.message; });
