const leaderboard = document.getElementById('leaderboard');
const loginWrap = document.getElementById('admin-login-wrap');
const dashboard = document.getElementById('prep-dashboard');
const loginForm = document.getElementById('admin-login-form');
const loginMessage = document.getElementById('admin-login-message');
const rosterForm = document.getElementById('roster-form');
const rosterMessage = document.getElementById('roster-message');
const rosterList = document.getElementById('roster-list');
const sessionStatus = document.getElementById('session-status');
const startButton = document.getElementById('start-session-button');
const endButton = document.getElementById('end-session-button');

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: { ...(options.headers || {}), ...(options.body ? { 'Content-Type': 'application/json' } : {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'حدث خطأ في الاتصال.');
  return data;
}

async function loadLeaderboard() {
  try {
    const data = await api('/api/leaderboard');
    document.getElementById('total-members').textContent = Number(data.totals.members).toLocaleString('ar-SA');
    document.getElementById('total-attendances').textContent = Number(data.totals.attendances).toLocaleString('ar-SA');
    document.getElementById('total-points').textContent = Number(data.totals.points).toLocaleString('ar-SA');
    if (!data.members.length) {
      leaderboard.innerHTML = '<tr><td colspan="4" class="empty">لا توجد أسماء مسجلة حتى الآن.</td></tr>';
      return;
    }
    leaderboard.innerHTML = data.members.map((member, index) => `
      <tr><td>${index + 1}</td><td><div class="member-cell"><img class="member-avatar" src="${member.avatar_url ? escapeHtml(member.avatar_url) : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(member.discord_id) >> 22n) % 6n)}.png`}" alt="" loading="lazy" onerror="this.onerror=null;this.src='https://cdn.discordapp.com/embed/avatars/0.png'"><div class="member-details"><span class="member-name">${escapeHtml(member.display_name)}</span><span class="discord-id">${escapeHtml(member.discord_id)}</span></div></div></td>
      <td>${Number(member.attendance_count).toLocaleString('ar-SA')}</td><td>${Number(member.points).toLocaleString('ar-SA')}</td></tr>
    `).join('');
  } catch {
    leaderboard.innerHTML = '<tr><td colspan="4" class="empty">تعذر الاتصال بالخادم.</td></tr>';
  }
}

function showDashboard(authenticated) {
  loginWrap.hidden = authenticated;
  dashboard.hidden = !authenticated;
}

async function loadPrepState() {
  const data = await api('/api/prep/state');
  const active = data.session;
  sessionStatus.textContent = active ? `جلسة نشطة: ${active.title}` : 'لا توجد جلسة نشطة';
  startButton.hidden = Boolean(active);
  endButton.hidden = !active;
  document.getElementById('roster-count').textContent = `${data.people.length.toLocaleString('ar-SA')} عضو`;

  if (!data.people.length) {
    rosterList.innerHTML = '<div class="empty">أضف الأعضاء إلى القائمة للبدء.</div>';
    return;
  }

  rosterList.innerHTML = data.people.map(person => `
    <div class="roster-person">
      <div class="roster-person-info">
        <strong>${escapeHtml(person.display_name)}</strong>
        <span>${escapeHtml(person.discord_id)}</span>
      </div>
      <div class="roster-person-actions">
        ${person.attended
          ? '<span class="attended-label">تم التحضير ✓</span>'
          : `<button type="button" class="mark-button" data-attend="${escapeHtml(person.discord_id)}" ${!active ? 'disabled' : ''}>تحضير +1</button>`}
        <button type="button" class="remove-button" data-remove="${escapeHtml(person.discord_id)}" aria-label="حذف العضو">×</button>
      </div>
    </div>
  `).join('');
}

async function checkAdmin() {
  try {
    const status = await api('/api/admin/status');
    showDashboard(status.authenticated);
    if (status.authenticated) await loadPrepState();
  } catch {
    showDashboard(false);
  }
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = document.getElementById('admin-login-button');
  button.disabled = true;
  loginMessage.className = 'message';
  loginMessage.textContent = 'جارٍ التحقق...';
  try {
    await api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password: document.getElementById('admin-password').value })
    });
    document.getElementById('admin-password').value = '';
    loginMessage.textContent = '';
    showDashboard(true);
    await loadPrepState();
  } catch (error) {
    loginMessage.className = 'message error';
    loginMessage.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

rosterForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = document.getElementById('add-person-button');
  button.disabled = true;
  rosterMessage.className = 'message';
  rosterMessage.textContent = 'جارٍ إضافة العضو...';
  try {
    await api('/api/prep/people', {
      method: 'POST',
      body: JSON.stringify({
        displayName: document.getElementById('roster-name').value,
        discordId: document.getElementById('roster-id').value.trim()
      })
    });
    document.getElementById('roster-name').value = '';
    document.getElementById('roster-id').value = '';
    rosterMessage.className = 'message success';
    rosterMessage.textContent = 'تمت إضافة العضو إلى القائمة.';
    await loadPrepState();
  } catch (error) {
    rosterMessage.className = 'message error';
    rosterMessage.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

startButton.addEventListener('click', async () => {
  startButton.disabled = true;
  try {
    await api('/api/prep/session/start', {
      method: 'POST',
      body: JSON.stringify({ title: 'جلسة بث' })
    });
    await loadPrepState();
  } catch (error) {
    alert(error.message);
  } finally {
    startButton.disabled = false;
  }
});

endButton.addEventListener('click', async () => {
  if (!confirm('هل تريد إنهاء جلسة البث الحالية؟')) return;
  endButton.disabled = true;
  try {
    await api('/api/prep/session/end', { method: 'POST', body: JSON.stringify({}) });
    await loadPrepState();
    await loadLeaderboard();
  } catch (error) {
    alert(error.message);
  } finally {
    endButton.disabled = false;
  }
});

rosterList.addEventListener('click', async (event) => {
  const attendButton = event.target.closest('[data-attend]');
  const removeButton = event.target.closest('[data-remove]');
  if (attendButton) {
    const id = attendButton.dataset.attend;
    attendButton.disabled = true;
    try {
      await api(`/api/prep/attend/${encodeURIComponent(id)}`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      await loadPrepState();
      await loadLeaderboard();
    } catch (error) {
      alert(error.message);
      attendButton.disabled = false;
    }
  }
  if (removeButton) {
    const id = removeButton.dataset.remove;
    if (!confirm('حذف هذا العضو من قائمة التحضير؟')) return;
    removeButton.disabled = true;
    try {
      await api(`/api/prep/people/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await loadPrepState();
    } catch (error) {
      alert(error.message);
      removeButton.disabled = false;
    }
  }
});

document.getElementById('admin-logout-button').addEventListener('click', async () => {
  await api('/api/admin/logout', { method: 'POST', body: JSON.stringify({}) });
  showDashboard(false);
});

loadLeaderboard();
checkAdmin();
setInterval(loadLeaderboard, 30000);
