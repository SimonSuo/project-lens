(() => {
  const vscode = acquireVsCodeApi();
  const root = document.querySelector('main');
  let id;
  root.addEventListener('click', event => {
    const target = event.target.closest('button[data-action]');
    if (target) {
      vscode.postMessage({
        id,
        action: target.dataset.action,
        key: target.dataset.key,
      });
    }
  });
  window.addEventListener('message', event => {
    if (event.data.type === 'render') {
      id = event.data.id;
      root.innerHTML = event.data.html;
    }
  });
  vscode.postMessage({ action: 'ready' });
})();
