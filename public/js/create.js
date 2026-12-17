(() => {
  const $ = (id) => document.getElementById(id);
  let draftId = null;
  let working = false;

  function show(files) {
    $('fileList').replaceChildren(...files.slice(0, 300).map((f) => Object.assign(document.createElement('li'), { textContent: f })));
    $('main').replaceChildren(...files.map((f) => new Option(f, f)));
    const guess = files.find((f) => /^(index|app|main|server|bot)\.(js|py)$|\.jar$/.test(f));
    if (guess) {
      $('main').value = guess;
      $('type').value = guess.endsWith('.py') ? 'python' : guess.endsWith('.jar') ? 'java' : 'nodejs';
    }
    $('main').disabled = false;
  }

  async function importCode(label, request) {
    if (working) return;
    working = true;
    $('createBtn').disabled = true;
    $('status').textContent = label;
    try {
      const data = await request();
      draftId = data.id;
      show(data.files);
      $('status').textContent = `${data.files.length} file(s) ready.`;
    } catch (err) {
      draftId = null; // the server discards earlier drafts when a new import starts
      show([]);
      $('status').textContent = err.message;
    }
    working = false;
    $('createBtn').disabled = !draftId;
  }

  function upload(files) {
    if (!files.length) return;
    const form = new FormData();
    for (const file of files) {
      // A chosen folder is imported without its own top-level name.
      const rel = file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name;
      if (/(^|\/)(node_modules|\.git)\//.test(rel)) continue;
      form.append('files', file, rel);
    }
    importCode('Uploading…', () => api('/create/upload', { method: 'POST', form }));
  }

  for (const id of ['fileInput', 'folderInput']) {
    $(id).addEventListener('change', (e) => { upload([...e.target.files]); e.target.value = ''; });
  }
  const zone = $('dropZone');
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    if ([...e.dataTransfer.items].some((i) => i.webkitGetAsEntry?.()?.isDirectory)) {
      $('status').textContent = 'Use “Choose folder” for folders.';
      return;
    }
    upload([...e.dataTransfer.files]);
  });

  $('githubBtn').addEventListener('click', () => importCode('Downloading from GitHub…', () => api('/create/github', { method: 'POST', json: { url: $('githubUrl').value } })));

  $('createBtn').addEventListener('click', async () => {
    $('createBtn').disabled = true;
    try {
      const data = await api('/create/finish', { method: 'POST', json: { id: draftId, name: $('name').value, type: $('type').value, main: $('main').value, maxSpace: Number($('maxSpace').value) } });
      location.href = `/project/${data.id}`;
    } catch (err) {
      $('status').textContent = err.message;
      $('createBtn').disabled = false;
    }
  });

  $('cancelBtn').addEventListener('click', async () => {
    try { if (draftId) await api(`/create/${draftId}/cancel`, { method: 'DELETE' }); } catch {}
    location.href = '/';
  });
})();
