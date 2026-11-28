import { contextBridge, ipcRenderer } from 'electron';

export interface DesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  requestPairingCode: () => Promise<string>;
  selectDirectory: () => Promise<string | null>;
}

const desktopBridge: DesktopBridge = {
  isDesktop: true,
  platform: process.platform,
  requestPairingCode: (): Promise<string> => ipcRenderer.invoke('session:pair'),
  selectDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:selectDirectory'),
};

contextBridge.exposeInMainWorld('agentCoworkDesktop', desktopBridge);
