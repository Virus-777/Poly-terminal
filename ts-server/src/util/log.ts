import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const LOG_DIR = resolve(__dirname, '../logs');
const logFile = {
    date: "",
    path: null as string | null,
}

export type WireLogEntry = {
    ts: number;
    source: string;
    level: 'info' | 'warn' | 'error' | 'debug';
    msg: string;
};

const writeLogLine = (d: Date, line: string): void => {
    if (process.env.VITEST) return;
    const dateStr =
        `${d.getFullYear()}-` +
        `${String(d.getMonth() + 1).padStart(2, '0')}-` +
        `${String(d.getDate()).padStart(2, '0')}`;

    if (dateStr !== logFile.date) {
        try {
            if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true });
            logFile.path = resolve(LOG_DIR, `${dateStr}.log`);
            logFile.date = dateStr;
        } catch {
            logFile.path = null;
            return;
        }
    }
    if (logFile.path) {
        try { appendFileSync(logFile.path, line); } catch { /* swallow */ }
    }
}

const log = (ts: number, source: string, msg: string, level: 'info' | 'warn' | 'error' | 'debug' = 'info'): void => {
    const d = new Date(ts * 1000);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const line = `[${hh}:${mm}:${ss}] ${source.padStart(9)}  ${msg}\n`;
    process.stdout.write(line);
    writeLogLine(d, line);
}

export default log;