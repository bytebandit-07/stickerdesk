export const logger: {
    info: (component: string, message: string, data?: Record<string, unknown>) => void;
    error: (component: string, message: string, data?: Record<string, unknown>) => void;
} = {
    info: (component, message, data = {}) => {
        console.info({
            timestamp: new Date().toISOString(),
            level: 'info',
            component,
            message,
            data,
        })
    },
    error: (component, message, data = {}) => {
        console.error({
            timestamp: new Date().toISOString(),
            level: 'error',
            component,
            message,
            data,
        })
    },
}