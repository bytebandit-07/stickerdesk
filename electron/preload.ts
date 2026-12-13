import { contextBridge, ipcRenderer } from 'electron';
import type { WidgetStatePayload } from './widgetManager';

export interface ServerConfig {
  port: number;
  token: string;
  baseUrl: string;
}

export interface WidgetBoundsInput {
  x?: number;
  y?: number;
  width?: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface StickerDeskAPI {
  getServerConfig: () => Promise<ServerConfig>;
  pinSticker: (stickerId: string) => Promise<WidgetStatePayload>;
  getWidgetState: (widgetId: string) => Promise<WidgetStatePayload | null>;
  setWidgetBounds: (widgetId: string, bounds: WidgetBoundsInput) => void;
  moveWidget: (widgetId: string, coordinates: ScreenPoint) => void;
  showWidgetContextMenu: (widgetId: string) => void;
  setAllClickThrough: (enabled: boolean) => Promise<void>;
  getCursorScreenPoint: () => Promise<ScreenPoint>;
  onWidgetStateUpdated: (callback: (state: WidgetStatePayload) => void) => () => void;
  refreshTrayMenu: () => void;
}

const api: StickerDeskAPI = {
  getServerConfig: (): Promise<ServerConfig> => ipcRenderer.invoke('server:get-config'),
  pinSticker: (stickerId: string): Promise<WidgetStatePayload> =>
    ipcRenderer.invoke('widget:pin', stickerId),
  getWidgetState: (widgetId: string): Promise<WidgetStatePayload | null> =>
    ipcRenderer.invoke('widget:get-state', widgetId),
  setWidgetBounds: (widgetId: string, bounds: WidgetBoundsInput): void => {
    ipcRenderer.send('widget:set-bounds', widgetId, bounds);
  },
  moveWidget: (widgetId: string, coordinates: ScreenPoint): void => {
    ipcRenderer.send('widget:move-window', widgetId, coordinates);
  },
  showWidgetContextMenu: (widgetId: string): void => {
    ipcRenderer.send('widget:context-menu', widgetId);
  },
  setAllClickThrough: (enabled: boolean): Promise<void> =>
    ipcRenderer.invoke('widget:set-all-click-through', enabled),
  getCursorScreenPoint: (): Promise<ScreenPoint> =>
    ipcRenderer.invoke('screen:get-cursor'),
  onWidgetStateUpdated: (callback: (state: WidgetStatePayload) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: WidgetStatePayload) => {
      callback(state);
    };
    ipcRenderer.on('widget:state-updated', listener);
    return () => {
      ipcRenderer.removeListener('widget:state-updated', listener);
    };
  },
  refreshTrayMenu: () => ipcRenderer.send("tray:refresh"),
};

contextBridge.exposeInMainWorld('stickerdesk', api);
