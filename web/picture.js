// The picture, for TVs that tell: a panel that opens from the remote's top bar
// in every mode, with the picture modes the TV offers now (state.pictureModes)
// and the brightness (capabilities.brightness). And, where the TV's settings ask
// for it, a switch that turns the channel control into a brightness one and back.
import { feedback, haptic, prefs, savePrefs } from './feel.js';
import { createLevel, edgeSlider } from './levels.js';

const STEP = 5;
const PRESETS = [['Night', 20], ['Day', 60], ['Max', 100]];

// The TV's ids, without the "hdr" or "dolbyHdr" that its HDR modes start with.
const MODES = {
  personalized: 'Personalized', vivid: 'Vivid', normal: 'Standard', standard: 'Standard', eco: 'Eco',
  cinema: 'Cinema', cinemaBright: 'Cinema Home', sports: 'Sports', game: 'Game Optimizer', filmMaker: 'Filmmaker',
  expert1: 'Expert Bright', expert2: 'Expert Dark', photo: 'Photo', creator: 'Creator',
};
function describe(mode) {
  const [, kind, rest] = /^(dolbyHdr|technicolorHdr|hdr)([A-Z].*)$/.exec(mode) ?? [null, '', mode];
  const id = kind ? rest[0].toLowerCase() + rest.slice(1) : rest;
  return { name: MODES[id] ?? id, range: { hdr: 'HDR', dolbyHdr: 'Dolby Vision', technicolorHdr: 'Technicolor HDR' }[kind] ?? '' };
}

export function createPicture({ api, note, getTv, openSheet }) {
  const $ = (s) => document.querySelector(s);
  const sheet = $('#pictureSheet');
  sheet.innerHTML = `<div class="sheet-grip"></div>
    <h3>Picture</h3>
    <p class="sub" id="pictureSub"></p>
    <div class="picture-modes" id="pictureModes" role="group" aria-label="Picture mode"></div>
    <div class="bright-row">
      <input type="range" id="brightRange" min="0" max="100" aria-label="Brightness">
      <input type="number" id="brightNum" class="mono" min="0" max="100" inputmode="numeric" enterkeyhint="done" aria-label="Brightness, 0 to 100">
    </div>
    <div class="bright-presets">${PRESETS.map(([name, v]) => `<button type="button" class="chip big" data-press="up" data-bright="${v}">${name}<small class="mono">${v}</small></button>`).join('')}</div>`;
  const range = $('#brightRange');
  const num = $('#brightNum');

  // `settle`: the next step counts from here, and a level the TV reports late would undo the last one.
  const level = createLevel({ api, note, getTv, field: 'brightness', settle: 800, draw });
  const can = (t) => Boolean(t?.capabilities?.brightness && t.state?.brightness != null);
  const swaps = (t) => can(t) && Boolean(prefs.brightSwitch?.[t.id]);
  const onRail = (t) => swaps(t) && Boolean(prefs.brightRail?.[t.id]);
  const modesOf = (t) => t?.state?.pictureModes ?? [];
  const step = (up, { repeat } = {}) => {
    feedback(repeat ? 'tick' : 'key');
    level.set((level.of(getTv()) ?? 0) + (up ? STEP : -STEP));
  };
  const slider = edgeSlider($('#brightSlider'), { level, getTv, can, span: 100, step });

  function draw(t) {
    const v = level.of(t) ?? 0;
    const remote = $('#remote');
    remote.classList.toggle('bright-switch', swaps(t));
    remote.classList.toggle('can-picture', can(t) || modesOf(t).length > 0);
    sheet.classList.toggle('no-bright', !can(t));
    remote.classList.toggle('bright-rail', onRail(t));
    for (const el of document.querySelectorAll('[data-action="rail"]')) {
      el.disabled = !swaps(t);
      if (swaps(t)) el.setAttribute('aria-label', onRail(t) ? 'Switch to channels' : 'Switch to brightness');
      else el.removeAttribute('aria-label');
    }
    slider.draw(t);
    $('#brightVal').textContent = v;
    $('#pictureSub').textContent = [t.name, describe(t.state?.pictureMode ?? '').range].filter(Boolean).join(' · ');
    drawModes(t);
    range.value = v;
    range.style.setProperty('--level', `${v}%`);
    if (document.activeElement !== num) num.value = v;
    for (const b of sheet.querySelectorAll('[data-bright]')) b.classList.toggle('active', Number(b.dataset.bright) === v);
  }

  let drawn = '';
  function drawModes(t) {
    const modes = modesOf(t);
    if (drawn !== modes.join()) {
      drawn = modes.join();
      $('#pictureModes').replaceChildren(...modes.map((id) => {
        const b = document.createElement('button');
        Object.assign(b, { type: 'button', className: 'chip big', textContent: describe(id).name });
        Object.assign(b.dataset, { press: 'up', picture: id });
        return b;
      }));
    }
    for (const b of $('#pictureModes').children) {
      const on = b.dataset.picture === t.state.pictureMode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on);
    }
  }

  const setOnce = (v) => {
    level.grab();
    level.set(v);
    level.release();
  };
  range.addEventListener('pointerdown', level.grab);
  range.addEventListener('keydown', level.grab);
  range.addEventListener('input', () => {
    if (level.set(range.value)) haptic('tick');
  });
  // A touch or a key that leaves the level alone sends no `change`.
  for (const end of ['change', 'pointerup', 'pointercancel', 'keyup', 'blur']) range.addEventListener(end, level.release);
  num.addEventListener('focus', () => num.select());
  num.addEventListener('keydown', (e) => e.key === 'Enter' && num.blur());
  num.addEventListener('change', () => num.value !== '' && setOnce(num.value));
  num.addEventListener('blur', () => {
    num.value = level.of(getTv()) ?? 0; // left empty, or over 100
  });

  // "Brightness on the remote", in the settings of the TV with this id. Kept on this phone.
  let editing = null;
  $('#brightSwitch').addEventListener('change', (e) => {
    savePrefs({ brightSwitch: { ...prefs.brightSwitch, [editing]: e.target.checked } });
    haptic('tap');
    if (getTv()) draw(getTv());
  });

  let releaseTimer = 0;
  return {
    draw,
    renderSetting(t) {
      editing = t.id;
      $('#brightSwitchRow').hidden = !can(t);
      $('#brightSwitch').checked = Boolean(prefs.brightSwitch?.[t.id]);
    },
    open() {
      haptic('tap');
      openSheet('#pictureSheet');
    },
    setMode(mode) {
      const t = getTv();
      const was = t.state.pictureMode;
      if (mode === was) return;
      feedback('success');
      t.state.pictureMode = mode; // until the TV confirms
      draw(t);
      api('POST', `/tvs/${t.id}/picture-mode`, { mode }).catch((err) => {
        note(err.message, true);
        const now = getTv();
        if (now?.id !== t.id || now.state.pictureMode !== mode) return;
        now.state.pictureMode = was;
        draw(now);
      });
    },
    // The channel control becomes a brightness control, or goes back; kept per TV.
    toggleRail() {
      const t = getTv();
      savePrefs({ brightRail: { ...prefs.brightRail, [t.id]: !onRail(t) } });
      haptic('tap');
      draw(t);
    },
    // A preset ("60"), or one step of the rocker ("up"/"down", which repeats while held).
    press(what, { repeat } = {}) {
      if (what !== 'up' && what !== 'down') {
        feedback('success');
        return setOnce(what);
      }
      if (!repeat) level.grab();
      step(what === 'up', { repeat });
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(level.release, 400);
    },
  };
}
