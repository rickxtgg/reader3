// 只在本标签页暂存一次定位。地址里只附时间戳，搜索词和批注内容不写入 URL。
window.TextJump = (() => {
  const key = 'reader3_text_jump';

  function save(target) {
    sessionStorage.setItem(key, JSON.stringify(target));
  }

  function take(book, chapter) {
    const url = new URL(location.href);
    const stamp = url.searchParams.get('locate');
    if (!stamp) return;
    url.searchParams.delete('locate');
    try {
      history.replaceState(history.state, '', url);
      const data = JSON.parse(sessionStorage.getItem(key));
      if (!data || String(data.created) !== stamp || data.book !== book || data.chapter !== chapter) return;
      sessionStorage.removeItem(key);
      if (Date.now() - data.created <= 60000) return data;
    } catch {}
  }
  return { save, take };
})();
