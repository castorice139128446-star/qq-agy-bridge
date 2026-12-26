(() => {
  const VIEWS = {
    overview: { title: '运行总览', subtitle: '实时状态、今日统计与各模块健康度' },
    persona: { title: '人设编辑', subtitle: '直接修改 data/persona.md，保存后下一轮对话热生效' },
    memory: { title: '记忆档案', subtitle: '查阅与修正好友画像，翻看私聊和群聊日记' },
    qzone: { title: '空间动态', subtitle: '每日定时说说与好友动态评论点赞状态' },
    stickers: { title: '表情包库', subtitle: '预览已收藏表情包、查看标签与清理不需要的图' },
    reminders: { title: '定时提醒', subtitle: '管理自然语言备忘录与主动新建提醒' },
    logs: { title: '运行日志', subtitle: '按级别和关键字筛选今日桥接日志（自动脱敏）' },
  };

  const state = {
    view: 'overview',
    memTab: 'users',
    users: [],
    selectedUserId: '',
    selectedUserHash: '',
    userLoadSeq: 0,
    memLoadSeq: 0,
    groups: [],
    selectedGroupId: '',
    stickers: [],
    personaSaved: '',
    personaHash: '',
    logLevel: 'all',
    logLinesRaw: [],
    logTimer: null,
    overviewTimer: null,
    toastTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child === null || child === undefined) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function toast(message, kind = '') {
    const box = $('toast');
    box.textContent = message;
    box.className = 'toast' + (kind ? ' ' + kind : '');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => box.classList.add('hidden'), 2800);
  }

  function formatTime(iso) {
    if (!iso) return '暂无';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(d);
  }

  function utf8Bytes(str) {
    return new TextEncoder().encode(str).length;
  }

  function showAuth(msg = '') {
    $('auth-gate').classList.remove('hidden');
    const err = $('auth-error');
    if (msg) { err.textContent = msg; err.classList.remove('hidden'); }
    else err.classList.add('hidden');
    $('auth-token-input').focus();
  }

  async function api(path, options = {}) {
    const res = await fetch('/api/' + path, {
      credentials: 'same-origin',
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      ...options,
    });
    if (res.status === 401) {
      showAuth();
      throw new Error('unauthorized');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.reason || data.error || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function setStatus(onebot) {
    const dot = $('status-dot');
    const label = $('status-label');
    if (onebot?.ready) {
      dot.className = 'status-dot ok';
      label.textContent = 'QQ 已连接 · 在线';
    } else if (onebot?.state === 'connected' && onebot?.online === false) {
      dot.className = 'status-dot err';
      label.textContent = 'QQ 客户端离线';
    } else if (onebot?.state === 'connected') {
      dot.className = 'status-dot warn';
      label.textContent = '连接就绪中…';
    } else {
      dot.className = 'status-dot err';
      label.textContent = 'OneBot 未连接';
    }
  }

  // ---------- Overview ----------
  async function loadOverview() {
    const data = await api('overview');
    const { bot, health, today, qzoneToday } = data;
    $('bot-name').textContent = bot.name || '吉米奈';
    $('bot-self-id').textContent = bot.selfId ? 'QQ ' + bot.selfId : '本地控制台';
    setStatus(health.onebot);
    $('last-refresh').textContent = '刷新于 ' + formatTime(new Date().toISOString());

    const cards = $('overview-cards');
    cards.replaceChildren(
      statCard('QQ 状态', health.onebot.online === true ? '在线' : health.onebot.online === false ? '离线' : '连接中',
        health.onebot.offlineSince ? '掉线于 ' + formatTime(health.onebot.offlineSince) : '重连次数 ' + (health.onebot.reconnects ?? 0),
        health.onebot.ready ? 'ok' : health.onebot.online === false ? 'err' : 'warn'),
      statCard('今日消息', `${today.received ?? 0} 收 / ${today.sent ?? 0} 发`,
        `绘图 ${today.drawings ?? 0} 张 · 传文件 ${today.files ?? 0} 次`),
      statCard('记忆与表情', `${health.memoryFiles ?? 0} 份 / ${health.stickers ?? 0} 图`,
        `会话轮换 ${health.rotations ?? 0} 次`),
      statCard('待触发提醒', String(health.reminders?.pending ?? 0),
        health.reminders?.nextDueAt ? '最近 ' + formatTime(health.reminders.nextDueAt) : '暂无待触发提醒')
    );

    const qzMap = { posted: '已发布', idle: '待发布', pending: '发布中', disabled: '未开启' };
    const dailyLabel = qzMap[health.qzoneDaily?.status] || '异常';
    const qzEl = $('overview-qzone');
    qzEl.replaceChildren(
      kvRow('今日空间状态', dailyLabel + (qzoneToday?.content ? ' · ' + Array.from(qzoneToday.content).slice(0, 36).join('') : '')),
      kvRow('空间巡检统计', `回复 ${health.qzoneComments?.replied ?? 0} · 点赞 ${health.qzoneComments?.liked ?? 0} · 跳过 ${health.qzoneComments?.skipped ?? 0} · 失败 ${health.qzoneComments?.failed ?? 0}`),
      kvRow('上次巡检成功', formatTime(health.qzoneComments?.lastSuccessAt)),
      kvRow('群聊主动巡视', `检查 ${health.groupProactive?.checked ?? 0} · 已发 ${health.groupProactive?.sent ?? 0} · 静默 ${health.groupProactive?.skipped ?? 0}`)
    );

    const catchup = health.privateCatchup || {};
    const catchupText = catchup.enabled === false || catchup.state === 'disabled'
      ? '已关闭（服务器常驻模式）'
      : `已检查 ${catchup.checked ?? 0} 人 · 发现 ${catchup.messages ?? 0} 条`;
    const reminderNote = health.reminders?.paused ? '（写入异常已暂停投递）' : '';
    const modEl = $('overview-modules');
    modEl.replaceChildren(
      kvRow('agy 只读权限预热', health.brain?.policyReady ? '已确认安全钩子' : (health.brain?.lastPolicyError || '等待首次校验')),
      kvRow('私聊离线补回', catchupText),
      kvRow('发送队列', `成功 ${health.sends?.sent ?? 0} · 去重 ${health.sends?.deduplicated ?? 0} · 限流 ${health.sends?.rateLimited ?? 0} · 失败 ${health.sends?.failed ?? 0}${reminderNote}`),
      kvRow('后台绘图 / 传文件', `绘图队列 ${health.imageGen?.queued ?? 0} · 文件队列 ${health.fileTransfer?.queued ?? 0}`)
    );

    const rows = [
      ...Object.entries(health.groups || {}).map(([id, info]) => ({ type: '群聊', id, ...info })),
      ...Object.entries(health.privateChats || {}).map(([id, info]) => ({ type: '私聊', id, ...info })),
    ].sort((a, b) => (b.messages || 0) - (a.messages || 0));

    $('overview-sessions-count').textContent = rows.length + ' 个会话';
    const tbody = $('overview-sessions-body');
    if (!rows.length) {
      tbody.replaceChildren(el('tr', {}, [el('td', { colspan: 6, class: 'muted', text: '暂无聊天会话记录' })]));
    } else {
      tbody.replaceChildren(...rows.map((r) => el('tr', {}, [
        el('td', {}, [el('span', { class: 'badge ' + (r.type === '群聊' ? 'accent' : ''), text: r.type })]),
        el('td', { style: 'font-family:var(--font-mono)', text: r.id }),
        el('td', { text: String(r.messages ?? 0) }),
        el('td', { text: String(r.recalled ?? 0) }),
        el('td', { text: String(r.rotations ?? 0) }),
        el('td', { text: String(r.memoryFiles ?? 0) }),
      ])));
    }
  }

  function statCard(label, value, sub, tone = '') {
    return el('div', { class: 'stat-card' + (tone ? ' ' + tone : '') }, [
      el('div', { class: 'stat-label', text: label }),
      el('div', { class: 'stat-value', text: value }),
      el('div', { class: 'stat-sub', text: sub }),
    ]);
  }

  function kvRow(k, v) {
    return el('div', { class: 'kv-row' }, [
      el('span', { class: 'kv-key', text: k }),
      el('span', { class: 'kv-val', text: v }),
    ]);
  }

  // ---------- Persona ----------
  function updatePersonaCount() {
    const len = Array.from($('persona-editor').value).length;
    const badge = $('persona-count');
    badge.textContent = `${len} / 4000 字`;
    badge.className = 'badge' + (len > 4000 ? ' warn' : ' ok');
    $('persona-warn').classList.toggle('hidden', len <= 4000);
  }

  async function loadPersona() {
    const data = await api('persona');
    state.personaSaved = data.text || '';
    state.personaHash = data.hash || '';
    $('persona-editor').value = state.personaSaved;
    $('persona-hash').textContent = 'hash: ' + (data.hash || '-');
    $('persona-updated').textContent = '上次更新：' + formatTime(data.updatedAt);
    updatePersonaCount();
  }

  async function savePersona() {
    const text = $('persona-editor').value;
    if (!text.trim()) return toast('人设内容不能为空', 'err');
    const btn = $('persona-save-btn');
    btn.disabled = true;
    try {
      const payload = state.personaHash ? { text, expectedHash: state.personaHash } : { text };
      const res = await api('persona', { method: 'PUT', body: JSON.stringify(payload) });
      state.personaSaved = text;
      state.personaHash = res.hash || '';
      $('persona-hash').textContent = 'hash: ' + (res.hash || '-');
      $('persona-updated').textContent = '上次更新：' + formatTime(res.updatedAt);
      toast('人设已保存，下轮对话自动生效', 'ok');
    } catch (err) {
      if (err.status === 409) toast('人设已在外部更新，请先点右上角刷新再保存', 'err');
      else toast('保存失败：' + err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- Memory ----------
  async function loadMemory() {
    const tab = state.memTab;
    const seq = ++state.memLoadSeq;
    if (tab === 'users') {
      const { users } = await api('memory/users');
      if (seq !== state.memLoadSeq || state.memTab !== 'users') return;
      state.users = (users || []).sort((a, b) => (b.lineCount - a.lineCount) || a.id.localeCompare(b.id));
      renderUserList();
      if (state.selectedUserId && state.users.some((u) => u.id === state.selectedUserId)) {
        await selectUser(state.selectedUserId);
      } else if (state.users.length) {
        await selectUser(state.users[0].id);
      } else {
        state.selectedUserId = '';
        state.selectedUserHash = '';
        $('mem-user-detail').classList.add('hidden');
        $('mem-user-empty').classList.remove('hidden');
      }
    } else {
      const { groups } = await api('memory/groups');
      if (seq !== state.memLoadSeq || state.memTab !== 'groups') return;
      state.groups = (groups || []).sort((a, b) => (b.messages - a.messages) || a.id.localeCompare(b.id));
      renderGroupList();
      if (state.selectedGroupId && state.groups.some((g) => g.id === state.selectedGroupId)) {
        renderGroupDetail(state.selectedGroupId);
      } else if (state.groups.length) {
        renderGroupDetail(state.groups[0].id);
      } else {
        $('mem-group-detail').classList.add('hidden');
        $('mem-group-empty').classList.remove('hidden');
      }
    }
  }

  function renderUserList() {
    const q = $('mem-user-search').value.trim().toLowerCase();
    const list = state.users.filter((u) => !q || u.id.includes(q) || (u.nick || '').toLowerCase().includes(q));
    $('mem-users-count').textContent = list.length + ' 人';
    const box = $('mem-user-list');
    if (!list.length) {
      box.replaceChildren(el('div', { class: 'empty-state', text: '没有匹配的用户' }));
      return;
    }
    box.replaceChildren(...list.map((u) => el('button', {
      type: 'button',
      class: 'entity-item' + (u.id === state.selectedUserId ? ' active' : ''),
      onclick: () => void selectUser(u.id),
    }, [
      el('div', { class: 'entity-head' }, [
        el('span', { class: 'entity-name', text: u.nick || '未知昵称' }),
        el('span', { class: 'badge', text: u.lineCount + ' 条' }),
      ]),
      el('div', { class: 'entity-meta', text: u.id + (u.hasPrivateDiary ? ' · 有私聊日记' : '') }),
    ])));
  }

  function updateProfileBytes() {
    const bytes = utf8Bytes($('mem-profile-editor').value);
    const badge = $('mem-profile-bytes');
    badge.textContent = `${bytes} / 16000 B`;
    badge.className = 'badge' + (bytes > 16000 ? ' err' : '');
  }

  async function selectUser(id) {
    state.selectedUserId = id;
    state.loadedUserId = '';
    state.selectedUserHash = '';
    state.userLoading = true;
    const seq = ++state.userLoadSeq;
    const btn = $('mem-profile-save-btn');
    const editor = $('mem-profile-editor');
    if (btn) btn.disabled = true;
    if (editor) editor.disabled = true;
    renderUserList();
    try {
      const detail = await api('memory/users/' + encodeURIComponent(id));
      if (seq !== state.userLoadSeq || state.selectedUserId !== id) return;
      state.loadedUserId = id;
      state.selectedUserHash = detail.hash || '';
      state.userLoading = false;
      $('mem-user-empty').classList.add('hidden');
      $('mem-user-detail').classList.remove('hidden');
      $('mem-user-title').textContent = (detail.nick || '未知昵称') + '（' + detail.id + '）';
      $('mem-user-sub').textContent = `有效画像 ${detail.profileLines?.length ?? 0} 条 · 私聊日记 ${detail.privateDiaries?.length ?? 0} 天`;
      editor.value = detail.rawProfile || '';
      editor.disabled = false;
      btn.disabled = false;
      updateProfileBytes();

      const diaries = $('mem-user-diaries');
      if (!detail.privateDiaries?.length) {
        diaries.replaceChildren(el('div', { class: 'muted tiny', text: '暂无私聊日记' }));
      } else {
        diaries.replaceChildren(...detail.privateDiaries.map((d) => el('div', { class: 'diary-card' }, [
          el('div', { class: 'diary-date', text: d.date }),
          el('ul', { class: 'bullet-list' }, d.lines.length
            ? d.lines.map((line) => el('li', { text: line }))
            : [el('li', { class: 'muted', text: '（当日无可见记录）' })]),
        ])));
      }
    } catch (err) {
      if (seq === state.userLoadSeq && state.selectedUserId === id) {
        state.userLoading = false;
        toast('加载用户画像失败：' + err.message, 'err');
      }
    }
  }

  async function saveUserProfile() {
    const id = state.selectedUserId;
    if (!id || state.userLoading || state.loadedUserId !== id) return;
    const expectedHash = state.selectedUserHash;
    const content = $('mem-profile-editor').value;
    if (utf8Bytes(content) > 16000) return toast('画像超出 16000 字节上限', 'err');
    const btn = $('mem-profile-save-btn');
    btn.disabled = true;
    try {
      const payload = { content, expectedHash };
      const res = await api('memory/users/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify(payload) });
      if (state.selectedUserId === id && state.loadedUserId === id && res?.hash !== undefined) state.selectedUserHash = res.hash;
      toast('用户画像已保存', 'ok');
      await loadMemory();
    } catch (err) {
      if (err.status === 409) toast('该画像已被后台摘要更新，请先刷新后再保存', 'err');
      else toast('保存失败：' + err.message, 'err');
    } finally {
      if (!state.userLoading && state.loadedUserId === state.selectedUserId) btn.disabled = false;
    }
  }

  function renderGroupList() {
    const q = $('mem-group-search').value.trim().toLowerCase();
    const list = state.groups.filter((g) => !q || g.id.includes(q));
    $('mem-groups-count').textContent = list.length + ' 个群';
    const box = $('mem-group-list');
    if (!list.length) {
      box.replaceChildren(el('div', { class: 'empty-state', text: '暂无群聊记录' }));
      return;
    }
    box.replaceChildren(...list.map((g) => el('button', {
      type: 'button',
      class: 'entity-item' + (g.id === state.selectedGroupId ? ' active' : ''),
      onclick: () => renderGroupDetail(g.id),
    }, [
      el('div', { class: 'entity-head' }, [
        el('span', { class: 'entity-name', text: '群 ' + g.id }),
        el('span', { class: 'badge', text: g.messages + ' 条' }),
      ]),
      el('div', { class: 'entity-meta', text: `画像 ${g.profileLines.length} 条 · 轮换 ${g.rotations} 次` }),
    ])));
  }

  function renderGroupDetail(id) {
    state.selectedGroupId = id;
    renderGroupList();
    const g = state.groups.find((item) => item.id === id);
    if (!g) return;
    $('mem-group-empty').classList.add('hidden');
    $('mem-group-detail').classList.remove('hidden');
    $('mem-group-title').textContent = '群聊 ' + g.id;
    $('mem-group-sub').textContent = `累计消息 ${g.messages} 条 · 会话轮换 ${g.rotations} 次`;

    const prof = $('mem-group-profile');
    prof.replaceChildren(...(g.profileLines.length
      ? g.profileLines.map((line) => el('li', { text: line }))
      : [el('li', { class: 'muted', text: '暂无群画像' })]));

    const diaries = $('mem-group-diaries');
    if (!g.recentDiaries?.length) {
      diaries.replaceChildren(el('div', { class: 'muted tiny', text: '暂无群聊日记' }));
    } else {
      diaries.replaceChildren(...g.recentDiaries.map((d) => el('div', { class: 'diary-card' }, [
        el('div', { class: 'diary-date', text: d.date }),
        el('ul', { class: 'bullet-list' }, d.lines.length
          ? d.lines.map((line) => el('li', { text: line }))
          : [el('li', { class: 'muted', text: '（当日无可见记录）' })]),
      ])));
    }
  }

  // ---------- Qzone ----------
  async function loadQzone() {
    const { daily, comments, recentPosts } = await api('qzone');
    const qzMap = { posted: '今日已发', idle: '今日待发', pending: '发布中', disabled: '未开启' };
    $('qzone-stats').replaceChildren(
      statCard('每日说说', qzMap[daily?.status] || '异常',
        daily?.lastError ? '最近错误：' + daily.lastError : ((daily?.lastPostedAt || daily?.lastSuccessAt) ? '上次成功 ' + formatTime(daily.lastPostedAt || daily.lastSuccessAt) : '正常运行中'),
        daily?.status === 'posted' ? 'ok' : daily?.lastError ? 'err' : ''),
      statCard('空间巡检回复', String(comments?.replied ?? 0), `跳过 ${comments?.skipped ?? 0} · 失败 ${comments?.failed ?? 0}`),
      statCard('好友动态点赞', String(comments?.liked ?? 0), '上次成功 ' + formatTime(comments?.lastSuccessAt))
    );

    const posts = recentPosts || [];
    $('qzone-posts-count').textContent = posts.length + ' 条';
    const list = $('qzone-posts-list');
    if (!posts.length) {
      list.replaceChildren(el('div', { class: 'empty-state', text: '暂无空间发布记录' }));
      return;
    }
    list.replaceChildren(...posts.map((p) => {
      const tone = p.status === 'posted' ? 'ok' : p.status === 'failed' ? 'err' : 'warn';
      const label = p.status === 'posted' ? '已发布' : p.status === 'failed' ? '失败' : (p.status || '未知');
      return el('div', { class: 'post-card' }, [
        el('div', { class: 'post-head' }, [
          el('strong', { style: 'font-family:var(--font-mono)', text: p.date }),
          el('span', { class: 'badge ' + tone, text: label }),
        ]),
        el('div', { class: 'post-body', text: p.content || (p.error ? '错误：' + p.error : '（无正文记录）') }),
        p.ts ? el('div', { class: 'tiny muted', text: '时间：' + formatTime(new Date(p.ts).toISOString()) }) : null,
      ]);
    }));
  }

  // ---------- Stickers ----------
  async function loadStickers() {
    const data = await api('stickers');
    state.stickers = data.stickers || [];
    $('stickers-count').textContent = `${data.count ?? 0} / ${data.maxCount ?? 300}`;
    renderStickers();
  }

  function renderStickers() {
    const q = $('sticker-search').value.trim().toLowerCase();
    const list = state.stickers.filter((s) => !q
      || (s.desc || '').toLowerCase().includes(q)
      || (s.id || '').toLowerCase().includes(q)
      || (s.source || '').toLowerCase().includes(q)
      || (s.tags || []).some((t) => t.toLowerCase().includes(q)));
    const grid = $('stickers-grid');
    if (!list.length) {
      grid.replaceChildren(el('div', { class: 'empty-state', text: state.stickers.length ? '没有匹配的表情包' : '还没有收藏表情包' }));
      return;
    }
    grid.replaceChildren(...list.map((s) => el('div', { class: 'sticker-card' }, [
      el('div', { class: 'sticker-thumb' }, [
        el('img', { src: s.imageUrl, alt: s.desc || s.id, loading: 'lazy' }),
      ]),
      el('div', { class: 'sticker-body' }, [
        el('div', { class: 'sticker-desc', text: s.desc || s.id }),
        el('div', { class: 'tag-row' }, [
          ...(s.tags || []).map((tag) => el('span', { class: 'tag', text: tag })),
          s.protected ? el('span', { class: 'tag', text: '保护' }) : null,
        ]),
        el('div', { class: 'sticker-foot' }, [
          el('span', { class: 'tiny muted', text: `用过 ${s.useCount ?? 0} 次` }),
          el('button', {
            type: 'button',
            class: 'btn btn-danger btn-sm',
            text: '删除',
            onclick: () => void deleteSticker(s),
          }),
        ]),
      ]),
    ])));
  }

  async function deleteSticker(s) {
    if (!window.confirm(`确定删除表情包「${s.desc || s.id}」吗？`)) return;
    try {
      const res = await api('stickers/' + encodeURIComponent(s.id), { method: 'DELETE' });
      if (!res.ok) return toast('当前表情正在发送中或不存在，暂无法删除', 'err');
      toast('已删除表情包', 'ok');
      await loadStickers();
    } catch (err) {
      toast('删除失败：' + err.message, 'err');
    }
  }

  // ---------- Reminders ----------
  function syncReminderScope() {
    const isGroup = $('rem-scope').value === 'group';
    $('rem-group-row').classList.toggle('hidden', !isGroup);
    $('rem-group-id').required = isGroup;
  }

  async function loadReminders() {
    const data = await api('reminders');
    const pending = data.pending || [];
    $('reminders-count').textContent = pending.length + ' 条';
    const box = $('reminders-list');
    if (!pending.length) {
      box.replaceChildren(el('div', { class: 'empty-state', text: '当前没有待触发的提醒' }));
      return;
    }
    box.replaceChildren(...pending.map((r) => el('div', { class: 'reminder-item' }, [
      el('div', { class: 'reminder-main' }, [
        el('div', { class: 'reminder-text', text: r.text }),
        el('div', { class: 'tiny muted', text: `${r.dueDisplay || formatTime(new Date(r.dueAt).toISOString())} · ${r.scope === 'group' ? '群 ' + r.chatKey.slice(6) : '私聊'} · 对象 ${r.userName || r.userId} (${r.userId})` }),
      ]),
      el('button', {
        type: 'button',
        class: 'btn btn-danger btn-sm',
        text: '取消',
        onclick: () => void deleteReminder(r.id),
      }),
    ])));
  }

  async function createReminder(event) {
    event.preventDefault();
    const scope = $('rem-scope').value;
    const groupId = $('rem-group-id').value.trim();
    const userId = $('rem-user-id').value.trim();
    const due = $('rem-due').value.trim();
    const text = $('rem-text').value.trim();
    const chatKey = scope === 'group' ? 'group:' + groupId : 'private:' + userId;
    try {
      const res = await api('reminders', {
        method: 'POST',
        body: JSON.stringify({ chatKey, userId, text, due }),
      });
      if (!res.ok) return toast('创建失败：' + (res.reason || '请检查参数'), 'err');
      $('rem-text').value = '';
      toast('提醒已添加', 'ok');
      await loadReminders();
    } catch (err) {
      toast('添加失败：' + err.message, 'err');
    }
  }

  async function deleteReminder(id) {
    try {
      const res = await api('reminders/' + encodeURIComponent(id), { method: 'DELETE' });
      if (res.ok) toast('已取消提醒', 'ok');
      await loadReminders();
    } catch (err) {
      toast('取消失败：' + err.message, 'err');
    }
  }

  // ---------- Logs ----------
  async function loadLogs() {
    const lines = $('log-lines-select').value;
    const data = await api(`logs?lines=${encodeURIComponent(lines)}&level=${encodeURIComponent(state.logLevel)}`);
    $('logs-file').textContent = data.file || '暂无日志文件';
    state.logLinesRaw = data.lines || [];
    renderLogs();
  }

  function renderLogs() {
    const q = $('log-filter').value.trim().toLowerCase();
    const filtered = state.logLinesRaw.filter((line) => !q || line.toLowerCase().includes(q));
    const viewer = $('log-viewer');
    if (!filtered.length) {
      viewer.replaceChildren(el('div', { class: 'muted', text: '没有符合条件的日志' }));
      return;
    }
    viewer.replaceChildren(...filtered.map((line) => {
      const cls = /\[ERROR\]/u.test(line) ? 'log-line error' : /\[WARN\]/u.test(line) ? 'log-line warn' : 'log-line';
      return el('div', { class: cls, text: line });
    }));
    viewer.scrollTop = viewer.scrollHeight;
  }

  // ---------- Navigation ----------
  async function refreshCurrent() {
    try {
      if (state.view === 'overview') await loadOverview();
      else if (state.view === 'persona') await loadPersona();
      else if (state.view === 'memory') await loadMemory();
      else if (state.view === 'qzone') await loadQzone();
      else if (state.view === 'stickers') await loadStickers();
      else if (state.view === 'reminders') await loadReminders();
      else if (state.view === 'logs') await loadLogs();
    } catch (err) {
      if (err.message !== 'unauthorized') toast('加载失败：' + err.message, 'err');
    }
  }

  function switchView(name) {
    if (!VIEWS[name]) return;
    state.view = name;
    document.querySelectorAll('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === name));
    document.querySelectorAll('.view').forEach((sec) => sec.classList.toggle('active', sec.id === 'view-' + name));
    $('view-title').textContent = VIEWS[name].title;
    $('view-subtitle').textContent = VIEWS[name].subtitle;
    void refreshCurrent();
  }

  function bindEvents() {
    $('nav-list').addEventListener('click', (e) => {
      const btn = e.target.closest('.nav-item');
      if (btn) switchView(btn.dataset.view);
    });
    document.querySelectorAll('[data-jump]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.jump));
    });
    $('refresh-btn').addEventListener('click', () => void refreshCurrent());

    $('auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = $('auth-token-input').value.trim();
      if (!val) return;
      try {
        const probe = await fetch('/api/overview', { headers: { 'X-WebUI-Token': val } });
        if (!probe.ok) return showAuth('密钥无效，请核对 data/webui.token');
        window.location.assign('/?token=' + encodeURIComponent(val));
      } catch {
        showAuth('无法连接到本地桥接服务');
      }
    });

    $('persona-editor').addEventListener('input', updatePersonaCount);
    $('persona-reset-btn').addEventListener('click', () => {
      $('persona-editor').value = state.personaSaved;
      updatePersonaCount();
      toast('已还原未保存的修改');
    });
    $('persona-save-btn').addEventListener('click', () => void savePersona());

    document.querySelectorAll('[data-memtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.memTab = btn.dataset.memtab;
        document.querySelectorAll('[data-memtab]').forEach((b) => b.classList.toggle('active', b === btn));
        $('memory-users-pane').classList.toggle('hidden', state.memTab !== 'users');
        $('memory-groups-pane').classList.toggle('hidden', state.memTab !== 'groups');
        void loadMemory();
      });
    });
    $('mem-user-search').addEventListener('input', renderUserList);
    $('mem-group-search').addEventListener('input', renderGroupList);
    $('mem-profile-editor').addEventListener('input', updateProfileBytes);
    $('mem-profile-save-btn').addEventListener('click', () => void saveUserProfile());

    $('sticker-search').addEventListener('input', renderStickers);

    $('rem-scope').addEventListener('change', syncReminderScope);
    document.querySelectorAll('.chip[data-due]').forEach((chip) => {
      chip.addEventListener('click', () => { $('rem-due').value = chip.dataset.due; });
    });
    $('reminder-form').addEventListener('submit', (e) => void createReminder(e));

    $('log-level-group').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg');
      if (!btn) return;
      state.logLevel = btn.dataset.level;
      $('log-level-group').querySelectorAll('.seg').forEach((b) => b.classList.toggle('active', b === btn));
      void loadLogs();
    });
    $('log-lines-select').addEventListener('change', () => void loadLogs());
    $('log-filter').addEventListener('input', renderLogs);
    $('log-auto-refresh').addEventListener('change', (e) => {
      clearInterval(state.logTimer);
      if (e.target.checked) {
        state.logTimer = setInterval(() => { if (state.view === 'logs') void loadLogs(); }, 5000);
      }
    });
  }

  syncReminderScope();
  bindEvents();
  void loadOverview();
  state.overviewTimer = setInterval(() => {
    if (document.visibilityState === 'visible') {
      api('overview').then(({ health }) => setStatus(health.onebot)).catch(() => {});
    }
  }, 15000);
})();
