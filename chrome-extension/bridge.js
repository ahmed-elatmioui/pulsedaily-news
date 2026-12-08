// Notify PulseDaily web app that the Chrome Extension Agent is installed & ready
window.postMessage({ source: 'PULSEDAILY_EXT', type: 'AGENT_READY', version: '1.0.0' }, '*');

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.source !== 'PULSEDAILY_WEB') return;

  if (event.data.type === 'PING_AGENT') {
    window.postMessage({ source: 'PULSEDAILY_EXT', type: 'AGENT_READY', version: '1.0.0' }, '*');
  }

  if (event.data.type === 'RUN_BROWSER_OPTIN') {
    const { taskId, email, url } = event.data;
    chrome.runtime.sendMessage({ action: 'EXECUTE_OPTIN', email, url }, (response) => {
      window.postMessage({
        source: 'PULSEDAILY_EXT',
        type: 'OPTIN_RESULT',
        taskId,
        result: response || { status: 'failed', email, url, reason: 'Extension communication error' }
      }, '*');
    });
  }
});
