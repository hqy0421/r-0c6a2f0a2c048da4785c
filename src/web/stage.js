function toggleNotes(control) {
  const panel = document.getElementById(control.getAttribute('aria-controls'));
  const next = control.getAttribute('aria-expanded') !== 'true';
  control.setAttribute('aria-expanded', String(next));
  panel.hidden = !next;
}

function toggleHighlight(control) {
  const next = control.getAttribute('aria-pressed') !== 'true';
  control.setAttribute('aria-pressed', String(next));
  control.closest('.gallery-card').classList.toggle('is-highlighted', next);
}

function toggleRegistration(control) {
  const next = control.getAttribute('aria-pressed') !== 'true';
  control.setAttribute('aria-pressed', String(next));
  control.parentElement.querySelector('.print-marks').hidden = !next;
}

const controls = new Map([
  ['toggle-details', toggleNotes],
  ['highlight-plate', toggleHighlight],
  ['print-marks', toggleRegistration],
]);

for (const control of document.querySelectorAll('[data-control]')) {
  const invoke = controls.get(control.dataset.control);
  if (invoke) control.addEventListener('click', () => invoke(control));
}

function revealMarkedNode(mark) {
  const element = document.querySelector('[data-mark="' + CSS.escape(mark) + '"]');
  if (!element) return;
  const hiddenPanel = element.closest('[hidden]');
  if (hiddenPanel) {
    const control = document.querySelector('[aria-controls="' + CSS.escape(hiddenPanel.id) + '"]');
    if (control) control.click();
  }
  element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  element.classList.add('atlas-flash');
  window.setTimeout(() => element.classList.remove('atlas-flash'), 2400);
}

const linkedMark = new URLSearchParams(window.location.search).get('mark');
if (linkedMark) revealMarkedNode(linkedMark);
