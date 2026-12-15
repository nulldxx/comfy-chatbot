// The pre-run dialog shown over a piece of media: a prompt, one slider, OK/Cancel.

function el(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// Builds the dialog inside `wrap`. Resolves with {prompt, value} when OK'd and rejects
// (with no reason) when cancelled. `format` renders the slider's value beside it.
// `extraAction` ({label, title}) adds a third button; clicking it resolves with
// `extra: true` so the caller can hand the prompt and value to another screen.
function showPromptDialog(wrap, { title, prompt, label, min, max, step, value, format, extraAction = null }) {
  return new Promise((resolve, reject) => {
    const overlay = el('div', 'img-i2i-dialog');
    const card = el('div', 'img-i2i-dialog-card');

    const promptEl = el('textarea', 'img-i2i-dialog-prompt');
    promptEl.value = prompt;

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'img-i2i-dialog-slider';
    slider.min = min; slider.max = max; slider.step = step;
    slider.value = String(value);

    const shown = el('span', 'img-i2i-dialog-denoise-val', format(value));
    slider.addEventListener('input', () => { shown.textContent = format(slider.value); });

    const row = el('div', 'img-i2i-dialog-denoise-row');
    row.append(slider, shown);

    const dismiss = () => overlay.remove();
    const cancel = () => { dismiss(); reject(); };
    const accept = extra => {
      dismiss();
      resolve({ prompt: promptEl.value.trim(), value: Number(slider.value), ...(extra ? { extra } : {}) });
    };
    const button = (className, text, onClick) => {
      const btn = el('button', className, text);
      btn.type = 'button';
      btn.addEventListener('click', onClick);
      return btn;
    };

    const actions = el('div', 'img-i2i-dialog-actions');
    if (extraAction) {
      const extraBtn = button('img-i2i-dialog-btn img-i2i-dialog-btn-extra', extraAction.label, () => accept(true));
      if (extraAction.title) extraBtn.title = extraAction.title;
      actions.append(extraBtn);
    }
    actions.append(
      button('img-i2i-dialog-btn img-i2i-dialog-cancel', 'Cancel', cancel),
      button('img-i2i-dialog-btn img-i2i-dialog-btn-ok', 'OK', () => accept(false)),
    );
    promptEl.addEventListener('keydown', e => { if (e.key === 'Escape') cancel(); });

    card.append(
      el('div', 'img-i2i-dialog-title', title),
      el('label', 'img-i2i-dialog-label', 'Prompt'), promptEl,
      el('label', 'img-i2i-dialog-label', label), row,
      actions,
    );
    overlay.appendChild(card);
    wrap.appendChild(overlay);

    promptEl.focus();
    promptEl.setSelectionRange(promptEl.value.length, promptEl.value.length);
  });
}

// Image2image, face-detail, upscale, re-inpaint: prompt + denoise.
export function showI2IDialog(wrap, defaultPrompt, defaultDenoise, titleText = 'Image to image', { extraAction = null } = {}) {
  return showPromptDialog(wrap, {
    title: titleText, prompt: defaultPrompt, extraAction,
    label: 'Denoise', min: '0', max: '1', step: '0.01', value: defaultDenoise,
    format: v => Number(v).toFixed(2),
  }).then(({ value, ...rest }) => ({ ...rest, denoise: value }));
}

// Regenerate: prompt + steps.
export function showRegenDialog(wrap, defaultPrompt, defaultSteps) {
  return showPromptDialog(wrap, {
    title: 'Regenerate', prompt: defaultPrompt,
    label: 'Steps', min: '1', max: '150', step: '1', value: defaultSteps,
    format: String,
  }).then(({ value, ...rest }) => ({ ...rest, steps: value }));
}
