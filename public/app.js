const form = document.getElementById('attendance-form');
const button = document.getElementById('submit-button');
const message = document.getElementById('form-message');
const leaderboard = document.getElementById('leaderboard');

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
}
async function loadLeaderboard() {
  try {
    const response = await fetch('/api/leaderboard');
    if (!response.ok) throw new Error('load failed');
    const data = await response.json();
    document.getElementById('total-members').textContent = Number(data.totals.members).toLocaleString('ar-SA');
    document.getElementById('total-attendances').textContent = Number(data.totals.attendances).toLocaleString('ar-SA');
    document.getElementById('total-points').textContent = Number(data.totals.points).toLocaleString('ar-SA');
    if (!data.members.length) {
      leaderboard.innerHTML = '<tr><td colspan="4" class="empty">لا توجد أسماء مسجلة حتى الآن.</td></tr>';
      return;
    }
    leaderboard.innerHTML = data.members.map((member, index) => `
      <tr><td>${index + 1}</td><td><span class="member-name">${escapeHtml(member.display_name)}</span><span class="discord-id">${escapeHtml(member.discord_id)}</span></td>
      <td>${Number(member.attendance_count).toLocaleString('ar-SA')}</td><td>${Number(member.points).toLocaleString('ar-SA')}</td></tr>
    `).join('');
  } catch {
    leaderboard.innerHTML = '<tr><td colspan="4" class="empty">تعذر الاتصال بالخادم.</td></tr>';
  }
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  button.disabled = true;
  message.className = 'message';
  message.textContent = 'جارٍ تسجيل الحضور...';
  const payload = {
    displayName: document.getElementById('displayName').value,
    discordId: document.getElementById('discordId').value.trim()
  };
  try {
    const response = await fetch('/api/attend', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'تعذر تسجيل الحضور.');
    message.className = 'message success';
    message.textContent = `تم تسجيل حضور ${data.member.display_name} بنجاح. مجموع نقاطك: ${data.member.points}`;
    document.getElementById('displayName').value = '';
    await loadLeaderboard();
  } catch (error) {
    message.className = 'message error';
    message.textContent = error.message || 'حدث خطأ غير متوقع.';
  } finally { button.disabled = false; }
});
loadLeaderboard();
setInterval(loadLeaderboard, 30000);
