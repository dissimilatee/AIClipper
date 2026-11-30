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
  $('posted').onclick = () => window.bar.action('posted');
  const texts = $('texts');
  texts.textContent = '';
  for (const t of d.texts) {
    const b = btn(t.label, () => copy(t.text, b));
    b.title = t.text;
    texts.append(b, ' ');
  }
  if (d.plan) {
    $('plan-box').hidden = false;
    const p = $('plan');
    p.hidden = false;
    p.textContent = '';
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
