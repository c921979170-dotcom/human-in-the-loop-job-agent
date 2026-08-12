export const desktopWindowOptions = {
  width: 1180,
  height: 760,
  minWidth: 980,
  minHeight: 680,
  show: false,
  autoHideMenuBar: true,
  backgroundColor: '#f3f4f0',
  alwaysOnTop: false,
  webPreferences: {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  },
} as const;
