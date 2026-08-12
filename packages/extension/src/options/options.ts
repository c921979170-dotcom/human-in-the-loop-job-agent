const form = document.querySelector<HTMLFormElement>('#pairing-form');
const status = document.querySelector<HTMLElement>('#status');

form?.addEventListener('submit', (event) => {
  event.preventDefault();
  const data = new FormData(form);
  const port = Number(data.get('port'));
  const tokenValue = data.get('token');
  const sessionValue = data.get('session');
  const token = typeof tokenValue === 'string' ? tokenValue.trim() : '';
  const sessionId = typeof sessionValue === 'string' ? sessionValue.trim() : '';
  chrome.runtime.sendMessage(
    {
      type: 'PAIR_LOCAL',
      configuration: { host: '127.0.0.1', port, token, sessionId },
    },
    (response: unknown) => {
      if (status === null) {
        return;
      }
      status.textContent =
        typeof response === 'object' && response !== null && 'ok' in response && response.ok === true
          ? '已连接本地控制台。'
          : '连接失败，请确认桌面程序已启动且配对信息完整。';
    },
  );
});
