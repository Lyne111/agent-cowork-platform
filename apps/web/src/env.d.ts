export interface AgentCoworkDesktopAPI {
  readonly isDesktop: true;
  readonly platform: string;
  requestPairingCode: () => Promise<string>;
  selectDirectory: () => Promise<string | null>;
}

declare global {
  interface Window {
    agentCoworkDesktop?: AgentCoworkDesktopAPI;
  }
}
