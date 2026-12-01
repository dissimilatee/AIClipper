// Панель над страницей загрузки: статус файла, кнопки копирования подписи и времени публикации.
const $ = (id) => document.getElementById(id);
let L = {};

function btn(label, onClick, cls) {
  const b = document.createElement('button');
  b.textContent = label;
  if (cls) b.className = cls;
  b.onclick = onClick;
  return b;
}
function copy(text, b) {
  window.bar.copy(text);
  const old = b.textContent;
  b.textContent = L.copied;
  setTimeout(() => (b.textContent = old), 1200);
}

window.bar.onInit((d) => {
  L = d.labels;
  $('name').textContent = d.name;
  $('reattach').textContent = L.reattach;
  $('posted').textContent = L.posted;
  $('reattach').onclick = () => window.bar.action('reattach');
  $('refill').textContent = L.refill;
  $('refill').onclick = () => window.bar.action('refill');
  $('reschedule').textContent = L.reschedule;
  $('reschedule').hidden = !d.canReschedule;
  $('reschedule').onclick = () => window.bar.action('reschedule');
  $('posted').onclick = () => window.bar.action('posted');
  const texts = $('texts');
  texts.textContent = '';
  for (const t of d.texts) {
    const b = btn(t.label, () => copy(t.text, b));
    b.title = t.text;
    texts.append(b, ' ');
  }
  // панель может прийти ещё раз (время поменяли в программе) — сначала всё сбрасываем
  const p = $('plan');
  $('plan-box').hidden = !d.plan;
  p.hidden = !d.plan;
  p.textContent = '';
  $('warn').hidden = true;
  $('warn').textContent = '';
  if (d.plan) {
    p.append(d.plan.label + ' ');
    const bd = btn(d.plan.date, () => copy(d.plan.date, bd));
    const bt = btn(d.plan.time, () => copy(d.plan.time, bt));
    p.append(bd, ' ', bt);
    if (d.plan.warn) {
      $('warn').hidden = false;
      $('warn').textContent = '⚠ ' + d.plan.warn;
    }
  }
  $('hint').textContent = d.hint;
  $('hint').title = d.hint;
});

window.bar.onState((s) => {
  const st = $('st');
  st.textContent = s.text;
  st.className = 'st' + (s.ok ? ' ok' : '');
});
