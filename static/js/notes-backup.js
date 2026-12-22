// 只在电脑书架加载。恢复过程中只向同源书库提交文件，选中文件不会自动写入。
(() => {
  const panel = document.getElementById('notebook-panel');
  const download = document.getElementById('backup-download');
  const choose = document.getElementById('backup-choose');
  const file = document.getElementById('backup-file');
  const status = document.getElementById('backup-status');
  let busy = false, generation = 0;

  async function run(task) {
    if (busy) return;
    const ticket = generation;
    busy = download.disabled = choose.disabled = true;
    status.classList.remove('error');
    try { await task(ticket); }
    catch (err) {
      if (ticket !== generation) return;
      status.classList.add('error');
      status.textContent = err.message;
    } finally {
      busy = download.disabled = choose.disabled = false;
    }
  }

  async function request(action, body) {
    let response;
    try {
      response = await fetch('/api/annotations/' + action, body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      } : { cache: 'no-store' });
    } catch { throw new Error('无法连接书库，请稍后重试'); }
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new Error(typeof data?.detail === 'string' ? data.detail : '操作未完成，请重新选择备份');
    }
    return response;
  }

  download.onclick = () => run(async ticket => {
    status.textContent = '正在准备笔记备份…';
    const response = await request('backup');
    const data = await response.blob();
    if (ticket !== generation) return;
    const link = document.createElement('a');
    const url = URL.createObjectURL(data);
    try {
      link.href = url;
      link.download = response.headers.get('Content-Disposition')?.match(/filename="(reader3-annotations-[\d-]+\.json)"/)?.[1]
        || 'reader3-annotations.json';
      document.body.append(link);
      link.click();
      status.textContent = '已请求下载。文件含有原文摘录和个人笔记，请妥善保存。';
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  });

  choose.onclick = () => { file.value = ''; file.click(); };
  file.onchange = () => {
    const source = file.files[0];
    if (!source) return;
    return run(async ticket => {
      status.textContent = '正在核对备份…';
      const raw = await source.text();
      if (ticket !== generation) return;
      try {
        if (JSON.parse(raw)?.format !== 'reader3.annotations') throw new Error();
      } catch { throw new Error('请选择 Reader3 导出的笔记 JSON 备份'); }
      // 保留原始 JSON，由服务端拒绝重复字段，避免浏览器重编码时悄悄覆盖。
      const payload = '{"backup":' + raw;
      const plan = await (await request('restore/preview', payload + '}')).json();
      if (ticket !== generation) return;
      const summary = plan.books + ' 本书，共 ' + plan.total + ' 条记录。可恢复 ' + plan.added +
        ' 条，跳过重复 ' + plan.duplicates + ' 条、冲突 ' + plan.conflicts + ' 条。';
      status.textContent = summary;
      if (!plan.added) return;
      const ok = await Dialogs.confirm({
        title: '恢复缺失的笔记？', message: summary + '现有记录全部保留。', action: '确认恢复',
      });
      if (ticket !== generation) return;
      if (!ok) {
        status.textContent = '已取消，本次没有写入笔记。';
        return;
      }
      status.textContent = '正在恢复…';
      const body = payload + ',"token":' + JSON.stringify(plan.token) + '}';
      const result = await (await request('restore/apply', body)).json();
      if (ticket === generation) status.textContent = '已恢复 ' + result.added + ' 条记录。已移出书库的书籍重新上架后才会显示。';
      panel.dispatchEvent(new Event('restored'));
    });
  };
  panel.addEventListener('close', () => {
    generation++;
    status.textContent = '';
    file.value = '';
  });
})();
