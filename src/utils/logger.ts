import log from 'electron-log/renderer';

// Avoid IPC warning spam if renderer is opened in a standalone browser without Electron preload
if (typeof window !== 'undefined' && !('__electronLog' in window)) {
  log.transports.ipc.level = false;
}

export const logger: {
  info: (component: string, message: string, data?: Record<string, unknown>) => void;
  warn: (component: string, message: string, data?: Record<string, unknown>) => void;
  error: (component: string, message: string, data?: Record<string, unknown>) => void;
  debug: (component: string, message: string, data?: Record<string, unknown>) => void;
} = {
  info: (component, message, data = {}) => {
    log.scope(component).info(message, data);
  },
  warn: (component, message, data = {}) => {
    log.scope(component).warn(message, data);
  },
  error: (component, message, data = {}) => {
    log.scope(component).error(message, data);
  },
  debug: (component, message, data = {}) => {
    log.scope(component).debug(message, data);
  },
};
