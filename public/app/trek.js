/* Trek page: itinerary, elevation profile, booking and sharing around the WorldLayer map. */

import { createTrekMap, LIGHTS } from '/engine/map.js';
import { ElevationProfile } from './profile.js';
import { enableRefraction } from './glass.js';

const $ = (selector, root = document) => root.querySelector(selector);
const fmt = new Intl.NumberFormat('en');
const metres = v => `${fmt.format(Math.round(v))} m`;
const km = v => `${fmt.format(Math.round(v * 10) / 10)} km`;
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const app = $('#app');
const params = new URLSearchParams(location.search);
const embedded = params.has('embed');
const touch = matchMedia('(pointer: coarse)').matches;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const phone = matchMedia('(max-width: 760px)');
const LIGHT_ORDER = ['morning', 'midday', 'evening'];

if (embedded) document.documentElement.classList.add('is-embed');

const state = { map: null, trek: null, day: null, profile: null, playing: false };

// ---------------------------------------------------------------- small helpers

let toastTimer = 0;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-on'), 2200);
}

function announce(message) { $('#announcer').textContent = message; }

function openDialog(dialog) {
  dialog.showModal();
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); }, { once: true });
}

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', event => { if (event.target.closest('[data-close]')) dialog.close(); });
}

async function copyFrom(id) {
  const field = document.getElementById(id);
  try {
    await navigator.clipboard.writeText(field.value);
    toast('Copied');
  } catch {
    field.select();
    toast('Press ⌘C or Ctrl+C to copy');
  }
}
document.addEventListener('click', event => {
  const button = event.target.closest('[data-copy]');
  if (button) copyFrom(button.dataset.copy);
});

// ---------------------------------------------------------------- loading

function supportsWebGL2() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return !!gl;
  } catch { return false; }
}

/** WebGL can be briefly unavailable right after a GPU reset, so ask twice before giving up on 3D. */
async function canUse3D() {
  if (params.has('flat')) return false;
  if (supportsWebGL2()) return true;
  await new Promise(resolve => setTimeout(resolve, 700));
  return supportsWebGL2();
}

function failLoading(message) {
  const loader = $('#loader');
  loader.classList.add('is-error');
  $('#loader-text').textContent = message;
}

/** A canvas that has never had a context, for the 2D map. */
function freshCanvas() {
  const old = $('#map');
  const canvas = old.cloneNode(false);
  canvas.setAttribute('aria-label', old.getAttribute('aria-label').replace('3D map', 'map').replace('Drag to rotate', 'Drag to move'));
  old.replaceWith(canvas);
  $('#labels').replaceChildren();
  return canvas;
}

async function start() {
  const bar = $('#loader-bar');
  const onProgress = p => { bar.style.transform = `scaleX(${Math.max(0.02, Math.min(1, p))})`; };
  let map = null;
  if (await canUse3D()) {
    try {
      map = await createTrekMap({
        canvas: $('#map'),
        labelRoot: $('#labels'),
        trekUrl: app.dataset.trek,
        reducedMotion,
        cooperative: embedded,
        onProgress,
      });
    } catch (error) {
      console.warn('The 3D map could not start, so the 2D map is shown instead.', error);
    }
  }
  if (!map) {
    try {
      const { createFlatMap } = await import('/engine/flat.js');
      map = await createFlatMap({ canvas: freshCanvas(), trekUrl: app.dataset.trek, reducedMotion, cooperative: embedded, onProgress });
    } catch (error) {
      console.error(error);
      failLoading('The map could not load. Please refresh the page to try again.');
      return;
    }
    app.classList.add('is-flat');
    $('#compass').hidden = true;
    $('#light-button').hidden = true;
    $('#hint').textContent = touch ? 'Drag to move · Pinch to zoom' : 'Drag to move · Scroll to zoom';
  }
  state.map = map;
  state.trek = map.trek;
  if (['localhost', '127.0.0.1'].includes(location.hostname)) window.worldlayer = state;   // handy while developing
  if (embedded) app.classList.add('is-cooperative');
  buildUI(map);
  $('#loader').classList.add('is-done');
  enableRefraction([...document.querySelectorAll('.lg-refract, .tools')]);
}

// ---------------------------------------------------------------- UI

function buildUI(map) {
  const trek = map.trek;
  const stops = trek.stops;
  const walkingDays = map.days.filter(d => d.first != null);
  const totalAscent = walkingDays.reduce((sum, d) => sum + (d.ascent || 0), 0);
  const highest = Object.values(stops).reduce((best, s) => (s.ele > (best?.ele ?? -1) ? s : best), null);

  document.title = `${trek.title} trek · Interactive 3D map · WorldLayer`;
  $('#trek-title').textContent = trek.title;
  $('#trek-facts').textContent = `${trek.days.length} days · ${km(trek.route.lengthKm)} · ${trek.region}, ${trek.country}`;
  $('#overview-heading').textContent = `${trek.days.length}-day trek · ${trek.grade}`;
  $('#trek-summary').textContent = trek.summary;
  $('#trek-stats').innerHTML = [
    ['Distance', km(trek.route.lengthKm)],
    ['Total ascent', metres(totalAscent)],
    ['Highest point', metres(highest.ele)],
    ['Best season', trek.season],
  ].map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join('');
  $('#credits').innerHTML = [
    ...trek.attribution.map(a => `<a href="${escapeHtml(a.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(a.label)}">${escapeHtml(a.short || a.label)}</a>`),
    `<a href="https://worldlayer.si/" target="_blank" rel="noopener">Map by WorldLayer</a>`,
  ].join('<span aria-hidden="true">·</span>');

  buildDays(map);
  buildProfile(map, highest);
  bindMap(map);
  bindControls(map);
  bindPanel(map);
  bindBooking(map, highest);
  bindSharing(map);
  bindKeyboard(map);
  updateInsets();

  const fromHash = animate => {
    const match = /^#day-(\d+)$/.exec(location.hash);
    const number = match ? Number(match[1]) : null;
    if (number && map.days[number - 1] && number !== state.day) selectDay(number, { animate });
    else if (!number && state.day) selectOverview();
  };
  fromHash(false);
  addEventListener('hashchange', () => fromHash(true));
  setTimeout(() => $('#hint').classList.add('is-gone'), 7000);
}

function stopName(id) { return state.trek.stops[id]?.name ?? id; }

function buildDays(map) {
  const list = $('#days');
  list.innerHTML = '';
  for (const day of map.days) {
    const sleep = day.sleep ? state.trek.stops[day.sleep] : null;
    const route = (day.stops || []).map(stopName);
    const sub = day.rest ? 'Rest and acclimatise' : day.flight === 'out' ? `Flight · ${state.trek.flights?.hub?.name ?? ''}` : route.length ? `${route[0]} → ${route[route.length - 1]}` : '';
    const li = document.createElement('li');
    li.className = `day${day.rest ? ' is-rest' : ''}`;
    li.dataset.day = day.day;
    const stats = day.first != null ? [
      ['Distance', km(day.distanceKm)],
      ['Walking', day.hours || '—'],
      ['Ascent', `↑ ${metres(day.ascent)}`],
      ['Descent', `↓ ${metres(day.descent)}`],
    ] : [['Flight', '35 min'], ['From', stopName(state.trek.flights?.airport)], ['To', state.trek.flights?.hub?.name ?? ''], ['Walking', '—']];
    li.innerHTML = `
      <button class="day-head" aria-expanded="false" aria-controls="day-${day.day}-body">
        <span class="day-num">${String(day.day).padStart(2, '0')}</span>
        <span class="day-title">${escapeHtml(day.title)}<small>${escapeHtml(sub)}</small></span>
        <span class="day-alt">${sleep ? metres(sleep.ele) : day.flight ? '✈' : ''}</span>
      </button>
      <div class="day-body" id="day-${day.day}-body">
        <div class="day-inner"><div class="day-content">
          ${route.length ? `<p class="day-route">${route.map(n => `<b>${escapeHtml(n)}</b>`).join('<span class="arrow" aria-hidden="true">→</span>')}</p>` : ''}
          <dl class="day-stats">${stats.map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join('')}</dl>
          <p class="day-text">${escapeHtml(day.text)}</p>
          ${day.highlights?.length ? `<ul class="chips">${day.highlights.map(h => `<li>${escapeHtml(h)}</li>`).join('')}</ul>` : ''}
          ${sleep ? `<p class="sleep-note"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18V7M3 14h18v4M21 14v-2a3 3 0 0 0-3-3h-7v5"/><circle cx="7" cy="11" r="1.8"/></svg>Night in ${escapeHtml(sleep.name)}, ${metres(sleep.ele)}</p>` : ''}
          <div class="day-nav">
            <button data-step="-1" ${day.day === 1 ? 'disabled' : ''}>← Day ${day.day - 1 || ''}</button>
            <button data-step="1" ${day.day === map.days.length ? 'disabled' : ''}>Day ${day.day + 1 <= map.days.length ? day.day + 1 : ''} →</button>
          </div>
        </div></div>
      </div>`;
    li.querySelector('.day-head').addEventListener('click', () => {
      if (state.day === day.day) selectOverview();
      else selectDay(day.day);
    });
    li.querySelectorAll('[data-step]').forEach(b => b.addEventListener('click', () => selectDay(day.day + Number(b.dataset.step))));
    list.append(li);
  }
}

function buildProfile(map, highest) {
  const days = map.days.map(d => ({ ...d, sleepEle: d.sleep ? state.trek.stops[d.sleep]?.ele : null }));
  let high = null;
  if (map.route.count) {
    let best = 0;
    map.route.elevation.forEach((e, i) => { if (e > map.route.elevation[best]) best = i; });
    high = { distance: map.route.distances[best], elevation: map.route.elevation[best], label: `${highest.name} ${metres(highest.ele)}` };
  }
  state.profile = new ElevationProfile($('#profile-chart'), $('#profile-tip'), { route: map.route, days, high }, {
    onScrub: distance => {
      if (state.playing) return;
      map.setProgress(distance == null ? -1 : distance);
    },
    onSelect: day => selectDay(day),
  });
  $('#profile-caption').innerHTML = `Altitude · <b>${km(state.trek.route.lengthKm)}</b>`;
}

function setHash(day) {
  const url = new URL(location.href);
  url.hash = day ? `day-${day}` : '';
  history.replaceState(null, '', url.hash ? url : url.pathname + url.search);
}

function markDay(number) {
  for (const li of document.querySelectorAll('.day')) {
    const open = Number(li.dataset.day) === number;
    li.classList.toggle('is-open', open);
    li.querySelector('.day-head').setAttribute('aria-expanded', String(open));
    if (open) {
      const scroller = $('#panel-scroll');
      requestAnimationFrame(() => {
        const top = li.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 8;
        scroller.scrollTo({ top, behavior: reducedMotion ? 'auto' : 'smooth' });
      });
    }
  }
  $('#show-overview').hidden = number == null;
  state.profile?.setActiveDay(number);
}

function selectDay(number, { source = 'ui', animate = true } = {}) {
  const map = state.map;
  const day = map.days[number - 1];
  if (!day) return;
  state.day = number;
  if (source !== 'tour') map.showDay(number, { animate });
  markDay(number);
  setHash(number);
  const parts = [`Day ${number}: ${day.title}.`];
  if (day.distanceKm) parts.push(`${day.distanceKm} kilometres, ${fmt.format(day.ascent)} metres up and ${fmt.format(day.descent)} down.`);
  if (day.sleep) parts.push(`Night in ${stopName(day.sleep)}.`);
  announce(parts.join(' '));
  if (phone.matches && source === 'ui') setSheet(false);
}

function selectOverview() {
  state.day = null;
  state.map.showOverview();
  markDay(null);
  setHash(null);
  announce('Trek overview');
  $('#panel-scroll').scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
}

function bindMap(map) {
  map.on('day', ({ day, source }) => { if (source === 'tour') selectDay(day, { source: 'tour' }); });
  map.on('progress', ({ distance }) => state.profile.setCursor(distance));
  map.on('tour', ({ playing }) => {
    state.playing = playing;
    app.classList.toggle('is-playing', playing);
    $('#play-button').setAttribute('aria-label', playing ? 'Pause' : 'Play the trek');
    if (!playing && map.progress < 0) state.profile.setCursor(null);
  });
  map.on('tourend', () => toast('Back in Lukla. That was the whole trek.'));
  map.on('interact', () => $('#hint').classList.add('is-gone'));
  map.on('stop', ({ id }) => {
    const day = map.days.find(d => d.sleep === id) || map.days.find(d => (d.stops || []).includes(id));
    if (day) selectDay(day.day);
  });
  let lastCoop = 0;
  map.on('cooperative', () => {
    if (Date.now() - lastCoop < 2500) return;
    lastCoop = Date.now();
    toast(touch ? 'Use two fingers to move the map' : `Hold ${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'} and scroll to zoom`);
  });
  const readout = $('#readout');
  map.on('hover', info => {
    if (!info) { readout.classList.remove('is-on'); return; }
    const [lon, lat] = info.lonLat;
    readout.innerHTML = `<b>${metres(info.elevation)}</b> · ${lat.toFixed(3)}°N ${lon.toFixed(3)}°E`;
    readout.classList.add('is-on');
  });
  const needle = $('#compass-needle');
  map.on('camera', ({ yaw }) => { needle.style.transform = `rotate(${(yaw * 180 / Math.PI).toFixed(1)}deg)`; });
}

function bindControls(map) {
  const togglePlay = () => {
    if (state.playing) map.stopTour();
    else {
      if (phone.matches) setSheet(false);
      map.play();
    }
  };
  $('#play-button').addEventListener('click', togglePlay);
  $('#play-cta').addEventListener('click', () => { selectOverview(); map.play(); });
  $('#show-overview').addEventListener('click', selectOverview);
  $('#zoom-in').addEventListener('click', () => map.zoomBy(0.62));
  $('#zoom-out').addEventListener('click', () => map.zoomBy(1.6));
  $('#compass').addEventListener('click', () => map.resetNorth());
  $('#light-button').addEventListener('click', () => {
    const next = LIGHT_ORDER[(LIGHT_ORDER.indexOf(map.lightName) + 1) % LIGHT_ORDER.length];
    map.setLight(next);
    document.documentElement.dataset.light = next;
    toast(LIGHTS[next].label);
  });
  const fullscreen = $('#fullscreen-button');
  if (!document.fullscreenEnabled) fullscreen.hidden = true;
  fullscreen.addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.();
  });
  state.togglePlay = togglePlay;
}

// ---------------------------------------------------------------- layout: panel, sheet and map insets

function setSheet(expanded) {
  const panel = $('#panel');
  panel.classList.toggle('is-expanded', expanded);
  $('#panel-handle').setAttribute('aria-expanded', String(expanded));
  $('#panel-handle').setAttribute('aria-label', expanded ? 'Collapse itinerary' : 'Expand itinerary');
  setTimeout(updateInsets, 520);
}

function placeProfile() {
  const profile = $('#profile'), panel = $('#panel');
  if (phone.matches) {
    if (profile.parentElement !== panel) panel.insertBefore(profile, $('#panel-scroll'));
  } else if (profile.parentElement !== app) {
    app.insertBefore(profile, $('.tools'));
    panel.classList.remove('is-expanded');
  }
}

function updateInsets() {
  const map = state.map;
  if (!map) return;
  const vw = innerWidth, vh = innerHeight;
  const top = $('.topbar').getBoundingClientRect().bottom + 10;
  const panel = $('#panel').getBoundingClientRect();
  if (phone.matches) {
    const collapsedTop = vh - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--sheet-peek')) || 252) - 8;
    map.setInsets({ top, left: 0, right: 52, bottom: vh - Math.max(panel.top, collapsedTop) + 6 });
  } else {
    const profile = $('#profile').getBoundingClientRect();
    map.setInsets({ top, left: panel.right + 8, right: vw - $('.tools').getBoundingClientRect().left + 4, bottom: vh - profile.top + 8 });
  }
}

function bindPanel() {
  placeProfile();
  phone.addEventListener('change', () => { placeProfile(); updateInsets(); });
  addEventListener('resize', () => requestAnimationFrame(updateInsets));
  const handle = $('#panel-handle');
  let start = null;
  handle.addEventListener('pointerdown', event => { start = event.clientY; handle.setPointerCapture(event.pointerId); });
  handle.addEventListener('pointerup', event => {
    if (start == null) return;
    const dy = event.clientY - start;
    start = null;
    const expanded = $('#panel').classList.contains('is-expanded');
    if (Math.abs(dy) < 6) setSheet(!expanded);
    else setSheet(dy < 0);
  });
  handle.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSheet(!$('#panel').classList.contains('is-expanded')); }
  });
}

// ---------------------------------------------------------------- booking and sharing

function bindBooking(map, highest) {
  const trek = map.trek;
  const booking = trek.booking || {};
  if (booking.label) $('#book-label').textContent = booking.label;
  if (booking.short) $('.label-short').textContent = booking.short;
  $('#book-summary').innerHTML = [
    ['Duration', `${trek.days.length} days`],
    ['Distance', km(trek.route.lengthKm)],
    ['Highest', metres(highest.ele)],
  ].map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join('');
  $('#book-note').textContent = booking.note || '';
  const email = window.SITE_CONFIG?.contactEmail;
  const contact = $('#contact-link');
  if (email) {
    const subject = 'An interactive map for our tour';
    const body = `Hello,\n\nI saw the ${trek.title} demo and would like a map like this for one of our tours.\n\nTour name:\nWebsite:\n\nThanks,`;
    contact.href = `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  } else contact.hidden = true;
  $('#book-button').addEventListener('click', () => {
    if (booking.url) window.open(booking.url, '_blank', 'noopener');
    else openDialog($('#book-dialog'));
  });
}

function shareUrl(withDay) {
  const url = new URL(location.pathname, location.origin);
  if (withDay && state.day) url.hash = `day-${state.day}`;
  return url.toString();
}

function bindSharing(map) {
  const dialog = $('#share-dialog');
  const dayToggle = $('#share-day');
  const refresh = () => {
    $('#share-url').value = shareUrl(dayToggle.checked);
    const src = new URL(location.pathname, location.origin);
    src.search = 'embed';
    $('#embed-code').value = `<iframe src="${src}" title="${map.trek.title} trek map" width="100%" height="640" loading="lazy" allow="fullscreen" style="border:0;border-radius:20px"></iframe>`;
  };
  dayToggle.addEventListener('change', refresh);
  $('#share-button').addEventListener('click', async () => {
    if (touch && navigator.share && !embedded) {
      try { await navigator.share({ title: `${map.trek.title} · trek map`, url: shareUrl(true) }); } catch { /* dismissed */ }
      return;
    }
    dayToggle.checked = !!state.day;
    dayToggle.disabled = !state.day;
    $('#share-day-label').textContent = state.day ? `Open on day ${state.day}` : 'Open on the current day';
    refresh();
    openDialog(dialog);
  });
  $('#save-image').addEventListener('click', async () => {
    const blob = await map.capture();
    if (!blob) return;
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${map.trek.id}${state.day ? `-day-${state.day}` : ''}.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 4000);
    toast('Image saved');
  });
  if (embedded) {
    const open = $('#open-full');
    open.href = location.pathname + (location.hash || '');
  }
}

function bindKeyboard(map) {
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (document.querySelector('dialog[open]')) return;
    const tag = event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || event.target === $('#map')) return;
    const total = map.days.length;
    if (event.key === 'ArrowRight' || event.key === 'j') selectDay(Math.min(total, (state.day || 0) + 1));
    else if (event.key === 'ArrowLeft' || event.key === 'k') { if (state.day > 1) selectDay(state.day - 1); else selectOverview(); }
    else if (event.key === 'Escape') selectOverview();
    else if (event.key === ' ' && tag !== 'BUTTON' && tag !== 'A') state.togglePlay();
    else return;
    event.preventDefault();
  });
}

start();
