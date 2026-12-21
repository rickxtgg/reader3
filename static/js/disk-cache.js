// 仅在电脑阅读器按需读取统计，预览与确认之间不写入设置或清理文件。
window.DiskCache = (() => {
  const el = id => document.getElementById(id);
  const group = el('disk-cache');
  const limit = el('disk-limit');
  const days = el('disk-days');
  const preview = el('disk-preview');
  const reload = el('disk-refresh');
  const status = el('disk-status');
  let busy = false;
  let loaded = false;

  function size(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB';
    return (bytes / 1024 ** 2).toFixed(2) + ' MB';
  }

  function show(data) {
    el('disk-size').textContent = size(data.total_size);
    const max = data.max_mb ? '上限 ' + data.max_mb + ' MB' : '容量不限';
    el('disk-count').textContent = data.count + ' 条音频 · ' + max;
    limit.value = data.max_mb;
    days.value = '0';
    loaded = true;
  }

  async function request(action, data) {
    const response = await fetch('/api/tts/cache/' + action, data ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    } : { cache: 'no-store' });
    const result = await response.json();
    if (response.status === 409) throw new Error('缓存或设置已变化，请重新预览');
    if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : '请检查缓存设置');
    return result;
  }

  async function run(task) {
    if (busy) return;
    busy = true;
    for (const item of [reload, limit, days, preview]) item.disabled = true;
    status.textContent = '';
    status.classList.remove('error');
    try { await task(); }
    catch (error) {
      if (!loaded) el('disk-size').textContent = '读取失败';
      status.classList.add('error');
      status.textContent = error instanceof TypeError || error instanceof SyntaxError
        ? '无法连接电脑，请稍后刷新' : error.message;
    } finally {
      busy = false;
      reload.disabled = false;
      for (const item of [limit, days, preview]) item.disabled = !loaded;
    }
  }

  function refresh() {
    if (group.open) return run(async () => show(await request('stats')));
  }

  function configure() {
    if (!limit.reportValidity()) return;
    const values = { max_mb: limit.valueAsNumber, older_days: Number(days.value) };
    return run(async () => {
      status.textContent = '正在统计将要清理的音频…';
      const plan = await request('preview', values);
      const cap = values.max_mb ? '容量上限将设为 ' + values.max_mb + ' MB。' : '电脑缓存容量将设为不限。';
      const remove = plan.remove_count > 0;
      const summary = remove ? '将删除 ' + plan.remove_count + ' 条音频，释放 ' +
        size(plan.remove_size) + '，保留 ' + size(plan.total_size - plan.remove_size) + '。' :
        '本次无需删除音频。';
      status.textContent = summary;
      const accepted = await Dialogs.confirm({
        title: remove ? '应用上限并清理电脑缓存？' : '应用电脑缓存上限？',
        message: cap + summary, action: remove ? '确认清理' : '应用上限', danger: remove,
      });
      if (!accepted) { status.textContent = '已取消，未更改设置或缓存'; return; }
      const result = await request('apply', { ...values, token: plan.token });
      show(result);
      status.textContent = remove ? '已清理 ' + result.remove_count + ' 条音频，释放 ' +
        size(result.remove_size) : '电脑缓存上限已更新';
    });
  }
  group.addEventListener('toggle', refresh);
  reload.onclick = refresh;
  preview.onclick = configure;
  return { refresh };
})();
