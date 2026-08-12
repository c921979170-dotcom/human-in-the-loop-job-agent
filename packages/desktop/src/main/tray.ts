import type { Tray } from 'electron';

export type TrayCommand = 'SHOW' | 'EXIT';

export type TrayCommandPorts = {
  show: () => void;
  exit: () => void;
};

export function shouldHideOnClose(isQuitting: boolean): boolean {
  return !isQuitting;
}

export function runTrayCommand(command: TrayCommand, ports: TrayCommandPorts): void {
  if (command === 'SHOW') {
    ports.show();
  } else {
    ports.exit();
  }
}

export async function createAppTray(ports: TrayCommandPorts): Promise<Tray> {
  const { Menu, Tray: ElectronTray, nativeImage } = await import('electron');
  const iconSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">',
    '<rect width="32" height="32" rx="8" fill="#0B8F87"/>',
    '<path d="M9 10h14v3H9zm0 6h10v3H9zm0 6h7v3H9z" fill="#F7F8F4"/>',
    '<circle cx="23" cy="22.5" r="3.5" fill="#CDEDE8"/>',
    '</svg>',
  ].join('');
  const icon = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(iconSvg, 'utf8').toString('base64')}`,
  );
  const tray = new ElectronTray(icon.resize({ width: 16, height: 16 }));
  tray.setToolTip('BOSS 投递控制台');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开控制台', click: () => runTrayCommand('SHOW', ports) },
      { type: 'separator' },
      { label: '退出', click: () => runTrayCommand('EXIT', ports) },
    ]),
  );
  tray.on('double-click', () => runTrayCommand('SHOW', ports));
  return tray;
}
