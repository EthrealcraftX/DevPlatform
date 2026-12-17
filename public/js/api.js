// fetch wrapper: adds the CSRF token and turns server errors into exceptions.
async function api(url, { method = 'GET', json, form } = {}) {
  const headers = { 'x-requested-with': 'fetch', 'x-csrf-token': document.querySelector('meta[name="csrf-token"]').content };
  if (json) headers['content-type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: json ? JSON.stringify(json) : form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Request failed (${res.status})`);
  return data;
}
