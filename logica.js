'use strict';

const API_URL = `${API_BASE_URL}/chegadas/voos`;
const POLL_MS = 60000;
const REQUEST_TIMEOUT_MS = 125000;
const STORAGE_KEY = 'wfs-chegadas:last-valid-flights';
// Linhas de informação e de serviço; entre elas vai a faixa vermelha do padrão Wide.
const INFO_ROWS = ['ORIGEM', 'ETA', 'TEMPO', 'BOX'];
const SERVICE_ROWS = ['FONIA', 'LIMPEZA', 'REST.', 'ESCADA', 'CONVEYOR'];

function loadStoredFlights() {
  try {
    const payload = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(payload) ? payload.map(normalizeFlight) : [];
  } catch {
    return [];
  }
}

function storeFlights(payload) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // O cache do navegador é apenas uma proteção de recarga; a API continua sendo a fonte oficial.
  }
}

let lastValidFlights = loadStoredFlights();
let requestInProgress = false;

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function formatEta(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleTimeString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatRemaining(minutes) {
  if (minutes === null) return '';
  // Negativo = voo travado após o ETA aguardando "na posição" da Fonia.
  if (minutes < 0) return `-${Math.abs(minutes)}min`;
  if (minutes < 60) return `${minutes}min`;
  return '1h';
}

// Cores do TEMPO no padrão do Painel Wide.
function timeClass(minutes) {
  if (minutes <= 0) return 't-atrasado';
  if (minutes <= 15) return 't-urgente';
  if (minutes <= 30) return 't-alerta';
  return 't-normal';
}

// Cor da regra (panelRules) → quadro Andon do padrão Wide.
const CHIP_CLASS = {
  gray: 'chip-cinza',
  blue: 'chip-azul',
  green: 'chip-verde',
  yellow: 'chip-amarelo',
  'yellow-blink': 'chip-amarelo-piscando',
  red: 'chip-vermelho',
};

function infoCell(value, extraClass = '') {
  return `<td class="cell-info ${extraClass}">${escapeHtml(value)}</td>`;
}

// Quadro de serviço: célula inteira colorida. Com nome (equipe, operador,
// conveyor), o texto aparece dentro da cor e quebra em duas linhas
// ("NOVEMBER" / "- T3") em vez de cortar.
function serviceCell(status, text = '') {
  const name = String(text || '');
  const chipClass = CHIP_CLASS[status] || CHIP_CLASS.gray;
  if (!name) return `<td class="cell-svc"><div class="chip ${chipClass}"></div></td>`;
  const split = name.lastIndexOf(' - ');
  const parts = split > 0 ? [name.slice(0, split), name.slice(split + 1)] : [name];
  const html = parts.map((part) => `<span class="team-part">${escapeHtml(part)}</span>`).join(' ');
  return `<td class="cell-svc"><div class="chip chip-text ${chipClass}">${html}</div></td>`;
}

// Nome completo de pessoa ("HENRIQUE AMORIM - TE029") fica só com o primeiro
// nome e o complemento ("HENRIQUE - TE029") para caber no quadro.
function shortPersonName(value) {
  const name = String(value || '').trim();
  const split = name.lastIndexOf(' - ');
  const person = split > 0 ? name.slice(0, split) : name;
  const suffix = split > 0 ? name.slice(split) : '';
  return `${person.split(/\s+/)[0] || ''}${suffix}`;
}

// Remove só na tela o prefixo inicial "LA" (LA1300 → 1300); o valor original
// continua no estado, no cache e nos cruzamentos.
function displayFlightNumber(value) {
  const text = String(value ?? '');
  return /^la/i.test(text) ? text.slice(2) : text;
}

function render() {
  const nowMs = Date.now();
  const flights = PanelRules.visibleFlights(lastValidFlights, nowMs);
  document.getElementById('cnt-total').textContent = String(flights.length);

  const info = {
    ORIGEM: (flight) => infoCell(flight.origin),
    ETA: (flight) => infoCell(formatEta(flight.eta)),
    TEMPO: (flight) => {
      const minutes = PanelRules.minutesUntil(flight.eta, nowMs);
      return infoCell(formatRemaining(minutes), `cell-tempo ${timeClass(minutes)}`);
    },
    BOX: (flight) => infoCell(flight.box),
  };

  const services = {
    FONIA: (flight) => {
      const status = PanelRules.foniaStatus(flight, nowMs);
      // Equipe escalada aparece no quadro em azul, verde ou no vermelho de cobrança.
      return serviceCell(status, status === 'gray' || status === 'yellow' ? '' : flight.fonia?.teamName);
    },
    LIMPEZA: (flight) => {
      const status = PanelRules.limpezaStatus(flight, nowMs);
      return serviceCell(status, status === 'blue' || status === 'green' ? shortPersonName(flight.limpeza?.leaderName) : '');
    },
    'REST.': (flight) => {
      const status = PanelRules.restStatus(flight, nowMs);
      return serviceCell(status, status === 'blue' ? shortPersonName(flight.rest?.operatorName) : '');
    },
    // ESCADA e CONVEYOR: checklist da Fonia (verde confirmado, alerta pelo ETA).
    ESCADA: (flight) => serviceCell(PanelRules.equipmentStatus(flight.stairs, flight, nowMs)),
    CONVEYOR: (flight) => {
      const status = PanelRules.equipmentStatus(flight.conveyor, flight, nowMs);
      return serviceCell(status, status === 'green' ? flight.conveyor.label : '');
    },
  };

  const voos = flights.map((flight) => {
    const label = displayFlightNumber(flight.flightNumber);
    // Identificadores longos (ex.: XLA1300) usam fonte menor para caber na coluna.
    const longClass = label.length > 5 ? ' col-voo-long' : '';
    return `<th class="col-voo${longClass}" scope="col">${escapeHtml(label)}</th>`;
  }).join('');

  const rows = [`<tr><th class="row-label" scope="row">VOO</th>${voos}</tr>`];
  INFO_ROWS.forEach((label) => {
    rows.push(`<tr><td class="row-label">${label}</td>${flights.map(info[label]).join('')}</tr>`);
  });
  rows.push(`<tr class="sep-row"><td></td>${flights.map(() => '<td></td>').join('')}</tr>`);
  SERVICE_ROWS.forEach((label) => {
    rows.push(`<tr><td class="row-label">${label}</td>${flights.map(services[label]).join('')}</tr>`);
  });

  document.getElementById('painel').innerHTML = rows.join('');
}

function updateClock() {
  document.getElementById('clock').textContent = new Date().toLocaleTimeString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour12: false,
  });
}

function setAvailability(available) {
  const live = document.querySelector('.live');
  const label = document.querySelector('.live-text');
  live.classList.toggle('unavailable', !available);
  label.textContent = available ? 'AO VIVO' : 'ATUALIZAÇÃO INDISPONÍVEL';
}

function normalizeFlight(raw) {
  return {
    operationId: String(raw.id || ''),
    serviceKey: String(raw.serviceKey || ''),
    flightNumber: String(raw.flightNumber || ''),
    origin: String(raw.origin || ''),
    eta: raw.eta || null,
    box: String(raw.box || ''),
    paxDoorOpen: String(raw.paxDoorOpen || ''),
    onChock: raw.chocksOn ? true : null,
    doorOpen: Boolean(raw.gateOpen),
    held: raw.held === true,
    fonia: {
      integrated: raw.fonia?.integrated === true,
      teamName: String(raw.fonia?.teamName || ''),
      inPosition: Boolean(raw.fonia?.inPosition),
    },
    stairs: {
      integrated: raw.stairs?.integrated === true,
      required: raw.stairs?.required === true ? true : raw.stairs?.required === false ? false : null,
      confirmed: raw.stairs?.confirmed === true,
    },
    conveyor: {
      integrated: raw.conveyor?.integrated === true,
      required: raw.conveyor?.required === true ? true : raw.conveyor?.required === false ? false : null,
      confirmed: raw.conveyor?.confirmed === true,
      label: String(raw.conveyor?.label || ''),
    },
    limpeza: {
      integrated: raw.limpeza?.integrated === true,
      assigned: Boolean(raw.limpeza?.assigned),
      completed: Boolean(raw.limpeza?.completed),
      leaderName: String(raw.limpeza?.leaderName || ''),
    },
    rest: {
      integrated: raw.rest?.integrated === true,
      assigned: Boolean(raw.rest?.assigned),
      operatorName: String(raw.rest?.operatorName || ''),
    },
    smartFuel: {
      integrated: raw.smartFuel?.integrated === true,
      assigned: Boolean(raw.smartFuel?.assigned),
      completed: Boolean(raw.smartFuel?.completed),
      teamName: String(raw.smartFuel?.teamName || ''),
    },
  };
}

async function fetchFlights() {
  if (requestInProgress) return;
  requestInProgress = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${API_URL}?t=${Date.now()}`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (!Array.isArray(payload)) throw new Error('Formato inesperado: a API não retornou uma lista');

    lastValidFlights = payload.map(normalizeFlight);
    storeFlights(payload);
    setAvailability(response.headers.get('X-Data-Stale') !== 'true');
    render();
  } catch (error) {
    console.error('[Painel de Chegadas] atualização remota falhou; último estado preservado.', error);
    setAvailability(false);
  } finally {
    clearTimeout(timeout);
    requestInProgress = false;
  }
}

// Rodapé (ticker) no mesmo padrão do Painel de Saídas.
const TICKER_MESSAGES = [
  'WFS · PAINEL DE CONTROLE OPERACIONAL · GRU',
  'LATAM CHEGADAS',
  'AMARELO = ATENÇÃO · VERMELHO = CRÍTICO · AZUL = ESCALADO · VERDE = NA POSIÇÃO OU FINALIZADO · CINZA = SEM SINAL OU FORA DA JANELA',
];
const TICKER_SPEED_PX_PER_S = 30;

function setupTicker() {
  const ticker = document.getElementById('ticker');
  if (!ticker) return;
  const html = (messages) => messages.map((message) => `<span>${escapeHtml(message)}</span>`).join('');

  // Lista duplicada: a animação anda -50% e emenda sem "pulo". Se a lista não
  // cobrir a largura da tela, repete as mensagens para não abrir buraco no fim.
  let half = [...TICKER_MESSAGES];
  ticker.innerHTML = html([...half, ...half]);
  const available = ticker.parentElement.clientWidth;
  while (ticker.scrollWidth / 2 < available && half.length < TICKER_MESSAGES.length * 6) {
    half = [...half, ...TICKER_MESSAGES];
    ticker.innerHTML = html([...half, ...half]);
  }
  ticker.style.animationDuration = `${Math.max(20, ticker.scrollWidth / 2 / TICKER_SPEED_PX_PER_S)}s`;
}

setupTicker();
updateClock();
render();
setAvailability(false);
fetchFlights();

setInterval(() => {
  updateClock();
  render();
}, 1000);
setInterval(fetchFlights, POLL_MS);
