'use strict';

function setupTouchControls(steer) {
  const mobile = matchMedia('(pointer: coarse), (max-width: 760px), (max-width: 1000px) and (max-height: 500px)');
  const pad = $('touch-pad');
  // Safari can synthesize a double-tap zoom even after the pointer event was handled.
  pad.addEventListener('touchend', e => e.preventDefault(), { passive: false });
  $('stage').addEventListener('dblclick', e => {
    if (e.target.closest('#touch-pad, #game-tools, canvas')) e.preventDefault();
  });
  const held = new Map();
  const stick = $('stick'), knob = stick.firstElementChild;
  let stickId, origin, range, exponent;
  function turn(x) {
    // Start neutral under the thumb. Preserve full lock next to either screen edge.
    const dx = x == null ? 0 : x - origin;
    const distance = Math.min(range, Math.max(8, (dx < 0 ? origin : innerWidth - origin) - 4));
    const travel = Math.min(1, Math.max(0, (Math.abs(dx) - 5) / (distance - 5)));
    const amount = Math.sign(dx) * travel ** exponent;
    knob.style.transform = `translateX(${Math.sign(dx) * travel * 65}%)`;
    steer(axis16(amount));
  }
  let restartTimer;
  const send = (button, down) => {
    button.classList.toggle('held', down);
    window.dispatchEvent(new KeyboardEvent(down ? 'keydown' : 'keyup', { code: button.dataset.code }));
  };
  const release = (id) => {
    if (id === stickId) {
      stickId = undefined;
      turn(null);
      return;
    }
    const button = held.get(id);
    if (!button) return;
    held.delete(id);
    if ([...held.values()].includes(button)) return;
    if (button.classList.contains('holding')) {
      clearTimeout(restartTimer);
      button.classList.remove('holding');
    }
    if (button.classList.contains('held')) send(button, false);
  };
  const reset = () => {
    held.forEach((_, id) => release(id));
    if (stickId != null) release(stickId);
  };
  pad.addEventListener('pointerdown', (e) => {
    const button = e.target.closest('button');
    if (!button || e.button !== 0) return;
    e.preventDefault();
    button.setPointerCapture(e.pointerId);
    if (button === stick) {
      if (stickId != null) return;
      stickId = e.pointerId;
      origin = e.clientX;
      range = $('travel').valueAsNumber;
      exponent = 100 / $('sensitivity').valueAsNumber;
      return turn(e.clientX);
    }
    held.set(e.pointerId, button);
    if (button.classList.contains('held') || button.classList.contains('holding')) return;
    if (button.id !== 'restart') return send(button, true);
    button.classList.add('holding');
    restartTimer = setTimeout(() => {
      button.classList.remove('holding');
      send(button, true);
    }, 800);
  });
  pad.addEventListener('pointermove', (e) => {
    if (stickId === e.pointerId) return turn(e.clientX);
    const button = held.get(e.pointerId);
    if (button?.id === 'restart' && !button.contains(document.elementFromPoint(e.clientX, e.clientY))) release(e.pointerId);
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    pad.addEventListener(event, (e) => release(e.pointerId));
  }
  pad.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('blur', reset);
  window.addEventListener('resize', reset);
  document.addEventListener('visibilitychange', reset);
  $('touch-toggle').onclick = () => {
    reset();
    $('touch-toggle').setAttribute('aria-pressed', !pad.classList.toggle('hidden'));
  };
  const update = () => $('stage').classList.toggle('mobile', mobile.matches);
  mobile.addEventListener('change', update);
  update();
  connectControlLayout(reset, !!steer);
}

function setupControlLayout() {
  let release = () => {}, analog = true;
  const stage = $('stage'), pad = $('touch-pad'), editor = $('layout-editor'), mode = $('steering-mode');
  const size = $('control-size'), opacity = $('control-opacity'), stick = $('stick');
  const buttons = [...pad.querySelectorAll('button'), $('cam')];
  const key = b => b.dataset.code || b.id;
  const storage = 'rc-touch-layout-v1';
  let saved = {}, draft, selected, drag, hidden;
  try {
    const data = JSON.parse(localStorage.getItem(storage));
    if (data && typeof data === 'object' && !Array.isArray(data)) saved = data;
  } catch {}

  const orientation = () => stage.clientWidth > stage.clientHeight ? 'landscape' : 'portrait';
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const bounds = () => $('control-bounds').getBoundingClientRect();

  // Keep each button's grid slot, so moving one never reflows its neighbours.
  function place(button, spec, area) {
    button.style.translate = button.style.scale = '';
    const r = button.getBoundingClientRect();
    if (!r.width) return;
    const scale = clamp((Number(spec.size) || 100) / 100, Math.max(.65, 44/r.width, 44/r.height),
                        Math.min(1.8, area.width/r.width, area.height/r.height));
    const dx = r.width * scale / 2, dy = r.height * scale / 2;
    const x = Number.isFinite(spec.x) ? area.x + spec.x * area.width : r.x + r.width/2;
    const y = Number.isFinite(spec.y) ? area.y + spec.y * area.height : r.y + r.height/2;
    const left = clamp(x, area.left + dx, area.right - dx);
    const top = clamp(y, area.top + dy, area.bottom - dy);
    button.style.translate = `${left - r.x - r.width/2}px ${top - r.y - r.height/2}px`;
    button.style.scale = scale;
    button.style.opacity = clamp(Number(spec.opacity) || 100, 15, 100) / 100;
  }

  function select(button) {
    selected?.classList.remove('selected');
    selected = button;
    if (!button) return;
    button.classList.add('selected');
    const spec = draft[orientation()]?.[key(button)] || {};
    size.min = Math.max(65, Math.ceil(880 / Math.min(button.offsetWidth, button.offsetHeight)) * 5);
    size.value = spec.size || 100;
    opacity.value = spec.opacity || 100;
    $('size-value').value = size.value + '%';
    $('opacity-value').value = opacity.value + '%';
    $('layout-label').textContent = (button.ariaLabel || button.textContent) + ' · Drag any control to move it';
  }

  const sensitivity = $('sensitivity'), travel = $('travel');
  function showTuning() {
    $('sensitivity-value').value = sensitivity.value + '%';
    $('travel-value').value = travel.value + ' px';
  }
  sensitivity.oninput = travel.oninput = () => {
    draft.sensitivity = sensitivity.valueAsNumber;
    draft.travel = travel.valueAsNumber;
    showTuning();
  };
  function apply() {
    const settings = draft || saved;
    const active = stage.classList.contains('mobile') && (draft || stage.classList.contains('track'));
    mode.value = analog && settings.mode === 'stick' ? 'stick' : 'arrows';
    $('stick-settings').classList.toggle('hidden', mode.value !== 'stick');
    sensitivity.value = settings.sensitivity || 65;
    travel.value = settings.travel || 85;
    showTuning();
    pad.classList.toggle('analog', !!active && mode.value === 'stick');
    const layout = active && settings[orientation()];
    const area = bounds();
    for (const button of buttons) {
      const spec = layout?.[key(button)];
      if (spec) place(button, spec, area);
      else button.style.scale = button.style.translate = button.style.opacity = '';
    }
    if (draft) select(selected?.offsetWidth ? selected : mode.value === 'stick' ? stick : pad.querySelector('.steer'));
  }

  function change(values) {
    const layout = draft[orientation()] ||= {};
    const id = key(selected);
    const spec = layout[id] = {...layout[id], ...values};
    place(selected, spec, bounds());
  }
  size.oninput = opacity.oninput = () => {
    change({size: +size.value, opacity: +opacity.value});
    $('size-value').value = size.value + '%';
    $('opacity-value').value = opacity.value + '%';
  };
  mode.onchange = () => {
    draft.mode = mode.value;
    select(null);
    apply();
  };
  $('layout-flip').onclick = () => editor.classList.toggle('lower');
  $('layout-reset').onclick = () => {
    delete draft[orientation()];
    delete draft.sensitivity;
    delete draft.travel;
    apply();
  };
  $('customize').onclick = () => {
    stage.classList.add('preview', 'mobile');
    $('panel').classList.add('hidden');
    $('edit-controls').click();
    mode.focus();
  };
  $('edit-controls').onclick = () => {
    release();
    hidden = pad.classList.contains('hidden');
    pad.classList.remove('hidden');
    draft = structuredClone(saved);
    editor.classList.remove('hidden', 'lower');
    stage.classList.add('editing');
    apply();
  };
  function close(save) {
    if (save) {
      saved = draft;
      try { localStorage.setItem(storage, JSON.stringify(saved)); }
      catch { console.warn('Control layout saved for this tab only.'); }
    }
    endDrag();
    select(null);
    draft = null;
    stage.classList.remove('editing');
    editor.classList.add('hidden');
    pad.classList.toggle('hidden', hidden);
    if (stage.classList.contains('preview')) {
      stage.classList.remove('preview', 'mobile');
      $('panel').classList.remove('hidden');
      $('customize').focus();
    } else $('canvas').focus();
    apply();
  }
  $('layout-save').onclick = () => {
    const visible = [...document.querySelectorAll('#game-tools button, #touch-pad button')].filter(b => b.offsetWidth);
    for (const b of visible) {
      const r = b.getBoundingClientRect();
      const x = r.x + r.width/2, y = r.y + r.height/2;
      if (visible.some(other => {
        if (other === b) return false;
        const q = other.getBoundingClientRect();
        return x > q.left && x < q.right && y > q.top && y < q.bottom;
      })) {
        $('layout-label').textContent = 'Move overlapping controls apart or tap Reset.';
        return;
      }
    }
    close(true);
  };
  $('layout-cancel').onclick = () => close(false);
  function endDrag() {
    drag = null;
    editor.classList.remove('moving');
  }
  stage.addEventListener('pointerdown', e => {
    if (!draft || editor.contains(e.target)) return;
    e.stopPropagation();
    e.preventDefault();
    const button = e.target.closest('button');
    if (drag || !buttons.includes(button)) return;
    select(button);
    const r = button.getBoundingClientRect();
    drag = {id: e.pointerId, dx: r.x + r.width/2 - e.clientX, dy: r.y + r.height/2 - e.clientY};
    button.setPointerCapture(e.pointerId);
  }, true);
  stage.addEventListener('click', e => {
    if (draft && !editor.contains(e.target)) e.stopPropagation();
  }, true);
  stage.addEventListener('pointermove', e => {
    if (drag?.id !== e.pointerId) return;
    const r = bounds();
    editor.classList.add('moving');
    change({x: (e.clientX + drag.dx - r.x)/r.width, y: (e.clientY + drag.dy - r.y)/r.height});
  });
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stage.addEventListener(event, e => { if (drag?.id === e.pointerId) endDrag(); });
  }
  window.addEventListener('keydown', e => {
    if (!draft) return;
    e.stopImmediatePropagation();
    if (e.code === 'Escape') close(false);
  }, true);
  window.addEventListener('blur', endDrag);
  function refresh() {
    release();
    endDrag();
    if (draft && !stage.classList.contains('mobile')) close(false);
    else apply();
  }
  new ResizeObserver(refresh).observe($('control-bounds'));
  let state;
  const observer = new MutationObserver(() => {
    const next = [stage.matches('.mobile'), stage.matches('.track'), pad.matches('.hidden')].join();
    if (state !== next) { state = next; refresh(); }
  });
  for (const el of [stage,pad]) observer.observe(el, {attributeFilter:['class']});
  return (reset, enabled) => {
    release = reset;
    analog = enabled;
    mode.options[1].disabled = !enabled;
    apply();
  };
}
