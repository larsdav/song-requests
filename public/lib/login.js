// The DJ login step without the page: an empty password is refused before anything is sent, and a refusal or a
// network failure is shown on the form. Returns the session token, or '' when the login did not work.
export async function tryLogin(form, password, fetchFn = fetch) {
  if (!form.validate()) return '';
  try {
    const r = await fetchFn('/api/dj/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.token) return j.token;
    form.formError(j.error || 'Login failed. Try again.');
  } catch { form.network(); }
  return '';
}
