(() => {
  const $ = (id) => document.getElementById(id);
  const project = $('project').dataset;
  const base = `/project/${project.id}`;
  let editor;
  let open = null;
  let dirty = false;

  // Tabs
  function showTab() {
    const name = location.hash.slice(1);
    const tabs = [...document.querySelectorAll('[data-tab]')];
    const active = tabs.some((t) => t.dataset.tab === name) ? name : 'overview';
    tabs.forEach((t) => { t.hidden = t.dataset.tab !== active; });
    document.querySelectorAll('.tabs a').forEach((a) => a.toggleAttribute('aria-current', a.hash === `#${active}`));
    if (active === 'files') editor?.refresh();
    if (active === 'console') $('output').scrollTop = $('output').scrollHeight;
  }
  addEventListener('hashchange', showTab);

  // Editor
  const modes = { js: 'javascript', json: 'application/json', py: 'python', html: 'htmlmixed', css: 'css', xml: 'xml', java: 'text/x-java' };
  editor = CodeMirror.fromTextArea($('editor'), { lineNumbers: true, readOnly: true });
  editor.on('change', (_, change) => {
    if (change.origin === 'setValue') return;
    dirty = true;
    $('saveBtn').disabled = false;
  });
  addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault(); });

  async function openFile(path) {
    if (dirty && !confirm('Discard unsaved changes?')) return;
    const data = await api(`${base}/files/read?path=${encodeURIComponent(path)}`);
    open = { path, version: data.version };
    editor.setOption('mode', modes[path.split('.').pop().toLowerCase()] || null);
    editor.setOption('readOnly', data.readOnly);
    editor.setValue(data.content);
    editor.clearHistory();
    dirty = false;
    $('fileName').textContent = data.readOnly ? `${path} (read-only)` : path;
    $('saveBtn').disabled = true;
  }

  async function save() {
    if (!open || !dirty) return;
    const content = editor.getValue();
    const data = await api(`${base}/files/save`, { method: 'POST', json: { filePath: open.path, content, version: open.version } });
    open.version = data.version;
    dirty = editor.getValue() !== content;
    $('saveBtn').disabled = !dirty;
    $('fileName').textContent = `${open.path} (saved)`;
  }
  const report = (promise) => promise.catch((err) => alert(err.message));
  $('saveBtn').addEventListener('click', () => report(save()));
  editor.addKeyMap({ 'Ctrl-S': () => report(save()), 'Cmd-S': () => report(save()) });

  document.querySelector('[data-tab="files"] .filelist').addEventListener('click', (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    const path = e.target.closest('li').dataset.path;
    if (act === 'open') return report(openFile(path));
    let json = { filePath: path };
    if (act === 'delete' && !confirm(`Delete ${path}?`)) return;
    if (act === 'rename') {
      const newName = prompt('New name', path.split('/').pop());
      if (!newName) return;
      json.newName = newName;
    }
    report(api(`${base}/files/${act}`, { method: 'POST', json }).then(() => location.reload()));
  });

  $('uploadForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = new FormData(e.target);
    report(api(`${base}/files/upload`, { method: 'POST', form }).then(() => location.reload()));
  });

  // Live console and measurements
  const socket = io({ auth: { projectId: project.id } });
  const output = $('output');
  socket.on('console', (line) => {
    const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
    output.textContent = (output.textContent + line).slice(-100000);
    if (follow) output.scrollTop = output.scrollHeight;
  });
  socket.on('stats', ({ status, usedMb, usage }) => {
    $('state').textContent = status;
    $('state').className = `state ${status}`;
    $('used').textContent = usedMb.toFixed(2);
    $('disk').value = usedMb;
    $('uptime').textContent = usage ? `${usage.uptime} s` : 'Not running';
    $('memory').textContent = usage ? usage.memory || 'Not measurable' : 'Shown while running';
    $('cpu').textContent = usage ? usage.cpu || 'Not measurable with this runtime' : 'Shown while running (Docker runtime only)';
    // Buttons and locks are rendered server-side; reload when the state changes and nothing is unsaved.
    if (status !== project.status && !dirty) location.reload();
  });
  $('consoleForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('command');
    if (!input.value) return;
    socket.emit('input', input.value, (res) => {
      if (res.error) alert(res.error);
      else input.value = '';
    });
  });
  showTab();
})();
