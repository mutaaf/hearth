// A level (volume, brightness) being changed by hand, and the Aurora slider
// that sits at the edge of the orb. What the finger set shows at once; the TV
// gets it at most every 150 ms, and once more on release.
import { feedback, haptic } from './feel.js';

const clamp = (n) => Math.max(0, Math.min(100, Math.round(n)));

//   field   the TV state it changes; `POST /tvs/:id/<field>` sends it
//   settle  ms to keep showing the level after release, for TVs that report late
//   draw    called with the TV whenever the level shown changes
//   rest    told where a change came to rest
export function createLevel({ api, note, getTv, field, settle = 0, draw, rest = () => {} }) {
  let mine = null; // { id, level } from the first touch until the TV has caught up
  let lastSent = null;
  let confirmed = null; // what the TV had, or last accepted
  let sendTimer = null;
  let dropTimer = 0;
  let restTimer = 0;

  const of = (t) => (mine?.id === t?.id ? mine?.level : t?.state?.[field]) ?? null;
  const redraw = () => getTv() && draw(getTv());
  const send = (now = false) => {
    if (!mine || mine.level === lastSent) return;
    if (!now && sendTimer) return;
    const { id, level } = mine;
    lastSent = level;
    api('POST', `/tvs/${id}/${field}`, { level }).then(
      () => (confirmed = level),
      (err) => {
        note(err.message, true);
        const t = getTv();
        if (t?.id !== id || of(t) !== level) return; // a newer level is on its way
        t.state[field] = confirmed;
        drop();
      },
    );
    clearTimeout(restTimer);
    restTimer = setTimeout(() => !mine && rest(level), 700);
    if (!now) sendTimer = setTimeout(() => {
      sendTimer = null;
      send();
    }, 150);
  };
  const drop = () => {
    mine = null;
    redraw();
  };

  const level = {
    of,
    changing: (t) => mine?.id === t?.id,
    grab() {
      clearTimeout(dropTimer);
      if (mine?.id !== getTv()?.id) mine = null;
      if (!mine) confirmed = getTv()?.state?.[field] ?? null;
      lastSent = null; // the TV may have moved since the last change
    },
    set(to) {
      const next = clamp(to);
      if (!getTv() || next === mine?.level) return false;
      mine = { id: getTv().id, level: next };
      redraw();
      send();
      return true;
    },
    release() {
      if (!mine) return;
      clearTimeout(sendTimer);
      sendTimer = null;
      send(true);
      const t = getTv();
      if (t?.id === mine.id) t.state[field] = mine.level; // until the TV confirms
      clearTimeout(dropTimer);
      if (settle) dropTimer = setTimeout(drop, settle);
      else drop();
    },
  };
  return level;
}

// Slide anywhere on it and the fill follows your finger (`span` steps to a full
// slide), with a tick per step. Tap the top/bottom for one step, hold to keep
// going. TVs that only know up/down get the same feel, one step per notch of slide.
//   can(t)  whether this TV takes an exact level
//   step    one step up or down
export function edgeSlider(el, { level, getTv, can, span, step }) {
  let g = null;
  const flash = (up) => {
    const cap = el.querySelector(up ? '.up' : '.down');
    cap.classList.remove('hit');
    void cap.offsetWidth;
    cap.classList.add('hit');
  };
  const stop = () => {
    clearTimeout(g?.timer);
    el.classList.remove('active', 'sliding');
    g = null;
  };
  el.addEventListener('pointerdown', (e) => {
    if (!getTv() || e.button > 0) return;
    stop();
    level.grab();
    try {
      el.setPointerCapture(e.pointerId);
    } catch {}
    const r = el.getBoundingClientRect();
    const up = e.clientY < r.top + r.height / 2;
    g = { id: e.pointerId, y: e.clientY, h: r.height, up, slid: false, held: false, steps: 0, timer: 0, delay: 420, start: level.of(getTv()) ?? 0 };
    el.classList.add('active');
    haptic('tick');
    // Hold without sliding: keep stepping, faster and faster.
    const again = () => {
      if (!g || g.slid) return;
      g.held = true;
      step(g.up, { repeat: true });
      flash(g.up);
      g.delay = Math.max(80, g.delay * 0.75);
      g.timer = setTimeout(again, g.delay);
    };
    g.timer = setTimeout(again, g.delay);
  });
  el.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id || g.held) return;
    const dy = g.y - e.clientY; // up is positive
    if (!g.slid && Math.abs(dy) < 8) return;
    if (!g.slid) {
      g.slid = true;
      clearTimeout(g.timer);
      el.classList.add('sliding');
    }
    const steps = Math.round((dy / g.h) * span);
    if (can(getTv())) {
      if (level.set(g.start + steps)) haptic('tick');
      return;
    }
    while (g.steps !== steps) {
      const up = g.steps < steps;
      g.steps += up ? 1 : -1;
      step(up, { repeat: true });
      flash(up);
    }
  });
  const lift = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const { slid, held, up } = g;
    stop();
    if (e.type !== 'pointercancel') {
      if (slid && level.changing(getTv())) feedback('success');
      if (!slid && !held) {
        step(up);
        flash(up);
      }
    }
    level.release();
  };
  el.addEventListener('pointerup', lift);
  el.addEventListener('pointercancel', lift);
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    level.grab();
    step(e.key === 'ArrowUp');
    level.release();
  });
  return {
    // `instead` replaces the number (muted, or a TV that gives no level).
    draw(t, instead = null) {
      const v = level.of(t);
      el.classList.toggle('absolute', can(t));
      el.style.setProperty('--level', v != null && instead == null ? v / 100 : 0);
      el.querySelector('.val').textContent = instead ?? v;
      el.setAttribute('aria-valuenow', v ?? 0);
    },
  };
}
