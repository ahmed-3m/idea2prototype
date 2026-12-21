// Frontend entry — the fetch → render loop against one API route. The backend
// is the source of truth; nothing here persists to localStorage. For the
// list/create/delete version of this pattern, run
//   idea2prototype add api-crud --resource <name> --ui
// and read public/<name>-ui.js.
const statusEl = document.querySelector('#status');
const listEl = document.querySelector('#list');

// fetch → render: one request, then the DOM mirrors the answer.
async function refreshHealth() {
  try {
    const res = await fetch('/api/health');
    const body = await res.json();
    statusEl.textContent = body.status === 'ok' ? 'server: ok' : `server: ${body.status}`;
    render([`up ${Math.round(body.uptime / 1000)}s`]);
  } catch {
    statusEl.textContent = 'server: unreachable';
    render([]);
  }
}

function render(items) {
  listEl.replaceChildren(
    ...items.map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }),
  );
}

refreshHealth();
