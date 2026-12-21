// 书库和阅读页共用。每次只接受最上层窗口的一次操作，取消不产生副作用。
window.Dialogs = (() => {
  let active = false;

  async function open({ title, message, action = '确定', danger = false, label, value = '', choices, digits }) {
    if (active) return null;
    const dialog = document.createElement('dialog');
    dialog.className = 'reader-dialog';
    dialog.setAttribute('aria-label', title);
    dialog.innerHTML = `
      <form method="dialog">
        <h2></h2>
        <p></p>
        <div class="dialog-actions">
          <button type="button">取消</button>
          <button type="submit" value="accept"></button>
        </div>
      </form>`;
    const form = dialog.querySelector('form');
    const actions = dialog.querySelector('.dialog-actions');
    const cancel = dialog.querySelector('button[type="button"]');
    const submit = dialog.querySelector('button[type="submit"]');
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('p').textContent = message || '';
    submit.textContent = action;
    if (danger) submit.className = 'dialog-danger';
    cancel.addEventListener('click', () => dialog.close());

    let field;
    if (label) {
      const wrapper = document.createElement('label');
      wrapper.textContent = label;
      field = document.createElement(choices ? 'select' : 'input');
      if (choices) {
        for (const item of choices) field.add(new Option(item, item));
      } else {
        field.autocomplete = digits ? 'one-time-code' : 'off';
        if (digits) {
          field.inputMode = 'numeric';
          field.pattern = '[0-9]{' + digits + '}';
          field.maxLength = digits;
        }
        field.spellcheck = false;
      }
      field.value = value;
      field.required = true;
      field.autofocus = true;
      const validate = () => { submit.disabled = !field.value.trim(); };
      field.addEventListener('input', validate);
      validate();
      wrapper.append(field);
      form.insertBefore(wrapper, actions);
    } else {
      cancel.autofocus = true;
    }

    active = true;
    document.body.append(dialog);
    try {
      const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
      dialog.showModal();
      if (field && !choices) field.select();
      await closed;
      if (dialog.returnValue !== 'accept') return null;
      return field ? field.value : true;
    } finally {
      dialog.remove();
      active = false;
    }
  }

  return {
    confirm: async options => (await open(options)) === true,
    prompt: options => open({ label: '请输入', ...options }),
  };
})();
